-- Sales follow-ups use the automation cron. A fenced attempt is never requeued.
ALTER TABLE public.messages ADD COLUMN sales_meta_phone_id text;

CREATE TABLE public.sales_follow_up_opt_outs (
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, contact_id)
);

CREATE TABLE public.sales_follow_ups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  inbound_id uuid NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('sequence', 'recovery')),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paused', 'sending', 'completed', 'cancelled', 'failed', 'review')),
  run_at timestamptz NOT NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  last_attempt_at timestamptz,
  stop_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (inbound_id, kind)
);

CREATE INDEX sales_follow_ups_due ON public.sales_follow_ups (run_at) WHERE status = 'pending';
CREATE INDEX sales_follow_ups_account ON public.sales_follow_ups (account_id, created_at DESC);
CREATE INDEX sales_follow_ups_contact ON public.sales_follow_ups (account_id, contact_id);
CREATE UNIQUE INDEX sales_follow_ups_send_fence ON public.sales_follow_ups (account_id, contact_id)
  WHERE status IN ('sending', 'review');

CREATE TABLE public.sales_follow_up_attempts (
  enrollment_id uuid NOT NULL REFERENCES public.sales_follow_ups(id) ON DELETE CASCADE,
  number integer NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('sending', 'accepted', 'rejected', 'unknown')),
  meta_message_id text,
  started_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (enrollment_id, number)
);

ALTER TABLE public.sales_follow_up_opt_outs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_follow_ups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_follow_up_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sales_follow_up_opt_outs, public.sales_follow_ups, public.sales_follow_up_attempts
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.sales_follow_ups TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.sales_follow_ups, public.sales_follow_up_attempts TO service_role;
GRANT SELECT, INSERT ON public.sales_follow_up_opt_outs TO service_role;
CREATE POLICY sales_follow_ups_read ON public.sales_follow_ups FOR SELECT TO authenticated
  USING (public.is_account_member(account_id));

-- Browser clients cannot turn an Inbox insert or edit into a Meta inbound.
CREATE FUNCTION public.protect_sales_meta_inbound() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.sales_meta_phone_id := OLD.sales_meta_phone_id;
  ELSIF current_user <> 'service_role' OR NEW.sender_type <> 'customer' THEN
    NEW.sales_meta_phone_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER protect_sales_meta_inbound BEFORE INSERT OR UPDATE ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.protect_sales_meta_inbound();

-- Shared cancellation action for replies, opt-outs, deal closure and future booking.
-- A cancellation received during a send prevents scheduling the next attempt.
CREATE FUNCTION public.cancel_sales_follow_ups(
  p_account_id uuid, p_contact_id uuid, p_conversation_id uuid, p_reason text
) RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = public AS $$
  UPDATE sales_follow_ups SET
    status = CASE WHEN status = 'sending' THEN status ELSE 'cancelled' END,
    stop_reason = p_reason
  WHERE account_id = p_account_id AND contact_id = p_contact_id
    AND (p_conversation_id IS NULL OR conversation_id = p_conversation_id)
    AND p_reason IN ('reply', 'opt_out', 'appointment', 'deal_closed', 'manual', 'human_takeover')
    AND status IN ('pending', 'paused', 'sending');
$$;

CREATE FUNCTION public.sales_follow_up_inbound() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  thread conversations%ROWTYPE;
  settings jsonb;
  consent_tag text;
