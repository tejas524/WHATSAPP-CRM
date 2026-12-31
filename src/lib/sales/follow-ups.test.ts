import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  rpc: vi.fn(), from: vi.fn(), persist: vi.fn(), fetch: vi.fn(),
}))

vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({ from: h.from, rpc: h.rpc }),
}))
vi.mock('@/lib/automations/engine', () => ({
  expireAwaitingReplies: async () => 0,
  requeueStalledExecutions: async () => 0,
  claimPendingExecution: vi.fn(),
  resumePendingExecution: vi.fn(),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'fixture-token' }))
vi.mock('@/lib/whatsapp/engine-send', () => ({ persistBotMessage: h.persist }))

import { GET } from '@/app/api/automations/cron/route'

const row = { id: 'enrollment', account_id: 'account', conversation_id: 'conversation' }
const claim = {
  attempt: 1,
  phone: '12025550100',
  wa_user_id: null,
  phoneNumberId: '42',
  accessToken: 'encrypted',
  template: {
    id: 'template', user_id: 'owner', name: 'follow_up', language: 'en',
    status: 'APPROVED', meta_template_id: 'meta-template', category: 'Utility',
    body_text: 'Hello {{1}}, following up on {{2}}.',
  },
  parameters: ['Taylor', 'beginner course'],
}
const path = 'http://localhost/api/automations/cron'

function cron() {
  return GET(new Request(path, { headers: { 'x-cron-secret': 'test-cron-secret' } }))
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('AUTOMATION_CRON_SECRET', 'test-cron-secret')
  vi.stubGlobal('fetch', h.fetch)
  h.from.mockImplementation((table: string) => {
    const query = {
      select: () => query, eq: () => query, lte: () => query, order: () => query,
      limit: async () => ({ data: table === 'sales_follow_ups' ? [row] : [], error: null }),
    }
    return query
  })
  h.rpc.mockImplementation(async (operation: string) => ({
    data: operation === 'claim_sales_follow_up' ? claim : null, error: null,
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('sales follow-up automation cron', () => {
  it('checks cron authentication before reading or claiming sales work', async () => {
    expect((await GET(new Request(path))).status).toBe(401)
    expect(h.from).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('runs callback reminders on the same authenticated timer even when the automation queue is empty', async () => {
    h.rpc.mockImplementation(async (operation: string) => ({
      data: operation === 'notify_sales_callbacks' ? 2 : null, error: null,
    }))
    const response = await cron()
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ processed: 0, callbacks: 2 })
    expect(h.rpc).toHaveBeenCalledWith('notify_sales_callbacks')
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('sends and records one approved personalized template across overlapping polls', async () => {
    let available = true
    h.rpc.mockImplementation(async (operation: string) => {
      if (operation !== 'claim_sales_follow_up' || !available) return { data: null, error: null }
      available = false
      return { data: claim, error: null }
    })
    h.fetch.mockResolvedValue(Response.json({ messages: [{ id: 'wamid.followup' }] }))

    const responses = await Promise.all([cron(), cron()])
    expect(responses.map((response) => response.status)).toEqual([200, 200])
    expect(h.fetch).toHaveBeenCalledTimes(1)
    const [url, request] = h.fetch.mock.calls[0]
    expect(url).toMatch(/\/42\/messages$/)
    expect(JSON.parse(request.body)).toMatchObject({
      to: '12025550100', type: 'template',
      template: {
        name: 'follow_up', language: { code: 'en' },
        components: [{ type: 'body', parameters: [
          { type: 'text', text: 'Taylor' }, { type: 'text', text: 'beginner course' },
        ] }],
      },
    })
    expect(h.rpc).toHaveBeenCalledWith('finish_sales_follow_up', {
      p_id: row.id, p_attempt: 1, p_outcome: 'accepted', p_meta_id: 'wamid.followup',
    })
    expect(h.persist).toHaveBeenCalledOnce()
    expect(h.persist.mock.calls[0][1].row.content_text).toBe('Hello Taylor, following up on beginner course.')
  })

  it('records an unknown outcome after a lost response and does not retry the transport', async () => {
    h.fetch.mockRejectedValue(new Error('response lost'))
    await cron()
    expect(h.fetch).toHaveBeenCalledOnce()
    expect(h.rpc).toHaveBeenCalledWith('finish_sales_follow_up', {
      p_id: row.id, p_attempt: 1, p_outcome: 'unknown', p_meta_id: null,
    })
    expect(h.persist).not.toHaveBeenCalled()
  })

  it.each([
    { ...claim, parameters: ['Taylor', null] },
    { ...claim, template: { ...claim.template, status: 'PAUSED' } },
  ])('fails closed when a template or its source values are unusable', async (unusable) => {
    h.rpc.mockImplementation(async (operation: string) => ({
      data: operation === 'claim_sales_follow_up' ? unusable : null, error: null,
    }))
    await cron()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.rpc).toHaveBeenCalledWith('finish_sales_follow_up', {
      p_id: row.id, p_attempt: 1, p_outcome: 'rejected', p_meta_id: null,
    })
  })
})
