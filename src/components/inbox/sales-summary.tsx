'use client'

import { useTranslations } from 'next-intl'
import type { SalesSnapshot } from '@/lib/sales/save-turn'

export function SalesSummary({ snapshot }: { snapshot: SalesSnapshot }) {
  const t = useTranslations('Inbox.salesSummary')
  const { summary, score, facts, reasons, qualified } = snapshot
  return (
    <details className="border-t px-3 py-2 text-xs sm:px-4">
      <summary className="cursor-pointer font-medium text-foreground">
        {t('score', { score })}{qualified && <span className="ml-2 text-muted-foreground">{t('qualified')}</span>}
      </summary>
      <div className="mt-2 max-h-52 space-y-2 overflow-auto break-words text-muted-foreground">
        {summary.intent && summary.intent !== 'unknown' && <p>{t('intent', { intent: t(summary.intent) })}</p>}
        <QualificationFacts facts={facts} />
        {!!summary.objections?.length && <p>{t('objections', { objections: summary.objections.join(' · ') })}</p>}
        {summary.nextAction && <p>{t('nextAction', { action: summary.nextAction })}</p>}
        {reasons.length > 0 && (
          <ul className="list-disc pl-4">
            {reasons.map((reason, index) => (
              <li key={index}>{reason.kind === 'recent_activity'
                ? t('activityPoints', { hours: reason.withinHours, points: reason.points })
                : t('fieldPoints', { field: reason.label ?? '', points: reason.points })}</li>
            ))}
          </ul>
        )}
      </div>
    </details>
  )
}

export function QualificationFacts({ facts }: { facts: SalesSnapshot['facts'] }) {
  const t = useTranslations('Inbox.salesSummary')
  const entries = Object.values(facts)
  if (!entries.length) return null
  return (
    <section className="space-y-1 break-words text-xs">
      <h3 className="font-medium text-foreground">{t('requirements')}</h3>
      <dl>
        {entries.map((fact) => (
          <div key={fact.fieldId} className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2">
            <dt>{fact.label}</dt>
            <dd><details><summary className="cursor-pointer">{fact.value}</summary>
              <blockquote className="border-l pl-2">{fact.evidence.quote}</blockquote>
            </details></dd>
          </div>
        ))}
      </dl>
    </section>
  )
}
