# Mobile app & remote access plan

## Goal

Make FreeLLMAPI practical to use from a phone and reachable remotely without
publishing the installation's owner credentials. Start with private, single-user
access over Tailscale. Treat internet-wide access as a separate product phase
that requires multi-user controls.

## What exists today

- The repository contains a React/Vite dashboard (`client/`) and an experimental
  Android Termux install; the README also links to mobile store apps whose
  source is not part of this repository.
- The server is a local-first, single-user gateway. Its unified key grants
  access as the owner; it must not be embedded in a mobile app, shared, or
  published.
- Client-profile keys are separately revocable and restricted to inference,
  but they do not have independent usage caps. They are not sufficient by
  themselves for an internet-facing, multi-user service.
- “10.1 billion” in the project overview refers to an estimated aggregate
  monthly free-token capacity, not a promise of 10B-parameter models or
  guaranteed access. Available models depend on configured provider keys,
  provider quotas, catalog state, and provider terms.

## Recommended approach

### Phase 1 — Mobile-first private access (MVP)

1. **Choose the mobile surface.** First make the existing dashboard responsive
   and installable as a Progressive Web App (PWA), reusing `client/`. Confirm
   whether the existing app-store applications can be extended before creating
   a second native app. Consider a native wrapper only if PWA limitations block
   required phone features.
2. **Keep the gateway on a trusted host.** Run the production Docker
   deployment on an always-on computer or server, with persistent database
   storage, backups, and a stable `ENCRYPTION_KEY`. A phone running Termux is
   suitable for experiments, not reliable public hosting.
3. **Connect through a private Tailscale network.** Install Tailscale on the
   host and authorized phones, then use Tailscale Serve (or equivalent
   tailnet-only routing) to provide HTTPS access. Do not use Funnel or
   router port-forwarding for this phase. Keep the dashboard available only
   to the owner.
4. **Authenticate API clients separately.** Use an individual client-profile
   key for each authorized phone/client, stored in the platform's secure
   credential store. Revoke a lost device's key immediately. Never ship the
   unified key in the app, source code, URLs, analytics, crash reports, or logs.
5. **Present actual availability.** Use the existing models and usage
   information to show what is currently configured and available. Explain
   rate limits, fallback behavior, and that model availability/quotas can
   change; do not promise every catalog entry is usable.

### Phase 2 — Public access only after a security/product gate

If “publicly host” means allowing people outside the tailnet to use the
service, do not expose the current owner gateway directly. Tailscale Funnel
creates a public entry point; it does not turn the single-user gateway into a
safe multi-user service.

Before enabling public access:

- Design a distinct user authentication and authorization layer. Mobile sign-in
  should use a standard authorization-code flow with PKCE; an app must never
  receive dashboard/admin credentials or the owner's unified key.
- Issue independently revocable credentials per user/device and enforce
  server-side request/token budgets, concurrency limits, model allowlists,
  abuse throttles, and a kill switch. Current client-profile keys do not supply
  those per-client budgets.
- Keep admin/dashboard routes private; expose only deliberately selected
  inference routes through an HTTPS ingress. Add request-size limits, strict
  CORS policy, security headers, safe error responses, and secret-redacted
  observability.
- Review the applicable provider terms before letting other people use
  credentials or pooled free quotas. Do not resell, transfer, or promise
  availability of provider access where terms or quotas prohibit it.
- Test account isolation, key revocation, quota enforcement, streaming,
  abuse-rate limits, backup recovery, and incident response before launch.

Only after that gate should a public hostname or Funnel be considered. Prefer a
dedicated public-facing service boundary over exposing the full dashboard/API
port.

## Delivery sequence

1. Audit the existing mobile app links and dashboard layouts; agree on PWA
   versus extending the existing app.
2. Build and verify responsive, installable dashboard screens for sign-in,
   model discovery/availability, and API connection setup.
3. Document and test a production Tailscale-only deployment, including HTTPS,
   host/device authorization, key storage, revocation, and recovery.
4. Validate the private MVP on current iOS and Android versions with a
   tailnet-authorized device; keep admin screens inaccessible to other devices.
5. Separately scope and review public multi-user authentication, metering,
   abuse prevention, and provider-terms compliance. Do not start public rollout
   until these controls are implemented and tested.

## MVP acceptance criteria

- A phone can install/open the mobile surface and use the gateway over the
  owner's tailnet without exposing a port to the public internet.
- The unified key is never delivered to or persisted by the mobile client;
  revoking that phone's client-profile key stops its inference access without
  affecting other devices.
- A device outside the tailnet cannot reach the private MVP, and the dashboard
  is not exposed by the mobile/API ingress.
- The UI labels model availability as best-effort and does not imply that
  “10.1B” is a guaranteed model size, quota, or personal allocation.
- Public access remains disabled until per-user controls and provider review
  pass the separate security gate above.
