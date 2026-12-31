export type SalesMode = 'save' | 'win' | 'coach';

export interface SalesFollowUpTemplate {
  templateId: string;
  parameters: string[];
}

export interface SalesPlaybook {
  stageId: string;
  questions: string;
  nextAction: string;
}

export type ScoringRule =
  | { kind: 'field_present'; fieldId: string; points: number }
  | { kind: 'field_equals'; fieldId: string; value: string; points: number }
  | { kind: 'recent_activity'; withinHours: number; points: number };

export interface SalesConfig {
  enabled: Record<SalesMode, boolean>;
  qualificationFieldIds: string[];
  scoringRules: ScoringRule[];
  qualifiedThreshold: number;
  highIntentThreshold: number;
  stageRules: { stageId: string; minScore: number }[];
  followUp: {
    delayHours: number;
    maxAttempts: number;
    recoveryAfterHours: number;
    consentTagId?: string;
    sequenceTemplate?: SalesFollowUpTemplate;
    recoveryTemplate?: SalesFollowUpTemplate;
  };
  timeZone: string;
  businessHours: { day: number; opensAt: string; closesAt: string }[];
  appointmentTypes: { name: string; durationMinutes: number }[];
  handoffConditions: string[];
  playbooks: SalesPlaybook[];
}

export const DEFAULT_SALES_CONFIG: SalesConfig = {
  enabled: { save: false, win: false, coach: false },
  qualificationFieldIds: [],
  scoringRules: [],
  qualifiedThreshold: 60,
  highIntentThreshold: 80,
  stageRules: [],
  followUp: { delayHours: 24, maxAttempts: 2, recoveryAfterHours: 72 },
  timeZone: 'UTC',
  businessHours: [],
  appointmentTypes: [],
  handoffConditions: [],
  playbooks: [],
};

export interface SalesConfigCatalog {
  fields: { id: string; name: string }[];
  stages: { id: string; name: string; pipeline: string }[];
  tags: { id: string; name: string }[];
  templates: { id: string; name: string; language: string; variables: string[] }[];
}

export const SALES_CONFIG_MAX_BYTES = 65536;
export const SALES_LIST_LIMIT = 24;

export class InvalidSalesConfig extends Error {}

export function isUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value
    )
  );
}

function invalid(path: string): never {
  throw new InvalidSalesConfig(path);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid(path);
  return value as Record<string, unknown>;
}

function integer(
  value: unknown,
  min: number,
  max: number,
  path: string
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  )
    invalid(path);
  return value;
}

function shortText(value: unknown, max: number, path: string): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    value.includes('\0')
  )
    invalid(path);
  return value.trim();
}

function flag(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') invalid(path);
  return value;
}

function list<T>(
  value: unknown,
  path: string,
  parse: (value: unknown) => T
): T[] {
  if (!Array.isArray(value) || value.length > SALES_LIST_LIMIT) invalid(path);
  return value.map(parse);
}

function id(value: unknown, path: string): string {
  if (!isUuid(value)) invalid(path);
  return value.toLowerCase();
}

function unique(values: string[], path: string) {
  if (new Set(values).size !== values.length) invalid(path);
}

function clockTime(value: unknown): string {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value))
    invalid('businessHours');
  return value;
}

