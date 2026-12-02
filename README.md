# T3 Session View

A lightweight, zero-dependency local web app for watching and steering **T3 Code** sessions across your local machine and linked remote machines. Normal viewing and session controls talk to T3 Code directly with no agent or LLM in the loop, with optional on-demand AI summaries and built-in **WebMCP** support.

## Features

<!-- Session views, thread controls, summaries and link modes in public/shell.js and public/views/ -->

- **3 switchable tree views** (`1` Outline · `2` Spatial Graph · `3` Finder Miller Columns)
- **Live data, LLM-free**: an MCP client polls T3 Code for every machine, and an optional push feed makes the local machine instant
- **Clean subagent trees**: finished subagents collapse and dim under one expandable toggle in all 3 views, while running, failed, pinned, and independently launched/forked threads stay visible
- **On-demand status summaries** (`s` to view/generate · `Shift+s` to force refresh, or via the thread menu): summarizes a hovered/selected thread and its children into a progress-bar breakdown using a single reusable, auto-archived Scratch side-chat (`claudeAgent` / `claude-haiku-5-5`, low effort), cached locally in `data/summaries.json`
- **Touch & graph controls**: in Graph, drag to pan, pinch to zoom, hover-dwell loupe on nodes, double-tap a node to fit its branch (again to fit all), double-tap empty canvas to fit all (again to zoom in there), and two-finger tap to fit all. In every view, long-press a thread for its actions.
- **Thread actions** (right-click, long-press, or tap ⋯) let you settle, pin, snooze, mark unread, rename, auto-rename, summarize, interrupt, archive, send a message, and use Quick Peek to read the latest messages, on local and remote threads alike
- **Bulk actions**: right-click or long-press a project, or open the menu of a thread with children, to settle, archive, or settle & archive all of them at once. A confirm step skips running/waiting threads unless you include them.
- **Open links** in the connection menu selects Desktop, Web, or Host. Phones default to Web.
- **Fast filtering** (`Live` / `Active` / `All`, a compact `Filters` popover (`f`) for Subagents, Machine, Status and Recency, and `/` search)
- **WebMCP tool registry** (`navigator.modelContext` when available + `window.__webmcp` bridge)

## Setup

Requires Node 24 or newer (built-in `fetch` and `WebSocket`; tested on 24 and 26). There is nothing to install.

```bash
cp config.example.json config.local.json
# Optional: map your T3 Code environment IDs to friendly labels in config.local.json
npm run dev
```

Open `http://localhost:4173/` in T3 Code's Preview pane or a side-by-side browser window.

### Configuration (`config.local.json`)

All fields are optional; defaults are shown in [config.example.json](config.example.json):

