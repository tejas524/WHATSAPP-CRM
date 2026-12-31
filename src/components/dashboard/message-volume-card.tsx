'use client';

import { useState } from 'react';
import {
  CalendarDays,
  ChevronDown,
  MessageCircle,
  MessageSquare,
} from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  Card,
  CardContent,
  CardDescription,
  CardTitle,
} from '@/components/ui/card';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  bucketDate,
  busiestBucket,
  busiestHours,
  OVERVIEW_RANGES,
  type DashboardOverview,
  type OverviewRange,
} from '@/lib/dashboard/overview';
import { EmptyState } from './empty-state';
import { Skeleton } from './skeleton';

type View = 'time' | 'hours';

export function MessageVolumeCard({
  data,
  range,
  onRangeChange,
}: {
  data: DashboardOverview | null;
  range: OverviewRange;
  onRangeChange: (range: OverviewRange) => void;
}) {
  const t = useTranslations('Dashboard.overview.volume');
  const rangeText = useTranslations('Dashboard.overview.header');
  const format = useFormatter();
  const [view, setView] = useState<View>('time');

  const hourLabel = (hour: number) =>
    format.dateTime(new Date(2000, 0, 1, hour), { hour: 'numeric' });

  const incomingLabel = t('incoming');
  const outgoingLabel = t('outgoing');
  const averageLabel = t('averageIncoming');

  const series = data?.volume.series ?? [];
  const byHour = range === 1;
  const totalIn = series.reduce((sum, p) => sum + p.incoming, 0);
  const totalOut = series.reduce((sum, p) => sum + p.outgoing, 0);
  const busiest = busiestBucket(series);
  const peakHours = busiestHours(data?.volume.hourly ?? []);
  const days = data?.days ?? 1;

  const timeData = series.map((p) => {
    const d = bucketDate(p.t);
    return {
      label: byHour
        ? hourLabel(d.getHours())
        : format.dateTime(
            d,
            days <= 7
              ? { weekday: 'short' }
              : { day: 'numeric', month: 'short' }
          ),
      incoming: p.incoming,
      outgoing: p.outgoing,
    };
  });

  const hoursData = (data?.volume.hourly ?? []).map((count, hour) => ({
    label: hourLabel(hour),
    average: Math.round((count / days) * 10) / 10,
  }));

  const busiestLabel = busiest
    ? byHour
      ? hourLabel(bucketDate(busiest.t).getHours())
      : format.dateTime(bucketDate(busiest.t), {
          weekday: 'short',
          day: 'numeric',
          month: 'short',
        })
    : t('none');

  return (
    <Card className="ring-border h-full min-w-0 gap-5 [--volume-in:var(--chart-1)] [--volume-out:color-mix(in_oklab,var(--chart-1)_40%,var(--foreground))]">
      <div className="flex flex-wrap items-center justify-between gap-4 px-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="bg-primary/15 text-primary grid size-11 shrink-0 place-items-center rounded-xl">
            <MessageCircle className="size-6" aria-hidden />
          </div>
          <div>
            <CardTitle className="text-lg font-semibold">
              {t('title')}
            </CardTitle>
            <CardDescription>
              {view === 'time' ? t('description') : t('hoursDescription')}
            </CardDescription>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:gap-3">
          <Tabs value={view} onValueChange={(v) => setView(v as View)}>
            <TabsList className="border-border h-9 rounded-full border bg-transparent p-0.5">
              <TabsTrigger
                value="time"
                className="data-active:bg-primary data-active:text-primary-foreground dark:data-active:bg-primary dark:data-active:text-primary-foreground rounded-full px-3 text-xs dark:data-active:border-transparent"
              >
                {byHour ? t('byHour') : t('byDay')}
              </TabsTrigger>
              <TabsTrigger
                value="hours"
                className="data-active:bg-primary data-active:text-primary-foreground dark:data-active:bg-primary dark:data-active:text-primary-foreground rounded-full px-3 text-xs dark:data-active:border-transparent"
              >
                {t('busiestHours')}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <label className="border-border hover:bg-muted/50 relative inline-flex h-9 items-center rounded-xl border motion-safe:transition-colors">
            <CalendarDays
              className="pointer-events-none absolute left-2.5 size-4"
              aria-hidden
            />
            <select
              aria-label={rangeText('rangeLabel')}
              className="focus-visible:outline-ring h-full appearance-none rounded-xl bg-transparent pr-8 pl-8 text-xs font-medium focus-visible:outline-2"
              value={range}
              onChange={(event) =>
                onRangeChange(Number(event.target.value) as OverviewRange)
              }
            >
              {OVERVIEW_RANGES.map((days) => (
                <option
                  key={days}
                  value={days}
                  className="bg-popover text-popover-foreground"
                >
                  {rangeText(`range.${days}`)}
                </option>
              ))}
            </select>
            <ChevronDown
              className="pointer-events-none absolute right-2.5 size-3.5"
              aria-hidden
            />
          </label>
        </div>
      </div>
      <CardContent className="@container flex flex-1 flex-col gap-4">
        {!data ? (
          <Skeleton className="h-[260px] w-full" />
        ) : totalIn + totalOut === 0 ? (
          <EmptyState
            icon={MessageSquare}
            title={t('empty')}
            hint={t('emptyHint')}
            className="flex-1"
          />
        ) : (
          <div
            key={`${range}-${view}`}
            data-dashboard-enter
            className="flex flex-1 flex-col gap-4"
          >
            <dl
              className={
                view === 'time'
                  ? 'border-border grid grid-cols-2 gap-y-3 rounded-xl border py-3 @2xl:grid-cols-4 @2xl:[&>div+div]:border-l'
                  : 'border-border grid grid-cols-2 gap-y-3 rounded-xl border py-3'
              }
            >
              {view === 'time' ? (
                <>
                  <Stat label={incomingLabel} value={format.number(totalIn)} />
                  <Stat label={outgoingLabel} value={format.number(totalOut)} />
                  <Stat
                    label={byHour ? t('perHour') : t('perDay')}
                    value={format.number(totalIn / Math.max(1, series.length), {
                      maximumFractionDigits: 0,
                    })}
                  />
                  <Stat
                    label={byHour ? t('busiestHour') : t('busiestDay')}
                    value={busiestLabel}
                    calendar
                  />
                </>
              ) : (
                <>
                  <Stat
                    label={t('peakHour')}
                    value={
                      peakHours[0] != null ? hourLabel(peakHours[0]) : t('none')
                    }
                  />
                  <Stat
                    label={t('secondPeak')}
                    value={
                      peakHours[1] != null ? hourLabel(peakHours[1]) : t('none')
                    }
                  />
                </>
              )}
            </dl>
            <div className="[&_.recharts-cartesian-axis-tick-value]:fill-muted-foreground [&_.recharts-legend-item-text]:!text-foreground h-64 min-w-0 sm:h-72 [&_.recharts-active-bar_path]:brightness-110 motion-safe:[&_.recharts-rectangle]:transition-[filter] motion-safe:[&_.recharts-rectangle]:duration-150">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart<(typeof timeData)[number] | (typeof hoursData)[number]>
                  data={view === 'time' ? timeData : hoursData}
                  barGap={3}
                  barCategoryGap="22%"
                  margin={{ top: 10, right: 8, bottom: 0, left: 0 }}
                >
                  <CartesianGrid
                    vertical={false}
                    stroke="var(--border)"
                    strokeDasharray="4 4"
                  />
                  <XAxis
                    dataKey="label"
                    axisLine={{ stroke: 'var(--border)' }}
                    tickLine={false}
                    tickMargin={8}
                    fontSize={12}
                  />
                  <YAxis
                    width={44}
                    allowDecimals={view === 'hours'}
                    axisLine={{ stroke: 'var(--border)' }}
                    tickLine={false}
                    fontSize={11}
                    tickFormatter={(value: number) =>
                      format.number(value, { notation: 'compact' })
                    }
                  />
                  <Tooltip
                    cursor={{ fill: 'var(--foreground)', fillOpacity: 0.045 }}
                    isAnimationActive={false}
                    offset={12}
                    formatter={(value) =>
                      typeof value === 'number'
                        ? format.number(value, { maximumFractionDigits: 1 })
                        : value
                    }
                    labelStyle={{ fontWeight: 600, marginBottom: 4 }}
                    itemStyle={{
                      color: 'var(--popover-foreground)',
                      padding: '2px 0',
                    }}
                    contentStyle={{
                      backgroundColor: 'var(--popover)',
                      color: 'var(--popover-foreground)',
                      border: '1px solid var(--border)',
                      borderRadius: 8,
                      padding: '8px 12px',
                    }}
                  />
                  {view === 'time' && (
                    <Legend
                      iconType="square"
                      iconSize={10}
                      wrapperStyle={{ fontSize: 13, paddingTop: 12 }}
                    />
                  )}
                  <Bar
                    dataKey={view === 'time' ? 'incoming' : 'average'}
                    name={view === 'time' ? incomingLabel : averageLabel}
                    fill="var(--volume-in)"
                    radius={[6, 6, 0, 0]}
                    activeBar={{
                      stroke: 'var(--foreground)',
                      strokeOpacity: 0.45,
                      strokeWidth: 1,
                    }}
                    isAnimationActive={false}
                  />
                  {view === 'time' && (
                    <Bar
                      dataKey="outgoing"
                      name={outgoingLabel}
                      fill="var(--volume-out)"
                      radius={[6, 6, 0, 0]}
                      activeBar={{
                        stroke: 'var(--foreground)',
                        strokeOpacity: 0.45,
                        strokeWidth: 1,
                      }}
                      isAnimationActive={false}
                    />
                  )}
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function Stat({
  label,
  value,
  calendar,
}: {
  label: string;
  value: string;
  calendar?: boolean;
}) {
  return (
    <div className="border-border relative min-w-0 px-3 even:border-l sm:px-4">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="text-foreground mt-1 flex items-center gap-2 text-lg font-semibold tracking-tight tabular-nums sm:text-xl">
        {calendar && (
          <CalendarDays
            className="text-muted-foreground size-4 shrink-0"
            aria-hidden
          />
        )}
        {value}
      </dd>
    </div>
  );
}
