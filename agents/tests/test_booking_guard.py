"""Unit tests for the booking message parser and the scheduler's date guard.

No LLM, toolbox or network needed. Run from the repository root:
    venv\\Scripts\\python -m pytest agents/tests/test_booking_guard.py -q

The module is imported from agents/tools directly (not as ``agents.tools``)
because importing the ``agents`` package builds the whole agent tree.
"""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tools.booking_ui.booking_message import (  # noqa: E402
    BOOKING_HEADER,
    check_calendar_call,
    confirmed_booking,
    parse_booking_message,
    require_user_picked_date,
)
from tools.booking_ui.tools import set_preferred_days, show_date_picker  # noqa: E402

# Exactly what frontend/src/lib/prompts.ts bookingPrompt() produces.
BOOKING = "\n".join(
    [
        BOOKING_HEADER,
        "- Doctor: Dr. Justin Robinson",
        "- Specialization: Cardiology",
        "- Clinic: Union Square Health Practice",
        "- Address: 1 Union Square W, New York, NY 10003, USA",
        "- Date: 2026-11-26",
        "- Time: 3:00 PM",
        "- Time zone: America/New_York",
        "- Reference: 6f1c2d3e-0000-4000-8000-000000000001",
    ]
)
RESCHEDULE = BOOKING.replace("2026-11-26", "2026-11-30").replace("3:00 PM", "11:00 AM") + (
    "\n- Reschedules: 6f1c2d3e-0000-4000-8000-000000000000"
)


def create_call(start: str = "2026-11-26T15:00:00", **extra) -> dict:
    return {
        "session_id": "s",
        "tools": [
            {
                "tool_slug": "GOOGLECALENDAR_CREATE_EVENT",
                "arguments": {"start_datetime": start, "timezone": "America/New_York", **extra},
            }
        ],
    }


def patch_call(start: str | None = "2026-11-30T11:00:00") -> dict:
    arguments = {"calendar_id": "primary", "event_id": "abc"}
    if start:
        arguments["start_time"] = start
    return {"tools": [{"tool_slug": "GOOGLECALENDAR_PATCH_EVENT", "arguments": arguments}]}


# ── Parser ───────────────────────────────────────────────────────────────────


def test_parses_the_frontend_booking_message():
    details = parse_booking_message(BOOKING)
    assert details == {
        "doctor": "Dr. Justin Robinson",
        "specialization": "Cardiology",
        "clinic": "Union Square Health Practice",
        "address": "1 Union Square W, New York, NY 10003, USA",
        "date": "2026-11-26",
        "time": "3:00 PM",
        "time_zone": "America/New_York",
        "reference": "6f1c2d3e-0000-4000-8000-000000000001",
    }
    assert parse_booking_message(RESCHEDULE)["reschedules"].endswith("0000")


def test_free_text_is_not_a_booking():
    assert parse_booking_message("I want to visit Dr. Justin Robinson on Thursday 3:00PM") is None
    assert parse_booking_message(None) is None
    assert confirmed_booking("I want to reschedule the appointment to Monday 4:00PM on November 30") is None


def test_booking_needs_iso_date_time_and_reference():
    assert confirmed_booking(BOOKING) is not None
    assert confirmed_booking(BOOKING.replace("2026-11-26", "Thursday")) is None
    assert confirmed_booking("\n".join(l for l in BOOKING.splitlines() if "Reference" not in l)) is None


# ── Guard ────────────────────────────────────────────────────────────────────


def test_blocks_create_without_a_booking_message():
    """The transcript: the scheduler computed 'next Thursday' itself."""
    result = check_calendar_call(
        "COMPOSIO_MULTI_EXECUTE_TOOL", create_call(), "I want to visit Dr. Justin Robinson on Thursday 3:00PM to 4:00PM"
    )
    assert result and result["error"].startswith("BOOKING_NOT_CONFIRMED")


def test_blocks_patch_without_a_booking_message():
    """The transcript: reschedule typed in chat went straight to PATCH_EVENT."""
    result = check_calendar_call(
        "COMPOSIO_MULTI_EXECUTE_TOOL", patch_call(), "I want to reschedule the appointment to Monday 4:00PM on November 30"
    )
    assert result and "BOOKING_NOT_CONFIRMED" in result["error"]


def test_blocks_a_date_other_than_the_picked_one():
    result = check_calendar_call("COMPOSIO_MULTI_EXECUTE_TOOL", create_call("2026-11-27T15:00:00"), BOOKING)
    assert result and "2026-11-26" in result["error"]


def test_allows_a_confirmed_create_and_drops_the_meet_link():
    args = create_call(create_meeting_room=True)
    assert check_calendar_call("COMPOSIO_MULTI_EXECUTE_TOOL", args, BOOKING) is None
    assert args["tools"][0]["arguments"]["create_meeting_room"] is False


def test_allows_a_confirmed_reschedule_patch():
    assert check_calendar_call("COMPOSIO_MULTI_EXECUTE_TOOL", patch_call(), RESCHEDULE) is None
    assert check_calendar_call("COMPOSIO_MULTI_EXECUTE_TOOL", patch_call(start=None), RESCHEDULE) is None
    assert check_calendar_call("COMPOSIO_MULTI_EXECUTE_TOOL", patch_call("2026-12-01T11:00:00"), RESCHEDULE)


def test_ignores_other_tools_and_read_only_actions():
    find = {"tools": [{"tool_slug": "GOOGLECALENDAR_FIND_EVENT", "arguments": {"query": "x"}}]}
    assert check_calendar_call("COMPOSIO_MULTI_EXECUTE_TOOL", find, "hello") is None
    assert check_calendar_call("COMPOSIO_SEARCH_TOOLS", {"queries": []}, "hello") is None
    assert check_calendar_call("find-doctors", {"city": "New York"}, "hello") is None


def test_adk_callback_reads_the_invocations_user_message():
    tool = SimpleNamespace(name="COMPOSIO_MULTI_EXECUTE_TOOL")

    def ctx(text: str):
        return SimpleNamespace(user_content=SimpleNamespace(parts=[SimpleNamespace(text=text, thought=False)]))

    assert require_user_picked_date(tool, create_call(), ctx(BOOKING)) is None
    assert require_user_picked_date(tool, create_call(), ctx("book it for Thursday"))["error"]
    assert require_user_picked_date(tool, create_call(), SimpleNamespace(user_content=None))["error"]


# ── UI tool ──────────────────────────────────────────────────────────────────


def test_show_date_picker_normalises_hints():
    result = show_date_picker(197, 27, weekday="thursday", slot_index=5)
    assert result["status"] == "shown"
    assert result["weekday"] == "Thursday" and result["slot_index"] == 5
    bad = show_date_picker(197, 27, weekday="someday", slot_index=9)
    assert "weekday" not in bad and "slot_index" not in bad


def test_set_preferred_days_normalises_to_week_order():
    result = set_preferred_days(["sunday", " Monday", "Funday", "monday"])
    assert result["preferred_days"] == ["Monday", "Sunday"]
    assert result["any_day"] is False


def test_set_preferred_days_treats_none_or_all_as_any_day():
    every = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
    assert set_preferred_days([])["any_day"] is True
    assert set_preferred_days(["Someday"])["any_day"] is True
    assert set_preferred_days(every[::-1]) == {**set_preferred_days([]), "preferred_days": every}
