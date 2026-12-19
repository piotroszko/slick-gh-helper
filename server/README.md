# Slick GH Helper Server

Fast Rust status server for the third plugin fetch mode (`server`). It keeps PR statuses in memory and SQLite, batches GraphQL refreshes through `gh`, and lets the plugin request all PRs in a message in one HTTP call.

## What it does

- New/unknown PRs are queued for a 1-second debounce window so nearby messages share one GraphQL batch.
- Known non-merged PRs with fewer than 2 approvals are refreshed every 20 seconds.
- Known PRs with 2 or more approvals are refreshed every 5 minutes.
- Merged PRs are never refreshed again.
- Status reads return cached/database data immediately for known PRs.
- Auth token and statuses persist in `/data`; `gh` CLI config is also stored under `/data/gh`, so authentication survives container restarts.

## Deploy with Docker Compose / Coolify

Use `server/docker-compose.yml` from this repository. In Coolify, create a Docker Compose resource from the GitHub repo and point it at `server/docker-compose.yml` (or set the base directory to `server`).

Or run it directly:

```bash
cd server
docker compose up -d --build
```

After the container is running, authenticate the `gh` CLI inside the container:

```bash
docker compose exec gh-helper-server gh auth login --hostname github.com --web --skip-ssh-key
```

In Coolify, open the container terminal and run the same command:

```bash
gh auth login --hostname github.com --web --skip-ssh-key
```

The session is persisted in the `gh-helper-data` volume at `/data/gh`.

On every server start, the logs print the generated auth token:

```bash
docker compose logs gh-helper-server
```

Copy that token into the plugin setting **Server auth token** and set **Server URL** to `http://<host>:47822` (or your Coolify HTTPS domain pointing at the container port).

## HTTP and WebSocket API

`GET /health` — unauthenticated HTTP health check.

`GET /ws` — WebSocket endpoint. The first message must authenticate:

```json
{ "type": "auth", "token": "<server-token>" }
```

On success the server replies `{"type":"auth","ok":true}`. Unauthorized clients receive `{"type":"error","reason":"unauthorized",...}` and are disconnected.

The client then sends its complete watched PR set; each `watch` message replaces the connection's subscriptions:

```json
{
  "type": "watch",
  "prs": [
    { "host": "github.com", "owner": "acme", "repo": "app", "number": 12 }
  ]
}
```

The server replies immediately with cached statuses for known watched PRs, then pushes updates as new fetches or scheduled refreshes finish:

```json
{
  "type": "statuses",
  "statuses": {
    "github.com/acme/app#12": {
      "state": "open",
      "merged": false,
      "approvals": 2,
      "branch": "main",
      "sourceBranch": "feature/foo"
    }
  }
}
```

`GET /status` is no longer served; the plugin uses only the WebSocket connection for PR statuses.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `GH_HELPER_BIND` | `0.0.0.0` | Bind address |
| `GH_HELPER_PORT` | `47822` | HTTP port |
| `GH_HELPER_DATA_DIR` | `./data` | SQLite DB and auth token directory |
| `GH_CONFIG_DIR` | system default (`/data/gh` in Docker) | `gh` CLI config directory |
| `GH_HELPER_NEW_PR_DEBOUNCE_MS` | `1000` | New-PR batching delay |
| `GH_HELPER_LOW_APPROVAL_POLL_MS` | `20000` | Refresh interval for open/low-approval PRs |
| `GH_HELPER_HIGH_APPROVAL_POLL_MS` | `300000` | Refresh interval for 2+ approval PRs |
