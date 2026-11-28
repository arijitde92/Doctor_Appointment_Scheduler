import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { allowedWeekdays, datePickerHint } from "../components/booking/DatePickerDialog";
import { summarizeSteps } from "./activities";
import { conversationReducer, hydrate, initialConversation, type ConversationAction } from "./adkEvents";
import { upcomingDates, toIsoDate } from "./dates";
import {
  bookingPrompt,
  CANCEL_CONFIRMED_TEXT,
  CANCEL_DECLINED_TEXT,
  displayMessage,
  intakePrompt,
  parseBookingPrompt,
  parsePreferredDays,
  preferredDaysSentence,
  RESCHEDULE_HEADER,
  reschedulePrompt,
} from "./prompts";
import { parseAvailability, parseCalendarResult, parseRoute, toolboxRows } from "./results";
import { createSseParser, readSseStream } from "./sse";
import type { AdkEvent, ConversationState } from "./types";

const fixture = (name: string) => readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8");

function eventsFrom(sse: string): AdkEvent[] {
  const events: AdkEvent[] = [];
  const parser = createSseParser((data) => events.push(JSON.parse(data)));
  parser.push(sse);
  parser.end();
  return events;
}

function run(state: ConversationState, userText: string, sse: string): ConversationState {
  const actions: ConversationAction[] = [
    { type: "userMessage", id: `turn-${state.turns.length}`, text: userText },
    ...eventsFrom(sse).map((event) => ({ type: "event", event }) as ConversationAction),
    { type: "streamEnd" },
  ];
  return actions.reduce(conversationReducer, state);
}

describe("SSE parser", () => {
  it("handles chunks split mid-event, CRLF line endings and comments", () => {
    const got: string[] = [];
    const parser = createSseParser((d) => got.push(d));
    parser.push('data: {"a":');
    parser.push('1}\r\n\r\n: keep-alive\n\ndata: {"b":2}\n');
    parser.push("\n");
    parser.end();
    expect(got).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("reads a fetch body stream and parses JSON payloads", async () => {
    const encoder = new TextEncoder();
    const text = fixture("availability.sse");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // Emit in awkward 37-byte chunks to exercise buffering.
        for (let i = 0; i < text.length; i += 37) controller.enqueue(encoder.encode(text.slice(i, i + 37)));
        controller.close();
      },
    });
    const payloads: unknown[] = [];
    await readSseStream(body, (p) => payloads.push(p));
    expect(payloads).toHaveLength(3);
  });
});