export function parseSalesConfig(
  input: unknown,
  catalog?: SalesConfigCatalog
): SalesConfig {
  const row = record(input, 'document');
  const enabled = record(row.enabled, 'enabled');
  const followUp = record(row.followUp, 'followUp');
  const consentTagId = followUp.consentTagId === undefined
    ? undefined : id(followUp.consentTagId, 'followUp');
  if (consentTagId && catalog && !catalog.tags.some((tag) => tag.id === consentTagId))
    invalid('followUp');
  const qualificationFieldIds = list(
    row.qualificationFieldIds,
    'qualificationFieldIds',
    (v) => id(v, 'qualificationFieldIds')
  );
  unique(qualificationFieldIds, 'qualificationFieldIds');

  function followUpTemplate(value: unknown): SalesFollowUpTemplate | undefined {
    if (value === undefined) return undefined;
    const input = record(value, 'followUp');
    const templateId = id(input.templateId, 'followUp');
    const parameters = list(input.parameters, 'followUp', (parameter) => {
      if (parameter === 'contact_name') return parameter;
      const fieldId = id(parameter, 'followUp');
      if (!qualificationFieldIds.includes(fieldId)) invalid('followUp');
      return fieldId;
    });
    const template = catalog?.templates.find((entry) => entry.id === templateId);
    if (catalog && (!template || template.variables.length !== parameters.length))
      invalid('followUp');
    return { templateId, parameters };
  }

  const sequenceTemplate = followUpTemplate(followUp.sequenceTemplate);
  const recoveryTemplate = followUpTemplate(followUp.recoveryTemplate);

  const scoringRules = list<ScoringRule>(
    row.scoringRules,
    'scoringRules',
    (v) => {
      const rule = record(v, 'scoringRules');
      const points = integer(rule.points, 1, 100, 'scoringRules');
      if (rule.kind === 'recent_activity') {
        return {
          kind: rule.kind,
          withinHours: integer(rule.withinHours, 1, 720, 'scoringRules'),
          points,
        };
      }
      const fieldId = id(rule.fieldId, 'scoringRules');
      if (!qualificationFieldIds.includes(fieldId)) invalid('scoringRules');
      if (rule.kind === 'field_present')
        return { kind: rule.kind, fieldId, points };
      if (rule.kind === 'field_equals') {
        return {
          kind: rule.kind,
          fieldId,
          value: shortText(rule.value, 160, 'scoringRules'),
          points,
        };
      }
      return invalid('scoringRules');
    }
  );
  unique(
    scoringRules.map((rule) => JSON.stringify({ ...rule, points: undefined })),
    'scoringRules'
  );

  const qualifiedThreshold = integer(
    row.qualifiedThreshold,
    1,
    100,
    'qualifiedThreshold'
  );
  const highIntentThreshold = integer(
    row.highIntentThreshold,
    qualifiedThreshold,
    100,
    'highIntentThreshold'
  );
  const stageRules = list(row.stageRules, 'stageRules', (v) => {
    const rule = record(v, 'stageRules');
    return {
      stageId: id(rule.stageId, 'stageRules'),
      minScore: integer(rule.minScore, 1, 100, 'stageRules'),
    };
  });
  unique(
    stageRules.map((r) => r.stageId),
    'stageRules'
  );
  if (catalog) {
    if (
      qualificationFieldIds.some(
        (fieldId) => !catalog.fields.some((f) => f.id === fieldId)
      )
    )
      invalid('qualificationFieldIds');
    if (
      stageRules.some(
        (rule) => !catalog.stages.some((stage) => stage.id === rule.stageId)
      )
    )
      invalid('stageRules');
  }

  const timeZone = shortText(row.timeZone, 120, 'timeZone');
  try {
    // Require a named zone so recurring hours follow daylight-saving changes.
    if (/^[+-]/.test(timeZone)) invalid('timeZone');
    new Intl.DateTimeFormat('en', { timeZone });
  } catch {
    invalid('timeZone');
  }
  const businessHours = list(row.businessHours, 'businessHours', (v) => {
    const hours = record(v, 'businessHours');
    const opensAt = clockTime(hours.opensAt);
    const closesAt = clockTime(hours.closesAt);
    if (opensAt >= closesAt) invalid('businessHours');
    return {
      day: integer(hours.day, 0, 6, 'businessHours'),
      opensAt,
      closesAt,
    };
  }).sort((a, b) => a.day - b.day || a.opensAt.localeCompare(b.opensAt));
  if (
    businessHours.some(
      (slot, i) =>
        i > 0 &&
        businessHours[i - 1].day === slot.day &&
        businessHours[i - 1].closesAt > slot.opensAt
    )
  )
    invalid('businessHours');

  const appointmentTypes = list(
    row.appointmentTypes,
    'appointmentTypes',
    (v) => {
      const type = record(v, 'appointmentTypes');
      return {
        name: shortText(type.name, 80, 'appointmentTypes'),
        durationMinutes: integer(
          type.durationMinutes,
          5,
          480,
          'appointmentTypes'
        ),
      };
    }
  );
  unique(
    appointmentTypes.map((type) => type.name.toLowerCase()),
    'appointmentTypes'
  );
  const playbooks = row.playbooks === undefined ? [] : list(row.playbooks, 'playbooks', (value) => {
    const playbook = record(value, 'playbooks');
    return {
      stageId: id(playbook.stageId, 'playbooks'),
      questions: shortText(playbook.questions, 1000, 'playbooks'),
      nextAction: shortText(playbook.nextAction, 400, 'playbooks'),
    };
  });
  unique(playbooks.map(({ stageId }) => stageId), 'playbooks');
  if (catalog && playbooks.some(({ stageId }) => !catalog.stages.some((stage) => stage.id === stageId)))
    invalid('playbooks');

  return {
    enabled: {
      save: flag(enabled.save, 'enabled'),
      win: flag(enabled.win, 'enabled'),
      coach: flag(enabled.coach, 'enabled'),
    },
    qualificationFieldIds,
    scoringRules,
    qualifiedThreshold,
    highIntentThreshold,
    stageRules,
    followUp: {
      delayHours: integer(followUp.delayHours, 1, 720, 'followUp'),
      maxAttempts: integer(followUp.maxAttempts, 1, 10, 'followUp'),
      recoveryAfterHours: integer(
        followUp.recoveryAfterHours,
        1,
        2160,
        'followUp'
      ),
      ...(consentTagId && { consentTagId }),
      ...(sequenceTemplate && { sequenceTemplate }),
      ...(recoveryTemplate && { recoveryTemplate }),
    },
    timeZone,
    businessHours,
    appointmentTypes,
    playbooks,
    handoffConditions: list(row.handoffConditions, 'handoffConditions', (v) =>
      shortText(v, 400, 'handoffConditions')
    ),
  };
}
