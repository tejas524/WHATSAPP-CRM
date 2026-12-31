import type { Conversation } from '@/types'
import { isAwaitingReply, isWindowClosing } from './inbox-filters'

const DUE_SOON_MS = 2 * 60 * 60_000
const INTENT = { unknown: 0, exploring: 1, interested: 2, ready: 3 } as const

export function salesPriorityReason(conversation: Conversation, dueAt: string | undefined, now: number) {
  if (conversation.status === 'closed') return null
  const due = dueAt ? Date.parse(dueAt) : Infinity
  if (due <= now) return 'overdue'
  if (isWindowClosing(conversation, now)) return 'replyWindow'
  if (due - now <= DUE_SOON_MS) return 'dueSoon'
  if (conversation.sales_snapshot?.summary.intent === 'ready') return 'ready'
  if (conversation.sales_snapshot?.qualified) return 'qualified'
  if (dueAt) return 'pendingAction'
  if (isAwaitingReply(conversation)) return 'awaitingReply'
  return null
}

export function prioritizeSalesInbox(
  conversations: Conversation[], dueDates: ReadonlyMap<string, string>, now: number,
) {
  const ranked = conversations.map((conversation, index) => {
    const dueAt = dueDates.get(conversation.id)
    const due = dueAt ? Date.parse(dueAt) : Infinity
    const reason = salesPriorityReason(conversation, dueAt, now)
    const urgency = reason === 'overdue' ? 3 : reason === 'replyWindow' ? 2 : reason === 'dueSoon' ? 1 : 0
    return {
      conversation, index, urgency, due,
      open: Number(conversation.status !== 'closed'),
      intent: INTENT[conversation.sales_snapshot?.summary.intent ?? 'unknown'],
      score: conversation.sales_snapshot?.score ?? 0,
      waiting: Number(isAwaitingReply(conversation)),
    }
  })
  ranked.sort((a, b) => b.open - a.open || b.urgency - a.urgency
    || (a.open ? b.intent - a.intent || b.score - a.score || a.due - b.due || b.waiting - a.waiting : 0)
    || a.index - b.index)
  return ranked.map(({ conversation }) => conversation)
}
