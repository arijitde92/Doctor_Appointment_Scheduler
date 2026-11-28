import { Building2, CalendarDays, CircleAlert, Clock, Loader2, Stethoscope } from "lucide-react";

import { formatLongDate, parseIsoDate } from "../lib/calendar";
import { stripDr } from "../lib/prompts";
import { isValidTimeZone, zoneCity } from "../lib/timezones";
import type { Appointment } from "../lib/types";
import { Modal } from "./Modal";
import { Button } from "./ui";

/**
 * "Cancel this appointment?" pop-up, shared by the dashboard's Cancel button
 * and the assistant's cancel_appointment request in the chat. Closing it
 * (Keep, ×, Escape, backdrop) always means "keep the appointment".
 *
 * `appointment`: undefined while loading, null when it can't be found.
 */
export function CancelAppointmentDialog({
  appointment,
  busy = false,
  error,
  onConfirm,
  onKeep,
}: {
  appointment: Appointment | null | undefined;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onKeep: () => void;
}) {
  const zone = appointment && isValidTimeZone(appointment.timeZone) ? appointment.timeZone : undefined;
  return (
    <Modal
      title="Cancel this appointment?"
      subtitle="Please confirm before we cancel it."
      onClose={() => !busy && onKeep()}
      footer={
        <>
          <Button variant="secondary" className="flex-1" onClick={onKeep} disabled={busy} data-autofocus>
            Keep appointment
          </Button>
          {appointment && (
            <Button variant="danger" className="flex-1" onClick={onConfirm} disabled={busy}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
              {busy ? "Cancelling…" : "Yes, cancel"}
            </Button>
          )}
        </>
      }
    >
      {appointment === undefined ? (
        <p className="flex items-center gap-2 text-sm text-slate-500">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Loading the appointment…
        </p>
      ) : appointment === null ? (
        <p className="text-sm text-slate-600">We couldn't find this appointment in your account, so nothing will be cancelled.</p>
      ) : (
        <div className="flex flex-col gap-4">
          <ul className="flex flex-col gap-2 rounded-2xl bg-slate-50 p-3.5 text-sm">
            <li className="flex items-start gap-2.5">
              <Stethoscope className="mt-0.5 size-4 shrink-0 text-brand-600" aria-hidden />
              <span>
                <span className="font-semibold text-ink">Dr. {stripDr(appointment.doctorName)}</span>
                {appointment.specialization && <span className="text-slate-500"> · {appointment.specialization}</span>}
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <CalendarDays className="mt-0.5 size-4 shrink-0 text-brand-600" aria-hidden />
              <span className="font-medium text-ink">{formatLongDate(parseIsoDate(appointment.appointmentDate))}</span>
            </li>
            <li className="flex items-start gap-2.5">
              <Clock className="mt-0.5 size-4 shrink-0 text-brand-600" aria-hidden />
              <span className="font-medium text-ink">
                {appointment.startTime} – {appointment.endTime}
                {zone && <span className="font-normal text-slate-500"> ({zoneCity(zone)} time)</span>}
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <Building2 className="mt-0.5 size-4 shrink-0 text-brand-600" aria-hidden />
              <span>
                <span className="font-medium text-ink">{appointment.clinicName}</span>
                {appointment.clinicAddress && <span className="block text-xs text-slate-500">{appointment.clinicAddress}</span>}
              </span>
            </li>
          </ul>
          <p className="text-sm text-slate-600">
            Your time slot will be released for other patients and the event will be removed from your Google
            Calendar. This can't be undone.
          </p>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-4 flex items-start gap-2 rounded-xl bg-rose-50 p-3 text-sm text-rose-800 ring-1 ring-rose-200">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          {error}
        </p>
      )}
    </Modal>
  );
}
