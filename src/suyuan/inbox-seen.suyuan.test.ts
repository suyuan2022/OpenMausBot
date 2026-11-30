// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { InboxRow, InboxView } from "../../shared/inbox";
import { collectVisibleMessages, findChatScroller, isChatCovered, isPhoneDrawerOpen, shouldReportVisible, unreadInfoSignature } from "./inbox-seen";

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
});
