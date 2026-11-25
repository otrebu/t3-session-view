import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_T3_ORIGIN = 'http://127.0.0.1:3773';

export function defaultRuntimeFile() {
  return path.join(os.homedir(), '.t3', 'userdata', 'server-runtime.json');
}

function normalizeOrigin(value) {
  if (!value || typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Resolve the local T3 Code server origin.
 *
 * Order: explicit `origin` (tests / pinned setups) → the running server's own
 * `server-runtime.json` (`origin`, else `host` + `port`) → `fallbackOrigin`.
 * Re-read on every call so a T3 restart on a new port is picked up.
 */
export function resolveT3Origin({ origin, runtimeFile, fallbackOrigin } = {}) {
  const explicit = normalizeOrigin(origin);
  if (explicit) return explicit;

  try {
    const runtime = JSON.parse(fs.readFileSync(runtimeFile || defaultRuntimeFile(), 'utf8'));
    const fromOrigin = normalizeOrigin(runtime.origin);
    if (fromOrigin) return fromOrigin;
    if (runtime.port) {
      const host = runtime.host && runtime.host !== '0.0.0.0' ? runtime.host : '127.0.0.1';
      const fromParts = normalizeOrigin(`http://${host.includes(':') ? `[${host}]` : host}:${runtime.port}`);
      if (fromParts) return fromParts;
    }
  } catch {
    // No running server recorded; fall through.
  }

  return normalizeOrigin(fallbackOrigin) || DEFAULT_T3_ORIGIN;
}
