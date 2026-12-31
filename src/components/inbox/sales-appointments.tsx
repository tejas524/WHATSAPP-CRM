'use client'

import { useEffect, useRef, useState } from 'react'
import { CalendarDays } from 'lucide-react'
import { useFormatter, useTranslations } from 'next-intl'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useCan } from '@/hooks/use-can'
import type { AppointmentSlot } from '@/lib/sales/actions'

interface Appointment {
  id: string
  type_name: string
  time_zone: string
  starts_at: string
  ends_at: string
  status: 'booked' | 'confirmed' | 'cancelled'
  version: number
}

interface CalendarData {
  accountId: string
  conversationId: string
  timeZone: string
  types: { name: string; durationMinutes: number }[]
  upcoming: Appointment[]
  history: Appointment[]
}

interface SlotSearch {
  typeName: string
  date: string
  key: string
  appointment?: Appointment
}

const endpoint = '/api/sales/appointments'
const selectClass = 'border-input bg-background w-full rounded-md border p-2 text-sm'

function businessToday(timeZone: string) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts()
  return ['year', 'month', 'day'].map((type) => parts.find((part) => part.type === type)?.value).join('-')
}

export function SalesAppointments({ accountId, conversationId }: { accountId: string; conversationId: string }) {
  const t = useTranslations('Inbox.salesAppointments')
  const formatter = useFormatter()
  const canEdit = useCan('send-messages')
  const [calendar, setCalendar] = useState<CalendarData>()
  const [failed, setFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const [search, setSearch] = useState<SlotSearch>()
  const [available, setAvailable] = useState<{ url: string; slots?: AppointmentSlot[] }>()
  const [selected, setSelected] = useState('')
  const [cancelling, setCancelling] = useState<Appointment>()
  const [busy, setBusy] = useState(false)
  const mutation = useRef<AbortController | null>(null)
  useEffect(() => () => mutation.current?.abort(), [])

  const listUrl = `${endpoint}?${new URLSearchParams({ conversationId })}`
  const slotsUrl = search?.date
    ? `${listUrl}&${new URLSearchParams({ date: search.date, typeName: search.typeName })}` : ''
  useEffect(() => {
    const controller = new AbortController()
    fetch(listUrl, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (response.status === 204) return
        if (!response.ok) throw new Error()
        const data: CalendarData = await response.json()
        if (!controller.signal.aborted && data.accountId === accountId && data.conversationId === conversationId) {
          setCalendar(data)
          setFailed(false)
        }
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [accountId, conversationId, listUrl, reload])

  useEffect(() => {
    if (!slotsUrl) return
    const controller = new AbortController()
    fetch(slotsUrl, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error()
        const data = await response.json()
        if (data.accountId !== accountId || data.conversationId !== conversationId) throw new Error()
        if (!controller.signal.aborted) setAvailable({ url: slotsUrl, slots: data.slots })
      })
      .catch(() => { if (!controller.signal.aborted) setAvailable({ url: slotsUrl }) })
    return () => controller.abort()
  }, [accountId, conversationId, slotsUrl, reload])

  if (failed && !calendar) return <p role="alert" className="mt-3 text-sm text-muted-foreground">{t('loadFailed')}</p>
  if (!calendar || (!calendar.types.length && !calendar.upcoming.length && !calendar.history.length)) return null
  const { types, timeZone, upcoming, history } = calendar
  const today = businessToday(timeZone)
  const results = available?.url === slotsUrl ? available : undefined
  const selectedSlot = results?.slots?.find((slot) => slot.startsAt === selected)
  const dateTime = (appointment: Appointment) => formatter.dateTime(new Date(appointment.starts_at), {
    dateStyle: 'medium', timeStyle: 'short', timeZone: appointment.time_zone,
  })
  const time = (value: string, zone = timeZone) => formatter.dateTime(new Date(value), {
    timeStyle: 'short', timeZone: zone,
  })
  const begin = (appointment?: Appointment) => {
    setSelected('')
    setAvailable(undefined)
    setSearch({
      appointment, key: crypto.randomUUID(), date: today,
      typeName: types.find((type) => type.name === appointment?.type_name)?.name ?? types[0].name,
    })
  }

  async function submit(
    operation: 'book' | 'reschedule' | 'confirm' | 'cancel',
    appointment?: Appointment,
    slot?: AppointmentSlot,
    idempotencyKey?: string,
  ) {
    if (mutation.current) return
    const controller = new AbortController()
    mutation.current = controller
    setBusy(true)
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-account-id': accountId },
        body: JSON.stringify({
          operation, conversationId, appointmentId: appointment?.id, version: appointment?.version,
          slot, idempotencyKey,
        }),
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (response.status === 409) {
        setSearch(undefined)
        setCancelling(undefined)
        toast.error(t('changed'))
      } else if (response.ok) {
        setSearch(undefined)
        setCancelling(undefined)
        toast.success(t(operation === 'book' ? 'booked' : operation === 'cancel' ? 'cancelled' : 'saved'))
      } else {
        toast.error(t('saveFailed'))
      }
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

  return (
    <section className="mb-4 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
          <CalendarDays className="h-3 w-3" /> {t('title')}
        </h3>
        {canEdit && types.length > 0 && <Button size="sm" variant="outline" onClick={() => begin()} disabled={busy}>{t('book')}</Button>}
      </div>
      {failed && <p role="alert" className="text-sm text-muted-foreground">{t('loadFailed')}</p>}
      {[...upcoming, ...history].map((appointment) => (
        <div key={appointment.id} className="space-y-1 rounded-md border p-2 text-sm">
          <p className="font-medium">{appointment.type_name}</p>
          <p>{dateTime(appointment)} – {time(appointment.ends_at, appointment.time_zone)}</p>
          <p className="text-xs text-muted-foreground">{t(appointment.status)} · {appointment.time_zone}</p>
          {canEdit && upcoming.includes(appointment) && (
            <div className="flex flex-wrap gap-1">
              {appointment.status === 'booked' && (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void submit('confirm', appointment)}>{t('confirm')}</Button>
              )}
              {types.length > 0 && <Button size="sm" variant="outline" disabled={busy} onClick={() => begin(appointment)}>{t('reschedule')}</Button>}
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setCancelling(appointment)}>{t('cancelAppointment')}</Button>
            </div>
          )}
        </div>
      ))}
      <Dialog open={!!search} onOpenChange={(open) => { if (!open && !busy) setSearch(undefined) }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t(search?.appointment ? 'reschedule' : 'book')}</DialogTitle></DialogHeader>
          {search && (
            <form className="space-y-3" onSubmit={(event) => {
              event.preventDefault()
              if (selectedSlot) void submit(search.appointment ? 'reschedule' : 'book', search.appointment, selectedSlot, search.key)
            }}>
              <Label htmlFor="appointment-type">{t('type')}</Label>
              <select id="appointment-type" className={selectClass} value={search.typeName} disabled={busy} onChange={(event) => {
                setSelected('')
                setSearch({ ...search, typeName: event.target.value, key: crypto.randomUUID() })
              }}>
                {types.map((type) => <option key={type.name} value={type.name}>{t('typeOption', { name: type.name, minutes: type.durationMinutes })}</option>)}
              </select>
              <Label htmlFor="appointment-date">{t('date', { timeZone })}</Label>
              <Input id="appointment-date" type="date" min={today} value={search.date} required disabled={busy} onChange={(event) => {
                setSelected('')
                setSearch({ ...search, date: event.target.value, key: crypto.randomUUID() })
              }} />
              {search.date && (
                <div className="space-y-2" aria-live="polite">
                  {!results && <p className="text-sm">{t('loadingSlots')}</p>}
                  {results && !results.slots && (
                    <Button type="button" size="sm" variant="outline" onClick={() => {
                      setAvailable(undefined)
                      setReload((current) => current + 1)
                    }}>{t('retrySlots')}</Button>
                  )}
                  {results?.slots?.length === 0 && <p className="text-sm">{t('noSlots')}</p>}
                  {!!results?.slots?.length && (
                    <>
                      <Label htmlFor="appointment-slot">{t('time')}</Label>
                      <select id="appointment-slot" className={selectClass} value={selected} required disabled={busy} onChange={(event) => {
                        setSelected(event.target.value)
                        setSearch({ ...search, key: crypto.randomUUID() })
                      }}>
                        <option value="">{t('selectTime')}</option>
                        {results.slots.map((slot) => <option key={slot.startsAt} value={slot.startsAt}>{time(slot.startsAt)} – {time(slot.endsAt)}</option>)}
                      </select>
                    </>
                  )}
                </div>
              )}
              <Button type="submit" disabled={busy || !selectedSlot}>{t(search.appointment ? 'reschedule' : 'book')}</Button>
            </form>
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={!!cancelling} onOpenChange={(open) => { if (!open && !busy) setCancelling(undefined) }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('cancelAppointment')}</DialogTitle></DialogHeader>
          {cancelling && <p>{cancelling.type_name} · {dateTime(cancelling)} · {cancelling.time_zone}</p>}
          <Button variant="destructive" disabled={busy} onClick={() => void submit('cancel', cancelling)}>{t('cancelAppointment')}</Button>
        </DialogContent>
      </Dialog>
    </section>
  )
}
