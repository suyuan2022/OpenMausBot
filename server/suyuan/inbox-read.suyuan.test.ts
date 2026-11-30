import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createPlaceInbox, type PlaceInboxDeps } from "../host/place-inbox.ts";
import { createInboxRoutes } from "../routes/inbox.ts";
import type { Message, StoreChange } from "../store.ts";
import { lineReadByVisible, readsWith, reportsTo, resolveLineMessageId } from "./inbox-read.ts";

type Task = { threadId: string; createdAt: number; routineRunId?: string; openedBy?: { threadId?: string } };

// Lily is the Chief; she handed work to Maus, whose thread opened one on Scout. Maus also has a scheduled run.
const bots: Record<string, { id: string; threadId: string; tasks: Task[] }> = {
  lily: { id: "lily", threadId: "lily-home", tasks: [{ threadId: "lily-home", createdAt: 1 }] },
  maus: { id: "maus", threadId: "maus-home", tasks: [
    { threadId: "maus-home", createdAt: 1 },
    { threadId: "maus-work", createdAt: 2, openedBy: { threadId: "lily-home" } },
    { threadId: "maus-run", createdAt: 3, routineRunId: "run-1" },
    { threadId: "maus-loop", createdAt: 4, openedBy: { threadId: "scout-loop" } },
  ] },
  scout: { id: "scout", threadId: "scout-home", tasks: [
    { threadId: "scout-home", createdAt: 1 },
    { threadId: "scout-work", createdAt: 2, openedBy: { threadId: "maus-work" } },
    { threadId: "scout-loop", createdAt: 3, openedBy: { threadId: "maus-loop" } },
  ] },
};
const store = {
  botByThread: (threadId: string) => Object.values(bots).find((bot) => bot.tasks.some((task) => task.threadId === threadId)),
  bot: (botId: string) => bots[botId],
  tasks: (botId: string) => bots[botId]?.tasks ?? [],
};
const noLive = () => null;

describe("a background run is read with the conversation it reports to", () => {
  it("handed work reports to the thread that opened it, a scheduled run to its bot's home, a home to nothing", () => {
    expect(reportsTo(store, "maus-work", noLive)).toBe("lily-home");
    expect(reportsTo(store, "maus-run", noLive)).toBe("maus-home");
    expect(reportsTo(store, "maus-home", noLive)).toBeNull();
    expect(reportsTo(store, "nowhere", noLive)).toBeNull();
  });

  it("a live handoff names the thread waiting on it before the thread that first opened the run", () => {
    expect(reportsTo(store, "maus-work", (id) => (id === "maus-work" ? "lily-other" : null))).toBe("lily-other");
  });

  it("reading a conversation reads runs reporting to it however deep, and nothing else", () => {
    expect(readsWith(store, "scout-work", "lily-home", noLive)).toBe(true);
    expect(readsWith(store, "scout-work", "maus-work", noLive)).toBe(true);
    expect(readsWith(store, "maus-run", "maus-home", noLive)).toBe(true);
    expect(readsWith(store, "lily-home", "lily-home", noLive)).toBe(true);
    expect(readsWith(store, "maus-run", "lily-home", noLive)).toBe(false);
    expect(readsWith(store, "scout-work", "scout-home", noLive)).toBe(false);
    expect(readsWith(store, "maus-loop", "lily-home", noLive), "a loop in the openers stops").toBe(false);
  });
});

