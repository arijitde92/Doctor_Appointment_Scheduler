"""Cancel an appointment — deterministic Python shared by the dashboard and the chat.

Used by ``POST /app-api/appointments/{id}/cancel`` (dashboard button) and by the
root agent's ``cancel_appointment`` tool (agents/tools/appointments), which ADK
only runs after the patient confirmed in the app's pop-up. Nothing here goes
through an LLM.

Steps
  1. In one committed transaction: check the appointment belongs to the user
     and can still be cancelled, set status "cancelled", release its slot
     (slot_lock = NULL, so it can be booked again at once) and record an
     ``appointment_events`` row.
  2. After the commit: delete the Google Calendar event (calendar_sync) and
     store the outcome on the event row. A calendar failure never undoes the
     cancellation.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal

import anyio
from sqlalchemy import insert, select, update

from . import calendar_sync
from .db import get_engine
from .models import appointment_events, appointments
from .schemas import clinic_today

logger = logging.getLogger("backend.app_api.cancellation")

CancelSource = Literal["dashboard", "chat"]
CALENDAR_TIMEOUT_S = 20.0


class CancelError(Exception):
    """The appointment can't be cancelled; ``status_code`` is the HTTP status to use."""

    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message


@dataclass
class CancelOutcome:
    appointment: Any  # the appointments row after the update
    calendar_status: calendar_sync.CalendarStatus


def _utcnow() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


async def _remove_from_calendar(appointment_id: str, calendar_link: str | None) -> calendar_sync.CalendarStatus:
    """Delete the Google Calendar event in a worker thread (the Composio SDK is blocking), with a time limit."""
    try:
        with anyio.move_on_after(CALENDAR_TIMEOUT_S):
            return await anyio.to_thread.run_sync(
                calendar_sync.remove_calendar_event, appointment_id, calendar_link, abandon_on_cancel=True
            )
        logger.warning("Removing the calendar event of appointment %s timed out", appointment_id)
    except Exception:  # the cancellation is already committed; never fail it here
        logger.exception("Removing the calendar event of appointment %s failed", appointment_id)
    return "failed"


async def cancel_appointment(user_id: str, appointment_id: str, source: CancelSource) -> CancelOutcome:
    """Cancel the user's appointment. Raises CancelError (404 / 409) when it can't be cancelled."""
    async with get_engine().begin() as conn:
        row = (
            await conn.execute(
                select(appointments).where(appointments.c.id == appointment_id, appointments.c.user_id == user_id)
            )
        ).first()
        if row is None:
            raise CancelError(404, "Appointment not found.")
        if row.status == "cancelled":
            raise CancelError(409, "This appointment has already been cancelled.")
        if row.status == "failed":
            raise CancelError(409, "This booking was never completed, so there is nothing to cancel.")
        if row.appointment_date < clinic_today(row.time_zone):
            raise CancelError(409, "This appointment is in the past and can't be cancelled.")
        now = _utcnow()
        await conn.execute(
            update(appointments)
            .where(appointments.c.id == appointment_id)
            .values(status="cancelled", slot_lock=None, updated_at=now)
        )
        event_id = (
            await conn.execute(
                insert(appointment_events).values(
                    appointment_id=appointment_id,
                    user_id=user_id,
                    kind="cancelled",
                    source=source,
                    calendar_status=None,
                    created_at=now,
                )
            )
        ).inserted_primary_key[0]

    calendar_status = await _remove_from_calendar(appointment_id, row.calendar_link)

    async with get_engine().begin() as conn:
        await conn.execute(
            update(appointment_events).where(appointment_events.c.id == event_id).values(calendar_status=calendar_status)
        )
        if calendar_status in ("removed", "not_found"):
            await conn.execute(update(appointments).where(appointments.c.id == appointment_id).values(calendar_link=None))
        updated = (await conn.execute(select(appointments).where(appointments.c.id == appointment_id))).one()
    logger.info("Appointment %s cancelled from %s (calendar: %s)", appointment_id, source, calendar_status)
    return CancelOutcome(appointment=updated, calendar_status=calendar_status)
