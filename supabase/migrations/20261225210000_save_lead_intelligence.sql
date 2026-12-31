ALTER TABLE public.conversations
  ADD COLUMN sales_snapshot jsonb,
  ADD COLUMN sales_last_message_id uuid;

ALTER TABLE public.deals ADD COLUMN sales_stage_locked boolean NOT NULL DEFAULT false;

CREATE INDEX messages_sales_latest_customer ON public.messages (conversation_id, ai_context_received_at DESC, id DESC)
  WHERE sender_type = 'customer';

CREATE TABLE public.sales_score_history (
  conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  message_id uuid NOT NULL,
  score integer NOT NULL CHECK (score BETWEEN 0 AND 100),
  reasons jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, message_id)
);

ALTER TABLE public.sales_score_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sales_score_history FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.sales_score_history TO authenticated;
GRANT SELECT, INSERT ON public.sales_score_history TO service_role;
CREATE POLICY sales_score_history_read ON public.sales_score_history FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.conversations c WHERE c.id = conversation_id
    AND public.is_account_member(c.account_id)));

CREATE FUNCTION public.protect_sales_snapshot() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.ai_memory_cleared_at IS DISTINCT FROM OLD.ai_memory_cleared_at THEN
    NEW.sales_snapshot := NULL;
    NEW.sales_last_message_id := NULL;
  ELSIF current_user NOT IN ('postgres', 'service_role') THEN
    NEW.sales_snapshot := CASE WHEN TG_OP = 'UPDATE' THEN OLD.sales_snapshot ELSE NULL END;
    NEW.sales_last_message_id := CASE WHEN TG_OP = 'UPDATE' THEN OLD.sales_last_message_id ELSE NULL END;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER protect_sales_snapshot BEFORE INSERT OR UPDATE ON public.conversations
  FOR EACH ROW EXECUTE FUNCTION public.protect_sales_snapshot();

CREATE FUNCTION public.track_sales_stage_override() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.sales_stage_locked := false;
  ELSIF NEW.stage_id IS DISTINCT FROM OLD.stage_id OR NEW.pipeline_id IS DISTINCT FROM OLD.pipeline_id THEN
    NEW.sales_stage_locked := OLD.sales_stage_locked OR NOT (
      current_user = 'service_role' AND
      coalesce(current_setting('wacrm.sales_stage_deal', true), '') = OLD.id::text
    );
  ELSE
    NEW.sales_stage_locked := OLD.sales_stage_locked;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER track_sales_stage_override BEFORE INSERT OR UPDATE OF stage_id, pipeline_id, sales_stage_locked
  ON public.deals FOR EACH ROW EXECUTE FUNCTION public.track_sales_stage_override();

