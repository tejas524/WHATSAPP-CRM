import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildConversationContext, buildConversationContextWithEvidence } from './context'

/** Minimal fake matching the query chain in buildConversationContext:
 *  from().select().eq().or().order().limit() → { data, error }. */
function fakeDb(rows: unknown[], filter = vi.fn()): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    or: () => chain,
    gt: (column: string, cutoff: string) => {
      filter(column, cutoff)
      return chain
    },
    order: () => chain,
    limit: () => Promise.resolve({ data: rows, error: null }),
  }
  return chain as unknown as SupabaseClient
}

describe('buildConversationContext', () => {
  it('retains stored message IDs for qualification evidence', async () => {
    const db = fakeDb([{ id: 'm-1', sender_type: 'customer', content_text: 'Customer requirement' }])
    await expect(buildConversationContextWithEvidence(db, 'conv-1')).resolves.toEqual([
      { id: 'm-1', role: 'user', content: 'Customer requirement' },
    ])
  })

  it('filters by receipt time before loading the latest messages after a reset', async () => {
    const filter = vi.fn()
    const cutoff = '2026-12-24T18:00:00.123456Z'
    const db = fakeDb([{ sender_type: 'customer', content_text: 'New business enquiry' }], filter)
    const messages = await buildConversationContext(db, 'conv-1', 10, cutoff)
    expect(filter).toHaveBeenCalledExactlyOnceWith('ai_context_received_at', cutoff)
    expect(messages).toEqual([{ role: 'user', content: 'New business enquiry' }])
  })

  it('maps sender_type to role and returns chronological order', async () => {
    // DB returns newest-first (created_at DESC); the fn reverses it.
    const rows = [
      { sender_type: 'customer', content_text: 'third' },
      { sender_type: 'agent', content_text: 'second' },
      { sender_type: 'customer', content_text: 'first' },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ])
  })

  it('treats bot messages as assistant', async () => {
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'bot', content_text: 'auto reply' }]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'assistant', content: 'auto reply' }])
  })

  it('drops empty / whitespace-only messages', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_text: '   ' },
        { sender_type: 'customer', content_text: null },
        { sender_type: 'customer', content_text: 'real' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'real' }])
  })
})
