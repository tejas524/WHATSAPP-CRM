'use client'

import { useEffect, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { CoachPerformance } from '@/lib/sales/coach'
import { useFormatDuration } from './use-format-duration'

const metrics = ['response', 'qualified', 'callbacks', 'followUps', 'recovery', 'conversion'] as const

export function CoachPerformanceCard({ accountId, periodStart }: { accountId: string; periodStart: string }) {
  const t = useTranslations('Dashboard.coach')
  const format = useFormatter()
  const duration = useFormatDuration()
  const [rows, setRows] = useState<CoachPerformance[] | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams({ periodStart })
    let loading = false
    const refresh = async () => {
      if (loading || document.visibilityState === 'hidden') return
      loading = true
      try {
        const response = await fetch(`/api/sales/coach?${params}`, { cache: 'no-store', signal: controller.signal })
        if (controller.signal.aborted) return
        if (response.status === 204) {
          setRows(null)
          setFailed(false)
          return
        }
        if (!response.ok) throw new Error()
        const data = await response.json()
        if (!controller.signal.aborted && data.accountId === accountId) {
          setRows(data.reps)
          setFailed(false)
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      } finally {
        loading = false
      }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 60_000)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [accountId, periodStart])

  if (!rows && !failed) return null
  const fraction = (count: number, total: number) => t('rate', {
    count, total,
    rate: format.number(count / total, { style: 'percent', maximumFractionDigits: 1 }),
  })
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
        <CardDescription>{t('attribution')}</CardDescription>
      </CardHeader>
      <CardContent>
        {failed && <p role="alert" className="mb-2 text-sm text-muted-foreground">{t('loadFailed')}</p>}
        {!!rows?.length && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('representative')}</TableHead>
                {metrics.map((metric) => <TableHead key={metric} className="whitespace-normal text-right">{t(metric)}</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.user_id ?? 'unassigned'}>
                  <TableCell>{row.name || t(row.user_id ? 'unnamed' : 'unassigned')}</TableCell>
                  {[
                    row.median_reply_minutes === null ? null : duration(row.median_reply_minutes),
                    format.number(row.qualified), format.number(row.callbacks),
                    row.follow_ups > 0 ? fraction(row.follow_up_replies, row.follow_ups) : null,
                    row.recoveries > 0 ? fraction(row.recovery_replies, row.recoveries) : null,
                    row.won + row.lost > 0 ? fraction(row.won, row.won + row.lost) : null,
                  ].map((value, index) => (
                    <TableCell key={metrics[index]} className="text-right tabular-nums">{value ?? '—'}</TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {rows?.length === 0 && <p className="text-sm text-muted-foreground">{t('empty')}</p>}
      </CardContent>
    </Card>
  )
}
