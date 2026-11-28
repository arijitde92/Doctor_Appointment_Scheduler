"""Cancelling appointments (dashboard route, shared service), calendar removal and the agent context."""

from __future__ import annotations

import base64
from datetime import date, timedelta
from types import SimpleNamespace

import pytest
from google.adk.models.llm_request import LlmRequest
from google.genai import types
from sqlalchemy import select, update

from backend.app_api import calendar_sync, db
from backend.app_api.appointment_context import AppointmentContextPlugin, format_appointment_context, load_appointment_context
from backend.app_api.cancellation import CancelError, cancel_appointment
from backend.app_api.models import appointment_events, appointments

from .test_app_api import appointment

LINK = "https://www.google.com/calendar/event?eid=" + base64.urlsafe_b64encode(b"s3ofvs8tqn76fvahb8uakkrm7g patient@m").decode().rstrip("=")


@pytest.fixture
def calendar(monkeypatch):
    """Record calendar removals instead of calling Composio."""
    calls: list[tuple[str, str | None]] = []
    result = {"status": "removed"}

    def fake(appointment_id, calendar_link, client=None):
        calls.append((appointment_id, calendar_link))
        if result["status"] == "raise":
            raise RuntimeError("boom")
        return result["status"]

    monkeypatch.setattr(calendar_sync, "remove_calendar_event", fake)
    return SimpleNamespace(calls=calls, result=result)


async def _book(client, user_id, **overrides):
    res = await client.post("/app-api/appointments", json=appointment(**overrides), headers={"X-User-Id": user_id})
    assert res.status_code == 201, res.text
    appt = res.json()
    confirmed = await client.patch(
        f"/app-api/appointments/{appt['id']}",
        json={"status": "confirmed", "calendarLink": LINK},
        headers={"X-User-Id": user_id},
    )
    assert confirmed.status_code == 200, confirmed.text
    return confirmed.json()


async def _events(appointment_id):
    async with db.get_engine().connect() as conn:
        return (await conn.execute(select(appointment_events).where(appointment_events.c.appointment_id == appointment_id))).all()


# ── Dashboard route ─────────────────────────────────────────────────────────


async def test_cancel_frees_slot_records_event_and_removes_calendar_event(client, register, calendar):
    a = (await register())["user"]["id"]
    b = (await register(email="b@example.com"))["user"]["id"]
    appt = await _book(client, a)

    res = await client.post(f"/app-api/appointments/{appt['id']}/cancel", headers={"X-User-Id": a})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["calendarStatus"] == "removed"
    assert body["appointment"]["status"] == "cancelled"
    assert body["appointment"]["calendarLink"] is None  # the event is gone
    assert calendar.calls == [(appt["id"], LINK)]

    [event] = await _events(appt["id"])
    assert (event.kind, event.source, event.calendar_status, event.user_id) == ("cancelled", "dashboard", "removed", a)

    # The slot is free again: no longer reported as taken, and another patient can book it.
    slots = await client.get(
        "/app-api/appointments/booked-slots",
        params={"doctorId": 7, "clinicId": 3, "date": appt["appointmentDate"]},
        headers={"X-User-Id": b},
    )
    assert slots.json() == []
    assert (await client.post("/app-api/appointments", json=appointment(), headers={"X-User-Id": b})).status_code == 201


async def test_cancel_is_scoped_to_the_owner(client, register, calendar):
    a = (await register())["user"]["id"]
    b = (await register(email="b@example.com"))["user"]["id"]
    appt = await _book(client, a)
    res = await client.post(f"/app-api/appointments/{appt['id']}/cancel", headers={"X-User-Id": b})
    assert res.status_code == 404
    assert calendar.calls == []
    mine = (await client.get("/app-api/appointments", headers={"X-User-Id": a})).json()
    assert mine[0]["status"] == "confirmed"


async def test_cancel_twice_or_failed_booking_is_a_conflict(client, register, calendar):
    a = (await register())["user"]["id"]
    appt = await _book(client, a)
    assert (await client.post(f"/app-api/appointments/{appt['id']}/cancel", headers={"X-User-Id": a})).status_code == 200
    again = await client.post(f"/app-api/appointments/{appt['id']}/cancel", headers={"X-User-Id": a})
    assert again.status_code == 409
    assert "already been cancelled" in again.json()["detail"]

    failed = (await client.post("/app-api/appointments", json=appointment(slotIndex=4), headers={"X-User-Id": a})).json()
    await client.patch(f"/app-api/appointments/{failed['id']}", json={"status": "failed"}, headers={"X-User-Id": a})
    assert (await client.post(f"/app-api/appointments/{failed['id']}/cancel", headers={"X-User-Id": a})).status_code == 409
    assert len(calendar.calls) == 1


