// @vitest-environment happy-dom
// suyuan fork: sending while a non-steering 1:1 bot works defaults to "restart" (stop & send) instead of queueing.
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";
import { setFollowUpDefault } from "@/lib/follow-up";
import { setCallMode } from "@/lib/call-mode";
import { setVoiceButton } from "@/suyuan/voice-button";
import { resolveSuyuanFollowUp, suyuanFollowUpChoices } from "./follow-up";

const fixture = vi.hoisted(() => ({
  canSteer: false,
  dispatch: vi.fn(),
  voiceCallbacks: null as { onPartial?: (text: string) => void } | null,
}));

vi.mock("./feishu-voice", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./feishu-voice")>();
  return {
    ...actual,
    fetchAsrAvailable: vi.fn(async () => true),
    startFeishuVoiceSession: vi.fn((cbs) => {
      fixture.voiceCallbacks = cbs;
      return {
        stop: async () => "换成越南粉吧",
        cancel: () => {},
      };
    }),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENGINE = "antigravity-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: {
        ...original.initialState,
        bots: [bot],
        instances: [
          {
            instanceId: ENGINE,
            driverKind: "antigravityAgent",
            displayName: "Antigravity",
            capabilities: { agentsMcp: true, ...(fixture.canSteer ? { queueing: true } : {}) },
          },
        ],
      },
      dispatch: fixture.dispatch,
    }),
  };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => false, setAdvancedMode: vi.fn() }));
vi.mock("@/components/CallView", () => ({ CallButton: () => null }));
vi.mock("@/components/GroupCallView", () => ({ GroupCallButton: () => null }));

import { Composer } from "@/components/Composer";

const bot: Bot = {
  id: "ganfan",
  threadId: "ganfan-thread",
  name: "干饭委员",
  title: "",
  description: "",
  color: "purple",
  notifications: false,
  unread: false,
  busy: true,
  messages: [],
  approvalMode: "ask",
  modelSelection: { instanceId: ENGINE, model: "fake" },
};

describe("resolveSuyuanFollowUp", () => {
  it("returns null when idle", () => {
    expect(resolveSuyuanFollowUp({ running: false, alternate: false, canSteer: false })).toBeNull();
    expect(resolveSuyuanFollowUp({ running: false, alternate: true, canSteer: false })).toBeNull();
  });

  it("defaults to restart (stop & send) when a running bot cannot steer, and falls back to queue on alternate", () => {
    expect(resolveSuyuanFollowUp({ running: true, alternate: false, canSteer: false })).toBe("restart");
    expect(resolveSuyuanFollowUp({ running: true, alternate: false, preferred: "steer", canSteer: false })).toBe("restart");
    expect(resolveSuyuanFollowUp({ running: true, alternate: true, preferred: "steer", canSteer: false })).toBe("queue");
    expect(suyuanFollowUpChoices("steer", false)).toEqual(["restart", "queue"]);
  });

  it("respects explicit queue preference even when the bot cannot steer", () => {
    expect(resolveSuyuanFollowUp({ running: true, alternate: false, preferred: "queue", canSteer: false })).toBe("queue");
    expect(resolveSuyuanFollowUp({ running: true, alternate: true, preferred: "queue", canSteer: false })).toBe("restart");
    expect(suyuanFollowUpChoices("queue", false)).toEqual(["queue", "restart"]);
  });

  it("keeps native steer behavior when the running bot supports steering", () => {
    expect(resolveSuyuanFollowUp({ running: true, alternate: false, preferred: "steer", canSteer: true })).toBe("steer");
    expect(resolveSuyuanFollowUp({ running: true, alternate: true, preferred: "steer", canSteer: true })).toBe("queue");
    expect(suyuanFollowUpChoices("steer", true)).toEqual(["steer", "queue", "restart"]);
  });
});

describe("Composer stop-and-send default while busy", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    fixture.canSteer = false;
    fixture.dispatch.mockClear();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width: 767.98px"),
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    setCallMode("turns");
    setVoiceButton(false);
    setFollowUpDefault("steer");
    restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "越南粉，我试一下", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("dispatches followUp: restart directly when sending while a non-steering bot is busy", () => {
    flushSync(() => root.render(createElement(Composer, { bot })));
    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Stop and send"]')!;
    expect(sendBtn).not.toBeNull();
    flushSync(() => sendBtn.click());
    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "send",
        botId: bot.id,
        text: "越南粉，我试一下",
        followUp: "restart",
      }),
    );
  });

  it("sends followUp: queue on Ctrl/⌘-click when the user wants to wait instead of stopping", () => {
    flushSync(() => root.render(createElement(Composer, { bot })));
    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Stop and send"]')!;
    flushSync(() => sendBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true })));
    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "send",
        botId: bot.id,
        text: "越南粉，我试一下",
        followUp: "queue",
      }),
    );
  });

  it("keeps native followUp: steer when the engine supports queueing/steering", () => {
    fixture.canSteer = true;
    flushSync(() => root.render(createElement(Composer, { bot })));
    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Add this to what 干饭委员 is doing"]')!;
    expect(sendBtn).not.toBeNull();
    flushSync(() => sendBtn.click());
    expect(fixture.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "send",
        botId: bot.id,
        text: "越南粉，我试一下",
        followUp: "steer",
      }),
    );
  });

  it("toggles Composer into Feishu voice bar and sends spoken text with followUp: restart while busy", async () => {
    vi.useFakeTimers();
    try {
      await act(async () => {
        root.render(createElement(Composer, { bot }));
      });
      const micBtn = container.querySelector<HTMLButtonElement>("[data-feishu-voice-btn]")!;
      expect(micBtn).not.toBeNull();
      await act(async () => {
        micBtn.click();
      });

      const shell = container.querySelector<HTMLElement>('[data-tour="composer"]')!;
      expect(shell.className.split(" ")).toContain("hidden");
      const holdBtn = container.querySelector<HTMLButtonElement>("[data-feishu-voice-hold]")!;
      expect(holdBtn.textContent).toBe("按住 说话");

      await act(async () => {
        holdBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientY: 700 }));
      });
      await act(async () => {
        vi.advanceTimersByTime(400);
        fixture.voiceCallbacks?.onPartial?.("换成越南粉吧");
        window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientY: 700 }));
        await Promise.resolve();
      });

      await act(async () => {
        document.querySelector<HTMLButtonElement>("[data-feishu-voice-send]")!.click();
      });
      expect(fixture.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "send",
          botId: bot.id,
          text: "换成越南粉吧",
          followUp: "restart",
        }),
      );

      // Keyboard button switches back to text input and focuses textarea synchronously.
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      const focusSpy = vi.spyOn(textarea, "focus");
      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-feishu-voice-keyboard]")!.click();
      });
      expect(shell.className.split(" ")).not.toContain("hidden");
      expect(container.querySelector("[data-feishu-voice-bar]")).toBeNull();
      expect(focusSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
