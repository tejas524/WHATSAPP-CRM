import { randomUUID } from 'node:crypto'

export function usesWati(accountId: string): boolean {
  return !!accountId && accountId === process.env.WATI_ACCOUNT_ID?.trim()
}

export function watiConnection() {
  const accountId = process.env.WATI_ACCOUNT_ID?.trim()
  const apiToken = process.env.WATI_API_TOKEN?.trim().replace(/^Bearer\s+/i, '')
  const sender = process.env.WATI_SENDER_NUMBER?.trim()
  const webhookToken = process.env.WATI_WEBHOOK_TOKEN?.trim()
  const endpoint = process.env.WATI_API_BASE_URL?.trim().replace(/\/$/, '')

  if (
    !accountId || !apiToken || !sender || !/^[1-9]\d{6,14}$/.test(sender) ||
    !webhookToken || !/^[A-Za-z0-9_-]{32,128}$/.test(webhookToken) ||
    !endpoint || !/^https:\/\/[a-z0-9-]+\.wati\.io\/\d+$/i.test(endpoint)
  ) return null

  return { accountId, apiToken, sender, webhookToken, endpoint }
}

export function watiMessageId(localMessageId: string): string {
  return `wati:${localMessageId}`
}

export async function sendWatiText(to: string, text: string, replyTo?: string) {
  const config = watiConnection()
  if (!config) throw new Error('WATI staging configuration is incomplete')
  if (text.length > 4096) throw new Error('WATI text must be 4096 characters or fewer')

  const localMessageId = randomUUID()
  const url = new URL(`${config.endpoint}/api/v1/sendSessionMessage/${encodeURIComponent(to)}`)
  url.searchParams.set('messageText', text)
  url.searchParams.set('channelPhoneNumber', config.sender)
  url.searchParams.set('localMessageId', localMessageId)
  if (replyTo?.startsWith('wamid.')) url.searchParams.set('replyContextId', replyTo)

  const response = await watiFetch(url, config.apiToken, { method: "POST" })
  if (response.status === 404) return sendWatiSandboxText(config, to, text)
  if (!response.ok) throw new Error(`WATI rejected the request (HTTP ${response.status})`)
  const body: unknown = await response.json().catch(() => null)
  if (body && typeof body === "object" && (
    ("result" in body && body.result === false) ||
    ("success" in body && body.success === false)
  )) {
    throw new Error("WATI did not confirm the send. Check the recipient and active messaging session.")
  }
  return watiMessageId(localMessageId)
}

async function watiFetch(url: URL, apiToken: string, init: RequestInit = {}) {
  try {
    return await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${apiToken}`, Accept: 'application/json', ...init.headers },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new Error('Could not reach WATI. Check WATI before retrying this message.')
  }
}

async function sendWatiSandboxText(config: NonNullable<ReturnType<typeof watiConnection>>, to: string, text: string) {
  const channels = await watiFetch(new URL('/api/ext/v3/channels', config.endpoint), config.apiToken)
  if (!channels.ok) throw new Error(`WATI sandbox lookup failed (HTTP ${channels.status})`)
  const listing: { channels?: { phone_number?: string; is_sandbox?: boolean }[] } =
    await channels.json().catch(() => ({}))
  if (!Array.isArray(listing.channels) || !listing.channels.some(channel =>
    channel?.is_sandbox && channel.phone_number?.replace(/\D/g, '') === config.sender
  )) {
    throw new Error('WATI could not find the configured sender in its sandbox')
  }

  const response = await watiFetch(new URL('/api/ext/v3/conversations/messages/text', config.endpoint), config.apiToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: `sandbox:${to}`, text }),
  })
  if (!response.ok) {
    const failure = await response.json().catch(() => null)
    const code = typeof failure?.code === 'string' && /^SANDBOX_[A-Z_]+$/.test(failure.code)
      ? ` (${failure.code})` : ''
    throw new Error(`WATI sandbox rejected the reply (HTTP ${response.status})${code}`)
  }
  const body = await response.json().catch(() => null)
  const id = body?.message?.local_message_id || (body?.whatsappMessageId ?? body?.whatsapp_message_id ?? body?.messageId ??
    body?.message_id ?? body?.message?.whatsappMessageId ?? body?.message?.id ?? body?.id)
  if (typeof id !== 'string' || !id) {
    throw new Error('WATI accepted the reply without returning a message ID. Check WhatsApp before retrying.')
  }
  return watiMessageId(id)
}