describe("matching visible messages to inbox lines", () => {
  it("resolves exact message ids, direct messages, and legacy routine lines stored before messageId existed", () => {
    expect(resolveLineMessageId({ id: "m1", kind: "message", threadId: "lily-home", text: "hi", at: 1000 }, [])).toBe("m1");
    expect(resolveLineMessageId({ id: "l1", kind: "result", threadId: "lily-home", messageId: "post-1", text: "r: hello", at: 1000 }, [])).toBe("post-1");
    const legacyMessages = [
      { id: "m-old", role: "bot", kind: "text", at: 1000, text: "早呀，周一好消息" },
      { id: "m-new", role: "bot", kind: "text", at: 50_000, text: "这四个小时只有一件事要你回，是龙城飞将的私聊。" },
    ];
    expect(resolveLineMessageId({
      id: "l-legacy", kind: "result", threadId: "lily-home", at: 50_500,
      text: "微信代看：该看哪个群、该回谁: 这四个小时只有一件事要你回，是龙城飞将的私聊。",
    }, legacyMessages)).toBe("m-new");
  });

  it("marks only visible lines read when scrolling, and clears cross-thread reports bidirectionally", () => {
    const messages = new Map<string, Array<{ id: string; role: string; kind: string; at: number; text?: string }>>([
      ["lily-home", [
        { id: "m-morning", role: "bot", kind: "text", at: 1000, text: "晨间开场" },
        { id: "m-wechat", role: "bot", kind: "text", at: 2000, text: "微信代看结果" },
      ]],
    ]);
    const helpers = {
      messagesFor: (id: string) => messages.get(id) ?? [],
      readsWith: (lineThread: string, opened: string) => readsWith(store, lineThread, opened, noLive),
    };
    const morning = { id: "l1", kind: "result" as const, threadId: "lily-home", messageId: "m-morning", sourceThreadId: "run-morning", text: "晨间: 晨间开场", at: 1000 };
    const wechat = { id: "l2", kind: "result" as const, threadId: "lily-home", messageId: "m-wechat", sourceThreadId: "run-wechat", text: "微信代看: 微信代看结果", at: 2000 };

    // Opening at the bottom shows m-wechat, not m-morning (scrolled above the viewport).
    expect(lineReadByVisible(wechat, { threadId: "lily-home", messageIds: new Set(["m-wechat"]), atBottom: true }, helpers)).toBe(true);
    expect(lineReadByVisible(morning, { threadId: "lily-home", messageIds: new Set(["m-wechat"]), atBottom: true }, helpers)).toBe(false);

    // Scrolling up to reveal m-morning clears it.
    expect(lineReadByVisible(morning, { threadId: "lily-home", messageIds: new Set(["m-morning"]), atBottom: false }, helpers)).toBe(true);

    // Reading the background execution thread itself also clears the report posted into the home chat.
    expect(lineReadByVisible(wechat, { threadId: "run-wechat", messageIds: new Set(["exec-msg"]), atBottom: true }, helpers)).toBe(true);
  });
});

