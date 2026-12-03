# BuildControl AI

German-language construction and trades management app with project, staff, materials, finance, calendar, equipment, task, and assistant views.

## Run locally

```powershell
npm.cmd install
npm.cmd run dev
```

Open the local URL printed by Vite. Create a production build with `npm.cmd run build`.

## Demo and local data

Choose **Fiktive Demo-Daten laden** on the overview to populate the screens with invented sample records. Demo mode is clearly labelled in the app. If local data existed before loading the demo, the app offers a restore action.

Without Supabase configuration, app records stay in this browser's local storage; project photos are stored locally in IndexedDB. They are not synced to another device or account.

## Supabase sign-in and team sync

1. Create a Supabase project and run `supabase/migrations/20261202180000_buildcontrol_workspace_sync.sql` in its SQL Editor.
2. Copy `.env.example` to `.env.local` and set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` from the project's API settings.
3. Restart Vite, create an account, and either create a team or join with its team code.

The browser uses only the project's public anon key; database access is guarded by row-level security. Never put a Supabase service-role key in the browser or this repository. Local browser data is not uploaded automatically when a team is connected. Concurrent edits use a revision check and require reloading if another device saved first.

Structured app data syncs to the selected team. Owner accounts may save workspace snapshots; member accounts are read-only for the shared snapshot and must use the worker-report RPCs for construction updates. Apply `supabase/migrations/20261203153000_buildcontrol_roles_and_worker_reports.sql` after the base workspace migration to enforce this role split and enable reviewed worker reports. Project photo files remain in the browser's IndexedDB and are not yet shared between team members.

## Jarvis and local Ollama

By default, Jarvis uses a local Ollama model for open-ended German conversations and sends a compact context of saved company data with each question. The Vite development and preview servers proxy Ollama requests only to `127.0.0.1:11434`, and reject non-local requests. The model selector lists Ollama models installed on the computer; the default preference is `qwen2.5:7b`, which is less demanding than the installed 14B models.

To optionally route Jarvis through a FreeLLMAPI instance, run FreeLLMAPI locally, configure its provider keys and fallback chain, and create a unified API key in its dashboard. Copy `.env.example` to `.env.local`, set `FREELLMAPI_API_KEY`, and restart Vite. `FREELLMAPI_BASE_URL` defaults to `http://127.0.0.1:3001`. Keep this key in `.env.local`; it is read only by the local Vite server and is never exposed to browser JavaScript. Jarvis prefers FreeLLMAPI when configured, otherwise it uses Ollama. The first FreeLLMAPI request asks for confirmation because the chat and relevant business context may be forwarded to the providers selected by that FreeLLMAPI instance. Choose **Ollama lokal** to keep prompts on this computer.

Install Ollama and a model if needed:

```powershell
ollama pull qwen2.5:7b
ollama serve
npm.cmd run dev
```

Ollama must be running while using Jarvis. If the local model is unavailable, the app reports that and leaves the existing confirmed command workflows available. Jarvis can create tasks, employee status changes, assignments, and internal project cost summaries after owner confirmation. Material reports first ask whether they describe a delivery, warehouse-to-site transfer, or consumption. Weather, GPS, external calendars, calls, email, and employee messaging are not connected, and Jarvis must not claim to have performed those actions. A confirmed task is saved in the app only; no reminder or message is sent.

Photo analysis uses a separate local vision model. Install the small Qwen vision model with:

```powershell
ollama pull qwen2.5vl:3b
```

The Vite development and preview servers provide loopback-only `/api/health` and `/api/image-analysis` endpoints. The original photo remains in this browser's IndexedDB; compressed copies and the selected project's saved context are sent to Ollama on this computer. The model returns cautious visual observations and rough effort ranges. It cannot reliably measure dimensions, prove completion, diagnose safety or structure, or know current prices; missing quantities and prices stay unknown. The local API suppresses explicit no-evidence and synthetic-image results instead of presenting their zero values as usable estimates. Results never change project progress, material stock, schedules, or costs unless a separate owner-confirmed action is used. A production deployment must provide an equivalent secured local backend; the static build alone does not include these API routes.

Jarvis can prepare a **local internal cost summary** for a named project from unbilled recorded work hours and material consumption. It requires a customer name and saved cost rates, waits for owner confirmation, and marks the result as a draft. Internal labor and material costs are not customer selling prices; tax, invoice details, and billable rates must be checked before creating or sending a real invoice. Printing this draft is explicitly labelled as a cost summary, not an invoice.