describe("conversation reducer", () => {
  const afterSearch = run(initialConversation, "Find a cardiologist in Kolkata", fixture("search.sse"));

  it("builds the chat transcript from partial + final text events", () => {
    const turn = afterSearch.turns[0];
    expect(turn.status).toBe("done");
    expect(turn.replies).toHaveLength(1);
    expect(turn.replies[0].author).toBe("doctor_matcher");
    expect(turn.replies[0].partial).toBe(false);
    expect(turn.replies[0].text).toContain("| 1 | Dr. Priyanka Roy | Manipal Clinic |");
    expect(turn.replies[0].text.match(/I found/g)).toHaveLength(1); // final event replaced the partials
  });

  it("records agent activity with friendly labels and sources", () => {
    const labels = afterSearch.turns[0].activities.map((a) => [a.label, a.source, a.status]);
    expect(labels).toEqual([
      ["Handing over to Doctor Matcher", undefined, "done"],
      ["Searching Cardiology in Kolkata", "Cloud SQL", "done"],
      ["Looking up clinic address", "Cloud SQL", "done"],
      ["Calculating distance & travel time", "Google Maps", "done"],
    ]);
  });

  it("extracts doctors grouped by id with their clinics", () => {
    expect(afterSearch.search?.doctorIds).toEqual([33, 64]);
    expect(afterSearch.search?.specialization).toBe("Cardiology");
    expect(afterSearch.doctors[33].clinicIds).toEqual([1, 2]);
    expect(afterSearch.doctors[33].yearsOfExperience).toBe(24);
    expect(afterSearch.clinics[2].fullAddress).toContain("Dhakuria");
  });

  it("attaches compute_routes results to the matching clinic", () => {
    expect(afterSearch.routes[2]).toMatchObject({ distanceMeters: 5230, distanceText: "5.2 km", durationText: "16 min" });
    expect(afterSearch.routes[1]).toBeUndefined();
  });

  it("parses availability (1 = booked, 0 = available)", () => {
    const state = run(afterSearch, "Check availability for Dr. Priyanka Roy (doctor_id 33) at Manipal Clinic (clinic_id 2) on Monday.", fixture("availability.sse"));
    expect(state.availability[0]).toMatchObject({ doctorId: 33, clinicId: 2, day: "Monday" });
    expect(state.availability[0].slots).toEqual(["booked", "available", "available", "booked", "available", "available", "booked"]);
  });

  it("tracks a booking from the structured prompt to calendar confirmation", () => {
    const prompt = bookingPrompt({
      doctor: "Priyanka Roy",
      specialization: "Cardiology",
      clinic: "Manipal Clinic",
      address: "C.I.T Scheme, Gariahat Rd, Dhakuria, Kolkata",
      date: "2026-11-23",
      time: "11:00 AM",
    });
    const pending = conversationReducer(afterSearch, { type: "userMessage", id: "b1", text: prompt });
    expect(pending.bookings[0]).toMatchObject({ status: "pending", details: { doctor: "Dr. Priyanka Roy", date: "2026-11-23" } });

    const done = run(afterSearch, prompt, fixture("booking.sse"));
    expect(done.bookings[0].status).toBe("confirmed");
    expect(done.bookings[0].eventLink).toBe("https://www.google.com/calendar/event?eid=abc123XYZ");
    const turn = done.turns[done.turns.length - 1];
    // thought parts are hidden from the transcript
    expect(turn.replies.map((r) => r.text)).toEqual([
      "Your appointment with Dr. Priyanka Roy is booked for Monday, 23 Nov 2026 at 11:00 AM.",
    ]);
  });

  it("restores the same state from stored session events", () => {
    const userEvent = (id: string, text: string): AdkEvent => ({ id, author: "user", content: { role: "user", parts: [{ text }] } });
    const restored = hydrate([
      userEvent("u1", "Find a cardiologist in Kolkata"),
      ...eventsFrom(fixture("search.sse")).filter((e) => !e.partial),
    ]);
    expect(restored.turns).toHaveLength(1);
    expect(restored.turns[0].userText).toBe("Find a cardiologist in Kolkata");
    expect(restored.turns[0].replies[0].text).toBe(afterSearch.turns[0].replies[0].text);
    expect(restored.search?.doctorIds).toEqual([33, 64]);
    expect(restored.routes[2]?.distanceMeters).toBe(5230);
  });

  it("shows the assistant's date picker in the chat instead of booking", () => {
    const state = run(afterSearch, "I want to visit Dr. Priyanka Roy at Manipal Clinic on Monday at 11 AM", fixture("datepicker.sse"));
    const turn = state.turns[state.turns.length - 1];
    expect(turn.widgets).toEqual([{ kind: "datePicker", id: "adk-d1", doctorId: 33, clinicId: 2, weekday: "Monday", slotIndex: 1 }]);
    expect(turn.activities.map((a) => a.label)).toContain("Opening the calendar");
    expect(turn.replies.map((r) => r.text)).toEqual(["Please pick a Monday in the calendar below, then choose your time."]);
    expect(state.bookings).toEqual([]);
  });

  it("restores the date picker from stored session events", () => {
    const userEvent = (id: string, text: string): AdkEvent => ({ id, author: "user", content: { role: "user", parts: [{ text }] } });
    const restored = hydrate([
      userEvent("u1", "Find a cardiologist in Kolkata"),
      ...eventsFrom(fixture("search.sse")).filter((e) => !e.partial),
      userEvent("u2", "Book Dr. Priyanka Roy on Monday"),
      ...eventsFrom(fixture("datepicker.sse")),
    ]);
    expect(restored.turns[1].widgets).toHaveLength(1);
    expect(restored.turns[1].widgets[0]).toMatchObject({ doctorId: 33, clinicId: 2 });
  });

  it("carries the reschedule reference and drops invalid picker hints", () => {
    const call = (args: Record<string, unknown>): AdkEvent => ({
      author: "root_agent",
      content: { parts: [{ functionCall: { id: "adk-d9", name: "show_date_picker", args } }] },
    });
    const ok = conversationReducer(afterSearch, { type: "event", event: call({ doctor_id: 33, clinic_id: 2, date: "2026-11-30", reschedule_reference: "old-1", weekday: "Someday", slot_index: 9 }) });
    expect(ok.turns[ok.turns.length - 1].widgets[0]).toEqual({
      kind: "datePicker",
      id: "adk-d9",
      doctorId: 33,
      clinicId: 2,
      date: "2026-11-30",
      rescheduleOf: "old-1",
      weekday: undefined,
      slotIndex: undefined,
    });
    const missing = conversationReducer(afterSearch, { type: "event", event: call({ doctor_id: 33 }) });
    expect(missing.turns[missing.turns.length - 1].widgets).toEqual([]);
  });

  it("only calendar writes settle a booking (not e.g. reading the current time)", () => {
    const composio = (id: string, slug: string, text: string): AdkEvent[] => [
      { author: "scheduler_agent", content: { parts: [{ functionCall: { id, name: "COMPOSIO_MULTI_EXECUTE_TOOL", args: { tools: [{ tool_slug: slug }] } } }] } },
      { author: "scheduler_agent", content: { parts: [{ functionResponse: { id, name: "COMPOSIO_MULTI_EXECUTE_TOOL", response: { content: [{ type: "text", text }] } } }] } },
    ];
    const apply = (state: ConversationState, events: AdkEvent[]) => events.reduce((s, event) => conversationReducer(s, { type: "event", event }), state);
    const now = '{"successful":true,"data":{"current_datetime":"2026-11-20T11:08:44-05:00"}}';

    // A stray successful call no longer invents a confirmed booking.
    expect(apply(afterSearch, composio("c1", "GOOGLECALENDAR_GET_CURRENT_DATE_TIME", now)).bookings).toEqual([]);

    // ...nor confirms a pending one before the event exists.
    const prompt = bookingPrompt({ doctor: "Priyanka Roy", clinic: "Manipal Clinic", date: "2026-11-23", time: "11:00 AM", reference: "r1" });
    let state = conversationReducer(afterSearch, { type: "userMessage", id: "b1", text: prompt });
    state = apply(state, composio("c2", "GOOGLECALENDAR_GET_CURRENT_DATE_TIME", now));
    expect(state.bookings[0].status).toBe("pending");
    state = apply(state, composio("c3", "GOOGLECALENDAR_CREATE_EVENT", '{"successful":true,"htmlLink":"https://www.google.com/calendar/event?eid=new1"}'));
    expect(state.bookings[0]).toMatchObject({ status: "confirmed", eventLink: "https://www.google.com/calendar/event?eid=new1", appointmentId: "r1" });
  });

  it("tracks the preferred days from the intake form, later messages and the assistant", () => {
    const intake = intakePrompt({ specialization: "Radiology", city: "Dublin", preferredDays: ["Thursday", "Friday", "Saturday", "Sunday"] });
    let state = conversationReducer(initialConversation, { type: "userMessage", id: "t1", text: intake });
    expect(state.preferredDays).toEqual(["Thursday", "Friday", "Saturday", "Sunday"]);

    // A message without a preference leaves it alone.
    state = conversationReducer(state, { type: "userMessage", id: "t2", text: "Show me reviews for Dr. Ava Ryan" });
    expect(state.preferredDays).toEqual(["Thursday", "Friday", "Saturday", "Sunday"]);

    // The sidebar's change rides along with the next message.
    state = conversationReducer(state, { type: "userMessage", id: "t3", text: `Any news?\n\n${preferredDaysSentence(["Wednesday", "Monday"])}` });
    expect(state.preferredDays).toEqual(["Monday", "Wednesday"]);

    // The assistant changes it after "only Tuesdays now".
    const call: AdkEvent = {
      author: "doctor_matcher",
      content: { parts: [{ functionCall: { id: "p1", name: "set_preferred_days", args: { days: ["tuesday"] } } }] },
    };
    state = conversationReducer(state, { type: "event", event: call });
    expect(state.preferredDays).toEqual(["Tuesday"]);
    expect(state.turns[state.turns.length - 1].activities.map((a) => a.label)).toContain("Updating your preferred days");

    // ...and it survives a reload.
    const userEvent = (id: string, text: string): AdkEvent => ({ id, author: "user", content: { role: "user", parts: [{ text }] } });
    expect(hydrate([userEvent("u1", intake), call]).preferredDays).toEqual(["Tuesday"]);

    // An intake without a day choice means any day; booking prompts never change it.
    const any = conversationReducer(state, { type: "userMessage", id: "t4", text: intakePrompt({ specialization: "Radiology", city: "Dublin" }) });
    expect(any.preferredDays).toHaveLength(7);
    const booking = bookingPrompt({ doctor: "Ava Ryan", date: "2026-12-10", time: "11:00 AM", reference: "r1" });
    expect(conversationReducer(state, { type: "userMessage", id: "t5", text: booking }).preferredDays).toEqual(["Tuesday"]);
  });

  it("surfaces model errors on the turn", () => {
    const state = run(initialConversation, "hi", 'data: {"author":"root_agent","errorCode":"429","errorMessage":"Quota exceeded"}\n\n');
    expect(state.turns[0].status).toBe("error");
    expect(state.turns[0].error).toBe("Quota exceeded");
  });
});

