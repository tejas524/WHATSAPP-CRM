import { getCurrentAccount, requireRole, toErrorResponse, type AccountContext } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { salesAppointmentActions, SalesAppointmentConflict } from '@/lib/sales/appointments'
import type { AppointmentSlot, SalesActionContext } from '@/lib/sales/actions'
import { isUuid } from '@/lib/sales/config'
import { loadSalesConfig } from '@/lib/sales/config-store'
import { usesWati } from '@/lib/whatsapp/wati'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'

async function appointmentContext(ctx: AccountContext, conversationId: string): Promise<SalesActionContext | null> {
  const { data, error } = await ctx.supabase.from('conversations')
    .select('contact_id').eq('account_id', ctx.accountId).eq('id', conversationId).maybeSingle()
  if (error) throw error
  return data?.contact_id ? {
    provider: 'meta', accountId: ctx.accountId, actorId: ctx.userId, conversationId, contactId: data.contact_id,
  } : null
}

function typeName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 80 && !value.includes('\0')
}

function isoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && !value.startsWith('0000') && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

function isSlot(value: unknown): value is AppointmentSlot {
  const slot = value as Partial<AppointmentSlot> | null
  return !!slot && typeName(slot.typeName) && isoTimestamp(slot.startsAt) && isoTimestamp(slot.endsAt)
    && slot.endsAt > slot.startsAt
}

function businessDate(value: string | null): value is string {
  return value !== null && isoTimestamp(`${value}T00:00:00.000Z`)
}

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount()
    if (usesWati(ctx.accountId)) return new Response(null, { status: 204 })
    const params = new URL(request.url).searchParams
    const conversationId = params.get('conversationId')
    if (!isUuid(conversationId)) return new Response(null, { status: 400 })
    const scope = await appointmentContext(ctx, conversationId)
    if (!scope) return new Response(null, { status: 404 })

    if (params.has('typeName')) {
      const type = params.get('typeName')
      const day = params.get('date')
      if (!typeName(type) || !businessDate(day) || day === '9999-12-31') return new Response(null, { status: 400 })
      const limit = checkRateLimit(`sales-availability:${ctx.userId}`, RATE_LIMITS.adminAction)
      if (!limit.success) return rateLimitResponse(limit)
      const nextDay = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10)
      const slots = await salesAppointmentActions(supabaseAdmin()).checkAvailability(scope, {
        typeName: type, from: day, until: nextDay,
      })
      return Response.json({ accountId: ctx.accountId, conversationId, slots })
    }

    const { supabase, accountId } = ctx
    const appointments = () => supabase.from('sales_appointments')
      .select('id, type_name, time_zone, starts_at, ends_at, status, version')
      .eq('account_id', accountId).eq('contact_id', scope.contactId).eq('conversation_id', conversationId)
    const now = new Date().toISOString()
    const [settings, upcoming, history] = await Promise.all([
      loadSalesConfig(supabase, accountId),
      appointments().in('status', ['booked', 'confirmed']).gt('starts_at', now)
        .order('starts_at').order('id').limit(30),
      appointments().or(`starts_at.lte.${now},status.eq.cancelled`)
        .order('starts_at', { ascending: false }).order('id').limit(10),
    ])
    if (upcoming.error) throw upcoming.error
    if (history.error) throw history.error
    return Response.json({
      accountId, conversationId, timeZone: settings.timeZone,
      types: settings.enabled.win && settings.businessHours.length ? settings.appointmentTypes : [],
      upcoming: upcoming.data, history: history.data,
    })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent')
    if (request.headers.get('x-account-id') !== ctx.accountId) return new Response(null, { status: 409 })
    if (usesWati(ctx.accountId)) return new Response(null, { status: 404 })
    const limit = checkRateLimit(`sales-appointments:${ctx.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)
    const raw = await readCappedBody(request, 4096)
    const badRequest = () => new Response(null, { status: 400 })
    if (!raw) return badRequest()
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      return badRequest()
    }
    if (!isUuid(body?.conversationId)) return badRequest()
    const scope = await appointmentContext(ctx, body.conversationId)
    if (!scope) return new Response(null, { status: 404 })
    const actions = salesAppointmentActions(supabaseAdmin())
    if (body.operation === 'book') {
      if (!isSlot(body.slot) || !isUuid(body.idempotencyKey)) return badRequest()
      return Response.json(await actions.bookAppointment(scope, {
        ...body.slot, idempotencyKey: body.idempotencyKey,
      }), { status: 201 })
    }
    const { appointmentId, version, operation } = body
    if (!isUuid(appointmentId) || !Number.isInteger(version) || version < 1 || version > 2147483647)
      return badRequest()
    if (operation === 'reschedule' && isSlot(body.slot)) {
      await actions.updateAppointment(scope, { appointmentId, version, operation, slot: body.slot })
    } else if (operation === 'confirm' || operation === 'cancel') {
      await actions.updateAppointment(scope, { appointmentId, version, operation })
    } else {
      return badRequest()
    }
    return new Response(null, { status: 204 })
  } catch (error) {
    const code = (error as { code?: string } | null)?.code
    if (error instanceof SalesAppointmentConflict || code === '23P01' || code === '23505')
      return new Response(null, { status: 409 })
    return toErrorResponse(error)
  }
}
