/**
 * Prompt builders for UI actions.
 *
 * Every button in the UI simply sends a chat message to the root agent, so the
 * backend and agent instructions stay unchanged. Messages include the IDs the
 * doctor_matcher tools need (doctor_id, clinic_id).
 */
import { DAYS, type Day } from "../config/catalog";
import type { Appointment, BookingDetails, Clinic, Doctor } from "./types";

export interface IntakeInput {
  specialization: string;
  city: string;
  location?: string;
  /** Preferred weekdays in week order. Empty or all seven means "any day". */
  preferredDays?: readonly string[];
}

export function intakePrompt({ specialization, city, location, preferredDays = [] }: IntakeInput): string {
  const lines = [`I'm looking for a ${specialization} doctor in ${city}.`];
  if (location?.trim()) {
    lines.push(
      `My current location is: ${location.trim()}. Please show the distance and travel time to each clinic, closest first.`,
    );
  } else {
    lines.push("I'd rather not share my location, so please skip distance and travel time.");
  }
  if (preferredDays.length > 0 && preferredDays.length < 7) {
    lines.push(preferredDaysSentence(preferredDays));
  }
  return lines.join(" ");
}

const INTAKE_PREFIX = "I'm looking for a ";
const ANY_DAY_SENTENCE = "Any day works for me.";
const PREFER_RE = /I['’]d prefer an appointment on an? ([A-Za-z ,]+?)\./gi;

/** Valid weekdays from free-form input, in week order (no duplicates). */
export function normalizeDays(input: readonly unknown[]): Day[] {
  const wanted = new Set(
    input.filter((d): d is string => typeof d === "string").map((d) => d.trim().toLowerCase()),
  );
  return DAYS.filter((d) => wanted.has(d.toLowerCase()));
}

/** True when the days don't restrict anything (none or all seven). */
export function isAnyDay(days: readonly string[] | undefined): boolean {
  return !days || days.length === 0 || days.length >= DAYS.length;
}

/** The sentence the UI uses to tell the assistant the patient's preferred days. */
export function preferredDaysSentence(days: readonly string[]): string {
  const list = normalizeDays(days);
  return isAnyDay(list) ? ANY_DAY_SENTENCE : `I'd prefer an appointment on a ${joinWithOr(list)}.`;
}

/**
 * Preferred days stated in a user message: the last preference sentence, or
 * every day for "Any day works for me." / an intake prompt without one.
 * Null when the message says nothing about days.
 */
export function parsePreferredDays(text: string): Day[] | null {
  const matches = [...text.matchAll(PREFER_RE)];
  const last = matches[matches.length - 1];
  if (last) {
    const days = normalizeDays(last[1].split(/,|\bor\b|\band\b/i));
    return days.length ? days : null;
  }
  if (text.includes(ANY_DAY_SENTENCE) || text.startsWith(INTAKE_PREFIX)) return [...DAYS];
  return null;
}

/** ["Monday"] -> "Monday"; ["Monday", "Wednesday", "Friday"] -> "Monday, Wednesday or Friday". */
function joinWithOr(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

export function reviewsPrompt(doctor: Pick<Doctor, "name" | "id">): string {
  return `What do patients say about Dr. ${stripDr(doctor.name)} (doctor_id ${doctor.id})? Please summarise their reviews.`;
}

export function availabilityPrompt(doctor: Pick<Doctor, "name" | "id">, clinic: Pick<Clinic, "name" | "id">, day: string): string {
  return `Check availability for Dr. ${stripDr(doctor.name)} (doctor_id ${doctor.id}) at ${clinic.name} (clinic_id ${clinic.id}) on ${day}.`;
}

export function clinicsPrompt(doctor: Pick<Doctor, "name" | "id">): string {
  return `Which clinics does Dr. ${stripDr(doctor.name)} (doctor_id ${doctor.id}) practise at?`;
}

// Keep the header and labels in sync with agents/tools/booking_ui/booking_message.py:
// the scheduler only writes to Google Calendar for a message in exactly this format.
const BOOKING_HEADER = "Please book this appointment for me:";
const BOOKING_FIELDS: Array<[keyof BookingDetails, string]> = [
  ["doctor", "Doctor"],
  ["specialization", "Specialization"],
  ["clinic", "Clinic"],
  ["address", "Address"],
  ["date", "Date"],
  ["time", "Time"],
  ["timeZone", "Time zone"],
  ["reference", "Reference"],
  ["reschedules", "Reschedules"],
];

/** Mirrors the delegation format the root agent uses for scheduler_agent. */
export function bookingPrompt(details: BookingDetails): string {
  const lines = [BOOKING_HEADER];
  for (const [key, label] of BOOKING_FIELDS) {
    let value = details[key];
    if (!value) continue;
    if (key === "doctor") value = `Dr. ${stripDr(value)}`;
    lines.push(`- ${label}: ${value}`);
  }
  return lines.join("\n");
}

// Keep in sync with RESCHEDULE_HEADER in agents/tools/booking_ui/booking_message.py.
export const RESCHEDULE_HEADER = "I'd like to reschedule this appointment:";

/**
 * Sent by the dashboard's "Reschedule" button. Gives the assistant everything
 * it needs (doctor_id, clinic_id, current slot, Reference) to look for other
 * slots with the same doctor at the same clinic and then open the date picker.
 */
export function reschedulePrompt(
  a: Pick<
    Appointment,
    "id" | "doctorId" | "doctorName" | "specialization" | "clinicId" | "clinicName" | "clinicAddress" | "appointmentDate" | "startTime" | "timeZone"
  >,
): string {
  const lines = [
    RESCHEDULE_HEADER,
    `- Doctor: Dr. ${stripDr(a.doctorName)} (doctor_id ${a.doctorId})`,
    a.specialization ? `- Specialization: ${a.specialization}` : "",
    `- Clinic: ${a.clinicName} (clinic_id ${a.clinicId})`,
    a.clinicAddress ? `- Address: ${a.clinicAddress}` : "",
    `- Current date: ${a.appointmentDate}`,
    `- Current time: ${a.startTime}${a.timeZone ? ` (${a.timeZone})` : ""}`,
    `- Reference: ${a.id}`,
    "Please help me find another date and time with the same doctor at the same clinic.",
  ];
  return lines.filter(Boolean).join("\n");
}

/** Chat bubbles for the patient's answer to the cancel pop-up. */
export const CANCEL_CONFIRMED_TEXT = "Yes, cancel this appointment.";
export const CANCEL_DECLINED_TEXT = "No, keep this appointment.";

/** Booking-message fields the app and agents use internally; never shown to the patient. */
const INTERNAL_BOOKING_LABELS = ["reference", "reschedules"];

/**
 * A user message as the patient should see it: booking and reschedule
 * messages lose their internal Reference / Reschedules lines (appointment ids
 * the agents need). Every other message is returned unchanged.
 */
export function displayMessage(text: string): string {
  if (!text.startsWith(BOOKING_HEADER) && !text.startsWith(RESCHEDULE_HEADER)) return text;
  return text
    .split("\n")
    .filter((line) => {
      const match = /^-\s*([A-Za-z][A-Za-z ]*):/.exec(line.trim());
      return !match || !INTERNAL_BOOKING_LABELS.includes(match[1].trim().toLowerCase());
    })
    .join("\n");
}

/** Parse a message produced by bookingPrompt (used when replaying a session). */
export function parseBookingPrompt(text: string): BookingDetails | null {
  if (!text.startsWith(BOOKING_HEADER)) return null;
  const details: BookingDetails = {};
  for (const line of text.split("\n").slice(1)) {
    const match = /^-\s*([A-Za-z][A-Za-z ]*):\s*(.+)$/.exec(line.trim());
    if (!match) continue;
    const field = BOOKING_FIELDS.find(([, label]) => label.toLowerCase() === match[1].toLowerCase());
    if (field) details[field[0]] = match[2].trim();
  }
  return details;
}

/**
 * Start a consultation with a doctor the patient has seen before (dashboard
 * "Rebook"). Asks for the profile and clinics so the patient can pick a
 * clinic, then a date and time slot, through the normal flow.
 */
export function rebookPrompt(doctor: { id: number; name: string; specialization?: string | null }): string {
  const name = `Dr. ${stripDr(doctor.name)}`;
  const spec = doctor.specialization ? ` (${doctor.specialization})` : "";
  return (
    `I'd like to book another appointment with ${name}${spec}, doctor_id ${doctor.id}. ` +
    `Please show ${name}'s profile and the clinics where they practise so I can choose a clinic, ` +
    `then help me pick a date and time slot.`
  );
}

export function stripDr(name: string): string {
  return name.replace(/^dr\.?\s+/i, "").trim();
}
