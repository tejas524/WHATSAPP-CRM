import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { buildConversationContext } from '@/lib/ai/context'
import { retrieveKnowledge } from '@/lib/ai/knowledge'
import { generateProviderText, generateReply } from '@/lib/ai/generate'
import { buildSystemPrompt } from '@/lib/ai/defaults'
import { latestUserMessage } from '@/lib/ai/query'
import { logAiUsage } from '@/lib/ai/usage'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { AiError } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'
import { loadSalesConfig } from '@/lib/sales/config-store'
import { loadCoachPlaybook, parseCoachDraft } from '@/lib/sales/coach'
import { usesWati } from '@/lib/whatsapp/wati'

const t = getT('Api')

/**
 * POST /api/ai/draft  (agent+)
 *
 * Body: { conversation_id }
 * Returns: { draft } — a suggested reply for the agent to edit + send.
 *
 * Uses the account's configured provider/key (BYO). Read-only: it never
 * sends or stores anything, just hands text back to the composer.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const userLimit = checkRateLimit(`ai-draft:${userId}`, RATE_LIMITS.aiDraft)
    if (!userLimit.success) return rateLimitResponse(userLimit)
    // Also cap the whole team's draws on the shared BYO provider key.
    const accountLimit = checkRateLimit(
      `ai-draft-acct:${accountId}`,
      RATE_LIMITS.aiDraftAccount,
    )
    if (!accountLimit.success) return rateLimitResponse(accountLimit)

    const body = await request.json().catch(() => null)
    const conversationId =
      body && typeof body.conversation_id === 'string' ? body.conversation_id : ''
    if (!conversationId) {
      return NextResponse.json(
        { error: t('ai.conversationIdRequired') },
        { status: 400 },
      )
    }

    // RLS scopes the SSR client to the caller's account, so a missing
    // row means "not yours / not found" either way.
    const { data: conversation, error: convErr } = await supabase
      .from('conversations')
      .select('id, contact_id, last_inbound_at, ai_memory_cleared_at')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle()
    if (convErr) {
      console.error('[ai/draft] conversation lookup error:', convErr)
      return NextResponse.json({ error: t('common.failedToLoadConversation') }, { status: 500 })
    }
    if (!conversation) {
      return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      // Decrypt failure — surface distinctly from "not configured".
      console.error('[ai/draft] loadAiConfig error:', err)
      throw new AiError(t('ai.storedKeyUndecryptable'), {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config) {
      return NextResponse.json(
        {
          error: t('ai.notConfigured'),
          code: 'ai_not_configured',
        },
        { status: 400 },
      )
    }

    const messages = await buildConversationContext(supabase, conversationId, undefined, conversation.ai_memory_cleared_at)
    // Nothing to draft from — a brand-new thread with no customer text
    // would otherwise produce a nonsensical reply-to-nothing.
    if (messages.length === 0) {
      return NextResponse.json(
        {
          error: t('ai.noMessages'),
          code: 'no_messages',
        },
        { status: 400 },
      )
    }

    // Ground the draft in the account's knowledge base (best-effort —
    // returns [] when there's no KB or retrieval fails).
    const latestCustomer = latestUserMessage(messages)
    const [knowledge, sales] = await Promise.all([
      retrieveKnowledge(supabase, accountId, config, latestCustomer),
      usesWati(accountId) ? null : loadSalesConfig(supabase, accountId).catch(() => null),
    ])
    const coach = sales?.enabled.coach === true
    const playbook = sales?.enabled.coach && conversation.contact_id
      ? await loadCoachPlaybook(supabase, { accountId, conversationId, contactId: conversation.contact_id }, sales.playbooks)
        .catch(() => null)
      : null

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: coach ? 'sales' : 'draft',
      knowledge,
    })

    const { text, usage } = coach
      ? await generateProviderText({
        config, messages,
        systemPrompt: [
          systemPrompt,
          'Return only JSON with keys "draft" and "objectionQuote". Write an editable customer-facing reply in draft. If the latest customer message states a genuine objection or hesitation, acknowledge it in the draft and copy its exact wording into objectionQuote (up to 500 characters). Otherwise return null for objectionQuote. Do not invent discounts, commitments, or completed actions.',
          playbook ? `Stage guidance for this conversation. Use the relevant guidance when it helps answer the customer: ${JSON.stringify({
            stage: playbook.stageName, questions: playbook.questions, nextAction: playbook.nextAction,
          })}` : '',
        ].join('\n\n'),
      })
      : await generateReply({ config, systemPrompt, messages })

    // Record spend on the account's BYO key. Best-effort + via the
    // service role (the log has no `authenticated` INSERT policy). This
    // must not fail or delay the draft the agent is waiting on, so:
    //  - the whole thing is wrapped (constructing the admin client throws
    //    if the service-role key is unset — that must not 500 the draft);
    //  - it's fire-and-forget (`void`), not awaited, so the response
    //    isn't held for a DB round-trip.
    try {
      void logAiUsage(supabaseAdmin(), {
        accountId,
        conversationId,
        mode: 'draft',
        provider: config.provider,
        model: config.model,
        usage,
      })
    } catch (logErr) {
      console.error('[ai/draft] usage log skipped:', logErr)
    }

    const { data: latest, error: latestError } = await supabase
      .from('conversations')
      .select('ai_memory_cleared_at, last_inbound_at')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle()
    if (latestError) throw latestError
    if (!latest || latest.ai_memory_cleared_at !== conversation.ai_memory_cleared_at
      || (coach && latest.last_inbound_at !== conversation.last_inbound_at)) {
      return NextResponse.json({ error: t('ai.noMessages'), code: 'no_messages' }, { status: 409 })
    }

    return NextResponse.json(coach
      ? parseCoachDraft(text, messages.some(({ role }) => role === 'user') ? latestCustomer : undefined)
      : { draft: text })
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      )
    }
    return toErrorResponse(err)
  }
}
