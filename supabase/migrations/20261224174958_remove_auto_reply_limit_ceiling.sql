ALTER TABLE public.ai_configs
  DROP CONSTRAINT ai_configs_auto_reply_max_per_conversation_check,
  ADD CONSTRAINT ai_configs_auto_reply_max_per_conversation_check
    CHECK (auto_reply_max_per_conversation >= 1);
