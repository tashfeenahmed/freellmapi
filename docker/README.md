# Docker Guide

Docker Compose is the recommended way to run FreeLLMAPI for personal use. The container serves the Express API and the built React dashboard from one process on port 3001, with SQLite persisted in a named volume.

## Prerequisites

- Docker
- Docker Compose
- OpenSSL for generating `ENCRYPTION_KEY`

## Quick Start

Create a `.env` file with a 32-byte encryption key:

```bash
ENCRYPTION_KEY="$(openssl rand -hex 32)"
printf "ENCRYPTION_KEY=%s\nPORT=3001\n" "$ENCRYPTION_KEY" > .env
```

Start the app:

```bash
docker compose up -d
```

With this compose file the port is published only on this machine (`127.0.0.1`, the `HOST_BIND` default), so a browser on this machine creates the first dashboard account with no code. With `HOST_BIND=0.0.0.0`, plain `docker run`, or a reverse proxy in front, you need the one-time setup code from the log (`docker compose logs freellmapi`, line `First-run setup code: ...`). Enter it in the **Setup code** field that the sign-up form shows after the first try, or create the account with the `admin` config entry below. A `docker-compose.yml` from before this change does not pass `FREELLMAPI_HOST_BIND`, so it asks for the code until you update it.

Open http://localhost:3001, add provider keys on the **Keys** page, then use the generated `freellmapi-...` key with any OpenAI-compatible client.

## Example API Call

```bash
curl http://localhost:3001/v1/chat/completions \
  -H "Authorization: Bearer freellmapi-your-unified-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "Say hello from FreeLLMAPI."}]
  }'
```

## Operations

Check status:

```bash
docker compose ps
```

Tail logs:

```bash
docker compose logs -f freellmapi
```

Stop the app:

```bash
docker compose down
```

Update to the latest GHCR image after a release:

```bash
docker compose pull
docker compose up -d
```

Rebuild locally from source:

```bash
docker compose up -d --build
```

## Configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ENCRYPTION_KEY` | Yes | None | 64-character hex key used to encrypt provider API keys at rest. Generate it once and keep it stable. |
| `PORT` | No | `3001` | Host port exposed by Docker Compose. The container listens on port 3001. |
| `FREEAPI_DB_PATH` | No | `/app/server/data/freeapi.db` | SQLite file path. Set this when your host only persists one mounted directory. |
| `FREEAPI_DB_BACKUP_PATH` | No | None | Local encrypted backup file. Restored on startup if the DB file is missing, then refreshed while the app runs. |
| `FREEAPI_DB_BACKUP_URL` | No | None | HTTP(S) encrypted backup target. Startup uses `GET`; periodic backups use `PUT`. |
| `FREEAPI_DB_BACKUP_TOKEN` | No | None | Optional bearer token for `FREEAPI_DB_BACKUP_URL`. |
| `FREEAPI_DB_BACKUP_KEY` | No | `ENCRYPTION_KEY` | 64-character hex key for backup encryption. Use a separate stable key if possible. |
| `FREEAPI_CONFIG_PATH` | No | None | JSON config file applied idempotently after migrations on every boot. |
| `FREEAPI_CONFIG_JSON` | No | None | Inline JSON config. Takes precedence over `FREEAPI_CONFIG_PATH`. |

The `freellmapi-data` volume stores SQLite data at `/app/server/data`. Keep the same volume and `ENCRYPTION_KEY` when upgrading, otherwise existing encrypted provider keys cannot be decrypted.

The image defaults to the unprivileged `node` user (UID/GID 1000). A new named
volume inherits the image data directory's ownership. Existing volumes and bind
mounts must already be writable by that user; back up existing data before
changing ownership. The entrypoint does not attempt privileged repairs on normal
startup.

The Dockerfile builds on Alpine Linux; custom `NODE_IMAGE` build arguments must
use a compatible Node Alpine image.

Some PaaS platforms mount persistent storage as root-owned. Only when needed,
explicitly override the container user with `--user root` (or `user: root` in a
local Compose override). The existing entrypoint then makes a best-effort
ownership repair of `/app/server/data` and the directories configured by
`FREEAPI_DB_PATH` / `FREEAPI_DB_BACKUP_PATH`, and drops to `node` before starting
the server. This fallback requires permission to change ownership; it cannot
repair ownership-pinned NFS/CIFS mounts. Prefer provisioning writable storage
instead of enabling this fallback permanently.

Example `freellmapi.config.json`:

```json
{
  "admin": { "email": "ops@example.com", "password": "change-me-min-8-chars" },
  "license": "premium license key from freellmapi.co",
  "keys": [
    { "platform": "groq", "key": "gsk_...", "label": "main" }
  ],
  "customProviders": [
    {
      "baseUrl": "http://host.docker.internal:11434/v1",
      "label": "Ollama",
      "models": [
        { "model": "llama3.1:8b", "displayName": "Local Llama", "supportsTools": true }
      ]
    }
  ],
  "routing": { "strategy": "balanced" }
}
```

The optional `admin` entry creates the first dashboard account while no account
exists (ignored with a warning afterwards — a claimed install can't be taken
over by config), and `license` activates a Premium key against the license
service in the background. Both fields are optional; the file carries plaintext
secrets, so protect it like `ENCRYPTION_KEY`.

## Published Image

Images are published to GitHub Container Registry:

```bash
docker pull ghcr.io/tashfeenahmed/freellmapi:latest
```

The Docker workflow builds pull requests without pushing. After this repository receives the workflow on `main`, pushes to `main` and version tags publish images to GHCR automatically.