describe("tool response parsing", () => {
  it("treats Toolbox 'null' results as no rows", () => {
    expect(toolboxRows({ result: "null" })).toEqual([]);
    expect(toolboxRows({ result: "not json" })).toBeNull();
  });

  it("accepts the Toolbox's single-row object results", () => {
    // Exactly what the live Toolbox returns for get-doctor-availability.
    const live = { result: '{"slot_1":1,"slot_2":0,"slot_3":0,"slot_4":0,"slot_5":1,"slot_6":0,"slot_7":0}' };
    expect(parseAvailability(live)).toEqual(["booked", "available", "available", "available", "booked", "available", "available"]);
    expect(toolboxRows({ result: '{"id":12,"name":"Lifeline Clinic"}' })).toEqual([{ id: 12, name: "Lifeline Clinic" }]);
    expect(toolboxRows({ result: [{ id: 1 }] })).toEqual([{ id: 1 }]);
  });

  it("feeds single-row availability results into the slot picker state", () => {
    const state = run(
      initialConversation,
      "Check availability for Dr. Riya Sen (doctor_id 12) at Lifeline Clinic (clinic_id 12) on Saturday.",
      [
        'data: {"author":"doctor_matcher","content":{"parts":[{"functionCall":{"id":"a1","name":"get-doctor-availability","args":{"day_of_week":"Saturday","clinic_id":12,"doctor_id":12}}}]}}',
        'data: {"author":"doctor_matcher","content":{"parts":[{"functionResponse":{"id":"a1","name":"get-doctor-availability","response":{"result":"{\\"slot_1\\":1,\\"slot_2\\":0,\\"slot_3\\":0,\\"slot_4\\":0,\\"slot_5\\":1,\\"slot_6\\":0,\\"slot_7\\":0}"}}}]}}',
        "",
      ].join("\n\n"),
    );
    expect(state.availability[0]).toMatchObject({ doctorId: 12, clinicId: 12, day: "Saturday" });
    expect(state.availability[0].slots.filter((s) => s === "available")).toHaveLength(5);
  });

  it("accepts boolean slot values", () => {
    expect(parseAvailability({ result: JSON.stringify([{ slot_1: true, slot_2: false, slot_3: false, slot_4: false, slot_5: false, slot_6: false, slot_7: false }]) })?.[0]).toBe("booked");
  });

  it("finds routes in structuredContent and ignores MCP errors", () => {
    expect(parseRoute({ structuredContent: { routes: [{ distanceMeters: 800, duration: "300s" }] } })).toMatchObject({ distanceText: "800 m", durationText: "5 min" });
    expect(parseRoute({ content: [{ type: "text", text: "quota exceeded" }], isError: true })).toBeNull();
  });

  it("detects calendar failures", () => {
    expect(parseCalendarResult({ content: [{ type: "text", text: '{"successful":false,"error":"invalid time"}' }] }).ok).toBe(false);
    expect(parseCalendarResult({ content: [{ type: "text", text: '{"successful":true}' }] }).ok).toBe(true);
  });
});

