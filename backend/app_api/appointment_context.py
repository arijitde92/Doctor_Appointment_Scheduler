"""ADK plugin that tells the root agent the patient's current appointments.

Appointments change outside the conversation: the patient cancels one on the
dashboard, a reschedule in another consultation replaces one, a chat
cancellation frees a slot. Before every root_agent model call this plugin reads
the patient's appointments from the application database and appends them to
the system instruction, so every consultation (old or new) knows:

  * upcoming appointments, with the doctor_id / clinic_id / Reference the agent
    needs to reschedule or cancel them, and
  * appointments cancelled in the last CANCELLED_DAYS days, and how.

The database is the source of truth, so the list overrides anything said
earlier in the conversation. Loaded through ``get_fast_api_app(extra_plugins=
[...])`` in backend/main.py, like the consultation log plugin. Failures are
logged and never break the conversation.
"""

from __future__ import annotations

import logging
from datetime import UTC, date, datetime, timedelta
from typing import Any, Iterable, Optional

from google.adk.agents.callback_context import CallbackContext
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.plugins.base_plugin import BasePlugin
from sqlalchemy import select

from .db import get_engine
from .models import appointment_events, appointments
from .schemas import clinic_today

logger = logging.getLogger("backend.app_api.appointment_context")

AGENTS = frozenset({"root_agent"})
CANCELLED_DAYS = 30
MAX_ITEMS = 10

_CALENDAR_NOTE = {
    "removed": "its Google Calendar event was removed",
    "not_found": "it had no Google Calendar event left to remove",
    "failed": "its Google Calendar event could NOT be removed (the patient should delete it themselves)",
    "not_configured": "its Google Calendar event was not touched",
}
_SOURCE_NOTE = {
    "dashboard": "cancelled by the patient on the dashboard",
    "chat": "cancelled by the patient in a chat",
    "reschedule": "replaced by a rescheduled appointment",
}


def _describe(a: Any) -> str:
    spec = f" ({a.specialization})" if a.specialization else ""
    zone = f" {a.time_zone}" if a.time_zone else ""
    return (
        f"Dr. {a.doctor_name}{spec}, doctor_id {a.doctor_id}, at {a.clinic_name} (clinic_id {a.clinic_id}), "
        f"{a.appointment_date.isoformat()} ({a.appointment_date.strftime('%A')}) {a.start_time}{zone}"
    )


def format_appointment_context(upcoming: Iterable[Any], cancelled: Iterable[Any]) -> str | None:
    """System-instruction section for the patient's appointments; None when there are none.

    ``upcoming``: appointments rows. ``cancelled``: rows with the appointment
    columns plus ``source``, ``calendar_status`` and ``cancelled_at``.
    """
    upcoming = list(upcoming)[:MAX_ITEMS]
    cancelled = list(cancelled)[:MAX_ITEMS]
    if not upcoming and not cancelled:
        return None
    lines = [
        "## The patient's appointments (live from the app)",
        "This list comes from the app's database and is newer than anything said earlier in "
        "this conversation: if they disagree (e.g. an appointment discussed above was cancelled "
        "since), this list is right. The Reference ids are internal: use them for "
        "show_date_picker(reschedule_reference=...) and cancel_appointment(reference=...), "
        "never show them to the patient.",
        "",
        "Upcoming:",
    ]
    if upcoming:
        lines += [f"- {_describe(a)} — {a.status}. Reference: {a.id}" for a in upcoming]
    else:
        lines.append("- none")
    if cancelled:
        lines += ["", f"Cancelled in the last {CANCELLED_DAYS} days (no longer booked; the slot is free again):"]
        for c in cancelled:
            how = _SOURCE_NOTE.get(c.source, "cancelled")
            when = c.cancelled_at.strftime("%Y-%m-%d %H:%M UTC")
            calendar = f"; {_CALENDAR_NOTE[c.calendar_status]}" if c.calendar_status in _CALENDAR_NOTE else ""
            lines.append(f"- {_describe(c)} — {how} on {when}{calendar}.")
        lines.append(
            "A cancelled appointment can't be rescheduled or cancelled again: if the patient "
            "wants that doctor again, help them book a new appointment."
        )
    return "\n".join(lines)


async def load_appointment_context(user_id: str, today: date | None = None) -> str | None:
    """The context section for ``user_id`` (None when they have no relevant appointments)."""
    since = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=CANCELLED_DAYS)
    # Coarse filter in SQL (one day of slack for time zones), exact per-clinic check below.
    earliest = (today or date.today()) - timedelta(days=1)
    async with get_engine().connect() as conn:
        active = (
            await conn.execute(
                select(appointments)
                .where(
                    appointments.c.user_id == user_id,
                    appointments.c.status.in_(("pending", "confirmed")),
                    appointments.c.appointment_date >= earliest,
                )
                .order_by(appointments.c.appointment_date, appointments.c.slot_index)
            )
        ).all()
        cancelled = (
            await conn.execute(
                select(
                    appointments,
                    appointment_events.c.source,
                    appointment_events.c.calendar_status,
                    appointment_events.c.created_at.label("cancelled_at"),
                )
                .join(appointment_events, appointment_events.c.appointment_id == appointments.c.id)
                .where(
                    appointment_events.c.user_id == user_id,
                    appointment_events.c.kind == "cancelled",
                    appointment_events.c.created_at >= since,
                )
                .order_by(appointment_events.c.created_at.desc())
            )
        ).all()
    upcoming = [a for a in active if a.appointment_date >= clinic_today(a.time_zone)]
    return format_appointment_context(upcoming, cancelled)


class AppointmentContextPlugin(BasePlugin):
    def __init__(self, name: str = "appointment_context") -> None:
        super().__init__(name=name)

    async def before_model_callback(
        self, *, callback_context: CallbackContext, llm_request: LlmRequest
    ) -> Optional[LlmResponse]:
        if callback_context.agent_name not in AGENTS:
            return None
        try:
            text = await load_appointment_context(callback_context.session.user_id)
        except Exception:  # never let this break a consultation
            logger.exception("Could not load appointments for the agent context")
            return None
        if text:
            llm_request.append_instructions([text])
        return None


appointment_context_plugin = AppointmentContextPlugin()
