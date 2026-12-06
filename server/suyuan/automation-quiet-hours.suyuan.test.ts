import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import type { RoutineRunReport } from "../../shared/routines.ts";
import { createAutomationReports, readRunReply } from "../automation-reports.ts";
import { DATA_DIR } from "../config.ts";
import type { RoutineRun } from "../routines.ts";
import { Store, type BotRecord } from "../store.ts";
import {
  createAutomationQuietHours,
  parseQuietHoursWindow,
} from "./automation-quiet-hours.ts";
import { isQuietAutomationReply, stripLeadingProgressNote } from "./automation-report-turns.ts";

const selection = { instanceId: "claude", model: "claude-sonnet-4-6" };
const taipei = (iso: string) => new Date(`${iso}+08:00`).getTime();

function fixture(initialIso: string, spec = "0-10") {
  const store = new Store(() => selection);
  const bot = store.createBot({ name: "荔枝" });
  const main = bot.threadId;
  const runs = new Map<string, RoutineRun>();
  const notified: Array<{ kind: string; threadId: string; detail: string }> = [];
  const wrote: string[] = [];
  let clock = taipei(initialIso);
  let scheduled: { fn: () => void; at: number } | null = null;

  const quietHours = createAutomationQuietHours({
    spec,
    now: () => clock,
    timeZone: () => "Asia/Taipei",
    setTimer: (fn, ms) => {
      scheduled = { fn, at: clock + ms };
      return scheduled as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {
      scheduled = null;
    },
  });

  const routines = {
    listRuns: () => [...runs.values()].map((run) => ({ ...run })).reverse(),
    noteReport: (id: string, report: RoutineRunReport | undefined) => {
      const run = runs.get(id);
      if (!run) return null;
      if (report) run.report = report;
      else delete run.report;
      return { ...run };
    },
    runForThread: (threadId: string) => {
      const run = [...runs.values()].findLast((candidate) => candidate.threadId === threadId);
      return run ? { ...run } : null;
    },
  };

  const create = () => createAutomationReports({
    store,
    routines: () => routines,
    busy: () => false,
    wrote: (_bot: BotRecord, threadId) => wrote.push(threadId),
    notify: (kind, _bot, threadId, detail) => notified.push({ kind, threadId, detail }),
    quietHours,
  });

  const reports = create();
  let serial = 0;
  const startRun = (name: string, extra: Partial<RoutineRun> = {}) => {
    const id = `run-${++serial}`;
    const threadId = store.createTask(bot.id, `${name} run`, false)!.threadId;
    store.patchTask(bot.id, threadId, { routineRunId: id });
    store.appendMessage(threadId, { role: "user", kind: "text", text: `[Scheduled routine "${name}" — do this now:]` });
    const run: RoutineRun = {
      id, routineId: `routine-${name}`, routineName: name, target: "bot", botId: bot.id, runOn: "maus",
      scheduledFor: clock, status: "running", manual: false, triggerSource: "schedule",
      threadId, resultsThreadId: main, createdAt: clock, ...extra,
    };
    runs.set(id, run);
    return run;
  };

  const advanceTo = (iso: string) => {
    clock = taipei(iso);
    if (scheduled && clock >= scheduled.at) {
      const next = scheduled;
      scheduled = null;
      next.fn();
    }
  };

  const lines = (runId?: string) =>
    store.messagesFor(main).filter((message) => message.automation && (!runId || message.automation.runId === runId));

  return { store, bot, main, runs, notified, wrote, quietHours, reports, startRun, lines, create, advanceTo, hasTimer: () => scheduled !== null };
}

describe("suyuan progress-note + NOTHING NEW cleanup", () => {
  it("treats progress-note lines glued to NOTHING NEW as quiet", () => {
    for (const sample of [
      "等待标记截止点并写入代看日志。NOTHING NEW",
      "⏳ 等待标记截止点并写入代看日志。Nothing new.",
      "正在更新游标和记录日志，NOTHING NEW",
      "正在记下这轮截止点和日志，马上发给你。**NOTHING NEW**",
      "无新增异常。NOTHING NEW",
      "Checked 14 emails.\n\nNOTHING NEW",
    ]) {
      expect(isQuietAutomationReply(sample), sample).toBe(true);
      expect(readRunReply(sample), sample).toEqual({ quiet: true });
    }
  });

  it("never misclassifies normal replies that merely mention nothing new", () => {
    for (const sample of [
      "There is nothing new from Acme, but Bob wrote twice.",
      "Acme said: nothing new.",
      "对方刚才发了 NOTHING NEW",
      "今天有三件事要你定。",
    ]) {
      expect(isQuietAutomationReply(sample), sample).toBe(false);
      expect(readRunReply(sample), sample).toMatchObject({ quiet: false });
    }
  });

  it("strips a single leading progress sentence when substantive reply follows, without harming normal text", () => {
    expect(stripLeadingProgressNote("正在记下这轮截止点和日志，马上发给你。微信已经恢复同步了。")).toBe("微信已经恢复同步了。");
    expect(stripLeadingProgressNote("正在记录本次截止点与代看日志。实验室群有两条新消息")).toBe("实验室群有两条新消息");
    expect(stripLeadingProgressNote("⏳ 正在核对周六下午的排班。翻遍了本部皮肤科，下周二有号。")).toBe("翻遍了本部皮肤科，下周二有号。");
    expect(stripLeadingProgressNote("正在下雨，出门记得带伞。顺便买瓶水。")).toBe("正在下雨，出门记得带伞。顺便买瓶水。");
    expect(stripLeadingProgressNote("正在记录本次截止点与代看日志。")).toBe("正在记录本次截止点与代看日志。");
    expect(readRunReply("正在更新截止点和记录，完成后发出本轮结果。今天有 1 条重要消息。\nNEEDS INPUT: 要现在回吗？")).toEqual({
      quiet: false,
      text: "今天有 1 条重要消息。\n要现在回吗？",
      question: "要现在回吗？",
    });
  });
});

describe("suyuan automation quiet hours (00:00–10:00) & intermediate handoff suppression", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("parses quiet hour specs and checks exact Asia/Taipei boundaries", () => {
    expect(parseQuietHoursWindow(undefined)).toEqual({ startMin: 0, endMin: 600 });
    expect(parseQuietHoursWindow("off")).toBeNull();
    expect(parseQuietHoursWindow("21:30-10:00")).toEqual({ startMin: 21 * 60 + 30, endMin: 600 });

    const q = createAutomationQuietHours({ spec: "0-10", timeZone: () => "Asia/Taipei" });
    const run = { manual: false, routineName: "夜巡", triggerSource: "schedule" as const };
    expect(q.shouldHold(run, taipei("2026-12-06T00:00:00"))).toBe(true);
    expect(q.shouldHold(run, taipei("2026-12-06T05:10:17"))).toBe(true);
    expect(q.shouldHold(run, taipei("2026-12-06T09:59:59"))).toBe(true);
    expect(q.shouldHold(run, taipei("2026-12-06T10:00:00"))).toBe(false);
    expect(q.shouldHold(run, taipei("2026-12-06T22:30:00"))).toBe(false);
    expect(q.shouldHold(run, taipei("2026-12-06T23:59:59"))).toBe(false);

    // Manual runs and explicitly urgent routines bypass quiet hours.
    expect(q.shouldHold({ ...run, manual: true }, taipei("2026-12-06T05:10:17"))).toBe(false);
    expect(q.shouldHold({ ...run, routineName: "[紧急] 服务器告警" }, taipei("2026-12-06T05:10:17"))).toBe(false);
    expect(q.shouldHold({ ...run, routineName: "【紧急】异常登录" }, taipei("2026-12-06T05:10:17"))).toBe(false);
  });

  it("reproduces 05:10 night patrol handoff: holds during 00:00–10:00 and drops transitional intermediate turn when final turn is NOTHING NEW", () => {
    const f = fixture("2026-12-06T05:10:17");
    const run = f.startRun("夜巡 + 备晨间开场（凌晨跑，不出声）");
    f.store.appendMessage(run.threadId!, {
      role: "bot", kind: "text",
      text: "已派健康委员补查下周排班，待结果返回后继续完成收账与晨间开场草稿。",
      turnId: "t1", turnTerminal: true,
    });
    run.status = "waiting";
    f.reports.runSettled(run, "t1");

    expect(f.lines()).toEqual([]);
    expect(f.notified).toEqual([]);
    expect(f.hasTimer()).toBe(true);

    // Teammate finishes at 05:18 and final turn replies NOTHING NEW.
    f.advanceTo("2026-12-06T05:18:00");
    f.store.appendMessage(run.threadId!, {
      role: "bot", kind: "text",
      text: "等待标记截止点并写入代看日志。NOTHING NEW",
      turnId: "t2", turnTerminal: true,
    });
    run.status = "completed";
    f.reports.runSettled(run, "t2");

    expect(f.runs.get(run.id)?.report).toEqual({ state: "quiet" });
    expect(f.lines()).toEqual([]);
    expect(f.notified).toEqual([]);

    // At 10:00:00 the quiet window ends and still nothing noisy leaks out.
    f.advanceTo("2026-12-06T10:00:01");
    expect(f.lines()).toEqual([]);
    expect(f.notified).toEqual([]);
  });

  it("holds routine results and failure notifications during 00:00–10:00 and flushes them together at 10:00", () => {
    const f = fixture("2026-12-06T05:30:00");
    const reportRun = f.startRun("凌晨备份核对");
    f.store.appendMessage(reportRun.threadId!, {
      role: "bot", kind: "text",
      text: "正在记录日志。昨晚备份发现 1 个异常。",
      turnId: "t1", turnTerminal: true,
    });
    reportRun.status = "completed";
    f.reports.runSettled(reportRun, "t1");

    const failedRun = f.startRun("凌晨同步");
    failedRun.status = "failed";
    failedRun.error = "network timeout";
    f.reports.runFailed(failedRun, "network timeout");
    const deferredPush: string[] = [];
    const ranNow = f.quietHours.deferOrRun(failedRun, () => deferredPush.push(`failed:${failedRun.id}`), `routine-failed:${failedRun.id}`);
    expect(ranNow).toBe(false);

    // Nothing lands before 10:00.
    f.advanceTo("2026-12-06T09:59:59");
    expect(f.lines()).toEqual([]);
    expect(f.notified).toEqual([]);
    expect(deferredPush).toEqual([]);

    // At 10:00 both the cleaned report, the failure line, and the deferred failure push release once.
    f.advanceTo("2026-12-06T10:00:01");
    expect(f.lines().map((m) => ({ text: m.text, failed: m.automation?.failed }))).toEqual([
      { text: "昨晚备份发现 1 个异常。", failed: undefined },
      { text: expect.stringContaining("network timeout"), failed: true },
    ]);
    expect(f.notified).toEqual([
      { kind: "done", threadId: f.main, detail: "凌晨备份核对: 昨晚备份发现 1 个异常。" },
    ]);
    expect(deferredPush).toEqual([`failed:${failedRun.id}`]);
  });

  it("recovers quiet-held pending runs across a restart and flushes them at 10:00", () => {
    const f = fixture("2026-12-06T04:00:00");
    const run = f.startRun("凌晨巡检");
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "巡检发现 1 项待处理。", turnId: "t1", turnTerminal: true });
    run.status = "completed";
    f.reports.runSettled(run, "t1");
    expect(f.lines()).toEqual([]);

    // Restart at 06:00: still before 10:00, so flush recovers into the queue and keeps waiting until 10:00.
    f.advanceTo("2026-12-06T06:00:00");
    const restarted = f.create();
    restarted.flush();
    expect(f.lines()).toEqual([]);

    f.advanceTo("2026-12-06T10:00:01");
    expect(f.lines().map((m) => m.text)).toEqual(["巡检发现 1 项待处理。"]);
  });

  it("never buzzes the phone on daytime intermediate waiting-on-teammates turns unless they ask NEEDS INPUT", () => {
    const f = fixture("2026-12-06T10:05:00");
    const run = f.startRun("10 点发晨间视频");
    const video = { kind: "file" as const, path: "/attachments/morning.mp4", mime: "video/mp4", name: "晨间视频.mp4" };
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "", attachments: [video] });
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "已派穿搭去查羽绒服，先发今天视频。", turnId: "t1", turnTerminal: true });
    run.status = "waiting";
    f.reports.runSettled(run, "t1");

    // Turn 1 is preserved in chat with its video attachment, but does NOT buzz the phone alone.
    expect(f.lines()).toHaveLength(1);
    expect(f.lines()[0]!.attachments).toEqual([video]);
    expect(f.notified).toEqual([]);

    // Turn 2 completes and notifies normally.
    f.store.appendMessage(run.threadId!, { role: "bot", kind: "text", text: "羽绒服查完了。", turnId: "t2", turnTerminal: true });
    run.status = "completed";
    f.reports.runSettled(run, "t2");
    expect(f.lines().map((m) => m.text)).toEqual(["已派穿搭去查羽绒服，先发今天视频。", "羽绒服查完了。"]);
    expect(f.notified).toEqual([{ kind: "done", threadId: f.main, detail: "10 点发晨间视频: 羽绒服查完了。" }]);

    // An intermediate turn with NEEDS INPUT still notifies because the person is needed.
    const askRun = f.startRun("中途要确认");
    f.store.appendMessage(askRun.threadId!, { role: "bot", kind: "text", text: "等队友前先确认一下。\nNEEDS INPUT: 用大号还是小号？", turnId: "a1", turnTerminal: true });
    askRun.status = "waiting";
    f.reports.runSettled(askRun, "a1");
    expect(f.notified.at(-1)).toEqual({ kind: "question", threadId: f.main, detail: "中途要确认: 用大号还是小号？" });
  });

  it("delivers manual runs and 22:30 reminders immediately without holding", () => {
    const f = fixture("2026-12-06T05:10:00");
    const manualRun = f.startRun("手动测试任务", { manual: true });
    f.store.appendMessage(manualRun.threadId!, { role: "bot", kind: "text", text: "手动跑完了。", turnId: "m1", turnTerminal: true });
    manualRun.status = "completed";
    f.reports.runSettled(manualRun, "m1");
    expect(f.lines().map((m) => m.text)).toEqual(["手动跑完了。"]);
    expect(f.notified).toHaveLength(1);

    const evening = fixture("2026-12-06T22:30:00");
    const eyeCare = evening.startRun("每晚 22:30 眼睛护理");
    evening.store.appendMessage(eyeCare.threadId!, { role: "bot", kind: "text", text: "该做眼睛护理了。", turnId: "e1", turnTerminal: true });
    eyeCare.status = "completed";
    evening.reports.runSettled(eyeCare, "e1");
    expect(evening.lines().map((m) => m.text)).toEqual(["该做眼睛护理了。"]);
    expect(evening.notified).toHaveLength(1);
  });
});
