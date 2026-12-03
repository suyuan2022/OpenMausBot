// suyuan fork: the list of bots is asked for as the page starts, taken once by the app, and the stream resumes from it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const serverFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/relay-server", () => ({ serverFetch }));

import { SNAPSHOT_TAIL } from "@/state/chat-snapshot";
import { MESSAGE_PAGE_SIZE } from "@/state/message-history";
import {
  bootSnapshotWaiting, dropBootSnapshot, firstHydration, firstHydrationDelay, forgetBootSnapshot, HOME_TAIL, MIN_VISIBLE, noteQuietMode, openLiveFromBoot, PAGE_SIZE,
  quietMode, snapshotPath, startBootSnapshot, TAIL, takeBootSnapshot, visibleFloor,
} from "./boot-snapshot";
import { forgetStart, noteListOpen } from "./phone-home";

function storage(initial: Record<string, string> = {}) {
  const held = new Map(Object.entries(initial));
  vi.stubGlobal("localStorage", { getItem: (key: string) => held.get(key) ?? null, setItem: (key: string, value: string) => { held.set(key, value); }, removeItem: (key: string) => { held.delete(key); } });
  return held;
}
const page = (phone: boolean, search = "", pathname = "/") => {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: phone }) });
  vi.stubGlobal("location", { pathname, search });
};
const answer = (body: unknown, init: { status?: number; cursor?: string } = {}) => ({
  ok: (init.status ?? 200) < 400, status: init.status ?? 200, json: async () => body, headers: { get: (name: string) => (name === "x-suyuan-cursor" ? init.cursor ?? null : null) },
});
const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

beforeEach(() => { serverFetch.mockReset(); });
afterEach(() => { forgetBootSnapshot(); forgetStart(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("the list of bots as the app asks for it", () => {
  it("holds the same page sizes as the app's own first read", () => {
    expect(PAGE_SIZE).toBe(MESSAGE_PAGE_SIZE);
    expect(TAIL).toBe(SNAPSHOT_TAIL);
  });

  it("is upstream's, to the letter, outside Simple mode and off the phone's list", () => {
    storage();
    page(false);
    expect(snapshotPath("b1", "b2")).toBe("/api/bots?messages=200&tail=20&open=b1,b2");
    expect(snapshotPath("", undefined)).toBe("/api/bots?messages=200&tail=20");
    expect(snapshotPath("b1", "b1"), "the same conversation named once").toBe("/api/bots?messages=200&tail=20&open=b1");
    expect(visibleFloor()).toBe("");
  });

  it("opens no conversation on a phone's list: the one it would resume stays a tail, and nobody's page is sent", () => {
    storage({ "suyuan:quiet-mode": "1" });
    page(true);
    expect(snapshotPath("lizhi", "lizhi")).toBe(`/api/bots?messages=200&tail=${HOME_TAIL}&minVisible=${MIN_VISIBLE}&lean=1`);
  });

  it("asks an open conversation to reach back to rows Simple mode draws, in a wide window and inside a chat", () => {
    storage({ "suyuan:quiet-mode": "1" });
    page(false);
    expect(snapshotPath("", "shop")).toBe(`/api/bots?messages=200&tail=20&open=shop&minVisible=${MIN_VISIBLE}&lean=1`);
    expect(visibleFloor()).toBe(`&minVisible=${MIN_VISIBLE}`);
    forgetStart();
    page(true);
    noteListOpen(false);
    expect(snapshotPath("shop", "shop"), "a phone inside a conversation (a reconnect) asks for that conversation").toContain("&open=shop&minVisible=");
  });

  it("keeps every thread when the page opened on a notification or a link, which may name a settled one", () => {
    storage({ "suyuan:quiet-mode": "1" });
    page(true, "?pushBot=b1&pushThread=old-run");
    expect(snapshotPath("", "b1")).toBe(`/api/bots?messages=200&tail=20&open=b1&minVisible=${MIN_VISIBLE}`);
  });

  it("learns Simple mode from the shell and remembers it for the next start", () => {
    const held = storage();
    expect(quietMode(), "never told: upstream's request").toBe(false);
    noteQuietMode(true);
    expect(held.get("suyuan:quiet-mode")).toBe("1");
    expect(quietMode()).toBe(true);
    noteQuietMode(false);
    expect(held.get("suyuan:quiet-mode")).toBe("0");
    forgetBootSnapshot();
    expect(quietMode(), "the next start reads what was kept").toBe(false);
  });
});

describe("the start's list", () => {
  it("is asked for at once, for exactly the list the app asks first, and taken once", async () => {
    storage({ "suyuan:quiet-mode": "1", "openmausbot.lastConversation.v1": "lizhi" });
    page(true);
    serverFetch.mockResolvedValue(answer({ bots: [{ id: "lizhi" }] }, { cursor: "s:7" }));
    startBootSnapshot();
    expect(serverFetch).toHaveBeenCalledWith(snapshotPath("", "lizhi"), expect.anything());
    expect(bootSnapshotWaiting()).toBe(true);
    expect(firstHydrationDelay(1000), "the first load does not wait for the stream's hello").toBe(0);
    const read = vi.fn();
    await expect(takeBootSnapshot(snapshotPath("lizhi", "lizhi"), read)).resolves.toEqual({ bots: [{ id: "lizhi" }] });
    expect(read).not.toHaveBeenCalled();
    expect(bootSnapshotWaiting()).toBe(false);
    expect(takeBootSnapshot(snapshotPath("lizhi", "lizhi"), read), "a reconnect's snapshot is read afresh").toBeUndefined();
    expect(serverFetch).toHaveBeenCalledTimes(1);
  });

  it("is not asked for on the pages that are not the app, in the desktop app, or twice", () => {
    storage();
    for (const pathname of ["/pair", "/home", "/desktop-viewer"]) { page(true, "", pathname); startBootSnapshot(); }
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }), ogb: {} });
    vi.stubGlobal("location", { pathname: "/", search: "" });
    startBootSnapshot();
    expect(serverFetch).not.toHaveBeenCalled();
    expect(firstHydrationDelay(1000), "upstream's wait").toBe(1000);
    page(false);
    serverFetch.mockResolvedValue(answer({ bots: [] }));
    startBootSnapshot();
    startBootSnapshot();
    expect(serverFetch).toHaveBeenCalledTimes(1);
  });

  it("is left alone when the app now asks for another list", async () => {
    storage();
    page(false);
    serverFetch.mockResolvedValue(answer({ bots: [] }));
    startBootSnapshot();
    expect(takeBootSnapshot("/api/bots?messages=200&tail=20&open=another", vi.fn())).toBeUndefined();
    expect(bootSnapshotWaiting()).toBe(false);
  });

  it("falls back to the app's usual read when its answer cannot be used, which also handles a refusal", async () => {
    storage();
    page(false);
    serverFetch.mockResolvedValue(answer({ error: "unauthorized" }, { status: 401 }));
    startBootSnapshot();
    const read = vi.fn(async () => ({ bots: ["fresh"] }));
    await expect(takeBootSnapshot(snapshotPath("", undefined), read)).resolves.toEqual({ bots: ["fresh"] });
    expect(read).toHaveBeenCalledWith(snapshotPath("", undefined));
    forgetBootSnapshot();
    serverFetch.mockRejectedValue(new Error("offline"));
    startBootSnapshot();
    await expect(takeBootSnapshot(snapshotPath("", undefined), read)).resolves.toEqual({ bots: ["fresh"] });
  });

  it("is dropped when the session says signed out: the app's first read is then its own", async () => {
    storage();
    page(false);
    serverFetch.mockResolvedValue(answer({ bots: ["someone's"] }, { cursor: "s:1" }));
    startBootSnapshot();
    dropBootSnapshot();
    expect(bootSnapshotWaiting()).toBe(false);
    expect(takeBootSnapshot(snapshotPath("", undefined), vi.fn())).toBeUndefined();
  });
});

