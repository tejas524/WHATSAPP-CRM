import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  account: vi.fn(), lookup: vi.fn(), eq: vi.fn(), loadAi: vi.fn(), loadSales: vi.fn(),
  playbook: vi.fn(), messages: vi.fn(), knowledge: vi.fn(), generate: vi.fn(), plainDraft: vi.fn(),
  usage: vi.fn(), wati: vi.fn(),
}))
vi.mock('@/lib/auth/account', async (original) => ({
  ...await original<typeof import('@/lib/auth/account')>(), requireRole: h.account,
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }), RATE_LIMITS: { aiDraft: {}, aiDraftAccount: {} },
}))
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: h.loadAi }))
vi.mock('@/lib/sales/config-store', () => ({ loadSalesConfig: h.loadSales }))
vi.mock('@/lib/sales/coach', async (original) => ({
  ...await original<typeof import('@/lib/sales/coach')>(), loadCoachPlaybook: h.playbook,
}))
vi.mock('@/lib/ai/context', () => ({ buildConversationContext: h.messages }))
vi.mock('@/lib/ai/knowledge', () => ({ retrieveKnowledge: h.knowledge }))
vi.mock('@/lib/ai/generate', () => ({ generateProviderText: h.generate, generateReply: h.plainDraft }))
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: h.usage }))
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => ({}) }))
vi.mock('@/lib/whatsapp/wati', () => ({ usesWati: h.wati }))

import { POST } from './route'
import { DEFAULT_SALES_CONFIG } from '@/lib/sales/config'

const conversation = { id: 'conversation', contact_id: 'contact', ai_memory_cleared_at: null, last_inbound_at: 'latest' }
const quote = 'I am worried about the price.'
const draft = 'I understand. What budget would work for you?'
const playbook = { stageId: 'stage', stageName: 'Qualification', questions: 'Ask about budget.', nextAction: 'Review options.' }
const config = { systemPrompt: 'Use a considerate tone.', provider: 'openai', model: 'configured' }

function post() {
  return POST(new Request('http://localhost/api/ai/draft', {
    method: 'POST', body: JSON.stringify({ conversation_id: conversation.id }),
  }))
}

beforeEach(() => {
  vi.resetAllMocks()
  const query = {
    select: () => query, eq: (key: string, value: string) => { h.eq(key, value); return query },
    maybeSingle: h.lookup,
  }
  h.account.mockResolvedValue({ accountId: 'account', userId: 'user', supabase: { from: () => query } })
  h.lookup.mockResolvedValue({ data: conversation })
  h.loadAi.mockResolvedValue(config)
  h.loadSales.mockResolvedValue({ ...DEFAULT_SALES_CONFIG, enabled: { coach: true }, playbooks: [playbook] })
  h.playbook.mockResolvedValue(playbook)
  h.messages.mockResolvedValue([{ role: 'user', content: quote }])
  h.knowledge.mockResolvedValue(['Offer a written estimate.'])
  h.generate.mockResolvedValue({ text: JSON.stringify({ draft, objectionQuote: quote }), usage: null })
  h.plainDraft.mockResolvedValue({ text: draft, usage: null })
})

describe('COACH drafts', () => {
  it('uses one generation with Behaviour, Knowledge Base and current-stage guidance', async () => {
    const response = await post()
    expect(await response.json()).toEqual({ draft, objectionQuote: quote })
    expect(h.generate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      config,
      systemPrompt: expect.stringMatching(/considerate tone[\s\S]*written estimate[\s\S]*Qualification[\s\S]*Ask about budget/),
    }))
    expect(h.plainDraft).not.toHaveBeenCalled()
    expect(h.usage).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      accountId: 'account', conversationId: conversation.id, mode: 'draft',
    }))
  })

  it('discards invented quotes and stale drafts after a newer reply or memory reset', async () => {
    h.generate.mockResolvedValue({ text: JSON.stringify({ draft, objectionQuote: 'unauthenticated quote' }) })
    expect(await (await post()).json()).toEqual({ draft, objectionQuote: null })
    for (const change of [{ last_inbound_at: 'changed' }, { ai_memory_cleared_at: 'changed' }]) {
      h.lookup.mockResolvedValueOnce({ data: conversation }).mockResolvedValueOnce({ data: { ...conversation, ...change } })
      expect((await post()).status).toBe(409)
    }
  })

  it('keeps the plain draft path for disabled COACH and WATI', async () => {
    h.loadSales.mockResolvedValueOnce(DEFAULT_SALES_CONFIG)
    expect(await (await post()).json()).toEqual({ draft })
    h.wati.mockReturnValueOnce(true)
    expect(await (await post()).json()).toEqual({ draft })
    expect(h.generate).not.toHaveBeenCalled()
    expect(h.playbook).not.toHaveBeenCalled()
  })

  it('rejects a conversation outside the selected account before generation', async () => {
    h.lookup.mockResolvedValueOnce({ data: null })
    expect((await post()).status).toBe(404)
    expect(h.eq).toHaveBeenCalledWith('account_id', 'account')
    expect(h.generate).not.toHaveBeenCalled()
  })
})
