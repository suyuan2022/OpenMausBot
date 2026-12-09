import { describe, expect, it } from "vitest";
import {
  isMultiBubbleMarkerLine,
  MAX_MULTI_BUBBLES,
  MULTI_BUBBLE_MARKER,
  multiBubblePreviewText,
  splitMultiBubbleText,
  stripLiveMultiBubbleMarkers,
} from "./multi-bubble.ts";

describe("shared/suyuan/multi-bubble", () => {
  it("recognizes standalone split markers case-insensitively with optional surrounding spaces", () => {
    expect(isMultiBubbleMarkerLine(MULTI_BUBBLE_MARKER)).toBe(true);
    expect(isMultiBubbleMarkerLine("  <<<split>>>  ")).toBe(true);
    expect(isMultiBubbleMarkerLine("\t<<<SPLIT>>>\t")).toBe(true);
    expect(isMultiBubbleMarkerLine("用 <<<SPLIT>>> 分段")).toBe(false);
    expect(isMultiBubbleMarkerLine("`<<<SPLIT>>>`")).toBe(false);
    expect(isMultiBubbleMarkerLine("---")).toBe(false);
  });

  it("leaves replies without standalone markers byte-for-byte untouched", () => {
    const plain = "好的，马上处理。";
    expect(splitMultiBubbleText(plain)).toEqual([plain]);

    const inlineMention = "分段规范里写 `<<<SPLIT>>>` 单独占一行才会拆。";
    expect(splitMultiBubbleText(inlineMention)).toEqual([inlineMention]);

    const hrMarkdown = "第一段\n\n---\n\n第二段";
    expect(splitMultiBubbleText(hrMarkdown)).toEqual([hrMarkdown]);
  });

  it("splits on standalone markers while preserving Markdown bold, lists, links, and indentation", () => {
    const raw = [
      "早！今天晨间汇总先说重点：",
      "<<<SPLIT>>>",
      "**1. 今日日程**",
      "- 10:30 产品评审",
      "  - 看 [PRD 文档](https://example.com/prd)",
      "- 15:00 设计走查",
      "<<<SPLIT>>>",
      "这两件里你想先看哪一件？",
    ].join("\n");

    expect(splitMultiBubbleText(raw)).toEqual([
      "早！今天晨间汇总先说重点：",
      "**1. 今日日程**\n- 10:30 产品评审\n  - 看 [PRD 文档](https://example.com/prd)\n- 15:00 设计走查",
      "这两件里你想先看哪一件？",
    ]);
  });

  it("never splits markers inside backtick or tilde fenced code blocks", () => {
    const withBackticks = [
      "示例代码如下：",
      "```markdown",
      "第一段",
      "<<<SPLIT>>>",
      "第二段",
      "```",
    ].join("\n");
    expect(splitMultiBubbleText(withBackticks)).toEqual([withBackticks]);

    const withTildes = [
      "~~~txt",
      "a",
      "<<<SPLIT>>>",
      "b",
      "~~~",
      "<<<SPLIT>>>",
      "代码块外面才拆。",
    ].join("\n");
    expect(splitMultiBubbleText(withTildes)).toEqual([
      "~~~txt\na\n<<<SPLIT>>>\nb\n~~~",
      "代码块外面才拆。",
    ]);

    // Single-line triple-backtick inline code must not accidentally open a code fence.
    const inlineTriple = "```foo```\n<<<SPLIT>>>\n第二条";
    expect(splitMultiBubbleText(inlineTriple)).toEqual(["```foo```", "第二条"]);
  });

  it("drops empty segments from leading, trailing, or consecutive markers", () => {
    const raw = "\n<<<SPLIT>>>\n\n第一条\n<<<SPLIT>>>\n<<<SPLIT>>>\n第二条\n<<<SPLIT>>>\n";
    expect(splitMultiBubbleText(raw)).toEqual(["第一条", "第二条"]);
    expect(splitMultiBubbleText("<<<SPLIT>>>\n\n<<<SPLIT>>>")).toEqual([]);
  });

  it("enforces MAX_MULTI_BUBBLES cap by merging overflow into the last bubble without dropping content", () => {
    const segments = Array.from({ length: MAX_MULTI_BUBBLES + 3 }, (_, i) => `段落 ${i + 1}`);
    const result = splitMultiBubbleText(segments.join(`\n${MULTI_BUBBLE_MARKER}\n`));
    expect(result).toHaveLength(MAX_MULTI_BUBBLES);
    expect(result.slice(0, MAX_MULTI_BUBBLES - 1)).toEqual(segments.slice(0, MAX_MULTI_BUBBLES - 1));
    expect(result.at(-1)).toBe(segments.slice(MAX_MULTI_BUBBLES - 1).join("\n\n"));
  });

  it("builds a readable notification preview across split parts without markers", () => {
    const parts = ["先说结论：昨晚夜巡有 2 项待定。", "1. 续期提醒\n2. 日志清理", "先看哪条？"];
    const preview = multiBubblePreviewText(parts);
    expect(preview).toBe("先说结论：昨晚夜巡有 2 项待定。\n\n1. 续期提醒\n2. 日志清理\n\n先看哪条？");
    expect(preview).not.toContain(MULTI_BUBBLE_MARKER);
  });

  it("hides split markers and partial marker prefixes for every streaming prefix outside code fences", () => {
    const full = [
      "第一段重点内容。",
      "<<<SPLIT>>>",
      "第二段详细清单。",
      "```md",
      "<<<SPLIT>>>",
      "```",
      "<<<SPLIT>>>",
      "最后一段收尾。",
    ].join("\n");

    const codeStart = full.indexOf("```md");
    const codeEnd = full.indexOf("```\n<<<SPLIT>>>") + 3;

    for (let i = 1; i <= full.length; i += 1) {
      const prefix = full.slice(0, i);
      const shown = stripLiveMultiBubbleMarkers(prefix, false);
      const inCode = i > codeStart && i <= codeEnd;
      if (!inCode) {
        // Outside code fences, no raw marker or trailing partial marker line should ever leak.
        const lines = shown.split("\n");
        let fence = false;
        for (const line of lines) {
          if (line.startsWith("```")) { fence = !fence; continue; }
          if (!fence) {
            expect(isMultiBubbleMarkerLine(line), `prefix len=${i}`).toBe(false);
            expect(line.trim(), `prefix len=${i}`).not.toMatch(/^<{1,3}(?:S(?:P(?:L(?:I(?:T(?:>{0,3})?)?)?)?)?)?$/i);
          }
        }
      }
    }

    const finished = stripLiveMultiBubbleMarkers(full, true);
    expect(finished).toBe([
      "第一段重点内容。",
      "",
      "第二段详细清单。",
      "```md",
      "<<<SPLIT>>>",
      "```",
      "",
      "最后一段收尾。",
    ].join("\n"));
  });

  it("does not hide legitimate lines starting with < once they diverge from the marker", () => {
    expect(stripLiveMultiBubbleMarkers("正文\n<https://example.com>", false)).toBe("正文\n<https://example.com>");
    expect(stripLiveMultiBubbleMarkers("正文\n<div>hello</div>", false)).toBe("正文\n<div>hello</div>");
    expect(stripLiveMultiBubbleMarkers("正文\n< 5 项", false)).toBe("正文\n< 5 项");
  });
});
