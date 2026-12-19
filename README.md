# Slick GitHub PR Helper

Slick plugin that annotates GitHub pull request links in Slack messages with the current approval count, or `merged` once the PR is merged. It supports two fetching modes, selectable in plugin settings:

1. **GitHub REST API (default, no CLI):** requests go straight to the GitHub REST API from Slick. Works for public repos anonymously; an optional token enables private repos and higher rate limits.
2. **Local gh CLI bridge:** a small always-on Rust helper on `127.0.0.1:47821` calls the locally installed `gh` CLI, trying every account configured in `gh` and using each account's token without switching the active account.

## Install the plugin in Slick

Open **Slick Settings > Install plugins** and paste this URL:

```
https://github.com/piotroszko/slick-gh-helper/blob/main/dist/GhHelper.js
```

Slick downloads the built single-file plugin and keeps updating it from that URL. Then enable **GitHub PR Helper** in **Slick Settings > Plugins**.

## Fetch modes

Select **Fetch mode** in plugin settings:

| Mode | Requirements | Best for |
| --- | --- | --- |
| `GitHub REST API (no CLI)` | Optional GitHub token | Public repos, or private repos with a PAT |
| `Local gh CLI bridge` | `gh` installed and authed; bridge running | Using existing `gh` accounts, including private repos |

The REST API mode works anonymously for public repos. For private repositories or a higher rate limit (5,000 vs. 60 requests/hour), add a fine-grained or classic personal access token in **GitHub token**.

### Local gh CLI bridge on macOS

Install it once as a background LaunchAgent so it always runs at login:

```bash
./scripts/install-bridge-macos.sh
```

This builds the stripped Rust release binary, installs it to `~/Library/Application Support/slick-gh-helper/slick-gh-bridge`, and loads `~/Library/LaunchAgents/com.slick-gh-helper.bridge.plist` with `RunAtLoad`, `KeepAlive`, `ProcessType=Background`, `Nice=10`, and a `PATH` that includes the detected `gh` location. The idle server uses a single thread, tiny worker stacks, a 32-connection cap, and listens only on `127.0.0.1:47821`.

Check it:

```bash
curl http://127.0.0.1:47821/health
curl 'http://127.0.0.1:47821/accounts?host=github.com'
```

Uninstall:

```bash
./scripts/install-bridge-macos.sh --uninstall
```

Manual run without launchd (macOS or other platforms):

```bash
bun run build:bridge
./bridge/target/release/slick-gh-bridge
```

Bridge endpoints are read-only and validated:

- `GET /health`
- `GET /accounts?host=github.com`
- `POST /pr` with `{host, owner, repo, number, account?}`

The bridge discovers accounts with `gh auth status --hostname <host> --json hosts`, calls `gh auth token --hostname <host> --user <login>`, and passes each token to `gh api --hostname <host> ...` via `GH_TOKEN`. It tries the cached account first, then active and remaining accounts. `gh` is invoked directly with no shell, and any `gh` command still running after 20 seconds is killed and reported as unavailable (not cached). If no account can read the PR, it returns `no-access` and the plugin skips the badge.

### Bridge self-update

The bridge checks `bridge/update.json` in the repository on startup and every 6 hours. If the manifest has a newer version for the current platform (`macos-aarch64`, `macos-x86_64`, or `macos-universal`), it downloads the asset with `curl`, verifies its SHA-256, atomically replaces its own executable, and re-execs the new binary. Updates are skipped if the manifest is missing/down, the version is not newer, the asset is absent, or the checksum does not match.

Manifest format:

```json
{
  "version": "0.2.0",
  "assets": {
    "macos-universal": {
      "url": "https://github.com/piotroszko/slick-gh-helper/releases/download/bridge-v0.2.0/slick-gh-bridge-macos-universal",
      "sha256": "<64-char hex sha256>"
    }
  }
}
```

To publish a bridge update on macOS:

```bash
./scripts/release-bridge-macos.sh 0.2.0
```

That builds a universal macOS binary with the version embedded, uploads it as a GitHub Release asset, and updates `bridge/Cargo.toml` plus `bridge/update.json`. Commit and push those files (and `bridge/Cargo.lock`) so local builds match the released version and running bridges see the update. Set `GH_BRIDGE_NO_UPDATE=1` to disable self-updates temporarily; `GH_BRIDGE_UPDATE_INTERVAL_SECS` overrides the check interval (minimum 60 seconds).

## Behavior

- Scans message `text`, `blocks`, and `attachments` for PR URLs on configured hosts (`github.com` by default).
- **Visual mode** selects how status is shown (default: badge below message):
  - `Badge below message`: appends a compact pill after the message with `app - 2 approvals`, `app - 1 approval`, `app - 0 approvals`, or `app - merged` (no owner/org or PR number).
  - `Replace PR link with badge`: restyles the rendered PR hyperlink itself into a styled status pill while keeping Slack’s own link click/navigation handling. Slack’s normal link text/icon/color/background is removed, including Slack’s truncated-link chip/background and link icon; works for mrkdwn message text and Block Kit rich-text link elements.
