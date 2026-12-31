import type { SupabaseClient } from '@supabase/supabase-js';
import { extractTemplateVariables } from '@/lib/whatsapp/template-validators';
import { isSalesFollowUpTemplate } from './follow-up-template';
import {
  DEFAULT_SALES_CONFIG,
  parseSalesConfig,
  type SalesConfig,
  type SalesConfigCatalog,
} from './config';

export async function loadSalesConfig(
  db: SupabaseClient,
  accountId: string
): Promise<SalesConfig> {
  const { data, error } = await db
    .from('sales_configs')
    .select('settings')
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  return data ? parseSalesConfig(data.settings) : DEFAULT_SALES_CONFIG;
}

export async function loadSalesConfigCatalog(
  db: SupabaseClient,
  accountId: string
): Promise<SalesConfigCatalog> {
  const [fields, stages, tags, templates] = await Promise.all([
    db
      .from('custom_fields')
      .select('id, field_name')
      .eq('account_id', accountId)
      .order('field_name'),
    db
      .from('pipeline_stages')
      .select('id, name, pipeline:pipelines!inner(name, account_id)')
      .eq('pipeline.account_id', accountId)
      .order('position'),
    db.from('tags').select('id, name').eq('account_id', accountId).order('name'),
    db.from('message_templates').select('*').eq('account_id', accountId)
      .eq('status', 'APPROVED').order('name'),
  ]);
  if (fields.error) throw fields.error;
  if (stages.error) throw stages.error;
  if (tags.error) throw tags.error;
  if (templates.error) throw templates.error;
  return {
    fields: fields.data.map((field) => ({
      id: field.id,
      name: field.field_name,
    })),
    stages: stages.data.map((stage) => ({
      id: stage.id,
      name: stage.name,
      pipeline: (stage.pipeline as unknown as { name: string }).name,
    })),
    tags: tags.data,
    templates: templates.data.filter(isSalesFollowUpTemplate).map((template) => ({
      id: template.id,
      name: template.name,
      language: template.language,
      variables: extractTemplateVariables(template.body_text),
    })),
  };
}
