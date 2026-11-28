/**
 * Event-sourced conversation state.
 *
 * The whole UI (chat transcript, agent activity, doctor cards, availability,
 * bookings) is derived from ADK events. Live streaming and restoring a session
 * after a reload therefore share exactly the same code path.
 */
import { CALENDAR_WRITE_SLUGS, calendarSlugs, describeToolCall } from "./activities";
import { DAYS } from "../config/catalog";
import {
  CANCEL_CONFIRMED_TEXT,
  CANCEL_DECLINED_TEXT,
  normalizeDays,
  parseBookingPrompt,
  parsePreferredDays,
} from "./prompts";
import {
  matchClinicForRoute,
  mcpPayload,
  parseAvailability,
  parseCalendarResult,
  parseClinics,
  parseDoctorDetails,
  parseFindDoctors,
  parseRoute,
} from "./results";
import type {
  Activity,
  AdkEvent,
  Clinic,
  ConversationState,
  DatePickerWidget,
  Doctor,
  PendingConfirmation,
  Reply,
  Turn,
} from "./types";

/** ADK's tool-confirmation request (human in the loop). */
export const CONFIRMATION_CALL = "adk_request_confirmation";
/** Root-agent tools whose confirmation the app asks for in a pop-up. */
const CONFIRMABLE_TOOLS = ["cancel_appointment"];

export type ConversationAction =
  | { type: "reset" }
  | { type: "userMessage"; id: string; text: string }
  | { type: "event"; event: AdkEvent }
  | { type: "streamError"; message: string }
  | { type: "streamEnd" }
  | { type: "hydrate"; events: AdkEvent[] }
  /** The patient answered a tool-confirmation pop-up. */
  | { type: "confirmationAnswer"; id: string; callId: string; confirmed: boolean }
  /** Pre-select a doctor (rebooking / rescheduling from the dashboard), optionally at a clinic. */
  | { type: "seedDoctor"; doctor: Pick<Doctor, "id" | "name" | "specialization">; clinic?: Clinic };

export const initialConversation: ConversationState = {
  turns: [],
  doctors: {},
  clinics: {},
  routes: {},
  search: undefined,
  availability: [],
  bookings: [],
  pendingCalls: {},
  resultsVersion: 0,
};