describe("prompts & dates", () => {
  it("composes the intake message with and without location", () => {
    expect(intakePrompt({ specialization: "Cardiology", city: "Kolkata", location: "Park Street", preferredDays: ["Monday"] })).toBe(
      "I'm looking for a Cardiology doctor in Kolkata. My current location is: Park Street. Please show the distance and travel time to each clinic, closest first. I'd prefer an appointment on a Monday.",
    );
    expect(intakePrompt({ specialization: "Cardiology", city: "Kolkata" })).toContain("I'd rather not share my location");
  });

  it("lists several preferred days and treats none or all seven as any day", () => {
    const base = { specialization: "Cardiology", city: "Kolkata" };
    expect(intakePrompt({ ...base, preferredDays: ["Monday", "Wednesday", "Friday"] })).toContain(
      "I'd prefer an appointment on a Monday, Wednesday or Friday.",
    );
    expect(intakePrompt({ ...base, preferredDays: ["Saturday", "Sunday"] })).toContain("on a Saturday or Sunday.");
    const allDays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
    expect(intakePrompt({ ...base, preferredDays: allDays })).not.toContain("I'd prefer");
    expect(intakePrompt({ ...base, preferredDays: [] })).not.toContain("I'd prefer");
  });

  it("round-trips booking prompts", () => {
    const details = { doctor: "Arindam Sen", clinic: "Apex Clinic", date: "2026-11-24", time: "2:00 PM" };
    expect(parseBookingPrompt(bookingPrompt(details))).toEqual({ ...details, doctor: "Dr. Arindam Sen" });
    expect(parseBookingPrompt("hello")).toBeNull();
  });

  it("limits the booking calendar to the preferred days, or to one requested day", () => {
    const doctor = { id: 1, name: "Ava Ryan", clinicIds: [321] };
    const clinic = { id: 321, name: "Ranelagh Family Health Practice", address: "10 Ranelagh Road, Dublin 6" };
    const thuSun = ["Thursday", "Friday", "Saturday", "Sunday"];
    expect(allowedWeekdays({ doctor, clinic, weekdays: thuSun })).toEqual(thuSun);
    expect(datePickerHint({ doctor, clinic, weekdays: thuSun })).toBe(
      "Showing Thursdays, Fridays, Saturdays and Sundays in the next 60 days.",
    );
    // A single requested day wins over the preference.
    expect(allowedWeekdays({ doctor, clinic, weekday: "monday", weekdays: thuSun })).toEqual(["Monday"]);
    // No preference, none or all seven: any day.
    expect(allowedWeekdays({ doctor, clinic })).toBeNull();
    expect(allowedWeekdays({ doctor, clinic, weekdays: [] })).toBeNull();
    expect(allowedWeekdays({ doctor, clinic, weekdays: [...thuSun, "Monday", "Tuesday", "Wednesday"] })).toBeNull();
  });

  it("round-trips the preferred-days sentence", () => {
    expect(preferredDaysSentence(["Sunday", "Thursday"])).toBe("I'd prefer an appointment on a Thursday or Sunday.");
    expect(parsePreferredDays(preferredDaysSentence(["Friday", "Monday", "Wednesday"]))).toEqual(["Monday", "Wednesday", "Friday"]);
    expect(preferredDaysSentence([])).toBe("Any day works for me.");
    expect(parsePreferredDays("Any day works for me.")).toHaveLength(7);
    expect(parsePreferredDays("What do patients say about Dr. Ava Ryan?")).toBeNull();
    // Typed with a curly apostrophe; the last sentence wins.
    expect(parsePreferredDays("I’d prefer an appointment on a Monday. No wait, I’d prefer an appointment on a Friday.")).toEqual(["Friday"]);
  });

  it("sums up a turn's tool calls in one plain line", () => {
    // The Kolkata search from the screenshot: 1 search, 10 addresses, 10 routes, 11 availability checks.
    const names = [
      "transfer_to_agent",
      "find-doctors",
      ...Array(10).fill("get-clinic-location"),
      ...Array(10).fill("compute_routes"),
      ...Array(11).fill("get-doctor-availability"),
    ];
    expect(summarizeSteps(names)).toBe(
      "Found matching doctors, looked up clinic addresses, worked out travel times and checked availability",
    );
    expect(summarizeSteps(["query_doctor_reviews"])).toBe("Read patient reviews");
    expect(summarizeSteps(["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MULTI_EXECUTE_TOOL"])).toBe("Updated your Google Calendar");
    expect(summarizeSteps(["transfer_to_agent"])).toBeNull();
    expect(summarizeSteps([])).toBeNull();
  });

  it("hides internal ids when showing a booking message", () => {
    const text = bookingPrompt({ doctor: "Ava Ryan", clinic: "Ranelagh", date: "2026-12-10", time: "3:00 PM", timeZone: "Europe/Dublin", reference: "103a3c88", reschedules: "old-1" });
    const shown = displayMessage(text);
    expect(shown).not.toContain("Reference");
    expect(shown).not.toContain("Reschedules");
    expect(shown).toContain("- Time zone: Europe/Dublin");
    // The message the agent receives (and that is replayed) keeps them.
    expect(parseBookingPrompt(text)).toMatchObject({ reference: "103a3c88", reschedules: "old-1" });
    expect(displayMessage("Reference this please")).toBe("Reference this please");
  });

  it("round-trips the reschedule line", () => {
    const details = { doctor: "Dr. Arindam Sen", date: "2026-11-30", time: "11:00 AM", reference: "new-2", reschedules: "old-1" };
    const text = bookingPrompt(details);
    expect(text.split("\n").slice(-2)).toEqual(["- Reference: new-2", "- Reschedules: old-1"]);
    expect(parseBookingPrompt(text)).toEqual(details);
  });

  it("lists upcoming dates for a weekday, starting tomorrow", () => {
    const monday = new Date(2026, 10, 16); // Mon 16 Nov 2026
    expect(upcomingDates("Monday", 2, monday).map(toIsoDate)).toEqual(["2026-11-23", "2026-11-30"]);
    expect(upcomingDates("Tuesday", 1, monday).map(toIsoDate)).toEqual(["2026-11-17"]);
  });
});

