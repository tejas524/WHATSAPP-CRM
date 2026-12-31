/** Inputs to internal services. Account, actor and record IDs come from the app. */
export interface SalesActionContext {
  provider: 'meta';
  accountId: string;
  contactId: string;
  conversationId: string;
  actorId: string | null;
}

export interface QualificationFactProposal {
  fieldId: string;
  value: string;
  evidence: { messageId: string; quote: string };
}

export type AppointmentSlot = { typeName: string; startsAt: string; endsAt: string };

/** Implementations must revalidate current account ownership and state at execution. */
export interface SalesActions {
  saveQualificationFacts(
    ctx: SalesActionContext,
    facts: QualificationFactProposal[]
  ): Promise<void>;
  updateScore(
    ctx: SalesActionContext
  ): Promise<{ score: number; reasons: string[] }>;
  updateStage(
    ctx: SalesActionContext,
    input: {
      dealId: string;
      expectedStageId: string;
      stageId: string;
    }
  ): Promise<'updated' | 'skipped'>;
  scheduleFollowUp(
    ctx: SalesActionContext,
    input: {
      kind: 'sequence' | 'recovery';
      idempotencyKey: string;
      runAt: string;
    }
  ): Promise<{ enrollmentId: string }>;
  cancelFollowUps(
    ctx: SalesActionContext,
    reason: 'reply' | 'opt_out' | 'appointment' | 'deal_closed' | 'manual'
  ): Promise<void>;
  createCallback(
    ctx: SalesActionContext,
    input: {
      assignedTo: string;
      dueAt: string;
      note: string;
      idempotencyKey: string;
      suggestionId?: string;
    }
  ): Promise<{ callbackId: string }>;
  updateCallback(
    ctx: SalesActionContext,
    input:
      | { callbackId: string; version: number; operation: 'reschedule'; dueAt: string; assignedTo: string }
      | { callbackId: string; version: number; operation: 'complete' | 'cancel' }
  ): Promise<void>;
  notifyRepresentative(
    ctx: SalesActionContext,
    input: {
      representativeId: string;
      kind: 'high_intent' | 'callback_due' | 'callback_overdue';
      idempotencyKey: string;
    }
  ): Promise<void>;
  checkAvailability(
    ctx: SalesActionContext,
    input: {
      typeName: string;
      /** Business dates in the configured time zone, with an exclusive end. */
      from: string;
      until: string;
    }
  ): Promise<AppointmentSlot[]>;
  bookAppointment(
    ctx: SalesActionContext,
    input: AppointmentSlot & { idempotencyKey: string }
  ): Promise<{ appointmentId: string }>;
  updateAppointment(
    ctx: SalesActionContext,
    input:
      | {
          appointmentId: string;
          version: number;
          operation: 'reschedule';
          slot: AppointmentSlot;
        }
      | { appointmentId: string; version: number; operation: 'confirm' | 'cancel' }
  ): Promise<void>;
  recordCall(
    ctx: SalesActionContext,
    input: {
      occurredAt: string;
      durationSeconds: number;
      outcome: string;
      notes: string;
      nextAction: string;
      callbackId?: string;
      callbackVersion?: number;
      idempotencyKey: string;
    }
  ): Promise<{ callId: string }>;
}
