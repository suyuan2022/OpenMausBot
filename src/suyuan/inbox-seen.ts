// suyuan fork (FORK.md): marks inbox lines seen as soon as their chat messages appear on screen, without requiring the
// conversation itself to carry an unread dot (routine reports do not mark the host chat unread) and without touching
// ChatView.tsx or Sidebar.tsx. Observes `[role="log"]` and its `[data-citation-source]` bubbles.
import { useEffect, useRef } from "react";
import type { InboxView } from "../../shared/inbox";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { markVisibleInboxSeen, useInboxSupport, useInboxView } from "@/state/inbox";
import type { AppState } from "@/state/store";
import { shownChat } from "./open-at-latest";

const REPORT_DEBOUNCE_MS = 250;
const BOTTOM_SLACK_PX = 48;
const VISIBLE_SLOP_PX = 4;

export interface VisibleSnapshot {
  messageIds: string[];
  atBottom: boolean;
}

/** True when the mobile bot-list drawer is currently covering the chat. */
export function isPhoneDrawerOpen(backLabel: string, root: ParentNode = document): boolean {
  const buttons = root.querySelectorAll('button[aria-expanded="true"]');
  for (const button of buttons) {
    if (button.getAttribute("aria-label") === backLabel) return true;
  }
  return false;
}

/** True when the chat transcript is hidden behind another surface or the app is backgrounded. */
export function isChatCovered(opts: { phone: boolean; inboxOpen: boolean; backLabel: string; root?: ParentNode }): boolean {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return true;
  const root = opts.root ?? document;
  if (opts.phone && opts.inboxOpen) return true;
  if (root.querySelector("[data-inbox-page]") !== null) return true;
  if (isPhoneDrawerOpen(opts.backLabel, root)) return true;
  return false;
}

/** The scrollable container around the chat transcript: `ChatView` and `GroupView` place `[role="log"]` inside `.glass-scroller`. */
export function findChatScroller(root: ParentNode = document): Element | null {
  const log = root.querySelector('[role="log"]');
  if (!log) return null;
  return log.closest(".glass-scroller") ?? log;
}

/** Collects every `[data-citation-source]` message id currently intersecting the chat scroller's viewport. */
export function collectVisibleMessages(scroller: Element, expectedThreadId?: string): VisibleSnapshot {
  const viewRect = scroller.getBoundingClientRect();
  const ids: string[] = [];
  const seen = new Set<string>();
  const nodes = scroller.querySelectorAll("[data-citation-source]");
  for (const node of nodes) {
    const id = node.getAttribute("data-citation-source");
    if (!id || seen.has(id)) continue;
    const nodeThread = node.getAttribute("data-citation-thread");
    if (expectedThreadId && nodeThread && nodeThread !== expectedThreadId) continue;
    const rect = node.getBoundingClientRect();
    if (rect.height <= 0 || rect.width <= 0) continue;
    const overlaps = viewRect.height > 0
      ? rect.bottom > viewRect.top + VISIBLE_SLOP_PX && rect.top < viewRect.bottom - VISIBLE_SLOP_PX
      : true;
    if (overlaps) {
      seen.add(id);
      ids.push(id);
    }
  }
  const el = scroller as HTMLElement;
  const atBottom = el.clientHeight > 0
    ? el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK_PX
    : ids.length > 0;
  return { messageIds: ids, atBottom };
}

/** Unread non-ask inbox rows that could be cleared by reading the currently shown chat. */
export function unreadInfoSignature(view: InboxView | null): string {
  if (!view?.rows.length) return "";
  return view.rows
    .filter((row) => row.tab === "info" && row.unread)
    .map((row) => `${row.id}:${row.origin?.threadId ?? ""}:${row.origin?.messageId ?? ""}`)
    .join("|");
}

/** Whether the visible snapshot has any new information worth reporting for the current unread inbox rows. */
export function shouldReportVisible(
  view: InboxView | null,
  threadId: string,
  snapshot: VisibleSnapshot,
  reported: ReadonlySet<string>,
  unreadSig: string,
): boolean {
  if (!unreadSig || !view) return false;
  if (snapshot.messageIds.length === 0 && !snapshot.atBottom) return false;
  const unreadRows = view.rows.filter((row) => row.tab === "info" && row.unread);
  if (!unreadRows.length) return false;
  const visibleSet = new Set(snapshot.messageIds);
  for (const row of unreadRows) {
    const mid = row.origin?.messageId;
    if (mid && visibleSet.has(mid) && !reported.has(`${unreadSig}|m:${mid}`)) return true;
    if (row.origin?.threadId === threadId && !reported.has(`${unreadSig}|t:${threadId}:${snapshot.atBottom ? 1 : 0}:${snapshot.messageIds.join(",")}`)) return true;
    if (row.origin?.threadId && row.origin.threadId !== threadId && !reported.has(`${unreadSig}|x:${threadId}`)) return true;
  }
  return false;
}

