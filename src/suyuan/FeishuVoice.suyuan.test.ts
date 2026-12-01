// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  available: true,
  callbacks: null as {
    onReady?: () => void;
    onLevel?: (lv: number) => void;
    onPartial?: (text: string) => void;
    onFinal?: (text: string) => void;
    onError?: (msg: string) => void;
  } | null,
  stopResult: "帮我查一下今天下午3点05分的会议安排，发给荔枝。",
  stopSpy: vi.fn(),
  cancelSpy: vi.fn(),
  learnSpy: vi.fn(async (_before: string, _after: string) => ({
    learned: false as boolean,
    hotword: undefined as string | undefined,
    from: undefined as string | undefined,
  })),
  undoSpy: vi.fn(async (_opts: { hotword?: string; from?: string }) => undefined),
}));

vi.mock("./feishu-voice", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./feishu-voice")>();
  return {
    ...actual,
    fetchAsrAvailable: vi.fn(async () => mocks.available),
    learnAsrCorrection: vi.fn((before: string, after: string) => mocks.learnSpy(before, after)),
    undoAsrCorrection: vi.fn((opts: { hotword?: string; from?: string }) => mocks.undoSpy(opts)),
    startFeishuVoiceSession: vi.fn((cbs) => {
      mocks.callbacks = cbs;
      return {
        stop: async () => {
          mocks.stopSpy();
          return mocks.stopResult;
        },
        cancel: () => {
          mocks.cancelSpy();
        },
      };
    }),
  };
});

import { computeAudioLevel, downsampleToInt16Pcm } from "./feishu-voice";
import { FeishuVoiceControl } from "./FeishuVoice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

