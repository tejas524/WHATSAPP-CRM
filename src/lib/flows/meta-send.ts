import {
  sendInteractiveButtons,
  sendInteractiveList,
  sendMediaMessage,
  sendTextMessage,
  type InteractiveButton,
  type InteractiveListSection,
  type MediaKind,
  type MetaSendResult,
} from '@/lib/whatsapp/meta-api'
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  persistBotMessage,
  resolveEngineRecipient,
  sendWithPhoneVariants,
} from '@/lib/whatsapp/engine-send'
import { supabaseAdmin } from './admin-client'
import { getT } from '@/lib/i18n/translate'
import { sendWatiText, usesWati } from '@/lib/whatsapp/wati'

const t = getT('LibErrors')

// Flows-side provider routing. Shared send plumbing lives in
// src/lib/whatsapp/engine-send.ts.

/**
 * Resolve the account's Meta sending credentials: the phone number id
 * plus the DECRYPTED access token from `whatsapp_config`. The single
 * home for that decrypt step — callers outside this file (the AI
 * auto-reply's typing indicator) reuse it rather than growing a copy.
 */
export async function loadAccountMetaCredentials(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
): Promise<{ phoneNumberId: string; accessToken: string }> {
  const { data: config, error: configErr } = await db
    .from('whatsapp_config')
    .select('phone_number_id, access_token')
    .eq('account_id', accountId)
    .single()
  if (configErr || !config) {
    throw new Error(t('send.notConfigured'))
  }
  return {
    phoneNumberId: config.phone_number_id,
    accessToken: decrypt(config.access_token),
  }
}

interface EngineSendTargetArgs {
  accountId: string
  conversationId: string
  contactId: string
}

/** Resolve recipient, send through the configured provider, and persist. */
async function engineSendBase(
  args: EngineSendTargetArgs,
  send: (
    creds: { phoneNumberId: string; accessToken: string },
    phone: string,
  ) => Promise<MetaSendResult>,
  message: (waMessageId: string) => {
    row: Record<string, unknown>
    lastMessageText: string
  },
  watiText?: string,
): Promise<{ whatsapp_message_id: string }> {
  const db = supabaseAdmin()

  const recipient = await resolveEngineRecipient(db, args)

  let waMessageId: string
  if (usesWati(args.accountId)) {
    if (watiText === undefined) throw new Error('WATI staging supports only text messages')
    if (!recipient.sendTarget.isPhone) throw new Error('WATI needs a recipient phone number')
    waMessageId = await sendWatiText(recipient.sendTarget.target, watiText)
  } else {
    const creds = await loadAccountMetaCredentials(db, args.accountId)
    waMessageId = await sendWithPhoneVariants(db, recipient, async (phone) => {
      const r = await send(creds, phone)
      return r.messageId
    })
  }

  await persistBotMessage(db, {
    accountId: args.accountId,
    conversationId: args.conversationId,
    ...message(waMessageId),
  })

  return { whatsapp_message_id: waMessageId }
}

interface SendTextEngineArgs {
  /** Account-level tenancy key. Drives contact + whatsapp_config
   *  lookups so a flow authored by user A still sends through the
   *  WhatsApp number user B saved on the same account. */
  accountId: string
  /** Original author of the flow — used for INSERT audit columns
   *  and for resolving the agent's identity in logs. Not consulted
   *  for tenancy. */
  userId?: string
  conversationId: string
  contactId: string
  text: string
  interactivePayload?: InteractiveMessagePayload
  /** Marks the persisted message row `ai_generated = true` so the inbox
   *  badges it as an AI reply. Only the auto-reply bot sets this;
   *  deterministic Flow/automation sends leave it false. */
  aiGenerated?: boolean
}

/**
 * Send a plain-text WhatsApp message from the Flows engine.
 *
 * Used by the runner's `send_message` and `collect_input` nodes —
 * both prompt the customer with text and either auto-advance (the
 * send_message case) or suspend awaiting a text reply (collect_input).
 */
export async function engineSendText(
  args: SendTextEngineArgs,
): Promise<{ whatsapp_message_id: string }> {
  return engineSendBase(
    args,
    ({ phoneNumberId, accessToken }, phone) =>
      sendTextMessage({
        phoneNumberId,
        accessToken,
        to: phone,
        text: args.text,
      }),
    (waMessageId) => ({
      row: {
        content_type: 'text',
        content_text: args.text,
        message_id: waMessageId,
        status: 'sent',
        ai_generated: args.aiGenerated ?? false,
        ...(args.interactivePayload && { interactive_payload: args.interactivePayload }),
      },
      lastMessageText: args.text,
    }),
    args.text,
  )
}

interface SendMediaEngineArgs {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  kind: MediaKind
  link: string
  caption?: string
  voice?: boolean
  aiGenerated?: boolean
  replyToMessageId?: string
  contextMessageId?: string
  /** Document-only; ignored by Meta for image/video. */
  filename?: string
}

