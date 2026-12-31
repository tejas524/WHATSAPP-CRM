'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { format } from 'date-fns'
import { Phone } from 'lucide-react'
import { useFormatter, useTranslations } from 'next-intl'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { useAuth } from '@/hooks/use-auth'
import { useCan } from '@/hooks/use-can'

interface Callback {
  id: string
  status: 'suggested' | 'pending' | 'completed' | 'cancelled'
  assigned_to: string | null
  due_at: string | null
  source_quote: string | null
  note: string
  version: number
}

interface CallLog {
  id: string
  occurred_at: string
  duration_seconds: number
  outcome: string
  next_action: string
  recorded_by: string | null
  note: { note_text: string } | null
}

interface CallData {
  accountId: string
  conversationId: string
  callbacksEnabled: boolean
  loggingEnabled: boolean
  callbacks: Callback[]
  calls: CallLog[]
  representatives: { user_id: string; full_name: string | null }[]
}

type EditForm = {
  operation: 'create' | 'reschedule' | 'record'
  callback?: Callback
  time: string
  assignedTo: string
  idempotencyKey: string
}

const controlClass = 'border-input bg-background w-full rounded-md border p-2 text-sm'
const endpoint = '/api/sales/calls'

export function SalesCalls({
  conversationId, assignedAgentId, onCallRecorded,
}: {
  conversationId: string
  assignedAgentId?: string
  onCallRecorded: () => void
}) {
  const t = useTranslations('Inbox.salesCalls')
  const formatter = useFormatter()
  const { accountId, user } = useAuth()
  const canEdit = useCan('send-messages')
  const [data, setData] = useState<CallData>()
  const [edit, setEdit] = useState<EditForm>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const [checkedAt, setCheckedAt] = useState(0)
  const mutation = useRef<AbortController | null>(null)
  useEffect(() => () => mutation.current?.abort(), [])

  useEffect(() => {
    if (!accountId) return
    const controller = new AbortController()
    fetch(`${endpoint}?conversationId=${conversationId}`, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (response.status === 204) return
        if (!response.ok) throw new Error()
        const loaded: CallData = await response.json()
        if (!controller.signal.aborted && loaded.accountId === accountId && loaded.conversationId === conversationId) {
          setData(loaded)
          setCheckedAt(Date.now())
          setFailed(false)
        }
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [accountId, conversationId, reload])

  if (failed && !data) return <p role="alert" className="mt-3 text-sm text-muted-foreground">{t('loadFailed')}</p>
  if (!data || data.accountId !== accountId || data.conversationId !== conversationId) return null
  if (!data.callbacksEnabled && !data.loggingEnabled && !data.callbacks.length && !data.calls.length) return null

  const memberName = (id: string | null) => data.representatives.find((rep) => rep.user_id === id)?.full_name
    || t('unknownRepresentative')
  const dateTime = (value: string) => formatter.dateTime(new Date(value), { dateStyle: 'medium', timeStyle: 'short' })
  const openCallbacks = data.callbacks.filter((callback) => callback.status === 'pending')
  const begin = (operation: EditForm['operation'], callback?: Callback) => {
    const current = Date.now()
    const planned = callback?.due_at ? Date.parse(callback.due_at) : 0
    const time = operation === 'record' ? current : planned > current ? planned : current + 3_600_000
    const available = [callback?.assigned_to, assignedAgentId, user?.id]
      .find((id) => data.representatives.some((rep) => rep.user_id === id))
    setEdit({
      operation, callback, time: format(new Date(time), "yyyy-MM-dd'T'HH:mm"),
      assignedTo: available ?? data.representatives[0]?.user_id ?? '',
      idempotencyKey: crypto.randomUUID(),
    })
  }

  async function send(command: Record<string, unknown>) {
    if (mutation.current || !accountId) return
    const controller = new AbortController()
    mutation.current = controller
    setBusy(true)
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-account-id': accountId },
        body: JSON.stringify({ ...command, conversationId }),
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (!response.ok) {
        toast.error(t(response.status === 409 ? 'changed' : 'saveFailed'))
        return
      }
      setEdit(undefined)
      if (command.operation === 'record') onCallRecorded()
      toast.success(t('saved'))
    } catch {
      if (!controller.signal.aborted) toast.error(t('saveFailed'))
    } finally {
      mutation.current = null
      if (!controller.signal.aborted) {
        setBusy(false)
        setReload((current) => current + 1)
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!edit) return
    const form = new FormData(event.currentTarget)
    const date = new Date(String(form.get('date')))
    const isCall = edit.operation === 'record'
    if (!Number.isFinite(date.getTime()) || (isCall ? date.getTime() > Date.now() : date.getTime() <= Date.now())) {
      toast.error(t(isCall ? 'pastRequired' : 'futureRequired'))
      return
    }
    if (isCall) {
      const callback = openCallbacks.find((item) => item.id === form.get('callback'))
      return void send({
        operation: 'record', occurredAt: date.toISOString(), durationSeconds: Number(form.get('duration')),
        outcome: form.get('outcome'), notes: form.get('notes'), nextAction: form.get('nextAction'),
        idempotencyKey: edit.idempotencyKey,
        ...(callback && { callbackId: callback.id, callbackVersion: callback.version }),
      })
    }
    if (edit.operation === 'reschedule' && edit.callback) {
      return void send({
        operation: 'reschedule', callbackId: edit.callback.id, version: edit.callback.version,
        assignedTo: form.get('representative'), dueAt: date.toISOString(),
      })
    }
    void send({
      operation: 'create', note: form.get('note'), idempotencyKey: edit.idempotencyKey,
      assignedTo: form.get('representative'), dueAt: date.toISOString(),
      suggestionId: edit.callback?.id,
    })
  }

  return (
    <section className="mt-4 space-y-3 border-t pt-4">
      <h4 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Phone className="h-3 w-3" /> {t('title')}
      </h4>
      <div className="flex flex-wrap gap-1.5">
        {canEdit && data.callbacksEnabled && <Button type="button" size="sm" variant="outline" onClick={() => begin('create')}>{t('create')}</Button>}
        {canEdit && data.loggingEnabled && <Button type="button" size="sm" variant="outline" onClick={() => begin('record')}>{t('record')}</Button>}
      </div>
      {failed && <p role="alert" className="text-sm text-muted-foreground">{t('loadFailed')}</p>}
      <ul className="space-y-2">
        {data.callbacks.map((callback) => {
          const suggested = callback.status === 'suggested'
          const pending = callback.status === 'pending'
          const overdue = pending && callback.due_at && Date.parse(callback.due_at) <= checkedAt - 3_600_000
          return (
            <li key={callback.id} className="space-y-1 rounded-md border p-2 text-sm">
              <p className="font-medium">{t(overdue ? 'overdue' : callback.status)}</p>
              {callback.due_at && <p className="text-xs text-muted-foreground">{dateTime(callback.due_at)} · {memberName(callback.assigned_to)}</p>}
              {suggested && callback.source_quote && <blockquote className="break-words text-xs text-muted-foreground">{callback.source_quote}</blockquote>}
              {callback.note && <p className="break-words text-xs">{callback.note}</p>}
              {canEdit && (suggested || pending) && (
                <div className="flex flex-wrap gap-1">
                  {data.callbacksEnabled && (
                    <Button type="button" size="sm" variant="ghost" disabled={busy}
                      onClick={() => begin(suggested ? 'create' : 'reschedule', callback)}>
                      {t(suggested ? 'schedule' : 'reschedule')}
                    </Button>
                  )}
                  {pending && <Button type="button" size="sm" variant="ghost" disabled={busy}
                    onClick={() => void send({ operation: 'complete', callbackId: callback.id, version: callback.version })}>{t('complete')}</Button>}
                  <Button type="button" size="sm" variant="ghost" disabled={busy}
                    onClick={() => void send({ operation: 'cancel', callbackId: callback.id, version: callback.version })}>
                    {t(suggested ? 'dismiss' : 'cancel')}
                  </Button>
                </div>
              )}
            </li>
          )
        })}
      </ul>

      {data.calls.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-muted-foreground">{t('recentCalls')}</h4>
          <ul className="space-y-2">
            {data.calls.map((call) => (
              <li key={call.id} className="space-y-1 rounded-md border p-2 text-sm">
                <p className="break-words font-medium">{call.outcome}</p>
                <p className="text-xs text-muted-foreground">{dateTime(call.occurred_at)} · {memberName(call.recorded_by)}</p>
                <p className="text-xs text-muted-foreground">{t('seconds', { count: call.duration_seconds })}</p>
                {call.note?.note_text && <p className="whitespace-pre-wrap break-words text-xs">{call.note.note_text}</p>}
                {call.next_action && <p className="break-words text-xs">{t('nextAction')}{' · '}{call.next_action}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <Dialog open={!!edit} onOpenChange={(open) => { if (!open && !busy) setEdit(undefined) }}>
        {edit && (
          <DialogContent>
            <DialogHeader><DialogTitle>{t(edit.operation)}</DialogTitle></DialogHeader>
            <form onSubmit={submit} className="space-y-3">
              {edit.callback?.status === 'suggested' && edit.callback.source_quote && (
                <blockquote className="break-words text-sm text-muted-foreground">{edit.callback.source_quote}</blockquote>
              )}
              <Label className="grid gap-1.5">{t(edit.operation === 'record' ? 'occurredAt' : 'dueAt')}
                <Input required type="datetime-local" name="date" defaultValue={edit.time} />
              </Label>
              {edit.operation === 'record' ? (
                <>
                  <Label className="grid gap-1.5">{t('duration')}
                    <Input required type="number" name="duration" min="0" max="86400" step="1" defaultValue="0" />
                  </Label>
                  <Label className="grid gap-1.5">{t('outcome')}<Input name="outcome" required maxLength={160} /></Label>
                  <Label className="grid gap-1.5">{t('notes')}<Textarea name="notes" maxLength={4000} /></Label>
                  <Label className="grid gap-1.5">{t('nextAction')}<Input name="nextAction" maxLength={500} /></Label>
                  {openCallbacks.length > 0 && (
                    <Label className="grid gap-1.5">{t('completeCallback')}
                      <select className={controlClass} name="callback">
                        <option value="">{t('noCallback')}</option>
                        {openCallbacks.map((callback) => (
                          <option key={callback.id} value={callback.id}>
                            {callback.due_at ? dateTime(callback.due_at) : t('pending')} · {memberName(callback.assigned_to)}
                          </option>
                        ))}
                      </select>
                    </Label>
                  )}
                </>
              ) : (
                <>
                  <Label className="grid gap-1.5">{t('representative')}
                    <select required className={controlClass} name="representative" defaultValue={edit.assignedTo}>
                      <option value="">{t('chooseRepresentative')}</option>
                      {data.representatives.map((rep) => <option key={rep.user_id} value={rep.user_id}>{memberName(rep.user_id)}</option>)}
                    </select>
                  </Label>
                  {edit.operation === 'create' && <Label className="grid gap-1.5">{t('notes')}<Textarea name="note" maxLength={1000} /></Label>}
                </>
              )}
              <Button type="submit" disabled={busy}>{t('save')}</Button>
            </form>
          </DialogContent>
        )}
      </Dialog>
    </section>
  )
}
