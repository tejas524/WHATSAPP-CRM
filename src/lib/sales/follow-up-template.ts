import { isMessageTemplate } from '@/lib/whatsapp/template-row-guard'
import { extractTemplateVariables } from '@/lib/whatsapp/template-validators'
import type { MessageTemplate } from '@/types'

export function isSalesFollowUpTemplate(row: unknown): row is MessageTemplate & { language: string } {
  return isMessageTemplate(row)
    && row.status === 'APPROVED'
    && !!row.meta_template_id
    && !!row.language
    && ['utility', 'marketing'].includes(row.category?.toLowerCase())
    && (!row.header_type || row.header_type === 'text')
    && !extractTemplateVariables(row.header_content ?? '').length
    && !row.buttons?.some((button) =>
      button.type === 'COPY_CODE' || (button.type === 'URL' && button.url.includes('{{')))
}
