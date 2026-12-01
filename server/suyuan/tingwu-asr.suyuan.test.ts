import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

import { createUpgrades } from "../routes/upgrades.ts";
import { PASS } from "../routes/table.ts";
import {
  combineTranscript,
  createTingwuAsrRoutes,
  loadTingwuCredentials,
  polishTranscript,
  signTingwuRequest,
  type AsrSessionCallbacks,
  type TingwuCredentials,
} from "./tingwu-asr.ts";
import {
  applySpeechReplacements,
  buildVolcAudioFrame,
  buildVolcFullRequestFrame,
  loadVolcAsrCredentials,
  parseVolcServerFrame,
} from "./volc-asr.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
});

describe("tingwu-asr helpers", () => {
  it("loads credentials from env or dataDir/tingwu.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-tingwu-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const fromEnv = loadTingwuCredentials(dir, {
      OMB_TINGWU_ACCESS_KEY_ID: "id1",
      OMB_TINGWU_ACCESS_KEY_SECRET: "sec1",
      OMB_TINGWU_APP_KEY: "app1",
      OMB_TINGWU_PHRASE_ID: "phr1",
    });
    expect(fromEnv).toEqual({
      accessKeyId: "id1",
      accessKeySecret: "sec1",
      appKey: "app1",
      phraseId: "phr1",
    });

    writeFileSync(
      join(dir, "tingwu.json"),
      JSON.stringify({ access_key_id: "id2", access_key_secret: "sec2", app_key: "app2", phrase_id: "phr2" }),
    );
    const fromFile = loadTingwuCredentials(dir, {});
    expect(fromFile).toEqual({
      accessKeyId: "id2",
      accessKeySecret: "sec2",
      appKey: "app2",
      phraseId: "phr2",
    });
  });

  it("combines finalized sentences with live partial without losing earlier text", () => {
    expect(combineTranscript([], "帮我查")).toBe("帮我查");
    expect(combineTranscript(["第一句。"], "第二句")).toBe("第一句。第二句");
    expect(combineTranscript(["第一句。", "第二句。"], "")).toBe("第一句。第二句。");
    expect(polishTranscript("  帮我查一下   今天下午。  ")).toBe("帮我查一下 今天下午。");
  });

  it("signs Tingwu ACS PUT requests with HMAC-SHA1 Authorization and Content-MD5", () => {
    const headers = signTingwuRequest(
      { accessKeyId: "ak", accessKeySecret: "sk", appKey: "app" },
      "PUT",
      "/openapi/tingwu/v2/tasks?type=realtime",
      Buffer.from('{"a":1}'),
      "Tue, 01 Dec 2026 10:00:00 GMT",
      "nonce123",
    );
    expect(headers.Authorization).toMatch(/^acs ak:[A-Za-z0-9+/=]+$/);
    expect(headers["Content-MD5"]).toBeTruthy();
    expect(headers["x-acs-version"]).toBe("2023-09-30");
  });

  it("builds and parses Volcengine Doubao 2.0 binary frames and credentials", async () => {
    const { gzipSync } = await import("node:zlib");
    const dir = mkdtempSync(join(tmpdir(), "omb-volc-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, "volc-asr.json"),
      JSON.stringify({ api_key: "vk", app_id: "12345", resource_id: "volc.seedasr.sauc.duration" }),
    );
    expect(loadVolcAsrCredentials(dir, {})).toEqual({
      apiKey: "vk",
      appId: "12345",
      resourceId: "volc.seedasr.sauc.duration",
    });

    const reqFrame = buildVolcFullRequestFrame({ hello: "world" });
    expect(reqFrame[0]).toBe(0x11);
    expect(reqFrame[1]).toBe(0x10);
    const audioFrame = buildVolcAudioFrame(Buffer.from([1, 2, 3, 4]), true);
    expect(audioFrame[1]).toBe(0x22);

    const body = gzipSync(Buffer.from(JSON.stringify({ result: { text: "发给荔枝。" } }), "utf8"));
    const header = Buffer.from([0x11, 0x93, 0x11, 0x00]);
    const seq = Buffer.alloc(4);
    seq.writeInt32BE(-1, 0);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length, 0);
    expect(parseVolcServerFrame(Buffer.concat([header, seq, len, body]))).toEqual({
      kind: "response",
      isLast: true,
      text: "发给荔枝。",
    });
    expect(applySpeechReplacements("打开我的 Cloud Code 去弄好这个东西。")).toBe(
      "打开我的 Claude Code 去弄好这个东西。",
    );
    expect(applySpeechReplacements("用 t3 code 调一下猫丝波特和 First Main")).toBe(
      "用 T3 Code 调一下MausBot和 Firstmate",
    );
  });
});