describe("reschedule & cancel", () => {
  const appointment = {
    id: "9e1c2b7a-0000-4000-8000-000000000001",
    doctorId: 12,
    doctorName: "Thomas Gerber",
    specialization: "Orthopedic",
    clinicId: 5,
    clinicName: "Praxis Limmatblick",
    clinicAddress: "Limmatstrasse 50, 8005 Zürich, Switzerland",
    appointmentDate: "2026-12-19",
    startTime: "12:00 PM",
    timeZone: "Europe/Zurich",
  };

  it("builds a reschedule request the agent can act on and hides its Reference", () => {
    const text = reschedulePrompt(appointment);
    expect(text.split("\n")[0]).toBe(RESCHEDULE_HEADER);
    expect(text).toContain("- Doctor: Dr. Thomas Gerber (doctor_id 12)");
    expect(text).toContain("- Clinic: Praxis Limmatblick (clinic_id 5)");
    expect(text).toContain("- Current date: 2026-12-19");
    expect(text).toContain("- Current time: 12:00 PM (Europe/Zurich)");
    expect(text).toContain(`- Reference: ${appointment.id}`);
    // Not a booking the scheduler acts on, and not a preferred-days sentence.
    expect(parseBookingPrompt(text)).toBeNull();
    expect(parsePreferredDays(text)).toBeNull();
    const shown = displayMessage(text);
    expect(shown).not.toContain("Reference");
    expect(shown).toContain("Praxis Limmatblick");
    expect(reschedulePrompt({ ...appointment, specialization: null, clinicAddress: null, timeZone: null })).not.toMatch(
      /Specialization|Address|\(Europe/,
    );
  });

  it("seeds the doctor and the clinic so the in-chat calendar can open", () => {
    const state = conversationReducer(initialConversation, {
      type: "seedDoctor",
      doctor: { id: 12, name: "Thomas Gerber", specialization: "Orthopedic" },
      clinic: { id: 5, name: "Praxis Limmatblick", address: "Limmatstrasse 50", timeZone: "Europe/Zurich" },
    });
    expect(state.selectedDoctorId).toBe(12);
    expect(state.doctors[12].clinicIds).toEqual([5]);
    expect(state.clinics[5]).toMatchObject({ name: "Praxis Limmatblick", timeZone: "Europe/Zurich" });
    // Seeding again doesn't duplicate the clinic.
    const again = conversationReducer(state, { type: "seedDoctor", doctor: { id: 12, name: "Thomas Gerber" }, clinic: state.clinics[5] });
    expect(again.doctors[12].clinicIds).toEqual([5]);
  });

  const cancelEvents = (reference: string): AdkEvent[] => [
    { author: "root_agent", content: { parts: [{ functionCall: { id: "adk-c1", name: "cancel_appointment", args: { reference } } }] } },
    {
      author: "root_agent",
      content: {
        parts: [
          {
            functionResponse: {
              id: "adk-c1",
              name: "cancel_appointment",
              response: { error: "This tool call requires confirmation, please approve or reject." },
            },
          },
        ],
      },
    },
    {
      author: "root_agent",
      content: {
        parts: [
          {
            functionCall: {
              id: "adk-confirm-1",
              name: "adk_request_confirmation",
              args: {
                originalFunctionCall: { id: "adk-c1", name: "cancel_appointment", args: { reference } },
                toolConfirmation: { hint: "Please approve or reject", confirmed: false },
              },
            },
          },
        ],
      },
    },
  ];

  it("turns ADK's confirmation request into a pending pop-up", () => {
    const state = [
      { type: "userMessage", id: "t1", text: "Please cancel my appointment with Dr. Gerber" } as ConversationAction,
      ...cancelEvents("appt-1").map((event) => ({ type: "event", event }) as ConversationAction),
      { type: "streamEnd" } as ConversationAction,
    ].reduce(conversationReducer, initialConversation);
    expect(state.pendingConfirmation).toEqual({ callId: "adk-confirm-1", toolName: "cancel_appointment", reference: "appt-1" });
    const turn = state.turns[0];
    // The waiting tool is not shown as failed, and the confirmation request is not an activity.
    expect(turn.activities.map((a) => [a.name, a.status])).toEqual([["cancel_appointment", "done"]]);

    const answered = conversationReducer(state, { type: "confirmationAnswer", id: "t2", callId: "adk-confirm-1", confirmed: true });
    expect(answered.pendingConfirmation).toBeUndefined();
    expect(answered.turns[1].userText).toBe(CANCEL_CONFIRMED_TEXT);
    const declined = conversationReducer(state, { type: "confirmationAnswer", id: "t2", callId: "adk-confirm-1", confirmed: false });
    expect(declined.turns[1].userText).toBe(CANCEL_DECLINED_TEXT);
  });

  it("ignores confirmation requests for other tools", () => {
    const event: AdkEvent = {
      author: "root_agent",
      content: {
        parts: [
          {
            functionCall: {
              id: "adk-confirm-2",
              name: "adk_request_confirmation",
              args: { originalFunctionCall: { id: "x", name: "something_else", args: { reference: "r" } } },
            },
          },
        ],
      },
    };
    expect(conversationReducer(initialConversation, { type: "event", event }).pendingConfirmation).toBeUndefined();
  });

  it("restores a pending confirmation after a reload, but not an answered one", () => {
    const asked: AdkEvent[] = [
      { id: "u1", author: "user", content: { role: "user", parts: [{ text: "Cancel my Gerber appointment" }] } },
      ...cancelEvents("appt-1"),
    ];
    expect(hydrate(asked).pendingConfirmation?.callId).toBe("adk-confirm-1");

    const answer: AdkEvent = {
      id: "u2",
      author: "user",
      content: {
        role: "user",
        parts: [{ functionResponse: { id: "adk-confirm-1", name: "adk_request_confirmation", response: { confirmed: true } } }],
      },
    };
    const reply: AdkEvent = { author: "root_agent", content: { parts: [{ text: "Your appointment is cancelled." }] } };
    const restored = hydrate([...asked, answer, reply]);
    expect(restored.pendingConfirmation).toBeUndefined();
    expect(restored.turns.map((t) => t.userText)).toEqual(["Cancel my Gerber appointment", CANCEL_CONFIRMED_TEXT]);
    expect(restored.turns[1].replies[0].text).toBe("Your appointment is cancelled.");
  });

  it("a new message abandons a pending confirmation", () => {
    const state = cancelEvents("appt-1").reduce(
      (s, event) => conversationReducer(s, { type: "event", event }),
      conversationReducer(initialConversation, { type: "userMessage", id: "t1", text: "Cancel it" }),
    );
    expect(state.pendingConfirmation).toBeDefined();
    expect(conversationReducer(state, { type: "userMessage", id: "t2", text: "Actually, never mind" }).pendingConfirmation).toBeUndefined();
  });

  it("summarises a cancellation step", () => {
    expect(summarizeSteps(["cancel_appointment"])).toBe("Asked you to confirm the cancellation");
  });
});
