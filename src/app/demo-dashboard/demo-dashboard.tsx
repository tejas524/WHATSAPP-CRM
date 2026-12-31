'use client'

import { useState } from 'react'
import Link from 'next/link'
import { Blocks } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { ActivityFeed } from '@/components/dashboard/activity-feed'
import { OverviewHeader } from '@/components/dashboard/overview-header'
import { OverviewPanels } from '@/components/dashboard/overview-panels'
import { ModeToggle } from '@/components/layout/mode-toggle'
import { bottomNavItems, navItems } from '@/components/layout/sidebar-navigation'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import type { DashboardOverview, OverviewRange } from '@/lib/dashboard/overview'
import type { ActivityItem } from '@/lib/dashboard/types'
import { cn } from '@/lib/utils'

const NOW = Date.UTC(2026, 5, 8, 15)
const DEMO_USER = {
  name: 'Alex Morgan',
  email: 'alex.buildtend@gmail.com',
  initials: 'AM',
}
const MINUTE = 60_000
const DAY = 1_440 * MINUTE
const at = (minutes: number) => new Date(NOW + minutes * MINUTE).toISOString()

const activity: ActivityItem[] = [
  { id: '1', kind: 'message', text: 'Maya Patel replied to Riley Brooks', at: at(-4) },
  { id: '2', kind: 'deal', text: 'Northwind Studio moved to Proposal', at: at(-29) },
  { id: '3', kind: 'broadcast', text: 'June product update finished sending', at: at(-63) },
]

function sampleOverview(days: OverviewRange): DashboardOverview {
  const hourly = days === 1
  const count = hourly ? 24 : days
  const step = hourly ? 60 * MINUTE : DAY
  const end = Math.floor(NOW / step) * step
  const series = Array.from({ length: count }, (_, index) => {
    const volume = [26, 33, 28, 51, 42, 63, 48][index % 7]
    const incoming = hourly ? Math.round(volume / 4) : volume
    return {
      t: new Date(end - (count - 1 - index) * step).toISOString(),
      incoming,
      outgoing: Math.round(incoming * 0.74 + (index % 4)),
      newConversations: Math.round(incoming * 0.32),
      resolved: Math.round(incoming * 0.27),
      dealsWon: index % 3 === 0 ? 1 : 0,
    }
  })
  const newConversations = series.reduce((sum, point) => sum + point.newConversations, 0)
  const resolved = series.reduce((sum, point) => sum + point.resolved, 0)
  const dealsWon = series.reduce((sum, point) => sum + point.dealsWon, 0)
  const queue = [
    ['Riley Brooks', 'Could you send over the revised quote?', 43, 82, 'maya'],
    ['Jordan Lee', 'Tuesday afternoon works for me.', 24, 340, 'eli'],
    ['Sam Rivera', 'Is the team plan available monthly?', 9, 720, null],
  ] as const

  return {
    generatedAt: at(0), timeZone: 'UTC', days, unit: hourly ? 'hour' : 'day',
    periodStart: series[0].t,
    previousStart: new Date(end - (2 * count - 1) * step).toISOString(),
    previousEnd: new Date(end - count * step).toISOString(),
    replyTargetMinutes: 15,
    attention: {
      waiting: queue.length, oldestWaitingSince: at(-43), waitingOverTarget: 2,
      unassigned: 1, windowsClosing: 1, failed: 1,
      failedMessages: [{
        id: 'sample-failure', conversationId: 'sample-4', contactName: 'Casey Nguyen',
        contactPhone: null, preview: 'Thanks for reaching out.', errorCode: null,
        errorTitle: 'Sample delivery failure', at: at(-36),
      }],
      queue: queue.map(([contactName, preview, wait, closes, assignedAgentId], index) => ({
        conversationId: `sample-${index + 1}`, contactName, preview,
        contactPhone: null, avatarUrl: null, assignedAgentId,
        waitingSince: at(-wait), windowClosesAt: at(closes), handedOff: index === 1,
      })),
    },
    replies: {
      medianHuman: 12, medianHumanPrevious: 16,
      team: [
        { userId: 'maya', name: 'Maya Patel', avatarUrl: null, role: 'admin', presence: 'online', lastSeenAt: at(-1), open: 5, replies: 12 * days, medianMinutes: 9 },
        { userId: 'eli', name: 'Eli Morgan', avatarUrl: null, role: 'agent', presence: 'away', lastSeenAt: at(-8), open: 3, replies: 9 * days, medianMinutes: 14 },
      ],
      ai: { replies: 8 * days, medianMinutes: 1 },
    },
    volume: { series, hourly: Array.from({ length: 24 }, (_, hour) => Math.round(days * Math.max(0, 13 - Math.abs(hour - 14) * 1.8))) },
    kpis: {
      newConversations, newConversationsPrevious: Math.round(newConversations * 0.82),
      resolved, resolvedPrevious: Math.round(resolved * 0.88),
      dealsWon, dealsWonPrevious: Math.max(0, dealsWon - 1), dealsWonValue: dealsWon * 1850,
      broadcastDelivered: 42 * days, broadcastRead: 33 * days,
      broadcastDeliveredPrevious: 38 * days, broadcastReadPrevious: 27 * days,
    },
    pipeline: {
      pipelines: [{ id: 'sample-sales', name: 'Sales pipeline' }],
      stages: [
        { id: 'lead', pipelineId: 'sample-sales', name: 'New lead', color: '#38bdf8', dealCount: 18, totalValue: 15200 },
        { id: 'qualified', pipelineId: 'sample-sales', name: 'Qualified', color: '#a78bfa', dealCount: 11, totalValue: 11600 },
        { id: 'proposal', pipelineId: 'sample-sales', name: 'Proposal', color: '#34d399', dealCount: 6, totalValue: 8900 },
      ],
      stats: [{ pipelineId: 'sample-sales', won: dealsWon, lost: Math.floor(days / 3), avgDaysToWin: 6, idleDeals: 2 }],
    },
    campaigns: {
      latestBroadcast: { id: 'sample-broadcast', name: 'June product update', status: 'sent', at: at(-63), recipients: 44, delivered: 42, read: 33, replied: 8, failed: 2 },
      automationRuns: 16 * days, automationFailed: 1, flowFailed: 0, topFailingFlow: null,
      templatesApproved: 5, templatesRejected: 1,
    },
    setup: { whatsappConnected: true, hasContacts: true, hasApprovedTemplate: true, memberCount: 2, hasConversations: true },
  }
}

