import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAutomationReports, newestAutomationLines } from "../automation-reports.ts";
import { DATA_DIR } from "../config.ts";
import type { RoutineRun } from "../routines.ts";
import { Store, type Message } from "../store.ts";
import { clearReplyFirstMessageId, persistAssistantText, takeReplyFirstMessageId } from "./multi-bubble.ts";

const selection = { instanceId: "fake", model: "m" };

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
});

function createFixture() {
  const store = new Store(() => selection);
  const bot = store.createBot({ name: "Lizhi" });
  const main = bot.threadId;
  const runs: RoutineRun[] = [];
  const notify = vi.fn();
  const wrote = vi.fn();
  const noteReport = vi.fn((runId: string, report: RoutineRun["report"]): RoutineRun | null => {
    const r = runs.find((one) => one.id === runId);
    if (!r) return null;
    r.report = report;
    return { ...r };
  });

  const makeRun = (id: string, routineId: string, routineName: string, status: RoutineRun["status"] = "completed"): RoutineRun => {
    const threadId = store.createTask(bot.id, routineName)!.threadId;
    store.patchTask(bot.id, threadId, { routineRunId: id });
    const run: RoutineRun = {
      id, routineId, routineName, target: "bot", botId: bot.id, runOn: "maus",
      scheduledFor: Date.now(), status, manual: false, triggerSource: "schedule",
      createdAt: Date.now(), threadId, resultsThreadId: main,
    };
    runs.push(run);
    return run;
  };

  const reports = createAutomationReports({
    store,
    routines: () => ({
      listRuns: () => runs,
      noteReport,
      runForThread: (threadId) => runs.find((one) => one.threadId === threadId) ?? null,
    }),
    busy: () => false,
    wrote,
    notify,
  });

  const mainAutomationLines = (runId?: string) =>
    store.messagesFor(main).filter((m) => m.automation && (!runId || m.automation.runId === runId));

  return { store, bot, main, runs, makeRun, reports, notify, wrote, noteReport, mainAutomationLines };
}

describe("server/suyuan/multi-bubble persistAssistantText", () => {
  it("splits 1:1 replies into independent messages, remembers first message id, and builds marker-free preview", () => {
    const posted: Message[] = [];
    let seq = 0;
    const pushMessage = (m: Omit<Message, "id" | "at">): Message => {
      const msg = { ...m, id: `m${++seq}`, at: 1000 + seq } as Message;
      posted.push(msg);
      return msg;
    };

    const res = persistAssistantText({
      threadId: "t-direct",
      text: "先说结论：今天有两件事。\n<<<SPLIT>>>\n**第一件**：审合同\n- 重点看条款 3\n<<<SPLIT>>>\n先看哪件？",
      turnId: "turn-1",
      itemId: "item-1",
      allowSplit: true,
      preserveMarkers: false,
      pushMessage,
    });

    expect(posted).toHaveLength(3);
    expect(posted.map((m) => m.text)).toEqual([
      "先说结论：今天有两件事。",
      "**第一件**：审合同\n- 重点看条款 3",
      "先看哪件？",
    ]);
    expect(posted.every((m) => m.turnId === "turn-1" && m.itemId === "item-1")).toBe(true);
    expect(res.firstMessageId).toBe("m1");
    expect(res.preview).toBe("先说结论：今天有两件事。\n\n**第一件**：审合同\n- 重点看条款 3\n\n先看哪件？");
    expect(takeReplyFirstMessageId("t-direct")).toBe("m1");
    expect(takeReplyFirstMessageId("t-direct")).toBeUndefined();
  });

  it("preserves raw markers on hidden routine execution threads so automation-reports splits on delivery", () => {
    const posted: Message[] = [];
    const raw = "晨间第一段\n<<<SPLIT>>>\n晨间第二段";
    const res = persistAssistantText({
      threadId: "t-exec",
      text: raw,
      turnId: "turn-r1",
      allowSplit: false,
      preserveMarkers: true,
      pushMessage: (m) => {
        const msg = { ...m, id: "exec-1", at: 1 } as Message;
        posted.push(msg);
        return msg;
      },
    });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.text).toBe(raw);
    expect(res.preview).toBe("晨间第一段\n\n晨间第二段");
    clearReplyFirstMessageId("t-exec");
  });

  it("strips markers into one clean message in group rooms to prevent roomTurnFolds collapsing", () => {
    const posted: Message[] = [];
    const res = persistAssistantText({
      threadId: "t-room",
      text: "群里第一段\n<<<SPLIT>>>\n群里第二段",
      turnId: "turn-g1",
      allowSplit: false,
      preserveMarkers: false,
      pushMessage: (m) => {
        const msg = { ...m, id: "g-1", at: 1 } as Message;
        posted.push(msg);
        return msg;
      },
    });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.text).toBe("群里第一段\n\n群里第二段");
    expect(res.preview).toBe("群里第一段\n\n群里第二段");
    clearReplyFirstMessageId("t-room");
  });
});