CREATE FUNCTION public.apply_save_turn(
  p_account_id uuid, p_conversation_id uuid, p_contact_id uuid, p_message_id uuid,
  p_memory_cutoff timestamptz, p_facts jsonb, p_summary jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  thread conversations%ROWTYPE;
  inbound messages%ROWTYPE;
  settings jsonb;
  facts jsonb;
  summary jsonb;
  reasons jsonb;
  total integer;
  snapshot jsonb;
  deal_row deals%ROWTYPE;
  target_stage uuid;
BEGIN
  SELECT * INTO thread FROM conversations WHERE id = p_conversation_id
    AND account_id = p_account_id AND contact_id = p_contact_id FOR UPDATE;
  IF NOT FOUND OR thread.assigned_agent_id IS NOT NULL OR thread.ai_autoreply_disabled
      OR thread.status = 'closed' OR thread.ai_memory_cleared_at IS DISTINCT FROM p_memory_cutoff
      OR thread.sales_last_message_id = p_message_id THEN RETURN NULL; END IF;

  SELECT * INTO inbound FROM messages WHERE conversation_id = thread.id AND sender_type = 'customer'
    ORDER BY ai_context_received_at DESC, id DESC LIMIT 1;
  IF NOT FOUND OR inbound.id IS DISTINCT FROM p_message_id OR
      (p_memory_cutoff IS NOT NULL AND inbound.ai_context_received_at <= p_memory_cutoff)
      OR inbound.content_text IS NULL THEN RETURN NULL; END IF;

  SELECT s.settings INTO settings FROM sales_configs s WHERE s.account_id = p_account_id FOR SHARE;
  IF (settings #>> '{enabled,save}') IS DISTINCT FROM 'true' THEN RETURN NULL; END IF;

  -- Only verbatim values grounded in stored customer messages are eligible.
  -- Keep the newest evidence and discard facts for removed settings or fields.
  WITH candidates AS (
    SELECT value AS fact FROM jsonb_array_elements(p_facts)
    UNION ALL
    SELECT value FROM jsonb_each(coalesce(thread.sales_snapshot->'facts', '{}'::jsonb))
  ), verified AS (
    SELECT DISTINCT ON (field.id) field.id, field.field_name, candidate.fact
    FROM candidates candidate
    JOIN custom_fields field ON field.id::text = candidate.fact->>'fieldId'
      AND field.account_id = p_account_id AND settings->'qualificationFieldIds' ? field.id::text
    JOIN messages source ON source.id::text = candidate.fact#>>'{evidence,messageId}'
      AND source.conversation_id = thread.id AND source.sender_type = 'customer'
    WHERE (p_memory_cutoff IS NULL OR source.ai_context_received_at > p_memory_cutoff)
      AND source.ai_context_received_at <= inbound.ai_context_received_at
      AND length(btrim(candidate.fact->>'value')) BETWEEN 1 AND 500
      AND length(btrim(candidate.fact#>>'{evidence,quote}')) BETWEEN 1 AND 500
      AND strpos(source.content_text, candidate.fact#>>'{evidence,quote}') > 0
      AND strpos(candidate.fact#>>'{evidence,quote}', candidate.fact->>'value') > 0
    ORDER BY field.id, source.ai_context_received_at DESC, source.id DESC,
      CASE WHEN candidate.fact = thread.sales_snapshot->'facts'->(field.id::text) THEN 0 ELSE 1 END,
      candidate.fact->>'value'
  )
  SELECT coalesce(jsonb_object_agg(id, fact || jsonb_build_object('label', field_name)), '{}'::jsonb)
    INTO facts FROM verified;

  -- A representative's contact value takes precedence over a suggested fact.
  WITH rules AS (
    SELECT r.rule, r.ordinality, field.field_name,
      coalesce(nullif(btrim(cv.value), ''), facts->(field.id::text)->>'value') AS field_value
    FROM jsonb_array_elements(settings->'scoringRules') WITH ORDINALITY r(rule, ordinality)
    LEFT JOIN custom_fields field ON field.id::text = r.rule->>'fieldId'
      AND field.account_id = p_account_id AND settings->'qualificationFieldIds' ? field.id::text
    LEFT JOIN contact_custom_values cv ON cv.custom_field_id = field.id AND cv.contact_id = thread.contact_id
  ), matched AS (
    SELECT *, (rule->>'points')::integer AS points FROM rules
    WHERE CASE rule->>'kind'
      WHEN 'recent_activity' THEN inbound.created_at >= now() - make_interval(hours => (rule->>'withinHours')::integer)
      WHEN 'field_present' THEN field_value IS NOT NULL
      WHEN 'field_equals' THEN lower(field_value) = lower(rule->>'value')
      ELSE false END
  )
  SELECT least(100, coalesce(sum(points), 0)),
    coalesce(jsonb_agg(rule || jsonb_build_object('label', field_name) ORDER BY ordinality), '[]'::jsonb)
    INTO total, reasons FROM matched;

  summary := coalesce(thread.sales_snapshot->'summary', '{}'::jsonb) || jsonb_strip_nulls(p_summary);
  snapshot := jsonb_build_object('score', total, 'reasons', reasons, 'facts', facts, 'summary', summary,
    'qualified', total >= (settings->>'qualifiedThreshold')::integer);

  IF thread.sales_snapshot IS NULL OR thread.sales_snapshot->'score' IS DISTINCT FROM snapshot->'score'
    OR thread.sales_snapshot->'reasons' IS DISTINCT FROM reasons THEN
    INSERT INTO sales_score_history (conversation_id, message_id, score, reasons)
      VALUES (thread.id, inbound.id, total, reasons) ON CONFLICT DO NOTHING;
  END IF;

  IF snapshot IS DISTINCT FROM thread.sales_snapshot THEN
    UPDATE conversations SET sales_snapshot = snapshot, sales_last_message_id = inbound.id WHERE id = thread.id;
  ELSE
    UPDATE conversations SET sales_last_message_id = inbound.id WHERE id = thread.id;
  END IF;

  -- Only advance existing open deals on this conversation or its contact.
  -- Row locks serialize human moves with the automation and preserve overrides.
  FOR deal_row IN SELECT * FROM deals WHERE account_id = p_account_id AND contact_id = thread.contact_id
      AND (conversation_id IS NULL OR conversation_id = thread.id)
      AND status IN ('open', 'active') AND NOT sales_stage_locked ORDER BY id FOR UPDATE
  LOOP
    SELECT target.id INTO target_stage
    FROM jsonb_array_elements(settings->'stageRules') rule
    JOIN pipeline_stages target ON target.id::text = rule->>'stageId' AND target.pipeline_id = deal_row.pipeline_id
    JOIN pipeline_stages current_stage ON current_stage.id = deal_row.stage_id
      AND current_stage.pipeline_id = deal_row.pipeline_id AND current_stage.position < target.position
    JOIN pipelines pipeline ON pipeline.id = target.pipeline_id AND pipeline.account_id = p_account_id
    WHERE (rule->>'minScore')::integer <= total
    ORDER BY target.position DESC, (rule->>'minScore')::integer DESC, target.id LIMIT 1;

    IF target_stage IS NOT NULL THEN
      PERFORM set_config('wacrm.sales_stage_deal', deal_row.id::text, true);
      UPDATE deals SET stage_id = target_stage, updated_at = now() WHERE id = deal_row.id;
      PERFORM set_config('wacrm.sales_stage_deal', '', true);
    END IF;
  END LOOP;
  RETURN snapshot;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_save_turn(uuid, uuid, uuid, uuid, timestamptz, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_save_turn(uuid, uuid, uuid, uuid, timestamptz, jsonb, jsonb) TO service_role;
