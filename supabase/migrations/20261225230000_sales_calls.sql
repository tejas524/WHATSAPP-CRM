CREATE TABLE public.sales_callbacks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  assigned_to uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  completed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  source_message_id uuid UNIQUE REFERENCES public.messages(id) ON DELETE SET NULL,
  source_quote text CHECK (char_length(source_quote) <= 500),
  request_key uuid,
  status text NOT NULL CHECK (status IN ('suggested', 'pending', 'completed', 'cancelled')),
  due_at timestamptz CHECK (isfinite(due_at)),
  note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 1000),
  version integer NOT NULL DEFAULT 1,
  due_notified_at timestamptz,
  overdue_notified_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, created_by, request_key),
  CHECK (status <> 'pending' OR due_at IS NOT NULL)
);

CREATE INDEX sales_callbacks_conversation ON public.sales_callbacks (account_id, conversation_id, updated_at DESC);
CREATE INDEX sales_callbacks_due ON public.sales_callbacks (due_at)
  WHERE status = 'pending' AND overdue_notified_at IS NULL;

CREATE TABLE public.sales_call_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  recorded_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  callback_id uuid UNIQUE REFERENCES public.sales_callbacks(id) ON DELETE SET NULL,
  note_id uuid UNIQUE REFERENCES public.contact_notes(id) ON DELETE SET NULL,
  request_key uuid NOT NULL,
  occurred_at timestamptz NOT NULL CHECK (isfinite(occurred_at)),
  duration_seconds integer NOT NULL CHECK (duration_seconds BETWEEN 0 AND 86400),
  outcome text NOT NULL CHECK (char_length(btrim(outcome)) BETWEEN 1 AND 160),
  next_action text NOT NULL DEFAULT '' CHECK (char_length(next_action) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, recorded_by, request_key)
);
CREATE INDEX sales_call_logs_contact ON public.sales_call_logs (account_id, contact_id, occurred_at DESC);

ALTER TABLE public.sales_callbacks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_call_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sales_callbacks, public.sales_call_logs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.sales_callbacks, public.sales_call_logs TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.sales_callbacks TO service_role;
GRANT SELECT, INSERT ON public.sales_call_logs TO service_role;
CREATE POLICY sales_callbacks_read ON public.sales_callbacks FOR SELECT TO authenticated
  USING (public.is_account_member(account_id));
CREATE POLICY sales_call_logs_read ON public.sales_call_logs FOR SELECT TO authenticated
  USING (public.is_account_member(account_id));

CREATE FUNCTION public.sales_call_representative(p_account_id uuid, p_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM profiles WHERE account_id = p_account_id AND user_id = p_user_id
      AND account_role IN ('owner', 'admin', 'agent')
  );
$$;

