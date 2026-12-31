import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { watiConnection } from '@/lib/whatsapp/wati'

export async function GET() {
  try {
    const { accountId } = await requireRole('viewer')
    return NextResponse.json({ watiConfigured: watiConnection()?.accountId === accountId })
  } catch (error) {
    return toErrorResponse(error)
  }
}
