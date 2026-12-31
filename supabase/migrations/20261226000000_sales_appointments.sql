CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE public.sales_appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  request_key uuid NOT NULL,
  type_name text NOT NULL CHECK (char_length(type_name) BETWEEN 1 AND 80),
  time_zone text NOT NULL,
  starts_at timestamptz NOT NULL CHECK (isfinite(starts_at)),
  ends_at timestamptz NOT NULL CHECK (isfinite(ends_at) AND ends_at > starts_at),
  status text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'confirmed', 'cancelled')),
  version integer NOT NULL DEFAULT 1,
  UNIQUE (account_id, created_by, request_key),
  EXCLUDE USING gist (account_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&)
    WHERE (status IN ('booked', 'confirmed'))
);
CREATE INDEX sales_appointments_contact ON public.sales_appointments (account_id, contact_id, starts_at DESC);

ALTER TABLE public.sales_appointments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sales_appointments FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.sales_appointments TO authenticated, service_role;
CREATE POLICY sales_appointments_read ON public.sales_appointments FOR SELECT TO authenticated
  USING (public.is_account_member(account_id));

-- Business dates are local to Sales Configuration. Generate candidates on the
-- local clock and reject slots that cannot round-trip across a clock change.
CREATE FUNCTION public.sales_appointment_slots(
  p_account_id uuid, p_type text, p_from date, p_until date, p_exclude uuid DEFAULT NULL
) RETURNS TABLE (starts_at timestamptz, ends_at timestamptz)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  WITH schedule AS (
    SELECT settings->>'timeZone' AS zone, hours.day, hours."opensAt" AS opens, hours."closesAt" AS closes,
      make_interval(mins => kind."durationMinutes") AS duration
    FROM sales_configs
    CROSS JOIN LATERAL jsonb_to_recordset(settings->'appointmentTypes') AS kind(name text, "durationMinutes" integer)
    CROSS JOIN LATERAL jsonb_to_recordset(settings->'businessHours') AS hours(day integer, "opensAt" time, "closesAt" time)
    WHERE account_id = p_account_id AND settings #>> '{enabled,win}' = 'true' AND kind.name = p_type
      AND p_until - p_from BETWEEN 1 AND 7
  )
  SELECT candidate.start_at, candidate.end_at
  FROM schedule
  CROSS JOIN LATERAL generate_series(0, LEAST(7, p_until - p_from) - 1) AS days(offset_days)
  CROSS JOIN LATERAL generate_series(
    p_from + days.offset_days + schedule.opens,
    p_from + days.offset_days + schedule.closes - schedule.duration, schedule.duration
  ) AS slot(local_start)
  CROSS JOIN LATERAL (SELECT slot.local_start AT TIME ZONE schedule.zone AS start_at,
    (slot.local_start + schedule.duration) AT TIME ZONE schedule.zone AS end_at) AS candidate
  WHERE extract(dow FROM p_from + days.offset_days) = schedule.day
    AND candidate.start_at > now()
    AND candidate.start_at AT TIME ZONE schedule.zone = slot.local_start
    AND candidate.end_at AT TIME ZONE schedule.zone = slot.local_start + schedule.duration
    AND candidate.end_at - candidate.start_at = schedule.duration
    AND NOT EXISTS (
      SELECT 1 FROM sales_appointments booked
      WHERE booked.account_id = p_account_id AND booked.status IN ('booked', 'confirmed')
        AND booked.id IS DISTINCT FROM p_exclude
        AND booked.starts_at < candidate.end_at AND booked.ends_at > candidate.start_at
    )
  ORDER BY candidate.start_at;
$$;

