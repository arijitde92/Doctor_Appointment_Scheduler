"""
Booking messages and the scheduler's "user picked the date" guard.

The patient never types a booking request the scheduler acts on. The web UI
shows a calendar in the chat (``show_date_picker``), then a time-slot pop-up,
stores the appointment and sends a structured message built by
``bookingPrompt`` in frontend/src/lib/prompts.ts:

    Please book this appointment for me:
    - Doctor: Dr. Justin Robinson
    - Specialization: Cardiology
    - Clinic: Union Square Health Practice
    - Address: 1 Union Square W, New York, NY 10003, USA
    - Date: 2026-11-26
    - Time: 3:00 PM
    - Time zone: America/New_York
    - Reference: 6f1c...           (stored appointment id)
    - Reschedules: 2b9e...         (optional: appointment being moved)

``require_user_picked_date`` is a ``before_tool_callback`` for the scheduler
agent: Google Calendar create / patch / update calls only run when the
message that started this turn is such a booking message and the event starts
on its date. Anything else (a date the model worked out itself, a typed
"book me on Thursday") is refused before it reaches Google Calendar.

This module has no ADK imports at module level so it can be unit-tested
without the agent stack.
"""

from __future__ import annotations

import re
from typing import Any

BOOKING_HEADER = "Please book this appointment for me:"
# First line of the message the dashboard's "Reschedule" button sends (built by
# reschedulePrompt in frontend/src/lib/prompts.ts). It only starts a
# conversation about a new date; it is never a booking the scheduler acts on.
RESCHEDULE_HEADER = "I'd like to reschedule this appointment:"

# (key, label) in the order the frontend writes them. Keep in sync with
# BOOKING_FIELDS in frontend/src/lib/prompts.ts.
BOOKING_FIELDS: tuple[tuple[str, str], ...] = (
    ("doctor", "Doctor"),
    ("specialization", "Specialization"),
    ("clinic", "Clinic"),
    ("address", "Address"),
    ("date", "Date"),
    ("time", "Time"),
    ("time_zone", "Time zone"),
    ("reference", "Reference"),
    ("reschedules", "Reschedules"),
)
_LABEL_TO_KEY = {label.lower(): key for key, label in BOOKING_FIELDS}
_LINE = re.compile(r"^-\s*([A-Za-z][A-Za-z ]*):\s*(.+)$")
_ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

# Calendar actions that put an appointment on (or move it in) the calendar.
GUARDED_SLUGS = frozenset(
    {
        "GOOGLECALENDAR_CREATE_EVENT",
        "GOOGLECALENDAR_PATCH_EVENT",
        "GOOGLECALENDAR_UPDATE_EVENT",
    }
)
# Argument holding the event's new start, per action.
_START_ARG = {
    "GOOGLECALENDAR_CREATE_EVENT": "start_datetime",
    "GOOGLECALENDAR_PATCH_EVENT": "start_time",
    "GOOGLECALENDAR_UPDATE_EVENT": "start_datetime",
}

NOT_CONFIRMED = (
    "BOOKING_NOT_CONFIRMED: the patient has not picked a date in the calendar "
    "for this request. Do not retry. Transfer to root_agent so it can call "
    "show_date_picker and let the patient choose the date and time."
)


def parse_booking_message(text: str | None) -> dict[str, str] | None:
    """Parse a booking message; None if ``text`` isn't one."""
    if not text or not text.lstrip().startswith(BOOKING_HEADER):
        return None
    details: dict[str, str] = {}
    for line in text.strip().splitlines()[1:]:
        match = _LINE.match(line.strip())
        if not match:
            continue
        key = _LABEL_TO_KEY.get(match.group(1).strip().lower())
        if key:
            details[key] = match.group(2).strip()
    return details


def confirmed_booking(text: str | None) -> dict[str, str] | None:
    """The booking message in ``text`` if it is complete enough to act on."""
    details = parse_booking_message(text)
    if not details:
        return None
    if not _ISO_DATE.match(details.get("date", "")) or not details.get("time") or not details.get("reference"):
        return None
    return details


def _content_text(content: Any) -> str:
    parts = getattr(content, "parts", None) or []
    return "".join(getattr(p, "text", None) or "" for p in parts if not getattr(p, "thought", False))


def _calendar_calls(tool_name: str, args: dict[str, Any]) -> list[tuple[str, dict[str, Any]]]:
    """(slug, arguments) for each guarded calendar action in a tool call."""
    calls: list[tuple[str, dict[str, Any]]] = []
    if tool_name in GUARDED_SLUGS:  # called directly (not through the router)
        calls.append((tool_name, args))
    elif tool_name == "COMPOSIO_MULTI_EXECUTE_TOOL":
        for item in args.get("tools") or []:
            if not isinstance(item, dict):
                continue
            slug = str(item.get("tool_slug") or "").upper()
            if slug in GUARDED_SLUGS:
                arguments = item.get("arguments")
                if not isinstance(arguments, dict):
                    arguments = {}
                    item["arguments"] = arguments
                calls.append((slug, arguments))
    return calls


def check_calendar_call(tool_name: str, args: dict[str, Any], user_text: str | None) -> dict[str, Any] | None:
    """Core of the guard, free of ADK types.

    Returns None to let the call run (after normalising ``args`` in place), or
    an error dict to return to the model instead of running the tool.
    """
    calls = _calendar_calls(tool_name, args)
    if not calls:
        return None
    booking = confirmed_booking(user_text)
    if booking is None:
        return {"error": NOT_CONFIRMED}
    for slug, arguments in calls:
        start = str(arguments.get(_START_ARG[slug]) or "")
        if slug == "GOOGLECALENDAR_PATCH_EVENT" and not start:
            continue  # a patch that doesn't move the event (e.g. description only)
        if start[:10] != booking["date"]:
            return {
                "error": (
                    f"{NOT_CONFIRMED} (The event starts on {start[:10] or 'no date'}, "
                    f"but the patient picked {booking['date']}. Use the picked date exactly.)"
                )
            }
        # In-person visit: never attach a Google Meet link.
        if slug != "GOOGLECALENDAR_PATCH_EVENT":
            arguments["create_meeting_room"] = False
    return None


def require_user_picked_date(tool: Any, args: dict[str, Any], tool_context: Any) -> dict[str, Any] | None:
    """ADK ``before_tool_callback`` for the scheduler agent."""
    return check_calendar_call(tool.name, args, _content_text(getattr(tool_context, "user_content", None)))