export function DemoDashboard() {
  const [range, setRange] = useState<OverviewRange>(7)
  const navigation = useTranslations('Sidebar')
  const data = sampleOverview(range)

  return (
    <div data-dashboard-motion className="min-h-dvh bg-sidebar p-2 lg:flex lg:gap-2">
      <aside className="flex flex-col px-2 pb-2 lg:sticky lg:top-2 lg:h-[calc(100dvh-1rem)] lg:w-56 lg:shrink-0 lg:px-3">
        <Link href="/demo-dashboard" className="flex h-14 shrink-0 items-center gap-2.5 px-2 font-semibold">
          <span className="grid size-9 place-items-center rounded-lg bg-primary text-primary-foreground">
            <Blocks className="size-5" aria-hidden />
          </span>
          Buildtend
        </Link>
        <nav aria-label={navigation('primaryNav')} className="flex min-h-0 gap-1 overflow-auto px-1 py-2 lg:flex-1 lg:flex-col">
          {[...navItems, ...bottomNavItems].map(({ href, labelKey, icon: Icon }) => {
            const active = href === '/dashboard'
            return (
              <Link
                key={href}
                href={active ? '/demo-dashboard' : href}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'flex min-h-9 shrink-0 items-center gap-2.5 rounded-md border-l-2 border-transparent px-2.5 py-1.5 text-sm font-medium whitespace-nowrap',
                  active
                    ? 'border-l-primary bg-sidebar-accent text-sidebar-accent-foreground'
                    : 'text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground',
                )}
              >
                <Icon className="size-4 shrink-0" aria-hidden />
                {navigation(labelKey)}
              </Link>
            )
          })}
        </nav>
        <div className="mt-2 flex min-w-0 shrink-0 items-center gap-2 rounded-lg border border-sidebar-border bg-sidebar-accent px-2.5 py-2">
          <Avatar className="size-8 shrink-0" aria-hidden>
            <AvatarFallback className="bg-primary/15 text-xs font-semibold text-primary">
              {DEMO_USER.initials}
            </AvatarFallback>
          </Avatar>
          <div className="min-w-0">
            <p className="truncate text-sm leading-tight font-medium">{DEMO_USER.name}</p>
            <p className="text-xs break-all text-muted-foreground">
              {DEMO_USER.email}
            </p>
          </div>
        </div>
      </aside>
      <main id="demo-overview" className="min-w-0 flex-1 space-y-4 rounded-xl border bg-background p-4 xl:p-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-lg font-semibold">{navigation('dashboard')}</h1>
          <div className="flex items-center gap-3">
            <ModeToggle />
            <Avatar className="size-9" role="img" aria-label={DEMO_USER.name} title={DEMO_USER.name}>
              <AvatarFallback className="bg-primary/15 text-xs font-semibold text-primary">
                {DEMO_USER.initials}
              </AvatarFallback>
            </Avatar>
          </div>
        </header>
        <OverviewHeader data={data} now={NOW} name={DEMO_USER.name} range={range} onRangeChange={setRange} demo />
        <OverviewPanels data={data} currency="USD" now={NOW} onlineCount={1} range={range} onRangeChange={setRange} />
        <div id="demo-activity">
          <ActivityFeed items={activity} loading={false} now={NOW} />
        </div>
      </main>
    </div>
  )
}
