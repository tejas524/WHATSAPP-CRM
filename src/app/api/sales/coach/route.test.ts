import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  account: vi.fn(), settings: vi.fn(), wati: vi.fn(), rpc: vi.fn(), filter: vi.fn(),
  resolve: vi.fn(), playbook: vi.fn(),
}))
vi.mock('@/lib/auth/account', async (original) => ({
  ...await original<typeof import('@/lib/auth/account')>(), getCurrentAccount: h.account,
}))
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: () => ({ rpc: h.rpc }) }))
vi.mock('@/lib/sales/config-store', () => ({ loadSalesConfig: h.settings }))
vi.mock('@/lib/sales/coach', () => ({ loadCoachPlaybook: h.playbook }))
vi.mock('@/lib/whatsapp/wati', () => ({ usesWati: h.wati }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }), RATE_LIMITS: { adminAction: {} },
}))

import { GET } from './route'

const account = 'account-1'
const conversationId = '00000000-0000-4000-8000-000000000002'
const contactId = '00000000-0000-4000-8000-000000000003'
const playbook = { stageId: 'stage', stageName: 'Qualification', questions: 'What are your requirements?', nextAction: 'Schedule a call.' }
function get(params: Record<string, string> = {}) {
  return GET(new Request(`http://localhost/api/sales/coach?${new URLSearchParams(params)}`))
}

beforeEach(() => {
  vi.resetAllMocks()
  const query = {
    select: () => query,
    eq: (key: string, value: string) => { h.filter(key, value); return query },
    maybeSingle: h.resolve,
  }
  h.account.mockResolvedValue({ accountId: account, userId: 'viewer', supabase: { from: () => query } })
  h.settings.mockResolvedValue({ enabled: { coach: true }, playbooks: [playbook] })
  h.resolve.mockResolvedValue({ data: { contact_id: contactId } })
  h.playbook.mockResolvedValue(playbook)
  h.rpc.mockResolvedValue({ data: [] })
})

describe('/api/sales/coach', () => {
  it('resolves guidance from an account-scoped conversation and its contact', async () => {
    const response = await get({ conversationId, contactId: 'spoofed', accountId: 'spoofed' })
    expect(await response.json()).toEqual({ accountId: account, conversationId, playbook })
    expect(h.filter).toHaveBeenCalledWith('account_id', account)
    expect(h.playbook).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      accountId: account, conversationId, contactId,
    }, [playbook])
    h.resolve.mockResolvedValue({ data: null })
    expect((await get({ conversationId })).status).toBe(404)
    expect(h.playbook).toHaveBeenCalledTimes(1)
  })

  it('uses only the signed-in account for pending actions and bounded reports', async () => {
    expect(await (await get({ accountId: 'spoofed' })).json()).toEqual({ accountId: account, actions: [] })
    expect(h.rpc).toHaveBeenCalledWith('coach_pending_actions', { p_account_id: account })
    expect((await get({ periodStart: '2020-01-01' })).status).toBe(400)
    const start = new Date(Date.now() - 60_000).toISOString()
    expect(await (await get({ periodStart: start })).json()).toEqual({ accountId: account, reps: [] })
    expect(h.rpc).toHaveBeenLastCalledWith('coach_performance', { p_account_id: account, p_start: start })
  })

  it('hides the coaching surface when disabled or on WATI', async () => {
    h.wati.mockReturnValueOnce(true)
    expect((await get()).status).toBe(204)
    expect(h.settings).not.toHaveBeenCalled()
    h.settings.mockResolvedValueOnce({ enabled: { coach: false } })
    expect((await get()).status).toBe(204)
    expect(h.rpc).not.toHaveBeenCalled()
  })
})
