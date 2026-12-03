// suyuan fork: on a phone the app opens on its list of bots (首页), as a chat app does, not inside the conversation it was
// left on. 12-03, 夙愿: 「我从荔枝窗口划出去退出的话，为什么重新打开不直接进入首页？为什么要恢复进入到那个荔枝会话里面，
// 而且还要卡很久？」 The list is src/App.tsx's drawer (src/hooks/use-bot-list-drawer.ts): it starts open and stays open
// while the bots load, and closes when he taps a bot, a room or a page.
//
// Two starts still go straight into a conversation: a tapped notification (?pushBot=&pushThread=, ./push-resume.ts) and
// a link to a conversation (?thread=, src/lib/thread-refs.ts). A wide window keeps upstream's start: the list beside the
// last conversation.
import { useSyncExternalStore } from "react";
import { PHONE_LAYOUT } from "@/lib/use-media-query";
import { pushTarget } from "./push-resume";

/** Same as src/main.tsx: these pages are not the app. */
const PAGES_WITHOUT_THE_APP = new Set(["/home", "/pair", "/desktop-viewer"]);

/** Whether a start at this address, in a window that matches `phone`, opens on the list of bots. */
export function startsOnHome(place: { pathname: string; search: string }, phone: boolean): boolean {
  if (!phone || PAGES_WITHOUT_THE_APP.has(place.pathname)) return false;
  return pushTarget(place.search) === null && new URLSearchParams(place.search).get("thread") === null;
}

let opened: boolean | undefined;
let plain: boolean | undefined;

/** Whether this page opened on the list of bots. Asked first as the page starts (./boot.ts), before the app takes the
 * notification or the link out of the address, and the answer is kept: it says how the page started, not where it is. */
export function opensOnHome(): boolean {
  if (opened !== undefined) return opened;
  if (typeof window === "undefined" || typeof location === "undefined" || typeof window.matchMedia !== "function") return false;
  opened = startsOnHome(location, window.matchMedia(PHONE_LAYOUT).matches);
  return opened;
}

/** Whether this page started with no conversation named in its address (no notification, no link), in a window of any
 * width. Kept from the first ask, as above. */
export function plainStart(): boolean {
  if (plain !== undefined) return plain;
  if (typeof location === "undefined") return false;
  plain = startsOnHome({ pathname: "/", search: location.search }, true);
  return plain;
}

/** For tests: forget how the page started. */
export function forgetStart(): void {
  opened = undefined;
  plain = undefined;
  listOpen = false;
  listNoted = false;
}

let listOpen = false;
let listNoted = false;
const listeners = new Set<() => void>();

/** The drawer says, as it renders, whether the list is open (src/hooks/use-bot-list-drawer.ts). */
export function noteListOpen(open: boolean): void {
  listNoted = true;
  if (listOpen === open) return;
  listOpen = open;
  queueMicrotask(() => { for (const listener of listeners) listener(); });
}

/** Whether the list covers the conversation now; before the app has drawn anything, whether it will open that way. */
export function onListNow(): boolean {
  return listNoted ? listCoversChat() : opensOnHome();
}

/** Whether the list of bots covers the conversation: open, in a window narrow enough that it takes the whole width. A
 * conversation under it is not being read: a reply there stays unread and still reaches the phone as a notification. */
export function listCoversChat(): boolean {
  return listOpen && typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(PHONE_LAYOUT).matches;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function useListCoversChat(): boolean {
  return useSyncExternalStore(subscribe, listCoversChat, () => false);
}
