import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  buildConversationContextWithEvidence: vi.fn(),
  loadSaveContext: vi.fn(),
  applySaveTurn: vi.fn(),
  interpretSalesTurn: vi.fn(),
  suggestSalesCallback: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendMedia: vi.fn(),
  engineSendText: vi.fn(),
  voiceApiKey: vi.fn(),
  transcribeVoiceNote: vi.fn(),
  prepareVoiceReply: vi.fn(),
  applyPendingMessageStatuses: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    responderReadError: null as Error | null,
    claim: true as boolean,
    updatePayload: null as Record<string, unknown> | null,
    updates: [] as { payload: Record<string, unknown>; isNull: string[] }[],
    rpcCalls: [] as { name: string; args: unknown }[],
    latestInbound: [] as { message_id: string }[],
    transcripts: [] as string[],
    failedVoice: null as Record<string, unknown> | null,
    voiceParent: null as Record<string, unknown> | null,
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({
  buildConversationContext: h.buildConversationContext,
  buildConversationContextWithEvidence: h.buildConversationContextWithEvidence,
}))
vi.mock('@/lib/sales/save-turn', () => ({
  loadSaveContext: h.loadSaveContext, applySaveTurn: h.applySaveTurn,
}))
vi.mock('@/lib/sales/interpret', () => ({ interpretSalesTurn: h.interpretSalesTurn }))
vi.mock('@/lib/sales/calls', () => ({ suggestSalesCallback: h.suggestSalesCallback }))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('./voice', () => ({
  voiceApiKey: h.voiceApiKey,
  transcribeVoiceNote: h.transcribeVoiceNote,
  prepareVoiceReply: h.prepareVoiceReply,
}))
vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyPendingMessageStatuses: h.applyPendingMessageStatuses,
}))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendMedia: h.engineSendMedia,
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/whatsapp/meta-api')>(),
  sendTypingIndicator: h.sendTypingIndicator,
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        // .select().eq().eq().in().limit() → active auto-responders
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: h.state.responderReadError }),
        }
        return chain
      }
      if (table === 'messages') {
        let columns = ''
        const chain = {
          select: (value: string) => {
            columns = value
            return chain
          },
          eq: () => chain,
          order: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.latestInbound, error: null }),
          update: ({ content_text }: { content_text: string }) => {
            h.state.transcripts.push(content_text)
            return chain
          },
          maybeSingle: () => Promise.resolve({
            data: columns.startsWith('content_text') ? h.state.failedVoice : h.state.voiceParent,
            error: null,
          }),
        }
        return chain
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayload = { ...h.state.updatePayload, ...payload }
          const record = { payload, isNull: [] as string[] }
          h.state.updates.push(record)
          const result = Promise.resolve({ error: null })
          const filter = Object.assign(result, {
            eq: () => filter,
            filter: () => filter,
            select: () => ({ maybeSingle: async () => ({ data: { id: 'conv-1' }, error: null }) }),
            is: (column: string) => {
              record.isNull.push(column)
              return result
            },
          })
          return { eq: () => filter }
        },
      }
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: h.state.claim, error: null })
    },
  }),
}))

import { dispatchInboundToAiReply, fallbackFailedVoiceReplies } from './auto-reply'
import { MetaApiError } from '@/lib/whatsapp/meta-api'

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'wamid.inbound-1',
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

beforeEach(() => {
  h.loadSaveContext.mockResolvedValue(null)
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.responderReadError = null
  h.state.claim = true
  h.state.updatePayload = null
  h.state.updates = []
  h.state.rpcCalls = []
  h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
  h.state.transcripts = []
  h.state.failedVoice = null
  h.state.voiceParent = null
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.engineSendMedia.mockResolvedValue({ whatsapp_message_id: 'voice-reply' })
  h.voiceApiKey.mockReturnValue(undefined)
  h.transcribeVoiceNote.mockResolvedValue('How much does it cost?')
  h.prepareVoiceReply.mockResolvedValue('/api/media/chat-media/voice.ogg')
  h.applyPendingMessageStatuses.mockResolvedValue([])
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  })
  h.sendTypingIndicator.mockResolvedValue(undefined)
})

