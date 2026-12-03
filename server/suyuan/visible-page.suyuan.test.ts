import { describe, expect, it, vi } from "vitest";
import { RUN_STEP_MARK } from "../../shared/skill-burger/layers.ts";
import type { MessagePage } from "../routes/threads.ts";
import { fillVisible, leanBot, minVisibleParam, MIN_VISIBLE_MAX, shownRows, VISIBLE_SCAN_MAX } from "./visible-page.ts";

type Row = MessagePage["messages"][number];
const step = (id: string, extra: object = {}): Row => ({ id, role: "bot", kind: "activity", tool: { name: "Bash", input: `ls ${id}`, output: "x".repeat(400), ok: true }, ...extra });
const line = (id: string, text = "好的"): Row => ({ id, role: "bot", kind: "text", text });
/** A failed turn's row, as shared/failed-turn.ts marks it. */
const FAILED = "error: the engine stopped";

/** A conversation oldest first, read the way the server's store pages it. */
function thread(rows: Row[]) {
  const before = vi.fn((id: string, limit: number): MessagePage | null => {
    const at = rows.findIndex((row) => (row as { id: string }).id === id);
    if (at < 0) return null;
    const from = Math.max(0, at - limit);
    return { messages: rows.slice(from, at), hasMore: from > 0, activeLeafId: "leaf" };
  });
  const tail = (limit: number): MessagePage => ({ messages: rows.slice(-limit), hasMore: rows.length > limit, activeLeafId: "leaf" });
  return { before, tail };
}

describe("minVisible, as a page is asked with it", () => {
  it("is a positive whole number, capped; anything else answers as upstream does", () => {
    expect(minVisibleParam(null)).toBeUndefined();
    expect(minVisibleParam("30")).toBe(30);
    expect(minVisibleParam("9999")).toBe(MIN_VISIBLE_MAX);
    for (const raw of ["0", "-3", "1.5", "abc", ""]) expect(minVisibleParam(raw), raw).toBeUndefined();
  });
});

