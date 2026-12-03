// suyuan fork: the list of bots is asked for as the page starts, beside the session check and the app's script, not
// after them. Before, a cold start was four waits in a row over the relay (12-03): the page, the session, the live
// stream's hello (or a one-second fallback), then the list. Now the list's answer is on its way from the first moment
// and the app, once mounted, takes it as its first snapshot (src/state/chat-snapshot.ts).
//
// The live stream opens after the list was read, so frames in between would be lost. The server says where its stream
// stood when it read the list (the `x-suyuan-cursor` header, server/routes/threads.ts); the stream opens from there
// (`since`, src/lib/live-events.ts) and replays what came after, as a reconnect does. No second list is read. Without
// the header (an older server, a relay that drops it) the stream opens as upstream's does and its hello asks for a
// fresh list, which replaces this one.
//
// A page that is not signed in gets 401 for the list and nothing is kept (src/main.tsx drops it).
import { readLastConversation } from "@/lib/last-conversation";
import { serverFetch } from "@/lib/relay-server";
import { onListNow, plainStart } from "./phone-home";

/** src/state/message-history.ts MESSAGE_PAGE_SIZE and src/state/chat-snapshot.ts SNAPSHOT_TAIL, which this file cannot
 * load: it runs before the app's script. The suyuan test holds them equal. */
export const PAGE_SIZE = 200;
export const TAIL = 20;
/** The rows of an unopened conversation on a phone's list: the list reads its last lines, nobody its history. */
export const HOME_TAIL = 6;
/** The rows Simple mode draws that one answer should hold: a phone's screen and a half. */
export const MIN_VISIBLE = 30;
const QUIET_KEY = "suyuan:quiet-mode";
const PAGES_WITHOUT_THE_APP = new Set(["/home", "/pair", "/desktop-viewer"]);

let quietNoted: boolean | undefined;

/** Whether the app shows each bot as one conversation with its tool steps hidden: what the shell last said, here or in
 * an earlier start (the shell knows only once the settings have loaded, after the first list is asked for). */
export function quietMode(): boolean {
  if (quietNoted !== undefined) return quietNoted;
  try {
    return localStorage.getItem(QUIET_KEY) === "1";
  } catch {
    return false;
  }
}

/** The shell, once the settings have loaded (./use-suyuan.ts). */
export function noteQuietMode(quiet: boolean): void {
  if (quietNoted === quiet) return;
  quietNoted = quiet;
  try {
    localStorage.setItem(QUIET_KEY, quiet ? "1" : "0");
  } catch {
    // Not kept: the next start asks as upstream does.
  }
}

/** What a conversation's page is asked with (src/state/message-history.ts, src/state/chat-snapshot.ts). */
export function visibleFloor(): string {
  return quietMode() ? `&minVisible=${MIN_VISIBLE}` : "";
}

/** Whether the first snapshot leaves the conversation it would resume as a tail: the phone's list covers it. */
export function listFirst(): boolean {
  return onListNow();
}

/** The list of bots as the app asks for it. On a phone's list no conversation is open, so none gets its whole page (445
 * to 492 KB for 荔枝) and each sends a shorter tail. In Simple mode the open one reaches back to rows it draws, and the
 * settled threads stay out (server/suyuan/visible-page.ts) unless the page opened on a notification or a link, which
 * may name one of them. */
export function snapshotPath(selectedId: string, resumeId: string | undefined): string {
  const home = listFirst(), quiet = quietMode();
  const open = home ? "" : [...new Set([selectedId, resumeId ?? ""].filter(Boolean))].map(encodeURIComponent).join(",");
  return `/api/bots?messages=${PAGE_SIZE}&tail=${home && quiet ? HOME_TAIL : TAIL}${open ? `&open=${open}` : ""}${quiet ? visibleFloor() : ""}${quiet && plainStart() ? "&lean=1" : ""}`;
}

interface Boot {
  path: string;
  /** The list, rejected when the answer cannot be used. */
  body: Promise<unknown>;
  /** Settles when the answer's first bytes are in, with the stream's cursor when it carries one. */
  cursor: Promise<string | null>;
  taken: boolean;
}

let boot: Boot | null = null;

