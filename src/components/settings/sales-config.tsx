'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useFormatter, useTranslations } from 'next-intl';
import {
  CalendarDays,
  ClipboardList,
  GitBranch,
  Handshake,
  MessageCircle,
  Plus,
  Radar,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import {
  SALES_LIST_LIMIT,
  type SalesConfig,
  type SalesConfigCatalog,
  type ScoringRule,
} from '@/lib/sales/config';

const modes = {
  save: { icon: ShieldCheck, label: 'saveMode' },
  win: { icon: Radar, label: 'winMode' },
  coach: { icon: Sparkles, label: 'coachMode' },
} as const;

const sections = {
  leads: {
    icon: GitBranch,
    label: 'leadsTab',
    title: 'qualificationAndScoring',
  },
  followUp: { icon: MessageCircle, label: 'followUpTab', title: 'followUp' },
  calendar: {
    icon: CalendarDays,
    label: 'calendarTab',
    title: 'appointmentsAndHours',
  },
  playbooks: { icon: ClipboardList, label: 'playbooks', title: 'playbooks' },
  handoff: { icon: Handshake, label: 'handoffTab', title: 'handoffConditions' },
} as const;

type Section = keyof typeof sections;

function SalesPanel({
  section,
  disabled,
  children,
}: {
  section: Section;
  disabled: boolean;
  children: ReactNode;
}) {
  const t = useTranslations('Settings.salesConfig');
  return (
    <TabsContent
      value={section}
      keepMounted
      data-sales-section={section}
      className="bg-background min-w-0 rounded-xl border"
    >
      <h3 className="border-b px-4 py-3 text-sm font-semibold sm:px-5">
        {t(sections[section].title)}
      </h3>
      <fieldset disabled={disabled} className="min-w-0 space-y-5 p-4 sm:p-5">
        {children}
      </fieldset>
    </TabsContent>
  );
}

function RowList<T>({
  rows,
  change,
  create,
  children,
  addLabel,
  removeLabel,
}: {
  rows: T[];
  change: (rows: T[]) => void;
  create: () => T;
  children: (row: T, update: (row: T) => void) => ReactNode;
  addLabel: string;
  removeLabel: string;
}) {
  return (
    <div className="space-y-2">
      {rows.map((row, index) => (
        <div
          className="bg-muted/25 grid min-w-0 gap-3 rounded-lg border p-3 sm:flex sm:flex-wrap sm:items-end sm:[&>label]:flex-1"
          key={index}
        >
          {children(row, (value) =>
            change(rows.map((entry, i) => (i === index ? value : entry)))
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-muted-foreground hover:text-destructive justify-self-end"
            onClick={() => change(rows.filter((_, i) => i !== index))}
          >
            {removeLabel}
          </Button>
        </div>
      ))}
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={rows.length >= SALES_LIST_LIMIT}
        onClick={() => change([...rows, create()])}
      >
        <Plus data-icon="inline-start" />
        {addLabel}
      </Button>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Label className="grid min-w-0 items-start gap-1.5 text-sm">
      {label}
      {children}
    </Label>
  );
}

function NumberField({
  label,
  value,
  min = 1,
  max,
  change,
}: {
  label: string;
  value: number;
  min?: number;
  max: number;
  change: (value: number) => void;
}) {
  return (
    <Field label={label}>
      <Input
        type="number"
        required
        min={min}
        max={max}
        value={Number.isNaN(value) ? '' : value}
        onChange={(e) => change(e.currentTarget.valueAsNumber)}
      />
    </Field>
  );
}

function SelectField({
  label,
  value,
  options,
  change,
  optional = false,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  change: (value: string) => void;
  optional?: boolean;
}) {
  return (
    <Field label={label}>
      <select
        required={!optional}
        className="border-input bg-background text-foreground focus-visible:ring-ring h-9 w-full min-w-0 rounded-md border px-2 focus-visible:ring-2 disabled:opacity-50"
        value={value}
        onChange={(e) => change(e.currentTarget.value)}
      >
        <option value="">—</option>
        {value && !options.some((option) => option.value === value) && (
          <option value={value} disabled>
            —
          </option>
        )}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

const fieldKeys = [
  'document',
  'enabled',
  'qualificationFieldIds',
  'scoringRules',
  'qualifiedThreshold',
  'highIntentThreshold',
  'stageRules',
  'followUp',
  'timeZone',
  'businessHours',
  'appointmentTypes',
  'playbooks',
  'handoffConditions',
] as const;

export function SalesConfigCard({
  accountId,
  canEdit,
}: {
  accountId: string;
  canEdit: boolean;
}) {
  const t = useTranslations('Settings.salesConfig');
  const format = useFormatter();
  const [data, setData] = useState<{
    settings: SalesConfig;
    catalog: SalesConfigCatalog;
  } | null>(null);
  const [handoff, setHandoff] = useState('');
  const [saved, setSaved] = useState<SalesConfig | null>(null);
  const [section, setSection] = useState<Section>('leads');
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/ai/sales-config', {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (controller.signal.aborted) return;
        if (result.accountId !== accountId) throw new Error();
        setData(result);
        setSaved(result.settings);
        setHandoff(result.settings.handoffConditions.join('\n'));
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [accountId, loadAttempt]);

  async function save() {
    if (!data || !canEdit || saving) return;
    setSaving(true);
    try {
      const response = await fetch('/api/ai/sales-config', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'x-account-id': accountId,
        },
        body: JSON.stringify({
          ...data.settings,
          handoffConditions: handoff
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean),
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        const field = fieldKeys.find((field) => field === result.field);
        if (field) {
          const destination = Object.entries({
            leads: [
              'qualificationFieldIds',
              'scoringRules',
              'qualifiedThreshold',
              'highIntentThreshold',
              'stageRules',
            ],
            followUp: ['followUp'],
            calendar: ['timeZone', 'businessHours', 'appointmentTypes'],
            playbooks: ['playbooks'],
            handoff: ['handoffConditions'],
          }).find(([, fields]) => fields.includes(field))?.[0] as
            Section | undefined;
          if (destination) setSection(destination);
          toast.error(t('invalid', { field: t(field) }));
        } else
          toast.error(
            t(response.status === 409 ? 'accountChanged' : 'saveFailed')
          );
        return;
      }
      setData({ ...data, settings: result.settings });
      setSaved(result.settings);
      setHandoff(result.settings.handoffConditions.join('\n'));
      toast.success(t('saved'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  const settings = data?.settings;
  const disabled = !canEdit || saving;
  const dirty =
    !!saved &&
    !!settings &&
    (JSON.stringify(settings) !== JSON.stringify(saved) ||
      handoff !== saved.handoffConditions.join('\n'));
  function update<K extends keyof SalesConfig>(key: K, value: SalesConfig[K]) {
    setData(
      (current) =>
        current && {
          ...current,
          settings: { ...current.settings, [key]: value },
        }
    );
  }

  const fieldOptions = (data?.catalog.fields ?? []).map((field) => ({
    value: field.id,
    label: field.name,
  }));
  const chosenFields = fieldOptions.filter((field) =>
    settings?.qualificationFieldIds.includes(field.value)
  );
  const stageOptions = (data?.catalog.stages ?? []).map((stage) => ({
    value: stage.id,
    label: `${stage.pipeline} / ${stage.name}`,
  }));
  const weekdays = Array.from({ length: 7 }, (_, day) => ({
    value: String(day),
    label: format.dateTime(new Date(Date.UTC(2024, 0, 7 + day)), {
      weekday: 'long',
      timeZone: 'UTC',
    }),
  }));

  return (
    <Card className="min-w-0 gap-0 py-0">
      <CardHeader className="bg-muted/30 flex items-start gap-3 rounded-t-xl border-b px-4 py-5 sm:px-6">
        <span className="bg-background text-primary grid size-10 shrink-0 place-items-center rounded-xl border">
          <SlidersHorizontal className="size-5" aria-hidden />
        </span>
        <div className="space-y-1">
          <CardTitle className="text-lg">{t('title')}</CardTitle>
          <CardDescription>{t('screenDescription')}</CardDescription>
        </div>
      </CardHeader>
      <CardContent className="min-w-0 px-4 py-5 sm:px-6">
        {!settings ? (
          <div
            className="text-muted-foreground flex items-center gap-3 text-sm"
            role="status"
          >
            {t(failed ? 'loadFailed' : 'loading')}
            {failed && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setFailed(false);
                  setLoadAttempt((attempt) => attempt + 1);
                }}
              >
                {t('retry')}
              </Button>
            )}
          </div>
        ) : (
          <form
            className="space-y-5"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!dirty || disabled) return;
              const invalid = event.currentTarget.querySelector<
                HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
              >('input:invalid, select:invalid, textarea:invalid');
              if (invalid) {
                const destination = invalid.closest<HTMLElement>(
                  '[data-sales-section]'
                )?.dataset.salesSection as Section | undefined;
                if (destination && destination !== section)
                  flushSync(() => setSection(destination));
                invalid.reportValidity();
                return;
              }
              void save();
            }}
          >
            <fieldset
              className="grid min-w-0 gap-2 sm:grid-cols-3"
              disabled={disabled}
            >
              {(
                Object.entries(modes) as [
                  keyof typeof modes,
                  (typeof modes)[keyof typeof modes],
                ][]
              ).map(([mode, { icon: Icon, label }]) => (
                <Label
                  key={mode}
                  className={cn(
                    'bg-muted/25 flex min-w-0 cursor-pointer items-center gap-3 rounded-xl border p-3 sm:items-start',
                    settings.enabled[mode] && 'border-primary/30 bg-primary/5'
                  )}
                >
                  <Icon
                    className="text-primary size-4 shrink-0 sm:mt-0.5"
                    aria-hidden
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold">
                      {mode.toUpperCase()}
                    </span>
                    <span className="text-muted-foreground mt-1 block text-xs leading-snug font-normal">
                      {t(label)}
                    </span>
                  </span>
                  <Switch
                    disabled={disabled}
                    checked={settings.enabled[mode]}
                    onCheckedChange={(checked) =>
                      update('enabled', {
                        ...settings.enabled,
                        [mode]: checked,
                      })
                    }
                  />
                </Label>
              ))}
            </fieldset>

            <Tabs
              value={section}
              onValueChange={(value) => setSection(value as Section)}
              className="min-w-0 gap-3"
            >
              <TabsList
                aria-label={t('title')}
                className="grid h-auto! w-full grid-cols-2 gap-1 p-1 sm:grid-cols-5"
              >
                {(Object.keys(sections) as Section[]).map((key) => {
                  const { icon: Icon, label } = sections[key];
                  return (
                    <TabsTrigger
                      key={key}
                      value={key}
                      className="h-auto min-h-9 min-w-0 px-2 py-1.5 leading-tight whitespace-normal after:hidden"
                    >
                      <Icon className="size-4 shrink-0" aria-hidden />
                      {t(label)}
                    </TabsTrigger>
                  );
                })}
              </TabsList>
              <SalesPanel section="leads" disabled={disabled}>
                {fieldOptions.length === 0 && (
                  <p className="text-muted-foreground text-sm">
                    {t('noFields')}
                  </p>
                )}
                {settings.qualificationFieldIds.some(
                  (id) => !fieldOptions.some((field) => field.value === id)
                ) && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const removed = new Set(
                        settings.qualificationFieldIds.filter(
                          (id) =>
                            !fieldOptions.some((field) => field.value === id)
                        )
                      );
                      update(
                        'qualificationFieldIds',
                        settings.qualificationFieldIds.filter(
                          (id) => !removed.has(id)
                        )
                      );
                      update(
                        'scoringRules',
                        settings.scoringRules.filter(
                          (rule) =>
                            rule.kind === 'recent_activity' ||
                            !removed.has(rule.fieldId)
                        )
                      );
                    }}
                  >
                    {t('removeMissingFields')}
                  </Button>
                )}
                {fieldOptions.length > 0 && (
                  <div className="space-y-2">
                    <h4 className="text-sm font-medium">
                      {t('qualificationFieldIds')}
                    </h4>
                    <div className="flex flex-wrap gap-2">
                      {fieldOptions.map((field) => {
                        const checked = settings.qualificationFieldIds.includes(
                          field.value
                        );
                        return (
                          <Label
                            key={field.value}
                            className="has-checked:border-primary/35 has-checked:bg-primary/5 min-w-0 gap-2 rounded-lg border px-3 py-2"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={
                                !checked &&
                                settings.qualificationFieldIds.length >=
                                  SALES_LIST_LIMIT
                              }
                              onChange={() => {
                                update(
                                  'qualificationFieldIds',
                                  checked
                                    ? settings.qualificationFieldIds.filter(
                                        (id) => id !== field.value
                                      )
                                    : [
                                        ...settings.qualificationFieldIds,
                                        field.value,
                                      ]
                                );
                                if (checked)
                                  update(
                                    'scoringRules',
                                    settings.scoringRules.filter(
                                      (rule) =>
                                        rule.kind === 'recent_activity' ||
                                        rule.fieldId !== field.value
                                    )
                                  );
                              }}
                            />
                            <span className="break-all">{field.label}</span>
                          </Label>
                        );
                      })}
                    </div>
                  </div>
                )}
                <div className="grid gap-2 sm:grid-cols-2">
                  <NumberField
                    label={t('qualifiedThreshold')}
                    value={settings.qualifiedThreshold}
                    max={100}
                    change={(value) => update('qualifiedThreshold', value)}
                  />
                  <NumberField
                    label={t('highIntentThreshold')}
                    value={settings.highIntentThreshold}
                    min={settings.qualifiedThreshold || 1}
                    max={100}
                    change={(value) => update('highIntentThreshold', value)}
                  />
                </div>
                <div className="space-y-2">
                  <h4 className="text-sm font-medium">{t('scoringRules')}</h4>
                  <RowList<ScoringRule>
                    rows={settings.scoringRules}
                    change={(rows) => update('scoringRules', rows)}
                    create={() => ({
                      kind: 'recent_activity',
                      withinHours: 24,
                      points: 10,
                    })}
                    addLabel={t('addScoreRule')}
                    removeLabel={t('remove')}
                  >
                    {(rule, setRule) => (
                      <>
                        <SelectField
                          label={t('condition')}
                          value={rule.kind}
                          options={[
                            {
                              value: 'recent_activity',
                              label: t('recentActivity'),
                            },
                            ...(chosenFields.length
                              ? [
                                  {
                                    value: 'field_present',
                                    label: t('fieldPresent'),
                                  },
                                  {
                                    value: 'field_equals',
                                    label: t('fieldEquals'),
                                  },
                                ]
                              : []),
                          ]}
                          change={(kind) => {
                            if (kind === 'recent_activity')
                              setRule({
                                kind,
                                withinHours: 24,
                                points: rule.points,
                              });
                            if (kind === 'field_present')
                              setRule({
                                kind,
                                fieldId: chosenFields[0]?.value ?? '',
                                points: rule.points,
                              });
                            if (kind === 'field_equals')
                              setRule({
                                kind,
                                fieldId: chosenFields[0]?.value ?? '',
                                value: '',
                                points: rule.points,
                              });
                          }}
                        />
                        {rule.kind === 'recent_activity' ? (
                          <NumberField
                            label={t('activityHours')}
                            value={rule.withinHours}
                            max={720}
                            change={(withinHours) =>
                              setRule({ ...rule, withinHours })
                            }
                          />
                        ) : (
                          <SelectField
                            label={t('contactField')}
                            value={rule.fieldId}
                            options={chosenFields}
                            change={(fieldId) => setRule({ ...rule, fieldId })}
                          />
                        )}
                        {rule.kind === 'field_equals' && (
                          <Field label={t('matchingValue')}>
                            <Input
                              required
                              maxLength={160}
                              value={rule.value}
                              onChange={(e) =>
                                setRule({
                                  ...rule,
                                  value: e.currentTarget.value,
                                })
                              }
                            />
                          </Field>
                        )}
                        <NumberField
                          label={t('points')}
                          value={rule.points}
                          max={100}
                          change={(points) => setRule({ ...rule, points })}
                        />
                      </>
                    )}
                  </RowList>
                </div>
                <div className="space-y-2 border-t pt-4">
                  <p className="text-sm font-medium">{t('stageRules')}</p>
                  {stageOptions.length === 0 && (
                    <p className="text-muted-foreground text-sm">
                      {t('noStages')}
                    </p>
                  )}
                  {(stageOptions.length > 0 ||
                    settings.stageRules.length > 0) && (
                    <RowList
                      rows={settings.stageRules}
                      change={(rows) => update('stageRules', rows)}
                      create={() => ({
                        stageId: stageOptions[0]?.value ?? '',
                        minScore: settings.qualifiedThreshold,
                      })}
                      addLabel={t('addStageRule')}
                      removeLabel={t('remove')}
                    >
                      {(rule, setRule) => (
                        <>
                          <SelectField
                            label={t('stage')}
                            value={rule.stageId}
                            options={stageOptions}
                            change={(stageId) => setRule({ ...rule, stageId })}
                          />
                          <NumberField
                            label={t('minimumScore')}
                            value={rule.minScore}
                            max={100}
                            change={(minScore) =>
                              setRule({ ...rule, minScore })
                            }
                          />
                        </>
                      )}
                    </RowList>
                  )}
                </div>
              </SalesPanel>

              <SalesPanel section="followUp" disabled={disabled}>
                <div className="grid gap-2 sm:grid-cols-3">
                  {(
                    ['delayHours', 'maxAttempts', 'recoveryAfterHours'] as const
                  ).map((key) => (
                    <NumberField
                      key={key}
                      label={t(key)}
                      value={settings.followUp[key]}
                      max={
                        {
                          delayHours: 720,
                          maxAttempts: 10,
                          recoveryAfterHours: 2160,
                        }[key]
                      }
                      change={(value) =>
                        update('followUp', {
                          ...settings.followUp,
                          [key]: value,
                        })
                      }
                    />
                  ))}
                </div>
                <p className="text-muted-foreground text-sm">
                  {t('followUpConsentHelp')}
                </p>
                <SelectField
                  label={t('consentTag')}
                  optional
                  value={settings.followUp.consentTagId ?? ''}
                  options={data.catalog.tags.map((tag) => ({
                    value: tag.id,
                    label: tag.name,
                  }))}
                  change={(value) =>
                    update('followUp', {
                      ...settings.followUp,
                      consentTagId: value || undefined,
                    })
                  }
                />
                {(['sequenceTemplate', 'recoveryTemplate'] as const).map(
                  (key) => {
                    const mapping = settings.followUp[key];
                    const templates = data.catalog.templates;
                    const selected = templates.find(
                      (template) => template.id === mapping?.templateId
                    );
                    const options = [
                      { value: 'contact_name', label: t('contactName') },
                      ...data.catalog.fields
                        .filter((field) =>
                          settings.qualificationFieldIds.includes(field.id)
                        )
                        .map((field) => ({
                          value: field.id,
                          label: field.name,
                        })),
                    ];
                    return (
                      <div
                        className="bg-muted/25 space-y-3 rounded-lg border p-3"
                        key={key}
                      >
                        <SelectField
                          label={t(key)}
                          optional
                          value={mapping?.templateId ?? ''}
                          options={templates.map(({ id, name, language }) => ({
                            value: id,
                            label: `${name} (${language})`,
                          }))}
                          change={(templateId) =>
                            update('followUp', {
                              ...settings.followUp,
                              [key]: templateId
                                ? {
                                    templateId,
                                    parameters:
                                      templates
                                        .find(
                                          (template) =>
                                            template.id === templateId
                                        )
                                        ?.variables.map(() => '') ?? [],
                                  }
                                : undefined,
                            })
                          }
                        />
                        {mapping &&
                          selected?.variables.map((variable, index) => (
                            <SelectField
                              key={variable}
                              label={t('templateParameter', { variable })}
                              value={mapping.parameters[index] ?? ''}
                              options={options}
                              change={(value) => {
                                const parameters = selected.variables.map(
                                  (_, position) =>
                                    position === index
                                      ? value
                                      : (mapping.parameters[position] ?? '')
                                );
                                update('followUp', {
                                  ...settings.followUp,
                                  [key]: { ...mapping, parameters },
                                });
                              }}
                            />
                          ))}
                      </div>
                    );
                  }
                )}
              </SalesPanel>

              <SalesPanel section="calendar" disabled={disabled}>
                <Field label={t('timeZone')}>
                  <Input
                    required
                    maxLength={120}
                    value={settings.timeZone}
                    placeholder="Europe/Paris"
                    onChange={(e) => update('timeZone', e.currentTarget.value)}
                  />
                </Field>
                <div className="space-y-2">
                  <h4 className="text-sm font-medium">{t('businessHours')}</h4>
                  <RowList
                    rows={settings.businessHours}
                    change={(rows) => update('businessHours', rows)}
                    create={() => ({
                      day: 1,
                      opensAt: '09:00',
                      closesAt: '17:00',
                    })}
                    addLabel={t('addHours')}
                    removeLabel={t('remove')}
                  >
                    {(slot, setSlot) => (
                      <>
                        <SelectField
                          label={t('day')}
                          value={String(slot.day)}
                          options={weekdays}
                          change={(day) =>
                            setSlot({ ...slot, day: Number(day) })
                          }
                        />
                        <Field label={t('opensAt')}>
                          <Input
                            type="time"
                            required
                            value={slot.opensAt}
                            onChange={(e) =>
                              setSlot({
                                ...slot,
                                opensAt: e.currentTarget.value,
                              })
                            }
                          />
                        </Field>
                        <Field label={t('closesAt')}>
                          <Input
                            type="time"
                            required
                            value={slot.closesAt}
                            onChange={(e) =>
                              setSlot({
                                ...slot,
                                closesAt: e.currentTarget.value,
                              })
                            }
                          />
                        </Field>
                      </>
                    )}
                  </RowList>
                </div>
                <div className="space-y-2 border-t pt-4">
                  <h4 className="text-sm font-medium">
                    {t('appointmentTypes')}
                  </h4>
                  <RowList
                    rows={settings.appointmentTypes}
                    change={(rows) => update('appointmentTypes', rows)}
                    create={() => ({ name: '', durationMinutes: 30 })}
                    addLabel={t('addAppointmentType')}
                    removeLabel={t('remove')}
                  >
                    {(type, setType) => (
                      <>
                        <Field label={t('appointmentName')}>
                          <Input
                            required
                            maxLength={80}
                            value={type.name}
                            onChange={(e) =>
                              setType({ ...type, name: e.currentTarget.value })
                            }
                          />
                        </Field>
                        <NumberField
                          label={t('durationMinutes')}
                          value={type.durationMinutes}
                          min={5}
                          max={480}
                          change={(durationMinutes) =>
                            setType({ ...type, durationMinutes })
                          }
                        />
                      </>
                    )}
                  </RowList>
                </div>
              </SalesPanel>

              <SalesPanel section="playbooks" disabled={disabled}>
                {stageOptions.length === 0 && (
                  <p className="text-muted-foreground text-sm">
                    {t('noStages')}
                  </p>
                )}
                {(stageOptions.length > 0 || settings.playbooks.length > 0) && (
                  <RowList
                    rows={settings.playbooks}
                    change={(rows) => update('playbooks', rows)}
                    create={() => ({
                      stageId:
                        stageOptions.find(
                          ({ value }) =>
                            !settings.playbooks.some((p) => p.stageId === value)
                        )?.value ?? '',
                      questions: '',
                      nextAction: '',
                    })}
                    addLabel={t('addPlaybook')}
                    removeLabel={t('remove')}
                  >
                    {(row, change) => (
                      <div className="grid min-w-0 flex-1 gap-2">
                        <SelectField
                          label={t('stage')}
                          value={row.stageId}
                          options={stageOptions}
                          change={(stageId) => change({ ...row, stageId })}
                        />
                        <Field label={t('playbookQuestions')}>
                          <Textarea
                            required
                            rows={3}
                            maxLength={1000}
                            value={row.questions}
                            onChange={(event) =>
                              change({
                                ...row,
                                questions: event.currentTarget.value,
                              })
                            }
                          />
                        </Field>
                        <Field label={t('playbookNextAction')}>
                          <Input
                            required
                            maxLength={400}
                            value={row.nextAction}
                            onChange={(event) =>
                              change({
                                ...row,
                                nextAction: event.currentTarget.value,
                              })
                            }
                          />
                        </Field>
                      </div>
                    )}
                  </RowList>
                )}
              </SalesPanel>

              <SalesPanel section="handoff" disabled={disabled}>
                <Field label={t('handoffHint')}>
                  <Textarea
                    value={handoff}
                    rows={3}
                    maxLength={9624}
                    onChange={(e) => setHandoff(e.currentTarget.value)}
                  />
                </Field>
              </SalesPanel>
            </Tabs>

            {canEdit && (
              <div className="bg-card sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-2 border-t py-3">
                <span className="text-muted-foreground text-xs" role="status">
                  {t(dirty ? 'unsavedChanges' : 'upToDate')}
                </span>
                <div className="flex flex-wrap gap-2">
                  {dirty && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={saving}
                      onClick={() => {
                        if (!saved) return;
                        setData({ ...data, settings: saved });
                        setHandoff(saved.handoffConditions.join('\n'));
                      }}
                    >
                      {t('discard')}
                    </Button>
                  )}
                  <Button type="submit" size="sm" disabled={!dirty || saving}>
                    {t(saving ? 'saving' : 'save')}
                  </Button>
                </div>
              </div>
            )}
          </form>
        )}
      </CardContent>
    </Card>
  );
}
