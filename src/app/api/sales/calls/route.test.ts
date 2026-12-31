import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  getAccount: vi.fn(), requireRole: vi.fn(), query: vi.fn(),
  rpc: vi.fn(), usesWati: vi.fn(), contact: vi.fn(),
}))
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: h.getAccount, requireRole: h.requireRole,
}))
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: () => ({ rpc: h.rpc }) }))
vi.mock('@/lib/whatsapp/wati', () => ({ usesWati: h.usesWati }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }), RATE_LIMITS: { adminAction: {} },
}))

import { ForbiddenError } from '@/lib/auth/account'
import { GET, POST } from './route'

const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`
const account = id(1), conversation = id(2), contact = id(3), agent = id(4), otherAccount = id(5)
const command = { operation: 'create', conversationId: conversation, dueAt: '2099-10-10T15:00:00.000Z',
  assignedTo: agent, note: 'Discuss terms', idempotencyKey: id(6) }
const endpoint = 'http://localhost/api/sales/calls'

function post(body: unknown, accountId = account) {
  return POST(new Request(endpoint, {
    method: 'POST', headers: { 'x-account-id': accountId }, body: JSON.stringify(body),
  }))
}

beforeEach(() => {
  vi.resetAllMocks()
  const chain = {
    select: () => chain,
    eq: (key: string, value: string) => { h.query(key, value); return chain },
    maybeSingle: h.contact,
  }
  const ctx = { accountId: account, userId: agent, supabase: { from: () => chain } }
  h.getAccount.mockResolvedValue(ctx)
  h.requireRole.mockResolvedValue(ctx)
  h.contact.mockResolvedValue({ data: { contact_id: contact }, error: null })
  h.rpc.mockResolvedValue({ data: id(7), error: null })
})

describe('/api/sales/calls', () => {
  it('derives the actor, contact and account and ignores spoofed context', async () => {
    const response = await post({ ...command, contactId: id(80), actorId: id(81), accountId: otherAccount })
    expect(response.status).toBe(201)
    expect(h.requireRole).toHaveBeenCalledWith('agent')
    expect(h.query).toHaveBeenCalledWith('account_id', account)
    expect(h.rpc).toHaveBeenCalledWith('create_sales_callback', expect.objectContaining({
      p_conversation_id: conversation, p_contact_id: contact, p_actor_id: agent, p_account_id: account,
    }))
  })

  it('enforces role, selected account and conversation ownership before writes', async () => {
    h.requireRole.mockRejectedValueOnce(new ForbiddenError())
    expect((await post(command)).status).toBe(403)
    expect((await post(command, otherAccount)).status).toBe(409)
    h.contact.mockResolvedValue({ data: null, error: null })
    expect((await post(command)).status).toBe(404)
    expect((await GET(new Request(`${endpoint}?conversationId=${conversation}`))).status).toBe(404)
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('does not expose the sales call surface on the legacy messaging provider', async () => {
    h.usesWati.mockReturnValue(true)
    expect((await post(command)).status).toBe(404)
    expect((await GET(new Request(`${endpoint}?conversationId=${conversation}`))).status).toBe(204)
    expect(h.query).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('validates inputs and returns a conflict when a callback version has changed', async () => {
    expect((await post({ ...command, dueAt: 'tomorrow' })).status).toBe(400)
    expect((await post({ operation: 'complete', conversationId: conversation, callbackId: id(7), version: -1 })).status).toBe(400)
    expect(h.rpc).not.toHaveBeenCalled()
    h.rpc.mockResolvedValue({ data: false, error: null })
    expect((await post({ operation: 'complete', conversationId: conversation, callbackId: id(7), version: 1 })).status).toBe(409)
  })

  it('passes the callback and version through the atomic call logging action', async () => {
    const response = await post({
      operation: 'record', conversationId: conversation, occurredAt: '2026-12-23T15:00:00.000Z',
      durationSeconds: 60, outcome: 'Discussed terms', notes: 'Contact note', nextAction: 'Send summary',
      idempotencyKey: id(8), callbackId: id(7), callbackVersion: 2,
    })
    expect(response.status).toBe(201)
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith('record_sales_call', expect.objectContaining({
      p_callback_id: id(7), p_callback_version: 2, p_notes: 'Contact note', p_actor_id: agent,
    }))
  })
})
