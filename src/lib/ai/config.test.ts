import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

// decrypt is identity in tests so we don't depend on real ciphertext.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `plain:${v}`,
}))

import { loadAiConfig } from './config'

function dbReturning(row: Record<string, unknown> | null): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    maybeSingle: () => Promise.resolve({ data: row, error: null }),
  }
  return chain as unknown as SupabaseClient
}

const ROW = {
  provider: 'openai',
  model: 'gpt-x',
  base_url: null,
  api_key: 'enc-key',
  system_prompt: null,
  is_active: false,
  auto_reply_enabled: false,
  auto_reply_max_per_conversation: 3,
  embeddings_api_key: null,
}

describe('loadAiConfig requireActive', () => {
  it('returns null for an inactive config by default', async () => {
    expect(await loadAiConfig(dbReturning(ROW), 'acct')).toBeNull()
  })

  it('returns the config when requireActive is false (Playground path)', async () => {
    const config = await loadAiConfig(dbReturning(ROW), 'acct', {
      requireActive: false,
    })
    expect(config).not.toBeNull()
    expect(config!.provider).toBe('openai')
    expect(config!.baseUrl).toBeNull()
    expect(config!.apiKey).toBe('plain:enc-key')
  })

  it('returns null when there is no row', async () => {
    expect(
      await loadAiConfig(dbReturning(null), 'acct', { requireActive: false }),
    ).toBeNull()
  })

  it('uses Gemini for the enabled account and keeps other tenants on their configured provider', async () => {
    vi.stubEnv('AI_VOICE_ACCOUNT_ID', 'gemini-account')
    vi.stubEnv('GEMINI_API_KEY', 'gemini-key')
    try {
      const db = dbReturning({ ...ROW, is_active: true, auto_reply_enabled: true, embeddings_api_key: 'search-key' })
      await expect(loadAiConfig(db, 'gemini-account')).resolves.toMatchObject({
        provider: 'openai_compatible',
        model: 'gemini-3.5-flash-lite',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
        apiKey: 'gemini-key',
        embeddingsApiKey: 'plain:search-key',
        autoReplyEnabled: true,
      })
      await expect(loadAiConfig(db, 'other-account')).resolves.toMatchObject({
        provider: 'openai', apiKey: 'plain:enc-key',
      })
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
