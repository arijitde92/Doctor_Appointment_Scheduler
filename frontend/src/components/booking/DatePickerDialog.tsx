import { Building2, CalendarDays, Globe2, Stethoscope } from "lucide-react";
import { useMemo, useState } from "react";

import type { Day } from "../../config/catalog";
import { addDays, startOfDay, weekdayName } from "../../lib/calendar";
import { isAnyDay, normalizeDays, stripDr } from "../../lib/prompts";
import { clinicTimeZone, todayInZone, zoneLabel } from "../../lib/timezones";
import type { Clinic, Doctor } from "../../lib/types";
import { Modal } from "../Modal";
import { MonthCalendar } from "../MonthCalendar";
import { Button } from "../ui";

/** How far ahead patients can book. */
export const BOOKING_WINDOW_DAYS = 60;

export interface BookingTarget {
  doctor: Doctor;
  clinic: Clinic;
  /**
   * Restrict the calendar to this one weekday (an availability card, or a day
   * the patient asked for). Takes precedence over `weekdays`.
   */
  weekday?: string;
  /** The patient's preferred weekdays; the calendar offers only these. */
  weekdays?: readonly string[];
  /** Slot to preselect in the time pop-up. */
  slotIndex?: number;
}

export function clinicAddress(clinic?: Clinic): string | undefined {
  // Seed addresses already include city + PIN, so prefer them over full_address
  // (which concatenates city and PIN again).
  return clinic?.address || clinic?.fullAddress || [clinic?.city, clinic?.pinCode].filter(Boolean).join(", ") || undefined;
}

export function BookingSummary({ doctor, clinic }: { doctor: Doctor; clinic: Clinic }) {
  const address = clinicAddress(clinic);
  return (
    <ul className="flex flex-col gap-2 rounded-2xl bg-slate-50 p-3.5 text-sm">
      <li className="flex items-start gap-2.5">
        <Stethoscope className="mt-0.5 size-4 shrink-0 text-brand-600" aria-hidden />
        <span>
          <span className="font-semibold text-ink">Dr. {stripDr(doctor.name)}</span>
          {doctor.specialization && <span className="text-slate-500"> · {doctor.specialization}</span>}
        </span>
      </li>
      <li className="flex items-start gap-2.5">
        <Building2 className="mt-0.5 size-4 shrink-0 text-brand-600" aria-hidden />
        <span>
          <span className="font-medium text-ink">{clinic.name}</span>
          {address && <span className="block text-xs text-slate-500">{address}</span>}
        </span>
      </li>
    </ul>
  );
}

/** Step 1 of booking: pick a date on a month calendar (pop-up). */
export function DatePickerDialog({
  target,
  initialDate,
  onClose,
  onPick,
}: {
  target: BookingTarget;
  initialDate?: Date | null;
  onClose: () => void;
  onPick: (date: Date) => void;
}) {
  const [selected, setSelected] = useState<Date | null>(initialDate ?? null);
  return (
    <Modal
      title="Choose a date"
      subtitle={datePickerHint(target)}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" className="flex-1" onClick={onClose}>
            Cancel
          </Button>
          <Button className="flex-1" disabled={!selected} onClick={() => selected && onPick(selected)}>
            <CalendarDays className="size-4" aria-hidden />
            See time slots
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <BookingSummary doctor={target.doctor} clinic={target.clinic} />
        <DatePicker
          target={target}
          initialDate={initialDate}
          onPick={(date) => {
            setSelected(date);
            onPick(date); // open the time pop-up straight away
          }}
        />
      </div>
    </Modal>
  );
}

/**
 * Weekdays the calendar offers: the single requested `weekday` if set, else
 * the preferred `weekdays`. Null means any day.
 */
export function allowedWeekdays(target: BookingTarget): Day[] | null {
  const days = normalizeDays(target.weekday ? [target.weekday] : (target.weekdays ?? []));
  return isAnyDay(days) ? null : days;
}

export function datePickerHint(target: BookingTarget): string {
  const days = allowedWeekdays(target);
  return days
    ? `Showing ${listDays(days.map((d) => `${d}s`))} in the next ${BOOKING_WINDOW_DAYS} days.`
    : `Pick any day in the next ${BOOKING_WINDOW_DAYS} days. Next, you'll choose a time.`;
}

/** ["Mondays", "Fridays", "Sundays"] -> "Mondays, Fridays and Sundays". */
function listDays(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * Month calendar limited to bookable dates: tomorrow (at the clinic) up to
 * BOOKING_WINDOW_DAYS ahead, optionally only one weekday. Used in the date
 * pop-up and inline in the chat.
 */
export function DatePicker({
  target,
  initialDate,
  onPick,
  disabled = false,
}: {
  target: BookingTarget;
  initialDate?: Date | null;
  onPick: (date: Date) => void;
  /** Read-only (e.g. a chat calendar that has been used or expired). */
  disabled?: boolean;
}) {
  const timeZone = clinicTimeZone(target.clinic);
  // "Today" at the clinic, not on the patient's device.
  const today = timeZone ? todayInZone(timeZone) : startOfDay(new Date());
  // Same-day bookings are excluded: the slot may already have passed.
  const first = addDays(today, 1);
  const last = addDays(today, BOOKING_WINDOW_DAYS);
  const allowedKey = allowedWeekdays(target)?.join() ?? "";

  const isOutside = useMemo(
    () => {
      const allowed = allowedKey ? new Set(allowedKey.split(",")) : null;
      return (date: Date) => date < first || date > last || (!!allowed && !allowed.has(weekdayName(date)));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allowedKey, first.getTime(), last.getTime()],
  );
  const isDisabled = useMemo(() => (date: Date) => disabled || isOutside(date), [disabled, isOutside]);

  const firstAllowed = useMemo(() => {
    for (let d = first; d <= last; d = addDays(d, 1)) if (!isOutside(d)) return d;
    return first;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOutside]);

  // A suggested date outside the bookable range isn't preselected.
  const initial = initialDate && !isOutside(initialDate) ? initialDate : null;
  const [selected, setSelected] = useState<Date | null>(initial);
  const [month, setMonth] = useState<Date>(() => {
    const d = initial ?? firstAllowed;
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });

  return (
    <div className="flex flex-col gap-4">
      {timeZone && (
        <p className="-mt-1 flex items-center gap-1.5 text-xs text-slate-500">
          <Globe2 className="size-3.5 shrink-0 text-slate-400" aria-hidden />
          Dates and times are local to the clinic: {zoneLabel(timeZone)}.
        </p>
      )}
      <MonthCalendar
        label="Appointment date"
        month={month}
        onMonthChange={setMonth}
        selected={selected}
        onSelect={(date) => {
          if (disabled) return;
          setSelected(date);
          onPick(date);
        }}
        isDisabled={isDisabled}
        minMonth={today}
        maxMonth={last}
      />
      <p className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
        <span className="inline-flex items-center gap-1.5">
          <span className="size-3 rounded-md ring-2 ring-brand-200 ring-inset" aria-hidden /> Today
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="size-3 rounded-md bg-brand-700" aria-hidden /> Selected
        </span>
        <span className="inline-flex items-center gap-1.5 text-slate-400">
          <span className="line-through">12</span> Unavailable
        </span>
      </p>
    </div>
  );
}
