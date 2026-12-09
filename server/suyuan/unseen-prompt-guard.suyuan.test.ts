import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { selectReplay, type ReplayEntry } from "../context-rebuild.ts";
import {
  recordHanded,
  renderUnseen,
  sessionStart,
  UNSEEN_END,
  unseenMessages,
  withUnseenMessages,
  type ContextMessage,
  type HandedState,
} from "../delta-context.ts";
import { readAcpMediaLinks } from "../drivers/acp/media-links.ts";
import { RECALL_CLOSE, withRecalled } from "../recall.ts";
import { resumePlan } from "../resume-plan.ts";
import { buildRecoveryText, buildTurnContext } from "../turn-context.ts";
import { replayImagesAsFiles } from "./replay-images.ts";
import {
  extractLatestTurnMediaScope,
  fitAcpPromptText,
  fitTurnPromptForHarness,
  HARNESS_PROMPT_MAX_BYTES,
  UNSEEN_HARD_MAX_BYTES,
  UNSEEN_HARD_MAX_MESSAGES,
  UNSEEN_PREAMBLE,
  unseenForcesRebuild,
} from "./unseen-prompt-guard.ts";

const scratch = mkdtempSync(join(tmpdir(), "omb-unseen-guard-"));
const oldPngs = Array.from({ length: 8 }, (_, i) => {
  const file = join(scratch, `old-${i}.png`);
  writeFileSync(file, Buffer.alloc(128));
  return file;
});
const recalledPng = join(scratch, "recalled.png");
const latestPng = join(scratch, "latest.png");
writeFileSync(recalledPng, Buffer.alloc(128));
writeFileSync(latestPng, Buffer.alloc(128));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function makeHistory(count: number): ReplayEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `m${i}`,
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    text: `message-${i}: ${"x".repeat(400)}`,
  }));
}

describe("sessionStart + selectReplay compaction-gap root cause (all strictResume harnesses)", () => {
  it("sets omitted to the newest dropped post-compaction message instead of undefined, preventing historical resurrection", () => {
    // Reproduces Lizhi thread dd7cf447: compaction at m49..m50 (record at m55), followed by 200+ messages
    // so selectReplay keeps [m0..m49] via summary + m55 + tail kept messages, dropping m50..m54 and m56..m210.
    const history = makeHistory(250);
    history[55] = { id: "m55", role: "assistant", text: "" };
    const order = history.map((m) => m.id);
    const carried = ["m249"];
    const selection = selectReplay(history, {
      budgetBytes: 8_000,
      maxMessages: 20,
      excludedIds: new Set(carried),
      compaction: {
        id: "m55",
        foldedThroughId: "m49",
        firstKeptId: "m50",
        summary: "Earlier summary through m49",
        tokensBefore: 172_000,
        by: "harness",
      },
    });
    expect(selection.compacted).toBe(50);
    expect(selection.dropped).toBeGreaterThan(100);
    expect(selection.representedIds[0]).toBe("m0");

    const start = sessionStart(order, selection.representedIds, carried);
    const lastKeptIdx = order.indexOf(selection.representedIds.at(-1)!);
    const firstTailKeptIdx = order.indexOf(selection.transcript.at(2)!.id);
    // omitted must be the message right before the kept tail, NOT undefined
    expect(start.omitted).toBe(order[firstTailKeptIdx - 1]);
    expect(order.indexOf(start.omitted!)).toBeLessThan(lastKeptIdx);

    // Folding sent IDs into HandedState must converge cleanly with ids: [] and through: m249
    const handed = recordHanded({ session: "s1", omitted: start.omitted, ids: [] }, order, start.sent);
    expect(handed).toEqual({ session: "s1", omitted: start.omitted, through: "m249", ids: [] });

    // Next turn arrives (m250): ZERO old messages from m50..m210 are treated as unseen!
    const nextHistory: ContextMessage[] = [...history.map((m) => ({ id: m.id, role: m.role, text: m.text })), { id: "m250", role: "user", text: "没有啊，我用着没问题啊" }];
    const nextOrder = nextHistory.map((m) => m.id);
    const replayable = nextHistory.filter((m) => m.id !== "m250");
    expect(unseenMessages(replayable, nextOrder, handed)).toEqual([]);
  });

  it("keeps omitted undefined when compaction applies with zero dropped messages, and preserves unseen arrivals after the window", () => {
    const history = makeHistory(10);
    history[4] = { id: "m4", role: "assistant", text: "" };
    const order = history.map((m) => m.id);
    const selection = selectReplay(history.slice(0, 8), {
      budgetBytes: 24_000,
      maxMessages: 40,
      compaction: {
        id: "m4",
        foldedThroughId: "m2",
        firstKeptId: "m3",
        summary: "Summary",
        tokensBefore: 10_000,
        by: "harness",
      },
    });
    expect(selection.dropped).toBe(0);
    const start = sessionStart(order, selection.representedIds, []);
    expect(start.omitted).toBeUndefined();
    const handed = recordHanded({ session: "s1", ids: [] }, order, start.sent);
    expect(handed).toEqual({ session: "s1", through: "m7", ids: [] });
    // m8 and m9 arrived after the window and remain unseen
    expect(unseenMessages(history, order, handed).map((m) => m.id)).toEqual(["m8", "m9"]);
  });
});