- Badge labels show the repository name in bold followed by the status. Badge colors: `0 approvals` grayish, `merged` purple, green once approvals reach the target branch threshold, otherwise neutral. By default branches `qa` and `staging` turn green at 1 approval; all other branches need 2. Hover tooltip also uses repo name only. Both badge placements use the same pill styling, status colors, and a small status-colored dot.
- Optional **Badge design** selects the badge layout for both visual modes: `Classic pill` (existing style), `Approval Meter Pill`, `Monospace Ledger Chip`, `Mini PR Card`, or `Split Status Tag`. All designs keep the same approval thresholds, branch-direction line, and environment branch colors. Slick's plugin **Customize** section shows a badge design dropdown with a live preview of the selected design.
- Optional **Show branch direction in badges** adds a smaller `target <- source` line beneath the status and makes the badge slightly taller; it is hidden when branch names are unavailable. Common environment branches are color-coded: `development`/`dev`/`develop` blue, `qa` yellow, `staging` orange, and `prod`/`production`/`master`/`base`/`main` red.
- Target-branch thresholds are configurable, e.g. `qa, staging, release=3` (bare branch names mean 1 approval; unlisted branches need 2).
- REST mode uses:
  - `GET /repos/{owner}/{repo}/pulls/{number}` for state and merged status.
  - `GET /repos/{owner}/{repo}/pulls/{number}/reviews?per_page=100` (paginated) for approvals.
  - Merged PRs skip the reviews request.
- Bridge mode gets the same status from `gh api` through the local bridge.
- Server mode opens one authenticated WebSocket connection to the remote Rust GraphQL cache server; the plugin sends the PRs from each message as one batched `watch` message, and the server pushes cached and refreshed statuses as they change. The server keeps statuses in memory + SQLite, debounces new PRs for 1 second, refreshes known low-approval open PRs every 20 seconds, 2+ approval PRs every 5 minutes, and never refreshes merged PRs.
- Approval counts use each reviewer's latest non-comment review state (a later `CHANGES_REQUESTED` or `DISMISSED` removes an earlier approval; duplicate approval by the same reviewer counts once).
- If a PR is missing or inaccessible (404 / `no-access`), the plugin skips the badge and caches that skip for 10 minutes.
- Messages older than 2 weeks are not queried: if a status is already cached it is shown, otherwise the message is left untouched (no lookup, no badge or link change).
- PRs with 2 or more approvals are rechecked no more often than every 30 minutes instead of the shorter low-approval interval.
- Caches are persisted through Slick's plugin storage:
  - non-merged PR statuses with fewer than 2 approvals in REST mode: **PR status cache (minutes)**, default 5 minutes;
  - non-merged PR statuses with fewer than 2 approvals in bridge mode: 2 minutes;
  - PRs with 2 or more approvals: a 30-minute minimum between rechecks (or the REST cache setting if longer);
  - merged PRs: 30 days;
  - skipped/404 PRs: 10 minutes;
  - API/bridge/network failures are not cached, so the next lookup retries;
  - anonymous/token REST entries and bridge entries use separate cache keys;
  - in bridge mode, `repo-account:<host>/<owner>/<repo>` persists which `gh` account can read a repository; the cached account is sent as the hint and updated on fallback success; inaccessible repos are negatively cached for 10 minutes.
- GitHub Enterprise hosts are supported: REST mode uses `/api/v3`; bridge mode passes `--hostname` to `gh`.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| Fetch mode | `api` | `api` (GitHub REST), `bridge` (local gh CLI), or `server` (remote batched GraphQL cache server) |
| Visual mode | `badge` | `badge` (badge below message) or `replaceLink` (replace PR link with styled status badge) |
| Badge design | `classic` | `classic`, `approvalMeter`, `ledgerChip`, `miniCard`, or `splitTag`; interactive preview in Slick's plugin Customize section |
| Show branch direction in badges | off | Add a smaller `target <- source` branch line beneath the status in each badge (both visual modes) |
| GitHub token (optional) | empty | API mode: bearer token for private repos/rate limits |
| Local bridge URL | `http://127.0.0.1:47821` | Bridge mode: Rust bridge address |
| Server URL | `http://127.0.0.1:47822` | Server mode: base HTTP(S) URL of the Rust server; the plugin derives `ws://`/`wss://` `/ws` from it |
| Server auth token | empty | Server mode: token printed in the server startup logs, sent in the WebSocket auth message |
| PR status cache (minutes) | `5` | REST mode: TTL for non-merged PR statuses with fewer than 2 approvals (bridge uses 2 minutes; 2+ approvals refresh at least every 30 minutes) |
| Green-review branch thresholds | `qa, staging` | Branches that need fewer approvals for green (optional `branch=count`; unlisted branches need 2) |
| GitHub hosts | `github.com` | Comma-separated hosts recognized in PR URLs |

> The token is stored in Slick's plugin settings JSON. Use a fine-grained token scoped to read-only pull request access where possible.

## Development

```bash
bun install
bun run build        # rebuilds dist/GhHelper.js
bun run build:bridge # builds bridge/target/release/slick-gh-bridge
bun run build:server # builds server/target/release/slick-gh-helper-server
bun run typecheck
bun run test         # plugin TS/Node tests + Rust bridge/server tests
```

Layout:

- `src/plugins/GhHelper/` — plugin source, helpers, and tests
- `bridge/` — Rust localhost bridge and its tests
- `server/` — Docker-ready Rust GraphQL cache server, SQLite store, and deployment docs
- `scripts/install-bridge-macos.sh` — launchd installer/uninstaller
- `dist/GhHelper.js` — built single-file plugin committed for Slick's URL installer
- `scripts/build.mjs` — esbuild wrapper matching Slick's user-plugin format

The tests cover PR URL extraction, approval counting, REST API request/response handling (pagination, merged PRs, tokens, 404s, enterprise hosts, errors), bridge/server client handling, persistent REST/bridge/server caches, account hints and negative account caching, renderer message patches (badge and inline-link modes), inline mrkdwn/rich-text link transformation, Rust bridge request validation/account fallback/APPROVAL semantics/HTTP routing, Rust server GraphQL batching/auth/SQLite/polling behavior, and cancellation handling, all without requiring Slack, a real `gh` install, or network access.
