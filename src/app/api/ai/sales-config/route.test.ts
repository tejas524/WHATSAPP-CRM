import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SALES_CONFIG,
  SALES_CONFIG_MAX_BYTES,
} from '@/lib/sales/config';

const h = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  requireRole: vi.fn(),
  from: vi.fn(),
  upsert: vi.fn(),
  maybeSingle: vi.fn(),
  filters: vi.fn(),
}));
vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: h.getCurrentAccount,
  requireRole: h.requireRole,
}));
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({ from: () => ({ upsert: h.upsert }) }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  RATE_LIMITS: { adminAction: {} },
}));

import { ForbiddenError } from '@/lib/auth/account';
import { GET, PUT } from './route';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const FIELD = '00000000-0000-4000-8000-000000000002';
const STAGE = '00000000-0000-4000-8000-000000000003';
const TAG = '00000000-0000-4000-8000-000000000004';
const TEMPLATE = '00000000-0000-4000-8000-000000000005';

beforeEach(() => {
  h.maybeSingle.mockResolvedValue({ data: null, error: null });
  h.upsert.mockResolvedValue({ error: null });
  h.from.mockImplementation((table: string) => {
    const query = {
      select: () => query,
      eq: (column: string, value: string) => {
        h.filters(table, column, value);
        return query;
      },
      order: async () => ({
        data:
          {
            custom_fields: [{ id: FIELD, field_name: 'Budget' }],
            pipeline_stages: [{ id: STAGE, name: 'Qualified', pipeline: { name: 'Sales' } }],
            tags: [{ id: TAG, name: 'WhatsApp consent' }],
            message_templates: [{
              id: TEMPLATE, name: 'follow_up', language: 'en', user_id: 'user',
              body_text: 'Hello {{1}}', status: 'APPROVED', meta_template_id: '1', category: 'Marketing',
            }],
          }[table],
        error: null,
      }),
      maybeSingle: h.maybeSingle,
    };
    return query;
  });
  const account = {
    accountId: ACCOUNT,
    userId: 'user',
    supabase: { from: h.from },
  };
  h.getCurrentAccount.mockResolvedValue(account);
  h.requireRole.mockResolvedValue(account);
});

function request(body: unknown, accountId = ACCOUNT) {
  return new Request('http://localhost/api/ai/sales-config', {
    method: 'PUT',
    headers: { 'x-account-id': accountId },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('/api/ai/sales-config', () => {
  it('returns disabled settings for existing accounts and scopes sales catalog reads', async () => {
    const response = await GET();
    expect(await response.json()).toEqual({
      accountId: ACCOUNT,
      settings: DEFAULT_SALES_CONFIG,
      catalog: {
        fields: [{ id: FIELD, name: 'Budget' }],
        stages: [{ id: STAGE, name: 'Qualified', pipeline: 'Sales' }],
        tags: [{ id: TAG, name: 'WhatsApp consent' }],
        templates: [{ id: TEMPLATE, name: 'follow_up', language: 'en', variables: ['1'] }],
      },
    });
    expect(h.filters.mock.calls).toEqual([
      ['sales_configs', 'account_id', ACCOUNT],
      ['custom_fields', 'account_id', ACCOUNT],
      ['pipeline_stages', 'pipeline.account_id', ACCOUNT],
      ['tags', 'account_id', ACCOUNT],
      ['message_templates', 'account_id', ACCOUNT],
      ['message_templates', 'status', 'APPROVED'],
    ]);
  });

  it('validates consent and parameter mappings against the account catalog', async () => {
    const followUp = {
      ...DEFAULT_SALES_CONFIG.followUp,
      consentTagId: TAG,
      sequenceTemplate: { templateId: TEMPLATE, parameters: ['contact_name'] },
    };
    expect((await PUT(request({ ...DEFAULT_SALES_CONFIG, followUp }))).status).toBe(200);
    h.upsert.mockClear();
    for (const invalid of [
      { ...followUp, consentTagId: FIELD },
      { ...followUp, sequenceTemplate: { templateId: FIELD, parameters: ['contact_name'] } },
      { ...followUp, sequenceTemplate: { templateId: TEMPLATE, parameters: [] } },
      { ...followUp, sequenceTemplate: { templateId: TEMPLATE, parameters: [FIELD] } },
    ]) {
      expect((await PUT(request({ ...DEFAULT_SALES_CONFIG, followUp: invalid }))).status).toBe(400);
    }
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('accepts existing settings documents and scopes each playbook to one account stage', async () => {
    const legacy = { ...DEFAULT_SALES_CONFIG, playbooks: undefined };
    expect((await PUT(request(legacy))).status).toBe(200);
    const playbook = { stageId: STAGE, questions: 'What outcome do you need?', nextAction: 'Offer a consultation' };
    expect((await PUT(request({ ...legacy, playbooks: [playbook] }))).status).toBe(200);
    expect(h.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      account_id: ACCOUNT, settings: expect.objectContaining({ playbooks: [playbook] }),
    }), { onConflict: 'account_id' });
    h.upsert.mockClear();
    for (const invalid of [
      [playbook, playbook], [{ ...playbook, stageId: FIELD }], [{ ...playbook, questions: '' }],
    ]) {
      expect((await PUT(request({ ...legacy, playbooks: invalid }))).status).toBe(400);
    }
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('persists only validated settings under the authenticated account', async () => {
    const settings = {
      ...DEFAULT_SALES_CONFIG,
      enabled: { save: true, win: false, coach: true },
      qualificationFieldIds: [FIELD],
      stageRules: [{ stageId: STAGE, minScore: 60 }],
    };
    const response = await PUT(
      request({
        ...settings,
        account_id: 'other-tenant',
        api_key: 'unexpected',
      })
    );
    expect(response.status).toBe(200);
    expect(h.requireRole).toHaveBeenCalledWith('admin');
    expect(h.upsert).toHaveBeenCalledWith(
      { account_id: ACCOUNT, settings, updated_at: expect.any(String) },
      { onConflict: 'account_id' }
    );
  });

  it.each([
    [
      'qualificationFieldIds',
      { qualificationFieldIds: ['00000000-0000-4000-8000-000000000099'] },
    ],
    [
      'stageRules',
      {
        stageRules: [
          { stageId: '00000000-0000-4000-8000-000000000099', minScore: 80 },
        ],
      },
    ],
    ['highIntentThreshold', { highIntentThreshold: 1 }],
    [
      'followUp',
      { followUp: { delayHours: 24, maxAttempts: 0, recoveryAfterHours: 72 } },
    ],
    ['timeZone', { timeZone: '+05:30' }],
    [
      'businessHours',
      {
        businessHours: [
          { day: 1, opensAt: '09:00', closesAt: '17:00' },
          { day: 1, opensAt: '13:00', closesAt: '18:00' },
        ],
      },
    ],
  ])('rejects invalid %s before writing', async (field, change) => {
    const response = await PUT(request({ ...DEFAULT_SALES_CONFIG, ...change }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ field });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('rejects role violations, stale account, malformed JSON and oversized bodies', async () => {
    h.requireRole.mockRejectedValueOnce(new ForbiddenError());
    expect((await PUT(request(DEFAULT_SALES_CONFIG))).status).toBe(403);
    expect(
      (await PUT(request(DEFAULT_SALES_CONFIG, 'stale-account'))).status
    ).toBe(409);
    expect((await PUT(request('{'))).status).toBe(400);
    expect(
      (await PUT(request(' '.repeat(SALES_CONFIG_MAX_BYTES + 1)))).status
    ).toBe(413);
    expect(h.upsert).not.toHaveBeenCalled();
  });
});