describe("resumePlan self-healing across all strictResume harnesses", () => {
  const harnesses = ["antigravity", "claude", "codex", "muse-code", "cursor", "gemini", "opencode-go"] as const;

  it.each(harnesses)("%s: self-heals a pre-existing corrupted compaction-gap cursor by triggering a clean bounded rebuild", (instanceId) => {
    const history: ContextMessage[] = Array.from({ length: 1_450 }, (_, i) => ({
      id: `m${i}`,
      role: i % 3 === 0 ? "user" : "assistant",
      text: `old message ${i} ${"文".repeat(80)}`,
    }));
    const order = history.map((m) => m.id);
    // Exact corrupted production shape from bots.json: through=m20, omitted=undefined, ids=[last 17]
    const corruptedHanded: HandedState = {
      session: "sess-broken",
      config: "cfg1",
      through: "m20",
      ids: order.slice(-17),
    };
    const plan = resumePlan({
      task: {
        resumeCursors: { [instanceId]: "sess-broken" },
        lastInstanceId: instanceId,
        handedMessages: { [instanceId]: corruptedHanded },
        appliedCompactionId: "m25",
      },
      instanceId,
      strictResume: true,
      compacted: 20,
      recordId: "m25",
      folderChanged: false,
      contextOrder: order,
      replayable: history.slice(0, -1),
      externalMarker: undefined,
      coordinationResumed: false,
      effort: undefined,
    });
    expect(plan.unseen).toBeUndefined();
    expect(plan.stale("cfg1")).toBe(true);
    expect(plan.resumes("cfg1")).toBe(false);
  });

  it("keeps normal delta resume intact for ordinary unseen bursts", () => {
    const history: ContextMessage[] = Array.from({ length: 30 }, (_, i) => ({
      id: `m${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `normal message ${i}`,
      ...(i === 27 ? { keep: true } : {}),
    }));
    const order = history.map((m) => m.id);
    const healthyHanded: HandedState = { session: "s-ok", config: "cfg1", through: "m24", ids: [] };
    const plan = resumePlan({
      task: {
        resumeCursors: { claude: "s-ok" },
        lastInstanceId: "claude",
        handedMessages: { claude: healthyHanded },
      },
      instanceId: "claude",
      strictResume: true,
      compacted: 0,
      recordId: undefined,
      folderChanged: false,
      contextOrder: order,
      replayable: history.slice(0, -1),
      externalMarker: undefined,
      coordinationResumed: false,
      effort: undefined,
    });
    expect(plan.unseen?.map((m) => m.id)).toEqual(["m25", "m26", "m27", "m28"]);
    expect(plan.stale("cfg1")).toBe(false);
    expect(plan.resumes("cfg1")).toBe(true);
    expect(unseenForcesRebuild(plan.unseen!)).toBe(false);
  });
});

describe("renderUnseen hard caps against runaway user/keep floods", () => {
  it("caps 422 user/keep + 963 assistant unseen messages to newest entries within hard byte and count limits", () => {
    const flood: Array<ContextMessage & { earlier?: boolean }> = [];
    for (let i = 0; i < 422; i++) {
      flood.push({ id: `u${i}`, role: "user", text: `nov user msg ${i}: ${"旧消息内容".repeat(40)}`, earlier: true });
    }
    for (let i = 0; i < 963; i++) {
      flood.push({ id: `a${i}`, role: "assistant", text: `nov assistant msg ${i}: ${"回复".repeat(30)}`, earlier: true });
    }
    const { block, placed } = renderUnseen(flood);
    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(UNSEEN_HARD_MAX_BYTES);
    expect(placed.length).toBeGreaterThan(0);
    expect(placed.length).toBeLessThanOrEqual(UNSEEN_HARD_MAX_MESSAGES);
    // Must keep the newest user message (u421), NOT the oldest (u0)
    expect(placed).toContain("u421");
    expect(placed).not.toContain("u0");
    expect(block).toContain(`(${flood.length - placed.length} older unseen messages are not shown in this turn.)`);
  });

  it("shortens a single 200 KB keep/user message while making progress and staying within UNSEEN_HARD_MAX_BYTES", () => {
    const giant: ContextMessage = {
      id: "giant-1",
      role: "user",
      keep: true,
      text: `HEAD_TOKEN_${"a".repeat(200_000)}_TAIL_TOKEN`,
    };
    const { block, placed } = renderUnseen([giant]);
    expect(placed).toEqual(["giant-1"]);
    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(UNSEEN_HARD_MAX_BYTES);
    expect(block).toContain("HEAD_TOKEN_");
    expect(block).toContain("_TAIL_TOKEN");
  });
});

describe("historical media-link isolation (Antigravity mediaLinks + replayImagesAsFiles)", () => {
  it("never re-attaches old screenshots from recalled, unseen, or replayed history while still attaching media in the latest user message", async () => {
    const unseenMsgs: ContextMessage[] = oldPngs.map((file, i) => ({
      id: `img-${i}`,
      role: "user",
      text: `old shot ${i}\n<attached-image path="${file}" name="old-${i}.png" />`,
    }));
    const rewrittenUnseen = replayImagesAsFiles(unseenMsgs).transcript;
    const { block: unseenBlock } = renderUnseen(rewrittenUnseen);
    const replayed = buildTurnContext({
      text: "没有啊，我用着没问题啊",
      transcript: replayImagesAsFiles([{ role: "user", text: `<attached-image path="${oldPngs[0]}" name="old-0.png" />` }]).transcript,
      rewound: false,
      fresh: true,
      externallyUpdated: false,
      replaysNatively: false,
    }).turnText;
    const recalled = `Recalled for this message — notes:\n[1] old memory mentions ${recalledPng}\n${RECALL_CLOSE}`;

    const promptNoNewMedia = withRecalled(recalled, withUnseenMessages(unseenBlock, replayed));
    const scopeNoNewMedia = extractLatestTurnMediaScope(promptNoNewMedia);
    expect(scopeNoNewMedia.trim()).toBe("没有啊，我用着没问题啊");
    const mediaNone = await readAcpMediaLinks(scopeNoNewMedia);
    expect(mediaNone.blocks).toEqual([]);

    // Now the user actually sends a new local image path in their latest message: ONLY latestPng is attached.
    const promptWithNewMedia = withRecalled(
      recalled,
      withUnseenMessages(unseenBlock, `请帮我看一下这张新图 ${latestPng}`),
    );
    const scopeWithNewMedia = extractLatestTurnMediaScope(promptWithNewMedia);
    const mediaOne = await readAcpMediaLinks(scopeWithNewMedia);
    expect(mediaOne.blocks).toHaveLength(1);
    expect(mediaOne.blocks[0]!.name).toBe("latest.png");
  });

  it("rewrites earlier images as files in recoveryText too", () => {
    const ownedName = "11111111-1111-4111-8111-111111111111.png";
    const ownedPath = join(scratch, ownedName);
    writeFileSync(ownedPath, Buffer.alloc(128));
    const recovery = buildRecoveryText({
      text: "继续说",
      transcript: replayImagesAsFiles(
        [{ role: "user", text: `<attached-image path="${ownedPath}" name="old-0.png" />` }],
        { attachmentsDir: scratch },
      ).transcript,
    })!;
    expect(recovery).not.toContain("<attached-image");
    expect(recovery).toContain(ownedPath);
    expect(extractLatestTurnMediaScope(recovery).trim()).toBe("继续说");
  });
});

describe("per-harness prompt budget and latest-message tail protection", () => {
  const latestMessage = "没有啊，我用着没问题啊 — FINAL_USER_SENTINEL_2026";

  it("Antigravity (fitAcpPromptText): stays well below 192 KB tail-truncation cliff with system + giant unseen + recall, preserving latest message 100%", () => {
    const system = `You are 荔枝.\n${"S".repeat(55_000)}`;
    const giantUnseen = `${UNSEEN_PREAMBLE}\n\n${Array.from({ length: 300 }, (_, i) => `User: old-${i} ${"旧".repeat(200)}`).join("\n")}`;
    const recall = `Recalled for this message — notes:\n${"R".repeat(12_000)}\n${RECALL_CLOSE}`;
    const body = withRecalled(recall, withUnseenMessages(giantUnseen, latestMessage));
    const fitted = fitAcpPromptText("antigravityAgent", `${system}\n\n${body}`, "");

    expect(Buffer.byteLength(fitted, "utf8")).toBeLessThanOrEqual(HARNESS_PROMPT_MAX_BYTES.antigravityAgent!);
    expect(fitted).toContain(UNSEEN_END);
    expect(fitted.endsWith(latestMessage)).toBe(true);
    expect(fitted).toContain("trimmed to protect the user's latest message");
  });

  it("Antigravity extreme single paste (no history left): keeps tail instruction instead of letting runtime tail-chop it", () => {
    const system = `You are 荔枝.\n${"S".repeat(55_000)}`;
    const hugePaste = `PASTE_HEAD_${"L".repeat(150_000)}\n请只看最后一句：帮我修 bug`;
    const fitted = fitAcpPromptText("antigravityAgent", `${system}\n\n${hugePaste}`, "");

    expect(Buffer.byteLength(fitted, "utf8")).toBeLessThanOrEqual(HARNESS_PROMPT_MAX_BYTES.antigravityAgent!);
    expect(fitted).toContain("You are 荔枝.");
    expect(fitted).toContain("请只看最后一句：帮我修 bug");
  });

  it.each([
    ["claudeAgent", HARNESS_PROMPT_MAX_BYTES.claudeAgent!],
    ["codex", HARNESS_PROMPT_MAX_BYTES.codex!],
    ["piAgent", HARNESS_PROMPT_MAX_BYTES.piAgent!],
    ["museCode", HARNESS_PROMPT_MAX_BYTES.museCode!],
    ["geminiAgent", HARNESS_PROMPT_MAX_BYTES.geminiAgent!],
    ["cursorAgent", HARNESS_PROMPT_MAX_BYTES.cursorAgent!],
    ["opencodeGo", HARNESS_PROMPT_MAX_BYTES.opencodeGo!],
  ])("%s: trims oversized unseen/replay history and recall while preserving the user's latest message intact", (driverKind, limit) => {
    const giantReplay = buildTurnContext({
      text: latestMessage,
      transcript: Array.from({ length: 260 }, (_, i) => ({ role: "user" as const, text: `hist-${i}: ${"A".repeat(1_200)}` })),
      rewound: false,
      fresh: true,
      externallyUpdated: false,
      replaysNatively: false,
    }).turnText;
    const recall = `Recalled for this message — notes:\n${"M".repeat(10_000)}\n${RECALL_CLOSE}`;
    const prompt = withRecalled(recall, giantReplay);
    expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(limit);

    const fitted = fitTurnPromptForHarness(driverKind, prompt);
    expect(Buffer.byteLength(fitted, "utf8")).toBeLessThanOrEqual(limit);
    expect(fitted.endsWith(latestMessage)).toBe(true);
    expect(fitted).toContain("[Now reply to the user's latest message:]");
  });

  it("never alters the user's own latest message on Claude/Codex even when no history is present", () => {
    const hugeUserOnly = `USER_ONLY_${"Q".repeat(260_000)}_END`;
    expect(fitTurnPromptForHarness("claudeAgent", hugeUserOnly)).toBe(hugeUserOnly);
    expect(fitTurnPromptForHarness("codex", hugeUserOnly)).toBe(hugeUserOnly);
  });
});
