import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  applySpeechReplacements,
  DEFAULT_HOTWORDS,
  extractMinimalCorrection,
  learnCorrection,
  loadVocabStore,
  resolveEffectiveVocab,
  undoLearnedCorrection,
} from "./asr-vocab.ts";

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-asr-vocab-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("extractMinimalCorrection", () => {
  it("expands partial ASCII edits to whole compound tokens", () => {
    expect(
      extractMinimalCorrection("打开我的 Cloud Code 去弄好这个东西。", "打开我的 Claude Code 去弄好这个东西。"),
    ).toEqual({ from: "Cloud Code", to: "Claude Code" });
  });

  it("extracts localized Chinese-to-English or proper-noun typo fixes", () => {
    expect(
      extractMinimalCorrection("帮我给托比发一条飞书消息确认一下。", "帮我给Toby发一条飞书消息确认一下。"),
    ).toEqual({ from: "托比", to: "Toby" });
    expect(
      extractMinimalCorrection("看看村里的泡萝卜视频发给我。", "看看村驴的泡萝卜视频发给我。"),
    ).toEqual({ from: "村里", to: "村驴" });
  });

  it("rejects full rewrites, empty edits, and pure punctuation tweaks", () => {
    expect(extractMinimalCorrection("今天天气不错。", "明天记得把周报发到群里。")).toBeNull();
    expect(extractMinimalCorrection("今天天气不错", "今天天气不错。")).toBeNull();
    expect(extractMinimalCorrection("一样的", "一样的")).toBeNull();
  });
});

describe("learnCorrection, tiered promotion, and undo", () => {
  it("excludes overly common platform words from DEFAULT_HOTWORDS", () => {
    expect(DEFAULT_HOTWORDS).not.toContain("YouTube");
    expect(DEFAULT_HOTWORDS).not.toContain("macOS");
    expect(DEFAULT_HOTWORDS).not.toContain("Safari");
    expect(DEFAULT_HOTWORDS).toContain("OpenClaw");
    expect(DEFAULT_HOTWORDS).toContain("Cloudflare");
  });

  it("learns Latin/mixed corrections immediately into both hotwords and replacements", () => {
    const dir = makeDir();
    const res = learnCorrection(dir, "帮我给托比发一条飞书消息确认一下。", "帮我给Toby发一条飞书消息确认一下。");
    expect(res).toEqual({ learned: true, hotword: "Toby", from: "托比", promotedReplacement: true });

    const effective = resolveEffectiveVocab(dir);
    expect(effective.hotwords[0]).toBe("Toby");
    expect(effective.replacements["托比"]).toBe("Toby");
    expect(applySpeechReplacements("让托比看一下", effective.replacements)).toBe("让Toby看一下");
  });

  it("requires 2 hits for brand-new 2-char CJK words, but promotes immediately if target is already a known hotword", () => {
    const dir = makeDir();
    // Unknown 2-char CJK word "阿哲": 1st edit learns hotword only, 2nd edit promotes replacement.
    const r1 = learnCorrection(dir, "晚上问问阿折吃什么好呢。", "晚上问问阿哲吃什么好呢。");
    expect(r1.learned).toBe(true);
    expect(r1.hotword).toBe("阿哲");
    expect(r1.promotedReplacement).toBe(false);
    expect(loadVocabStore(dir).replacements["阿折"]).toBeUndefined();

    const r2 = learnCorrection(dir, "明天让阿折一起过来吃饭。", "明天让阿哲一起过来吃饭。");
    expect(r2.promotedReplacement).toBe(true);
    expect(loadVocabStore(dir).replacements["阿折"]).toBe("阿哲");

    // Already-known hotword "锦成" misheard as "锦程": promotes to hard replacement on 1st edit!
    const rKnown = learnCorrection(dir, "跟我看一下锦程的那个事情。", "跟我看一下锦成的那个事情。");
    expect(rKnown.learned).toBe(true);
    expect(rKnown.promotedReplacement).toBe(true);
    expect(loadVocabStore(dir).replacements["锦程"]).toBe("锦成");
  });

  it("undoes a learned hotword and adds it to the ignore list so it is not re-learned", () => {
    const dir = makeDir();
    learnCorrection(dir, "帮我打开可乐工具看一下。", "帮我打开ColaKit看一下。");
    expect(resolveEffectiveVocab(dir).hotwords).toContain("ColaKit");

    undoLearnedCorrection(dir, { hotword: "ColaKit", from: "可乐工具" });
    const afterUndo = resolveEffectiveVocab(dir);
    expect(afterUndo.hotwords).not.toContain("ColaKit");
    expect(afterUndo.replacements["可乐工具"]).toBeUndefined();

    // Re-editing the same ignored word does not nag again.
    const retry = learnCorrection(dir, "帮我打开可乐工具看一下。", "帮我打开ColaKit看一下。");
    expect(retry.learned).toBe(false);

    // Undoing a replacement whose target is a built-in default hotword removes the rule without blacklisting the default hotword.
    learnCorrection(dir, "今天问一下谨诚这件事。", "今天问一下锦成这件事。");
    expect(resolveEffectiveVocab(dir).replacements["谨诚"]).toBe("锦成");
    undoLearnedCorrection(dir, { hotword: "锦成", from: "谨诚" });
    const afterDefaultUndo = resolveEffectiveVocab(dir);
    expect(afterDefaultUndo.replacements["谨诚"]).toBeUndefined();
    expect(afterDefaultUndo.hotwords).toContain("锦成");
  });
});