let localId = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(localId++).toString(36)}`;

export function conversationReducer(state: ConversationState, action: ConversationAction): ConversationState {
  switch (action.type) {
    case "reset":
      return initialConversation;
    case "userMessage":
      return startTurn(state, action.id, action.text);
    case "event":
      return applyEvent(state, action.event);
    case "streamError":
      return updateLastTurn(state, (turn) => ({
        ...finalizeTurn(turn),
        status: "error",
        error: action.message,
      }));
    case "streamEnd":
      return updateLastTurn(state, (turn) => finalizeTurn(turn));
    case "hydrate":
      return hydrate(action.events);
    case "confirmationAnswer":
      return answerConfirmation(state, action.id, action.confirmed);
    case "seedDoctor": {
      const { id, name, specialization } = action.doctor;
      const existing = state.doctors[id];
      const clinic = action.clinic;
      const clinicIds = existing?.clinicIds ?? [];
      return {
        ...state,
        doctors: {
          ...state.doctors,
          [id]: {
            ...existing,
            id,
            name,
            specialization: specialization ?? existing?.specialization,
            clinicIds: clinic && !clinicIds.includes(clinic.id) ? [...clinicIds, clinic.id] : clinicIds,
          },
        },
        clinics: clinic ? { ...state.clinics, [clinic.id]: { ...state.clinics[clinic.id], ...clinic } } : state.clinics,
        selectedDoctorId: id,
        resultsVersion: state.resultsVersion + 1,
      };
    }
  }
}

/** Rebuild state from a stored ADK session's events. */
export function hydrate(events: AdkEvent[]): ConversationState {
  let state = initialConversation;
  for (const event of events) {
    if (event.author === "user") {
      const text = textOf(event);
      if (text) {
        state = updateLastTurn(state, finalizeTurn);
        state = startTurn(state, event.id ?? nextId("turn"), text);
      }
      for (const part of event.content?.parts ?? []) {
        const fr = part.functionResponse;
        if (fr?.name === CONFIRMATION_CALL && fr.id) {
          state = updateLastTurn(state, finalizeTurn);
          state = answerConfirmation(state, event.id ?? nextId("turn"), confirmedIn(fr.response));
        }
      }
      continue;
    }
    state = applyEvent(state, event);
  }
  return {
    ...state,
    turns: state.turns.map((t) => finalizeTurn(t)),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Turns & replies
// ─────────────────────────────────────────────────────────────────────────────
function startTurn(state: ConversationState, id: string, text: string): ConversationState {
  const turn: Turn = { id, userText: text, activities: [], replies: [], widgets: [], status: "running" };
  const booking = parseBookingPrompt(text);
  const days = booking ? null : parsePreferredDays(text);
  return {
    ...state,
    preferredDays: days ?? state.preferredDays,
    // A new message abandons any confirmation the assistant was waiting for.
    pendingConfirmation: undefined,
    turns: [...state.turns, turn],
    bookings: booking
      ? [{ id, details: booking, status: "pending", appointmentId: booking.reference }, ...state.bookings]
      : state.bookings,
    resultsVersion: booking ? state.resultsVersion + 1 : state.resultsVersion,
  };
}

/** The patient answered a confirmation pop-up: a new turn showing their choice. */
function answerConfirmation(state: ConversationState, id: string, confirmed: boolean): ConversationState {
  return startTurn(state, id, confirmed ? CANCEL_CONFIRMED_TEXT : CANCEL_DECLINED_TEXT);
}

/** `confirmed` from an `adk_request_confirmation` response ({confirmed} or {response: {confirmed}}). */
function confirmedIn(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  const r = response as Record<string, unknown>;
  if (typeof r.confirmed === "boolean") return r.confirmed;
  return r.response !== undefined ? confirmedIn(typeof r.response === "string" ? safeJson(r.response) : r.response) : false;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A pop-up to show for an `adk_request_confirmation` call, or null for tools the app doesn't confirm. */
function confirmationRequest(callId: string, args: Record<string, unknown>): PendingConfirmation | null {
  const original = args.originalFunctionCall as { name?: unknown; args?: Record<string, unknown> } | undefined;
  const toolName = typeof original?.name === "string" ? original.name : "";
  const reference = typeof original?.args?.reference === "string" ? original.args.reference.trim() : "";
  if (!CONFIRMABLE_TOOLS.includes(toolName) || !reference) return null;
  return { callId, toolName, reference };
}

function finalizeTurn(turn: Turn): Turn {
  return {
    ...turn,
    status: turn.status === "error" ? "error" : "done",
    replies: turn.replies.map((r) => (r.partial ? { ...r, partial: false } : r)),
    activities: turn.activities.map((a) => (a.status === "running" ? { ...a, status: "done" } : a)),
  };
}

function updateLastTurn(state: ConversationState, fn: (turn: Turn) => Turn): ConversationState {
  if (!state.turns.length) return state;
  const turns = state.turns.slice();
  turns[turns.length - 1] = fn(turns[turns.length - 1]);
  return { ...state, turns };
}

function ensureTurn(state: ConversationState): ConversationState {
  if (state.turns.length) return state;
  return startTurn(state, nextId("turn"), "");
}

function textOf(event: AdkEvent): string {
  return (event.content?.parts ?? [])
    .filter((p) => typeof p.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("");
}

function applyText(turn: Turn, author: string, text: string, partial: boolean, eventId?: string): Turn {
  const replies = turn.replies.slice();
  const last = replies[replies.length - 1];
  if (last && last.partial && last.author === author) {
    replies[replies.length - 1] = partial
      ? { ...last, text: last.text + text }
      : { ...last, text, partial: false }; // final event carries the full text
  } else if (text.trim()) {
    const reply: Reply = { id: eventId ?? nextId("reply"), author, text, partial };
    replies.push(reply);
  }
  return { ...turn, replies };
}

// ─────────────────────────────────────────────────────────────────────────────
// Events
// ─────────────────────────────────────────────────────────────────────────────
export function applyEvent(input: ConversationState, event: AdkEvent): ConversationState {
  let state = ensureTurn(input);
  const author = event.author ?? "assistant";
  const parts = event.content?.parts ?? [];

  if (event.errorMessage || (event.errorCode && event.errorCode !== "STOP")) {
    return updateLastTurn(state, (turn) => ({
      ...turn,
      status: "error",
      error: event.errorMessage || `The assistant stopped unexpectedly (${event.errorCode}).`,
    }));
  }

  const text = textOf(event);
  if (text) {
    state = updateLastTurn(state, (turn) => applyText(turn, author, text, !!event.partial, event.id));
  }

  // Tool calls/responses are only processed on complete (non-partial) events.
  if (event.partial) return state;

  for (const part of parts) {
    if (part.functionCall?.name === CONFIRMATION_CALL) {
      // Not an activity: the app asks the patient in a pop-up.
      const call = part.functionCall;
      const request = call.id ? confirmationRequest(call.id, (call.args ?? {}) as Record<string, unknown>) : null;
      if (request) state = { ...state, pendingConfirmation: request };
      continue;
    }
    if (part.functionCall) {
      const call = part.functionCall;
      const id = call.id ?? nextId("call");
      const args = (call.args ?? {}) as Record<string, unknown>;
      const { label, source, detail } = describeToolCall(call.name, args);
      const activity: Activity = {
        id,
        name: call.name,
        label,
        source,
        detail,
        author,
        status: call.name === "transfer_to_agent" ? "done" : "running",
      };
      if (call.name === "set_preferred_days" && Array.isArray(args.days)) {
        const days = normalizeDays(args.days);
        // Nothing valid (or an empty list) means "any day".
        state = { ...state, preferredDays: days.length ? days : [...DAYS] };
      }
      const widget = call.name === "show_date_picker" ? datePickerWidget(id, args) : null;
      state = updateLastTurn(
        { ...state, pendingCalls: { ...state.pendingCalls, [id]: { name: call.name, args, author } } },
        (turn) => ({
          ...turn,
          activities: [...turn.activities, activity],
          widgets: widget ? [...turn.widgets.filter((w) => w.id !== widget.id), widget] : turn.widgets,
        }),
      );
    }
    if (part.functionResponse) {
      state = applyFunctionResponse(state, part.functionResponse);
    }
  }
  return state;
}

function awaitingConfirmation(response: unknown): boolean {
  const error = (response as Record<string, unknown> | null)?.error;
  return typeof error === "string" && error.includes("requires confirmation");
}

function responseFailed(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  const r = response as Record<string, unknown>;
  if (typeof r.error === "string" && r.error) return true;
  return mcpPayload(response).isError && "content" in r;
}

function applyFunctionResponse(
  state: ConversationState,
  fr: { id?: string; name: string; response?: unknown },
): ConversationState {
  const call = fr.id ? state.pendingCalls[fr.id] : undefined;
  const args = call?.args ?? {};
  // ADK's placeholder result while a tool waits for the patient's confirmation is not a failure.
  const failed = responseFailed(fr.response) && !awaitingConfirmation(fr.response);

  // Mark the activity complete.
  state = updateLastTurn(state, (turn) => {
    let matched = false;
    const activities = turn.activities.map((a) => {
      if (!matched && (a.id === fr.id || (!fr.id && a.name === fr.name && a.status === "running"))) {
        matched = true;
        return { ...a, status: failed ? ("error" as const) : ("done" as const) };
      }
      return a;
    });
    return { ...turn, activities };
  });

  if (failed) return state;
  const bump = (s: ConversationState) => ({ ...s, resultsVersion: s.resultsVersion + 1 });

  switch (fr.name) {
    case "find-doctors": {
      const rows = parseFindDoctors(fr.response);
      if (!rows) return state;
      const doctors = { ...state.doctors };
      const clinics = { ...state.clinics };
      const order: number[] = [];
      for (const row of rows) {
        const existing: Doctor = doctors[row.doctorId] ?? { id: row.doctorId, name: row.name, clinicIds: [] };
        const clinicIds = row.clinic && !existing.clinicIds.includes(row.clinic.id)
          ? [...existing.clinicIds, row.clinic.id]
          : existing.clinicIds;
        doctors[row.doctorId] = {
          ...existing,
          name: row.name,
          gender: row.gender ?? existing.gender,
          age: row.age ?? existing.age,
          yearsOfExperience: row.yearsOfExperience ?? existing.yearsOfExperience,
          specialization: row.specialization ?? existing.specialization,
          clinicIds,
        };
        if (row.clinic) clinics[row.clinic.id] = { ...clinics[row.clinic.id], ...row.clinic };
        if (!order.includes(row.doctorId)) order.push(row.doctorId);
      }
      return bump({
        ...state,
        doctors,
        clinics,
        search: {
          id: fr.id ?? nextId("search"),
          specialization: typeof args.specialization === "string" ? args.specialization : undefined,
          city: typeof args.city === "string" ? args.city : undefined,
          doctorIds: order,
        },
      });
    }
    case "get-doctor-details": {
      const row = parseDoctorDetails(fr.response);
      if (!row) return state;
      const existing = state.doctors[row.doctorId];
      return {
        ...state,
        doctors: {
          ...state.doctors,
          [row.doctorId]: {
            ...existing,
            id: row.doctorId,
            name: row.name,
            gender: row.gender,
            age: row.age,
            yearsOfExperience: row.yearsOfExperience,
            specialization: row.specialization,
            clinicIds: existing?.clinicIds ?? [],
          },
        },
      };
    }
    case "get-doctor-clinics":
    case "get-clinic-location": {
      const list = parseClinics(fr.response);
      if (!list?.length) return state;
      const clinics = { ...state.clinics };
      for (const c of list) clinics[c.id] = { ...clinics[c.id], ...stripUndefined(c) } as Clinic;
      let doctors = state.doctors;
      const doctorId = Number(args.doctor_id);
      if (fr.name === "get-doctor-clinics" && doctors[doctorId]) {
        const ids = Array.from(new Set([...doctors[doctorId].clinicIds, ...list.map((c) => c.id)]));
        doctors = { ...doctors, [doctorId]: { ...doctors[doctorId], clinicIds: ids } };
      }
      return { ...state, clinics, doctors };
    }
    case "get-doctor-availability": {
      const slots = parseAvailability(fr.response);
      const doctorId = Number(args.doctor_id);
      const clinicId = Number(args.clinic_id);
      const day = typeof args.day_of_week === "string" ? args.day_of_week : "";
      if (!slots || !Number.isFinite(doctorId) || !Number.isFinite(clinicId) || !day) return state;
      const key = `${doctorId}-${clinicId}-${day.toLowerCase()}`;
      const availability = [
        { id: key, doctorId, clinicId, day: capitalize(day), slots },
        ...state.availability.filter((a) => a.id !== key),
      ];
      return bump({ ...state, availability });
    }
    case "compute_routes": {
      const route = parseRoute(fr.response);
      if (!route) return state;
      const clinic = matchClinicForRoute(args, Object.values(state.clinics));
      if (!clinic) return state;
      return bump({ ...state, routes: { ...state.routes, [clinic.id]: route } });
    }
    case "COMPOSIO_MULTI_EXECUTE_TOOL": {
      // Only event creates/moves settle a booking. Other actions (current
      // time, find event, ...) succeeding says nothing about the booking.
      if (call && !calendarSlugs(call.args).some((slug) => CALENDAR_WRITE_SLUGS.includes(slug))) return state;
      const { ok, link } = parseCalendarResult(fr.response);
      const index = state.bookings.findIndex((b) => b.status === "pending");
      const bookings = state.bookings.slice();
      if (index >= 0) {
        bookings[index] = { ...bookings[index], status: ok ? "confirmed" : "failed", eventLink: link };
      } else if (ok && bookings[0]?.status === "failed") {
        // The agent retried the calendar call after a failure in the same request.
        bookings[0] = { ...bookings[0], status: "confirmed", eventLink: link };
      } else if (ok) {
        bookings.unshift({ id: fr.id ?? nextId("booking"), details: {}, status: "confirmed", eventLink: link });
      } else {
        return state;
      }
      return bump({ ...state, bookings });
    }
    default:
      return state;
  }
}

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** Widget for a `show_date_picker` call; null if the ids are missing. */
function datePickerWidget(id: string, args: Record<string, unknown>): DatePickerWidget | null {
  const doctorId = Number(args.doctor_id);
  const clinicId = Number(args.clinic_id);
  if (!Number.isInteger(doctorId) || !Number.isInteger(clinicId) || doctorId <= 0 || clinicId <= 0) return null;
  const weekday = typeof args.weekday === "string" ? capitalize(args.weekday.trim()) : "";
  const slot = args.slot_index === null || args.slot_index === undefined ? NaN : Number(args.slot_index);
  const date = typeof args.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.date) ? args.date : undefined;
  const reschedule = typeof args.reschedule_reference === "string" ? args.reschedule_reference.trim() : "";
  return {
    kind: "datePicker",
    id,
    doctorId,
    clinicId,
    weekday: WEEKDAYS.includes(weekday) ? weekday : undefined,
    slotIndex: Number.isInteger(slot) && slot >= 0 && slot <= 6 ? slot : undefined,
    date,
    rescheduleOf: reschedule || undefined,
  };
}

function capitalize(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== "")) as Partial<T>;
}
