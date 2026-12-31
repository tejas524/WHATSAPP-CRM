'use client'

import type { DashboardOverview, OverviewRange } from '@/lib/dashboard/overview'
import { AttentionRow } from '@/components/dashboard/attention-row'
import { CampaignsCard } from '@/components/dashboard/campaigns-card'
import { KpiRow } from '@/components/dashboard/kpi-row'
import { MessageVolumeCard } from '@/components/dashboard/message-volume-card'
import { PipelineCard } from '@/components/dashboard/pipeline-card'
import { ReplyQueueCard } from '@/components/dashboard/reply-queue-card'
import { TeamCard } from '@/components/dashboard/team-card'

export function OverviewPanels({
  data,
  currency,
  now,
  onlineCount,
  range,
  onRangeChange,
}: {
  data: DashboardOverview | null
  currency: string
  now: number
  onlineCount: number
  range: OverviewRange
  onRangeChange: (range: OverviewRange) => void
}) {
  return (
    <>
    <KpiRow data={data} currency={currency} />
    <AttentionRow data={data} now={now} onlineCount={onlineCount} />

    <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(20rem,1fr)]">
      <MessageVolumeCard data={data} range={range} onRangeChange={onRangeChange} />
      <ReplyQueueCard data={data} now={now} />
    </div>

    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 2xl:grid-cols-3">
      <PipelineCard data={data} currency={currency} />
      <TeamCard data={data} now={now} />
      <div className="lg:col-span-2 2xl:col-span-1">
        <CampaignsCard data={data} />
      </div>
    </div>
    </>
  )
}
