import type { SupabaseClient } from '@supabase/supabase-js'
import type { AppointmentSlot, SalesActionContext, SalesActions } from './actions'

type AppointmentActions = Pick<SalesActions, 'checkAvailability' | 'bookAppointment' | 'updateAppointment'>

export class SalesAppointmentConflict extends Error {}

export function salesAppointmentActions(db: SupabaseClient): AppointmentActions {
  async function write(
    ctx: SalesActionContext,
    command: {
      operation: 'book' | 'reschedule' | 'confirm' | 'cancel'
      id?: string
      version?: number
      key?: string
      slot?: AppointmentSlot
    },
  ): Promise<string> {
    const { data, error } = await db.rpc('write_sales_appointment', {
      p_account_id: ctx.accountId, p_contact_id: ctx.contactId,
      p_conversation_id: ctx.conversationId, p_actor_id: ctx.actorId,
      p_operation: command.operation, p_appointment_id: command.id ?? null,
      p_version: command.version ?? null, p_key: command.key ?? null,
      p_type: command.slot?.typeName ?? null, p_starts_at: command.slot?.startsAt ?? null,
      p_ends_at: command.slot?.endsAt ?? null,
    })
    if (error) throw error
    if (!data) throw new SalesAppointmentConflict()
    return data
  }

  return {
    async checkAvailability(ctx, input) {
      const { data, error } = await db.rpc('sales_appointment_slots', {
        p_account_id: ctx.accountId, p_type: input.typeName, p_from: input.from, p_until: input.until,
      })
      if (error) throw error
      return (data as { starts_at: string; ends_at: string }[]).map((slot) => ({
        typeName: input.typeName,
        startsAt: new Date(slot.starts_at).toISOString(),
        endsAt: new Date(slot.ends_at).toISOString(),
      }))
    },
    async bookAppointment(ctx, input) {
      return { appointmentId: await write(ctx, { operation: 'book', key: input.idempotencyKey, slot: input }) }
    },
    async updateAppointment(ctx, input) {
      await write(ctx, {
        operation: input.operation, id: input.appointmentId, version: input.version,
        slot: input.operation === 'reschedule' ? input.slot : undefined,
      })
    },
  }
}
