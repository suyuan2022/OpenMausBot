// suyuan fork (FORK.md): Volcengine Doubao Seed-ASR 2.0 realtime bidirectional streaming client
// (wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async) with two-pass nonstream refinement,
// semantic disfluency removal (enable_ddc), ITN, punctuation, and hotword context injection.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import WebSocket from "ws";

import { polishTranscript, type AsrSessionCallbacks, type AsrUpstreamSession } from "./tingwu-asr.ts";
import {
  applySpeechReplacements,
  DEFAULT_HOTWORDS,
  DEFAULT_REPLACEMENTS,
  resolveEffectiveVocab,
} from "./asr-vocab.ts";

export { applySpeechReplacements, DEFAULT_HOTWORDS, DEFAULT_REPLACEMENTS };

const VOLC_ASR_URL = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async";
const DEFAULT_RESOURCE_ID = "volc.seedasr.sauc.duration";
const MAX_EARLY_PCM_BYTES = 512 * 1024;
const STOP_WAIT_MS = 7_000;

export interface VolcAsrCredentials {
  apiKey: string;
  appId: string;
  resourceId: string;
  hotwords?: string[];
  replacements?: Record<string, string>;
}

export function loadVolcAsrCredentials(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): VolcAsrCredentials | null {
  const envKey = env.OMB_VOLC_ASR_API_KEY?.trim();
  const envAppId = env.OMB_VOLC_ASR_APP_ID?.trim();
  const envRes = env.OMB_VOLC_ASR_RESOURCE_ID?.trim() || DEFAULT_RESOURCE_ID;
  if (envKey && envAppId) {
    return { apiKey: envKey, appId: envAppId, resourceId: envRes };
  }
  const candidates = [
    env.OMB_VOLC_ASR_CRED_PATH?.trim(),
    join(dataDir, "volc-asr.json"),
    join(homedir(), ".config", "bean-inbox", "volc-asr.json"),
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
      const apiKey = typeof raw.api_key === "string" ? raw.api_key.trim() : "";
      const appId = typeof raw.app_id === "string" ? raw.app_id.trim() : "";
      const resourceId =
        typeof raw.resource_id === "string" && raw.resource_id.trim()
          ? raw.resource_id.trim()
          : envRes;
      const hotwords = Array.isArray(raw.hotwords)
        ? raw.hotwords.filter((w): w is string => typeof w === "string" && w.trim().length > 0)
        : undefined;
      const replacements =
        raw.replacements && typeof raw.replacements === "object" && !Array.isArray(raw.replacements)
          ? Object.fromEntries(
              Object.entries(raw.replacements as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string" && entry[0].length > 0,
              ),
            )
          : undefined;
      if (apiKey && appId) {
        return {
          apiKey,
          appId,
          resourceId,
          ...(hotwords?.length ? { hotwords } : {}),
          ...(replacements && Object.keys(replacements).length ? { replacements } : {}),
        };
      }
    } catch {
      // Ignore malformed file.
    }
  }
  return null;
}

