// suyuan fork (FORK.md): real-time voice-to-text proxy backed by Alibaba Cloud Tongyi Tingwu realtime ASR.
// Credentials stay strictly on the server; the browser streams 16 kHz mono Int16 PCM over an authenticated same-origin
// WebSocket (/api/suyuan/asr/stream) and receives live partial updates, finalized sentences, and a polished final text.
import { createHmac, createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";

import { isSameOrigin, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import type { Upgrades } from "../routes/upgrades.ts";
import { learnCorrection, undoLearnedCorrection } from "./asr-vocab.ts";
import { createLiveVolcAsrSession, loadVolcAsrCredentials, type VolcAsrCredentials } from "./volc-asr.ts";

const STATUS_PATH = "/api/suyuan/asr/status";
const STREAM_PATH = "/api/suyuan/asr/stream";
const LEARN_PATH = "/api/suyuan/asr/learn";
const UNDO_PATH = "/api/suyuan/asr/undo";
const TINGWU_HOST = "tingwu.cn-beijing.aliyuncs.com";
const TINGWU_PATH = "/openapi/tingwu/v2/tasks";

const MAX_MESSAGE_BYTES = 128 * 1024;
const MAX_EARLY_PCM_BYTES = 512 * 1024;
const MAX_SESSION_MS = 180_000;
const IDLE_AUDIO_MS = 25_000;
const STOP_WAIT_MS = 7_000;
const MAX_CONCURRENT_SESSIONS = 4;

export interface TingwuCredentials {
  accessKeyId: string;
  accessKeySecret: string;
  appKey: string;
  phraseId?: string;
}

export interface AsrSessionCallbacks {
  onReady(): void;
  onPartial(text: string): void;
  onSentence(text: string): void;
  onFinal(text: string): void;
  onError(message: string): void;
}

export interface AsrUpstreamSession {
  sendAudio(pcm: Buffer): void;
  stop(): Promise<void>;
  cancel(): Promise<void>;
}

export type AsrSessionFactory = (
  creds: TingwuCredentials,
  callbacks: AsrSessionCallbacks,
) => Promise<AsrUpstreamSession>;

/** Load Tingwu credentials from env, explicit file path, dataDir/tingwu.json, or ~/.config/bean-inbox/tingwu.json. */
export function loadTingwuCredentials(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): TingwuCredentials | null {
  const envId = env.OMB_TINGWU_ACCESS_KEY_ID?.trim();
  const envSecret = env.OMB_TINGWU_ACCESS_KEY_SECRET?.trim();
  const envAppKey = env.OMB_TINGWU_APP_KEY?.trim();
  const envPhrase = env.OMB_TINGWU_PHRASE_ID?.trim() || undefined;
  if (envId && envSecret && envAppKey) {
    return {
      accessKeyId: envId,
      accessKeySecret: envSecret,
      appKey: envAppKey,
      ...(envPhrase ? { phraseId: envPhrase } : {}),
    };
  }
  const candidates = [
    env.OMB_TINGWU_CRED_PATH?.trim(),
    join(dataDir, "tingwu.json"),
    join(homedir(), ".config", "bean-inbox", "tingwu.json"),
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
      const accessKeyId = typeof raw.access_key_id === "string" ? raw.access_key_id.trim() : "";
      const accessKeySecret = typeof raw.access_key_secret === "string" ? raw.access_key_secret.trim() : "";
      const appKey = typeof raw.app_key === "string" ? raw.app_key.trim() : "";
      const phraseId =
        envPhrase ||
        (typeof raw.phrase_id === "string" && raw.phrase_id.trim() ? raw.phrase_id.trim() : undefined);
      if (accessKeyId && accessKeySecret && appKey) {
        return { accessKeyId, accessKeySecret, appKey, ...(phraseId ? { phraseId } : {}) };
      }
    } catch {
      // Malformed file: skip cleanly rather than crashing requests.
    }
  }
  return null;
}

/** Combine finalized sentences and the current in-progress hypothesis without dropping earlier sentences. */
export function combineTranscript(sentences: readonly string[], partial: string): string {
  const cleanSentences = sentences.map((s) => s.trim()).filter(Boolean);
  const cleanPartial = partial.trim();
  if (!cleanSentences.length) return cleanPartial;
  if (!cleanPartial) return cleanSentences.join("");
  return `${cleanSentences.join("")}${cleanPartial}`;
}

/** Light deterministic cleanup on the finalized transcript without rewriting meaning. */
export function polishTranscript(text: string): string {
  return text.replace(/[ \t]{2,}/g, " ").trim();
}

export function signTingwuRequest(
  creds: TingwuCredentials,
  method: string,
  resource: string,
  bodyBytes: Buffer,
  dateHeader: string,
  nonce: string,
): Record<string, string> {
  const contentMd5 = createHash("md5").update(bodyBytes).digest("base64");
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-MD5": contentMd5,
    "Content-Type": "application/json",
    Date: dateHeader,
    "x-acs-signature-method": "HMAC-SHA1",
    "x-acs-signature-nonce": nonce,
    "x-acs-signature-version": "1.0",
    "x-acs-version": "2023-09-30",
  };
  const acsHeaders = Object.keys(headers)
    .filter((k) => k.startsWith("x-acs-"))
    .sort()
    .map((k) => `${k}:${headers[k]}\n`)
    .join("");
  const toSign =
    [method, headers.Accept, headers["Content-MD5"], headers["Content-Type"], headers.Date].join("\n") +
    "\n" +
    acsHeaders +
    resource;
  const sig = createHmac("sha1", creds.accessKeySecret).update(toSign).digest("base64");
  headers.Authorization = `acs ${creds.accessKeyId}:${sig}`;
  return headers;
}