- `port` / `host`: server bind address (strictly loopback only; default `127.0.0.1:4173` plus `[::1]:4173`)
- `t3Origin`: pin a specific T3 Code origin instead of auto-reading `~/.t3/userdata/server-runtime.json`
- `t3BundleId` / `t3Bin`: macOS app bundle ID for deep links and `t3` CLI binary name
- `environmentAliases`: map T3 Code environment IDs to friendly machine labels
- `summaryModelSelection`: optional `{ provider, model, options }` override for the on-demand status summarizer (defaults to `claudeAgent` / `claude-haiku-5-5` with `{ effort: "low" }`, falling back to T3's default model)
- `allowedOrigins`, `allowedHosts`, `allowedTailscaleUsers`: opt-in allowlists for exposing the loopback server behind a reverse proxy such as Tailscale Serve

### Connect to T3 Code

Everything is behind the status pill at the top left.

1. **Connect T3 (OAuth).** Click the pill, then `Connect T3 (OAuth)`. T3 Code shows its own approval page; approve it (choose full access if you want to message full-access threads) and you land back here. If the approval page stays blank inside an embedded preview, do this one step in a normal browser tab. The pill reads `Live · MCP`. T3 issues the token for about 30 days with no refresh, so repeat this when the pill says `Connect T3` again.
2. **Enable Instant Push** (optional). Click the pill, then `Enable Instant Push`. This runs `t3 auth session issue --scope orchestration:read` once to get a read-only token for T3 Code's local push feed. The pill reads `Live · Push+MCP`, and local changes arrive as they happen instead of every couple of seconds.

`Sync now` in the same popover forces a full refresh of every machine.

## How it works

| | Stage 1: MCP client | Stage 2: push feed |
|---|---|---|
| Module | `lib/t3-mcp.mjs` | `lib/t3-shell-feed.mjs` |
| T3 Code door | Streamable HTTP MCP at `<t3-origin>/mcp` | WebSocket `orchestration.subscribeShell` at `<t3-origin>/ws` |
| Credential | OAuth 2.1 + PKCE, approved in the browser | Read-only session token from the `t3` CLI |
| Covers | Local and linked remote machines, all controls, Quick Peek | Local machine only, read-only |
| Freshness | Polls about every 2 s locally and 5 s per remote, plus a full sweep each minute | Pushed as it happens |

- The T3 Code server address is read from `~/.t3/userdata/server-runtime.json` on every connect, so a T3 restart on another port is picked up. Set `t3Origin` in `config.local.json` to pin it.
- Polling only runs while at least one browser tab has the page open. With no tab open the server makes no requests.
- While the push feed is connected, the local fast poll is paused and local rows come from the feed, which also knows about unread threads, pending approvals and titles being regenerated. If the feed drops or T3 Code changes its internal protocol, local polling resumes by itself and the pill falls back to `Live · MCP`.
- The push feed uses T3 Code's internal WebSocket protocol, which can change between T3 Code releases. The MCP path is the documented one for outside clients and is all you need.
- "LLM-free" describes normal viewing and live updates. `Summarize` runs a single fresh-context turn on a hidden Scratch helper thread (auto-archived after use), `Auto-rename` asks T3 Code to run its title model, and sending a message starts a turn on that thread.

## Privacy and security

- `config.local.json` and everything under `data/` are gitignored: machine IDs, friendly labels, session snapshots, cached summaries (`data/summaries.json`), and the credential files (`data/t3-mcp-token.json`, `data/t3-feed-token.json`, both written with mode `600`).
- Credentials stay in the Node process. They are never sent to the browser, and T3 Code's `/mcp` endpoint refuses browser-origin requests anyway.
- The server binds strictly to loopback and refuses API requests whose `Origin` or `Host` is not this page (or an explicitly configured `allowedOrigins` / `allowedHosts` entry, plus `allowedTailscaleUsers` when set).
- To disconnect, delete the credential file and restart; revoke the sessions in T3 Code (`t3 auth session list`) if you want them gone server-side too.

## Endpoints

- `GET /api/state`: current snapshot, display config and live status
- `GET /api/events`: Server-Sent Events (`snapshot`, `status`, `summaries`)
- `POST /api/state`: push a snapshot by hand (`{ snapshot }`), useful for demos and tests; live sources overwrite it on their next change
- `POST /api/focus-thread`: focus `{ environmentId, threadId }` in T3 Code Desktop
- `POST /api/thread-show`: latest messages of a thread (Quick Peek)
- `POST /api/thread-action`: run one control, `{ action, environmentId, threadId, payload }`
- `POST /api/thread-batch-action`: settle, archive or settle & archive many threads, `{ action: 'settle' | 'archive' | 'settle_archive', targets: [{ environmentId, threadId }] }` (max 500)
- `GET /api/summaries`: list cached thread/overview summaries
- `POST /api/summarize`: generate or return a cached summary (`{ scope: 'thread' | 'overview', environmentId, threadId, force }`)
- `GET /api/t3/status` · `POST /api/t3/connect` · `GET /oauth/callback` · `POST /api/t3/feed-connect` · `POST /api/t3/sync`

## Tests

```bash
npm test
```

The tests start mock T3 Code OAuth, MCP and WebSocket servers on random loopback ports. They never contact a real T3 Code server and never create credentials.

## License

[MIT](LICENSE)