beforeEach(() => {
  mocks.available = true;
  mocks.callbacks = null;
  mocks.stopResult = "帮我查一下今天下午3点05分的会议安排，发给荔枝。";
  mocks.stopSpy.mockClear();
  mocks.cancelSpy.mockClear();
  mocks.learnSpy.mockReset();
  mocks.learnSpy.mockResolvedValue({ learned: false, hotword: undefined, from: undefined });
  mocks.undoSpy.mockClear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("audio PCM helpers", () => {
  it("downsamples 48 kHz Float32 to 16 kHz Int16 PCM cleanly", () => {
    const input = new Float32Array(480);
    input.fill(0.5);
    const out = downsampleToInt16Pcm(input, 48000, 16000);
    expect(out.length).toBe(160);
    expect(out[0]).toBeGreaterThan(16000);
    expect(out[0]).toBeLessThan(16400);
  });

  it("computes bounded normalized audio level", () => {
    expect(computeAudioLevel(new Float32Array([0, 0, 0]))).toBe(0);
    expect(computeAudioLevel(new Float32Array([1, -1, 1, -1]))).toBe(1);
  });
});

describe("FeishuVoiceControl", () => {
  const renderControl = async (onSendText = vi.fn(), onInsertText = vi.fn()) => {
    await act(async () => {
      root.render(
        createElement(FeishuVoiceControl, {
          disabled: false,
          onSendText,
          onInsertText,
        }),
      );
    });
    return { onSendText, onInsertText };
  };

  it("holds to stream live text, transitions to review on release without auto-sending, and sends on confirm click", async () => {
    vi.useFakeTimers();
    const { onSendText } = await renderControl();
    const btn = document.querySelector<HTMLButtonElement>("[data-feishu-voice-btn]")!;
    expect(btn).not.toBeNull();

    // Start holding with mouse
    await act(async () => {
      btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientY: 700 }));
    });
    expect(document.querySelector('[data-feishu-voice-overlay="holding"]')).not.toBeNull();

    // Live streaming + typo revision
    await act(async () => {
      vi.advanceTimersByTime(500);
      mocks.callbacks?.onPartial?.("帮我查一下3.0");
    });
    expect(document.querySelector("[data-feishu-voice-live]")?.textContent).toBe("帮我查一下3.0");

    await act(async () => {
      mocks.callbacks?.onPartial?.("帮我查一下3点05分");
    });
    expect(document.querySelector("[data-feishu-voice-live]")?.textContent).toBe("帮我查一下3点05分");

    // Release -> enters review screen, MUST NOT auto-send
    await act(async () => {
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientY: 700 }));
      await Promise.resolve();
    });
    expect(onSendText).not.toHaveBeenCalled();
    expect(mocks.stopSpy).toHaveBeenCalledTimes(1);
    const reviewArea = document.querySelector<HTMLTextAreaElement>("[data-feishu-voice-review]")!;
    expect(reviewArea.value).toBe("帮我查一下今天下午3点05分的会议安排，发给荔枝。");

    // Tap the big white ✓ button to send
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-feishu-voice-send]")!.click();
    });
    expect(onSendText).toHaveBeenCalledWith("帮我查一下今天下午3点05分的会议安排，发给荔枝。");
    expect(document.querySelector("[data-feishu-voice-overlay]")).toBeNull();
  });

  it("cancels cleanly when sliding up past threshold before release", async () => {
    vi.useFakeTimers();
    const { onSendText } = await renderControl();
    const btn = document.querySelector<HTMLButtonElement>("[data-feishu-voice-btn]")!;

    await act(async () => {
      btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientY: 700 }));
      vi.advanceTimersByTime(400);
    });

    // Slide up by 90px
    await act(async () => {
      window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientY: 610 }));
    });
    expect(document.querySelector('[data-cancelling="true"]')).not.toBeNull();

    // Release while cancelling
    await act(async () => {
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientY: 610 }));
    });
    expect(mocks.cancelSpy).toHaveBeenCalledTimes(1);
    expect(mocks.stopSpy).not.toHaveBeenCalled();
    expect(onSendText).not.toHaveBeenCalled();
    expect(document.querySelector("[data-feishu-voice-overlay]")).toBeNull();
  });

  it("inserts reviewed text into composer when clicking 填入输入框", async () => {
    vi.useFakeTimers();
    const { onSendText, onInsertText } = await renderControl();
    const btn = document.querySelector<HTMLButtonElement>("[data-feishu-voice-btn]")!;

    await act(async () => {
      btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientY: 700 }));
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
      mocks.callbacks?.onPartial?.("测试");
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientY: 700 }));
      await Promise.resolve();
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-feishu-voice-insert]")!.click();
    });
    expect(onSendText).not.toHaveBeenCalled();
    expect(onInsertText).toHaveBeenCalledWith("帮我查一下今天下午3点05分的会议安排，发给荔枝。");
  });

  it("hides the mic trigger when server ASR is unavailable", async () => {
    mocks.available = false;
    await renderControl();
    expect(document.querySelector("[data-feishu-voice-btn]")).toBeNull();
  });

  it("auto-learns edited typos on confirm and offers 1-tap undo toast", async () => {
    vi.useFakeTimers();
    mocks.stopResult = "帮我给托比发一条消息确认一下。";
    mocks.learnSpy.mockResolvedValue({ learned: true, hotword: "Toby", from: "托比" });
    const { onSendText } = await renderControl();
    const btn = document.querySelector<HTMLButtonElement>("[data-feishu-voice-btn]")!;

    await act(async () => {
      btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientY: 700 }));
    });
    await act(async () => {
      vi.advanceTimersByTime(450);
      mocks.callbacks?.onPartial?.("帮我给托比发一条消息确认一下。");
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientY: 700 }));
      await Promise.resolve();
    });

    const area = document.querySelector<HTMLTextAreaElement>("[data-feishu-voice-review]")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(area, "帮我给Toby发一条消息确认一下。");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-feishu-voice-send]")!.click();
      await Promise.resolve();
    });
    expect(onSendText).toHaveBeenCalledWith("帮我给Toby发一条消息确认一下。");
    expect(mocks.learnSpy).toHaveBeenCalledWith("帮我给托比发一条消息确认一下。", "帮我给Toby发一条消息确认一下。");
    expect(document.querySelector("[data-feishu-voice-toast]")?.textContent).toContain("已记住热词「Toby」");

    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-feishu-voice-undo]")!.click();
    });
    expect(mocks.undoSpy).toHaveBeenCalledWith({ hotword: "Toby", from: "托比" });
  });
});
