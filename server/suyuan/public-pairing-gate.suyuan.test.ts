import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-omb.ts";
import { PASS } from "../routes/table.ts";
import {
  createPublicPairingGate,
  createPublicPairingRoutes,
  DEFAULT_PUBLIC_PAIRING_WINDOW_MS,
  PUBLIC_PAIRING_ROUTE,
} from "./public-pairing-gate.ts";

function fakeReq(headers: Record<string, string>, remoteAddress = "127.0.0.1"): IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as IncomingMessage;
}

function fakeRes() {
  let status = 0;
  let body = "";
  const res = {
    writeHead(code: number) {
      status = code;
      return res;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
      return res;
    },
    setHeader() {},
    getHeader() { return undefined; },
  } as unknown as ServerResponse;
  return {
    res,
    status: () => status,
    body: () => (body ? JSON.parse(body) : null),
  };
}

describe("suyuan public pairing gate (unit)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const makeDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-public-pairing-"));
    dirs.push(dir);
    return dir;
  };

  it("blocks remote pairing by default, allows loopback/cloud, and auto-closes when the temporary window expires", () => {
    const dir = makeDir();
    let clock = 1_700_000_000_000;
    const logs: string[] = [];
    const gate = createPublicPairingGate({ dataDir: dir, now: () => clock, env: {}, log: (l) => logs.push(l) });

    expect(gate.status()).toMatchObject({ enabled: true, open: false, remainingSec: 0, defaultMinutes: 5 });

    // Remote requests over proxy or non-loopback Host are blocked on all public pairing paths.
    for (const path of ["/api/auth/pair", "/api/pair", "/api/auth/cli-login"]) {
      const reply = fakeRes();
      const blocked = gate.refuse(
        fakeReq({ host: "bot.tokenic.cn", "x-forwarded-for": "185.66.91.231" }),
        reply.res,
        "POST",
        path,
        false,
      );
      expect(blocked, path).toBe(true);
      expect(reply.status()).toBe(403);
      expect(reply.body()).toMatchObject({ code: "pairing_disabled" });
    }
    expect(logs).toHaveLength(3);
    expect(logs[0]).toContain("185.66.91.231");

    // Local loopback stays allowed without opening the public window.
    expect(gate.refuse(fakeReq({ host: "127.0.0.1:8799" }), fakeRes().res, "POST", "/api/auth/pair", false)).toBe(false);
    // Cloud/hosted deployments stay untouched.
    expect(gate.refuse(fakeReq({ host: "bot.tokenic.cn", "x-forwarded-for": "1.2.3.4" }), fakeRes().res, "POST", "/api/auth/pair", true)).toBe(false);

    // Opening the default 5-minute window lets remote pairing through and persists across gate instances.
    const opened = gate.open();
    expect(opened).toMatchObject({ open: true, openUntil: clock + DEFAULT_PUBLIC_PAIRING_WINDOW_MS, remainingSec: 300 });
    expect(gate.refuse(fakeReq({ host: "bot.tokenic.cn", "x-forwarded-for": "185.66.91.231" }), fakeRes().res, "POST", "/api/auth/pair", false)).toBe(false);

    const reloaded = createPublicPairingGate({ dataDir: dir, now: () => clock, env: {}, log: () => {} });
    expect(reloaded.isOpen()).toBe(true);

    // After 5 minutes it closes automatically without needing a background timer.
    clock += DEFAULT_PUBLIC_PAIRING_WINDOW_MS;
    expect(reloaded.isOpen()).toBe(false);
    expect(reloaded.status()).toMatchObject({ open: false, openUntil: null, remainingSec: 0 });
    const afterExpiry = fakeRes();
    expect(reloaded.refuse(fakeReq({ host: "bot.tokenic.cn", "x-forwarded-for": "185.66.91.231" }), afterExpiry.res, "POST", "/api/auth/pair", false)).toBe(true);
    expect(afterExpiry.status()).toBe(403);
  });

  it("supports immediate close and env override", () => {
    const dir = makeDir();
    const gate = createPublicPairingGate({ dataDir: dir, now: () => 1_000_000, env: {}, log: () => {} });
    gate.open(10 * 60_000);
    expect(gate.isOpen()).toBe(true);
    expect(gate.close()).toMatchObject({ open: false, remainingSec: 0 });
    expect(gate.isOpen()).toBe(false);

    const disabledGate = createPublicPairingGate({ dataDir: dir, env: { OMB_PUBLIC_PAIRING_GATE: "0" }, log: () => {} });
    expect(disabledGate.status()).toMatchObject({ enabled: false, open: true });
    expect(disabledGate.refuse(fakeReq({ host: "bot.tokenic.cn", "x-forwarded-for": "1.2.3.4" }), fakeRes().res, "POST", "/api/auth/pair", false)).toBe(false);
  });

  it("restricts management routes to local owner loopback only", async () => {
    const dir = makeDir();
    let clock = 5_000_000;
    const gate = createPublicPairingGate({ dataDir: dir, now: () => clock, env: {}, log: () => {} });
    const handler = createPublicPairingRoutes({ gate: () => gate });

    const call = async (method: string, path: string, auth: any, body?: unknown) => {
      const out = { status: 0, body: null as any };
      const res = await handler({
        req: {} as IncomingMessage,
        res: {} as ServerResponse,
        url: new URL(`http://127.0.0.1:8799${path}`),
        path,
        method,
        auth,
        json: (_r, status, data) => { out.status = status; out.body = data; },
        readBody: async () => body ?? null,
      });
      return res === PASS ? { passed: true as const } : { passed: false as const, ...out };
    };

    expect(await call("GET", "/api/other", { kind: "loopback", scopes: ["admin", "client"] })).toEqual({ passed: true });

    // Even a remote admin session or service-trust loopback cannot open the public pairing window.
    for (const auth of [
      { kind: "session", via: "bearer", scopes: ["admin", "client"], session: { id: "s1" } },
      { kind: "loopback", trust: "service", scopes: ["client"] },
    ]) {
      const denied = await call("POST", PUBLIC_PAIRING_ROUTE, auth, { minutes: 5 });
      expect(denied).toMatchObject({ passed: false, status: 403 });
    }

    const owner = { kind: "loopback", scopes: ["admin", "client"] };
    expect(await call("GET", PUBLIC_PAIRING_ROUTE, owner)).toMatchObject({ status: 200, body: { open: false } });
    expect(await call("POST", PUBLIC_PAIRING_ROUTE, owner, { minutes: 0 })).toMatchObject({ status: 400 });
    expect(await call("POST", PUBLIC_PAIRING_ROUTE, owner, { minutes: 10 })).toMatchObject({
      status: 200,
      body: { ok: true, open: true, remainingSec: 600 },
    });
    expect(await call("DELETE", PUBLIC_PAIRING_ROUTE, owner)).toMatchObject({
      status: 200,
      body: { ok: true, open: false, remainingSec: 0 },
    });
    expect(await call("POST", PUBLIC_PAIRING_ROUTE, owner, {})).toMatchObject({
      status: 200,
      body: { ok: true, open: true, remainingSec: 300 },
    });
    expect(await call("POST", `${PUBLIC_PAIRING_ROUTE}/close`, owner)).toMatchObject({
      status: 200,
      body: { ok: true, open: false, remainingSec: 0 },
    });
  });
});

