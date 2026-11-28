import { agentName } from "../config/catalog";

export interface ActivityLabel {
  label: string;
  source?: string;
  detail?: string;
}

const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** Google Calendar action slugs in a COMPOSIO_MULTI_EXECUTE_TOOL call. */
export function calendarSlugs(args: Record<string, unknown> = {}): string[] {
  const tools = Array.isArray(args.tools) ? args.tools : [];
  return tools
    .map((t) => (t && typeof t === "object" ? s((t as Record<string, unknown>).tool_slug) : undefined))
    .filter((x): x is string => !!x)
    .map((x) => x.toUpperCase());
}

/** Calendar actions that create or move an appointment's event. */
export const CALENDAR_WRITE_SLUGS = ["GOOGLECALENDAR_CREATE_EVENT", "GOOGLECALENDAR_PATCH_EVENT", "GOOGLECALENDAR_UPDATE_EVENT"];

// ─────────────────────────────────────────────────────────────────────────────
// One-line status for the patient
// ─────────────────────────────────────────────────────────────────────────────
/** What a finished turn did, in plain words, keyed by tool name. Order = display order. */
const SUMMARY_STEPS: Array<{ phrase: string; matches: (name: string) => boolean }> = [
  { phrase: "found matching doctors", matches: (n) => n === "find-doctors" || n === "get-doctor-details" || n === "get-doctor-clinics" },
  { phrase: "looked up clinic addresses", matches: (n) => n === "get-clinic-location" || n === "search_places" },
  { phrase: "worked out travel times", matches: (n) => n === "compute_routes" },
  { phrase: "checked availability", matches: (n) => n === "get-doctor-availability" },
  { phrase: "read patient reviews", matches: (n) => n === "query_doctor_reviews" },
  { phrase: "updated your preferred days", matches: (n) => n === "set_preferred_days" },
  { phrase: "opened the calendar", matches: (n) => n === "show_date_picker" },
  { phrase: "asked you to confirm the cancellation", matches: (n) => n === "cancel_appointment" },
  { phrase: "updated your Google Calendar", matches: (n) => n.startsWith("COMPOSIO_") || n.startsWith("GOOGLECALENDAR_") },
];

/**
 * One sentence summing up a turn's tool calls, e.g. "Found matching doctors,
 * worked out travel times and checked availability". Null when there is
 * nothing worth showing (only hand-offs between assistants).
 */
export function summarizeSteps(toolNames: readonly string[]): string | null {
  const phrases = SUMMARY_STEPS.filter((step) => toolNames.some((name) => step.matches(name))).map((s) => s.phrase);
  const other = toolNames.some((n) => n !== "transfer_to_agent" && n !== "lookup_weather" && !SUMMARY_STEPS.some((s) => s.matches(n)));
  if (!phrases.length) return other ? "Done" : null;
  const sentence = phrases.length === 1 ? phrases[0] : `${phrases.slice(0, -1).join(", ")} and ${phrases[phrases.length - 1]}`;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** Human-friendly label for a tool call made by one of the agents. */
export function describeToolCall(name: string, args: Record<string, unknown> = {}): ActivityLabel {
  switch (name) {
    case "transfer_to_agent":
      return { label: `Handing over to ${agentName(s(args.agent_name))}` };
    case "find-doctors":
      return {
        label: `Searching ${s(args.specialization) ?? "doctors"}${s(args.city) ? ` in ${s(args.city)}` : ""}`,
        source: "Cloud SQL",
      };
    case "get-doctor-details":
      return { label: "Fetching doctor profile", source: "Cloud SQL" };
    case "get-doctor-clinics":
      return { label: "Listing the doctor's clinics", source: "Cloud SQL" };
    case "get-doctor-availability":
      return { label: `Checking ${s(args.day_of_week) ?? ""} time slots`.replace("  ", " "), source: "Cloud SQL" };
    case "get-clinic-location":
      return { label: "Looking up clinic address", source: "Cloud SQL" };
    case "compute_routes":
      return { label: "Calculating distance & travel time", source: "Google Maps" };
    case "search_places":
      return { label: "Searching places", source: "Google Maps" };
    case "lookup_weather":
      return { label: "Checking the weather", source: "Google Maps" };
    case "query_doctor_reviews":
      return { label: "Reading patient reviews", source: "Vertex AI RAG" };
    case "show_date_picker":
      return { label: "Opening the calendar" };
    case "set_preferred_days":
      return { label: "Updating your preferred days" };
    case "cancel_appointment":
      return { label: "Cancelling the appointment", source: "CareConnect" };
    case "COMPOSIO_SEARCH_TOOLS":
      return { label: "Preparing Google Calendar", source: "Google Calendar" };
    case "COMPOSIO_MULTI_EXECUTE_TOOL": {
      const slugs = calendarSlugs(args);
      const label = slugs.some((x) => x.endsWith("PATCH_EVENT") || x.endsWith("UPDATE_EVENT"))
        ? "Moving calendar event"
        : slugs.some((x) => x.endsWith("FIND_EVENT"))
          ? "Finding calendar event"
          : "Creating calendar event";
      return { label, source: "Google Calendar" };
    }
    case "COMPOSIO_MANAGE_CONNECTIONS":
      return { label: "Checking calendar connection", source: "Google Calendar" };
    default:
      if (name.startsWith("COMPOSIO_") || name.startsWith("GOOGLECALENDAR_")) {
        return { label: "Working with Google Calendar", source: "Google Calendar" };
      }
      return { label: name.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase()) };
  }
}
