import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  getAccount: vi.fn(), requireRole: vi.fn(), filter: vi.fn(),
  rpc: vi.fn(), usesWati: vi.fn(), conversation: vi.fn(),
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

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const account = id(1), conversation = id(2), contact = id(3), agent = id(4), appointment = id(5)
const slot = { typeName: 'Consultation', startsAt: '2099-07-01T14:00:00.000Z', endsAt: '2099-07-01T14:30:00.000Z' }
const book = { operation: 'book', conversationId: conversation, slot, idempotencyKey: id(6) }
const reschedule = { operation: 'reschedule', conversationId: conversation, appointmentId: appointment, version: 2, slot }
const endpoint = 'http://localhost/api/sales/appointments'

function post(body: unknown, accountId = account) {
  return POST(new Request(endpoint, {
    method: 'POST', headers: { 'x-account-id': accountId }, body: JSON.stringify(body),
  }))
}

function availability(day = '2099-07-01') {
  return GET(new Request(`${endpoint}?conversationId=${conversation}&typeName=Consultation&date=${day}`))
}

beforeEach(() => {
  vi.resetAllMocks()
  const query = {
    select: () => query,
    eq: (field: string, value: string) => { h.filter(field, value); return query },
    maybeSingle: h.conversation,
  }
  const context = { accountId: account, userId: agent, supabase: { from: () => query } }
  h.getAccount.mockResolvedValue(context)
  h.requireRole.mockResolvedValue(context)
  h.conversation.mockResolvedValue({ data: { contact_id: contact }, error: null })
  h.rpc.mockResolvedValue({ data: appointment, error: null })
})

describe('/api/sales/appointments', () => {
  it('gets slots for a business date from the current account calendar', async () => {
    h.rpc.mockResolvedValue({ data: [{ starts_at: '2099-07-01T14:00:00+00:00', ends_at: '2099-07-01T14:30:00+00:00' }] })
    const response = await availability()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ accountId: account, conversationId: conversation, slots: [slot] })
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith('sales_appointment_slots', {
      p_account_id: account, p_type: slot.typeName, p_from: '2099-07-01', p_until: '2099-07-02',
    })
    expect((await availability('2099-02-29')).status).toBe(400)
  })

  it('books using account context resolved by the application', async () => {
    const response = await post({ ...book, contactId: id(9), actorId: id(10), accountId: id(11) })
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ appointmentId: appointment })
    expect(h.requireRole).toHaveBeenCalledWith('agent')
    expect(h.filter).toHaveBeenCalledWith('account_id', account)
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith('write_sales_appointment', expect.objectContaining({
      p_operation: 'book', p_account_id: account, p_actor_id: agent, p_conversation_id: conversation,
      p_contact_id: contact, p_key: book.idempotencyKey, p_type: slot.typeName, p_starts_at: slot.startsAt,
    }))
  })

  it('blocks viewer writes, stale accounts, foreign conversations and WATI', async () => {
    h.requireRole.mockRejectedValueOnce(new ForbiddenError())
    expect((await post(book)).status).toBe(403)
    expect((await post(book, id(10))).status).toBe(409)
    h.conversation.mockResolvedValue({ data: null, error: null })
    expect((await post(book)).status).toBe(404)
    expect((await availability()).status).toBe(404)
    h.usesWati.mockReturnValue(true)
    expect((await post(book)).status).toBe(404)
    expect((await availability()).status).toBe(204)
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('rejects invalid input and reports slot races or stale writes as conflicts', async () => {
    expect((await post({ ...book, slot: { ...slot, startsAt: 'tomorrow' } })).status).toBe(400)
    expect((await post({ ...book, extra: 'x'.repeat(5000) })).status).toBe(400)
    expect((await post({ ...reschedule, version: -1 })).status).toBe(400)
    expect(h.rpc).not.toHaveBeenCalled()
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: '23P01' } })
    expect((await post(book)).status).toBe(409)
    h.rpc.mockResolvedValueOnce({ data: null, error: null })
    expect((await post(reschedule)).status).toBe(409)
  })

  it.each(['reschedule', 'confirm', 'cancel'])('passes the current version to %s', async (operation) => {
    expect((await post({ ...reschedule, operation })).status).toBe(204)
    expect(h.rpc).toHaveBeenCalledExactlyOnceWith('write_sales_appointment', expect.objectContaining({
      p_appointment_id: appointment, p_version: 2, p_operation: operation,
      p_starts_at: operation === 'reschedule' ? slot.startsAt : null,
    }))
  })
})
