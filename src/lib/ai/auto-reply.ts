import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext, buildConversationContextWithEvidence, type ReferencedChatMessage } from './context'
import { applySaveTurn, loadSaveContext, type SalesSnapshot } from '@/lib/sales/save-turn'
import { interpretSalesTurn } from '@/lib/sales/interpret'
import { suggestSalesCallback } from '@/lib/sales/calls'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { buildSystemPrompt } from './defaults'
import { buildHandoffSummary } from './handoff'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import { prepareVoiceReply, transcribeVoiceNote, voiceApiKey } from './voice'
import {
  engineSendMedia,
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send'
import { MetaApiError, sendTypingIndicator } from '@/lib/whatsapp/meta-api'
import { MediaAccessError } from '@/lib/storage/media-access'
import { applyPendingMessageStatuses, type AdvancedMessage } from '@/lib/whatsapp/message-status-sync'
import { usesWati } from '@/lib/whatsapp/wati'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** Meta's wamid of the customer message we're replying to. When set,
   *  a typing indicator (which also marks it read) is shown while the
   *  reply is generated. Optional so older callers keep working. */
  inboundMessageId?: string
  metaInboundRowId?: string
  voiceNote?: { mediaId: string; rowId: string; accessToken: string }
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Called by WhatsApp webhooks once no deterministic flow has consumed the
 * message. The engine handles its own errors so a failed AI attempt leaves
 * the inbound message available for a human in the inbox.
 *
 * Shared eligibility gates (any → silent no-op):
 *   - AI off, or neither an automatic reply nor Meta sales analysis is enabled
 *   - a human owns the thread and there is no eligible WIN analysis
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - there's nothing to reply to
 *
 * The per-conversation cap limits replies. SAVE can still analyze the turn.
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
  } = args

  try {
    const db = supabaseAdmin()

    const config = await loadAiConfig(db, accountId)
    if (!config) return
    const wati = usesWati(accountId)
    const save = !wati && args.metaInboundRowId
      ? await loadSaveContext(db, accountId).catch((error) => {
        console.error('[save] settings unavailable:', error)
        return null
      })
      : null
    if (!config.autoReplyEnabled && !save) return
    const voiceKey = args.voiceNote && !wati ? voiceApiKey(accountId) : undefined
    const voice = args.voiceNote && voiceKey ? { ...args.voiceNote, apiKey: voiceKey } : null
    if (args.voiceNote && !voice) return

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    if (!wati) {
      const { data: autoResponders, error } = await db
        .from('automations')
        .select('id')
        .eq('account_id', accountId)
        .eq('is_active', true)
        .in('trigger_type', ['new_message_received', 'keyword_match'])
        .limit(1)
      if (error) throw error
      if (autoResponders && autoResponders.length > 0) return
    }

    const conversations = db.from('conversations')
    const { data: conv, error: convErr } = await (save
      ? conversations.select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count, ai_memory_cleared_at, sales_snapshot')
      : conversations.select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count, ai_memory_cleared_at'))
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return
    const win = save?.settings.enabled.win === true
    const appointmentHandoff = win && !!save?.settings.appointmentTypes?.length
    const winScoring = win && (save?.settings.scoringRules.length ?? 0) > 0
    if (conv.assigned_agent_id && !win) return
    if (conv.ai_autoreply_disabled) return // handed off / turned off here
    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound).
    const canReply = !conv.assigned_agent_id
      && config.autoReplyEnabled && conv.ai_reply_count < config.autoReplyMaxPerConversation
    if (!canReply && !save) return
    const trackLead = save?.trackLead && (!conv.assigned_agent_id || winScoring)
    // Without an existing reply or analysis, avoid transcribing only to
    // look for callback requests. Already transcribed voice turns reuse it.
    if (!canReply && !trackLead && voice) return

    const memoryCutoff = conv.ai_memory_cleared_at ?? null
    if (voice && memoryCutoff) {
      const { data: currentVoice, error } = await db.from('messages')
        .select('id')
        .eq('id', voice.rowId)
        .eq('conversation_id', conversationId)
        .gt('ai_context_received_at', memoryCutoff)
        .maybeSingle()
      if (error || !currentVoice) return
    }

    let evidence: ReferencedChatMessage[] = []
    const loadContext = async () => {
      if (!save) return buildConversationContext(db, conversationId, undefined, memoryCutoff)
      evidence = await buildConversationContextWithEvidence(db, conversationId, undefined, memoryCutoff)
      return evidence
    }
    let messages = voice ? [] : await loadContext()
    if (!voice && messages.length === 0) return
    const inboundSource = () => evidence.find(
      (message) => message.id === args.metaInboundRowId && message.role === 'user',
    )
    // Match the text opt-out phrases used by the sales enrollment trigger.
    const skipSource = (source: ReferencedChatMessage | undefined) => !source ||
      /^(stop|unsubscribe|opt[ -]?out|stop messaging me|do not contact me|don't contact me)[.! ]*$/i.test(source.content.trim())
    if (save && !voice && skipSource(inboundSource())) return
    // WIN-only analysis without an outgoing reply uses this inexpensive
    // cue before asking the model to verify a customer's request.
    if (!canReply && !trackLead && (!win ||
      !/\b(call\s+(?:me|us|back)|callback|(?:give|get)\s+(?:me\s+|us\s+)?a call|phone me|ring me|ll[aá]mame|llamarme|me llam\w*|ligue|me lig\w*)\b|전화|कॉल|फोन/iu
        .test(inboundSource()?.content ?? ''))) return
    if (save && inboundMessageId && await hasNewerInbound(db, conversationId, inboundMessageId, true)) return

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return
    }

    // Every gate has passed — we're committed to attempting a reply, so
    // show the customer "typing…" (and mark their message read) while the
    // retrieval + LLM round trips run. Meta clears the indicator after
    // 25 s or when our reply lands, whichever is first, so there's
    // nothing to undo on the handoff / no-text path. Strictly
    // best-effort: a failed indicator must never cost us the reply.
    if (inboundMessageId && !wati && canReply) {
      await showTypingIndicator(db, accountId, inboundMessageId)
    }

    let transcriptionFailed = false
    if (voice) {
      let transcript: string | undefined
      try {
        transcript = await transcribeVoiceNote(voice)
      } catch (err) {
        console.warn('[ai auto-reply] voice transcription failed:', err instanceof Error ? err.message : err)
      }
      transcriptionFailed = !transcript
      if (transcript) {
        const { error } = await db.from('messages')
          .update({ content_text: transcript })
          .eq('id', voice.rowId)
          .eq('conversation_id', conversationId)
          .eq('content_type', 'audio')
        if (error) throw error
        messages = await loadContext()
        if (messages.length === 0) return
      }
    }

    const source = inboundSource()
    if (save && voice && !transcriptionFailed && skipSource(source)) return
    // Callback-only detection needs the customer's exact words and Behaviour.
    const knowledge = !transcriptionFailed && (canReply || trackLead) ? await retrieveKnowledge(
      db,
      accountId,
      config,
      source?.content ?? latestUserMessage(messages),
    ) : []

    const previousSales = (conv as { sales_snapshot?: SalesSnapshot }).sales_snapshot
    const structured = save && args.metaInboundRowId && !transcriptionFailed
      ? await interpretSalesTurn({
        config, knowledge, messages: evidence, fields: save.fields, voice: !!voice,
        handoffConditions: save.settings.handoffConditions, replyEnabled: canReply,
        callbackMessageId: win ? args.metaInboundRowId : undefined,
        appointmentHandoff,
        summary: previousSales ? JSON.stringify({
          ...previousSales.summary,
          requirements: Object.values(previousSales.facts).map(({ label, value }) => ({ label, value })),
        }).slice(0, 2500) : undefined,
      })
      : null
    const generation = transcriptionFailed
      ? { text: "I couldn't understand that voice note. Could you send your question as a text message?", handoff: false, usage: null }
      : structured
        ? { text: structured.interpretation?.reply ?? '', handoff: structured.interpretation?.handoff ?? false, usage: structured.usage }
        : await generateReply({
          config,
          messages,
          systemPrompt: buildSystemPrompt({
            userPrompt: config.systemPrompt,
            mode: 'auto_reply',
            knowledge,
          }) + (voice ? '\nAnswer the customer’s main question first. Use one conversational sentence, about 15–20 words. If you need more information, ask one specific question. Use only confirmed business facts. Match the language of the latest voice note. For Hindi or Marathi, write a natural reply in Devanagari, including localized weekdays and times. For mixed Hindi and English, preserve the natural mix and keep English words in Latin script.' : ''),
        })
    const appointmentRequest = appointmentHandoff && structured?.interpretation?.request === 'appointment'
    // A representative checks the calendar. A proposed model reply cannot
    // confirm, change, or cancel an appointment.
    const { text, handoff, usage } = appointmentRequest
      ? { ...generation, text: '', handoff: true }
      : generation

    // Record token spend on the account's BYO key. Fire-and-forget so it
    // never adds latency to the customer-facing send: `logAiUsage`
    // swallows its own errors, so the floating promise can't reject.
    // Logged regardless of handoff — the provider call happened either
    // way.
    if (!transcriptionFailed) void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })

    if (structured && !structured.interpretation) return
    let savedSnapshot: SalesSnapshot | undefined
    if (structured?.interpretation && args.metaInboundRowId) {
      const ctx = {
        provider: 'meta', accountId, contactId, conversationId, actorId: null,
      } as const
      const quote = structured.interpretation.callbackQuote
      if (win && quote) {
        await suggestSalesCallback(db, ctx, args.metaInboundRowId, quote, memoryCutoff).catch(() => {
          console.error('[win] callback suggestion could not be stored')
        })
      }
      if (trackLead) {
        const snapshot = await applySaveTurn(db, ctx, args.metaInboundRowId, memoryCutoff, structured.interpretation).catch((error) => {
          console.error('[save] persistence failed:', error)
          return undefined
        })
        // A null result means the transaction found a stale or ineligible turn.
        if (snapshot === null) return
        savedSnapshot = snapshot
      }
    }
    if (!canReply) return

    if (handoff || !text) {
      if (voice && !(await canStillReplyToVoice(db, conversationId, inboundMessageId))) return
      if (save && inboundMessageId && await hasNewerInbound(db, conversationId, inboundMessageId, true)) return
      // The model can't (or shouldn't) answer — stop auto-replying on
      // this thread and hand it to a human. We (a) pause the bot here
      // (sticky until re-enabled), (b) route the conversation to the
      // configured handoff agent — null leaves it in the shared queue —
      // and (c) leave a short internal note so whoever picks it up has
      // context. Assigning fires the `on_conversation_assigned` trigger,
      // which notifies the agent.
      const summary = buildHandoffSummary({
        messages,
        replyCount: conv.ai_reply_count ?? 0,
        sales: savedSnapshot,
      })
      const { data: paused, error: pauseError } = await db
        .from('conversations')
        .update({ ai_autoreply_disabled: true, ai_handoff_summary: summary })
        .eq('id', conversationId)
        .eq('ai_autoreply_disabled', false)
        .is('assigned_agent_id', null)
        .filter('ai_memory_cleared_at', memoryCutoff ? 'eq' : 'is', memoryCutoff ?? 'null')
        .select('id')
        .maybeSingle()
      if (pauseError) throw pauseError
      if (!paused) return

      if (handoff) {
        const notice = text || (/\p{Script=Devanagari}/u.test(latestUserMessage(messages) ?? '')
          ? 'हमारे सलाहकार जल्द ही आपसे संपर्क करेंगे।'
          : 'Our consultant will contact you shortly.')
        try {
          await engineSendText({ accountId, userId: configOwnerUserId, conversationId, contactId, text: notice, aiGenerated: true })
        } catch (err) {
          console.error('[ai auto-reply] handoff notice send failed:', err)
        }
      }
      // Only set the assignee when a target is configured AND the thread
      // isn't already owned — never stomp an existing human assignment.
      if (config.handoffAgentId) {
        await db
          .from('conversations')
          .update({ assigned_agent_id: config.handoffAgentId })
          .eq('id', conversationId)
          .filter('ai_memory_cleared_at', memoryCutoff ? 'eq' : 'is', memoryCutoff ?? 'null')
          .is('assigned_agent_id', null)
      }
      return
    }

    if (
      inboundMessageId &&
      (await hasNewerInbound(db, conversationId, inboundMessageId, !!save))
    ) {
      return
    }

    let voiceLink: string | undefined
    if (voice && !transcriptionFailed) {
      try {
        voiceLink = await prepareVoiceReply({ storage: db.storage, accountId, rowId: voice.rowId, text, apiKey: voice.apiKey })
      } catch (err) {
        console.warn('[ai auto-reply] voice preparation failed, sending text:', err instanceof Error ? err.message : err)
      }
    }

    // Voice processing can take several seconds. Yield if a teammate took
    // over or a more recent message arrived while the audio was prepared.
    if (voice && !(await canStillReplyToVoice(db, conversationId, inboundMessageId))) return

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
        expected_memory_cutoff: memoryCutoff,
      },
    )
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
      return
    }
    if (claimed !== true) return

    const sendArgs = {
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      aiGenerated: true,
    }
    if (voiceLink && voice) {
      let sentVoice: Awaited<ReturnType<typeof engineSendMedia>> | undefined
      try {
        sentVoice = await engineSendMedia({
          ...sendArgs,
          kind: 'audio',
          link: voiceLink,
          voice: true,
          caption: text,
          replyToMessageId: voice.rowId,
          contextMessageId: inboundMessageId,
        })
      } catch (err) {
        // A definitive rejection permits fallback. A transport or database
        // failure after posting may mean the customer already got the audio.
        const rejected = err instanceof MediaAccessError || (err instanceof MetaApiError &&
          err.httpStatus >= 400 && err.httpStatus < 500 && err.httpStatus !== 408)
        if (!rejected) throw err
        console.warn('[ai auto-reply] voice send rejected, sending text')
        if (!(await canStillReplyToVoice(db, conversationId, inboundMessageId, memoryCutoff))) return
      }
      if (sentVoice) {
        const advanced = await applyPendingMessageStatuses(db, accountId, sentVoice.whatsapp_message_id)
        await fallbackFailedVoiceReplies(accountId, advanced)
        return
      }
    }
    await engineSendText({ ...sendArgs, text })
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}

