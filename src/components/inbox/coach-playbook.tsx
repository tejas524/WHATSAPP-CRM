'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import type { CoachPlaybook as Playbook } from '@/lib/sales/coach'

export function CoachPlaybook({
  accountId, conversationId, refreshToken,
}: { accountId: string; conversationId: string; refreshToken: number }) {
  const t = useTranslations('Inbox.coach')
  const [data, setData] = useState<Playbook | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams({ conversationId })
    fetch(`/api/sales/coach?${params}`, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (response.status === 204) return null
        if (!response.ok) throw new Error()
        const result = await response.json()
        return result.accountId === accountId && result.conversationId === conversationId ? result.playbook : null
      })
      .then((playbook) => { if (!controller.signal.aborted) setData(playbook) })
      .catch(() => { if (!controller.signal.aborted) setData(null) })
    return () => controller.abort()
  }, [accountId, conversationId, refreshToken])

  if (!data) return null
  return (
    <details className="max-h-40 shrink-0 overflow-auto border-t bg-card px-3 py-2 text-sm">
      <summary className="cursor-pointer font-medium">{t('playbook', { stage: data.stageName })}</summary>
      <div className="mt-2 space-y-2 break-words">
        <div>
          <p className="text-xs font-medium text-muted-foreground">{t('questions')}</p>
          <p className="whitespace-pre-line">{data.questions}</p>
        </div>
        <div>
          <p className="text-xs font-medium text-muted-foreground">{t('nextAction')}</p>
          <p>{data.nextAction}</p>
        </div>
      </div>
    </details>
  )
}