-- Serialize human actions on a conversation while allowing the cron to
-- insert a notification that references the conversation.
CREATE FUNCTION public.lock_sales_call_context(
  p_account_id uuid, p_contact_id uuid, p_conversation_id uuid, p_actor_id uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
BEGIN
  PERFORM 1 FROM conversations c
    JOIN contacts ct ON ct.id = c.contact_id AND ct.account_id = c.account_id
    WHERE c.id = p_conversation_id AND c.account_id = p_account_id AND c.contact_id = p_contact_id
    FOR NO KEY UPDATE OF c;
  IF NOT FOUND THEN RETURN false; END IF;

  PERFORM 1 FROM profiles WHERE account_id = p_account_id AND user_id = p_actor_id
    AND account_role IN ('owner', 'admin', 'agent') FOR SHARE;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION public.suggest_sales_callback(
  p_account_id uuid, p_contact_id uuid, p_conversation_id uuid,
  p_message_id uuid, p_quote text, p_memory_cutoff timestamptz
) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  thread conversations%ROWTYPE;
  inbound messages%ROWTYPE;
BEGIN
  SELECT c.* INTO thread FROM conversations c
    JOIN contacts ct ON ct.id = c.contact_id AND ct.account_id = c.account_id
    WHERE c.id = p_conversation_id AND c.account_id = p_account_id AND c.contact_id = p_contact_id
    FOR NO KEY UPDATE OF c;
  IF NOT FOUND OR thread.status = 'closed' OR thread.ai_autoreply_disabled
    OR thread.ai_memory_cleared_at IS DISTINCT FROM p_memory_cutoff
    OR NOT EXISTS (SELECT 1 FROM sales_configs WHERE account_id = p_account_id AND settings #>> '{enabled,win}' = 'true')
    OR EXISTS (SELECT 1 FROM sales_follow_up_opt_outs WHERE account_id = p_account_id AND contact_id = p_contact_id)
    THEN RETURN; END IF;

  SELECT * INTO inbound FROM messages
    WHERE conversation_id = thread.id AND sender_type = 'customer'
    ORDER BY ai_context_received_at DESC, id DESC LIMIT 1;
  IF NOT FOUND OR inbound.id IS DISTINCT FROM p_message_id OR inbound.sales_meta_phone_id IS NULL
    OR (p_memory_cutoff IS NOT NULL AND inbound.ai_context_received_at <= p_memory_cutoff)
    OR inbound.content_text IS NULL OR p_quote IS NULL OR char_length(btrim(p_quote)) NOT BETWEEN 1 AND 500
    OR strpos(inbound.content_text, p_quote) = 0
    OR EXISTS (SELECT 1 FROM sales_callbacks WHERE source_message_id = p_message_id)
    OR EXISTS (SELECT 1 FROM sales_callbacks WHERE conversation_id = thread.id AND status = 'pending')
    THEN RETURN; END IF;

  UPDATE sales_callbacks SET status = 'cancelled', version = version + 1, updated_at = now()
    WHERE conversation_id = thread.id AND status = 'suggested';
  INSERT INTO sales_callbacks (account_id, contact_id, conversation_id, source_message_id, source_quote, status)
    VALUES (p_account_id, p_contact_id, thread.id, p_message_id, p_quote, 'suggested')
    ON CONFLICT (source_message_id) DO NOTHING;
END;
$$;

CREATE FUNCTION public.create_sales_callback(
  p_account_id uuid, p_contact_id uuid, p_conversation_id uuid, p_actor_id uuid,
  p_assigned_to uuid, p_due_at timestamptz, p_note text, p_key uuid, p_suggestion_id uuid
) RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  callback uuid;
BEGIN
  IF NOT lock_sales_call_context(p_account_id, p_contact_id, p_conversation_id, p_actor_id)
    OR p_key IS NULL THEN RETURN NULL; END IF;

  SELECT id INTO callback FROM sales_callbacks WHERE account_id = p_account_id
    AND conversation_id = p_conversation_id AND created_by = p_actor_id AND request_key = p_key;
  IF FOUND THEN RETURN callback; END IF;

  IF NOT EXISTS (SELECT 1 FROM sales_configs WHERE account_id = p_account_id AND settings #>> '{enabled,win}' = 'true')
    OR NOT sales_call_representative(p_account_id, p_assigned_to)
    OR p_due_at IS NULL OR NOT isfinite(p_due_at) OR p_due_at <= now() THEN RETURN NULL; END IF;

  IF p_suggestion_id IS NOT NULL THEN
    UPDATE sales_callbacks SET status = 'pending', assigned_to = p_assigned_to, due_at = p_due_at,
      note = btrim(p_note), created_by = p_actor_id, request_key = p_key, version = version + 1, updated_at = now()
      WHERE id = p_suggestion_id AND conversation_id = p_conversation_id AND status = 'suggested'
      RETURNING id INTO callback;
  ELSE
    INSERT INTO sales_callbacks (account_id, contact_id, conversation_id, assigned_to, due_at, note, created_by, request_key, status)
      VALUES (p_account_id, p_contact_id, p_conversation_id, p_assigned_to, p_due_at, btrim(p_note), p_actor_id, p_key, 'pending')
      RETURNING id INTO callback;
    UPDATE sales_callbacks SET status = 'cancelled', version = version + 1, updated_at = now()
      WHERE conversation_id = p_conversation_id AND status = 'suggested';
  END IF;
  RETURN callback;
END;
$$;

CREATE FUNCTION public.update_sales_callback(
  p_account_id uuid, p_contact_id uuid, p_conversation_id uuid, p_actor_id uuid,
  p_callback_id uuid, p_version integer, p_operation text, p_due_at timestamptz, p_assigned_to uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
BEGIN
  IF NOT lock_sales_call_context(p_account_id, p_contact_id, p_conversation_id, p_actor_id) THEN RETURN false; END IF;

  IF p_operation = 'reschedule' THEN
    IF NOT EXISTS (SELECT 1 FROM sales_configs WHERE account_id = p_account_id AND settings #>> '{enabled,win}' = 'true')
      OR NOT sales_call_representative(p_account_id, p_assigned_to)
      OR p_due_at IS NULL OR NOT isfinite(p_due_at) OR p_due_at <= now() THEN RETURN false; END IF;
    UPDATE sales_callbacks SET due_at = p_due_at, assigned_to = p_assigned_to,
      due_notified_at = NULL, overdue_notified_at = NULL, version = version + 1, updated_at = now()
      WHERE id = p_callback_id AND conversation_id = p_conversation_id AND version = p_version AND status = 'pending';
  ELSIF p_operation = 'complete' THEN
    UPDATE sales_callbacks SET status = 'completed', completed_at = now(), completed_by = p_actor_id,
      version = version + 1, updated_at = now()
      WHERE id = p_callback_id AND conversation_id = p_conversation_id AND version = p_version AND status = 'pending';
  ELSIF p_operation = 'cancel' THEN
    UPDATE sales_callbacks SET status = 'cancelled', version = version + 1, updated_at = now()
      WHERE id = p_callback_id AND conversation_id = p_conversation_id AND version = p_version
        AND status IN ('pending', 'suggested');
  ELSE
    RETURN false;
  END IF;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION public.record_sales_call(
  p_account_id uuid, p_contact_id uuid, p_conversation_id uuid, p_actor_id uuid,
  p_key uuid, p_occurred_at timestamptz, p_duration integer, p_outcome text, p_notes text,
  p_next_action text, p_callback_id uuid, p_callback_version integer
) RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  call_id uuid;
  contact_note_id uuid;
BEGIN
  IF NOT lock_sales_call_context(p_account_id, p_contact_id, p_conversation_id, p_actor_id) THEN RETURN NULL; END IF;

  SELECT id INTO call_id FROM sales_call_logs WHERE account_id = p_account_id
    AND conversation_id = p_conversation_id AND recorded_by = p_actor_id AND request_key = p_key;
  IF FOUND THEN RETURN call_id; END IF;

  IF NOT EXISTS (SELECT 1 FROM sales_configs WHERE account_id = p_account_id AND settings #>> '{enabled,coach}' = 'true')
    OR p_key IS NULL OR p_occurred_at IS NULL OR NOT isfinite(p_occurred_at)
    OR p_occurred_at > now() + interval '1 minute'
    OR p_duration IS NULL OR p_duration NOT BETWEEN 0 AND 86400
    OR p_outcome IS NULL OR char_length(btrim(p_outcome)) NOT BETWEEN 1 AND 160
    OR char_length(p_notes) > 4000 OR char_length(p_next_action) > 500 THEN RETURN NULL; END IF;

  IF p_callback_id IS NOT NULL AND NOT update_sales_callback(
    p_account_id, p_contact_id, p_conversation_id, p_actor_id,
    p_callback_id, p_callback_version, 'complete', NULL, NULL
  ) THEN RETURN NULL; END IF;

  IF btrim(p_notes) <> '' THEN
    INSERT INTO contact_notes (account_id, contact_id, user_id, note_text)
      VALUES (p_account_id, p_contact_id, p_actor_id, btrim(p_notes)) RETURNING id INTO contact_note_id;
  END IF;

  INSERT INTO sales_call_logs (account_id, contact_id, conversation_id, recorded_by, callback_id,
    note_id, request_key, occurred_at, duration_seconds, outcome, next_action)
    VALUES (p_account_id, p_contact_id, p_conversation_id, p_actor_id, p_callback_id,
      contact_note_id, p_key, p_occurred_at, p_duration, btrim(p_outcome), btrim(p_next_action))
    RETURNING id INTO call_id;
  RETURN call_id;
END;
$$;

ALTER TABLE public.notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'sales_high_intent', 'callback_due', 'callback_overdue'));

CREATE FUNCTION public.notify_sales_callbacks() RETURNS integer
LANGUAGE sql SECURITY INVOKER SET search_path = public AS $$
  WITH due AS (
    SELECT c.id, c.due_at <= now() - interval '1 hour' AS overdue
    FROM sales_callbacks c
    JOIN sales_configs s ON s.account_id = c.account_id AND s.settings #>> '{enabled,win}' = 'true'
    JOIN profiles rep ON rep.user_id = c.assigned_to AND rep.account_id = c.account_id
      AND rep.account_role IN ('owner', 'admin', 'agent')
    WHERE c.status = 'pending' AND c.due_at <= now() AND c.overdue_notified_at IS NULL
      AND (c.due_notified_at IS NULL OR c.due_at <= now() - interval '1 hour')
    ORDER BY c.due_at LIMIT 50 FOR UPDATE OF c SKIP LOCKED FOR SHARE OF rep SKIP LOCKED
  ), marked AS (
    UPDATE sales_callbacks c SET due_notified_at = coalesce(c.due_notified_at, now()),
      overdue_notified_at = CASE WHEN due.overdue THEN now() END
      FROM due WHERE c.id = due.id
    RETURNING c.*, due.overdue
  ), inserted AS (
    INSERT INTO notifications (account_id, user_id, type, conversation_id, contact_id, title, body)
    SELECT m.account_id, m.assigned_to, CASE WHEN m.overdue THEN 'callback_overdue' ELSE 'callback_due' END,
      m.conversation_id, m.contact_id, CASE WHEN m.overdue THEN 'Callback overdue' ELSE 'Callback due' END,
      concat_ws(E'\n', coalesce(nullif(ct.name, ''), nullif(ct.phone, '')), nullif(m.note, ''))
    FROM marked m JOIN contacts ct ON ct.id = m.contact_id AND ct.account_id = m.account_id
    RETURNING id
  )
  SELECT count(*)::integer FROM inserted;
$$;

-- Preserve manual work while discarding the assistant's evidence on a memory reset.
CREATE FUNCTION public.clear_callback_suggestion_memory() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE sales_callbacks SET source_quote = NULL, source_message_id = NULL,
    status = CASE WHEN status = 'suggested' THEN 'cancelled' ELSE status END,
    version = version + 1, updated_at = now()
    WHERE conversation_id = NEW.id AND (source_quote IS NOT NULL OR source_message_id IS NOT NULL);
  RETURN NEW;
END;
$$;
CREATE TRIGGER clear_callback_suggestion_memory AFTER UPDATE OF ai_memory_cleared_at ON public.conversations
  FOR EACH ROW WHEN (NEW.ai_memory_cleared_at IS DISTINCT FROM OLD.ai_memory_cleared_at)
  EXECUTE FUNCTION public.clear_callback_suggestion_memory();

REVOKE ALL ON FUNCTION public.sales_call_representative(uuid, uuid),
  public.lock_sales_call_context(uuid, uuid, uuid, uuid),
  public.suggest_sales_callback(uuid, uuid, uuid, uuid, text, timestamptz),
  public.create_sales_callback(uuid, uuid, uuid, uuid, uuid, timestamptz, text, uuid, uuid),
  public.update_sales_callback(uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz, uuid),
  public.record_sales_call(uuid, uuid, uuid, uuid, uuid, timestamptz, integer, text, text, text, uuid, integer),
  public.notify_sales_callbacks() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sales_call_representative(uuid, uuid),
  public.lock_sales_call_context(uuid, uuid, uuid, uuid),
  public.suggest_sales_callback(uuid, uuid, uuid, uuid, text, timestamptz),
  public.create_sales_callback(uuid, uuid, uuid, uuid, uuid, timestamptz, text, uuid, uuid),
  public.update_sales_callback(uuid, uuid, uuid, uuid, uuid, integer, text, timestamptz, uuid),
  public.record_sales_call(uuid, uuid, uuid, uuid, uuid, timestamptz, integer, text, text, text, uuid, integer),
  public.notify_sales_callbacks() TO service_role;

-- Preserve callback and call history during invitation redemption.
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
    UNION ALL SELECT 1 FROM sales_callbacks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM sales_call_logs WHERE account_id = v_old_account_id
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
