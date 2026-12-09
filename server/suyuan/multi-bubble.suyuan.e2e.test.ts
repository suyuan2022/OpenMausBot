// suyuan fork (multi-bubble split): end-to-end verification against an isolated server with the scripted fake engine.
// Verifies:
// 1. Scheduled/manual routine (simulating 10:00 晨间开场) splits into multiple real messages in messages.db,
//    only the first bubble has !continued, Markdown is preserved, only 1 notification + 1 inbox entry pointing to bubble 1,
//    and quote-replying to a single split bubble works.
// 2. Direct 1:1 chat splits explicit markers into multiple real messages, leaves short replies & fenced code blocks unsplit,
//    and emits only 1 notification with readable opening preview.
// 3. Group room chat strips markers into a single clean message so roomTurnFolds never collapses bubbles.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, type VerificationServer } from "../../scripts/control-omb.ts";

let fixture: VerificationServer | undefined;
afterEach(async () => {
  if (fixture) await fixture.close();
  fixture = undefined;
});

it("splits routine reports and 1:1 replies into independent DB messages with single push/inbox and safe group handling", async () => {
  fixture = await launchVerificationServer({ ...process.env }, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const api = async (method: string, path: string, body?: unknown, status?: number) => {
    const response = await fetch(`${url}${path}`, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json() as any;
    if (status === undefined) expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
    else expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBe(status);
    return value;
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;

  const { bot: lizhi } = await cli("new-bot", "--name", "Lizhi");
  const { bot: helper } = await cli("new-bot", "--name", "Helper");
  const main = lizhi.activeTaskId as string;

  const morningHeader = `Routine ${JSON.stringify("10:00 晨间开场")} — do this now:`;
  writeFileSync(join(dataDir, "room-plan.json"), JSON.stringify({
    [lizhi.id]: {
      script: [
        {
          key: "morning-brief",
          match: [morningHeader],
          reply: [
            "早！今天 10 点晨间开场，先挑三件最要紧的说。",
            "<<<SPLIT>>>",
            "**1. 产品评审**\n- 10:30 过一版交互\n- 文档见 [评审稿](https://example.com/review)",
            "<<<SPLIT>>>",
            "**2. 昨晚夜巡**\n- 3 条提醒已处理，无异常报错",
            "<<<SPLIT>>>",
            "这两件里你先看哪个？",
          ].join("\n"),
        },
        {
          key: "quote-followup",
          match: ["关于产品评审那个文档"],
          reply: "收到，评审稿我先帮你标出三处争议点。",
        },
        {
          key: "direct-split",
          match: ["帮我拆成几条说说周末安排"],
          reply: [
            "先说结论：周末两天安排已经错开了，不会赶。",
            "<<<SPLIT>>>",
            "**周六**：上午补觉，下午去咖啡馆把文章收尾。",
            "<<<SPLIT>>>",
            "**周日**：轻松一点，留半天逛展。",
            "<<<SPLIT>>>",
            "要我把周六提醒设上吗？",
          ].join("\n"),
        },
        {
          key: "direct-code",
          match: ["给我一段带分隔符的示例"],
          reply: "示例放代码块里，不能误拆：\n```markdown\n段落 A\n<<<SPLIT>>>\n段落 B\n```",
        },
        {
          key: "direct-short",
          match: ["收到吗"],
          reply: "收到，没问题。",
        },
        {
          key: "group-chat",
          match: ["群里同步一下进度"],
          reply: "群里第一段进度。\n<<<SPLIT>>>\n群里第二段结论。",
        },
      ],
    },
    [helper.id]: {
      script: [{ key: "helper-noop", match: ["unused"], reply: "ok" }],
    },
  }));

  const notifications = async () => ((await api("GET", "/api/notifications")).notifications ?? []) as any[];
  const inboxRows = async () => ((await api("GET", "/api/inbox")).rows ?? []) as any[];
  const messagesOf = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages ?? []) as any[];

  // 1. Routine: 10:00 晨间开场
  const routineId = (await api("POST", "/api/routines", {
    name: "10:00 晨间开场",
    prompt: "生成今天晨间开场。",
    botId: lizhi.id,
    enabled: false,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
  }, 201)).routine.id as string;
  const runId = (await api("POST", `/api/routines/${routineId}/run`, undefined, 201)).run.id as string;
  await expect.poll(async () => ((await api("GET", "/api/routines")).runs as any[]).find((r) => r.id === runId)?.status, { timeout: 30_000 }).toBe("completed");
  await expect.poll(async () => (await messagesOf(main)).filter((m) => m.automation?.runId === runId).length, { timeout: 15_000 }).toBe(4);

  const morningLines = (await messagesOf(main)).filter((m) => m.automation?.runId === runId);
  expect(morningLines.map((m) => m.text)).toEqual([
    "早！今天 10 点晨间开场，先挑三件最要紧的说。",
    "**1. 产品评审**\n- 10:30 过一版交互\n- 文档见 [评审稿](https://example.com/review)",
    "**2. 昨晚夜巡**\n- 3 条提醒已处理，无异常报错",
    "这两件里你先看哪个？",
  ]);
  expect(morningLines[0].automation.continued).toBeUndefined();
  expect(morningLines.slice(1).every((m) => m.automation.continued === true && m.automation.routineId === routineId)).toBe(true);

  const routineNotifs = (await notifications()).filter((n) => n.threadId === main && n.kind === "done");
  expect(routineNotifs).toHaveLength(1);
  expect(routineNotifs[0].body).toContain("早！今天 10 点晨间开场");
  expect(routineNotifs[0].body).not.toContain("<<<SPLIT>>>");

  const routineInbox = (await inboxRows()).filter((r) => r.origin?.threadId === main);
  expect(routineInbox).toHaveLength(1);
  expect(routineInbox[0].origin.messageId).toBe(morningLines[0].id);

  // Quote-reply specifically to bubble #2 (产品评审).
  await api("POST", `/api/bots/${lizhi.id}/messages`, {
    threadId: main,
    text: "关于产品评审那个文档，帮我先看下",
    replyToId: morningLines[1].id,
  }, 202);
  await cli("wait", "--bot", lizhi.id, "--task", main, "--timeout", "30");
  const afterQuote = await messagesOf(main);
  const quotedUser = afterQuote.find((m) => m.role === "user" && m.text.includes("关于产品评审那个文档"));
  expect(quotedUser?.replyToId).toBe(morningLines[1].id);
  expect(afterQuote.some((m) => m.role === "bot" && m.text === "收到，评审稿我先帮你标出三处争议点。")).toBe(true);

  // 2. Direct 1:1 multi-bubble split, code fence preservation, and short reply.
  const notifCountBeforeDirect = (await notifications()).filter((n) => n.threadId === main && n.kind === "done").length;
  await cli("send", "--bot", lizhi.id, "--task", main, "--text", "帮我拆成几条说说周末安排");
  await cli("wait", "--bot", lizhi.id, "--task", main, "--timeout", "30");

  const afterDirect = await messagesOf(main);
  const lastUserIdx = afterDirect.findLastIndex((m) => m.role === "user" && m.text === "帮我拆成几条说说周末安排");
  const splitReplies = afterDirect.slice(lastUserIdx + 1).filter((m) => m.role === "bot" && m.kind === "text");
  expect(splitReplies.map((m) => m.text)).toEqual([
    "先说结论：周末两天安排已经错开了，不会赶。",
    "**周六**：上午补觉，下午去咖啡馆把文章收尾。",
    "**周日**：轻松一点，留半天逛展。",
    "要我把周六提醒设上吗？",
  ]);
  const notifsAfterDirect = (await notifications()).filter((n) => n.threadId === main && n.kind === "done");
  expect(notifsAfterDirect).toHaveLength(notifCountBeforeDirect + 1);
  expect(notifsAfterDirect[0].body).toContain("先说结论：周末两天安排已经错开了");
  expect(notifsAfterDirect[0].body).not.toContain("<<<SPLIT>>>");

  // Code block containing marker stays a single bubble.
  await cli("send", "--bot", lizhi.id, "--task", main, "--text", "给我一段带分隔符的示例");
  await cli("wait", "--bot", lizhi.id, "--task", main, "--timeout", "30");
  const afterCode = await messagesOf(main);
  const codeUserIdx = afterCode.findLastIndex((m) => m.role === "user" && m.text === "给我一段带分隔符的示例");
  const codeReplies = afterCode.slice(codeUserIdx + 1).filter((m) => m.role === "bot" && m.kind === "text");
  expect(codeReplies).toHaveLength(1);
  expect(codeReplies[0].text).toContain("```markdown\n段落 A\n<<<SPLIT>>>\n段落 B\n```");

  // Short reply without marker stays a single bubble.
  await cli("send", "--bot", lizhi.id, "--task", main, "--text", "收到吗");
  await cli("wait", "--bot", lizhi.id, "--task", main, "--timeout", "30");
  const afterShort = await messagesOf(main);
  const shortUserIdx = afterShort.findLastIndex((m) => m.role === "user" && m.text === "收到吗");
  const shortReplies = afterShort.slice(shortUserIdx + 1).filter((m) => m.role === "bot" && m.kind === "text");
  expect(shortReplies.map((m) => m.text)).toEqual(["收到，没问题。"]);

  // 3. Group chat strips markers into one clean message without multi-bubble split.
  const createdGroup = await api("POST", "/api/groups", {
    name: "同步群",
    memberIds: [lizhi.id, helper.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: lizhi.id } },
  }, 201);
  const groupId = createdGroup.group.id as string;
  const groupThread = createdGroup.group.threadId as string;
  await api("POST", `/api/groups/${groupId}/messages`, { text: "@Lizhi 群里同步一下进度" }, 202);
  await expect.poll(async () => {
    const msgs = await messagesOf(groupThread);
    return msgs.some((m) => m.role === "bot" && m.kind === "text" && m.turnTerminal);
  }, { timeout: 30_000 }).toBe(true);
  const groupBotMsgs = (await messagesOf(groupThread)).filter((m) => m.role === "bot" && m.kind === "text");
  expect(groupBotMsgs).toHaveLength(1);
  expect(groupBotMsgs[0].text).toBe("群里第一段进度。\n\n群里第二段结论。");
  expect(groupBotMsgs[0].text).not.toContain("<<<SPLIT>>>");
}, 120_000);