export function useInboxVisibleSeen(
  state: AppState,
  opts: { inboxOpen: boolean; backLabel: string },
): void {
  const support = useInboxSupport();
  const view = useInboxView();
  const phone = useMediaQuery(PHONE_LAYOUT, false);
  const shown = shownChat(state);
  const threadId = shown?.threadId ?? null;
  const loaded = state.hydrated === true;
  const active = loaded && support === "yes" && threadId !== null && !state.newChat;
  const unreadSig = unreadInfoSignature(view);

  const latest = useRef({ view, unreadSig, threadId, phone, inboxOpen: opts.inboxOpen, backLabel: opts.backLabel });
  latest.current = { view, unreadSig, threadId, phone, inboxOpen: opts.inboxOpen, backLabel: opts.backLabel };
  const reported = useRef(new Set<string>());

  useEffect(() => {
    reported.current.clear();
  }, [threadId, unreadSig]);

  useEffect(() => {
    if (!active || !threadId || !unreadSig) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let scroller: Element | null = null;
    let io: IntersectionObserver | null = null;
    const observed = new WeakSet<Element>();
    const pendingIds = new Set<string>();

    const flush = () => {
      timer = null;
      const cur = latest.current;
      if (!cur.threadId || !cur.unreadSig || !cur.view) return;
      if (isChatCovered({ phone: cur.phone, inboxOpen: cur.inboxOpen, backLabel: cur.backLabel })) return;
      const log = scroller && scroller.isConnected ? scroller : findChatScroller();
      if (!log) return;
      const snap = collectVisibleMessages(log, cur.threadId);
      for (const id of pendingIds) {
        if (!snap.messageIds.includes(id)) snap.messageIds.push(id);
      }
      pendingIds.clear();
      if (!shouldReportVisible(cur.view, cur.threadId, snap, reported.current, cur.unreadSig)) return;
      for (const id of snap.messageIds) reported.current.add(`${cur.unreadSig}|m:${id}`);
      reported.current.add(`${cur.unreadSig}|t:${cur.threadId}:${snap.atBottom ? 1 : 0}:${snap.messageIds.join(",")}`);
      reported.current.add(`${cur.unreadSig}|x:${cur.threadId}`);
      void markVisibleInboxSeen({ threadId: cur.threadId, messageIds: snap.messageIds, atBottom: snap.atBottom });
    };

    const schedule = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(flush, REPORT_DEBOUNCE_MS);
    };

    const bindBubbles = (log: Element) => {
      if (!io) return;
      for (const node of log.querySelectorAll("[data-citation-source]")) {
        if (!observed.has(node)) {
          observed.add(node);
          io.observe(node);
        }
      }
    };

    const attachScroller = () => {
      const next = findChatScroller();
      if (next === scroller) {
        if (next) bindBubbles(next);
        return;
      }
      if (scroller) scroller.removeEventListener("scroll", schedule);
      io?.disconnect();
      io = null;
      scroller = next;
      if (!scroller) return;
      scroller.addEventListener("scroll", schedule, { passive: true });
      if (typeof IntersectionObserver !== "undefined") {
        io = new IntersectionObserver((entries) => {
          const cur = latest.current;
          if (isChatCovered({ phone: cur.phone, inboxOpen: cur.inboxOpen, backLabel: cur.backLabel })) return;
          let hit = false;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const nodeThread = entry.target.getAttribute("data-citation-thread");
            if (cur.threadId && nodeThread && nodeThread !== cur.threadId) continue;
            const id = entry.target.getAttribute("data-citation-source");
            if (id) { pendingIds.add(id); hit = true; }
          }
          if (hit) schedule();
        }, { root: scroller, threshold: 0.01 });
        bindBubbles(scroller);
      }
      schedule();
    };

    attachScroller();
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(() => {
      attachScroller();
      schedule();
    }) : null;
    mo?.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-expanded", "data-citation-source"] });

    const onReturn = () => schedule();
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);

    return () => {
      if (timer !== null) clearTimeout(timer);
      if (scroller) scroller.removeEventListener("scroll", schedule);
      io?.disconnect();
      mo?.disconnect();
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [active, threadId, unreadSig, opts.inboxOpen, phone, opts.backLabel]);
}
