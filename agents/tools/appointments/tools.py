"""
Appointment tools that change the patient's stored appointments.

``cancel_appointment`` lets the root agent cancel an appointment from the chat.
It does not cancel anything itself: it calls the same deterministic Python
function the dashboard's Cancel button uses
(backend/app_api/cancellation.py: frees the slot, records the cancellation,
deletes the Google Calendar event).

Safety
  * Wrapped with ``require_confirmation=True``: ADK pauses the run and emits an
    ``adk_request_confirmation`` call. The web app shows a confirmation pop-up
    and only the patient's "Yes, cancel" (a function response with
    ``confirmed: true``) lets the function run.
  * The patient is ``tool_context.session.user_id``, which the app's server
    sets from the login cookie; the model only chooses WHICH of that patient's
    appointments, and the cancellation checks the appointment is theirs.
"""

from __future__ import annotations

import logging
from typing import Any, Awaitable, Callable

from google.adk.tools.function_tool import FunctionTool
from google.adk.tools.tool_context import ToolContext

logger = logging.getLogger(__name__)

CANCEL_TOOL_NAME = "cancel_appointment"

NOT_AVAILABLE = "Cancelling appointments is only available in the CareConnect app."

_CALENDAR_MESSAGE = {
    "removed": "The event was removed from the patient's Google Calendar.",
    "not_found": "There was no Google Calendar event left to remove.",
    "failed": (
        "The Google Calendar event could NOT be removed: tell the patient to delete it "
        "from their Google Calendar themselves."
    ),
    "not_configured": "The Google Calendar event was not changed.",
}


def _cancel_service() -> Callable[..., Awaitable[Any]] | None:
    """The backend's cancel function, or None when running without the backend (e.g. ``adk web``)."""
    try:
        from backend.app_api.cancellation import cancel_appointment as service
    except ImportError:
        return None
    return service


async def cancel_appointment(reference: str, tool_context: ToolContext) -> dict:
    """Cancels one of the patient's upcoming appointments.

    Only call this when the patient asks to cancel an appointment (not to
    reschedule one). Take the Reference from "The patient's appointments"
    list. The app first asks the patient to confirm in a pop-up; the
    appointment is only cancelled if they confirm.

    Args:
        reference: The Reference (appointment id) of the appointment to cancel.

    Returns:
        status "cancelled" with the appointment's details and what happened to
        its Google Calendar event, or an error to explain to the patient.
    """
    reference = (reference or "").strip()
    if not reference:
        return {"error": "No appointment Reference given. Ask the patient which appointment to cancel."}
    service = _cancel_service()
    if service is None:
        return {"error": NOT_AVAILABLE}
    try:
        outcome = await service(tool_context.session.user_id, reference, source="chat")
    except Exception as err:  # CancelError carries a patient-friendly message
        message = getattr(err, "message", None)
        if not isinstance(message, str):
            logger.exception("cancel_appointment failed for %s", reference)
            message = "The appointment could not be cancelled because of a technical problem. Please try again."
        return {"error": message}
    a = outcome.appointment
    return {
        "status": "cancelled",
        "doctor": f"Dr. {a.doctor_name}",
        "specialization": a.specialization,
        "clinic": a.clinic_name,
        "date": a.appointment_date.isoformat(),
        "time": a.start_time,
        "time_zone": a.time_zone,
        "calendar": _CALENDAR_MESSAGE.get(outcome.calendar_status, ""),
        "next": "Tell the patient the appointment is cancelled and the slot has been released.",
    }


# The pop-up in the app is the confirmation step; the function never runs without it.
cancel_appointment_tool = FunctionTool(cancel_appointment, require_confirmation=True)
