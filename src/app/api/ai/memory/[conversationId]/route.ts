import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

export async function DELETE(_request: Request, { params }: { params: Promise<{ conversationId: string }> }) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`ai-clear-memory:${userId}`, RATE_LIMITS.send)
    if (!limit.success) return rateLimitResponse(limit)

    const { conversationId } = await params
    const { data: cleared, error } = await supabase.rpc('clear_conversation_ai_memory', {
      target_conversation_id: conversationId,
      target_account_id: accountId,
    })
    if (error) {
      console.error('[ai/memory] reset failed:', error)
      return NextResponse.json({ error: t('ai.updateConversationFailed') }, { status: 500 })
    }
    if (!cleared) {
      return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
    }

    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
