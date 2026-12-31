import { NextResponse } from 'next/server'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'
import { verifyTokenMatches } from '@/lib/whatsapp/webhook-signature'
import { processWatiEvent } from '@/lib/whatsapp/inbound-webhook'
import { watiConnection } from '@/lib/whatsapp/wati'

export const maxDuration = 60

export async function POST(request: Request, context: { params: Promise<{ token: string }> }) {
  const config = watiConnection()
  const { token } = await context.params
  if (!config || !verifyTokenMatches(config.webhookToken, token)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const raw = await readCappedBody(request)
  if (raw === null) return NextResponse.json({ error: 'Payload too large' }, { status: 413 })

  let event: unknown
  try {
    event = JSON.parse(raw)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  try {
    await processWatiEvent(event, config)
    return NextResponse.json({ status: 'received' })
  } catch {
    console.error('[wati-webhook] Event processing failed')
    return NextResponse.json({ error: 'Event processing failed' }, { status: 500 })
  }
}
