CREATE FUNCTION public.coach_pending_actions(p_account_id uuid)
RETURNS TABLE (conversation_id uuid, due_at timestamptz)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  SELECT activity.conversation_id, min(activity.due_at)
  FROM (
    SELECT c.conversation_id, c.due_at FROM sales_callbacks c
      WHERE c.account_id = p_account_id AND c.status = 'pending'
    UNION ALL
    SELECT f.conversation_id, f.run_at FROM sales_follow_ups f
      WHERE f.account_id = p_account_id AND f.status = 'pending' AND f.stop_reason IS NULL
    UNION ALL
    SELECT a.conversation_id, a.starts_at FROM sales_appointments a
      WHERE a.account_id = p_account_id AND a.status = 'booked' AND a.starts_at > now()
  ) activity
  JOIN conversations c ON c.id = activity.conversation_id AND c.account_id = p_account_id
    AND c.status <> 'closed'
  WHERE EXISTS (
    SELECT 1 FROM sales_configs WHERE account_id = p_account_id AND settings #>> '{enabled,coach}' = 'true'
  )
  GROUP BY activity.conversation_id
  ORDER BY min(activity.due_at), activity.conversation_id;
$$;

CREATE FUNCTION public.coach_performance(p_account_id uuid, p_start timestamptz)
RETURNS TABLE (
  user_id uuid, name text, median_reply_minutes double precision, qualified bigint,
  callbacks bigint, follow_ups bigint, follow_up_replies bigint, recoveries bigint,
  recovery_replies bigint, won bigint, lost bigint
)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  WITH report AS MATERIALIZED (
    SELECT (settings->>'qualifiedThreshold')::integer AS threshold
    FROM sales_configs WHERE account_id = p_account_id AND settings #>> '{enabled,coach}' = 'true'
      AND p_start BETWEEN now() - interval '92 days' AND now()
  ), threads AS MATERIALIZED (
    SELECT c.id, c.assigned_agent_id FROM conversations c CROSS JOIN report
    WHERE c.account_id = p_account_id
  ), members AS (
    SELECT p.id, p.user_id, p.full_name
    FROM profiles p CROSS JOIN report
    WHERE p.account_id = p_account_id AND p.account_role IN ('owner', 'admin', 'agent')
  ), first_questions AS (
    SELECT m.conversation_id, min(m.created_at) AS asked_at
    FROM threads t JOIN messages m ON m.conversation_id = t.id
    WHERE m.sender_type = 'customer' AND m.sales_meta_phone_id IS NOT NULL
      AND m.created_at BETWEEN p_start AND now()
    GROUP BY m.conversation_id
  ), replies AS (
    SELECT rep.user_id, percentile_cont(0.5) WITHIN GROUP (
      ORDER BY extract(epoch FROM reply.created_at - q.asked_at) / 60
    ) AS minutes
    FROM first_questions q
    CROSS JOIN LATERAL (
      SELECT m.sender_id, m.created_at FROM messages m
      WHERE m.conversation_id = q.conversation_id AND m.sender_type = 'agent'
        AND m.status IN ('sent', 'delivered', 'read') AND m.ai_generated IS NOT TRUE
        AND m.created_at > q.asked_at AND m.created_at <= now()
      ORDER BY m.created_at, m.id LIMIT 1
    ) reply
    LEFT JOIN members rep ON rep.user_id = reply.sender_id
    GROUP BY rep.user_id
  ), qualification AS (
    SELECT rep.user_id, count(*) AS total
    FROM threads t CROSS JOIN report
    JOIN LATERAL (
      SELECT min(h.recorded_at) AS first_qualified
      FROM sales_score_history h JOIN messages m ON m.id = h.message_id AND m.conversation_id = t.id
      WHERE h.conversation_id = t.id AND h.score >= report.threshold AND m.sales_meta_phone_id IS NOT NULL
    ) reached ON reached.first_qualified BETWEEN p_start AND now()
    LEFT JOIN members rep ON rep.user_id = t.assigned_agent_id
    GROUP BY rep.user_id
  ), completed_callbacks AS (
    SELECT rep.user_id, count(*) AS total FROM sales_callbacks c
    JOIN threads t ON t.id = c.conversation_id
    LEFT JOIN members rep ON rep.user_id = c.completed_by
    WHERE c.account_id = p_account_id AND c.status = 'completed' AND c.completed_at BETWEEN p_start AND now()
    GROUP BY rep.user_id
  ), attempts AS (
    SELECT t.assigned_agent_id, f.kind, f.conversation_id, a.meta_message_id, a.started_at,
      lead(a.started_at) OVER (PARTITION BY f.conversation_id ORDER BY a.started_at, a.enrollment_id, a.number) AS next_attempt_at
    FROM sales_follow_up_attempts a
    JOIN sales_follow_ups f ON f.id = a.enrollment_id AND f.account_id = p_account_id
    JOIN threads t ON t.id = f.conversation_id
    WHERE a.outcome = 'accepted' AND a.started_at BETWEEN p_start AND now()
  ), attributed AS (
    SELECT rep.user_id, a.kind, EXISTS (
      SELECT 1 FROM messages customer
      WHERE customer.conversation_id = a.conversation_id AND customer.sender_type = 'customer'
        AND customer.sales_meta_phone_id IS NOT NULL AND customer.created_at > a.started_at
        AND customer.created_at < least(a.next_attempt_at, a.started_at + interval '7 days', now())
        AND NOT EXISTS (
          SELECT 1 FROM messages sent
          WHERE sent.conversation_id = a.conversation_id AND sent.sender_type IN ('agent', 'bot')
            AND sent.status IN ('sent', 'delivered', 'read') AND sent.message_id IS DISTINCT FROM a.meta_message_id
            AND sent.created_at > a.started_at AND sent.created_at < customer.created_at
        )
    ) AS replied
    FROM attempts a LEFT JOIN members rep ON rep.user_id = a.assigned_agent_id
  ), follow_ups AS (
    SELECT user_id, count(*) AS sent, count(*) FILTER (WHERE replied) AS answered,
      count(*) FILTER (WHERE kind = 'recovery') AS recovery_sent,
      count(*) FILTER (WHERE kind = 'recovery' AND replied) AS recovery_answered
    FROM attributed GROUP BY user_id
  ), outcomes AS (
    SELECT rep.user_id, count(*) FILTER (WHERE d.status = 'won') AS won,
      count(*) FILTER (WHERE d.status = 'lost') AS lost
    FROM deals d CROSS JOIN report LEFT JOIN members rep ON rep.id = d.assigned_to
    WHERE d.account_id = p_account_id AND d.status IN ('won', 'lost') AND d.closed_at BETWEEN p_start AND now()
    GROUP BY rep.user_id
  ), representative_rows AS (
    SELECT user_id, full_name FROM members
    UNION ALL
    SELECT NULL::uuid, NULL::text
    WHERE EXISTS (
      SELECT 1 FROM replies WHERE user_id IS NULL
      UNION ALL SELECT 1 FROM qualification WHERE user_id IS NULL
      UNION ALL SELECT 1 FROM completed_callbacks WHERE user_id IS NULL
      UNION ALL SELECT 1 FROM follow_ups WHERE user_id IS NULL
      UNION ALL SELECT 1 FROM outcomes WHERE user_id IS NULL
    )
  )
  SELECT rep.user_id, rep.full_name, r.minutes, coalesce(q.total, 0), coalesce(c.total, 0),
    coalesce(f.sent, 0), coalesce(f.answered, 0), coalesce(f.recovery_sent, 0),
    coalesce(f.recovery_answered, 0), coalesce(d.won, 0), coalesce(d.lost, 0)
  FROM representative_rows rep
  LEFT JOIN replies r ON r.user_id IS NOT DISTINCT FROM rep.user_id
  LEFT JOIN qualification q ON q.user_id IS NOT DISTINCT FROM rep.user_id
  LEFT JOIN completed_callbacks c ON c.user_id IS NOT DISTINCT FROM rep.user_id
  LEFT JOIN follow_ups f ON f.user_id IS NOT DISTINCT FROM rep.user_id
  LEFT JOIN outcomes d ON d.user_id IS NOT DISTINCT FROM rep.user_id
  ORDER BY rep.user_id IS NULL, rep.full_name, rep.user_id;
$$;

REVOKE EXECUTE ON FUNCTION public.coach_pending_actions(uuid), public.coach_performance(uuid, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.coach_pending_actions(uuid), public.coach_performance(uuid, timestamptz)
  TO service_role;