describe("the inbox off a team", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const OWNER = { kind: "owner-session" } as unknown as RequestAuth;

  function makeInbox(opts: { changed?: () => void } = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), "inbox-read-"));
    dirs.push(dataDir);
    const named = { id: "maus", name: "Maus", threadId: "maus-home", color: "blue", notifications: false };
    const byThread = new Map<string, Message[]>();
    const listeners = new Set<(change: StoreChange) => void>();
    const emit = (change: StoreChange) => { for (const fn of listeners) fn(change); };
    let clock = 1_000;
    const inbox = createPlaceInbox({
      dataDir,
      now: () => (clock += 1_000),
      changed: opts.changed,
      store: {
        bot: () => named, botByThread: () => named, taskByThread: (_bot: string, threadId: string) => ({ threadId, title: threadId }),
        groupByThread: () => undefined,
        appendMessage: (threadId: string, line: object) => {
          const msg = { ...line, id: `m-${clock}`, at: clock } as Message;
          byThread.set(threadId, [...(byThread.get(threadId) ?? []), msg]);
          return msg;
        },
        patchTask: () => undefined, patchGroup: () => undefined,
        messagesFor: (threadId: string) => byThread.get(threadId) ?? [],
        onChange: (fn: (change: StoreChange) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
      } as unknown as PlaceInboxDeps["store"],
      openCards: () => [], live: () => false, viewer: () => ({ kind: "owner" }), sees: () => true, mayAnswer: () => true,
      guestOf: () => null, guestName: () => undefined, handedBy: () => null, send: () => undefined,
      readsWith: (lineThread, opened) => readsWith(store, lineThread, opened, noLive),
      seenByVisible: (line, seen) => lineReadByVisible(line, seen, {
        messagesFor: (id) => byThread.get(id) ?? [],
        readsWith: (lineThread, opened) => readsWith(store, lineThread, opened, noLive),
      }),
    });
    return { inbox, byThread, emit, now: () => clock };
  }

  it("marks a line from handed work read when the person reads the conversation that handed it, not before", () => {
    const { inbox } = makeInbox();
    inbox.message("maus", "maus-work", "45 is not on yet.");
    const unread = () => inbox.view(OWNER).rows.map((row) => row.unread);
    expect(unread()).toEqual([true]);
    inbox.seen(OWNER, "scout-home");
    expect(unread(), "another conversation reads nothing").toEqual([true]);
    inbox.seen(OWNER, "lily-home");
    expect(unread()).toEqual([false]);
    expect(inbox.count(OWNER)).toBe(0);
  });

  it("replaces a routine's previous unread line when a newer run reports, and focuses the exact message", () => {
    const changed = vi.fn();
    const { inbox, byThread } = makeInbox({ changed });
    byThread.set("maus-home", [
      { id: "rep-1", role: "bot", kind: "text", text: "12:00 微信代看", at: 2000 } as Message,
      { id: "rep-2", role: "bot", kind: "text", text: "14:00 微信代看", at: 3000 } as Message,
      { id: "other-1", role: "bot", kind: "text", text: "13:00 吃药提醒", at: 2500 } as Message,
    ]);
    inbox.route({ kind: "done", botId: "maus", botName: "Maus", threadId: "maus-home", title: "done", body: "微信代看: 12:00" }, { routine: true, routineId: "r-wechat", messageId: "rep-1", executionThreadId: "run-1" });
    inbox.route({ kind: "done", botId: "maus", botName: "Maus", threadId: "maus-home", title: "done", body: "吃药提醒: 13:00" }, { routine: true, routineId: "r-med", messageId: "other-1", executionThreadId: "run-med" });
    inbox.route({ kind: "done", botId: "maus", botName: "Maus", threadId: "maus-home", title: "done", body: "微信代看: 14:00" }, { routine: true, routineId: "r-wechat", messageId: "rep-2", executionThreadId: "run-2" });

    const rows = inbox.view(OWNER).rows;
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => [r.text, r.origin?.messageId])).toEqual([
      ["微信代看: 14:00", "rep-2"],
      ["吃药提醒: 13:00", "other-1"],
    ]);

    // Seeing only rep-2 clears the wechat row and keeps the off-screen med row unread.
    expect(inbox.seenVisible(OWNER, { threadId: "maus-home", messageIds: ["rep-2"], atBottom: true })).toBe(1);
    expect(inbox.count(OWNER)).toBe(1);
    expect(inbox.view(OWNER).rows.filter((r) => r.unread).map((r) => r.origin?.messageId)).toEqual(["other-1"]);

    // Seeing other-1 clears the remaining row and broadcasts change for other devices.
    expect(inbox.seenVisible(OWNER, { threadId: "maus-home", messageIds: ["other-1"], atBottom: false })).toBe(1);
    expect(inbox.count(OWNER)).toBe(0);
    expect(changed).toHaveBeenCalled();
  });

  it("marks prior unread routine reports read when the person sends a message in that chat", () => {
    const { inbox, emit, now } = makeInbox();
    inbox.route({ kind: "done", botId: "maus", botName: "Maus", threadId: "maus-home", title: "done", body: "微信代看: 18:00" }, { routine: true, routineId: "r-wechat", messageId: "rep-3" });
    expect(inbox.count(OWNER)).toBe(1);

    emit({ type: "message", threadId: "maus-home", message: { id: "u1", role: "user", kind: "text", text: "知道了", at: now() + 500 } as Message });
    expect(inbox.count(OWNER)).toBe(0);
  });

  it("exposes POST /api/inbox/seen with client scope and returns the updated view", async () => {
    const { inbox } = makeInbox();
    inbox.route({ kind: "done", botId: "maus", botName: "Maus", threadId: "maus-home", title: "done", body: "提醒" }, { routine: true, routineId: "r-1", messageId: "m-seen" });
    const handler = createInboxRoutes({
      view: (auth) => inbox.view(auth),
      count: (auth) => inbox.count(auth),
      markDone: (auth, id) => inbox.markDone(auth, id),
      markRead: (auth, id) => inbox.markRead(auth, id),
      markAllRead: (auth) => inbox.markAllRead(auth),
      seenVisible: (auth, input) => inbox.seenVisible(auth, input),
    });

    expect(requiredScope("POST", "/api/inbox/seen")).toBe("client");

    const call = async (method: string, body: unknown) => {
      let result: { status: number; body: unknown } | null = null;
      await handler({
        req: {} as IncomingMessage,
        res: {} as ServerResponse,
        url: new URL("http://localhost/api/inbox/seen"),
        path: "/api/inbox/seen",
        method,
        auth: OWNER,
        json: (_res, status, payload) => { result = { status, body: payload }; },
        readBody: async () => body,
      });
      return result!;
    };

    expect(await call("GET", null)).toMatchObject({ status: 405 });
    expect(await call("POST", {})).toMatchObject({ status: 400 });
    const res = await call("POST", { threadId: "maus-home", messageIds: ["m-seen"], atBottom: true });
    expect(res.status).toBe(200);
    expect((res.body as { rows: Array<{ unread: boolean }> }).rows.every((r) => !r.unread)).toBe(true);
  });
});
