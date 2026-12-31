import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'
import { aiContextMessageLimit } from './defaults'

interface DbMessage {
  id: string
  sender_type: 'customer' | 'agent' | 'bot'
  content_text: string | null
}

/**
 * Fetch the last N text messages and available voice transcripts and map them to the
 * provider-neutral chat shape. Customer messages become `user`; agent
 * and bot messages become `assistant`. Other media, templates, and
 * interactive messages are excluded.
 *
 * Ordered oldest-first (chronological) so the transcript reads
 * naturally and the most recent customer message lands last.
 */
export async function buildConversationContext(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
  memoryCutoff?: string | null,
): Promise<ChatMessage[]> {
  const turns = await buildConversationContextWithEvidence(db, conversationId, limit, memoryCutoff)
  return turns.map(({ role, content }) => ({ role, content }))
}

export interface ReferencedChatMessage extends ChatMessage {
  id: string
}

/** The caller has already resolved the conversation in the current account. */
export async function buildConversationContextWithEvidence(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
  memoryCutoff?: string | null,
): Promise<ReferencedChatMessage[]> {
  let query = db
    .from('messages')
    .select('id, sender_type, content_text')
    .eq('conversation_id', conversationId)
    .or('content_type.eq.text,and(content_type.eq.audio,content_text.not.is.null,status.neq.failed)')
  if (memoryCutoff) query = query.gt('ai_context_received_at', memoryCutoff)

  const { data, error } = await query
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw error

  const rows = ((data ?? []) as DbMessage[]).reverse()
  return rows
    .filter((m) => m.content_text && m.content_text.trim())
    .map((m) => ({
      id: m.id,
      role: m.sender_type === 'customer' ? 'user' : 'assistant',
      content: m.content_text!.trim(),
    }))
}