async function tingwuApiCall(
  creds: TingwuCredentials,
  query: Record<string, string>,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const qs = Object.keys(query)
    .sort()
    .map((k) => `${k}=${query[k]}`)
    .join("&");
  const resource = qs ? `${TINGWU_PATH}?${qs}` : TINGWU_PATH;
  const bodyBytes = Buffer.from(JSON.stringify(body), "utf8");
  const headers = signTingwuRequest(
    creds,
    "PUT",
    resource,
    bodyBytes,
    new Date().toUTCString(),
    randomUUID().replace(/-/g, ""),
  );
  const res = await fetch(`https://${TINGWU_HOST}${resource}`, {
    method: "PUT",
    headers,
    body: bodyBytes,
    signal: AbortSignal.timeout(15_000),
  });
  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    data = {};
  }
  return { ok: res.ok, status: res.status, data };
}

export async function createLiveTingwuSession(
  creds: TingwuCredentials,
  callbacks: AsrSessionCallbacks,
): Promise<AsrUpstreamSession> {
  const transcriptionParams: Record<string, unknown> = {
    OutputLevel: 2,
    DisfluencyRemovalEnabled: true,
    ...(creds.phraseId ? { PhraseId: creds.phraseId } : {}),
  };
  const made = await tingwuApiCall(
    creds,
    { type: "realtime" },
    {
      AppKey: creds.appKey,
      Input: {
        SourceLanguage: "cn",
        Format: "pcm",
        SampleRate: 16000,
        TaskKey: `omb${Date.now()}${randomUUID().slice(0, 6)}`,
      },
      Parameters: { Transcription: transcriptionParams },
    },
  );
  const payload = (made.data.Data ?? {}) as { TaskId?: string; MeetingJoinUrl?: string };
  const taskId = payload.TaskId;
  const joinUrl = payload.MeetingJoinUrl;
  if (!made.ok || !taskId || !joinUrl) {
    const msg = typeof made.data.Message === "string" ? made.data.Message : `HTTP ${made.status}`;
    throw new Error(`通义听悟创建任务失败：${msg}`);
  }

  const nlsTaskId = randomUUID().replace(/-/g, "");
  const nlsFrame = (name: string, body: Record<string, unknown> = {}) =>
    JSON.stringify({
      header: {
        message_id: randomUUID().replace(/-/g, ""),
        task_id: nlsTaskId,
        namespace: "SpeechTranscriber",
        name,
        appkey: "default",
      },
      payload: body,
    });

  let upstream: WebSocket | null = null;
  let started = false;
  let closed = false;
  let stopRequested = false;
  let restStopped = false;
  let earlyBytes = 0;
  const earlyChunks: Buffer[] = [];
  const sentences: string[] = [];
  let partial = "";
  let resolveDone: (() => void) | null = null;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const stopRestTask = async () => {
    if (restStopped) return;
    restStopped = true;
    try {
      await tingwuApiCall(
        creds,
        { type: "realtime", operation: "stop" },
        { AppKey: creds.appKey, Input: { TaskId: taskId } },
      );
    } catch {
      // Best-effort cleanup of the remote task.
    }
  };

  const finishDone = () => {
    if (!closed) closed = true;
    resolveDone?.();
  };

  upstream = new WebSocket(joinUrl, { handshakeTimeout: 10_000 });

  upstream.on("open", () => {
    if (closed || !upstream) return;
    upstream.send(
      nlsFrame("StartTranscription", {
        format: "pcm",
        sample_rate: 16000,
        enable_intermediate_result: true,
        enable_punctuation_prediction: true,
        enable_inverse_text_normalization: true,
      }),
    );
  });

  upstream.on("message", (raw, isBinary) => {
    if (isBinary || closed) return;
    let msg: { header?: { name?: string }; payload?: { result?: string } };
    try {
      msg = JSON.parse(raw.toString("utf8")) as typeof msg;
    } catch {
      return;
    }
    const name = msg.header?.name;
    const text = typeof msg.payload?.result === "string" ? msg.payload.result : "";
    if (name === "TranscriptionStarted") {
      started = true;
      callbacks.onReady();
      for (const chunk of earlyChunks.splice(0)) {
        if (upstream?.readyState === WebSocket.OPEN) upstream.send(chunk);
      }
      earlyBytes = 0;
      if (stopRequested && upstream?.readyState === WebSocket.OPEN) {
        upstream.send(nlsFrame("StopTranscription"));
      }
    } else if (name === "TranscriptionResultChanged") {
      partial = text;
      callbacks.onPartial(combineTranscript(sentences, partial));
    } else if (name === "SentenceEnd") {
      if (text.trim()) sentences.push(text.trim());
      partial = "";
      callbacks.onSentence(combineTranscript(sentences, ""));
    } else if (name === "TranscriptionCompleted") {
      const finalText = polishTranscript(combineTranscript(sentences, partial));
      callbacks.onFinal(finalText);
      finishDone();
      try {
        upstream?.close();
      } catch {
        // Ignore close race.
      }
    } else if (name === "TaskFailed") {
      callbacks.onError("语音识别任务异常中断，请重试");
      finishDone();
      try {
        upstream?.close();
      } catch {
        // Ignore close race.
      }
    }
  });

  upstream.on("error", () => {
    if (!closed) {
      callbacks.onError("连接通义语音服务失败，请检查网络");
      finishDone();
    }
  });

  upstream.on("close", () => {
    if (!closed && stopRequested) {
      const finalText = polishTranscript(combineTranscript(sentences, partial));
      callbacks.onFinal(finalText);
    }
    finishDone();
  });

  return {
    sendAudio(pcm: Buffer) {
      if (closed || stopRequested) return;
      if (!started) {
        if (earlyBytes + pcm.length <= MAX_EARLY_PCM_BYTES) {
          earlyChunks.push(pcm);
          earlyBytes += pcm.length;
        }
        return;
      }
      if (upstream?.readyState === WebSocket.OPEN) upstream.send(pcm);
    },
    async stop() {
      if (closed) {
        await stopRestTask();
        return;
      }
      stopRequested = true;
      if (started && upstream?.readyState === WebSocket.OPEN) {
        try {
          upstream.send(nlsFrame("StopTranscription"));
        } catch {
          // Will fall through to final emit below.
        }
      }
      const timeout = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, STOP_WAIT_MS);
        timer.unref();
      });
      await Promise.race([donePromise, timeout]);
      if (!closed) {
        const finalText = polishTranscript(combineTranscript(sentences, partial));
        callbacks.onFinal(finalText);
        finishDone();
      }
      try {
        upstream?.close();
      } catch {
        // Ignore close error.
      }
      await stopRestTask();
    },
    async cancel() {
      closed = true;
      earlyChunks.length = 0;
      finishDone();
      try {
        upstream?.terminate();
      } catch {
        // Ignore terminate error.
      }
      await stopRestTask();
    },
  };
}