-- All table writes go through this function. The exclusion constraint fences
-- cross-conversation races after the availability check.
CREATE FUNCTION public.write_sales_appointment(
  p_account_id uuid, p_contact_id uuid, p_conversation_id uuid, p_actor_id uuid,
  p_operation text, p_appointment_id uuid, p_version integer, p_key uuid,
  p_type text, p_starts_at timestamptz, p_ends_at timestamptz
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  appointment sales_appointments%ROWTYPE;
  config jsonb;
  business_date date;
BEGIN
  IF NOT lock_sales_call_context(p_account_id, p_contact_id, p_conversation_id, p_actor_id)
    OR p_operation IS NULL OR p_operation NOT IN ('book', 'reschedule', 'confirm', 'cancel')
  THEN RETURN NULL; END IF;

  IF p_operation = 'book' THEN
    IF p_key IS NULL THEN RETURN NULL; END IF;
    SELECT * INTO appointment FROM sales_appointments
      WHERE account_id = p_account_id AND created_by = p_actor_id AND request_key = p_key;
    IF FOUND THEN
      IF appointment.conversation_id = p_conversation_id AND appointment.status IN ('booked', 'confirmed')
        AND appointment.type_name = p_type
        AND appointment.starts_at = p_starts_at AND appointment.ends_at = p_ends_at
      THEN RETURN appointment.id; END IF;
      RETURN NULL;
    END IF;
  ELSE
    SELECT * INTO appointment FROM sales_appointments
      WHERE id = p_appointment_id AND account_id = p_account_id AND contact_id = p_contact_id
        AND conversation_id = p_conversation_id AND version = p_version
        AND status IN ('booked', 'confirmed') AND starts_at > now() FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;

  IF p_operation IN ('book', 'reschedule') THEN
    SELECT settings INTO config FROM sales_configs WHERE account_id = p_account_id FOR SHARE;
    IF config #>> '{enabled,win}' IS DISTINCT FROM 'true' OR p_type IS NULL
      OR p_starts_at IS NULL OR p_ends_at IS NULL OR NOT isfinite(p_starts_at) OR NOT isfinite(p_ends_at)
      OR p_starts_at <= now() OR p_ends_at <= p_starts_at
    THEN RETURN NULL; END IF;
    business_date := (p_starts_at AT TIME ZONE (config->>'timeZone'))::date;
    IF NOT EXISTS (
      SELECT 1 FROM sales_appointment_slots(p_account_id, p_type, business_date, business_date + 1, appointment.id) s
      WHERE s.starts_at = p_starts_at AND s.ends_at = p_ends_at
    ) THEN RETURN NULL; END IF;
  END IF;

  CASE p_operation
    WHEN 'book' THEN
      INSERT INTO sales_appointments (account_id, contact_id, conversation_id, created_by, request_key,
        type_name, time_zone, starts_at, ends_at)
      VALUES (p_account_id, p_contact_id, p_conversation_id, p_actor_id, p_key,
        p_type, config->>'timeZone', p_starts_at, p_ends_at)
      RETURNING id INTO appointment.id;
    WHEN 'reschedule' THEN
      UPDATE sales_appointments SET type_name = p_type, starts_at = p_starts_at, ends_at = p_ends_at,
        time_zone = config->>'timeZone', status = 'booked', version = version + 1 WHERE id = appointment.id;
    WHEN 'confirm' THEN
      UPDATE sales_appointments SET status = 'confirmed', version = version + 1
        WHERE id = appointment.id AND status = 'booked';
    WHEN 'cancel' THEN
      UPDATE sales_appointments SET status = 'cancelled', version = version + 1 WHERE id = appointment.id;
  END CASE;

  IF p_operation IN ('book', 'reschedule') THEN
    PERFORM cancel_sales_follow_ups(p_account_id, p_contact_id, p_conversation_id, 'appointment');
  END IF;
  RETURN appointment.id;
END;
$$;

-- Subsequent inbound replies must not re-enroll the same conversation while
-- a reservation is active. The inbound trigger and booking lock the same thread.
CREATE FUNCTION public.skip_booked_sales_follow_up() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM sales_appointments a WHERE a.account_id = NEW.account_id AND a.contact_id = NEW.contact_id
      AND a.status IN ('booked', 'confirmed') AND a.ends_at > now()
  ) THEN RETURN NULL; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER skip_booked_sales_follow_up BEFORE INSERT ON public.sales_follow_ups
  FOR EACH ROW EXECUTE FUNCTION public.skip_booked_sales_follow_up();

REVOKE EXECUTE ON FUNCTION public.sales_appointment_slots(uuid, text, date, date, uuid),
  public.write_sales_appointment(uuid, uuid, uuid, uuid, text, uuid, integer, uuid, text, timestamptz, timestamptz),
  public.skip_booked_sales_follow_up() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sales_appointment_slots(uuid, text, date, date, uuid),
  public.write_sales_appointment(uuid, uuid, uuid, uuid, text, uuid, integer, uuid, text, timestamptz, timestamptz)
  TO service_role;

-- Preserve the appointment calendar during invitation redemption.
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
    UNION ALL SELECT 1 FROM sales_appointments WHERE account_id = v_old_account_id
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
