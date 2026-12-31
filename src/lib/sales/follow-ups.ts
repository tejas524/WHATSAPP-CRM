import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import { persistBotMessage } from '@/lib/whatsapp/engine-send'
import { MetaApiError, sendTemplateMessage } from '@/lib/whatsapp/meta-api'
import { templateContentText } from '@/lib/whatsapp/template-body'
import { extractTemplateVariables } from '@/lib/whatsapp/template-validators'
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity'
import { isSalesFollowUpTemplate } from './follow-up-template'

interface DueFollowUp {
  id: string
  account_id: string
  conversation_id: string
}

async function processFollowUp(db: SupabaseClient, item: DueFollowUp) {
  const { data: claim, error } = await db.rpc('claim_sales_follow_up', { p_id: item.id })
  if (error) throw error
  if (!claim) return false

  const finish = async (outcome: 'accepted' | 'rejected' | 'unknown', metaId: string | null = null) => {
    const { error } = await db.rpc('finish_sales_follow_up', {
      p_id: item.id, p_attempt: claim.attempt, p_outcome: outcome, p_meta_id: metaId,
    })
    if (error) throw error
  }

  const { template } = claim
  const recipient = resolveContactSendTarget(claim)
  const parameters: unknown[] = claim.parameters
  if (!recipient || !isSalesFollowUpTemplate(template)
    || parameters.length !== extractTemplateVariables(template.body_text).length
    || !parameters.every((value): value is string => typeof value === 'string' && value.trim().length > 0)) {
    await finish('rejected')
    return true
  }

  let accessToken: string
  try {
    accessToken = decrypt(claim.accessToken)
  } catch {
    await finish('rejected')
    return true
  }

  let metaId: string
  const params = parameters.map((value) => value.replace(/\s+/g, ' ').trim())
  try {
    // One transport attempt per durable fence. A timeout or lost response
    // can mean Meta accepted the message, so never retry it automatically.
    const result = await sendTemplateMessage({
      phoneNumberId: claim.phoneNumberId, accessToken, to: recipient.target,
      accountId: item.account_id, templateName: template.name,
      language: template.language, template,
      params,
      signal: AbortSignal.timeout(15_000),
    })
    if (!result.messageId) throw new Error('Missing Meta message ID')
    metaId = result.messageId
  } catch (error) {
    const rejected = error instanceof MetaApiError && error.code !== null
      && error.httpStatus >= 400 && error.httpStatus < 500 && error.httpStatus !== 408
    await finish(rejected ? 'rejected' : 'unknown')
    return true
  }

  await finish('accepted', metaId)
  // Mirror the accepted template in the existing Inbox history.
  const content = templateContentText(template, params)
  await persistBotMessage(db, {
    accountId: item.account_id,
    conversationId: item.conversation_id,
    row: {
      content_type: 'template', content_text: content,
      template_name: template.name, message_id: metaId, status: 'sent',
    },
    lastMessageText: content ?? `[template:${template.name}]`,
  })
  return true
}

export async function drainSalesFollowUps(db: SupabaseClient) {
  const { error: sweepError } = await db.rpc('expire_sales_follow_up_sends')
  if (sweepError) throw sweepError
  const { data, error } = await db.from('sales_follow_ups')
    .select('id, account_id, conversation_id').eq('status', 'pending')
    .lte('run_at', new Date().toISOString()).order('run_at').limit(10)
  if (error) throw error

  const results = await Promise.allSettled((data ?? []).map((item) => processFollowUp(db, item)))
  let processed = 0
  let errors = 0
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      errors++
      console.error('[sales follow-up] could not finish processing', data?.[index]?.id)
    } else if (result.value) processed++
  }
  return { processed, errors }
}
