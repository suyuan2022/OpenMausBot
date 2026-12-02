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

describe("FeishuVoiceControl (Feishu click-to-toggle + wide hold-to-talk bar)", () => {
  const renderControl = async (onSendText = vi.fn(), onInsertText = vi.fn(), onFocusInput = vi.fn()) => {
    await act(async () => {
      root.render(
        createElement(FeishuVoiceControl, {
          disabled: false,
          onSendText,
          onInsertText,
          onFocusInput,
        }),
      );
    });
    return { onSendText, onInsertText, onFocusInput };
  };

  const enterVoiceBar = async () => {
    const micBtn = document.querySelector<HTMLButtonElement>("[data-feishu-voice-btn]")!;
    expect(micBtn).not.toBeNull();
    await act(async () => {
      micBtn.click();
    });
    const bar = document.querySelector<HTMLElement>("[data-feishu-voice-bar]")!;
    const holdBtn = document.querySelector<HTMLButtonElement>("[data-feishu-voice-hold]")!;
    const kbdBtn = document.querySelector<HTMLButtonElement>("[data-feishu-voice-keyboard]")!;
    expect(bar).not.toBeNull();
    expect(holdBtn.textContent).toBe("按住 说话");
    expect(kbdBtn).not.toBeNull();
    return { bar, holdBtn, kbdBtn };
  };

  it("toggles between mic icon and Feishu bottom bar (keyboard + 按住 说话)", async () => {
    const { onFocusInput } = await renderControl();
    expect(document.querySelector("[data-feishu-voice-bar]")).toBeNull();

    const { kbdBtn } = await enterVoiceBar();
    expect(document.querySelector("[data-feishu-voice-btn]")).toBeNull();

    await act(async () => {
      kbdBtn.click();
    });
    expect(document.querySelector("[data-feishu-voice-bar]")).toBeNull();
    expect(document.querySelector("[data-feishu-voice-btn]")).not.toBeNull();
    expect(onFocusInput).toHaveBeenCalledTimes(1);
  });

  it("holds wide bar to stream live text, transitions to review on release without auto-sending, sends on ✓ and stays in voice mode", async () => {
    vi.useFakeTimers();
    const { onSendText } = await renderControl();
    const { holdBtn } = await enterVoiceBar();

    // Start holding the wide bar with mouse
    await act(async () => {
      holdBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientY: 700 }));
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

    // Tap the big white ✓ button to send -> stays in voice mode for the next voice turn
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-feishu-voice-send]")!.click();
    });
    expect(onSendText).toHaveBeenCalledWith("帮我查一下今天下午3点05分的会议安排，发给荔枝。");
    expect(document.querySelector("[data-feishu-voice-overlay]")).toBeNull();
    expect(document.querySelector("[data-feishu-voice-bar]")).not.toBeNull();
  });

  it("cancels cleanly when sliding up past threshold before release", async () => {
    vi.useFakeTimers();
    const { onSendText } = await renderControl();
    const { holdBtn } = await enterVoiceBar();

    await act(async () => {
      holdBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientY: 700 }));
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
    expect(document.querySelector("[data-feishu-voice-bar]")).not.toBeNull();
  });

  it("inserts reviewed text into composer and switches back to keyboard mode when clicking 填入输入框", async () => {
    vi.useFakeTimers();
    const { onSendText, onInsertText, onFocusInput } = await renderControl();
    const { holdBtn } = await enterVoiceBar();

    await act(async () => {
      holdBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientY: 700 }));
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
    expect(document.querySelector("[data-feishu-voice-bar]")).toBeNull();
    expect(document.querySelector("[data-feishu-voice-btn]")).not.toBeNull();
    expect(onFocusInput).toHaveBeenCalledTimes(1);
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
    const { holdBtn } = await enterVoiceBar();

    await act(async () => {
      holdBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientY: 700 }));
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