describe("a page that holds enough rows Simple mode draws", () => {
  it("is the page itself when nobody asked", () => {
    const { before, tail } = thread([step("s1"), line("t1")]);
    const page = tail(200);
    expect(fillVisible(page, undefined, before)).toBe(page);
    expect(before).not.toHaveBeenCalled();
  });

  it("reaches back past a long turn's hidden tool steps in one answer (12-03, shopping: 2 lines among 198 steps)", () => {
    // 30 lines of words, then 598 tool steps, then the two newest lines.
    const rows = [...Array.from({ length: 30 }, (_, i) => line(`old${i}`)), ...Array.from({ length: 598 }, (_, i) => step(`s${i}`)), line("new1"), line("new2")];
    const { before, tail } = thread(rows);
    const page = tail(200);
    expect(shownRows(page.messages)).toBe(2);
    const filled = fillVisible(page, 30, before);
    expect(shownRows(filled.messages)).toBeGreaterThanOrEqual(30);
    expect(filled.messages.map((row) => (row as { id: string }).id), "in order, nothing left out or twice").toEqual(rows.slice(-filled.messages.length).map((row) => (row as { id: string }).id));
    expect(filled.activeLeafId).toBe("leaf");
    expect(filled.hasMore, "the conversation's first rows are held: nothing more to page").toBe(false);
    expect(before.mock.calls.length, "one answer, read in the server's own pages").toBe(3);
  });

  it("stops at the scan limit however few rows are drawn, and says there is more", () => {
    const rows = Array.from({ length: 3000 }, (_, i) => step(`s${i}`));
    const { before, tail } = thread(rows);
    const filled = fillVisible(tail(200), 30, before);
    expect(filled.messages).toHaveLength(VISIBLE_SCAN_MAX);
    expect(filled.hasMore).toBe(true);
  });

  it("reads nothing more when the page already fills a screen, the conversation has run out, or the cursor is gone", () => {
    const full = thread(Array.from({ length: 400 }, (_, i) => line(`t${i}`)));
    expect(fillVisible(full.tail(200), 30, full.before).messages).toHaveLength(200);
    expect(full.before).not.toHaveBeenCalled();
    const short = thread([step("s1"), line("t1")]);
    expect(fillVisible(short.tail(200), 30, short.before).messages).toHaveLength(2);
    expect(short.before).not.toHaveBeenCalled();
    const gone = vi.fn(() => null);
    const page: MessagePage = { messages: [step("s1")], hasMore: true, activeLeafId: null };
    expect(fillVisible(page, 30, gone).messages).toHaveLength(1);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it("works from a page before a cursor too: the older page reaches back the same way", () => {
    const rows = [...Array.from({ length: 40 }, (_, i) => line(`old${i}`)), ...Array.from({ length: 400 }, (_, i) => step(`s${i}`)), line("new")];
    const { before } = thread(rows);
    const older = before("new", 200)!;
    expect(shownRows(older.messages)).toBe(0);
    const filled = fillVisible(older, 30, before);
    expect(shownRows(filled.messages)).toBeGreaterThanOrEqual(30);
    expect((filled.messages.at(-1) as { id: string }).id).toBe("s399");
  });

  it("sends the hidden steps without their output, and keeps whole every row the chat draws or a workflow reads", () => {
    const page: MessagePage = {
      activeLeafId: "t1", hasMore: false,
      messages: [
        step("plain"),
        step("failed", { tool: { name: FAILED, output: "why it stopped", ok: false } }),
        step("notice", { tool: { name: "notice: reconnecting", output: "shown as a status line" } }),
        step("relay", { relay: true }),
        step("comm", { comm: { peer: "b" } }),
        step("data", { dataResult: { rows: 1 } }),
        step("check", { checkBack: { at: 1 } }),
        step("burger", { tool: { name: "run_step", input: JSON.stringify({ [RUN_STEP_MARK]: "r1" }), output: "{\"state\":\"done\"}", ok: true } }),
        step("undo", { tool: { name: "agents__workflow_edit", input: "{}", output: "updated; undo \"token\"", ok: true } }),
        line("t1"),
      ],
    };
    const tools = Object.fromEntries(fillVisible(page, 1, () => null).messages.map((row) => [(row as { id: string }).id, (row as { tool?: { output?: string; clipped?: boolean; input?: string } }).tool]));
    expect(tools.plain).toMatchObject({ output: "", clipped: true, input: "ls plain" });
    for (const kept of ["failed", "notice", "relay", "comm", "data", "check", "burger", "undo"]) {
      expect(tools[kept]!.output, kept).not.toBe("");
      expect(tools[kept]!.clipped, kept).toBeUndefined();
    }
  });
});

describe("the list of bots without settled threads", () => {
  const task = (threadId: string, extra: object = {}) => ({ threadId, busy: false, activity: "idle", unread: false, waitingForTeammates: false, ...extra });

  it("keeps the thread the bot shows, its home, and every thread that is working, unread, asking or waiting", () => {
    const bot = {
      id: "b", threadId: "shown", mainThreadId: "home",
      tasks: [task("shown"), task("home"), task("old-run-1", { routineRunId: "r" }), task("old-run-2"), task("busy", { busy: true }), task("working", { activity: "working" }),
        task("waiting-on-you", { activity: "waiting-on-you" }), task("unread", { unread: true }), task("asks", { openAsks: 1 }), task("teammates", { waitingForTeammates: true }), task("snoozed", { snoozedUntil: 0 })],
    };
    expect(leanBot(bot).tasks.map((one) => one.threadId)).toEqual(["shown", "home", "busy", "working", "waiting-on-you", "unread", "asks", "teammates", "snoozed"]);
    expect(leanBot(bot)).toMatchObject({ id: "b", threadId: "shown", mainThreadId: "home" });
  });

  it("is the same bot when nothing is left out, or when it carries no threads", () => {
    const whole = { threadId: "a", mainThreadId: "a", tasks: [task("a")] };
    expect(leanBot(whole)).toBe(whole);
    const bare = { threadId: "a" };
    expect(leanBot(bare)).toBe(bare);
  });
});