async def test_past_appointment_cannot_be_cancelled(client, register, calendar):
    a = (await register())["user"]["id"]
    appt = await _book(client, a)
    async with db.get_engine().begin() as conn:
        await conn.execute(
            update(appointments)
            .where(appointments.c.id == appt["id"])
            .values(appointment_date=date.today() - timedelta(days=2))
        )
    res = await client.post(f"/app-api/appointments/{appt['id']}/cancel", headers={"X-User-Id": a})
    assert res.status_code == 409
    assert "past" in res.json()["detail"]


@pytest.mark.parametrize("outcome", ["failed", "raise", "not_configured"])
async def test_calendar_problems_never_undo_the_cancellation(client, register, calendar, outcome):
    a = (await register())["user"]["id"]
    appt = await _book(client, a)
    calendar.result["status"] = outcome  # "raise": even an unexpected exception must not undo it
    res =await client.post(f"/app-api/appointments/{appt['id']}/cancel", headers={"X-User-Id": a})
    assert res.status_code == 200
    body = res.json()
    assert body["appointment"]["status"] == "cancelled"
    expected = "failed" if outcome == "raise" else outcome
    assert body["calendarStatus"] == expected
    # The link is kept when the event may still exist, so the patient can find it.
    assert body["appointment"]["calendarLink"] == LINK
    [event] = await _events(appt["id"])
    assert event.calendar_status == expected


async def test_reschedule_release_is_recorded_without_touching_the_calendar(client, register, calendar):
    a = (await register())["user"]["id"]
    appt = await _book(client, a)
    res = await client.patch(f"/app-api/appointments/{appt['id']}", json={"status": "cancelled"}, headers={"X-User-Id": a})
    assert res.status_code == 200
    assert calendar.calls == []
    [event] = await _events(appt["id"])
    assert (event.source, event.calendar_status) == ("reschedule", None)
    # Patching it again doesn't add another event.
    await client.patch(f"/app-api/appointments/{appt['id']}", json={"status": "cancelled"}, headers={"X-User-Id": a})
    assert len(await _events(appt["id"])) == 1


# ── Shared service (used by the chat tool) ──────────────────────────────────


async def test_service_records_the_chat_as_source(client, register, calendar):
    a = (await register())["user"]["id"]
    appt = await _book(client, a)
    outcome = await cancel_appointment(a, appt["id"], source="chat")
    assert outcome.appointment.status == "cancelled"
    assert outcome.calendar_status == "removed"
    [event] = await _events(appt["id"])
    assert event.source == "chat"

    with pytest.raises(CancelError) as err:
        await cancel_appointment(a, "00000000-0000-4000-8000-000000000000", source="chat")
    assert err.value.status_code == 404


# ── Calendar removal (Composio, no LLM) ─────────────────────────────────────


def test_event_id_from_link():
    assert calendar_sync.event_id_from_link(LINK) == "s3ofvs8tqn76fvahb8uakkrm7g"
    assert calendar_sync.event_id_from_link(None) is None
    assert calendar_sync.event_id_from_link("https://www.google.com/calendar/event?eid=x") is None
    assert calendar_sync.event_id_from_link("https://example.com/no-eid") is None
    assert calendar_sync.event_id_from_link("https://www.google.com/calendar/event?eid=%%%") is None


class FakeComposio:
    def __init__(self, find=None, delete=None):
        self.calls: list[tuple[str, dict]] = []
        self.find = find or {"successful": True, "data": {"event_data": {"event_data": []}}}
        self.delete = delete or {"successful": True, "data": {}}
        self.tools = self

    def execute(self, slug, arguments, *, user_id=None, dangerously_skip_version_check=None):
        assert user_id == "composio-user"
        assert dangerously_skip_version_check is True
        self.calls.append((slug, arguments))
        if isinstance(self.delete, Exception) and slug == calendar_sync.DELETE_EVENT:
            raise self.delete
        return self.find if slug == calendar_sync.FIND_EVENT else self.delete


@pytest.fixture
def composio_env(monkeypatch):
    monkeypatch.setenv("COMPOSIO_API_KEY", "key")
    monkeypatch.setenv("COMPOSIO_USER_ID", "composio-user")


def test_remove_uses_the_event_id_from_the_link(composio_env):
    fake = FakeComposio()
    assert calendar_sync.remove_calendar_event("appt-1", LINK, client=fake) == "removed"
    assert fake.calls == [(calendar_sync.DELETE_EVENT, {"calendar_id": "primary", "event_id": "s3ofvs8tqn76fvahb8uakkrm7g"})]


def test_remove_falls_back_to_finding_the_event_by_reference(composio_env):
    events = [
        {"id": "other", "description": "Reference: someone-else", "start": {}},
        {"id": "evt42", "description": "Doctor: Dr. X\nReference: appt-1\nBooked via CareConnect", "start": {}},
    ]
    fake = FakeComposio(find={"successful": True, "data": {"event_data": {"event_data": events}}})
    assert calendar_sync.remove_calendar_event("appt-1", None, client=fake) == "removed"
    assert fake.calls[0] == (calendar_sync.FIND_EVENT, {"calendar_id": "primary", "query": "appt-1"})
    assert fake.calls[1] == (calendar_sync.DELETE_EVENT, {"calendar_id": "primary", "event_id": "evt42"})


