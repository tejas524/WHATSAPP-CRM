import type { SupabaseClient } from '@supabase/supabase-js'
import type { SalesPlaybook } from './config'

export interface CoachPlaybook extends SalesPlaybook {
  stageName: string
}

export interface CoachAction {
  conversation_id: string
  due_at: string
}

export interface CoachPerformance {
  user_id: string | null
  name: string | null
  median_reply_minutes: number | null
  qualified: number
  callbacks: number
  follow_ups: number
  follow_up_replies: number
  recoveries: number
  recovery_replies: number
  won: number
  lost: number
}

export async function loadCoachPlaybook(
  db: SupabaseClient,
  scope: { accountId: string; conversationId: string; contactId: string },
  playbooks: SalesPlaybook[],
): Promise<CoachPlaybook | null> {
  if (!playbooks.length) return null
  const { data: deal, error } = await db.from('deals').select('stage_id')
    .eq('account_id', scope.accountId).eq('contact_id', scope.contactId)
    .or(`conversation_id.eq.${scope.conversationId},conversation_id.is.null`)
    .in('status', ['open', 'active'])
    .order('conversation_id', { ascending: false, nullsFirst: false })
    .order('updated_at', { ascending: false, nullsFirst: false }).order('id')
    .limit(1).maybeSingle()
  if (error) throw error
  const playbook = playbooks.find((entry) => entry.stageId === deal?.stage_id)
  if (!playbook) return null
  const stage = await db.from('pipeline_stages').select('name, pipeline:pipelines!inner(account_id)')
    .eq('id', playbook.stageId).eq('pipeline.account_id', scope.accountId).maybeSingle()
  if (stage.error) throw stage.error
  return stage.data ? { ...playbook, stageName: stage.data.name } : null
}

export function parseCoachDraft(raw: string, latestCustomer: string | undefined) {
  if (raw.length > 8000) return { draft: '', objectionQuote: null }
  try {
    const result = JSON.parse(raw.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i, '$1'))
    const draft = typeof result?.draft === 'string' && result.draft.length <= 4096
      && !result.draft.includes('\0') ? result.draft.trim() : ''
    const quote = result?.objectionQuote
    const objectionQuote = typeof quote === 'string' && quote.length <= 500
      && quote.trim() && latestCustomer?.includes(quote) ? quote : null
    return { draft, objectionQuote }
  } catch {
    return { draft: '', objectionQuote: null }
  }
}
