import { spawn } from 'node:child_process'
import ffmpeg from '@ffmpeg-installer/ffmpeg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { mediaProxyUrl } from '@/lib/storage/media-ref'
import { buildMediaPath, MEDIA_MAX_BYTES_BY_KIND } from '@/lib/storage/upload-media'
import { downloadMedia, getMediaUrl } from '@/lib/whatsapp/meta-api'
import { normalizeMimeType } from '@/lib/whatsapp/mirror-inbound-media'

import { GEMINI_BASE_URL } from './gemini'

export { geminiAccountKey as voiceApiKey } from './gemini'

const AUDIO_LIMIT = MEDIA_MAX_BYTES_BY_KIND.audio
const TRANSCRIPTION_MODEL = 'gemini-transcribe-1'
const SPEECH_MODEL = 'gemini-3.8-flash-tts'

interface GeminiPart {
  type: string
  text?: string
  data?: string
  mime_type?: string
}

async function runAudioModel(
  model: string, apiKey: string, body: Record<string, unknown>, signal: AbortSignal,
): Promise<GeminiPart[]> {
  const response = await fetch(`${GEMINI_BASE_URL}/interactions`, {
    method: 'POST',
    headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, model, store: false }),
    signal,
  })
  if (!response.ok) throw new Error(`Gemini ${model} failed (${response.status})`)

  const result: {
    status?: string
    steps?: { type: string; content?: GeminiPart[] }[]
  } = await response.json()
  if (result.status !== 'completed') throw new Error(`Gemini ${model} did not complete`)
  return (result.steps ?? []).filter((step) => step.type === 'model_output')
    .flatMap((step) => step.content ?? [])
}

function encodeWhatsAppAudio(wav: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const encoder = spawn(ffmpeg.path, [
      '-hide_banner', '-loglevel', 'error', '-f', 'wav', '-i', 'pipe:0',
      '-map', '0:a:0', '-ac', '1', '-c:a', 'libopus', '-b:a', '32k', '-f', 'ogg', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(5_000), windowsHide: true })

    const chunks: Buffer[] = []
    let size = 0
    encoder.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > AUDIO_LIMIT) encoder.kill()
      else chunks.push(chunk)
    })
    encoder.stdin.on('error', reject)
    encoder.on('error', reject)
    encoder.on('close', (code) => {
      if (code !== 0 || size === 0 || size > AUDIO_LIMIT) {
        reject(new Error('Could not encode Gemini speech as WhatsApp Ogg Opus'))
      } else {
        resolve(Buffer.concat(chunks, size))
      }
    })
    encoder.stdin.end(wav)
  })
}

export async function transcribeVoiceNote({ mediaId, accessToken, apiKey }: {
  mediaId: string
  accessToken: string
  apiKey: string
}): Promise<string> {
  const signal = AbortSignal.timeout(22_000)
  const media = await getMediaUrl({ mediaId, accessToken, signal })
  if (media.fileSize !== null && media.fileSize > AUDIO_LIMIT) {
    throw new Error('Voice note exceeds the audio size limit')
  }
  const { buffer, contentType } = await downloadMedia({ downloadUrl: media.url, accessToken, signal })
  const mime = [media.mimeType, contentType].map(normalizeMimeType).find((type) => type?.startsWith('audio/'))
  if (!buffer.length || buffer.length > AUDIO_LIMIT || !mime) {
    throw new Error('WhatsApp returned empty, oversized, or unsupported audio')
  }

  const parts = await runAudioModel(TRANSCRIPTION_MODEL, apiKey, {
    input: [{ type: 'audio', mime_type: mime, data: buffer.toString('base64') }],
    generation_config: { transcription_config: { mode: { type: 'verbatim' } } },
  }, signal)
  const transcript = parts.filter((part) => part.type === 'text').map((part) => part.text).join(' ').trim()
  if (!transcript) throw new Error('Voice note contained no transcribable speech')
  return transcript
}

export async function prepareVoiceReply({ storage, accountId, rowId, text, apiKey }: {
  storage: SupabaseClient['storage']
  accountId: string
  rowId: string
  text: string
  apiKey: string
}): Promise<string> {
  const parts = await runAudioModel(SPEECH_MODEL, apiKey, {
    input: [{ type: 'user_input', content: [{ type: 'text', text }] }],
    response_format: { type: 'audio', mime_type: 'audio/wav' },
    generation_config: { speech_config: [{ voice: 'Kore' }] },
  }, AbortSignal.timeout(20_000))
  const wavData = parts.find((part) => part.type === 'audio' && part.mime_type === 'audio/wav')?.data
  if (!wavData || wavData.length > Math.ceil(AUDIO_LIMIT / 3) * 4) {
    throw new Error('Gemini returned missing or oversized speech audio')
  }
  const audio = await encodeWhatsAppAudio(Buffer.from(wavData, 'base64'))
  const opusHeader = audio.indexOf('OpusHead')
  if (audio.length > AUDIO_LIMIT || audio.toString('ascii', 0, 4) !== 'OggS' ||
      opusHeader < 0 || opusHeader > 64 || audio[opusHeader + 9] !== 1) {
    throw new Error('Voice synthesis did not return WhatsApp-compatible mono OGG/Opus audio')
  }

  const bucket = 'chat-media'
  const path = buildMediaPath(accountId, `${rowId}.ogg`, null, 'ai-voice')
  const { error } = await storage.from(bucket).upload(path, audio, {
    contentType: 'audio/ogg',
    upsert: true,
  })
  if (error) throw new Error('Could not store the generated voice reply')
  return mediaProxyUrl(bucket, path)
}
