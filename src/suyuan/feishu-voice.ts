// suyuan fork (FORK.md): browser-side 16 kHz mono Int16 PCM capture + WebSocket streaming client
// for the Tongyi Tingwu realtime ASR proxy (/api/suyuan/asr/stream).
import { api } from "@/state/api";

const TARGET_SAMPLE_RATE = 16000;
const CHUNK_BYTES = 3200; // 100 ms of 16 kHz mono 16-bit PCM

export interface FeishuVoiceCallbacks {
  onReady?: () => void;
  onLevel?: (level: number) => void;
  onPartial?: (text: string) => void;
  onFinal?: (text: string) => void;
  onError?: (message: string) => void;
}

export interface FeishuVoiceSession {
  stop(): Promise<string>;
  cancel(): void;
}

let cachedAvailability: Promise<boolean> | null = null;

/** Check whether the server has Tongyi Tingwu realtime ASR configured. */
export function fetchAsrAvailable(force = false): Promise<boolean> {
  if (!force && cachedAvailability) return cachedAvailability;
  const req = api<{ available?: boolean }>("/api/suyuan/asr/status")
    .then((res) => Boolean(res?.available))
    .catch(() => false);
  cachedAvailability = req;
  return req;
}

export function resetAsrAvailabilityCache(): void {
  cachedAvailability = null;
}

export interface AsrLearnResponse {
  learned: boolean;
  hotword?: string;
  from?: string;
  promotedReplacement?: boolean;
}

/** Report a user's manual typo edit on the voice review screen so the server learns the hotword/replacement. */
export function learnAsrCorrection(before: string, after: string): Promise<AsrLearnResponse> {
  return api<AsrLearnResponse>("/api/suyuan/asr/learn", {
    method: "POST",
    body: JSON.stringify({ before, after }),
  }).catch(() => ({ learned: false }));
}

/** Undo a recently learned hotword and add it to the ignore list so it is not re-learned. */
export function undoAsrCorrection(opts: { hotword?: string; from?: string }): Promise<void> {
  return api("/api/suyuan/asr/undo", {
    method: "POST",
    body: JSON.stringify(opts),
  })
    .then(() => undefined)
    .catch(() => undefined);
}

/** Downsample mono Float32 samples to 16 kHz Int16 PCM via linear interpolation. */
export function downsampleToInt16Pcm(
  input: Float32Array,
  inputRate: number,
  outputRate = TARGET_SAMPLE_RATE,
): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  if (inputRate <= 0 || inputRate === outputRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = Math.max(-1, Math.min(1, input[i]!));
      out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    return out;
  }
  const ratio = inputRate / outputRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const a = input[idx] ?? 0;
    const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
    const s = Math.max(-1, Math.min(1, a + (b - a) * frac));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/** Normalized mic level in [0, 1] for animating waveform bars. */
export function computeAudioLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i]!;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / samples.length);
  return Math.min(1, Math.max(0, rms * 4.2));
}

function asrWebSocketUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/api/suyuan/asr/stream`;
}

function explainMicError(err: unknown): string {
  const name = err instanceof DOMException || err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "没有拿到麦克风权限，请在浏览器设置里允许访问麦克风";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "没有检测到可用的麦克风设备";
  }
  if (!window.isSecureContext) {
    return "语音录音需要加密网址（https），请在正式域名或安全隧道里使用";
  }
  return "无法启动麦克风，请重试";
}

/** Start capturing microphone audio and streaming PCM to /api/suyuan/asr/stream. */
export function startFeishuVoiceSession(callbacks: FeishuVoiceCallbacks): FeishuVoiceSession {
  let disposed = false;
  let stopped = false;
  let latestText = "";
  let ws: WebSocket | null = null;
  let mediaStream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let processorNode: ScriptProcessorNode | null = null;
  let silentGain: GainNode | null = null;
  let pendingPcm = new Uint8Array(0);
  const queuedFrames: ArrayBuffer[] = [];

  let resolveFinal!: (text: string) => void;
  const finalPromise = new Promise<string>((resolve) => {
    resolveFinal = resolve;
  });
  let finalSettled = false;
  const settleFinal = (text: string) => {
    if (finalSettled) return;
    finalSettled = true;
    resolveFinal(text);
  };

  const teardownAudio = () => {
    try {
      processorNode?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    try {
      sourceNode?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    try {
      silentGain?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    processorNode = null;
    sourceNode = null;
    silentGain = null;
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors.
        }
      }
      mediaStream = null;
    }
    if (audioCtx) {
      const ctx = audioCtx;
      audioCtx = null;
      void ctx.close().catch(() => {});
    }
  };

  const sendPcmChunk = (bytes: Uint8Array) => {
    if (disposed || stopped) return;
    const combined = new Uint8Array(pendingPcm.length + bytes.length);
    combined.set(pendingPcm, 0);
    combined.set(bytes, pendingPcm.length);
    let offset = 0;
    while (combined.length - offset >= CHUNK_BYTES) {
      const slice = combined.slice(offset, offset + CHUNK_BYTES).buffer;
      offset += CHUNK_BYTES;
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(slice);
      } else if (queuedFrames.length < 160) {
        queuedFrames.push(slice);
      }
    }
    pendingPcm = combined.slice(offset);
  };

  const flushRemainingPcm = () => {
    if (pendingPcm.length > 0 && ws?.readyState === WebSocket.OPEN) {
      ws.send(pendingPcm.buffer.slice(pendingPcm.byteOffset, pendingPcm.byteOffset + pendingPcm.byteLength));
    }
    pendingPcm = new Uint8Array(0);
  };

  if (!navigator.mediaDevices?.getUserMedia) {
    const msg = !window.isSecureContext
      ? "语音录音需要加密网址（https），请在正式域名或安全隧道里使用"
      : "当前浏览器不支持麦克风录音";
    queueMicrotask(() => {
      if (!disposed) callbacks.onError?.(msg);
      settleFinal("");
    });
    return {
      stop: async () => {
        disposed = true;
        return "";
      },
      cancel: () => {
        disposed = true;
      },
    };
  }

  // Create AudioContext synchronously inside the user gesture for iOS Safari.
  const AudioCtxCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (AudioCtxCtor) {
    try {
      audioCtx = new AudioCtxCtor();
      if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {});
    } catch {
      audioCtx = null;
    }
  }

  ws = new WebSocket(asrWebSocketUrl());
  ws.binaryType = "arraybuffer";

  ws.onopen = () => {
    if (disposed) {
      try {
        ws?.close();
      } catch {
        // Ignore close race.
      }
      return;
    }
    for (const frame of queuedFrames.splice(0)) {
      if (ws?.readyState === WebSocket.OPEN) ws.send(frame);
    }
    if (stopped && ws?.readyState === WebSocket.OPEN) {
      flushRemainingPcm();
      ws.send(JSON.stringify({ type: "stop" }));
    }
  };

  ws.onmessage = (event) => {
    if (disposed || typeof event.data !== "string") return;
    let msg: { type?: string; text?: string; message?: string };
    try {
      msg = JSON.parse(event.data) as typeof msg;
    } catch {
      return;
    }
    if (msg.type === "ready") {
      callbacks.onReady?.();
    } else if (msg.type === "partial" || msg.type === "sentence") {
      if (typeof msg.text === "string") {
        latestText = msg.text;
        callbacks.onPartial?.(msg.text);
      }
    } else if (msg.type === "final") {
      const finalText = typeof msg.text === "string" ? msg.text : latestText;
      latestText = finalText;
      callbacks.onFinal?.(finalText);
      settleFinal(finalText);
    } else if (msg.type === "error") {
      const errMsg = msg.message || "语音识别出错，请重试";
      teardownAudio();
      callbacks.onError?.(errMsg);
      settleFinal(latestText);
    }
  };

  ws.onerror = () => {
    if (!disposed && !finalSettled) {
      teardownAudio();
      callbacks.onError?.("语音识别连接中断，请重试");
      settleFinal(latestText);
    }
  };

  ws.onclose = () => {
    if (!finalSettled) settleFinal(latestText);
  };

  void navigator.mediaDevices
    .getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    })
    .then((stream) => {
      if (disposed || stopped) {
        for (const t of stream.getTracks()) t.stop();
        return;
      }
      mediaStream = stream;
      if (!audioCtx && AudioCtxCtor) {
        audioCtx = new AudioCtxCtor();
      }
      if (!audioCtx) {
        callbacks.onError?.("浏览器音频环境初始化失败");
        teardownAudio();
        return;
      }
      if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {});
      sourceNode = audioCtx.createMediaStreamSource(stream);
      // ScriptProcessorNode works reliably across iOS Safari & Home Screen Web App without extra worklet files.
      processorNode = audioCtx.createScriptProcessor(4096, 1, 1);
      silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      const sampleRate = audioCtx.sampleRate;
      processorNode.onaudioprocess = (ev) => {
        if (disposed || stopped) return;
        const input = ev.inputBuffer.getChannelData(0);
        callbacks.onLevel?.(computeAudioLevel(input));
        const pcm16 = downsampleToInt16Pcm(input, sampleRate, TARGET_SAMPLE_RATE);
        sendPcmChunk(new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength));
      };
      sourceNode.connect(processorNode);
      processorNode.connect(silentGain);
      silentGain.connect(audioCtx.destination);
    })
    .catch((err) => {
      if (disposed) return;
      teardownAudio();
      try {
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "cancel" }));
        ws?.close();
      } catch {
        // Ignore close error.
      }
      callbacks.onError?.(explainMicError(err));
      settleFinal("");
    });

  return {
    async stop() {
      if (disposed) return latestText;
      stopped = true;
      teardownAudio();
      if (ws?.readyState === WebSocket.OPEN) {
        flushRemainingPcm();
        try {
          ws.send(JSON.stringify({ type: "stop" }));
        } catch {
          settleFinal(latestText);
        }
      } else if (ws?.readyState !== WebSocket.CONNECTING) {
        settleFinal(latestText);
      }
      const timeout = new Promise<string>((resolve) => {
        window.setTimeout(() => resolve(latestText), 7_500);
      });
      const result = await Promise.race([finalPromise, timeout]);
      disposed = true;
      try {
        ws?.close();
      } catch {
        // Ignore close error.
      }
      return result;
    },
    cancel() {
      if (disposed) return;
      disposed = true;
      stopped = true;
      teardownAudio();
      queuedFrames.length = 0;
      pendingPcm = new Uint8Array(0);
      try {
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "cancel" }));
        ws?.close();
      } catch {
        // Ignore close error.
      }
      settleFinal("");
    },
  };
}