describe('SAVE on Meta turns', () => {
  const metaArgs = { ...ARGS, metaInboundRowId: 'meta-row' }
  const interpretation = {
    reply: 'I can help with that.',
    handoff: false,
    facts: [],
    intent: 'interested',
    objections: [],
    nextAction: null,
    request: 'none',
  }

  beforeEach(() => {
    h.loadSaveContext.mockResolvedValue({
      settings: { enabled: { save: true, win: false }, handoffConditions: [] }, fields: [], trackLead: true,
    })
    h.buildConversationContextWithEvidence.mockResolvedValue([
      { id: metaArgs.metaInboundRowId, role: 'user', content: 'I would like more details.' },
    ])
    h.interpretSalesTurn.mockResolvedValue({ interpretation, usage: null })
    h.applySaveTurn.mockResolvedValue({ score: 50 })
    h.suggestSalesCallback.mockResolvedValue(undefined)
  })

  it('uses the same generation for SAVE and the reply', async () => {
    await dispatchInboundToAiReply(metaArgs)
    expect(h.interpretSalesTurn).toHaveBeenCalledTimes(1)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.applySaveTurn).toHaveBeenCalledWith(expect.anything(),
      expect.objectContaining({ provider: 'meta', accountId: ARGS.accountId }),
      metaArgs.metaInboundRowId, null, interpretation)
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: interpretation.reply }))
  })

  it('can qualify an unowned conversation with auto-reply off without sending', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(metaArgs)
    expect(h.interpretSalesTurn).toHaveBeenCalledWith(expect.objectContaining({ replyEnabled: false }))
    expect(h.applySaveTurn).toHaveBeenCalledTimes(1)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toHaveLength(0)
  })

  it('does not send a reply when the transaction rejects the turn as stale', async () => {
    h.applySaveTurn.mockResolvedValue(null)
    await dispatchInboundToAiReply(metaArgs)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('includes saved requirements and next action in the handoff note', async () => {
    h.interpretSalesTurn.mockResolvedValue({ interpretation: { ...interpretation, handoff: true }, usage: null })
    h.applySaveTurn.mockResolvedValue({
      score: 70,
      facts: { budget: { label: 'Budget', value: '500' } },
      summary: { intent: 'interested', nextAction: 'Confirm needs' },
    })
    await dispatchInboundToAiReply(metaArgs)
    expect(h.state.updatePayload?.ai_handoff_summary).toEqual(expect.stringMatching(/Budget — 500[\s\S]*Confirm needs/))
  })

  it('yields to a human assignment and deterministic responders', async () => {
    h.state.conv!.assigned_agent_id = 'human'
    await dispatchInboundToAiReply(metaArgs)
    h.state.conv!.assigned_agent_id = null
    h.state.autoResponders = [{ id: 'rule' }]
    await dispatchInboundToAiReply(metaArgs)
    expect(h.interpretSalesTurn).not.toHaveBeenCalled()
    expect(h.applySaveTurn).not.toHaveBeenCalled()
  })

  it('shares analysis with WIN on an assigned thread without typing or replying', async () => {
    h.state.conv!.assigned_agent_id = 'human'
    h.loadSaveContext.mockResolvedValue({
      settings: {
        enabled: { save: false, win: true }, handoffConditions: [],
        scoringRules: [{ kind: 'recent_activity', withinHours: 12, points: 90 }],
      },
      fields: [],
      trackLead: true,
    })
    await dispatchInboundToAiReply(metaArgs)
    expect(h.interpretSalesTurn).toHaveBeenCalledWith(expect.objectContaining({ replyEnabled: false }))
    expect(h.applySaveTurn).toHaveBeenCalledOnce()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('stores a WIN callback suggestion from the shared generation without creating a task or replying on an assigned thread', async () => {
    const quote = 'Could you call me tomorrow?'
    h.state.conv!.assigned_agent_id = 'human'
    h.loadSaveContext.mockResolvedValue({
      settings: { enabled: { save: false, win: true }, handoffConditions: [], scoringRules: [] },
      fields: [], trackLead: false,
    })
    h.buildConversationContextWithEvidence.mockResolvedValue([
      { id: metaArgs.metaInboundRowId, role: 'user', content: quote },
    ])
    h.interpretSalesTurn.mockResolvedValue({
      interpretation: { ...interpretation, request: 'callback', callbackQuote: quote }, usage: null,
    })
    await dispatchInboundToAiReply(metaArgs)
    expect(h.interpretSalesTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      callbackMessageId: metaArgs.metaInboundRowId, replyEnabled: false,
    }))
    expect(h.suggestSalesCallback).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      expect.objectContaining({ provider: 'meta', actorId: null }), metaArgs.metaInboundRowId, quote, null)
    expect(h.retrieveKnowledge).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.applySaveTurn).not.toHaveBeenCalled()
  })

  it('hands an appointment request to a representative without sending the proposed confirmation', async () => {
    h.loadSaveContext.mockResolvedValue({
      settings: {
        enabled: { save: false, win: true }, handoffConditions: [], scoringRules: [],
        appointmentTypes: [{ name: 'Consultation', durationMinutes: 30 }],
      },
      fields: [], trackLead: false,
    })
    h.buildConversationContextWithEvidence.mockResolvedValue([
      { id: metaArgs.metaInboundRowId, role: 'user', content: 'Please book a consultation.' },
    ])
    h.interpretSalesTurn.mockResolvedValue({
      interpretation: { ...interpretation, request: 'appointment', reply: 'Your consultation is booked.' },
      usage: null,
    })
    await dispatchInboundToAiReply(metaArgs)
    expect(h.interpretSalesTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ appointmentHandoff: true }))
    expect(h.state.updatePayload?.ai_autoreply_disabled).toBe(true)
    expect(h.engineSendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: 'Our consultant will contact you shortly.',
    }))
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.suggestSalesCallback).not.toHaveBeenCalled()
  })

  it('skips WIN-only generation for unrelated inbound text when auto-reply is off', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    h.loadSaveContext.mockResolvedValue({
      settings: { enabled: { save: false, win: true }, handoffConditions: [], scoringRules: [] },
      fields: [], trackLead: false,
    })
    await dispatchInboundToAiReply(metaArgs)
    expect(h.interpretSalesTurn).not.toHaveBeenCalled()
    expect(h.retrieveKnowledge).not.toHaveBeenCalled()
  })

  it.each(['Do not contact me!', 'unsubscribe.', 'stop messaging me'])('skips model work on a Meta opt-out (%s)', async (content) => {
    h.buildConversationContextWithEvidence.mockResolvedValue([
      { id: metaArgs.metaInboundRowId, role: 'user', content },
    ])

    await dispatchInboundToAiReply(metaArgs)

    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.retrieveKnowledge).not.toHaveBeenCalled()
    expect(h.interpretSalesTurn).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it.each([
    { latestInbound: [] },
    { latestInbound: [{ message_id: 'wamid.newer' }] },
  ])('skips paid work when the Meta turn cannot be verified as current ($latestInbound)', async ({ latestInbound }) => {
    h.state.latestInbound = latestInbound

    await dispatchInboundToAiReply(metaArgs)

    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.retrieveKnowledge).not.toHaveBeenCalled()
    expect(h.interpretSalesTurn).not.toHaveBeenCalled()
    expect(h.applySaveTurn).not.toHaveBeenCalled()
  })

  it('does not generate when responder precedence cannot be checked', async () => {
    h.state.responderReadError = new Error('Database unavailable')
    await dispatchInboundToAiReply(metaArgs)

    expect(h.retrieveKnowledge).not.toHaveBeenCalled()
    expect(h.interpretSalesTurn).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('suppresses a WIN handoff when an inbound arrives during generation', async () => {
    h.loadSaveContext.mockResolvedValue({
      settings: { enabled: { save: false, win: true }, handoffConditions: [], scoringRules: [] },
      fields: [], trackLead: false,
    })
    h.interpretSalesTurn.mockImplementationOnce(async () => {
      h.state.latestInbound = [{ message_id: 'wamid.newer' }]
      return { interpretation: { ...interpretation, handoff: true }, usage: null }
    })

    await dispatchInboundToAiReply(metaArgs)

    expect(h.state.updates).toHaveLength(0)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })
})

