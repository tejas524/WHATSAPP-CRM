import { afterEach, describe, expect, it, vi } from 'vitest'
import { sendWatiText, usesWati, watiConnection, watiMessageId } from './wati'

function configure() {
  vi.stubEnv('WATI_ACCOUNT_ID', 'staging')
  vi.stubEnv('WATI_SENDER_NUMBER', '14795550101')
  vi.stubEnv('WATI_API_BASE_URL', 'https://live-mt-server.wati.io/123')
  vi.stubEnv('WATI_API_TOKEN', 'Bearer example-token')
  vi.stubEnv('WATI_WEBHOOK_TOKEN', 'a'.repeat(32))
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('WATI staging sender', () => {
  it('limits routing to one account and rejects an unexpected endpoint', () => {
    configure()
    expect(usesWati('staging')).toBe(true)
    expect(usesWati('different-account')).toBe(false)
    vi.stubEnv('WATI_API_BASE_URL', 'https://wati.io.example.com/123')
    expect(watiConnection()).toBeNull()
  })

  it('sends a correlated text reply through the configured sender', async () => {
    configure()
    const fetchMock = vi.fn(async (_url: URL, _options: RequestInit) =>
      Response.json({ result: true }))
    vi.stubGlobal('fetch', fetchMock)
    const id = await sendWatiText('14795550102', 'Test & reply', 'wamid.original')
    const [url, options] = fetchMock.mock.calls[0]
    expect(url.pathname).toBe('/123/api/v1/sendSessionMessage/14795550102')
    expect(url.searchParams.get('channelPhoneNumber')).toBe('14795550101')
    expect(url.searchParams.get('messageText')).toBe('Test & reply')
    expect(url.searchParams.get('replyContextId')).toBe('wamid.original')
    expect(id).toBe(watiMessageId(url.searchParams.get('localMessageId')!))
    expect(options).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer example-token' },
    })
  })

  it('rejects a business failure returned with HTTP 200', async () => {
    configure()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ result: false })))
    await expect(sendWatiText('14795550102', 'Test')).rejects.toThrow('did not confirm')
  })
})