describe("the live stream after the start's list", () => {
  it("opens from the server's cursor as it read the list, once the answer has begun", async () => {
    storage();
    page(false);
    let begin!: (value: unknown) => void;
    serverFetch.mockReturnValue(new Promise((resolve) => { begin = resolve; }));
    startBootSnapshot();
    const close = vi.fn(), open = vi.fn((_since: string | null) => close);
    const stop = openLiveFromBoot(open, 300);
    expect(open, "the app shows meanwhile; the stream waits for the answer to begin").not.toHaveBeenCalled();
    begin(answer({ bots: [] }, { cursor: "ab12:41" }));
    await settle();
    expect(open).toHaveBeenCalledWith("ab12:41");
    stop();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("opens as upstream's when the answer carries no cursor, has not begun in time, or there was no start's list", async () => {
    vi.useFakeTimers();
    storage();
    page(false);
    const open = vi.fn((_since: string | null) => () => {});
    openLiveFromBoot(open);
    expect(open, "no list was asked for: at once").toHaveBeenCalledWith(null);
    serverFetch.mockResolvedValue(answer({ bots: [] }));
    startBootSnapshot();
    open.mockClear();
    openLiveFromBoot(open);
    await settle();
    expect(open, "an older server: no cursor").toHaveBeenCalledWith(null);
    forgetBootSnapshot();
    serverFetch.mockReturnValue(new Promise(() => {}));
    startBootSnapshot();
    open.mockClear();
    openLiveFromBoot(open, 300);
    vi.advanceTimersByTime(299);
    expect(open).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(open, "the answer is slow: the stream does not wait for it").toHaveBeenCalledWith(null);
  });

  it("never opens once the app is gone", async () => {
    storage();
    page(false);
    let begin!: (value: unknown) => void;
    serverFetch.mockReturnValue(new Promise((resolve) => { begin = resolve; }));
    startBootSnapshot();
    const open = vi.fn((_since: string | null) => () => {});
    openLiveFromBoot(open)();
    begin(answer({ bots: [] }, { cursor: "s:1" }));
    await settle();
    expect(open).not.toHaveBeenCalled();
  });
});

describe("the app's first load", () => {
  it("is tried again when it fails under a stream that resumed from the cursor, which never asks for a snapshot itself", async () => {
    vi.useFakeTimers();
    storage();
    page(false);
    serverFetch.mockResolvedValue(answer({ bots: [] }, { cursor: "s:1" }));
    startBootSnapshot();
    openLiveFromBoot(() => () => {});
    await settle();
    const hydrate = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    firstHydration(hydrate, () => true)();
    await settle();
    expect(hydrate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(hydrate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(hydrate).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hydrate, "it landed").toHaveBeenCalledTimes(3);
  });

  it("is upstream's single try under a stream that opened upstream's way (its hello asks again), and stops with the app", async () => {
    vi.useFakeTimers();
    storage();
    page(false);
    openLiveFromBoot(() => () => {});
    const hydrate = vi.fn().mockResolvedValue(false);
    firstHydration(hydrate, () => true)();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hydrate).toHaveBeenCalledTimes(1);
    serverFetch.mockResolvedValue(answer({ bots: [] }, { cursor: "s:1" }));
    startBootSnapshot();
    openLiveFromBoot(() => () => {});
    await settle();
    const gone = vi.fn().mockResolvedValue(false);
    firstHydration(gone, () => false)();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(gone).toHaveBeenCalledTimes(1);
  });
});
