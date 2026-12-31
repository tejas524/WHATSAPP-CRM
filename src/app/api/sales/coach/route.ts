import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadCoachPlaybook } from '@/lib/sales/coach'
import { isUuid } from '@/lib/sales/config'
import { loadSalesConfig } from '@/lib/sales/config-store'
import { usesWati } from '@/lib/whatsapp/wati'

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount()
    const { supabase, accountId, userId } = ctx
    if (usesWati(accountId)) return new Response(null, { status: 204 })
    const settings = await loadSalesConfig(supabase, accountId)
    if (!settings.enabled.coach) return new Response(null, { status: 204 })
    const params = new URL(request.url).searchParams
    const conversationId = params.get('conversationId')
    const periodStart = params.get('periodStart')
    if (conversationId !== null) {
      if (!isUuid(conversationId)) return new Response(null, { status: 400 })
      const { data: conversation, error } = await supabase.from('conversations').select('contact_id')
        .eq('id', conversationId).eq('account_id', accountId).maybeSingle()
      if (error) throw error
      if (!conversation?.contact_id) return new Response(null, { status: 404 })
      const playbook = await loadCoachPlaybook(supabase, {
        conversationId, accountId, contactId: conversation.contact_id,
      }, settings.playbooks)
      return Response.json({ accountId, conversationId, playbook })
    }
    if (periodStart !== null) {
      const start = Date.parse(periodStart)
      const now = Date.now()
      if (!Number.isFinite(start) || start < now - 92 * 86_400_000 || start > now)
        return new Response(null, { status: 400 })
      const limit = checkRateLimit(`coach-performance:${userId}`, RATE_LIMITS.adminAction)
      if (!limit.success) return rateLimitResponse(limit)
      const { data: reps, error } = await supabaseAdmin().rpc('coach_performance', {
        p_account_id: accountId, p_start: new Date(start).toISOString(),
      })
      if (error) throw error
      return Response.json({ accountId, reps })
    }
    const { data: actions, error } = await supabaseAdmin().rpc('coach_pending_actions', { p_account_id: accountId })
    if (error) throw error
    return Response.json({ accountId, actions })
  } catch (error) {
    return toErrorResponse(error)
  }
}
