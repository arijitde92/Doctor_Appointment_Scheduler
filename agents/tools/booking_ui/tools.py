"""
UI tools: function calls the web UI renders in the chat.

The backend does no work for these. The frontend reads the function call from
the event stream (frontend/src/lib/adkEvents.ts) and shows a widget; the
patient's choice comes back as their next chat message.
"""

from __future__ import annotations

WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")


def normalize_days(days: list[str] | None) -> list[str]:
    """Valid weekday names from ``days``, capitalised, in week order, no duplicates."""
    wanted = {str(d).strip().lower() for d in days or []}
    return [d for d in WEEKDAYS if d.lower() in wanted]


def set_preferred_days(days: list[str]) -> dict:
    """Updates the patient's preferred appointment days in the app.

    The app shows these days as selected in its "Preferred days" filter, and
    its booking calendars only offer dates on these days.

    Call this when the patient changes which days suit them in their own
    words, e.g. "only weekends now" or "Mondays work too", or agrees to add a
    day you asked about. Do not call it for a message that already contains
    "I'd prefer an appointment on a ..." or "Any day works for me.": those come
    from the app's filter, which is already up to date.

    Args:
        days: The FULL new list of preferred days in English, e.g.
            ["Monday", "Tuesday"]. Include days the patient keeps, not just
            the change. An empty list means any day.

    Returns:
        The days now in effect ("any day" when all or none are chosen).
    """
    chosen = normalize_days(days)
    any_day = not chosen or len(chosen) == len(WEEKDAYS)
    return {
        "status": "updated",
        "preferred_days": list(WEEKDAYS) if any_day else chosen,
        "any_day": any_day,
        "next": "Continue with the patient's request using these days.",
    }


def show_date_picker(
    doctor_id: int,
    clinic_id: int,
    weekday: str | None = None,
    slot_index: int | None = None,
    date: str | None = None,
    reschedule_reference: str | None = None,
) -> dict:
    """Shows the patient a calendar in the chat to choose the appointment date, then a time slot.

    Call this whenever the patient wants to book or reschedule an appointment,
    even if they already named a day, date or time. The patient's choice comes
    back as a "Please book this appointment for me:" message.

    Args:
        doctor_id: The doctor's doctor_id.
        clinic_id: The clinic_id of the clinic the appointment is at.
        weekday: Only if the patient asked for one specific day of the week:
            that day in English, e.g. "Thursday". The calendar then offers
            only that day. Otherwise leave it out: the calendar already
            limits itself to the patient's preferred days.
        slot_index: Only if the patient named a time: the slot to preselect,
            0 = 10:00 AM, 1 = 11:00 AM, 2 = 12:00 PM, 3 = 1:00 PM, 4 = 2:00 PM,
            5 = 3:00 PM, 6 = 4:00 PM.
        date: Only if the patient named a calendar date: it as YYYY-MM-DD, to
            preselect it. The patient still confirms it in the calendar.
        reschedule_reference: When rescheduling: the Reference of the
            appointment being moved (from its earlier booking message).

    Returns:
        A status. Then tell the patient in one short sentence to pick a date in
        the calendar below, and stop. Do not book anything yourself.
    """
    result: dict = {"status": "shown", "doctor_id": doctor_id, "clinic_id": clinic_id}
    if weekday:
        day = weekday.strip().capitalize()
        if day in WEEKDAYS:
            result["weekday"] = day
    if slot_index is not None and 0 <= slot_index <= 6:
        result["slot_index"] = slot_index
    if date:
        result["date"] = date
    if reschedule_reference:
        result["reschedule_reference"] = reschedule_reference
    result["next"] = (
        "The calendar is now shown in the chat. Tell the patient in one short "
        "sentence to pick a date in the calendar below, then stop and wait."
    )
    return result
