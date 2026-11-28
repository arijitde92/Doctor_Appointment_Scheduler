import { CalendarCheck2, CalendarDays, CircleAlert, History } from "lucide-react";

import { formatLongDate, parseIsoDate } from "../../lib/calendar";
import type { DatePickerWidget } from "../../lib/types";
import { BookingSummary, DatePicker, datePickerHint, type BookingTarget } from "./DatePickerDialog";

/**
 * Calendar card the assistant shows in the chat (`show_date_picker`).
 *
 * Picking a date opens the time-slot pop-up. The appointment is only booked
 * once the patient confirms a slot there; the assistant never picks the date.
 */
export function ChatDatePicker({
  widget,
  target,
  chosenDate,
  onPick,
}: {
  widget: DatePickerWidget;
  /** Doctor and clinic, if the conversation has loaded them. */
  target?: BookingTarget;
  /** Set once a booking was sent from this calendar (YYYY-MM-DD). */
  chosenDate?: string;
  onPick: (widget: DatePickerWidget, date: Date) => void;
}) {
  const used = chosenDate !== undefined;
  return (
    <section
      aria-label={widget.rescheduleOf ? "Choose a new appointment date" : "Choose an appointment date"}
      className="rounded-2xl border border-brand-100 bg-white p-4 shadow-card animate-fade-in"
    >
      <header className="mb-3 flex items-start gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-brand-50 text-brand-700" aria-hidden>
          {used ? <CalendarCheck2 className="size-4" /> : <CalendarDays className="size-4" />}
        </span>
        <div className="min-w-0">
          <h3 className="font-display text-sm font-bold text-ink">
            {used ? "Date chosen" : widget.rescheduleOf ? "Choose a new date" : "Choose a date"}
          </h3>
          <p className="text-xs text-slate-500">
            {used
              ? chosenDate
                ? formatLongDate(parseIsoDate(chosenDate))
                : "You picked a date from this calendar."
              : target
                ? datePickerHint(target)
                : "Loading the doctor's details…"}
          </p>
        </div>
      </header>

      {widget.rescheduleOf && !used && (
        <p className="mb-3 flex items-center gap-2 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <History className="size-3.5 shrink-0" aria-hidden />
          Rescheduling: your current appointment is cancelled once the new time is confirmed.
        </p>
      )}

      {!target ? (
        <p className="flex items-start gap-2 rounded-xl bg-slate-50 px-3 py-2 text-sm text-slate-600">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-slate-400" aria-hidden />
          We don't have this doctor's clinic details yet. Ask the assistant to show the doctor's clinics, or use Book in the
          results panel.
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          <BookingSummary doctor={target.doctor} clinic={target.clinic} />
          {!used && (
            <DatePicker
              target={target}
              initialDate={widget.date ? parseIsoDate(widget.date) : null}
              onPick={(date) => onPick(widget, date)}
            />
          )}
        </div>
      )}
    </section>
  );
}