BEGIN
  SELECT * INTO thread FROM conversations WHERE id = NEW.conversation_id FOR UPDATE;
  IF NOT FOUND OR thread.contact_id IS NULL THEN RETURN NEW; END IF;

  IF lower(btrim(coalesce(NEW.content_text, ''))) ~ '^(stop|unsubscribe|opt[ -]?out|stop messaging me|do not contact me|don''t contact me)[.! ]*$'
      OR lower(coalesce(NEW.interactive_reply_id, '')) IN ('stop', 'unsubscribe', 'opt_out') THEN
    INSERT INTO sales_follow_up_opt_outs (account_id, contact_id)
      VALUES (thread.account_id, thread.contact_id) ON CONFLICT DO NOTHING;
    PERFORM cancel_sales_follow_ups(thread.account_id, thread.contact_id, NULL, 'opt_out');
    RETURN NEW;
  END IF;

  -- Late webhook replays cannot replace a newer anchor or restart its timer.
  IF EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = thread.id AND m.sender_type = 'customer'
      AND (m.created_at, m.ai_context_received_at, m.id) > (NEW.created_at, NEW.ai_context_received_at, NEW.id))
  THEN RETURN NEW; END IF;

  PERFORM cancel_sales_follow_ups(thread.account_id, thread.contact_id, thread.id, 'reply');
  IF thread.assigned_agent_id IS NOT NULL OR thread.ai_autoreply_disabled THEN RETURN NEW; END IF;
  SELECT s.settings INTO settings FROM sales_configs s WHERE s.account_id = thread.account_id;
  consent_tag := settings #>> '{followUp,consentTagId}';
  IF consent_tag IS NULL OR NOT EXISTS (
    SELECT 1 FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id AND t.account_id = thread.account_id
    WHERE ct.contact_id = thread.contact_id AND ct.tag_id::text = consent_tag
  ) OR EXISTS (SELECT 1 FROM sales_follow_up_opt_outs WHERE account_id = thread.account_id
      AND contact_id = thread.contact_id) THEN RETURN NEW; END IF;

  INSERT INTO sales_follow_ups (account_id, conversation_id, contact_id, inbound_id, kind, run_at)
  SELECT thread.account_id, thread.id, thread.contact_id, NEW.id, option.kind,
    now() + make_interval(hours => (settings #>> ARRAY['followUp', option.hours_key])::integer)
  FROM (VALUES ('win', 'sequence', 'sequenceTemplate', 'delayHours'),
               ('save', 'recovery', 'recoveryTemplate', 'recoveryAfterHours'))
    AS option(mode, kind, template_key, hours_key)
  WHERE settings #>> ARRAY['enabled', option.mode] = 'true'
    AND settings #>> ARRAY['followUp', option.template_key, 'templateId'] IS NOT NULL
  ON CONFLICT (inbound_id, kind) DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER sales_follow_up_inbound AFTER INSERT ON public.messages
  FOR EACH ROW WHEN (NEW.sender_type = 'customer' AND NEW.sales_meta_phone_id IS NOT NULL)
  EXECUTE FUNCTION public.sales_follow_up_inbound();

CREATE FUNCTION public.sales_follow_up_deal_closed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM cancel_sales_follow_ups(NEW.account_id, NEW.contact_id, NEW.conversation_id, 'deal_closed');
  RETURN NEW;
END;
$$;
CREATE TRIGGER sales_follow_up_deal_closed AFTER UPDATE OF status ON public.deals
  FOR EACH ROW WHEN (NEW.status IN ('won', 'lost', 'closed') AND NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION public.sales_follow_up_deal_closed();

CREATE FUNCTION public.sales_follow_up_human_takeover() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM cancel_sales_follow_ups(NEW.account_id, NEW.contact_id, NEW.id, 'human_takeover');
  RETURN NEW;
END;
$$;
CREATE TRIGGER sales_follow_up_human_takeover
  AFTER UPDATE OF assigned_agent_id, ai_autoreply_disabled, status ON public.conversations
  FOR EACH ROW WHEN (
    (NEW.status = 'closed' AND OLD.status IS DISTINCT FROM NEW.status)
    OR (NEW.ai_autoreply_disabled AND NOT OLD.ai_autoreply_disabled)
    OR (NEW.assigned_agent_id IS NOT NULL AND NEW.assigned_agent_id IS DISTINCT FROM OLD.assigned_agent_id)
  ) EXECUTE FUNCTION public.sales_follow_up_human_takeover();

CREATE FUNCTION public.claim_sales_follow_up(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  item sales_follow_ups%ROWTYPE;
  thread conversations%ROWTYPE;
  inbound messages%ROWTYPE;
  contact contacts%ROWTYPE;
  template message_templates%ROWTYPE;
  connection whatsapp_config%ROWTYPE;
  settings jsonb;
  selection jsonb;
  parameters jsonb;
  reason text;
  local_now timestamp;
  max_attempts integer;
  last_business_reply timestamptz;
  idle_hours integer;
BEGIN
  SELECT * INTO item FROM sales_follow_ups WHERE id = p_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO thread FROM conversations WHERE id = item.conversation_id
    AND account_id = item.account_id AND contact_id = item.contact_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO item FROM sales_follow_ups WHERE id = p_id AND status = 'pending'
    AND run_at <= now() FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO contact FROM contacts WHERE id = item.contact_id AND account_id = item.account_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO inbound FROM messages WHERE id = item.inbound_id AND conversation_id = thread.id;
  SELECT s.settings INTO settings FROM sales_configs s WHERE s.account_id = item.account_id;
  selection := settings #> ARRAY['followUp', CASE item.kind
    WHEN 'sequence' THEN 'sequenceTemplate' ELSE 'recoveryTemplate' END];
  max_attempts := CASE item.kind WHEN 'recovery' THEN 1
    ELSE (settings #>> '{followUp,maxAttempts}')::integer END;
  idle_hours := (settings #>> ARRAY['followUp', CASE item.kind
    WHEN 'sequence' THEN 'delayHours' ELSE 'recoveryAfterHours' END])::integer;
  SELECT max(m.created_at) INTO last_business_reply FROM messages m
    WHERE m.conversation_id = thread.id AND m.sender_type IN ('agent', 'bot')
      AND m.created_at >= inbound.created_at AND m.status IN ('sent', 'delivered', 'read');

  reason := CASE
    WHEN thread.status = 'closed' OR thread.assigned_agent_id IS NOT NULL OR thread.ai_autoreply_disabled
      THEN 'human_takeover'
    WHEN inbound.sales_meta_phone_id IS NULL OR EXISTS (
      SELECT 1 FROM messages m WHERE m.conversation_id = thread.id AND m.sender_type = 'customer'
        AND (m.created_at, m.ai_context_received_at, m.id) > (inbound.created_at, inbound.ai_context_received_at, inbound.id))
      THEN 'reply'
    WHEN thread.ai_memory_cleared_at >= inbound.ai_context_received_at THEN 'memory_cleared'
    WHEN selection IS NULL OR settings #>> ARRAY['enabled', CASE item.kind
      WHEN 'sequence' THEN 'win' ELSE 'save' END] IS DISTINCT FROM 'true' THEN 'disabled'
    WHEN EXISTS (SELECT 1 FROM sales_follow_up_opt_outs WHERE account_id = item.account_id AND contact_id = item.contact_id)
      THEN 'opt_out'
    WHEN NOT EXISTS (SELECT 1 FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id AND t.account_id = item.account_id
      WHERE ct.contact_id = item.contact_id AND ct.tag_id::text = settings #>> '{followUp,consentTagId}') THEN 'no_consent'
    WHEN EXISTS (SELECT 1 FROM deals d WHERE d.account_id = item.account_id AND d.contact_id = item.contact_id
      AND (d.conversation_id IS NULL OR d.conversation_id = thread.id) AND d.status IN ('won', 'lost', 'closed'))
      AND NOT EXISTS (SELECT 1 FROM deals d WHERE d.account_id = item.account_id AND d.contact_id = item.contact_id
        AND (d.conversation_id IS NULL OR d.conversation_id = thread.id) AND d.status IN ('open', 'active'))
      THEN 'deal_closed'
    WHEN last_business_reply IS NULL THEN 'no_business_reply'
    WHEN item.kind = 'recovery' AND NOT (coalesce((thread.sales_snapshot->>'qualified')::boolean, false)
      OR coalesce(thread.sales_snapshot #>> '{summary,intent}' IN ('interested', 'ready'), false)) THEN 'not_qualified'
  END;
  IF reason IS NOT NULL OR item.attempt_count >= max_attempts THEN
    UPDATE sales_follow_ups SET status = CASE WHEN reason IS NULL THEN 'completed' ELSE 'cancelled' END,
      stop_reason = reason WHERE id = item.id;
    RETURN NULL;
  END IF;

  IF last_business_reply + make_interval(hours => idle_hours) > now() THEN
    UPDATE sales_follow_ups SET run_at = last_business_reply + make_interval(hours => idle_hours)
      WHERE id = item.id;
    RETURN NULL;
  END IF;

  IF EXISTS (SELECT 1 FROM sales_follow_ups other WHERE other.inbound_id = item.inbound_id
    AND other.stop_reason = 'review_resolved') THEN
    UPDATE sales_follow_ups SET status = 'cancelled', stop_reason = 'review_resolved' WHERE id = item.id;
    RETURN NULL;
  END IF;

  -- Avoid competing with an in-progress flow or a queued automation for this lead.
  IF EXISTS (SELECT 1 FROM flow_runs WHERE account_id = item.account_id AND contact_id = item.contact_id
      AND status = 'active')
    OR EXISTS (SELECT 1 FROM automation_pending_executions WHERE account_id = item.account_id
      AND contact_id = item.contact_id AND status IN ('pending', 'running', 'awaiting_reply')) THEN
    UPDATE sales_follow_ups SET run_at = now() + interval '1 hour' WHERE id = item.id;
    RETURN NULL;
  END IF;

  local_now := now() AT TIME ZONE (settings->>'timeZone');
  IF jsonb_array_length(settings->'businessHours') > 0 AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(settings->'businessHours') slot
    WHERE (slot->>'day')::integer = extract(dow FROM local_now)
      AND local_now::time >= (slot->>'opensAt')::time AND local_now::time < (slot->>'closesAt')::time
  ) THEN
    UPDATE sales_follow_ups SET run_at = now() + interval '15 minutes' WHERE id = item.id;
    RETURN NULL;
  END IF;

  -- Recovery follows the sequence and starts its inactivity clock after
  -- the most recent follow-up. An unresolved send blocks both modes.
  IF EXISTS (SELECT 1 FROM sales_follow_ups other WHERE other.account_id = item.account_id
    AND other.contact_id = item.contact_id AND other.id <> item.id AND (
      other.status IN ('sending', 'review') OR (item.kind = 'recovery' AND other.inbound_id = item.inbound_id
      AND ((other.status IN ('pending', 'paused') AND settings #>> '{enabled,win}' = 'true'
          AND settings #>> '{followUp,sequenceTemplate,templateId}' IS NOT NULL) OR
        other.last_attempt_at + make_interval(hours => (settings #>> '{followUp,recoveryAfterHours}')::integer) > now()))
  )) THEN
    UPDATE sales_follow_ups SET run_at = now() + interval '1 hour' WHERE id = item.id;
    RETURN NULL;
  END IF;

  SELECT * INTO connection FROM whatsapp_config WHERE account_id = item.account_id
    AND phone_number_id = inbound.sales_meta_phone_id AND status = 'connected';
  SELECT * INTO template FROM message_templates WHERE account_id = item.account_id
    AND id::text = selection->>'templateId' AND status = 'APPROVED' AND meta_template_id IS NOT NULL;
  IF connection.account_id IS NULL OR template.id IS NULL THEN
    UPDATE sales_follow_ups SET status = 'failed', stop_reason = 'template_or_connection' WHERE id = item.id;
    RETURN NULL;
  END IF;

  SELECT coalesce(jsonb_agg(
    CASE WHEN token.value = 'contact_name' THEN nullif(btrim(contact.name), '')
      ELSE coalesce(nullif(btrim(cv.value), ''), thread.sales_snapshot->'facts'->(field.id::text)->>'value')
    END ORDER BY token.ordinality
  ), '[]'::jsonb) INTO parameters
  FROM jsonb_array_elements_text(selection->'parameters') WITH ORDINALITY token(value, ordinality)
  LEFT JOIN custom_fields field ON field.account_id = item.account_id AND field.id::text = token.value
    AND settings->'qualificationFieldIds' ? field.id::text
  LEFT JOIN contact_custom_values cv ON cv.custom_field_id = field.id AND cv.contact_id = item.contact_id;

  UPDATE sales_follow_ups SET status = 'sending', attempt_count = attempt_count + 1,
    last_attempt_at = now() WHERE id = item.id RETURNING * INTO item;
  INSERT INTO sales_follow_up_attempts (enrollment_id, number, outcome)
    VALUES (item.id, item.attempt_count, 'sending');
  RETURN jsonb_build_object('attempt', item.attempt_count, 'template', to_jsonb(template), 'parameters', parameters,
    'phoneNumberId', connection.phone_number_id, 'accessToken', connection.access_token,
    'phone', contact.phone, 'wa_user_id', contact.wa_user_id);
END;
$$;

CREATE FUNCTION public.finish_sales_follow_up(p_id uuid, p_attempt integer, p_outcome text, p_meta_id text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  item sales_follow_ups%ROWTYPE;
  settings jsonb;
  max_attempts integer;
BEGIN
  SELECT * INTO item FROM sales_follow_ups WHERE id = p_id AND attempt_count = p_attempt
    AND status = 'sending' FOR UPDATE;
  IF NOT FOUND OR p_outcome NOT IN ('accepted', 'rejected', 'unknown') THEN RETURN; END IF;
  SELECT s.settings INTO settings FROM sales_configs s WHERE s.account_id = item.account_id;
  max_attempts := coalesce((settings #>> '{followUp,maxAttempts}')::integer, 1);
  UPDATE sales_follow_up_attempts SET outcome = p_outcome, meta_message_id = p_meta_id
    WHERE enrollment_id = item.id AND number = p_attempt;
  UPDATE sales_follow_ups SET status = CASE
      WHEN p_outcome = 'unknown' THEN 'review'
      WHEN item.stop_reason IS NOT NULL THEN 'cancelled'
      WHEN p_outcome = 'rejected' THEN 'failed'
      WHEN item.kind = 'recovery' OR p_attempt >= max_attempts THEN 'completed'
      ELSE 'pending' END,
    run_at = now() + make_interval(hours => coalesce((settings #>> '{followUp,delayHours}')::integer, 24))
    WHERE id = item.id;
END;
$$;

CREATE FUNCTION public.expire_sales_follow_up_sends() RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path = public AS $$
  WITH expired AS (
    UPDATE sales_follow_ups SET status = 'review'
      WHERE status = 'sending' AND last_attempt_at < now() - interval '15 minutes'
      RETURNING id, attempt_count
  )
  UPDATE sales_follow_up_attempts a SET outcome = 'unknown' FROM expired
    WHERE a.enrollment_id = expired.id AND a.number = expired.attempt_count AND a.outcome = 'sending';
$$;

REVOKE ALL ON FUNCTION public.cancel_sales_follow_ups(uuid, uuid, uuid, text),
  public.claim_sales_follow_up(uuid), public.finish_sales_follow_up(uuid, integer, text, text),
  public.expire_sales_follow_up_sends() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_sales_follow_ups(uuid, uuid, uuid, text),
  public.claim_sales_follow_up(uuid), public.finish_sales_follow_up(uuid, integer, text, text),
  public.expire_sales_follow_up_sends() TO service_role;

-- Existing notification clients display title/body and open the conversation.
ALTER TABLE public.notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'sales_high_intent'));
CREATE UNIQUE INDEX sales_high_intent_once ON public.notifications (account_id, conversation_id, user_id)
  WHERE type = 'sales_high_intent';

CREATE FUNCTION public.notify_sales_high_intent() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  settings jsonb;
  contact_name text;
  qualifications text;
BEGIN
  IF NEW.assigned_agent_id IS NULL OR NEW.status = 'closed' OR NEW.sales_snapshot IS NULL THEN RETURN NEW; END IF;
  SELECT s.settings INTO settings FROM sales_configs s WHERE s.account_id = NEW.account_id;
  IF settings #>> '{enabled,win}' IS DISTINCT FROM 'true'
    OR (NEW.sales_snapshot->>'score')::integer < (settings->>'highIntentThreshold')::integer
    OR NOT EXISTS (SELECT 1 FROM profiles p WHERE p.user_id = NEW.assigned_agent_id AND p.account_id = NEW.account_id)
    OR EXISTS (SELECT 1 FROM sales_follow_up_opt_outs WHERE account_id = NEW.account_id AND contact_id = NEW.contact_id)
    THEN RETURN NEW; END IF;

  SELECT coalesce(nullif(name, ''), phone) INTO contact_name
    FROM contacts WHERE id = NEW.contact_id AND account_id = NEW.account_id;
  SELECT string_agg(
      coalesce(nullif(rule->>'label', ''), 'Recent customer activity') || ' (+' || (rule->>'points') || ')',
      ', ' ORDER BY position)
    INTO qualifications
    FROM jsonb_array_elements(NEW.sales_snapshot->'reasons') WITH ORDINALITY matched(rule, position);
  INSERT INTO notifications (account_id, user_id, type, conversation_id, contact_id, title, body)
    VALUES (NEW.account_id, NEW.assigned_agent_id, 'sales_high_intent', NEW.id, NEW.contact_id, 'High-intent lead',
      concat_ws(E'\n', coalesce(contact_name, 'Contact') || ' · ' || (NEW.sales_snapshot->>'score') || '/100',
        qualifications, NEW.sales_snapshot #>> '{summary,nextAction}'))
    ON CONFLICT (account_id, conversation_id, user_id) WHERE type = 'sales_high_intent' DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER notify_sales_high_intent AFTER UPDATE OF assigned_agent_id, sales_snapshot ON public.conversations
  FOR EACH ROW WHEN (NEW.assigned_agent_id IS DISTINCT FROM OLD.assigned_agent_id
    OR NEW.sales_snapshot IS DISTINCT FROM OLD.sales_snapshot)
  EXECUTE FUNCTION public.notify_sales_high_intent();
-- Share scoring with WIN, including analysis-only turns on assigned threads.
CREATE OR REPLACE FUNCTION public.apply_save_turn(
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
  IF NOT FOUND OR thread.ai_autoreply_disabled
      OR thread.status = 'closed' OR thread.ai_memory_cleared_at IS DISTINCT FROM p_memory_cutoff
      OR thread.sales_last_message_id = p_message_id THEN RETURN NULL; END IF;

  SELECT * INTO inbound FROM messages WHERE conversation_id = thread.id AND sender_type = 'customer'
    ORDER BY ai_context_received_at DESC, id DESC LIMIT 1;
  IF NOT FOUND OR inbound.id IS DISTINCT FROM p_message_id OR
      (p_memory_cutoff IS NOT NULL AND inbound.ai_context_received_at <= p_memory_cutoff)
      OR inbound.content_text IS NULL THEN RETURN NULL; END IF;

  SELECT s.settings INTO settings FROM sales_configs s WHERE s.account_id = p_account_id FOR SHARE;
  IF (settings #>> '{enabled,win}') IS DISTINCT FROM 'true' AND
    ((settings #>> '{enabled,save}') IS DISTINCT FROM 'true' OR thread.assigned_agent_id IS NOT NULL)
    THEN RETURN NULL; END IF;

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
      AND status IN ('open', 'active') AND NOT sales_stage_locked
      AND settings #>> '{enabled,save}' = 'true' AND thread.assigned_agent_id IS NULL
      ORDER BY id FOR UPDATE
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



-- Preserve follow-up and opt-out records during invitation redemption.
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM sales_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM sales_follow_ups WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM sales_follow_up_opt_outs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;
