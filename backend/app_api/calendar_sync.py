"""Remove a cancelled appointment's Google Calendar event — plain Python, no LLM.

The scheduler agent creates the event through Composio's Google Calendar
toolkit. Cancelling calls the same toolkit directly through the Composio SDK:

  1. event id from the stored calendar link (Google's ``htmlLink`` carries
     ``eid`` = base64url("<event id> <calendar id>")), else
  2. GOOGLECALENDAR_FIND_EVENT with the appointment id as the query: the
     scheduler writes "Reference: <appointment id>" into the event description
     (also after a reschedule moved the event). Only an event whose description
     contains the id is used, so another event is never deleted by mistake.
  3. GOOGLECALENDAR_DELETE_EVENT.

``remove_calendar_event`` never raises; it returns what happened:
    removed         the event was deleted
    not_found       no event for this appointment (or it was already deleted)
    failed          Composio / Google returned an error
    not_configured  COMPOSIO_API_KEY / COMPOSIO_USER_ID are not set

Environment: COMPOSIO_API_KEY, COMPOSIO_USER_ID (same as the scheduler agent).
"""

from __future__ import annotations

import base64
import binascii
import logging
import os
import threading
from typing import Any, Literal
from urllib.parse import parse_qs, urlparse

logger = logging.getLogger("backend.app_api.calendar_sync")

CalendarStatus = Literal["removed", "not_found", "failed", "not_configured"]

FIND_EVENT = "GOOGLECALENDAR_FIND_EVENT"
DELETE_EVENT = "GOOGLECALENDAR_DELETE_EVENT"

_client = None
_client_lock = threading.Lock()


def event_id_from_link(link: str | None) -> str | None:
    """Event id from a Google Calendar ``htmlLink`` (``...event?eid=<base64url>``)."""
    if not link:
        return None
    try:
        eid = parse_qs(urlparse(link).query).get("eid", [""])[0]
    except ValueError:
        return None
    if not eid:
        return None
    try:
        decoded = base64.urlsafe_b64decode(eid + "=" * (-len(eid) % 4)).decode("utf-8")
    except (binascii.Error, ValueError, UnicodeDecodeError):
        return None
    event_id = decoded.split(" ", 1)[0].strip()
    # Google event ids are base32hex (a-v, 0-9), 5-1024 chars; anything else is not an id.
    if not (5 <= len(event_id) <= 1024) or not all(c.isalnum() or c == "_" for c in event_id):
        return None
    return event_id


def _composio_client():
    global _client
    with _client_lock:
        if _client is None:
            from composio import Composio  # imported lazily: heavy, and optional in tests

            _client = Composio(api_key=os.environ["COMPOSIO_API_KEY"])
        return _client


def _execute(client: Any, slug: str, arguments: dict[str, Any], user_id: str) -> dict[str, Any]:
    result = client.tools.execute(slug, arguments, user_id=user_id, dangerously_skip_version_check=True)
    return dict(result) if not isinstance(result, dict) else result


def _events_in(data: Any) -> list[dict[str, Any]]:
    """Every event-like dict (has an ``id``) anywhere in a FIND_EVENT response."""
    found: list[dict[str, Any]] = []
    stack = [data]
    while stack:
        item = stack.pop()
        if isinstance(item, dict):
            if isinstance(item.get("id"), str) and ("description" in item or "start" in item):
                found.append(item)
            stack.extend(item.values())
        elif isinstance(item, list):
            stack.extend(item)
    return found


def _find_event_id(client: Any, user_id: str, appointment_id: str) -> str | None:
    result = _execute(client, FIND_EVENT, {"calendar_id": "primary", "query": appointment_id}, user_id)
    if not result.get("successful"):
        raise RuntimeError(f"{FIND_EVENT} failed: {result.get('error')}")
    for event in _events_in(result.get("data")):
        if appointment_id in str(event.get("description") or ""):
            return event["id"]
    return None


def _looks_not_found(error: Any) -> bool:
    text = str(error or "").lower()
    return any(marker in text for marker in ("404", "410", "not found", "notfound", "deleted"))


def remove_calendar_event(appointment_id: str, calendar_link: str | None, client: Any = None) -> CalendarStatus:
    """Delete the appointment's Google Calendar event. Blocking; never raises."""
    user_id = os.environ.get("COMPOSIO_USER_ID", "").strip()
    if client is None:
        if not os.environ.get("COMPOSIO_API_KEY", "").strip() or not user_id:
            return "not_configured"
        try:
            client = _composio_client()
        except Exception:
            logger.exception("Could not create the Composio client")
            return "failed"
    try:
        event_id = event_id_from_link(calendar_link) or _find_event_id(client, user_id, appointment_id)
        if not event_id:
            return "not_found"
        result = _execute(client, DELETE_EVENT, {"calendar_id": "primary", "event_id": event_id}, user_id)
        if result.get("successful"):
            return "removed"
        if _looks_not_found(result.get("error")):
            return "not_found"
        logger.warning("Deleting calendar event for appointment %s failed: %s", appointment_id, result.get("error"))
        return "failed"
    except Exception:
        logger.exception("Deleting calendar event for appointment %s failed", appointment_id)
        return "failed"
