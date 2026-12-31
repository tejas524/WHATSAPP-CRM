import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { isUuid } from '@/lib/sales/config'

const actions = {
  pause: { from: ['pending'], to: 'paused' },
  resume: { from: ['paused'], to: 'pending' },
  cancel: { from: ['pending', 'paused'], to: 'cancelled' },
  resolve: { from: ['review'], to: 'cancelled' },
} as const

export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount()
    const select = () => supabase.from('sales_follow_ups')
      .select('id, conversation_id, kind, status, run_at, attempt_count, contact:contacts(name, phone)')
      .eq('account_id', accountId)
    const [active, history] = await Promise.all([
      select().in('status', ['review', 'sending', 'paused', 'pending'])
        .order('status', { ascending: false }).order('run_at').limit(30),
      select().in('status', ['failed', 'completed', 'cancelled'])
        .order('created_at', { ascending: false }).limit(10),
    ])
    if (active.error) throw active.error
    if (history.error) throw history.error
    return Response.json({ accountId, items: [...active.data, ...history.data] })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function PATCH(request: Request) {
  try {
    const { accountId } = await requireRole('admin')
    if (request.headers.get('x-account-id') !== accountId)
      return new Response(null, { status: 409 })

    const body = await request.json().catch(() => null)
    const action: unknown = body?.action
    if (!isUuid(body?.id) || typeof action !== 'string' || !Object.hasOwn(actions, action))
      return new Response(null, { status: 400 })

    const transition = actions[action as keyof typeof actions]
    const { data, error } = await supabaseAdmin().from('sales_follow_ups')
      .update({
        status: transition.to,
        ...(action === 'cancel' && { stop_reason: 'manual' }),
        ...(action === 'resolve' && { stop_reason: 'review_resolved' }),
      })
      .eq('account_id', accountId).eq('id', body.id).in('status', [...transition.from])
      .select('id').maybeSingle()
    if (error) throw error
    return new Response(null, { status: data ? 204 : 409 })
  } catch (error) {
    return toErrorResponse(error)
  }
}