describe("automationReports multi-bubble delivery", () => {
  it("splits a routine reply into independent messages with continued on 2..N, single notify/inbox pointing to first, and full context retention", () => {
    const f = createFixture();
    const run = f.makeRun("run-morning", "routine-morning", "10:00 晨间开场");
    const attachment = { kind: "file" as const, path: "/tmp/brief.pdf", mime: "application/pdf", name: "晨间附件.pdf" };

    f.store.appendMessage(run.threadId!, {
      role: "bot", kind: "text",
      text: [
        "早安！昨晚夜巡跑完了，先说最重要的三件事。",
        "<<<SPLIT>>>",
        "**1. 业务进展**\n- 合同已回收\n- 看 [详情](https://example.com/a)",
        "<<<SPLIT>>>",
        "**2. 今日提醒**\n- 14:00 例会",
        "<<<SPLIT>>>",
        "你想先从哪件开始？",
      ].join("\n"),
      attachments: [attachment],
      turnId: "t1",
      turnTerminal: true,
    });

    f.reports.runSettled(run, "t1");

    const lines = f.mainAutomationLines(run.id);
    expect(lines).toHaveLength(4);
    expect(lines.map((m) => m.text)).toEqual([
      "早安！昨晚夜巡跑完了，先说最重要的三件事。",
      "**1. 业务进展**\n- 合同已回收\n- 看 [详情](https://example.com/a)",
      "**2. 今日提醒**\n- 14:00 例会",
      "你想先从哪件开始？",
    ]);
    // Only the first bubble has no continued flag and carries attachments.
    expect(lines[0]!.automation?.continued).toBeUndefined();
    expect(lines[0]!.attachments).toEqual([attachment]);
    for (const later of lines.slice(1)) {
      expect(later.automation?.continued).toBe(true);
      expect(later.automation?.routineId).toBe("routine-morning");
      expect(later.automation?.runId).toBe("run-morning");
      expect(later.automation?.executionThreadId).toBe(run.threadId);
      expect(later.attachments).toBeUndefined();
    }

    // All 4 bubbles are retained by newestAutomationLines during context trimming.
    expect([...newestAutomationLines(f.store.messagesFor(f.main))]).toEqual(lines.map((m) => m.id));

    // Single write notice, single notification pointing to bubble 1 with opening preview.
    expect(f.wrote).toHaveBeenCalledTimes(1);
    expect(f.notify).toHaveBeenCalledTimes(1);
    expect(f.notify).toHaveBeenCalledWith(
      "done",
      f.bot,
      f.main,
      expect.stringContaining("10:00 晨间开场: 早安！昨晚夜巡跑完了"),
      expect.objectContaining({ messageId: lines[0]!.id, routineId: "routine-morning", executionThreadId: run.threadId }),
    );
    expect(f.notify.mock.calls[0]![3]).not.toContain("<<<SPLIT>>>");
    expect(run.report).toEqual({ state: "posted", threadId: f.main, messageId: lines[0]!.id });

    // Restart recovery / repeated flush never duplicates the split bubbles.
    f.reports.runSettled(run, "t1");
    expect(f.mainAutomationLines(run.id)).toHaveLength(4);
    expect(f.notify).toHaveBeenCalledTimes(1);
  });

  it("handles NEEDS INPUT across split bubbles with question notification and needsYou metadata on all bubbles", () => {
    const f = createFixture();
    const run = f.makeRun("run-ask", "routine-ask", "巡检确认");
    f.store.appendMessage(run.threadId!, {
      role: "bot", kind: "text",
      text: "发现 2 个异常。\n<<<SPLIT>>>\nNEEDS INPUT: 要不要现在自动重启？",
      turnId: "t1",
      turnTerminal: true,
    });
    f.reports.runSettled(run, "t1");

    const lines = f.mainAutomationLines(run.id);
    expect(lines).toHaveLength(2);
    expect(lines.map((m) => m.text)).toEqual(["发现 2 个异常。", "要不要现在自动重启？"]);
    expect(lines[0]!.automation?.needsYou).toBe(true);
    expect(lines[0]!.automation?.continued).toBeUndefined();
    expect(lines[1]!.automation?.needsYou).toBe(true);
    expect(lines[1]!.automation?.continued).toBe(true);
    expect(f.notify).toHaveBeenCalledTimes(1);
    expect(f.notify).toHaveBeenCalledWith(
      "question",
      f.bot,
      f.main,
      "巡检确认: 要不要现在自动重启？",
      expect.objectContaining({ messageId: lines[0]!.id }),
    );
  });

  it("keeps marker-only or NOTHING NEW replies quiet", () => {
    const f = createFixture();
    const r1 = f.makeRun("run-quiet-1", "routine-q", "夜巡");
    f.store.appendMessage(r1.threadId!, {
      role: "bot", kind: "text", text: "巡检完毕\n<<<SPLIT>>>\nNOTHING NEW", turnId: "t1", turnTerminal: true,
    });
    f.reports.runSettled(r1, "t1");
    expect(f.mainAutomationLines(r1.id)).toHaveLength(0);
    expect(f.notify).not.toHaveBeenCalled();

    const r2 = f.makeRun("run-quiet-2", "routine-q", "夜巡");
    f.store.appendMessage(r2.threadId!, {
      role: "bot", kind: "text", text: "<<<SPLIT>>>\n<<<SPLIT>>>", turnId: "t1", turnTerminal: true,
    });
    f.reports.runSettled(r2, "t1");
    expect(f.mainAutomationLines(r2.id)).toHaveLength(0);
    expect(f.notify).not.toHaveBeenCalled();
  });
});