/** Build Volcengine SAUC v3 binary frame for Full-Client Request (JSON + gzip). */
export function buildVolcFullRequestFrame(payload: Record<string, unknown>): Buffer {
  const compressed = gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
  const header = Buffer.from([0x11, 0x10, 0x11, 0x00]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(compressed.length, 0);
  return Buffer.concat([header, size, compressed]);
}

/** Build Volcengine SAUC v3 binary frame for an audio-only PCM packet (gzip). */
export function buildVolcAudioFrame(pcm: Buffer, last = false): Buffer {
  const compressed = gzipSync(pcm);
  const flags = last ? 0x02 : 0x00;
  const header = Buffer.from([0x11, (0x02 << 4) | flags, 0x01, 0x00]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(compressed.length, 0);
  return Buffer.concat([header, size, compressed]);
}

export type VolcServerFrame =
  | { kind: "response"; isLast: boolean; text: string }
  | { kind: "error"; code: number; message: string }
  | { kind: "unknown" };

/** Parse Volcengine SAUC v3 binary server response / error frame. */
export function parseVolcServerFrame(data: Buffer): VolcServerFrame {
  if (data.length < 8) return { kind: "unknown" };
  const headerSize = (data[0]! & 0x0f) * 4;
  const msgType = (data[1]! >> 4) & 0x0f;
  const flags = data[1]! & 0x0f;
  const serialization = (data[2]! >> 4) & 0x0f;
  const compression = data[2]! & 0x0f;
  let offset = headerSize;

  if (msgType === 0x09) {
    if (flags & 0x03) offset += 4; // sequence number present
    if (offset + 4 > data.length) return { kind: "unknown" };
    const payloadLen = data.readUInt32BE(offset);
    offset += 4;
    if (offset + payloadLen > data.length) return { kind: "unknown" };
    let body = data.subarray(offset, offset + payloadLen);
    if (compression === 0x01) body = gunzipSync(body);
    let text = "";
    if (serialization === 0x01 && body.length > 0) {
      try {
        const parsed = JSON.parse(body.toString("utf8")) as { result?: { text?: string } };
        if (typeof parsed.result?.text === "string") text = parsed.result.text;
      } catch {
        // Ignore malformed JSON.
      }
    }
    return { kind: "response", isLast: Boolean(flags & 0x02), text };
  }

  if (msgType === 0x0f) {
    if (offset + 8 > data.length) return { kind: "unknown" };
    const code = data.readUInt32BE(offset);
    offset += 4;
    const msgLen = data.readUInt32BE(offset);
    offset += 4;
    let body = data.subarray(offset, Math.min(data.length, offset + msgLen));
    if (compression === 0x01 && body.length > 0) {
      try {
        body = gunzipSync(body);
      } catch {
        // Keep raw body on gunzip failure.
      }
    }
    return { kind: "error", code, message: body.toString("utf8") };
  }

  return { kind: "unknown" };
}

export async function createLiveVolcAsrSession(
  creds: VolcAsrCredentials,
  callbacks: AsrSessionCallbacks,
  dataDir?: string,
): Promise<AsrUpstreamSession> {
  const effective = dataDir
    ? resolveEffectiveVocab(dataDir, creds.hotwords, creds.replacements)
    : {
        hotwords: creds.hotwords?.length
          ? Array.from(new Set([...DEFAULT_HOTWORDS, ...creds.hotwords]))
          : [...DEFAULT_HOTWORDS],
        replacements: creds.replacements ?? {},
      };
  const hotwords = effective.hotwords;
  const normalize = (raw: string) => polishTranscript(applySpeechReplacements(raw, effective.replacements));
  const connectId = randomUUID();

  let opened = false;
  let closed = false;
  let stopRequested = false;
  let latestText = "";
  let earlyBytes = 0;
  const earlyChunks: Buffer[] = [];
  let resolveDone: (() => void) | null = null;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const finishDone = () => {
    if (!closed) closed = true;
    resolveDone?.();
  };

  const upstream = new WebSocket(VOLC_ASR_URL, {
    handshakeTimeout: 10_000,
    headers: {
      "x-api-key": creds.apiKey,
      "X-Api-App-Key": creds.appId,
      "X-Api-Resource-Id": creds.resourceId,
      "X-Api-Connect-Id": connectId,
    },
  });

  upstream.on("open", () => {
    if (closed) {
      try {
        upstream.close();
      } catch {
        // Ignore close race.
      }
      return;
    }
    const initPayload = {
      user: { uid: "openmausbot" },
      audio: { format: "pcm", codec: "raw", rate: 16000, bits: 16, channel: 1 },
      request: {
        model_name: "bigmodel",
        enable_itn: true,
        enable_punc: true,
        enable_ddc: true,
        enable_nonstream: true,
        show_utterances: true,
        result_type: "full",
        corpus: {
          context: JSON.stringify({ hotwords: hotwords.map((word) => ({ word })) }),
        },
      },
    };
    upstream.send(buildVolcFullRequestFrame(initPayload));
    opened = true;
    callbacks.onReady();

    for (const chunk of earlyChunks.splice(0)) {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(buildVolcAudioFrame(chunk, false));
    }
    earlyBytes = 0;
    if (stopRequested && upstream.readyState === WebSocket.OPEN) {
      upstream.send(buildVolcAudioFrame(Buffer.alloc(0), true));
    }
  });

  upstream.on("message", (raw) => {
    if (closed) return;
    const buf = Buffer.isBuffer(raw)
      ? raw
      : Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.from(raw);
    const frame = parseVolcServerFrame(buf);
    if (frame.kind === "response") {
      if (frame.text) {
        const cleaned = normalize(frame.text);
        latestText = cleaned;
        callbacks.onPartial(cleaned);
      }
      if (frame.isLast) {
        callbacks.onFinal(normalize(frame.text || latestText));
        finishDone();
        try {
          upstream.close();
        } catch {
          // Ignore close race.
        }
      }
    } else if (frame.kind === "error") {
      callbacks.onError(`豆包语音识别出错（${frame.code}），请重试`);
      finishDone();
      try {
        upstream.close();
      } catch {
        // Ignore close race.
      }
    }
  });

  upstream.on("error", () => {
    if (!closed) {
      callbacks.onError("连接豆包语音服务失败，请检查网络或开通状态");
      finishDone();
    }
  });

  upstream.on("close", () => {
    if (!closed && stopRequested) {
      callbacks.onFinal(polishTranscript(latestText));
    }
    finishDone();
  });

  return {
    sendAudio(pcm: Buffer) {
      if (closed || stopRequested || pcm.length === 0) return;
      if (!opened) {
        if (earlyBytes + pcm.length <= MAX_EARLY_PCM_BYTES) {
          earlyChunks.push(pcm);
          earlyBytes += pcm.length;
        }
        return;
      }
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(buildVolcAudioFrame(pcm, false));
      }
    },
    async stop() {
      if (closed) return;
      stopRequested = true;
      if (opened && upstream.readyState === WebSocket.OPEN) {
        try {
          upstream.send(buildVolcAudioFrame(Buffer.alloc(0), true));
        } catch {
          // Fall through to timeout/final emit.
        }
      }
      const timeout = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, STOP_WAIT_MS);
        timer.unref();
      });
      await Promise.race([donePromise, timeout]);
      if (!closed) {
        callbacks.onFinal(polishTranscript(latestText));
        finishDone();
      }
      try {
        upstream.close();
      } catch {
        // Ignore close race.
      }
    },
    async cancel() {
      closed = true;
      earlyChunks.length = 0;
      finishDone();
      try {
        upstream.terminate();
      } catch {
        // Ignore terminate error.
      }
    },
  };
}
