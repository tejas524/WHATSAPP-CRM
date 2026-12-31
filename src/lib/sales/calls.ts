import type { SupabaseClient } from '@supabase/supabase-js'
import type { SalesActionContext, SalesActions } from './actions'

type CallActions = Pick<SalesActions, 'createCallback' | 'updateCallback' | 'recordCall'>

export class SalesCallConflict extends Error {}

function scope(ctx: SalesActionContext) {
  return {
    p_account_id: ctx.accountId,
    p_contact_id: ctx.contactId,
    p_conversation_id: ctx.conversationId,
  }
}

export function salesCallActions(db: SupabaseClient): CallActions {
  return {
    async createCallback(ctx, input) {
      const { data, error } = await db.rpc('create_sales_callback', {
        ...scope(ctx), p_actor_id: ctx.actorId, p_assigned_to: input.assignedTo,
        p_due_at: input.dueAt, p_note: input.note, p_key: input.idempotencyKey,
        p_suggestion_id: input.suggestionId ?? null,
      })
      if (error) throw error
      if (!data) throw new SalesCallConflict()
      return { callbackId: data }
    },
    async updateCallback(ctx, input) {
      const { data, error } = await db.rpc('update_sales_callback', {
        ...scope(ctx), p_actor_id: ctx.actorId, p_callback_id: input.callbackId,
        p_version: input.version, p_operation: input.operation,
        p_due_at: input.operation === 'reschedule' ? input.dueAt : null,
        p_assigned_to: input.operation === 'reschedule' ? input.assignedTo : null,
      })
      if (error) throw error
      if (!data) throw new SalesCallConflict()
    },
    async recordCall(ctx, input) {
      const { data, error } = await db.rpc('record_sales_call', {
        ...scope(ctx), p_actor_id: ctx.actorId, p_key: input.idempotencyKey,
        p_occurred_at: input.occurredAt, p_duration: input.durationSeconds,
        p_outcome: input.outcome, p_notes: input.notes, p_next_action: input.nextAction,
        p_callback_id: input.callbackId ?? null, p_callback_version: input.callbackVersion ?? null,
      })
      if (error) throw error
      if (!data) throw new SalesCallConflict()
      return { callId: data }
    },
  }
}

export async function suggestSalesCallback(
  db: SupabaseClient,
  ctx: SalesActionContext,
  messageId: string,
  quote: string,
  memoryCutoff: string | null,
) {
  const { error } = await db.rpc('suggest_sales_callback', {
    ...scope(ctx), p_message_id: messageId, p_quote: quote, p_memory_cutoff: memoryCutoff,
  })
  if (error) throw error
}

export async function drainSalesCallbackReminders(db: SupabaseClient) {
  const { data, error } = await db.rpc('notify_sales_callbacks')
  if (error) throw error
  return (data as number | null) ?? 0
}
