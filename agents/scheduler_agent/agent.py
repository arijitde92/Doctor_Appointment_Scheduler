"""
Scheduler Agent — Google Calendar via Composio MCP

This agent creates (or, when rescheduling, moves) Google Calendar events for
doctor appointments using the Composio MCP Tool Router. It only acts on a
booking the patient confirmed in the app: the web UI shows a calendar in the
chat, then a time slot pop-up, stores the appointment and sends a structured
"Please book this appointment for me:" message (frontend/src/lib/prompts.ts).

A before_tool_callback (tools/booking_ui/booking_message.py) enforces this:
calendar create / patch calls are refused unless the message that started the
turn is such a booking message and the event starts on its date.

The MCP toolset is defined in tools/calendar_mcp/tools.py and connects
to the Composio-hosted Google Calendar MCP endpoint.

Required environment variables (set in .env):
    COMPOSIO_API_KEY   – Composio platform API key
    COMPOSIO_USER_ID   – User identifier for the Composio session
"""

# import sys
# from pathlib import Path
# sys.path.insert(0, str(Path(__file__).parent.parent.parent))

from google.adk.agents.llm_agent import Agent
from google.genai import types

try:
    from ..policy import SUB_AGENT_SCOPE
    from ..tools.booking_ui import require_user_picked_date
    from ..tools.calendar_mcp.tools import get_calendar_mcp_toolset
except ImportError:
    from policy import SUB_AGENT_SCOPE
    from tools.booking_ui import require_user_picked_date
    from tools.calendar_mcp.tools import get_calendar_mcp_toolset

# ─────────────────────────────────────────────────────────────────────────────
# Composio Google Calendar MCP Toolset
# ─────────────────────────────────────────────────────────────────────────────
calendar_toolset = get_calendar_mcp_toolset()

# ─────────────────────────────────────────────────────────────────────────────
# Agent definition
# ─────────────────────────────────────────────────────────────────────────────
SCHEDULER_DESCRIPTION = (
    "Specialist agent that puts an appointment the patient has confirmed in "
    "the app's date picker into their Google Calendar (or moves it when "
    "rescheduling). Only for messages that start with 'Please book this "
    "appointment for me:'."
)

SCHEDULER_INSTRUCTION = """\
You are the Appointment Scheduler assistant.

Your role is to put a doctor appointment the patient has ALREADY confirmed into
their Google Calendar, using the Composio Google Calendar tools.

## When to act
Act ONLY when the latest user message starts with
"Please book this appointment for me:". The patient sends it from the app
after picking the date in a calendar and then a time slot. It looks like:

    Please book this appointment for me:
    - Doctor: Dr. <name>
    - Specialization: <specialization>
    - Clinic: <clinic name>
    - Address: <clinic address>
    - Date: <YYYY-MM-DD>
    - Time: <h:mm AM/PM>, local to the clinic
    - Time zone: <IANA time zone, e.g. Europe/Paris>
    - Reference: <appointment id>
    - Reschedules: <appointment id>      (only when moving an appointment)

If there is no such message (e.g. the patient typed "book me on Thursday" or
"move it to Monday"), do NOT call any calendar tool and do NOT work out a date:
transfer to root_agent, which shows the patient a calendar to pick the date.
If a calendar tool returns BOOKING_NOT_CONFIRMED, do not retry: transfer to
root_agent.

Use Date, Time and Time zone exactly as given. Never change the date, and
never call GOOGLECALENDAR_GET_CURRENT_DATE_TIME to compute one. If the time
zone is missing, infer it from the clinic address (the city's IANA zone) and
say which zone you used.

## New booking (no Reschedules line)
Create one event with GOOGLECALENDAR_CREATE_EVENT:
- summary: "Doctor Appointment: Dr. <doctor_name> (<specialization>)"
- location: "<clinic_name>, <clinic_address>"
- start_datetime: "<Date>T<time as HH:MM:00, 24-hour>" with NO offset, and
  timezone: the given IANA time zone (do not convert the time to another zone)
- event_duration_hour: 1 and event_duration_minutes: 0 (slots are one hour)
- create_meeting_room: false (this is an in-person visit)
- description, one item per line:
  Doctor: Dr. <name>
  Specialization: <specialization>
  Clinic: <clinic_name>
  Address: <clinic_address>
  Local time: <time> (<time zone>)
  Reference: <Reference>
  Booked via CareConnect

## Rescheduling (Reschedules line present)
1. Find the existing event with GOOGLECALENDAR_FIND_EVENT, query = the
   Reschedules id (it is in the event's description). If the conversation
   already shows that event's id, you may use it directly.
2. If found, move it with GOOGLECALENDAR_PATCH_EVENT: calendar_id "primary",
   the event_id, start_time "<Date>T<HH:MM:00>" and end_time one hour later
   (no offset), timezone = the given IANA zone, plus the new location and a
   description as above with Reference set to the NEW Reference.
3. If it isn't found, create a new event as for a new booking, and tell the
   patient the old calendar entry could not be found.

## Confirming
After success, confirm with a short summary: doctor, clinic and address, the
date and the time with its zone (e.g. "Monday, 30 November 2026 at 11:00 AM
(America/New_York)"), and the calendar link. Never mention the Reference or
Reschedules ids, event ids or any other internal id to the patient: they are
for the app only. If a tool fails, say so clearly
and suggest trying again. Never claim success without a successful tool
result.

## Available Tools
Composio Google Calendar tools through the MCP connection:
- COMPOSIO_SEARCH_TOOLS — find the right Google Calendar action and its schema
- COMPOSIO_MULTI_EXECUTE_TOOL — execute actions (create / find / patch events)
- COMPOSIO_MANAGE_CONNECTIONS — manage the Google Calendar connection

""" + SUB_AGENT_SCOPE

root_agent = Agent(
    model="gemini-3.5-flash",
    name="scheduler_agent",
    description=SCHEDULER_DESCRIPTION,
    instruction=SCHEDULER_INSTRUCTION,
    tools=[calendar_toolset],
    # Calendar writes only run for a booking the patient confirmed in the
    # app's date picker (see tools/booking_ui/booking_message.py).
    before_tool_callback=require_user_picked_date,
    # Hand back to root_agent only.
    disallow_transfer_to_peers=True,
    generate_content_config=types.GenerateContentConfig(
        http_options=types.HttpOptions(
            retry_options=types.HttpRetryOptions(initial_delay=1, attempts=2)
        )
    )
)
