// suyuan fork: explicit multi-bubble marker parsing, cap enforcement, notification preview assembly, and
// streaming marker hiding. Only standalone marker lines outside fenced code blocks trigger a split.

export const MULTI_BUBBLE_MARKER = "<<<SPLIT>>>";
export const MAX_MULTI_BUBBLES = 8;

const MARKER_LINE = /^[ \t]*<<<SPLIT>>>[ \t]*$/i;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

function stepFence(fence: string | null, line: string): string | null {
  const open = FENCE.exec(line);
  if (fence) {
    if (open && open[1]![0] === fence[0] && open[1]!.length >= fence.length && line.trim() === open[1]) {
      return null;
    }
    return fence;
  }
  if (!open) return null;
  const mark = open[1]!;
  // Per CommonMark §4.5, a backtick code fence's info string cannot contain backticks (so ```inline``` is not a fence).
  if (mark[0] === "`" && line.slice(open[0].length).includes("`")) return null;
  return mark;
}

export function isMultiBubbleMarkerLine(line: string): boolean {
  return MARKER_LINE.test(line);
}

function isPartialMultiBubbleMarkerPrefix(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.length > 0 && trimmed.length < MULTI_BUBBLE_MARKER.length
    && MULTI_BUBBLE_MARKER.startsWith(trimmed.toUpperCase());
}

/** Splits `text` on standalone `<<<SPLIT>>>` lines outside fenced code blocks.
 * Returns `[text]` unchanged when no marker appears outside code fences.
 * Caps output at `maxParts` by merging overflow segments into the last bubble so no content is lost. */
export function splitMultiBubbleText(text: string, maxParts = MAX_MULTI_BUBBLES): string[] {
  if (!text.includes("<")) return [text];
  const parts: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  let foundMarker = false;

  const flush = () => {
    const block = current.join("\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
    current = [];
    if (block.trim()) parts.push(block);
  };

  for (const line of text.split(/\r?\n/)) {
    if (!fence && isMultiBubbleMarkerLine(line)) {
      foundMarker = true;
      flush();
      continue;
    }
    fence = stepFence(fence, line);
    current.push(line);
  }

  if (!foundMarker) return [text];
  flush();

  const limit = Math.max(1, Math.floor(maxParts));
  if (parts.length > limit) {
    return [...parts.slice(0, limit - 1), parts.slice(limit - 1).join("\n\n")];
  }
  return parts;
}

/** Readable single-string preview across split bubbles (never contains split markers). */
export function multiBubblePreviewText(parts: readonly string[]): string {
  return parts.map((part) => part.trim()).filter(Boolean).join("\n\n");
}

/** Hides standalone `<<<SPLIT>>>` markers (and trailing partial prefixes while streaming) outside code fences. */
export function stripLiveMultiBubbleMarkers(text: string, done = false): string {
  if (!text.includes("<")) return text;
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let fence: string | null = null;
  let changed = false;
  let justRemovedMarker = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!fence && isMultiBubbleMarkerLine(line)) {
      changed = true;
      if (out.length > 0 && out.at(-1) !== "") out.push("");
      justRemovedMarker = true;
      continue;
    }
    if (!fence && !done && i === lines.length - 1 && isPartialMultiBubbleMarkerPrefix(line)) {
      changed = true;
      continue;
    }
    if (justRemovedMarker && line.trim() === "") continue;
    justRemovedMarker = false;
    fence = stepFence(fence, line);
    out.push(line);
  }

  if (!changed) return text;
  while (out.length > 0 && out[0]!.trim() === "") out.shift();
  while (out.length > 0 && out.at(-1)!.trim() === "") out.pop();
  return out.join("\n");
}
