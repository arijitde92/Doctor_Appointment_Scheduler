"""Unit tests for the root agent's cancel_appointment tool (chat cancellation).

No LLM, toolbox or network needed. Run from the repository root:
    venv\\Scripts\\python -m pytest agents/tests/test_cancel_tool.py -q

Imported from agents/tools directly (not as ``agents.tools``) because importing
the ``agents`` package builds the whole agent tree.
"""

from __future__ import annotations

import asyncio
import sys
from datetime import date
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tools.appointments import tools as cancel_tools  # noqa: E402
from tools.booking_ui.booking_message import RESCHEDULE_HEADER, confirmed_booking  # noqa: E402


class FakeCancelError(Exception):
    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def _context(user_id: str = "patient-1", confirmation=None):
    actions = SimpleNamespace(skip_summarization=False, requested_tool_confirmations={})
    ctx = SimpleNamespace(
        session=SimpleNamespace(user_id=user_id),
        tool_confirmation=confirmation,
        actions=actions,
        function_call_id="adk-c1",
        requested=[],
    )
    ctx.request_confirmation = lambda hint=None, payload=None: ctx.requested.append(hint)
    return ctx


@pytest.fixture
def service(monkeypatch):
    calls: list[tuple] = []
    behaviour = {"raise": None}

    async def fake(user_id, appointment_id, source):
        calls.append((user_id, appointment_id, source))
        if behaviour["raise"]:
            raise behaviour["raise"]
        appointment = SimpleNamespace(
            doctor_name="Thomas Gerber",
            specialization="Orthopedic",
            clinic_name="Praxis Limmatblick",
            appointment_date=date(2026, 12, 19),
            start_time="12:00 PM",
            time_zone="Europe/Zurich",
        )
        return SimpleNamespace(appointment=appointment, calendar_status="removed")

    monkeypatch.setattr(cancel_tools, "_cancel_service", lambda: fake)
    return SimpleNamespace(calls=calls, behaviour=behaviour)


def test_cancels_for_the_session_user_only(service):
    result = asyncio.run(cancel_tools.cancel_appointment(" appt-1 ", _context("patient-1")))
    # The patient comes from the session (set by the app from the login cookie), never from the model.
    assert service.calls == [("patient-1", "appt-1", "chat")]
    assert result["status"] == "cancelled"
    assert result["doctor"] == "Dr. Thomas Gerber"
    assert result["date"] == "2026-12-19"
    assert "removed from the patient's Google Calendar" in result["calendar"]


def test_explains_why_it_could_not_cancel(service):
    service.behaviour["raise"] = FakeCancelError(409, "This appointment has already been cancelled.")
    assert asyncio.run(cancel_tools.cancel_appointment("appt-1", _context())) == {
        "error": "This appointment has already been cancelled."
    }
    service.behaviour["raise"] = RuntimeError("database down")
    assert "technical problem" in asyncio.run(cancel_tools.cancel_appointment("appt-1", _context()))["error"]
    assert asyncio.run(cancel_tools.cancel_appointment("  ", _context()))["error"].startswith("No appointment Reference")


def test_without_the_backend_it_says_so(monkeypatch):
    monkeypatch.setattr(cancel_tools, "_cancel_service", lambda: None)
    assert asyncio.run(cancel_tools.cancel_appointment("appt-1", _context())) == {"error": cancel_tools.NOT_AVAILABLE}


def test_tool_waits_for_the_patients_confirmation(service):
    tool = cancel_tools.cancel_appointment_tool
    assert tool.name == cancel_tools.CANCEL_TOOL_NAME
    declaration = tool._get_declaration()
    assert list(declaration.parameters_json_schema["properties"]) == ["reference"]  # tool_context is hidden from the model

    # No answer yet: ADK asks for confirmation and nothing is cancelled.
    ctx = _context()
    result = asyncio.run(tool.run_async(args={"reference": "appt-1"}, tool_context=ctx))
    assert "requires confirmation" in result["error"]
    assert ctx.requested and service.calls == []

    # The patient clicked "Keep appointment".
    rejected = asyncio.run(
        tool.run_async(args={"reference": "appt-1"}, tool_context=_context(confirmation=SimpleNamespace(confirmed=False)))
    )
    assert rejected == {"error": "This tool call is rejected."}
    assert service.calls == []

    # The patient clicked "Yes, cancel".
    confirmed = asyncio.run(
        tool.run_async(args={"reference": "appt-1"}, tool_context=_context(confirmation=SimpleNamespace(confirmed=True)))
    )
    assert confirmed["status"] == "cancelled"
    assert service.calls == [("patient-1", "appt-1", "chat")]


def test_reschedule_request_is_not_a_booking():
    text = "\n".join(
        [
            RESCHEDULE_HEADER,
            "- Doctor: Dr. Thomas Gerber (doctor_id 12)",
            "- Clinic: Praxis Limmatblick (clinic_id 5)",
            "- Current date: 2026-12-19",
            "- Current time: 12:00 PM (Europe/Zurich)",
            "- Reference: appt-1",
        ]
    )
    assert confirmed_booking(text) is None
