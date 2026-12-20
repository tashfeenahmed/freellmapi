# Private remote access with Tailscale

Use this guide to reach an existing Docker deployment from authorized devices
on your Tailscale network (tailnet). This keeps FreeLLMAPI private; it is not a
public-hosting setup.

## What this setup does

The repository's Compose file publishes port 3001 on `127.0.0.1` by default.
Tailscale Serve terminates HTTPS on the Docker host's tailnet name and proxies
requests to that loopback-only port. The app port remains unavailable to other
LAN devices and the public internet.

Do not set `HOST_BIND=0.0.0.0`, forward a router port, or enable Tailscale
Funnel. If you have changed the Compose port binding, restore the default
`127.0.0.1` binding before following this guide.

## Prerequisites

- An existing, healthy FreeLLMAPI Compose deployment on an always-on host.
- Tailscale installed and connected on that host and each authorized phone or
  client device.
- HTTPS certificates enabled for your tailnet. Tailscale Serve will prompt you
  to enable them if needed.
- A tailnet access policy that permits only the intended users/devices to
  reach this host's Serve port. Tailscale's default policy may allow all tailnet
  members, so check the policy rather than assuming the tailnet is owner-only.

## Enable the private HTTPS endpoint

On the Docker host, first confirm the app is running and bound locally:

```bash
docker compose ps
docker compose port freellmapi 3001
```

The published address should be `127.0.0.1:3001`. If it is not, review the
Compose configuration and `.env` `HOST_BIND` value before continuing; do not
make the service publicly or LAN-bound to fix this.

Start Tailscale Serve on the host:

```bash
tailscale serve --bg 3001
tailscale serve status
```

Follow any HTTPS consent prompt. Serve prints or reports the host's HTTPS
MagicDNS name, such as `https://my-server.example-tailnet.ts.net`. Open that
URL from a device connected to the same tailnet. It should load the usual
FreeLLMAPI dashboard over HTTPS. The `--bg` option keeps Serve configured
without keeping a terminal open; check `tailscale serve status` after host or
Tailscale restarts.

In the Tailscale admin console, restrict access to this host and Serve port to
the owner's identity (or the specific authorized identities required for your
use case). Do not share the host or broaden policy access casually: Serve
obeys tailnet access controls, but it does not provide a separate network
boundary for dashboard and inference URL paths. Keep the FreeLLMAPI dashboard
account and its password owner-only as well. Tailscale access is not a
replacement for the app's own login.

## Give an inference client its own revocable key

Do not copy the unified API key into a phone, third-party client, shared
configuration, or URL. The unified key has owner-level API access. Instead:

1. Sign in to the dashboard as the owner and open **Keys**.
2. Expand **Client Profiles**, create a profile named for the device or client,
   and copy the generated `sk-cp-…` key when it is shown. It is shown only
   once; save it in that device's secure credential store.
3. Configure the client with the tailnet HTTPS URL as its server/base URL
   (typically `https://my-server.example-tailnet.ts.net/v1` for an
   OpenAI-compatible client), and enter the profile key as its API key.
   Follow the client's own convention for whether its base URL includes `/v1`.
4. For a lost or retired device, disable or delete its profile from the
   dashboard's **Client Profiles** section. To replace a key, rotate that
   profile and update only the intended client.

Client-profile keys authenticate inference routes; they do not grant dashboard
or administrative API access. Keep the dashboard login and unified key private
even when a client has its own profile key. Profiles are separately revocable,
but do not provide independent usage caps.

## Verify and undo

- From an authorized tailnet device, confirm the HTTPS dashboard URL works and
  an inference client can make a request with its profile key.
- From a device that is not connected to the tailnet, confirm the URL is not
  reachable. Do not test by opening a router port or enabling Funnel.
- Confirm `docker compose port freellmapi 3001` still reports a loopback
  binding.

To remove the HTTPS endpoint, run this on the Docker host:

```bash
tailscale serve reset
```

This removes the host's Serve configuration; it does not stop the Compose
deployment or revoke client-profile keys. Disable or delete any key that should
no longer work in the dashboard.

See [Docker](01-docker.md) for Compose setup and [Security and key handling](../env/02-security-and-keys.md)
for the encryption key and credential-storage details.
