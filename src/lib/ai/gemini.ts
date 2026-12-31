export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'

export function geminiAccountKey(accountId: string): string | undefined {
  if (accountId !== process.env.AI_VOICE_ACCOUNT_ID?.trim()) return undefined
  return process.env.GEMINI_API_KEY?.trim() || undefined
}
