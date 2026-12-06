// suyuan fork: close public pairing endpoints by default so internet scanners cannot probe codes, while leaving
// existing signed-in sessions and local loopback calls untouched. The host owner can open a short-lived window
// (5 minutes by default, auto-expiring) via local loopback route /api/suyuan/public-pairing.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { json } from "../harness/http.ts";
import { isLoopbackHost, isProxied, requestSource, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";

export const PUBLIC_PAIRING_FILE = "suyuan-public-pairing.json";
export const PUBLIC_PAIRING_ROUTE = "/api/suyuan/public-pairing";
export const DEFAULT_PUBLIC_PAIRING_WINDOW_MS = 5 * 60_000;
export const MIN_PUBLIC_PAIRING_WINDOW_MS = 60_000;
export const MAX_PUBLIC_PAIRING_WINDOW_MS = 60 * 60_000;

const PUBLIC_PAIRING_PATHS = new Set(["/api/auth/pair", "/api/pair", "/api/auth/cli-login"]);

interface GateFile {
  version: 1;
  openedAt: number;
  openUntil: number;
}

export interface PublicPairingStatus {
  enabled: boolean;
  open: boolean;
  openedAt: number | null;
  openUntil: number | null;
  remainingSec: number;
  defaultMinutes: number;
}

export interface PublicPairingGate {
  enabled(): boolean;
  isOpen(): boolean;
  status(): PublicPairingStatus;
  open(ttlMs?: number): PublicPairingStatus;
  close(): PublicPairingStatus;
  refuse(req: IncomingMessage, res: ServerResponse, method: string, path: string, cloudOrHosted: boolean): boolean;
}

export function isRemotePairingRequest(req: IncomingMessage): boolean {
  return isProxied(req) || !isLoopbackHost(req.headers.host);
}

export function parseWindowMs(body: unknown): number | { error: string } {
  if (body === null || body === undefined) return DEFAULT_PUBLIC_PAIRING_WINDOW_MS;
  if (typeof body !== "object" || Array.isArray(body)) return { error: "request body must be a JSON object" };
  const record = body as Record<string, unknown>;
  if (record.ttlMs !== undefined) {
    if (typeof record.ttlMs !== "number" || !Number.isFinite(record.ttlMs) || record.ttlMs < MIN_PUBLIC_PAIRING_WINDOW_MS || record.ttlMs > MAX_PUBLIC_PAIRING_WINDOW_MS) {
      return { error: "ttlMs must be between 60000 (1 minute) and 3600000 (60 minutes)" };
    }
    return Math.round(record.ttlMs);
  }
  if (record.minutes !== undefined) {
    if (typeof record.minutes !== "number" || !Number.isFinite(record.minutes) || record.minutes < 1 || record.minutes > 60) {
      return { error: "minutes must be a number between 1 and 60" };
    }
    return Math.round(record.minutes * 60_000);
  }
  return DEFAULT_PUBLIC_PAIRING_WINDOW_MS;
}

export function createPublicPairingGate(options: {
  dataDir: string;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}): PublicPairingGate {
  const file = join(options.dataDir, PUBLIC_PAIRING_FILE);
  const now = options.now ?? Date.now;
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.warn(line));

  const enabled = () => env.OMB_PUBLIC_PAIRING_GATE !== "0";

  const clearFile = () => {
    try {
      rmSync(file, { force: true });
    } catch {
      // Ignore concurrent deletion.
    }
  };

  const readActive = (): GateFile | null => {
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<GateFile>;
      if (parsed.version !== 1 || typeof parsed.openedAt !== "number" || typeof parsed.openUntil !== "number") {
        clearFile();
        return null;
      }
      if (parsed.openUntil <= now()) {
        clearFile();
        return null;
      }
      return { version: 1, openedAt: parsed.openedAt, openUntil: parsed.openUntil };
    } catch {
      return null;
    }
  };

  const writeActive = (record: GateFile) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp.${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  };

  const status = (): PublicPairingStatus => {
    const isEnabled = enabled();
    const active = readActive();
    const open = !isEnabled || active !== null;
    const remainingSec = active ? Math.max(1, Math.ceil((active.openUntil - now()) / 1000)) : 0;
    return {
      enabled: isEnabled,
      open,
      openedAt: active?.openedAt ?? null,
      openUntil: active?.openUntil ?? null,
      remainingSec,
      defaultMinutes: DEFAULT_PUBLIC_PAIRING_WINDOW_MS / 60_000,
    };
  };

  const openWindow = (ttlMs = DEFAULT_PUBLIC_PAIRING_WINDOW_MS): PublicPairingStatus => {
    const bounded = Math.min(MAX_PUBLIC_PAIRING_WINDOW_MS, Math.max(MIN_PUBLIC_PAIRING_WINDOW_MS, Math.round(ttlMs)));
    const at = now();
    writeActive({ version: 1, openedAt: at, openUntil: at + bounded });
    return status();
  };

  const closeWindow = (): PublicPairingStatus => {
    clearFile();
    return status();
  };

  const isOpen = (): boolean => !enabled() || readActive() !== null;

  const refuse = (req: IncomingMessage, res: ServerResponse, method: string, path: string, cloudOrHosted: boolean): boolean => {
    if (cloudOrHosted || method !== "POST" || !PUBLIC_PAIRING_PATHS.has(path)) return false;
    if (!enabled() || !isRemotePairingRequest(req) || readActive() !== null) return false;
    log(`public pairing blocked from ${requestSource(req)}: ${method} ${path}`);
    json(res, 403, {
      error: "Public pairing is closed. Open a temporary pairing window from the host first.",
      code: "pairing_disabled",
    });
    return true;
  };

  return { enabled, isOpen, status, open: openWindow, close: closeWindow, refuse };
}

function isLocalOwnerLoopback(auth: RequestAuth): boolean {
  return auth.kind === "loopback" && auth.trust !== "service";
}

export function createPublicPairingRoutes(deps: { gate: () => PublicPairingGate }): RouteHandler {
  return async ({ req, res, path, method, auth, json: sendJson, readBody }) => {
    if (path !== PUBLIC_PAIRING_ROUTE && path !== `${PUBLIC_PAIRING_ROUTE}/close`) return PASS;
    if (!isLocalOwnerLoopback(auth)) {
      return sendJson(res, 403, { error: "Only local host loopback may manage the public pairing window" });
    }
    const gate = deps.gate();
    if (path === `${PUBLIC_PAIRING_ROUTE}/close`) {
      if (method !== "POST") return sendJson(res, 405, { error: "POST only" });
      return sendJson(res, 200, { ok: true, ...gate.close() });
    }
    if (method === "GET") return sendJson(res, 200, gate.status());
    if (method === "DELETE") return sendJson(res, 200, { ok: true, ...gate.close() });
    if (method === "POST") {
      const body = await readBody(req, 4096);
      const parsed = parseWindowMs(body);
      if (typeof parsed !== "number") return sendJson(res, 400, parsed);
      return sendJson(res, 200, { ok: true, ...gate.open(parsed) });
    }
    return sendJson(res, 405, { error: "GET, POST, or DELETE only" });
  };
}

const gates = new Map<string, PublicPairingGate>();

export function publicPairingGateFor(dataDir: string): PublicPairingGate {
  let gate = gates.get(dataDir);
  if (!gate) gates.set(dataDir, (gate = createPublicPairingGate({ dataDir })));
  return gate;
}
