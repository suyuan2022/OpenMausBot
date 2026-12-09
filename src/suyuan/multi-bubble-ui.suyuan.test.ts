// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { TranscriptItem } from "@/lib/activity-runs";
import { simpleRowLayout } from "@/components/chat-bubble";
import { AutomationCaption } from "@/components/RoutineRunCard";
import {
  liveReplyRows,
  liveReplyText,
  noteLiveReplyEvent,
  noteLiveReplyMessage,
  resetLiveReplies,
  streamedReply,
} from "@/state/live-reply";
import { BotEditorStore, initialState, type AppState, type Message } from "@/state/store";
import { withoutEnglishSteps } from "./quiet-english";
import type { RuntimeEvent } from "../../shared/runtime-events";

afterEach(() => resetLiveReplies());

describe("multi-bubble UI: AutomationCaption, compact bubble stacking, live-reply, and quiet-english", () => {
  it("hides AutomationCaption on continued automation bubbles while showing it on the first bubble", () => {
    const baseLine = {
      routineId: "routine-morning",
      runId: "run-1",
      name: "10:00 晨间开场",
      trigger: "schedule" as const,
      executionThreadId: "exec-1",
      scheduledFor: Date.UTC(2026, 11, 9, 2, 0),
    };
    const msg = (id: string, continued?: true): Message => ({
      id, role: "bot", kind: "text", text: "内容", at: baseLine.scheduledFor,
      automation: { ...baseLine, ...(continued ? { continued: true } : {}) },
    });
    const state: AppState = { ...initialState, connected: true, bots: [] };
    const value = { state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };

    const firstHtml = renderToStaticMarkup(
      createElement(BotEditorStore, {
        value,
        children: createElement(AutomationCaption, { message: msg("a1"), line: baseLine, botId: "lizhi" }),
      }),
    );
    expect(firstHtml).toContain("data-automation-caption");
    expect(firstHtml).toContain("10:00 晨间开场");

    const continuedHtml = renderToStaticMarkup(
      createElement(BotEditorStore, {
        value,
        children: createElement(AutomationCaption, {
          message: msg("a2", true),
          line: { ...baseLine, continued: true },
          botId: "lizhi",
        }),
      }),
    );
    expect(continuedHtml).toBe("");
  });

  it("stacks consecutive split automation bubbles tightly while breaking from normal bubbles and other runs", () => {
    const t = Date.UTC(2026, 11, 9, 2, 0);
    const auto = (runId: string, continued?: true, turnId?: string) => ({
      routineId: "routine-morning", runId, name: "晨间开场", trigger: "schedule" as const,
      executionThreadId: `exec-${runId}`, scheduledFor: t,
      ...(continued ? { continued: true as const } : {}),
      ...(turnId ? { turnId } : {}),
    });
    const items: TranscriptItem[] = [
      { kind: "message", message: { id: "b0", role: "bot", kind: "text", text: "普通聊天", at: t } },
      { kind: "message", message: { id: "a1", role: "bot", kind: "text", text: "晨间第一条", at: t + 1000, automation: auto("run-1") } },
      { kind: "message", message: { id: "a2", role: "bot", kind: "text", text: "晨间第二条", at: t + 1001, automation: auto("run-1", true) } },
      { kind: "message", message: { id: "a3", role: "bot", kind: "text", text: "晨间第三条", at: t + 1002, automation: auto("run-1", true) } },
      { kind: "message", message: { id: "b1", role: "bot", kind: "text", text: "后面普通回复 1", at: t + 2000 } },
      { kind: "message", message: { id: "b2", role: "bot", kind: "text", text: "后面普通回复 2", at: t + 2001 } },
    ];

    const { joins } = simpleRowLayout(items, { botId: "lizhi", showToolCalls: false, unreadIds: null });
    // b0 does not join a1 (caption sits above a1).
    expect(joins[0]).toEqual({ above: false, below: false });
    // a1 <-> a2 <-> a3 stack tightly together.
    expect(joins[1]).toEqual({ above: false, below: true });
    expect(joins[2]).toEqual({ above: true, below: true });
    expect(joins[3]).toEqual({ above: true, below: false });
    // a3 does not join b1, while b1 <-> b2 stack tightly together.
    expect(joins[4]).toEqual({ above: false, below: true });
    expect(joins[5]).toEqual({ above: true, below: false });
  });

  it("hides split markers while streaming and settles with zero ghosting when one itemId saves as multiple bubbles", () => {
    const threadId = "t-live";
    let seq = 0;
    const emit = (event: Partial<RuntimeEvent>) => noteLiveReplyEvent({
      eventId: `e${++seq}`, provider: "antigravityAgent", threadId,
      createdAt: "2026-12-09T02:00:00.000Z", turnId: "turn-1", itemId: "item-1",
      ...event,
    } as RuntimeEvent);

    emit({ type: "content.delta", streamKind: "assistant_text", delta: "第一段重点\n<<<SP" });
    const partialShown = liveReplyText({ text: "第一段重点\n<<<SP", done: false });
    expect(partialShown.trim()).toBe("第一段重点");
    expect(partialShown).not.toContain("<");

    emit({ type: "content.delta", streamKind: "assistant_text", delta: "LIT>>>\n第二段内容" });
    const mid = liveReplyRows(
      [{ key: "item-1", itemId: "item-1", turnId: "turn-1", text: "第一段重点\n<<<SPLIT>>>\n第二段内容", at: 1, done: false }],
      [],
    );
    expect(mid.rows).toHaveLength(1);
    expect(mid.rows[0]!.text).toBe("第一段重点\n\n第二段内容");
    expect(mid.rows[0]!.text).not.toContain("<<<SPLIT>>>");

    emit({ type: "item.completed", itemType: "assistant_text", text: "第一段重点\n<<<SPLIT>>>\n第二段内容" });
    const saved1: Message & { itemId?: string } = { id: "m1", role: "bot", kind: "text", text: "第一段重点", at: 2, turnId: "turn-1", itemId: "item-1" };
    const saved2: Message & { itemId?: string } = { id: "m2", role: "bot", kind: "text", text: "第二段内容", at: 3, turnId: "turn-1", itemId: "item-1" };
    noteLiveReplyMessage(threadId, saved1);
    noteLiveReplyMessage(threadId, saved2);

    expect(streamedReply("m1")).toBe(true);
    expect(streamedReply("m2")).toBe(true);

    // Once saved1 and saved2 appear in transcript, live row settles immediately (zero duplicate ghosting).
    const settled = liveReplyRows(
      [{ key: "item-1", itemId: "item-1", turnId: "turn-1", text: "第一段重点\n<<<SPLIT>>>\n第二段内容", at: 1, done: true, savedAs: "m1" }],
      [saved1, saved2],
    );
    expect(settled.rows).toEqual([]);
    expect(settled.settled).toEqual(["item-1"]);
  });

  it("preserves an all-English split sibling bubble sharing the terminal answer itemId in Simple mode", () => {
    const messages = [
      { id: "u1", role: "user", kind: "text", text: "给两个方案" },
      { id: "narration", role: "bot", kind: "text", text: "Checking the files now.", turnId: "t1", itemId: "item-pre" },
      { id: "split-1", role: "bot", kind: "text", text: "Option A: Use local SQLite.", turnId: "t1", itemId: "item-final" },
      { id: "split-2", role: "bot", kind: "text", text: "方案 B：直接走现有缓存，不用新加服务。", turnId: "t1", itemId: "item-final", turnTerminal: true },
    ];
    const kept = withoutEnglishSteps(messages);
    expect(kept.map((m) => m.id)).toEqual(["u1", "split-1", "split-2"]);
  });
});
