ALTER TABLE public.conversations
  ADD COLUMN ai_memory_cleared_at timestamptz;

-- Provider timestamps can be rounded to seconds or arrive out of order.
ALTER TABLE public.messages
  ADD COLUMN ai_context_received_at timestamptz NOT NULL DEFAULT statement_timestamp();

CREATE FUNCTION public.clear_conversation_ai_memory(target_conversation_id uuid, target_account_id uuid)
RETURNS boolean
LANGUAGE sql SECURITY INVOKER SET search_path = public
AS $$
  WITH cleared AS (
    UPDATE conversations
    SET ai_memory_cleared_at = clock_timestamp(),
        ai_handoff_summary = NULL,
        ai_reply_count = 0
    WHERE id = target_conversation_id AND account_id = target_account_id
    RETURNING id
  )
  SELECT EXISTS (SELECT 1 FROM cleared);
$$;

REVOKE ALL ON FUNCTION public.clear_conversation_ai_memory(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.clear_conversation_ai_memory(uuid, uuid) TO authenticated;

CREATE FUNCTION public.claim_ai_reply_slot(
  conversation_id uuid,
  max_replies integer,
  expected_memory_cutoff timestamptz
)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  WITH claimed AS (
    UPDATE conversations
    SET ai_reply_count = ai_reply_count + 1
    WHERE id = conversation_id
      AND ai_reply_count < max_replies
      AND NOT ai_autoreply_disabled
      AND assigned_agent_id IS NULL
      AND ai_memory_cleared_at IS NOT DISTINCT FROM expected_memory_cutoff
    RETURNING id
  )
  SELECT EXISTS (SELECT 1 FROM claimed);
$$;

REVOKE ALL ON FUNCTION public.claim_ai_reply_slot(uuid, integer, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ai_reply_slot(uuid, integer, timestamptz) TO service_role;
