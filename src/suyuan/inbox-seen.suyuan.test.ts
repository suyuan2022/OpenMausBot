// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InboxRow, InboxView } from "../../shared/inbox";
import type { AppState } from "@/state/store";

const inboxState = vi.hoisted(() => ({
  view: null as InboxView | null,
  markVisibleInboxSeen: vi.fn(async () => {}),
}));

vi.mock("@/state/inbox", () => ({
  useInboxSupport: () => "yes" as const,
  useInboxView: () => inboxState.view,
  markVisibleInboxSeen: inboxState.markVisibleInboxSeen,
}));

import { collectVisibleMessages, findChatScroller, isChatCovered, isPhoneDrawerOpen, shouldReportVisible, unreadInfoSignature, useInboxVisibleSeen } from "./inbox-seen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
  inboxState.view = null;
  inboxState.markVisibleInboxSeen.mockClear();
  vi.useRealTimers();
});

const row = (id: string, patch: Partial<InboxRow> = {}): InboxRow => ({
  id, kind: "result", tab: "info", unread: true, at: 1000, from: { name: "荔枝", botId: "lizhi" },
  origin: { botId: "lizhi", threadId: "t-lizhi", title: "荔枝", messageId: `msg-${id}` },
  text: id, ...patch,
});

const view = (rows: InboxRow[]): InboxView => ({ botId: null, threadId: null, rows, anchor: null });

