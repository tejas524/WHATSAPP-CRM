import { describe, expect, it } from 'vitest'
import type { Conversation } from '@/types'
import { prioritizeSalesInbox, salesPriorityReason } from './sales-priority'

const now = Date.parse('2026-12-24T10:00:00Z')
const time = (hour: number) => new Date(now + hour * 3_600_000).toISOString()

function thread(
  id: string, score: number, intent: 'ready' | 'interested' | 'unknown' = 'unknown',
  fields: Partial<Conversation> = {},
): Conversation {
  return {
    id, status: 'open',
    sales_snapshot: { score, summary: { intent }, qualified: score >= 60, facts: {}, reasons: [] },
    ...fields,
  } as Conversation
}

describe('sales Inbox priority', () => {
  it('ranks urgent actions, expiring replies, buying intent and shared score', () => {
    const ready = thread('ready', 30, 'ready')
    const low = thread('low', 15, 'interested')
    const high = thread('high', 88, 'interested')
    const soon = thread('soon', 20)
    const overdue = thread('overdue', 10)
    const expiring = thread('expiring', 0, 'unknown', { last_inbound_at: time(-23) })
    const closed = thread('closed', 100, 'ready', { status: 'closed' })
    const actions = new Map([['soon', time(1)], ['overdue', time(-1)], ['closed', time(-2)]])
    const source = [ready, low, high, soon, overdue, expiring, closed]
    expect(prioritizeSalesInbox(source, actions, now).map(({ id }) => id))
      .toEqual(['overdue', 'expiring', 'soon', 'ready', 'high', 'low', 'closed'])
    expect(source[0]).toBe(ready)
    expect(salesPriorityReason(closed, time(-2), now)).toBeNull()
    expect(salesPriorityReason(expiring, undefined, now)).toBe('replyWindow')
  })

  it('keeps stable ties and can prioritize an unscored conversation with a scheduled action', () => {
    const first = thread('first', 0, 'unknown', { sales_snapshot: null })
    const second = thread('second', 0)
    const third = thread('third', 0, 'unknown', { sales_snapshot: null })
    expect(prioritizeSalesInbox([first, second, third], new Map([['third', time(3)]]), now))
      .toEqual([third, first, second])
  })
})
