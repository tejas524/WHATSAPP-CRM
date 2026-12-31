import type { ChatMessage } from './types'
import { getT, type Translate } from '@/lib/i18n/translate'
import type { SalesSnapshot } from '@/lib/sales/save-turn'

/** Longest the quoted customer message runs before we ellipsize it —
 *  keeps the internal note to a glanceable one-liner. */
const MAX_QUOTE_LEN = 160

/**
 * Build the short internal note the auto-reply bot leaves on a
 * conversation when it hands off to a human. Deterministic — composed
 * from context we already have (no extra LLM call / token spend), so it
 * can't fail or add latency to the handoff.
 *
 * Reads as, e.g.:
 *   "🤖 AI agent handed off after 2 replies. Last customer message:
 *    “can I speak to a manager about my refund?”"
 *
 * `replyCount` is the bot's auto-reply tally for the thread (0 when it
 * bailed on the very first inbound without answering).
 */
export function buildHandoffSummary(args: {
  messages: ChatMessage[]
  replyCount: number
  sales?: SalesSnapshot | null
}, t: Translate = getT('Handoff')): string {
  const { messages, replyCount } = args

  const lastCustomer = [...messages]
    .reverse()
    .find((m) => m.role === 'user' && m.content.trim())

  const base = t('summary', { count: replyCount })

  const note = lastCustomer
    ? base + t('lastMessage', { message: truncate(lastCustomer.content.trim(), MAX_QUOTE_LEN) })
    : base
  if (!args.sales) return note

  const salesT = getT('Inbox.salesSummary')
  const { facts, summary, score } = args.sales
  const requirements = Object.values(facts).slice(0, 3)
    .map(({ label, value }) => `${label} — ${truncate(value, 120)}`).join(' · ')
  return [
    note,
    salesT('score', { score }),
    requirements && `${salesT('requirements')} — ${requirements}`,
    summary.intent && summary.intent !== 'unknown' && salesT('intent', { intent: salesT(summary.intent) }),
    summary.objections?.length && salesT('objections', { objections: truncate(summary.objections.join(' · '), 160) }),
    summary.nextAction && salesT('nextAction', { action: truncate(summary.nextAction, 160) }),
  ].filter(Boolean).join('\n')
}

function truncate(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, ' ')
  if (collapsed.length <= max) return collapsed
  return `${collapsed.slice(0, max - 1).trimEnd()}…`
}
