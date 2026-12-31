'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/hooks/use-auth'
import { useCan } from '@/hooks/use-can'

type Status = 'pending' | 'paused' | 'sending' | 'completed' | 'cancelled' | 'failed' | 'review'
type Action = 'pause' | 'resume' | 'cancel' | 'resolve'
interface FollowUp {
  id: string
  conversation_id: string
  kind: 'sequence' | 'recovery'
  status: Status
  run_at: string
  attempt_count: number
  contact: { name: string | null; phone: string | null } | null
}

const actions: Partial<Record<Status, Action[]>> = {
  pending: ['pause', 'cancel'], paused: ['resume', 'cancel'], review: ['resolve'],
}

export function SalesFollowUps() {
  const t = useTranslations('Automations.salesFollowUps')
  const format = useFormatter()
  const { accountId } = useAuth()
  const canManage = useCan('edit-settings')
  const [data, setData] = useState<{ accountId: string; items: FollowUp[] }>()
  const [loadVersion, setLoadVersion] = useState(0)
  const [working, setWorking] = useState<string>()
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!accountId) return
    const controller = new AbortController()
    fetch('/api/automations/sales-follow-ups', { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error()
        const result = await response.json()
        if (!controller.signal.aborted && result.accountId === accountId) {
          setData(result)
          setFailed(false)
        }
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [accountId, loadVersion])

  async function apply(id: string, action: Action) {
    if (!accountId || working) return
    setWorking(id)
    try {
      const result = await fetch('/api/automations/sales-follow-ups', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-account-id': accountId },
        body: JSON.stringify({ id, action }),
      })
      if (!result.ok) throw new Error()
    } catch {
      toast.error(t('updateFailed'))
    } finally {
      setWorking(undefined)
      setLoadVersion((current) => current + 1)
    }
  }

  const items = data?.accountId === accountId ? data?.items : undefined
  if (!items?.length && !failed) return null
  return (
    <details className="rounded-lg border p-4" open={items?.some((item) => item.status === 'review') || undefined}>
      <summary className="cursor-pointer font-medium">{t('title')}</summary>
      {failed && <p role="alert" className="mt-2 text-sm text-muted-foreground">{t('loadFailed')}</p>}
      <ul className="mt-2 divide-y">
        {items?.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div>
              <Link className="text-sm font-medium hover:underline" href={`/inbox?c=${item.conversation_id}`}>
                {item.contact?.name || item.contact?.phone || t('conversation')}
              </Link>
              <p className="text-sm text-muted-foreground">
                {t(item.kind)} · {t(item.status)} · {t('attempts', { count: item.attempt_count })}
                {item.status === 'pending' && ` · ${format.dateTime(new Date(item.run_at), {
                  dateStyle: 'medium', timeStyle: 'short',
                })}`}
              </p>
              {item.status === 'review' && <p className="text-sm text-muted-foreground">{t('reviewHelp')}</p>}
            </div>
            {canManage && (
              <div className="flex gap-2">
                {actions[item.status]?.map((action) => (
                  <Button key={action} size="sm" variant="outline" disabled={!!working}
                    onClick={() => void apply(item.id, action)}>
                    {t(action)}
                  </Button>
                ))}
              </div>
            )}
          </li>
        ))}
      </ul>
    </details>
  )
}