/** Only the handler that advances an outbound voice note to failed may send its fallback. */
export async function fallbackFailedVoiceReplies(accountId: string, candidates: AdvancedMessage[]): Promise<void> {
  if (!candidates.length || !voiceApiKey(accountId) || usesWati(accountId)) return
  const db = supabaseAdmin()
  for (const { id, conversation_id: conversationId } of candidates) {
    try {
      const { data: failed, error } = await db.from('messages')
        .select('content_text, reply_to_message_id, conversations!inner(contact_id, account_id, ai_memory_cleared_at)')
        .eq('id', id)
        .eq('conversation_id', conversationId)
        .eq('conversations.account_id', accountId)
        .eq('sender_type', 'bot')
        .eq('content_type', 'audio')
        .eq('ai_generated', true)
        .eq('status', 'failed')
        .maybeSingle<{
          content_text: string | null
          reply_to_message_id: string | null
          conversations: { contact_id: string; ai_memory_cleared_at: string | null }
        }>()
      if (error) throw error
      if (!failed?.content_text || !failed.reply_to_message_id) continue

      const memoryCutoff = failed.conversations.ai_memory_cleared_at ?? null
      let inboundQuery = db.from('messages')
        .select('message_id, created_at')
        .eq('id', failed.reply_to_message_id)
        .eq('conversation_id', conversationId)
        .eq('sender_type', 'customer')
      if (memoryCutoff) inboundQuery = inboundQuery.gt('ai_context_received_at', memoryCutoff)
      const { data: inbound, error: inboundError } = await inboundQuery.maybeSingle()
      if (inboundError) throw inboundError
      if (!inbound?.message_id || Date.now() - Date.parse(inbound.created_at) >= 24 * 60 * 60 * 1000) continue
      if (!(await canStillReplyToVoice(db, conversationId, inbound.message_id, memoryCutoff))) continue

      await engineSendText({
        accountId,
        conversationId,
        contactId: failed.conversations.contact_id,
        text: failed.content_text,
        aiGenerated: true,
      })
    } catch (err) {
      console.error('[ai auto-reply] failed voice delivery fallback:', err)
    }
  }
}

async function canStillReplyToVoice(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  inboundMessageId: string | undefined,
  expectedMemoryCutoff?: string | null,
): Promise<boolean> {
  const { data, error } = await db.from('conversations')
    .select('assigned_agent_id, ai_autoreply_disabled, ai_memory_cleared_at')
    .eq('id', conversationId)
    .maybeSingle()
  if (error || !data || data.assigned_agent_id || data.ai_autoreply_disabled) return false
  if (expectedMemoryCutoff !== undefined && (data.ai_memory_cleared_at ?? null) !== expectedMemoryCutoff) return false
  return !inboundMessageId || !(await hasNewerInbound(db, conversationId, inboundMessageId))
}

async function hasNewerInbound(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  inboundMessageId: string,
  sales = false,
): Promise<boolean> {
  const query = db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
  // Match the indexed order used by SAVE and callback persistence.
  const { data, error } = await (sales
    ? query.order('ai_context_received_at', { ascending: false }).order('id', { ascending: false })
    : query.order('created_at', { ascending: false })).limit(1)
  if (error || !data || data.length === 0) return sales
  return data[0].message_id !== inboundMessageId
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  inboundMessageId: string,
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      db,
      accountId,
    )
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    })
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', err)
  }
}
