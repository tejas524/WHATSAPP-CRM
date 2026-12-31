import { getCurrentAccount, requireRole, toErrorResponse, type AccountContext } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { salesCallActions, SalesCallConflict } from '@/lib/sales/calls'
import { isUuid } from '@/lib/sales/config'
import { loadSalesConfig } from '@/lib/sales/config-store'
import { usesWati } from '@/lib/whatsapp/wati'

async function conversationContact(ctx: AccountContext, conversationId: string) {
  const { data, error } = await ctx.supabase.from('conversations')
    .select('contact_id').eq('account_id', ctx.accountId).eq('id', conversationId).maybeSingle()
  if (error) throw error
  return data?.contact_id as string | undefined
}

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount()
    if (usesWati(ctx.accountId)) return new Response(null, { status: 204 })
    const conversationId = new URL(request.url).searchParams.get('conversationId')
    if (!isUuid(conversationId)) return new Response(null, { status: 400 })
    const contactId = await conversationContact(ctx, conversationId)
    if (!contactId) return new Response(null, { status: 404 })

    const { supabase, accountId } = ctx
    const callbacks = () => supabase.from('sales_callbacks')
      .select('id, status, assigned_to, due_at, note, source_quote, version')
      .eq('account_id', accountId).eq('conversation_id', conversationId)
    const [settings, active, closed, logs, representatives] = await Promise.all([
      loadSalesConfig(supabase, accountId),
      callbacks().in('status', ['suggested', 'pending']).order('due_at', { nullsFirst: true }).limit(30),
      callbacks().in('status', ['completed', 'cancelled']).not('due_at', 'is', null)
        .order('updated_at', { ascending: false }).limit(10),
      supabase.from('sales_call_logs')
        .select('id, occurred_at, duration_seconds, outcome, next_action, recorded_by, note:contact_notes(note_text)')
        .eq('account_id', accountId).eq('contact_id', contactId)
        .order('occurred_at', { ascending: false }).order('id', { ascending: false }).limit(20),
      supabase.from('profiles').select('user_id, full_name').eq('account_id', accountId)
        .in('account_role', ['owner', 'admin', 'agent']).order('full_name'),
    ])
    for (const result of [active, closed, logs, representatives]) if (result.error) throw result.error
    return Response.json({
      accountId, conversationId,
      callbacksEnabled: settings.enabled.win, loggingEnabled: settings.enabled.coach,
      callbacks: [...(active.data ?? []), ...(closed.data ?? [])],
      calls: logs.data,
      representatives: representatives.data,
    })
  } catch (error) {
    return toErrorResponse(error)
  }
}

function text(value: unknown, limit: number, required = false): value is string {
  return typeof value === 'string' && value.length <= limit && !value.includes('\0')
    && (!required || value.trim().length > 0)
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

function version(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647
}

async function readCommand(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) return null
  const decoder = new TextDecoder()
  let size = 0
  let raw = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 24_000) {
        await reader.cancel()
        return null
      }
      raw += decoder.decode(value, { stream: true })
    }
    return JSON.parse(raw + decoder.decode())
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent')
    if (request.headers.get('x-account-id') !== ctx.accountId) return new Response(null, { status: 409 })
    if (usesWati(ctx.accountId)) return new Response(null, { status: 404 })
    const limit = checkRateLimit(`sales-calls:${ctx.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await readCommand(request)
    const badRequest = () => new Response(null, { status: 400 })
    if (!isUuid(body?.conversationId)) return badRequest()
    const conversationId = body.conversationId
    const contactId = await conversationContact(ctx, conversationId)
    if (!contactId) return new Response(null, { status: 404 })
    const scope = { provider: 'meta', accountId: ctx.accountId, conversationId, contactId, actorId: ctx.userId } as const
    const actions = salesCallActions(supabaseAdmin())

    switch (body.operation) {
      case 'create':
        if (!timestamp(body.dueAt) || !isUuid(body.assignedTo) || !isUuid(body.idempotencyKey)
          || !text(body.note, 1000) || (body.suggestionId !== undefined && !isUuid(body.suggestionId)))
          return badRequest()
        return Response.json(await actions.createCallback(scope, body), { status: 201 })
      case 'reschedule':
        if (!isUuid(body.callbackId) || !version(body.version) || !timestamp(body.dueAt) || !isUuid(body.assignedTo))
          return badRequest()
        await actions.updateCallback(scope, body)
        return new Response(null, { status: 204 })
      case 'complete':
      case 'cancel':
        if (!isUuid(body.callbackId) || !version(body.version)) return badRequest()
        await actions.updateCallback(scope, body)
        return new Response(null, { status: 204 })
      case 'record':
        if (!timestamp(body.occurredAt) || !Number.isInteger(body.durationSeconds)
          || body.durationSeconds < 0 || body.durationSeconds > 86400 || !text(body.outcome, 160, true)
          || !text(body.notes, 4000) || !text(body.nextAction, 500) || !isUuid(body.idempotencyKey)
          || (body.callbackId !== undefined && (!isUuid(body.callbackId) || !version(body.callbackVersion))))
          return badRequest()
        return Response.json(await actions.recordCall(scope, body), { status: 201 })
      default:
        return badRequest()
    }
  } catch (error) {
    if (error instanceof SalesCallConflict || (error as { code?: string })?.code === '23505')
      return new Response(null, { status: 409 })
    return toErrorResponse(error)
  }
}