describe("inbox-seen DOM helpers", () => {
  it("finds the .glass-scroller ancestor wrapping [role=log] and falls back to [role=log]", () => {
    const root = document.createElement("div");
    const scroller = document.createElement("div");
    scroller.className = "glass-scroller overflow-y-auto";
    const log = document.createElement("div");
    log.setAttribute("role", "log");
    scroller.appendChild(log);
    root.appendChild(scroller);
    expect(findChatScroller(root)).toBe(scroller);

    const bare = document.createElement("div");
    const bareLog = document.createElement("div");
    bareLog.setAttribute("role", "log");
    bare.appendChild(bareLog);
    expect(findChatScroller(bare)).toBe(bareLog);
  });

  it("collects only messages intersecting the scroller for the active thread", () => {
    const scroller = document.createElement("div");
    scroller.setAttribute("role", "log");
    scroller.getBoundingClientRect = () => ({ top: 100, bottom: 500, left: 0, right: 390, width: 390, height: 400, x: 0, y: 100, toJSON: () => ({}) });
    Object.defineProperty(scroller, "clientHeight", { value: 400 });
    Object.defineProperty(scroller, "scrollHeight", { value: 1200 });
    Object.defineProperty(scroller, "scrollTop", { value: 780 });

    const add = (id: string, thread: string, top: number, bottom: number) => {
      const el = document.createElement("div");
      el.setAttribute("data-citation-source", id);
      el.setAttribute("data-citation-thread", thread);
      el.getBoundingClientRect = () => ({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top, toJSON: () => ({}) });
      scroller.appendChild(el);
    };

    add("m-above", "t-lizhi", -200, 50); // scrolled above viewport
    add("m-long", "t-lizhi", 20, 350); // long message overlapping top of viewport
    add("m-visible", "t-lizhi", 360, 460); // fully visible
    add("m-stale", "t-other", 360, 460); // stale DOM from another thread
    add("m-below", "t-lizhi", 520, 620); // below viewport

    const snap = collectVisibleMessages(scroller, "t-lizhi");
    expect(snap).toEqual({ messageIds: ["m-long", "m-visible"], atBottom: true });
  });

  it("treats mobile drawer and full-screen inbox page as covering the chat", () => {
    const root = document.createElement("div");
    expect(isChatCovered({ phone: true, inboxOpen: false, backLabel: "打开机器人列表", root })).toBe(false);
    expect(isChatCovered({ phone: true, inboxOpen: true, backLabel: "打开机器人列表", root })).toBe(true);

    const btn = document.createElement("button");
    btn.setAttribute("aria-label", "打开机器人列表");
    btn.setAttribute("aria-expanded", "true");
    root.appendChild(btn);
    expect(isPhoneDrawerOpen("打开机器人列表", root)).toBe(true);
    expect(isChatCovered({ phone: true, inboxOpen: false, backLabel: "打开机器人列表", root })).toBe(true);

    btn.setAttribute("aria-expanded", "false");
    expect(isChatCovered({ phone: true, inboxOpen: false, backLabel: "打开机器人列表", root })).toBe(false);

    const page = document.createElement("div");
    page.setAttribute("data-inbox-page", "");
    root.appendChild(page);
    expect(isChatCovered({ phone: false, inboxOpen: false, backLabel: "打开机器人列表", root })).toBe(true);
  });

  it("reports visible matches once per unread snapshot and ignores asks or empty snapshots", () => {
    const v = view([
      row("1", { origin: { botId: "lizhi", threadId: "t-lizhi", title: "荔枝", messageId: "m-1" } }),
      row("ask-1", { kind: "ask", tab: "needs-you", unread: true }),
    ]);
    const sig = unreadInfoSignature(v);
    const reported = new Set<string>();

    expect(shouldReportVisible(v, "t-lizhi", { messageIds: [], atBottom: false }, reported, sig)).toBe(false);
    expect(shouldReportVisible(v, "t-lizhi", { messageIds: ["m-1"], atBottom: true }, reported, sig)).toBe(true);

    reported.add(`${sig}|m:m-1`);
    reported.add(`${sig}|t:t-lizhi:1:m-1`);
    reported.add(`${sig}|x:t-lizhi`);
    expect(shouldReportVisible(v, "t-lizhi", { messageIds: ["m-1"], atBottom: true }, reported, sig)).toBe(false);

    // Asks alone produce an empty info signature and never trigger visible-read reports.
    expect(unreadInfoSignature(view([row("ask-1", { kind: "ask", tab: "needs-you", unread: true })]))).toBe("");
  });

  it("ignores streaming text mutations inside existing messages and unrelated DOM updates, while still catching new message bubbles", async () => {
    vi.useFakeTimers();
    const scroller = document.createElement("div");
    scroller.className = "glass-scroller";
    const scrollerRectSpy = vi.fn(() => ({ top: 0, bottom: 500, left: 0, right: 390, width: 390, height: 500, x: 0, y: 0, toJSON: () => ({}) }));
    scroller.getBoundingClientRect = scrollerRectSpy;
    Object.defineProperty(scroller, "clientHeight", { value: 500 });
    Object.defineProperty(scroller, "scrollHeight", { value: 500 });
    Object.defineProperty(scroller, "scrollTop", { value: 0 });

    const log = document.createElement("div");
    log.setAttribute("role", "log");
    const existing = document.createElement("div");
    existing.setAttribute("data-citation-source", "msg-old");
    existing.setAttribute("data-citation-thread", "t-lizhi");
    existing.getBoundingClientRect = () => ({ top: 10, bottom: 80, left: 0, right: 300, width: 300, height: 70, x: 0, y: 10, toJSON: () => ({}) });
    const streamBody = document.createElement("p");
    existing.appendChild(streamBody);
    log.appendChild(existing);
    scroller.appendChild(log);

    const appRoot = document.createElement("div");
    appRoot.id = "root";
    const chatWrap = document.createElement("div");
    const frameWrap = document.createElement("div");
    frameWrap.appendChild(scroller);
    chatWrap.appendChild(frameWrap);
    const sidebar = document.createElement("aside");
    const host = document.createElement("div");
    appRoot.append(chatWrap, sidebar, host);
    document.body.append(appRoot);

    inboxState.view = view([row("2", { origin: { botId: "lizhi", threadId: "t-lizhi", title: "荔枝", messageId: "msg-new" } })]);

    const state = {
      hydrated: true,
      newChat: null,
      activeView: "chat",
      selectedId: "lizhi",
      bots: [{ id: "lizhi", threadId: "t-lizhi" }],
      groups: [],
    } as unknown as AppState;

    function Harness() {
      useInboxVisibleSeen(state, { inboxOpen: false, backLabel: "打开机器人列表" });
      return null;
    }

    const root = createRoot(host);
    act(() => root.render(createElement(Harness)));
    act(() => { vi.advanceTimersByTime(300); });
    scrollerRectSpy.mockClear();

    // Streaming text inside an existing bubble and mutations outside the chat scroller must not trigger rescanning.
    for (let i = 0; i < 10; i += 1) {
      const span = document.createElement("span");
      span.textContent = `chunk-${i}`;
      streamBody.appendChild(span);
      const sidebarItem = document.createElement("div");
      sidebarItem.textContent = `tick-${i}`;
      sidebar.appendChild(sidebarItem);
    }
    await Promise.resolve();
    act(() => { vi.advanceTimersByTime(500); });
    expect(scrollerRectSpy).not.toHaveBeenCalled();

    // Adding a real message bubble with [data-citation-source] triggers rescan and reports seen.
    const added = document.createElement("div");
    added.setAttribute("data-citation-source", "msg-new");
    added.setAttribute("data-citation-thread", "t-lizhi");
    added.getBoundingClientRect = () => ({ top: 100, bottom: 180, left: 0, right: 300, width: 300, height: 80, x: 0, y: 100, toJSON: () => ({}) });
    log.appendChild(added);
    await Promise.resolve();
    act(() => { vi.advanceTimersByTime(300); });
    expect(scrollerRectSpy).toHaveBeenCalledTimes(1);
    expect(inboxState.markVisibleInboxSeen).toHaveBeenCalledWith({
      threadId: "t-lizhi",
      messageIds: ["msg-old", "msg-new"],
      atBottom: true,
    });

    // Remounting an outer wrapper (like HandoffExchange returning to ChatView under the same threadId) rebinds scroll.
    const nextWrapper = document.createElement("div");
    const nextScroller = document.createElement("div");
    nextScroller.className = "glass-scroller";
    Object.defineProperty(nextScroller, "clientHeight", { value: 600, configurable: true });
    Object.defineProperty(nextScroller, "scrollHeight", { value: 600, configurable: true });
    Object.defineProperty(nextScroller, "scrollTop", { value: 0, configurable: true });
    const nextRectSpy = vi.spyOn(nextScroller, "getBoundingClientRect").mockReturnValue({
      top: 0, bottom: 600, left: 0, right: 320, width: 320, height: 600, x: 0, y: 0, toJSON: () => ({}),
    });
    const nextLog = document.createElement("div");
    nextLog.setAttribute("role", "log");
    const msgAfterRemount = document.createElement("div");
    msgAfterRemount.setAttribute("data-citation-source", "msg-after");
    msgAfterRemount.setAttribute("data-citation-thread", "t-lizhi");
    msgAfterRemount.getBoundingClientRect = () => ({ top: 20, bottom: 80, left: 0, right: 300, width: 300, height: 60, x: 0, y: 20, toJSON: () => ({}) });
    nextLog.appendChild(msgAfterRemount);
    nextScroller.appendChild(nextLog);
    nextWrapper.appendChild(nextScroller);
    chatWrap.replaceWith(nextWrapper);
    await Promise.resolve();
    nextRectSpy.mockClear();
    nextScroller.dispatchEvent(new Event("scroll"));
    act(() => { vi.advanceTimersByTime(300); });
    expect(nextRectSpy).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });
});
