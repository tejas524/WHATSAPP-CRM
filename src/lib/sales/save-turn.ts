import type { SupabaseClient } from '@supabase/supabase-js'
import { loadSalesConfig } from './config-store'
import type { QualificationFactProposal, SalesActionContext } from './actions'
import type { SalesInterpretation } from './interpret'
import type { ScoringRule } from './config'

export interface SalesSnapshot {
  score: number
  qualified: boolean
  facts: Record<string, QualificationFactProposal & { label: string }>
  reasons: (ScoringRule & { label: string | null })[]
  summary: { intent?: SalesInterpretation['intent']; objections?: string[]; nextAction?: string }
}

export async function loadSaveContext(db: SupabaseClient, accountId: string) {
  const settings = await loadSalesConfig(db, accountId)
  const winUsesScoring = settings.enabled.win && settings.scoringRules.length > 0
  const winUsesFacts = settings.enabled.win && settings.followUp.sequenceTemplate?.parameters
    .some((parameter) => parameter !== 'contact_name')
  const trackLead = settings.enabled.save || winUsesScoring || Boolean(winUsesFacts)
  if (!trackLead && !settings.enabled.win) return null
  if (!trackLead || !settings.qualificationFieldIds.length) return { settings, fields: [], trackLead }

  const { data, error } = await db.from('custom_fields').select('id, field_name')
    .eq('account_id', accountId).in('id', settings.qualificationFieldIds)
  if (error) throw error
  return { settings, trackLead, fields: data.map((field) => ({ id: field.id, name: field.field_name })) }
}

export async function applySaveTurn(
  db: SupabaseClient, ctx: SalesActionContext,
  inboundId: string, memoryCutoff: string | null, result: SalesInterpretation,
): Promise<SalesSnapshot | null> {
  const { data, error } = await db.rpc('apply_save_turn', {
    p_account_id: ctx.accountId,
    p_contact_id: ctx.contactId,
    p_conversation_id: ctx.conversationId,
    p_message_id: inboundId,
    p_memory_cutoff: memoryCutoff,
    p_facts: result.facts,
    // A turn with no new signal keeps the existing summary.
    p_summary: {
      intent: result.intent === 'unknown' ? null : result.intent,
      objections: result.objections.length ? result.objections : null,
      nextAction: result.nextAction,
    },
  })
  if (error) throw error
  return data
}