describe("suyuan public pairing gate (isolated server e2e)", () => {
  let fixture: VerificationServer | undefined;
  afterEach(async () => {
    if (fixture) await fixture.close();
    fixture = undefined;
  });

  it("keeps existing paired sessions working while blocking unwindowed public pairing and supporting open/close", async () => {
    fixture = await launchVerificationServer({ OMB_DEV_TRUST_LOCAL_BROWSER: "0" });
    const { url } = fixture.info;
    const proxiedHeaders = {
      "content-type": "application/json",
      "x-forwarded-for": "185.66.91.231",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "bot.tokenic.cn",
    };

    // 1. Existing device already paired before public gate enforcement (paired via host loopback).
    const existingCode = await (await fetch(`${url}/api/auth/pairing`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "Existing iPhone", scopes: ["admin", "client"] }),
    })).json() as { code: string };
    const existingSession = await (await fetch(`${url}/api/auth/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: existingCode.code, label: "Existing iPhone" }),
    })).json() as { token: string };
    expect(existingSession.token).toMatch(/^omb_sess_/);

    // 2. Existing signed-in session still reads & writes normally over the public proxy when gate is closed.
    const proxiedRead = await fetch(`${url}/api/bots`, {
      headers: { ...proxiedHeaders, authorization: `Bearer ${existingSession.token}` },
    });
    expect(proxiedRead.status).toBe(200);

    // Remote admin session cannot open the public pairing gate itself.
    const remoteOpenAttempt = await fetch(`${url}${PUBLIC_PAIRING_ROUTE}`, {
      method: "POST",
      headers: { ...proxiedHeaders, authorization: `Bearer ${existingSession.token}` },
      body: JSON.stringify({ minutes: 5 }),
    });
    expect(remoteOpenAttempt.status).toBe(403);

    // 3. Mint a real code, then prove public /api/auth/pair and /api/pair are blocked with 403 without consuming it.
    const nextCode = await (await fetch(`${url}/api/auth/pairing`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "New iPad", scopes: ["admin", "client"] }),
    })).json() as { code: string; credential: string };

    const blockedWeb = await fetch(`${url}/api/auth/pair`, {
      method: "POST",
      headers: proxiedHeaders,
      body: JSON.stringify({ code: nextCode.code, label: "Attacker" }),
    });
    expect(blockedWeb.status).toBe(403);
    expect(await blockedWeb.json()).toMatchObject({ code: "pairing_disabled" });

    const blockedCompanion = await fetch(`${url}/api/pair`, {
      method: "POST",
      headers: proxiedHeaders,
      body: JSON.stringify({ credential: nextCode.credential, deviceName: "Attacker" }),
    });
    expect(blockedCompanion.status).toBe(403);

    // 4. Open temporary window from local loopback -> public pairing succeeds with the still-valid code.
    const opened = await fetch(`${url}${PUBLIC_PAIRING_ROUTE}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ minutes: 5 }),
    });
    expect(opened.status).toBe(200);
    expect(await opened.json()).toMatchObject({ ok: true, open: true });

    const allowedWeb = await fetch(`${url}/api/auth/pair`, {
      method: "POST",
      headers: proxiedHeaders,
      body: JSON.stringify({ code: nextCode.code, label: "New iPad" }),
    });
    expect(allowedWeb.status).toBe(200);
    expect((await allowedWeb.json() as { token: string }).token).toMatch(/^omb_sess_/);

    // 5. Close window from local loopback -> public pairing is immediately refused again.
    const closed = await fetch(`${url}${PUBLIC_PAIRING_ROUTE}`, { method: "DELETE" });
    expect(closed.status).toBe(200);
    expect(await closed.json()).toMatchObject({ ok: true, open: false });

    const blockedAgain = await fetch(`${url}/api/auth/pair`, {
      method: "POST",
      headers: proxiedHeaders,
      body: JSON.stringify({ code: "AAAA-BBBB-CCCC" }),
    });
    expect(blockedAgain.status).toBe(403);
  }, 60_000);
});
