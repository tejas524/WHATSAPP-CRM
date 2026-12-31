import { NextResponse } from 'next/server';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  InvalidSalesConfig,
  parseSalesConfig,
  SALES_CONFIG_MAX_BYTES,
} from '@/lib/sales/config';
import {
  loadSalesConfig,
  loadSalesConfigCatalog,
} from '@/lib/sales/config-store';

export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount();
    const [settings, catalog] = await Promise.all([
      loadSalesConfig(supabase, accountId),
      loadSalesConfigCatalog(supabase, accountId),
    ]);
    return NextResponse.json({ settings, catalog, accountId });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(
      `sales-config:${userId}`,
      RATE_LIMITS.adminAction
    );
    if (!limit.success) return rateLimitResponse(limit);

    // Prevent a stale settings form from writing into a newly selected account.
    if (request.headers.get('x-account-id') !== accountId)
      return new Response(null, { status: 409 });

    const reader = request.body?.getReader();
    if (!reader)
      return NextResponse.json({ field: 'document' }, { status: 400 });
    const decoder = new TextDecoder();
    let bytes = 0;
    let raw = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > SALES_CONFIG_MAX_BYTES) {
          await reader.cancel();
          return NextResponse.json({ field: 'document' }, { status: 413 });
        }
        raw += decoder.decode(value, { stream: true });
      }
      raw += decoder.decode();
    } finally {
      reader.releaseLock();
    }

    const catalog = await loadSalesConfigCatalog(supabase, accountId);
    const settings = parseSalesConfig(JSON.parse(raw), catalog);
    const { error } = await supabaseAdmin().from('sales_configs').upsert(
      {
        account_id: accountId,
        settings,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'account_id' }
    );
    if (error) throw error;
    return NextResponse.json({ settings });
  } catch (err) {
    if (err instanceof SyntaxError || err instanceof InvalidSalesConfig) {
      return NextResponse.json(
        { field: err instanceof InvalidSalesConfig ? err.message : 'document' },
        { status: 400 }
      );
    }
    return toErrorResponse(err);
  }
}