def test_remove_reports_not_found_and_failures(composio_env):
    # No event mentions the appointment: nothing is deleted.
    fake = FakeComposio(find={"successful": True, "data": {"items": [{"id": "x", "description": "unrelated", "start": {}}]}})
    assert calendar_sync.remove_calendar_event("appt-1", None, client=fake) == "not_found"
    assert [slug for slug, _ in fake.calls] == [calendar_sync.FIND_EVENT]
    # Already deleted in Google Calendar.
    gone = FakeComposio(delete={"successful": False, "error": "HttpError 410: Resource has been deleted"})
    assert calendar_sync.remove_calendar_event("appt-1", LINK, client=gone) == "not_found"
    # Other errors / exceptions.
    assert calendar_sync.remove_calendar_event("appt-1", LINK, client=FakeComposio(delete={"successful": False, "error": "quota"})) == "failed"
    assert calendar_sync.remove_calendar_event("appt-1", LINK, client=FakeComposio(delete=RuntimeError("network"))) == "failed"


def test_remove_without_composio_settings(monkeypatch):
    monkeypatch.delenv("COMPOSIO_API_KEY", raising=False)
    monkeypatch.delenv("COMPOSIO_USER_ID", raising=False)
    assert calendar_sync.remove_calendar_event("appt-1", LINK) == "not_configured"


# ── What the root agent is told ─────────────────────────────────────────────


async def test_agent_context_lists_upcoming_and_cancelled_appointments(client, register, calendar):
    a = (await register())["user"]["id"]
    b = (await register(email="b@example.com"))["user"]["id"]
    keep = await _book(client, a, slotIndex=1, startTime="11:00 AM", endTime="12:00 PM", timeZone="Europe/Zurich")
    gone = await _book(client, a, slotIndex=5, startTime="3:00 PM", endTime="4:00 PM")
    await _book(client, b, slotIndex=6, startTime="4:00 PM", endTime="5:00 PM", doctorName="Other Doctor")
    await client.post(f"/app-api/appointments/{gone['id']}/cancel", headers={"X-User-Id": a})

    text = await load_appointment_context(a)
    upcoming, cancelled = text.split("Cancelled in the last")
    assert f"Reference: {keep['id']}" in upcoming
    assert "doctor_id 7" in upcoming and "clinic_id 3" in upcoming and "11:00 AM Europe/Zurich" in upcoming
    assert gone["id"] not in text  # cancelled ones carry no Reference to act on
    assert "3:00 PM" in cancelled and "cancelled by the patient on the dashboard" in cancelled
    assert "Google Calendar event was removed" in cancelled
    assert "Other Doctor" not in text  # only this patient's appointments
    assert await load_appointment_context("nobody") is None


def test_format_context_without_upcoming():
    row = SimpleNamespace(
        id="x",
        doctor_name="Isabelle Meyer",
        specialization=None,
        doctor_id=9,
        clinic_name="Seefeld",
        clinic_id=4,
        appointment_date=date(2026, 12, 20),
        start_time="4:00 PM",
        time_zone=None,
        source="chat",
        calendar_status="failed",
        cancelled_at=__import__("datetime").datetime(2026, 11, 28, 15, 40),
    )
    text = format_appointment_context([], [row])
    assert "Upcoming:\n- none" in text
    assert "cancelled by the patient in a chat on 2026-11-28 15:40 UTC" in text
    assert "could NOT be removed" in text
    assert format_appointment_context([], []) is None


async def test_plugin_adds_the_context_to_root_agent_requests_only(client, register, calendar):
    a = (await register())["user"]["id"]
    await _book(client, a)
    plugin = AppointmentContextPlugin()

    def ctx(agent):
        return SimpleNamespace(agent_name=agent, session=SimpleNamespace(user_id=a))

    root = LlmRequest(config=types.GenerateContentConfig(system_instruction="Base instruction."))
    assert await plugin.before_model_callback(callback_context=ctx("root_agent"), llm_request=root) is None
    assert "The patient's appointments" in str(root.config.system_instruction)
    assert "Base instruction." in str(root.config.system_instruction)

    sub = LlmRequest(config=types.GenerateContentConfig(system_instruction="Matcher."))
    await plugin.before_model_callback(callback_context=ctx("doctor_matcher"), llm_request=sub)
    assert sub.config.system_instruction == "Matcher."


async def test_plugin_survives_database_errors(monkeypatch):
    from backend.app_api import appointment_context

    async def broken(_user_id):
        raise RuntimeError("db down")

    monkeypatch.setattr(appointment_context, "load_appointment_context", broken)
    request = LlmRequest(config=types.GenerateContentConfig(system_instruction="Base."))
    ctx = SimpleNamespace(agent_name="root_agent", session=SimpleNamespace(user_id="u"))
    assert await AppointmentContextPlugin().before_model_callback(callback_context=ctx, llm_request=request) is None
    assert request.config.system_instruction == "Base."
