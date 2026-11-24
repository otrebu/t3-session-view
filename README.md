# T3 Session View

A lightweight, zero-dependency local web app for visualizing and jumping between **T3 Code** sessions across local and linked remote environments, with **WebMCP** built in.

## Features
- **3 switchable tree views** (`1` Outline · `2` Spatial Graph · `3` Finder Miller Columns)
- **Zero-modal jump into T3 Code Desktop** via `POST /api/focus-thread` → `t3code://threads/<environmentId>/<threadId>`
- **Fast filtering** (`Live` / `Active` / `All`, plus a compact `Filters` popover (`f`) for Subagents, Machine, Status, and Recency, and `/` search)
- **Live SSE updates** (`POST /api/state` broadcasts immediately to open tabs)
- **WebMCP tool registry** (`navigator.modelContext` when available + `window.__webmcp` bridge)

## Setup

```bash
cp config.example.json config.local.json
# Optional: map your T3 Code environment IDs to friendly labels in config.local.json
npm run dev
```

Open `http://localhost:4173/` in T3 Code's Preview pane or a side-by-side browser window.

> `config.local.json` and `data/snapshot.json` are gitignored so machine IDs, friendly labels, and session snapshots stay local.

## Endpoints
- `GET /api/state` — Current snapshot, pending actions, and display config
- `POST /api/state` — Push a fresh snapshot (`{ snapshot }`), persisted to `data/snapshot.json` and broadcast over SSE (`/api/events`)
- `POST /api/focus-thread` — Validates `{ environmentId, threadId }` against the loaded snapshot and focuses that thread in T3 Code Desktop
