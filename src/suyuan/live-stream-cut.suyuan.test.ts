// suyuan fork: a streaming reply's Chinese draws as it arrives, and a key is never drawn half-typed.
import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../../shared/runtime-events";
import { hasLiveReply, liveReplies, liveReplyRows, liveReplyText, noteLiveReplyEvent, resetLiveReplies } from "@/state/live-reply";
import { liveCut } from "./live-stream-cut";

const shownOf = (text: string) => liveReplyText({ text, done: false });
const upstreamCut = (text: string) => Math.max(text.lastIndexOf(" "), text.lastIndexOf("\n")) + 1;

const CHINESE = "流式回复在中文里没有空格可以等所以每来一个字就应该立刻显示出来而不是等整段说完才一下子跳出来".repeat(3).slice(0, 128);

afterEach(() => resetLiveReplies());

describe("what a streaming reply shows", () => {
  it("draws Chinese as it arrives: 128 characters three at a time are 43 draws, not one at the end", () => {
    expect(CHINESE).toHaveLength(128);
    expect(upstreamCut(CHINESE), "upstream's rule showed none of it until the end").toBe(0);
    const drawn: string[] = [];
    for (let at = 0, seq = 0; at < CHINESE.length; at += 3) {
      noteLiveReplyEvent({ eventId: `c${++seq}`, provider: "claudeAgent", threadId: "t", createdAt: "2026-12-01T12:00:00.000Z", turnId: "turn-1", itemId: "a",
        type: "content.delta", streamKind: "assistant_text", delta: CHINESE.slice(at, at + 3) } as RuntimeEvent);
      expect(hasLiveReply("t")).toBe(true);
      drawn.push(liveReplyRows(liveReplies("t"), []).rows[0]!.text ?? "");
    }
    expect(drawn).toHaveLength(43);
    drawn.forEach((text, at) => expect(text).toBe(CHINESE.slice(0, (at + 1) * 3)));
  });

  it("draws up to Chinese punctuation, full-width signs and Japanese or Korean text", () => {
    for (const text of ["好的，", "完成了。", "真的吗？", "太好了！", "如下：", "（见下文）", "《报告》", "他说“好”", "第一、", "等等……", "破折号——", "好的～", "一步→", "こんにちは", "안녕하세요", "𠮷野家", "か\u3099", "↔\uFE0F"]) {
      expect(shownOf(text), text).toBe(text);
    }
  });

  it("holds an English word, and the punctuation that ends it, until what follows it arrives", () => {
    expect(shownOf("plain words")).toBe("plain ");
    expect(shownOf("请运行 npm")).toBe("请运行 ");
    expect(shownOf("请运行npm ins")).toBe("请运行npm ");
    expect(shownOf("版本是v2.1")).toBe("版本是");
    expect(shownOf("版本是v2.1，")).toBe("版本是v2.1，");
    expect(shownOf("done.")).toBe("");
    expect(shownOf("好的👍")).toBe("好的");
    expect(shownOf("好的👍\n")).toBe("好的👍\n");
  });

  it("cuts English exactly where upstream does", () => {
    const english = "Here is the plan for today.\nFirst, run `npm install --save-dev vitest`; then open http://localhost:5173/app and check (twice) that it's fine. ";
    for (let end = 0; end <= english.length; end++) expect(liveCut(english.slice(0, end)), english.slice(0, end)).toBe(upstreamCut(english.slice(0, end)));
  });

  it("never draws less than it drew a moment ago", () => {
    const mixed = "访问http://localhost:8799，登录后运行 `pnpm build`，密钥sk-ant-api03-abcdefghijklmnopqrstuvwxyz写进配置，库在postgres://admin:口令很长@db/app。\nDone 完成👍";
    let before = 0;
    for (let end = 0; end <= mixed.length; end++) {
      const cut = liveCut(mixed.slice(0, end));
      expect(cut, mixed.slice(0, end)).toBeGreaterThanOrEqual(before);
      before = cut;
    }
  });
});

describe("a secret in a streaming reply", () => {
  const KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ";
  const cases: Array<[name: string, text: string, secret: string]> = [
    ["an Anthropic key in a Chinese sentence", `你的密钥是${KEY}，请保管好。`, KEY],
    ["a key with Chinese right after it", `密钥${KEY}已经写进配置`, KEY],
    ["a key after a full-width colon", `密钥：${KEY}\n完成`, KEY],
    ["a GitHub token", "令牌是ghp_abcdefghijklmnopqrstuvwxyz0123456789。", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["a Bearer header", "请求头是 Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345，然后发送", "abcdefghijklmnopqrstuvwxyz012345"],
    ["a password assignment", "配置里写password=hunter2hunter2hunter2，保存", "hunter2hunter2hunter2"],
    ["a quoted token", '写成"api_key": "abcdefgh12345678ijkl"，然后保存', "abcdefgh12345678ijkl"],
    ["a JWT", "令牌eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U，过期了", "eyJzdWIiOiIxMjM0NTY3ODkwIn0"],
    ["a URL password in Chinese", "连接串postgres://admin:我的数据库密码很长很长@db.example.com/app 就行", "我的数据库密码很长很长"],
    ["a URL password mixing both", "用redis://user:秘密abc123def@cache.local:6379/0 连接", "秘密abc123def"],
    ["a URL password before another URL with no space between", "从mysql://root:数据库的口令在这@db/https://example.com/x 同步", "数据库的口令在这"],
    ["a multi-line PEM private key", "私钥如下：\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsecretBodyLineOne\nsecondSecretBodyLineTwo\n-----END RSA PRIVATE KEY-----\n好了", "secretBodyLineOne"],
  ];

  it.each(cases)("is masked whole or not shown, every character of the way: %s", (_name, text, secret) => {
    const leaks = (shown: string) => {
      for (let at = 0; at + 4 <= secret.length; at++) if (shown.includes(secret.slice(at, at + 4))) return secret.slice(at, at + 4);
      return null;
    };
    for (let end = 0; end <= text.length; end++) expect(leaks(shownOf(text.slice(0, end))), text.slice(0, end)).toBeNull();
    expect(leaks(liveReplyText({ text, done: true })), "the finished reply masks it too").toBeNull();
    expect(shownOf(`${text}\n`)).toContain("«redacted");
  });

  it("shows the words before a key at once, and the key only as its mask", () => {
    expect(shownOf("你的密钥是sk-ant-api03-")).toBe("你的密钥是");
    expect(shownOf(`你的密钥是${KEY}，`)).toMatch(/^你的密钥是«redacted \d+ chars»，$/);
  });

  it("holds what follows a URL's colon until a slash, a quote or a space shows it is no password", () => {
    expect(shownOf("访问http://localhost:8799，就能")).toBe("访问http://localhost:");
    expect(shownOf("访问http://localhost:8799/，就能")).toBe("访问http://localhost:8799/，就能");
    expect(shownOf("访问 http://localhost:8799 就能")).toBe("访问 http://localhost:8799 就能");
    expect(shownOf("打开https://bot.example.com，然后")).toBe("打开https://bot.example.com，然后");
  });
});
