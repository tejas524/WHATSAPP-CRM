import type { SupabaseClient } from '@supabase/supabase-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { prepareVoiceReply, transcribeVoiceNote, voiceApiKey } from './voice'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const api = 'https://generativelanguage.googleapis.com/v1beta/interactions'

function completed(content: object[]) {
  return Response.json({ status: 'completed', steps: [{ type: 'model_output', content }] })
}

function silentWav() {
  const wav = Buffer.alloc(44 + 4800)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(24000, 24)
  wav.writeUInt32LE(48000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  return wav
}

describe('Gemini voice provider', () => {
  it('enables voice only for the configured account', () => {
    vi.stubEnv('GEMINI_API_KEY', 'voice-key')
    vi.stubEnv('AI_VOICE_ACCOUNT_ID', 'voice-account')
    expect(voiceApiKey('voice-account')).toBe('voice-key')
    expect(voiceApiKey('another-account')).toBeUndefined()
  })

  it.each([
    ['Hindi', 'क्या कल सुबह दस बजे डेमो मिल सकता है?'],
    ['Marathi', 'उद्या सकाळी दहा वाजता डेमो मिळेल का?'],
    ['Hinglish', 'कल morning 10 बजे demo book कर सकते हैं?'],
    ['English', 'Can I book a demo tomorrow at 10?'],
  ])('passes %s text through transcription and speech and encodes mono Opus', async (_, text) => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ url: 'https://example.com/media', mime_type: 'audio/ogg; codecs=opus' }))
      .mockResolvedValueOnce(new Response('audio-bytes'))
      .mockResolvedValueOnce(completed([{ type: 'text', text }]))
      .mockResolvedValueOnce(completed([{ type: 'audio', mime_type: 'audio/wav', data: silentWav().toString('base64') }]))
    vi.stubGlobal('fetch', fetchMock)

    await expect(transcribeVoiceNote({ mediaId: '123', accessToken: 'meta-key', apiKey: 'voice-key' }))
      .resolves.toBe(text)
    const [transcriptionUrl, transcriptionRequest] = fetchMock.mock.calls[2]
    expect(transcriptionUrl).toBe(api)
    expect(transcriptionRequest?.headers).toMatchObject({ 'x-goog-api-key': 'voice-key' })
    expect(JSON.parse(transcriptionRequest?.body as string)).toMatchObject({
      model: 'gemini-transcribe-1',
      store: false,
      input: [{ type: 'audio', mime_type: 'audio/ogg', data: Buffer.from('audio-bytes').toString('base64') }],
      generation_config: { transcription_config: { mode: { type: 'verbatim' } } },
    })

    const upload = vi.fn().mockResolvedValue({ error: null })
    const from = vi.fn().mockReturnValue({ upload })
    const accountId = 'a1234567-1234-1234-1234-123456789abc'
    const rowId = 'b1234567-1234-1234-1234-123456789abc'
    const path = `account-${accountId}/ai-voice/${rowId}.ogg`
    await expect(prepareVoiceReply({
      storage: { from } as unknown as SupabaseClient['storage'],
      accountId, rowId, text, apiKey: 'voice-key',
    })).resolves.toBe(`/api/media/chat-media/${path}`)

    const [speechUrl, speechRequest] = fetchMock.mock.calls[3]
    expect(speechUrl).toBe(api)
    expect(JSON.parse(speechRequest?.body as string)).toMatchObject({
      model: 'gemini-3.8-flash-tts',
      store: false,
      input: [{ type: 'user_input', content: [{ type: 'text', text }] }],
      response_format: { type: 'audio', mime_type: 'audio/wav' },
    })
    expect(from).toHaveBeenCalledWith('chat-media')
    const [uploadedPath, audio, metadata] = upload.mock.calls[0]
    expect(uploadedPath).toBe(path)
    expect(audio.toString('ascii', 0, 4)).toBe('OggS')
    expect(audio[audio.indexOf('OpusHead') + 9]).toBe(1)
    expect(metadata).toEqual({ contentType: 'audio/ogg', upsert: true })
  })

  it('rejects missing audio without trying to upload it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completed([])))
    const from = vi.fn()
    await expect(prepareVoiceReply({
      storage: { from } as unknown as SupabaseClient['storage'],
      accountId: 'account', rowId: 'message', text: 'Hello', apiKey: 'voice-key',
    })).rejects.toThrow('missing or oversized speech audio')
    expect(from).not.toHaveBeenCalled()
  })
})