/**
 * Send an image / video / document from the Flows engine.
 *
 * Used by the runner's `send_media` node. Auto-advances after the
 * send lands (same suspend semantics as send_message). Same
 * phone-variant retry + DB persistence as the text/interactive
 * senders; persists the outgoing message with `content_type` matching
 * the media kind so the inbox renders the right preview.
 */
export async function engineSendMedia(
  args: SendMediaEngineArgs,
): Promise<{ whatsapp_message_id: string }> {
  return engineSendBase(
    args,
    ({ phoneNumberId, accessToken }, phone) =>
      sendMediaMessage({
        phoneNumberId,
        accessToken,
        to: phone,
        accountId: args.accountId,
        kind: args.kind,
        link: args.link,
        caption: args.caption,
        filename: args.filename,
        ...(args.voice && { voice: true }),
        ...(args.contextMessageId && { contextMessageId: args.contextMessageId }),
      }),
    (waMessageId) => {
      // Media content types are allowed since migrations 001/010; the
      // caption doubles as the conversation preview.
      const preview = args.caption?.trim() || `[${args.kind}]`
      return {
        row: {
          content_type: args.kind,
          content_text: args.caption ?? null,
          message_id: waMessageId,
          status: 'sent',
          ...(args.voice && { media_url: args.link, media_type: 'audio/ogg' }),
          ...(args.aiGenerated && { ai_generated: true }),
          ...(args.replyToMessageId && { reply_to_message_id: args.replyToMessageId }),
        },
        lastMessageText: preview,
      }
    },
  )
}

interface SendInteractiveButtonsEngineArgs {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  bodyText: string
  buttons: InteractiveButton[]
  headerText?: string
  footerText?: string
}

interface SendInteractiveListEngineArgs {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  bodyText: string
  buttonLabel: string
  sections: InteractiveListSection[]
  headerText?: string
  footerText?: string
}

/**
 * Send an interactive-button WhatsApp message from the Flows engine.
 *
 * Persists the outgoing message to `messages` with
 * `content_type='interactive'` and `sender_type='bot'` so the inbox
 * surfaces it with the "Button reply" affordance and the conversation
 * thread reflects the bot's prompt.
 *
 * Returns the Meta message id so the caller (engine) can stash it on
 * the `flow_runs.last_prompt_message_id` field for later reference.
 */
export async function engineSendInteractiveButtons(
  args: SendInteractiveButtonsEngineArgs,
): Promise<{ whatsapp_message_id: string }> {
  return sendInteractive({ ...args, kind: 'buttons' })
}

/**
 * Send an interactive-list WhatsApp message from the Flows engine.
 * Used when the flow needs more than 3 options (Meta's button cap).
 */
export async function engineSendInteractiveList(
  args: SendInteractiveListEngineArgs,
): Promise<{ whatsapp_message_id: string }> {
  return sendInteractive({ ...args, kind: 'list' })
}

type SendInput =
  | (SendInteractiveButtonsEngineArgs & { kind: 'buttons' })
  | (SendInteractiveListEngineArgs & { kind: 'list' })

async function sendInteractive(
  input: SendInput,
): Promise<{ whatsapp_message_id: string }> {
  const common = { body: input.bodyText, header: input.headerText, footer: input.footerText }
  const payload: InteractiveMessagePayload = input.kind === 'buttons'
    ? { ...common, kind: 'buttons', buttons: input.buttons }
    : { ...common, kind: 'list', button_label: input.buttonLabel, sections: input.sections }

  if (usesWati(input.accountId)) {
    // Number options continuously across all list sections.
    let option = 0
    const entry = (title: string) => `${++option}. ${title}`
    const options = payload.kind === 'buttons'
      ? payload.buttons.map(({ title }) => entry(title))
      : payload.sections.flatMap((section) => [
          section.title,
          ...section.rows.map(({ title, description }) =>
            entry(description ? `${title} — ${description}` : title)),
        ])
    const text = [input.headerText, input.bodyText, ...options, input.footerText, 'Reply with the option number.']
      .filter(Boolean).join('\n')
    return engineSendText({ ...input, text, interactivePayload: payload })
  }

  return engineSendBase(
    input,
    ({ phoneNumberId, accessToken }, phone) => {
      if (input.kind === 'buttons') {
        return sendInteractiveButtons({
          phoneNumberId,
          accessToken,
          to: phone,
          bodyText: input.bodyText,
          buttons: input.buttons,
          headerText: input.headerText,
          footerText: input.footerText,
        })
      }
      return sendInteractiveList({
        phoneNumberId,
        accessToken,
        to: phone,
        bodyText: input.bodyText,
        buttonLabel: input.buttonLabel,
        sections: input.sections,
        headerText: input.headerText,
        footerText: input.footerText,
      })
    },
    (waMessageId) => ({
      row: {
        content_type: 'interactive',
        content_text: input.bodyText,
        interactive_payload: payload,
        message_id: waMessageId,
        status: 'sent',
      },
      lastMessageText: input.bodyText,
    }),
  )
}
