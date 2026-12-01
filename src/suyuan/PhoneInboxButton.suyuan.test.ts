// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/state/api", () => ({ api: vi.fn(async () => ({ botId: null, threadId: null, rows: [], anchor: null })) }));

import { SidebarInboxRow } from "@/components/SidebarInboxRow";
import { setLocale } from "@/lib/i18n";
import { closeInbox, currentInboxPanel, setInboxView } from "@/state/inbox";
import { initialState, StoreContext, type AppState } from "@/state/store";
import type { InboxRow } from "../../shared/inbox";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const question: InboxRow = {
  id: "card-q",
  kind: "ask",
  tab: "needs-you",
  unread: true,
  at: Date.now(),
  from: { name: "荔枝", botId: "lizhi" },
  origin: { botId: "lizhi", threadId: "lizhi-main", title: "荔枝", messageId: "card-q" },
  text: "确认一下吗？",
  card: { title: "确认", subtitle: "确认一下吗？", options: ["好", "先等等"], requestId: "req-q", requestType: "question" },
};

const view = (rows: InboxRow[]) => ({ botId: null, threadId: null, rows, anchor: null });

let root: Root;

const stubPhone = (phone: boolean) =>
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone && query.includes("max-width"),
    addEventListener() {},
    removeEventListener() {},
  }));

const mountInSidebar = (onOpened?: () => void) =>
  act(async () => {
    root.render(
      createElement(
        StoreContext.Provider,
        {
          value: {
            state: initialState as AppState,
            dispatch: vi.fn(),
            flushBotPatches: vi.fn(),
            refreshInstances: vi.fn(),
            refreshModels: vi.fn(),
          } as never,
        },
        createElement(
          "aside",
          null,
          createElement(
            "div",
            { "data-sidebar-top-buttons": "" },
            createElement("button", { type: "button", "data-plus": "" }, "+"),
          ),
          createElement(
            "div",
            { "data-sidebar-body": "" },
            createElement(SidebarInboxRow, { icons: false, large: true, running: true, onOpened }),
          ),
        ),
      ),
    );
  });

beforeEach(() => {
  setLocale("en");
  stubPhone(true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  act(() => root.unmount());
  closeInbox();
  setInboxView(null);
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("PhoneInboxButton", () => {
  it("portals into [data-sidebar-top-buttons] on a phone and omits the full-width body row", async () => {
    setInboxView(view([question]));
    await mountInSidebar();

    const slot = document.querySelector("[data-sidebar-top-buttons]")!;
    const button = slot.querySelector<HTMLButtonElement>("[data-phone-inbox-button]");
    expect(button).not.toBeNull();
    expect(button?.className).toContain("order-first");
    expect(button?.getAttribute("data-sidebar-inbox")).toBe("1");
    expect(button?.textContent).toBe("");
    expect(button?.querySelector("[data-inbox-dot]")).not.toBeNull();
    expect(document.querySelector("[data-sidebar-body] [data-sidebar-inbox]")).toBeNull();
  });

  it("hides the red dot when nothing waits or is unread", async () => {
    setInboxView(view([]));
    await mountInSidebar();

    const button = document.querySelector<HTMLButtonElement>("[data-phone-inbox-button]")!;
    expect(button.getAttribute("data-sidebar-inbox")).toBe("0");
    expect(button.querySelector("[data-inbox-dot]")).toBeNull();
    expect(button.querySelector("[data-inbox-running]")).toBeNull();
  });

  it("toggles the inbox without closing the phone bot list", async () => {
    setInboxView(view([]));
    const onOpened = vi.fn();
    await mountInSidebar(onOpened);

    const button = document.querySelector<HTMLButtonElement>("[data-phone-inbox-button]")!;
    await act(async () => button.click());
    expect(currentInboxPanel().open).toBe(true);
    expect(onOpened).not.toHaveBeenCalled();

    await act(async () => button.click());
    expect(currentInboxPanel().open).toBe(false);
  });

  it("portals into [data-sidebar-top-buttons] on desktop Simple mode (large=true) as well", async () => {
    stubPhone(false);
    setInboxView(view([question]));
    await mountInSidebar();

    const slot = document.querySelector("[data-sidebar-top-buttons]")!;
    const button = slot.querySelector<HTMLButtonElement>("[data-phone-inbox-button]");
    expect(button).not.toBeNull();
    expect(button?.className).toContain("size-9");
    expect(document.querySelector("[data-sidebar-body] [data-sidebar-inbox]")).toBeNull();
  });
});
