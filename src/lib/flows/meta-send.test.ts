import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { persistBotMessage, sendWithPhoneVariants } from '@/lib/whatsapp/engine-send'
import { sendWatiText } from '@/lib/whatsapp/wati'
import { engineSendInteractiveList, engineSendMedia } from './meta-send'

vi.mock('./admin-client', () => ({ supabaseAdmin: () => ({}) }))
vi.mock('@/lib/whatsapp/engine-send', () => ({
  resolveEngineRecipient: vi.fn(async () => ({
    sendTarget: { target: '15551230000', isPhone: true },
  })),
  persistBotMessage: vi.fn(),
  sendWithPhoneVariants: vi.fn(),
}))
vi.mock('@/lib/whatsapp/wati', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/whatsapp/wati')>(),
  sendWatiText: vi.fn(async () => 'wati:reply-1'),
}))

const target = {
  accountId: 'wati-account', conversationId: 'conv-1', contactId: 'contact-1', userId: 'user-1',
}

describe('WATI Flow sends', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('WATI_ACCOUNT_ID', target.accountId)
  })

  afterEach(() => vi.unstubAllEnvs())

  it('sends list choices as numbered text and saves their routing IDs', async () => {
    const sections = [
      { title: 'Products', rows: [{ id: 'products', title: 'Browse' }] },
      { title: 'Support', rows: [{ id: 'help', title: 'Get help', description: 'Talk to us' }] },
    ]
    const text = 'Choose an option\nProducts\n1. Browse\nSupport\n2. Get help — Talk to us\nReply with the option number.'

    await expect(engineSendInteractiveList({
      ...target, bodyText: 'Choose an option', buttonLabel: 'Options', sections,
    })).resolves.toEqual({ whatsapp_message_id: 'wati:reply-1' })

    expect(sendWatiText).toHaveBeenCalledExactlyOnceWith('15551230000', text)
    expect(persistBotMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      conversationId: target.conversationId,
      row: expect.objectContaining({
        message_id: 'wati:reply-1', content_type: 'text', content_text: text,
        interactive_payload: expect.objectContaining({ kind: 'list', sections }),
      }),
    }))
    expect(sendWithPhoneVariants).not.toHaveBeenCalled()
  })

  it('fails a media step without trying the Meta sender', async () => {
    await expect(engineSendMedia({ ...target, kind: 'image', link: 'https://example.com/image.png' }))
      .rejects.toThrow('WATI staging supports only text messages')
    expect(sendWatiText).not.toHaveBeenCalled()
    expect(sendWithPhoneVariants).not.toHaveBeenCalled()
  })
})