/** As the page starts (./boot.ts): asks for the list the app will ask for first. */
export function startBootSnapshot(): void {
  if (boot || typeof window === "undefined" || typeof location === "undefined" || PAGES_WITHOUT_THE_APP.has(location.pathname)) return;
  // The desktop app's window reaches its server another way and starts in a millisecond.
  if ((window as { ogb?: unknown }).ogb) return;
  const path = snapshotPath("", readLastConversation() ?? undefined);
  const response = serverFetch(path, { headers: { "content-type": "application/json" } });
  const started: Boot = {
    path,
    body: response.then((res) => (res.ok ? res.json() as Promise<unknown> : Promise.reject(new Error(String(res.status))))),
    cursor: response.then((res) => (res.ok ? res.headers.get("x-suyuan-cursor") : null), () => null),
    taken: false,
  };
  // Neither is awaited everywhere: a failed start must not show as an unhandled rejection.
  started.body.catch(() => {});
  boot = started;
}

/** The session said "signed out": whatever the list answered is not for this page. */
export function dropBootSnapshot(): void {
  boot = null;
}

/** Whether the list asked for at the start still waits for the app to take it. */
export function bootSnapshotWaiting(): boolean {
  return boot !== null && !boot.taken;
}

/** How long the stream waits for the start's answer to begin. The list and the session were asked for together, so by
 * the time the app has mounted the list's first bytes are in or a moment away. */
const CURSOR_GRACE_MS = 300;
let openedFromCursor = false;

/** Opens the live stream (src/state/store.tsx) from the server's cursor as it read the start's list, while that list
 * still waits to be taken: the app shows meanwhile, the stream opens when the answer has begun. With no such list, no
 * cursor on its answer, or an answer that has not begun in time, the stream opens as upstream's does (`since` null) and
 * its hello asks for a snapshot. Returns what closes the stream, or stops it from opening. */
export function openLiveFromBoot(open: (since: string | null) => () => void, graceMs = CURSOR_GRACE_MS): () => void {
  const waiting = boot;
  openedFromCursor = false;
  if (!waiting || waiting.taken) return open(null);
  let close: (() => void) | null = null, stopped = false;
  const go = (since: string | null) => {
    if (stopped || close) return;
    openedFromCursor = since !== null;
    close = open(since);
  };
  const timer = setTimeout(() => go(null), graceMs);
  void waiting.cursor.then((value) => {
    clearTimeout(timer);
    go(value);
  });
  return () => {
    stopped = true;
    clearTimeout(timer);
    close?.();
  };
}

/** The start's list for `path`, once: undefined when there is none, it was taken, or the app now asks for another list.
 * An answer that cannot be used is asked for again the usual way, which also handles a refusal. */
export function takeBootSnapshot<T>(path: string, read: (path: string) => Promise<T>): Promise<T> | undefined {
  const waiting = boot;
  if (!waiting || waiting.taken) return undefined;
  waiting.taken = true;
  if (waiting.path !== path) return undefined;
  return (waiting.body as Promise<T>).catch(() => read(path));
}

/** How long the app waits for the stream's hello before it loads its first snapshot (src/state/store.tsx): not at all
 * when the start's list is waiting. */
export function firstHydrationDelay(upstreamMs: number): number {
  return bootSnapshotWaiting() ? 0 : upstreamMs;
}

const RETRY_MIN_MS = 1_000, RETRY_MAX_MS = 10_000;

/** The app's first load (src/state/store.tsx). A stream that opened from the start's cursor never asks for a snapshot,
 * so a first load that fails is tried again here, a second later and then more slowly, until it lands or the app is
 * gone. A stream that opened upstream's way asks by itself, and this stands aside. */
export function firstHydration(hydrate: () => Promise<boolean>, alive: () => boolean): () => void {
  let wait = RETRY_MIN_MS;
  const run = (): void => {
    void hydrate().then((loaded) => {
      if (loaded || !openedFromCursor || !alive()) return;
      setTimeout(run, wait);
      wait = Math.min(RETRY_MAX_MS, wait * 2);
    }, () => {});
  };
  return run;
}

/** For tests. */
export function forgetBootSnapshot(): void {
  boot = null;
  quietNoted = undefined;
  openedFromCursor = false;
}
