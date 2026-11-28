# Doctor Appointment Scheduler

An AI-powered, multi-agent assistant that takes a patient from "I need a cardiologist" to a confirmed Google Calendar appointment in one conversation. Coordinated Google ADK agents find doctors and clinics, estimate travel time, summarise patient reviews, check availability, and book, reschedule or cancel appointments. Patients don't have to jump between clinic portals, review sites, maps and calendars.

It covers 904 clinics in 173 cities across 44 countries (including Kolkata, Delhi, Mumbai and Bangalore) and 12 specializations. Each clinic has its own time zone. Slots are shown and booked in the clinic's local time, with the patient's own time alongside.

**Live demo:** [doctor-appointment-web on Cloud Run](https://doctor-appointment-web-731638668879.asia-south2.run.app)

**Demo video:**

https://github.com/user-attachments/assets/1294ff68-03a8-42a1-9fe7-d17887c45329

## Features

- **Multi-agent orchestration.** A root Care Coordinator delegates to a Doctor Matcher, a Review Analyst (Vertex AI RAG) and an Appointment Scheduler (Google Calendar via Composio).
- **Doctor search** over Cloud SQL through MCP Toolbox, with distance and travel time from Google Maps MCP when the patient shares a location.
- **Time-zone aware booking.** Each clinic has an IANA time zone, and the calendar event is created in that zone.
- **Calendar booking.** Pick a date (next 60 days) on a month calendar, then a slot in a pop-up. Double-booking is prevented.
- **Reschedule** from the dashboard or in chat. The assistant finds other free slots with the same doctor and clinic, moves the calendar event and releases the old slot.
- **Cancel** from the dashboard or in chat. A confirmation pop-up always comes first (ADK `require_confirmation` in chat). Then deterministic Python (no LLM) frees the slot, records the cancellation and deletes the calendar event.
- **Appointment awareness.** The assistant sees the patient's upcoming and recently cancelled appointments in every consultation.
- **Patient accounts** with per-user data isolation, Argon2 password hashing, and HttpOnly session cookies that are revoked at logout. Signed-in pages are never cached.

## User Interface

The web app in [frontend/](frontend) (React, TypeScript, Vite, Tailwind CSS) uses a clinical teal design and works on phones, tablets and desktops.

- **Home, About, Contact, Log in and Register pages.** Registration collects name, phone, email, address and date of birth, with a live checklist for the password rules.
- **Guided intake.** Speciality, city (grouped by country, with its time zone), optional location (saved address, typed, or current location) and preferred days become the first message to the agents.
- **Consultation chat.** Replies stream in as markdown, labelled with the agent that wrote them. A collapsible activity timeline shows each step, such as "Searching Cardiology in Kolkata · Cloud SQL".
- **Live results panel.** Doctor cards with distance and travel time, a 7-slot availability grid, and appointment cards that move from *requested* to *confirmed* with an "Open in Google Calendar" link.
- **Dashboard.** Appointments on a month calendar, consultation transcripts, **Book again**, **Reschedule** and **Cancel appointment**. After a cancellation, a notice says whether the calendar event was removed or must be deleted by hand.
- **Persistent consultations.** Sessions live in Cloud SQL, so reloading restores the conversation. Every message, reply and tool call is logged per user and per consultation.

Buttons such as "Patient reviews", availability checks, bookings and Reschedule send ordinary chat messages to the root agent. **Cancel appointment** on the dashboard is the exception: it calls the API directly and never goes through an agent.

## Tech Stack

| Area | Technology |
| --- | --- |
| Agents and LLM | Google ADK, Gemini 3.5 Flash via Google AI Studio (or Vertex AI with `GOOGLE_GENAI_USE_ENTERPRISE=true`) |
| Tools and data | Cloud SQL (MySQL 8) with MCP Toolbox, Google Maps Grounding Lite MCP, Vertex AI RAG Engine (`text-embedding-005`) over reviews in Cloud Storage, Composio (MCP and SDK) for Google Calendar |
| Backend | FastAPI (ADK `get_fast_api_app`), async SQLAlchemy, Argon2 |
| Frontend | React 19, React Router 7, Vite 8, Tailwind CSS 4, Express 5 backend-for-frontend |
| Cloud | Cloud Run (web, API, Toolbox) with service-to-service ID-token auth, Secret Manager, Cloud Trace, Cloud Logging, Cloud Monitoring |

## Setup

The full setup (Google Cloud configuration, databases, MCP, RAG pipeline, Maps and Calendar integration) is in [Project_Steps.md](Project_Steps.md). Phase 9 covers local development.

**Requirements:** Python 3.12, Node.js 22+, the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) signed in with `gcloud auth login` and `gcloud auth application-default login`, a Google Cloud project with billing, a Gemini API key, a Google Maps API key, and a [Composio](https://composio.dev) account with Google Calendar connected. On Windows, Git Bash is needed only for `populate_data.sh` and `upload_reviews.sh`.

**Dependencies:** the root [requirements.txt](requirements.txt) installs the backend ([backend/requirements.txt](backend/requirements.txt)) and agents ([agents/requirements.txt](agents/requirements.txt)). Test dependencies are in [backend/requirements-dev.txt](backend/requirements-dev.txt), and the frontend's are in [frontend/package.json](frontend/package.json).

## Deployment

Run the scripts from the repo root, in this order. They read the repo's `.env` and need the Google Cloud CLI signed in.

```powershell
.\deploy\setup_gcp.ps1          # one-time: APIs, databases, secrets, service accounts, trace + metrics access
.\deploy\deploy_backend.ps1     # private API service (root Dockerfile)
.\deploy\deploy_frontend.ps1    # public web service (frontend/Dockerfile) + invoker binding
.\deploy\setup_monitoring.ps1   # Cloud Monitoring dashboard + consultations metric
```

- On macOS, Linux, Cloud Shell or Git Bash, run the `.sh` versions instead (`bash deploy/setup_gcp.sh`, and so on).
- Add `-DryRun` to print the commands that would change something without running them.
- If PowerShell blocks scripts, run `Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass` first.
- Don't run `bash deploy/...` from PowerShell: on Windows it usually starts WSL, which lacks your `gcloud` sign-in and this checkout's path.

See [Project_Steps.md, Phase 8](Project_Steps.md#phase-8----cloud-run-deployment) for details.

## Architecture

```mermaid
flowchart LR
    user(["Patient's browser"])

    subgraph web["doctor-appointment-web (Cloud Run, public)"]
        ui["React UI: intake, chat, booking calendar, dashboard"]
        bff["Express BFF: login cookie, /api/*"]
    end

    subgraph api["doctor-appointment-api (Cloud Run, private)"]
        fastapi["FastAPI: ADK API + /app-api"]
        root["Root agent (Care Coordinator)"]
        matcher["Doctor Matcher agent"]
        reviews["Doctor RAG agent (Review Analyst)"]
        scheduler["Scheduler agent"]
        cancelsvc["Cancellation service (Python, no LLM)"]
        apptctx["Appointment context plugin"]
    end

    gemini["Gemini 3.5 Flash"]
    toolbox["MCP Toolbox (Cloud Run)"]
    doctordb[("Cloud SQL: doctor_data (doctors, clinics, time zones, availability)")]
    maps["Google Maps Grounding Lite MCP"]
    rag["Vertex AI RAG Engine (text-embedding-005)"]
    gcs[("Cloud Storage: review files")]
    composio["Composio (MCP + SDK)"]
    gcal["Google Calendar"]
    appdb[("Cloud SQL: careconnect_app + adk_sessions (accounts, consultations, appointments, appointment events, chat sessions)")]
    obs["Cloud Trace + Cloud Monitoring"]
    secrets["Secret Manager"]

    user --> ui --> bff
    bff -- "Google ID token (web-sa)" --> fastapi
    fastapi --> root
    root --> matcher
    root --> reviews
    root --> scheduler
    matcher --> toolbox --> doctordb
    matcher --> maps
    reviews --> rag --> gcs
    scheduler --> composio --> gcal
    fastapi --> appdb
    fastapi -- "dashboard cancel" --> cancelsvc
    root -- "cancel_appointment tool, after the patient confirms" --> cancelsvc
    cancelsvc --> appdb
    cancelsvc -- "delete event" --> composio
    appdb -.-> apptctx
    apptctx -. "upcoming and cancelled appointments" .-> root
    root -. "all agents" .-> gemini
    fastapi -. "OpenTelemetry" .-> obs
    fastapi -. "API keys, DB password" .-> secrets
```

## Process Flow

```mermaid
flowchart TD
    A["Register or log in"] --> B["Intake: speciality, city, optional location, preferred days"]
    B --> C["Doctor Matcher: Cloud SQL, plus Google Maps if a location was shared"]
    C --> H{"What next?"}
    H -- "Patient reviews" --> I["Review Analyst summarises reviews from Vertex AI RAG"] --> H
    H -- "Check availability" --> J["Weekly slots in clinic local time"] --> H
    H -- "Other doctors" --> C
    H -- "Book at this clinic" --> K["Pick a date, then a slot (clinic time plus your time)"]
    K --> M["Slot reserved, appointment pending"]
    M --> N["Scheduler creates the Google Calendar event (or moves it, for a reschedule)"]
    N -- "Success" --> P["Confirmed with calendar link; a reschedule releases the old slot"]
    N -- "Failure" --> Q["Booking failed, slot released"]
    P --> R["Dashboard"]
    R -- "Book again" --> C
    R -- "Reschedule" --> S["Find free slots with the same doctor and clinic"] --> K
    H -- "Reschedule" --> S
    R -- "Cancel" --> T{"Confirmation pop-up"}
    H -- "Cancel (cancel_appointment tool)" --> T
    T -- "Keep" --> R
    T -- "Yes, cancel" --> U["Python, no LLM: cancel, release slot, delete calendar event"] --> R
```

## Observability

- **Cloud Monitoring dashboard** (*Doctor Appointment Scheduler - Agents and LLM*, created by `deploy/setup_monitoring`): consultations, token usage by type and agent, tokens per consultation, LLM latency (average, p50/p95, by agent), turn and tool latency, and cached-token share.
- **Cloud Trace:** one trace per chat message in [Trace Explorer](https://console.cloud.google.com/traces/explorer), showing each agent handoff, Gemini call (with token counts) and tool call. Filter on `gen_ai.conversation.id` for one conversation. Prompts and responses are left out by default because conversations contain health details.

See [Project_Steps.md, Phase 10](Project_Steps.md#phase-10----observability-cloud-trace-cloud-monitoring-and-logs) for the wiring, PromQL queries and logs.