describe('voice auto-reply', () => {
  const inbound = { ...ARGS, voiceNote: { mediaId: 'voice-media', rowId: 'voice-row', accessToken: 'tok' } }

  beforeEach(() => {
    h.voiceApiKey.mockReturnValue('voice-key')
    h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'How much does it cost?' }])
  })

  it('stores the transcript and sends one AI voice reply', async () => {
    await dispatchInboundToAiReply(inbound)

    expect(h.transcribeVoiceNote).toHaveBeenCalledOnce()
    expect(h.state.transcripts).toEqual(['How much does it cost?'])
    expect(h.generateReply).toHaveBeenCalledWith(expect.objectContaining({
      messages: [{ role: 'user', content: 'How much does it cost?' }],
    }))
    expect(h.engineSendMedia).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      kind: 'audio', voice: true, aiGenerated: true, caption: 'Hello!', replyToMessageId: 'voice-row',
    }))
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toHaveLength(1)
  })

  it('sends the answer as text if speech generation fails', async () => {
    h.prepareVoiceReply.mockRejectedValueOnce(new Error('Unavailable'))
    await dispatchInboundToAiReply(inbound)

    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'Hello!' }))
    expect(h.state.rpcCalls).toHaveLength(1)
  })

  it('asks for a text message when transcription fails', async () => {
    h.transcribeVoiceNote.mockRejectedValueOnce(new Error('Unintelligible'))
    await dispatchInboundToAiReply(inbound)

    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.prepareVoiceReply).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: expect.stringContaining('as a text message'),
    }))
  })

  it('falls back when Meta rejects the voice reply', async () => {
    h.engineSendMedia.mockRejectedValueOnce(new MetaApiError('Unsupported media', { httpStatus: 400 }))
    await dispatchInboundToAiReply(inbound)

    expect(h.engineSendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'Hello!' }))
    expect(h.state.rpcCalls).toHaveLength(1)
  })

  it('does not send another reply when the audio delivery outcome is unknown', async () => {
    h.engineSendMedia.mockRejectedValueOnce(new Error('Connection interrupted'))
    await dispatchInboundToAiReply(inbound)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('yields to a teammate who takes over during audio preparation', async () => {
    h.prepareVoiceReply.mockImplementationOnce(async () => {
      h.state.conv!.assigned_agent_id = 'human-agent'
      return '/api/media/chat-media/voice.ogg'
    })
    await dispatchInboundToAiReply(inbound)

    expect(h.engineSendMedia).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('sends the saved answer when a delivery update reports a failed voice note', async () => {
    h.state.failedVoice = {
      content_text: 'Saved answer', reply_to_message_id: 'voice-row', conversations: { contact_id: 'contact-1' },
    }
    h.state.voiceParent = { message_id: ARGS.inboundMessageId, created_at: new Date().toISOString() }
    await fallbackFailedVoiceReplies(ARGS.accountId, [{ id: 'sent-voice-row', conversation_id: ARGS.conversationId }])

    expect(h.engineSendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'Saved answer' }))
    expect(h.state.rpcCalls).toHaveLength(0)
  })
})

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3, expected_memory_cutoff: null },
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('uses the same memory cutoff for context and the reply-slot claim', async () => {
    const cutoff = '2026-12-24T18:00:00Z'
    h.state.conv = { ...h.state.conv, ai_memory_cleared_at: cutoff }
    h.state.claim = false

    await dispatchInboundToAiReply(ARGS)

    expect(h.buildConversationContext).toHaveBeenCalledWith(expect.anything(), 'conv-1', undefined, cutoff)
    expect(h.state.rpcCalls[0]?.args).toEqual({
      conversation_id: 'conv-1',
      max_replies: 3,
      expected_memory_cutoff: cutoff,
    })
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.'])
    await dispatchInboundToAiReply(ARGS)
    expect(h.retrieveKnowledge).toHaveBeenCalled()
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Returns accepted within 30 days.')
  })

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('replies on WATI without making a Meta typing call or yielding to Meta automations', async () => {
    vi.stubEnv('WATI_ACCOUNT_ID', ARGS.accountId)
    h.state.autoResponders = [{ id: 'meta-only-automation' }]
    try {
      await dispatchInboundToAiReply(ARGS)

      expect(h.engineSendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        accountId: ARGS.accountId, text: 'Hello!', aiGenerated: true,
      }))
      expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
      expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('does not send when the atomic slot claim loses the race', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    // It still attempts the claim, but the send is skipped.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the slot claim is refused after a human takeover', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('leaves the reply to the newer run when another inbound arrived', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-2' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('replies when the triggering inbound is still the latest', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the per-conversation cap is reached', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — typing indicator (#527)', () => {
  it('shows "typing…" on the inbound wamid before calling the LLM', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.loadAccountMetaCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
    )
    expect(h.sendTypingIndicator).toHaveBeenCalledTimes(1)
    expect(h.sendTypingIndicator).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      messageId: 'wamid.inbound-1',
    })
    // Ordering: the indicator goes out while the customer waits on the
    // model, not after the reply is already generated.
    const typingOrder = h.sendTypingIndicator.mock.invocationCallOrder[0]
    const llmOrder = h.generateReply.mock.invocationCallOrder[0]
    expect(typingOrder).toBeLessThan(llmOrder)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('still sends the reply when the indicator request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.sendTypingIndicator.mockRejectedValue(new Error('Meta API error: 400'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('typing indicator failed'),
      expect.any(Error),
    )
    warn.mockRestore()
  })

  it('still sends the reply when the WhatsApp credentials cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.loadAccountMetaCredentials.mockRejectedValue(
      new Error('WhatsApp not configured for this account'),
    )
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('skips the indicator when no inbound wamid is supplied', async () => {
    const { inboundMessageId: _omit, ...legacyArgs } = ARGS
    void _omit
    await dispatchInboundToAiReply(legacyArgs)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('does not fire when a gate short-circuits before the LLM', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply, writes a summary, and sends a consultant notice on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: 'Our consultant will contact you shortly.',
    }))
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off',
    )
    // No handoff target configured → conversation left unassigned.
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id')
  })

  it('routes to the configured handoff agent on handoff', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-7',
    })
  })

  it('assigns the handoff agent only while the thread is still unassigned', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    const pause = h.state.updates.find((u) => 'ai_autoreply_disabled' in u.payload)
    const assign = h.state.updates.find((u) => 'assigned_agent_id' in u.payload)
    expect(pause?.payload).not.toHaveProperty('assigned_agent_id')
    expect(pause?.isNull).toEqual(['assigned_agent_id'])
    expect(assign?.payload).toEqual({ assigned_agent_id: 'agent-7' })
    expect(assign?.isNull).toEqual(['assigned_agent_id'])
  })
})
