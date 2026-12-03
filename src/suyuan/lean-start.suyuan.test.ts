// suyuan fork: the pieces around the phone's fast start that are plain functions: the threads put back after a lean
// list, the page's answer to the worker's messages, and the one test of "hidden in Simple mode" the page and the server
// share.
import { describe, expect, it } from "vitest";
import { isStatusActivity } from "@/lib/activity-runs";
import { reducer, initialState, type AppState, type Bot, type Message } from "@/state/store";
import { isQuietSimpleRow, isStatusStep } from "../../shared/suyuan/quiet-rows";
import { missingTasks } from "./lean-tasks";
import { reloadsFor } from "./page-update";
import { isQuietSimpleRow as fromPage } from "./quiet-english";

type Task = NonNullable<Bot["tasks"]>[number];
const task = (threadId: string, extra: object = {}): Task => ({ threadId, title: threadId, busy: false, activity: "idle", unread: false, ...extra } as unknown as Task);
const bot = (id: string, tasks: Task[], extra: object = {}): Bot => ({ id, name: id, threadId: `${id}-main`, mainThreadId: `${id}-main`, messages: [{ id: "m1", at: 1, role: "bot", kind: "text", text: "hi" }], tasks, ...extra } as unknown as Bot);

describe("the threads a lean list left out", () => {
  it("are put back beside the ones the app has, which stay as they are", () => {
    const known = task("a-main", { unread: true, title: "as a live frame last said" });
    const state: AppState = { ...initialState, bots: [bot("a", [known]), bot("b", [task("b-main")])], hydrated: true };
    const all = { a: [task("a-main", { unread: false, title: "as the server said a moment ago" }), task("a-run-1", { routineRunId: "r1" }), task("a-run-2")], b: [task("b-main")] };
    const actions = missingTasks(state.bots, all);
    expect(actions, "one bot lacks threads").toHaveLength(1);
    const next = actions.reduce(reducer, state);
    const a = next.bots.find((one) => one.id === "a")!;
    expect(a.tasks!.map((one) => one.threadId)).toEqual(["a-main", "a-run-1", "a-run-2"]);
    expect(a.tasks![0], "the thread the app already had keeps the newer word").toMatchObject({ unread: true, title: "as a live frame last said" });
    expect(a.messages, "its rows are untouched").toBe(state.bots[0]!.messages);
    expect(next.bots.find((one) => one.id === "b")).toBe(state.bots[1]);
  });

  it("never carries the bot's rows: a bot frame with rows replaces a transcript that is mid-switch", () => {
    const [action] = missingTasks([bot("a", [task("a-main")])], { a: [task("a-main"), task("a-old")] });
    expect(action).toMatchObject({ type: "botPatched", tasksPartial: true });
    expect((action as { bot: { messages?: unknown } }).bot.messages).toBeUndefined();
  });

  it("asks for nothing when every thread is known, or the server names a bot the app does not have", () => {
    expect(missingTasks([bot("a", [task("a-main"), task("a-old")])], { a: [task("a-old"), task("a-main")], gone: [task("x")] })).toEqual([]);
  });
});

describe("the page's answer when the worker says its copy of the page changed", () => {
  const fresh = { age: 2_000, typing: false, reloaded: [] as string[] };

  it("reloads once into a release when it has only just opened and nothing is being typed", () => {
    expect(reloadsFor("suyuan-page-updated", fresh)).toBe(true);
    expect(reloadsFor("suyuan-page-updated", { ...fresh, age: 60_000 }), "in use: the next start has it").toBe(false);
    expect(reloadsFor("suyuan-page-updated", { ...fresh, typing: true })).toBe(false);
    expect(reloadsFor("suyuan-page-updated", { ...fresh, reloaded: ["suyuan-page-updated"] }), "never twice: a server that differs every time cannot loop it").toBe(false);
    expect(reloadsFor("suyuan-page-updated", { ...fresh, reloaded: ["suyuan-page-stale"] }), "it just reloaded from the network: it has the new page").toBe(false);
  });

  it("reloads whatever its age when the page names files the server no longer has", () => {
    expect(reloadsFor("suyuan-page-stale", { age: 3_600_000, typing: true, reloaded: ["suyuan-page-updated"] })).toBe(true);
    expect(reloadsFor("suyuan-page-stale", { ...fresh, reloaded: ["suyuan-page-stale"] })).toBe(false);
  });

  it("ignores every other message", () => {
    for (const type of ["suyuan-push-open", undefined, null, 7]) expect(reloadsFor(type, fresh), String(type)).toBe(false);
  });
});

describe("what Simple mode hides, told one way by the page and the server", () => {
  it("is the same function on both sides", () => {
    expect(fromPage).toBe(isQuietSimpleRow);
  });

  it("names a status step exactly as the chat's own status lines do", () => {
    for (const name of ["recovery: reconnecting", "notice: switched model", "stopped: Stopped", "stopped: You stopped this.", "Bash", "error: provider down", "noticed", "", "recovery"]) {
      const message = { id: "x", at: 1, role: "bot", kind: "activity", tool: { name } } as unknown as Message;
      expect(isStatusStep(name), name).toBe(isStatusActivity(message));
    }
    expect(isStatusStep(undefined)).toBe(false);
  });

  it("hides plain tool steps, digests and old compactions, and nothing the chat draws", () => {
    const hidden = [{ kind: "activity", tool: { name: "Bash" } }, { kind: "digest" }, { kind: "compaction" }, { kind: "text", role: "bot", reaction: {} }];
    const shown = [{ kind: "text", role: "bot", text: "好" }, { kind: "text", role: "user", text: "hi" }, { kind: "activity", tool: { name: "error: provider down" } }, { kind: "activity", tool: { name: "notice: x" } },
      { kind: "activity", tool: { name: "Ask" }, comm: {} }, { kind: "activity", tool: { name: "x" }, relay: {} }, { kind: "compaction", compaction: { fresh: true } }, { kind: "options" }];
    for (const one of hidden) expect(isQuietSimpleRow(one, false), JSON.stringify(one)).toBe(true);
    for (const one of shown) expect(isQuietSimpleRow(one, false), JSON.stringify(one)).toBe(false);
    expect(isQuietSimpleRow({ kind: "activity", tool: { name: "Bash" } }, true), "tool steps shown in settings").toBe(false);
  });
});
