BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a7000000-0000-4000-8000-000000000001', 'sales-rep@ci.test'),
  ('a7000000-0000-4000-8000-000000000002', 'other-sales-rep@ci.test');

DO $$
DECLARE
  rep uuid := 'a7000000-0000-4000-8000-000000000001';
  outsider uuid := 'a7000000-0000-4000-8000-000000000002';
  account uuid := (SELECT account_id FROM profiles WHERE user_id = rep);
  contact uuid;
  thread uuid;
  consent uuid;
  field uuid;
  template uuid;
  inquiry uuid;
  enrollment uuid;
  callback uuid;
  appointment uuid;
  slot_start timestamptz := (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day 10 hours') AT TIME ZONE 'UTC';
  score jsonb;
  claim jsonb;
  report record;
BEGIN
  INSERT INTO contacts (account_id, user_id, phone, name)
    VALUES (account, rep, '15550007001', 'Taylor') RETURNING id INTO contact;
  INSERT INTO conversations (account_id, user_id, contact_id)
    VALUES (account, rep, contact) RETURNING id INTO thread;
  INSERT INTO tags (account_id, user_id, name)
    VALUES (account, rep, 'WhatsApp consent') RETURNING id INTO consent;
  INSERT INTO contact_tags (contact_id, tag_id) VALUES (contact, consent);
  INSERT INTO custom_fields (account_id, user_id, field_name)
    VALUES (account, rep, 'Course') RETURNING id INTO field;
  INSERT INTO message_templates (account_id, user_id, name, body_text, status, meta_template_id)
    VALUES (account, rep, 'check_in', 'Hello {{1}}, following up on {{2}}.', 'APPROVED', 'fixture-template')
    RETURNING id INTO template;
  INSERT INTO whatsapp_config (account_id, user_id, phone_number_id, access_token, status)
    VALUES (account, rep, '70001', 'fixture-token', 'connected');
  INSERT INTO sales_configs (account_id, settings) VALUES (account, jsonb_build_object(
    'enabled', '{"save":true,"win":true,"coach":true}'::jsonb,
    'qualifiedThreshold', 60, 'highIntentThreshold', 90, 'timeZone', 'UTC', 'businessHours', '[]'::jsonb,
    'qualificationFieldIds', jsonb_build_array(field), 'stageRules', '[]'::jsonb,
    'scoringRules', jsonb_build_array(jsonb_build_object('kind', 'field_present', 'fieldId', field, 'points', 75)),
    'appointmentTypes', '[{"name":"Consultation","durationMinutes":30}]'::jsonb,
    'followUp', jsonb_build_object('consentTagId', consent, 'delayHours', 1, 'maxAttempts', 2,
      'recoveryAfterHours', 2, 'sequenceTemplate', jsonb_build_object('templateId', template,
        'parameters', jsonb_build_array('contact_name', field)),
      'recoveryTemplate', jsonb_build_object('templateId', template,
        'parameters', jsonb_build_array('contact_name', field)))
  ));

  SET LOCAL ROLE service_role;

  INSERT INTO messages (conversation_id, sender_type, sales_meta_phone_id, content_text, created_at, ai_context_received_at)
    VALUES (thread, 'customer', '70001', 'I want the beginner course. Please call me.',
      now() - interval '4 hours', now() - interval '4 hours')
    RETURNING id INTO inquiry;
  INSERT INTO messages (conversation_id, sender_type, sender_id, content_text, created_at)
    VALUES (thread, 'agent', rep, 'I can help.', now() - interval '3 hours 55 minutes');
  score := apply_save_turn(account, thread, contact, inquiry, NULL,
    jsonb_build_array(jsonb_build_object('fieldId', field, 'value', 'beginner course', 'evidence',
      jsonb_build_object('messageId', inquiry, 'quote', 'I want the beginner course.'))),
    '{"intent":"interested"}');
  IF score->>'score' IS DISTINCT FROM '75' THEN RAISE EXCEPTION 'SAVE did not qualify Meta enquiry'; END IF;

  UPDATE sales_follow_ups SET run_at = now() WHERE inbound_id = inquiry AND kind = 'sequence'
    RETURNING id INTO enrollment;
  claim := claim_sales_follow_up(enrollment);
  IF claim->'parameters' IS DISTINCT FROM '["Taylor","beginner course"]'::jsonb THEN
    RAISE EXCEPTION 'WIN did not personalize the Meta attempt (parameters %, status %, reason %)',
      claim->'parameters', (SELECT status FROM sales_follow_ups WHERE id = enrollment),
      (SELECT stop_reason FROM sales_follow_ups WHERE id = enrollment);
  END IF;
  IF claim_sales_follow_up(enrollment) IS NOT NULL THEN
    RAISE EXCEPTION 'WIN did not fence the Meta attempt';
  END IF;
  PERFORM finish_sales_follow_up(enrollment, 1, 'accepted', 'wamid.sales-integration');

  PERFORM suggest_sales_callback(account, contact, thread, inquiry, 'Please call me.', NULL);
  callback := create_sales_callback(account, contact, thread, rep, rep, now() + interval '30 minutes', '',
    gen_random_uuid(), (SELECT id FROM sales_callbacks WHERE source_message_id = inquiry));
  IF callback IS NULL OR NOT EXISTS (SELECT 1 FROM coach_pending_actions(account)
    WHERE conversation_id = thread AND due_at = now() + interval '30 minutes')
    OR record_sales_call(account, contact, thread, rep, gen_random_uuid(), now(), 60,
      'Discussed course', 'Customer asked for an appointment.', 'Book a consultation', callback, 2) IS NULL THEN
    RAISE EXCEPTION 'WIN callback did not reach COACH call tracking';
  END IF;

  UPDATE sales_configs SET settings = jsonb_set(settings, '{businessHours}', jsonb_build_array(
    jsonb_build_object('day', extract(dow FROM slot_start AT TIME ZONE 'UTC'), 'opensAt', '10:00', 'closesAt', '12:00')
  )) WHERE account_id = account;
  appointment := write_sales_appointment(account, contact, thread, rep, 'book', NULL, NULL,
    gen_random_uuid(), 'Consultation', slot_start, slot_start + interval '30 minutes');
  IF appointment IS NULL OR (SELECT count(*) FROM sales_follow_ups
    WHERE inbound_id = inquiry AND status = 'cancelled' AND stop_reason = 'appointment') <> 2 THEN
    RAISE EXCEPTION 'WIN appointment did not stop follow-up and recovery';
  END IF;
  INSERT INTO messages (conversation_id, sender_type, sales_meta_phone_id, content_text)
    VALUES (thread, 'customer', '70001', 'Thank you.');
  IF (SELECT count(*) FROM sales_follow_ups WHERE conversation_id = thread) <> 2 THEN
    RAISE EXCEPTION 'a booked lead was re-enrolled';
  END IF;

  UPDATE conversations SET assigned_agent_id = rep WHERE id = thread;
  SELECT * INTO report FROM coach_performance(account, now() - interval '1 day') WHERE user_id = rep;
  IF report.median_reply_minutes IS DISTINCT FROM 5::double precision
    OR report.qualified IS DISTINCT FROM 1::bigint OR report.callbacks IS DISTINCT FROM 1::bigint
    OR report.follow_ups IS DISTINCT FROM 1::bigint THEN
    RAISE EXCEPTION 'COACH did not aggregate the shared sales records';
  END IF;

  IF write_sales_appointment(account, contact, thread, outsider, 'confirm', appointment, 1, NULL, NULL, NULL, NULL)
    IS NOT NULL THEN RAISE EXCEPTION 'another tenant acted on the appointment'; END IF;

  INSERT INTO messages (conversation_id, sender_type, sales_meta_phone_id, content_text)
    VALUES (thread, 'customer', '70001', 'Do not contact me!');
  IF NOT EXISTS (SELECT 1 FROM sales_follow_up_opt_outs WHERE account_id = account AND contact_id = contact) THEN
    RAISE EXCEPTION 'Meta opt-out was not recorded on a booked lead';
  END IF;
  IF write_sales_appointment(account, contact, thread, rep, 'cancel', appointment, 1, NULL, NULL, NULL, NULL)
    IS DISTINCT FROM appointment THEN RAISE EXCEPTION 'test appointment could not be cancelled'; END IF;
  UPDATE conversations SET assigned_agent_id = NULL WHERE id = thread;
  INSERT INTO messages (conversation_id, sender_type, sales_meta_phone_id, content_text, created_at)
    VALUES (thread, 'customer', '70001', 'A later enquiry', now() + interval '1 second');
  IF (SELECT count(*) FROM sales_follow_ups WHERE conversation_id = thread) <> 2 THEN
    RAISE EXCEPTION 'an opt-out did not suppress enrollment after cancellation';
  END IF;

  PERFORM set_config('ci.sales_account', account::text, true);
END;
$$;

RESET ROLE;
SELECT set_config('request.jwt.claims', '{"sub":"a7000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT FROM sales_follow_ups) OR EXISTS (SELECT FROM sales_callbacks)
    OR EXISTS (SELECT FROM sales_call_logs) OR EXISTS (SELECT FROM sales_appointments)
    OR EXISTS (SELECT FROM sales_score_history) THEN
    RAISE EXCEPTION 'sales rows crossed tenant boundaries';
  END IF;
  BEGIN
    PERFORM coach_performance(current_setting('ci.sales_account')::uuid, now() - interval '1 day');
    RAISE EXCEPTION 'authenticated client bypassed the COACH report API';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF has_function_privilege('public.claim_sales_follow_up(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated client could claim a Meta send';
  END IF;
END;
$$;

ROLLBACK;