describe("tingwu-asr HTTP & WebSocket routes", () => {
  async function startTestServer(opts: {
    owner?: boolean;
    creds?: TingwuCredentials | null;
    onSession?: (cbs: AsrSessionCallbacks) => {
      audio: Buffer[];
      stopped: { value: boolean };
      cancelled: { value: boolean };
    };
  }) {
    const upgrades = createUpgrades();
    const audioChunks: Buffer[] = [];
    const stopped = { value: false };
    const cancelled = { value: false };
    let capturedCbs: AsrSessionCallbacks | null = null;

    const asr = createTingwuAsrRoutes({
      dataDir: tmpdir(),
      isOwner: () => opts.owner ?? true,
      getCredentials: () => (opts.creds === undefined ? { accessKeyId: "a", accessKeySecret: "b", appKey: "c" } : opts.creds),
      createSession: async (_creds, callbacks) => {
        capturedCbs = callbacks;
        const custom = opts.onSession?.(callbacks);
        queueMicrotask(() => callbacks.onReady());
        return {
          sendAudio(pcm) {
            audioChunks.push(pcm);
            custom?.audio.push(pcm);
          },
          async stop() {
            stopped.value = true;
            if (custom) custom.stopped.value = true;
            callbacks.onFinal("整理后的最终文字。");
          },
          async cancel() {
            cancelled.value = true;
            if (custom) custom.cancelled.value = true;
          },
        };
      },
    });
    asr.attachUpgrades(upgrades);

    const handle = async (req: IncomingMessage, res: ServerResponse) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const result = await asr.route({
        req,
        res,
        path,
        method: req.method ?? "GET",
        auth: { kind: "loopback" },
        json: (r: ServerResponse, status: number, body: unknown) => {
          r.writeHead(status, { "content-type": "application/json" });
          r.end(JSON.stringify(body));
        },
        readBody: async () => "",
      } as never);
      if (result === PASS && !res.headersSent) {
        res.writeHead(404).end();
      }
    };

    const server = createServer((req, res) => void handle(req, res));
    upgrades.attach(server, handle);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    cleanups.push(async () => {
      asr.close();
      upgrades.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return {
      port,
      audioChunks,
      stopped,
      cancelled,
      getCallbacks: () => capturedCbs,
    };
  }

  it("reports availability on /api/suyuan/asr/status and enforces owner check", async () => {
    const s1 = await startTestServer({ owner: true });
    const r1 = await fetch(`http://127.0.0.1:${s1.port}/api/suyuan/asr/status`);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ available: true, provider: "tingwu" });

    const s2 = await startTestServer({ owner: false });
    const r2 = await fetch(`http://127.0.0.1:${s2.port}/api/suyuan/asr/status`);
    expect(r2.status).toBe(403);
  });

  it("streams PCM audio, emits live partials, and returns final text on stop", async () => {
    const srv = await startTestServer({});
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/suyuan/asr/stream`, {
      headers: { origin: `http://127.0.0.1:${srv.port}` },
    });
    const received: Array<{ type: string; text?: string }> = [];

    await new Promise<void>((resolve, reject) => {
      ws.on("error", reject);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { type: string; text?: string };
        received.push(msg);
        if (msg.type === "ready") {
          ws.send(Buffer.alloc(3200, 1));
          srv.getCallbacks()?.onPartial("帮我查一下3.0");
          srv.getCallbacks()?.onPartial("帮我查一下3点05分");
          ws.send(JSON.stringify({ type: "stop" }));
        }
        if (msg.type === "final") resolve();
      });
    });

    expect(srv.audioChunks.length).toBeGreaterThan(0);
    expect(srv.stopped.value).toBe(true);
    expect(received.map((m) => m.type)).toEqual(["ready", "partial", "partial", "final"]);
    expect(received[2]?.text).toBe("帮我查一下3点05分");
    expect(received[3]?.text).toBe("整理后的最终文字。");
  });

  it("cancels upstream session cleanly on cancel command", async () => {
    const srv = await startTestServer({});
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/suyuan/asr/stream`, {
      headers: { origin: `http://127.0.0.1:${srv.port}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.on("error", reject);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { type: string };
        if (msg.type === "ready") ws.send(JSON.stringify({ type: "cancel" }));
      });
      ws.on("close", () => resolve());
    });
    expect(srv.cancelled.value).toBe(true);
    expect(srv.stopped.value).toBe(false);
  });

  it("rejects cross-origin WebSocket upgrades with 403", async () => {
    const srv = await startTestServer({});
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/suyuan/asr/stream`, {
      headers: { origin: "https://evil.example" },
    });
    const status = await new Promise<number>((resolve) => {
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => resolve(200));
    });
    expect(status).toBe(403);
  });
});