export function createTingwuAsrRoutes(deps: {
  dataDir: string;
  isOwner: (auth: RequestAuth) => boolean;
  getCredentials?: () => TingwuCredentials | null;
  getVolcCredentials?: () => VolcAsrCredentials | null;
  createSession?: AsrSessionFactory;
  maxSessionMs?: number;
  idleAudioMs?: number;
}): { route: RouteHandler; attachUpgrades(upgrades: Upgrades): void; close(): void } {
  const getCredentials = deps.getCredentials ?? (() => loadTingwuCredentials(deps.dataDir));
  const getVolcCredentials = deps.getVolcCredentials ?? (() => loadVolcAsrCredentials(deps.dataDir));
  const createSession = deps.createSession ?? createLiveTingwuSession;
  const resolveProvider = ():
    | { provider: "doubao"; open: (callbacks: AsrSessionCallbacks) => Promise<AsrUpstreamSession> }
    | { provider: "tingwu"; open: (callbacks: AsrSessionCallbacks) => Promise<AsrUpstreamSession> }
    | null => {
    const volc = deps.createSession ? null : getVolcCredentials();
    if (volc) {
      return { provider: "doubao", open: (callbacks) => createLiveVolcAsrSession(volc, callbacks, deps.dataDir) };
    }
    const tingwu = getCredentials();
    if (tingwu) {
      return { provider: "tingwu", open: (callbacks) => createSession(tingwu, callbacks) };
    }
    return null;
  };
  const maxSessionMs = deps.maxSessionMs ?? MAX_SESSION_MS;
  const idleAudioMs = deps.idleAudioMs ?? IDLE_AUDIO_MS;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_MESSAGE_BYTES });
  let upgradesRef: Upgrades | null = null;
  const activeSockets = new Set<WebSocket>();

  const route: RouteHandler = async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== STATUS_PATH && path !== STREAM_PATH && path !== LEARN_PATH && path !== UNDO_PATH) return PASS;
    res.setHeader("cache-control", "no-store");
    if (!deps.isOwner(auth)) return json(res, 403, { error: "owner access required" });

    if (path === LEARN_PATH || path === UNDO_PATH) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      let parsed: Record<string, unknown> = {};
      try {
        const body: unknown = await readBody(req, 8192);
        parsed = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
      } catch {
        return json(res, 400, { error: "invalid json" });
      }
      if (path === LEARN_PATH) {
        const before = typeof parsed.before === "string" ? parsed.before : "";
        const after = typeof parsed.after === "string" ? parsed.after : "";
        return json(res, 200, learnCorrection(deps.dataDir, before, after));
      }
      const hotword = typeof parsed.hotword === "string" ? parsed.hotword : undefined;
      const from = typeof parsed.from === "string" ? parsed.from : undefined;
      undoLearnedCorrection(deps.dataDir, { hotword, from });
      return json(res, 200, { ok: true });
    }

    if (method !== "GET") return json(res, 405, { error: "method not allowed" });

    if (path === STATUS_PATH) {
      const resolved = resolveProvider();
      return json(res, 200, { available: Boolean(resolved), provider: resolved?.provider ?? "none" });
    }

    const pending = upgradesRef?.pending(req);
    if (!pending) return json(res, 426, { error: "WebSocket upgrade required" });
    if (!isSameOrigin(req)) return json(res, 403, { error: "forbidden: cross-origin request" });
    const resolved = resolveProvider();
    if (!resolved) return json(res, 503, { error: "语音识别凭据未配置" });
    if (activeSockets.size >= MAX_CONCURRENT_SESSIONS) {
      return json(res, 429, { error: "当前语音识别会话过多，请稍后再试" });
    }
    if (pending.socket.destroyed) return;
    pending.release();

    wss.handleUpgrade(req, pending.socket, pending.head, (ws) => {
      activeSockets.add(ws);
      let session: AsrUpstreamSession | null = null;
      let ended = false;
      let stopPending = false;
      let cancelPending = false;
      const preSessionAudio: Buffer[] = [];
      let preSessionBytes = 0;

      const sendJson = (obj: Record<string, unknown>) => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify(obj));
          } catch {
            // Ignore send after close.
          }
        }
      };

      const maxTimer = setTimeout(() => {
        if (ended) return;
        sendJson({ type: "error", message: "单次语音超过 3 分钟上限，已自动整理" });
        void handleStop();
      }, maxSessionMs);
      maxTimer.unref();

      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const bumpIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (ended) return;
          void handleStop();
        }, idleAudioMs);
        idleTimer.unref();
      };
      bumpIdle();

      const cleanupTimers = () => {
        clearTimeout(maxTimer);
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const handleStop = async () => {
        if (ended || stopPending) return;
        stopPending = true;
        cleanupTimers();
        if (session) {
          await session.stop();
        }
      };

      const handleCancel = async () => {
        if (ended) return;
        ended = true;
        cancelPending = true;
        cleanupTimers();
        preSessionAudio.length = 0;
        if (session) {
          await session.cancel();
        }
        try {
          ws.close(1000, "cancelled");
        } catch {
          // Ignore close error.
        }
      };

      ws.on("message", (data, isBinary) => {
        if (ended) return;
        if (isBinary) {
          bumpIdle();
          const buf = Buffer.isBuffer(data)
            ? data
            : Array.isArray(data)
              ? Buffer.concat(data)
              : Buffer.from(data);
          if (session) {
            session.sendAudio(buf);
          } else if (preSessionBytes + buf.length <= MAX_EARLY_PCM_BYTES) {
            preSessionAudio.push(buf);
            preSessionBytes += buf.length;
          }
          return;
        }
        try {
          const cmd = JSON.parse(data.toString("utf8")) as { type?: string };
          if (cmd.type === "stop") void handleStop();
          else if (cmd.type === "cancel") void handleCancel();
        } catch {
          // Ignore malformed client text frames.
        }
      });

      ws.on("close", () => {
        activeSockets.delete(ws);
        if (!ended) void handleCancel();
      });

      ws.on("error", () => {
        activeSockets.delete(ws);
        if (!ended) void handleCancel();
      });

      void resolved
        .open({
        onReady() {
          if (!ended) sendJson({ type: "ready" });
        },
        onPartial(text) {
          if (!ended) sendJson({ type: "partial", text });
        },
        onSentence(text) {
          if (!ended) sendJson({ type: "sentence", text });
        },
        onFinal(text) {
          if (ended) return;
          ended = true;
          cleanupTimers();
          sendJson({ type: "final", text });
          try {
            ws.close(1000, "done");
          } catch {
            // Ignore close error.
          }
        },
        onError(message) {
          if (ended) return;
          ended = true;
          cleanupTimers();
          sendJson({ type: "error", message });
          try {
            ws.close(1011, "asr-error");
          } catch {
            // Ignore close error.
          }
        },
      })
        .then(async (created) => {
          session = created;
          if (cancelPending) {
            await session.cancel();
            return;
          }
          for (const chunk of preSessionAudio.splice(0)) session.sendAudio(chunk);
          preSessionBytes = 0;
          if (stopPending) await session.stop();
        })
        .catch((err) => {
          if (ended) return;
          ended = true;
          cleanupTimers();
          const message = err instanceof Error ? err.message : "启动语音识别失败";
          sendJson({ type: "error", message });
          try {
            ws.close(1011, "asr-init-failed");
          } catch {
            // Ignore close error.
          }
        });
    });
  };

  return {
    route,
    attachUpgrades(upgrades: Upgrades) {
      upgradesRef = upgrades;
      upgrades.route((path) => path === STREAM_PATH);
    },
    close() {
      for (const ws of activeSockets) {
        try {
          ws.close(1001, "shutdown");
        } catch {
          // Ignore close error.
        }
      }
      activeSockets.clear();
      wss.close();
    },
  };
}
