// suyuan fork (FORK.md): self-learning personal ASR hotword & homophone replacement store.
// When the user manually fixes a typo in the Feishu voice review bubble before sending, the server diffs
// before/after, learns high-signal hotwords immediately (capped at 150 MRU), promotes safe homophone
// replacements (immediately for Latin/mixed/3+ char errors, on 2nd hit for short CJK), and supports 1-tap undo.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import defaultVocab from "./asr-default-vocab.json" with { type: "json" };

const VOCAB_FILE = "suyuan-asr-vocab.json";
const MAX_LEARNED_HOTWORDS = 150;
const MAX_LEARNED_REPLACEMENTS = 120;
const MAX_CANDIDATES = 200;

/** Curated high-signal personal & niche hotwords (common words like YouTube/macOS/Safari are intentionally omitted). */
export const DEFAULT_HOTWORDS: readonly string[] = defaultVocab.hotwords;

/** Deterministic built-in homophone corrections for words Doubao frequently confuses in mixed CN/EN speech. */
export const DEFAULT_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> =
  defaultVocab.replacements.map(([pattern, flags, replacement]) => [
    new RegExp(pattern!, flags!),
    replacement!,
  ]);

export interface VocabStore {
  version: 1;
  hotwords: string[];
  replacements: Record<string, string>;
  candidates: Record<string, { to: string; count: number; updatedAt: number }>;
  ignored: string[];
}

export interface ExtractedCorrection {
  from: string;
  to: string;
}

export interface LearnResult {
  learned: boolean;
  hotword?: string;
  from?: string;
  promotedReplacement?: boolean;
}

const ASCII_WORD = /[A-Za-z0-9._-]/;
const CJK_CHAR = /[\u4e00-\u9fff]/;
const SENTENCE_BREAK = /[\n\r。！？!?;；]/;
const HAS_ASCII_LETTER = /[A-Za-z]/;
const PURE_PUNCT = /^[\s\p{P}\p{S}]+$/u;

function emptyStore(): VocabStore {
  return { version: 1, hotwords: [], replacements: {}, candidates: {}, ignored: [] };
}

export function vocabFilePath(dataDir: string): string {
  return join(dataDir, VOCAB_FILE);
}

export function loadVocabStore(dataDir: string): VocabStore {
  const filePath = vocabFilePath(dataDir);
  if (!existsSync(filePath)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<VocabStore>;
    return {
      version: 1,
      hotwords: Array.isArray(raw.hotwords)
        ? raw.hotwords.filter((w): w is string => typeof w === "string" && w.trim().length > 0)
        : [],
      replacements:
        raw.replacements && typeof raw.replacements === "object" && !Array.isArray(raw.replacements)
          ? Object.fromEntries(
              Object.entries(raw.replacements).filter(
                (entry): entry is [string, string] =>
                  typeof entry[1] === "string" && entry[0].trim().length > 0 && entry[1].trim().length > 0,
              ),
            )
          : {},
      candidates:
        raw.candidates && typeof raw.candidates === "object" && !Array.isArray(raw.candidates)
          ? (raw.candidates as VocabStore["candidates"])
          : {},
      ignored: Array.isArray(raw.ignored)
        ? raw.ignored.filter((w): w is string => typeof w === "string" && w.trim().length > 0)
        : [],
    };
  } catch {
    return emptyStore();
  }
}

function saveVocabStore(dataDir: string, store: VocabStore): void {
  const filePath = vocabFilePath(dataDir);
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmpPath, filePath);
}

/**
 * Extract a single localized correction between ASR output (`before`) and user-edited text (`after`).
 * Expands ASCII edits to whole-word boundaries (so "Cloud Code" -> "Claude Code" captures the full token),
 * and rejects broad sentence rewrites or pure punctuation tweaks.
 */
export function extractMinimalCorrection(beforeRaw: string, afterRaw: string): ExtractedCorrection | null {
  const before = beforeRaw.trim();
  const after = afterRaw.trim();
  if (!before || !after || before === after) return null;
  if (before.length < 3) return null;

  let start = 0;
  const minLen = Math.min(before.length, after.length);
  while (start < minLen && before[start] === after[start]) start += 1;

  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }

  // Expand to full ASCII word boundaries so partial-word diffs ("o" -> "au") become ("Cloud" -> "Claude").
  while (start > 0 && ASCII_WORD.test(before[start - 1]!) && ASCII_WORD.test(after[start - 1]!)) {
    start -= 1;
  }
  while (
    endBefore < before.length &&
    endAfter < after.length &&
    ASCII_WORD.test(before[endBefore]!) &&
    ASCII_WORD.test(after[endAfter]!)
  ) {
    endBefore += 1;
    endAfter += 1;
  }

  // If the edited span sits adjacent to an ASCII companion token (e.g. "Cloud Code" -> "Claude Code"),
  // include one adjacent ASCII word when it forms a short compound phrase (<= 16 chars).
  const expandCompound = () => {
    const nextMatchBefore = /^(\s+[A-Za-z0-9._-]{2,10})\b/.exec(before.slice(endBefore));
    const nextMatchAfter = /^(\s+[A-Za-z0-9._-]{2,10})\b/.exec(after.slice(endAfter));
    if (
      nextMatchBefore &&
      nextMatchAfter &&
      nextMatchBefore[1] === nextMatchAfter[1] &&
      HAS_ASCII_LETTER.test(after.slice(start, endAfter)) &&
      endAfter - start + nextMatchAfter[1].length <= 16
    ) {
      endBefore += nextMatchBefore[1].length;
      endAfter += nextMatchAfter[1].length;
    }
  };
  expandCompound();

  // A 1-char CJK diff inside a word (e.g. "村[里->驴]", "小[七->齐]") must expand by 1 neighboring CJK char
  // so we learn the actual 2-char term ("村里"->"村驴", "小七"->"小齐") instead of corrupting single characters.
  if (
    !HAS_ASCII_LETTER.test(before.slice(start, endBefore)) &&
    !HAS_ASCII_LETTER.test(after.slice(start, endAfter)) &&
    (endBefore - start === 1 || endAfter - start === 1)
  ) {
    if (start > 0 && CJK_CHAR.test(before[start - 1]!) && before[start - 1] === after[start - 1]) {
      start -= 1;
    } else if (
      endBefore < before.length &&
      endAfter < after.length &&
      CJK_CHAR.test(before[endBefore]!) &&
      before[endBefore] === after[endAfter]
    ) {
      endBefore += 1;
      endAfter += 1;
    }
  }

  const from = before.slice(start, endBefore).trim();
  const to = after.slice(start, endAfter).trim();
  if (!from || !to || from === to) return null;
  if (!HAS_ASCII_LETTER.test(to) && to.length < 2) return null;
  if (!HAS_ASCII_LETTER.test(from) && from.length < 2) return null;
  if (from.length > 24 || to.length > 20) return null;
  if (SENTENCE_BREAK.test(from) || SENTENCE_BREAK.test(to)) return null;
  if (PURE_PUNCT.test(from) || PURE_PUNCT.test(to)) return null;

  // Reject pure deletion/addition or broad rewrites: require >= 50% of original sentence (and >= 2 chars) unchanged.
  const unchanged = start + (before.length - endBefore);
  if (unchanged < 2 || unchanged < Math.ceil(before.length * 0.5)) return null;
  // Reject huge length jumps that indicate adding a new clause rather than fixing a misheard term.
  if (to.length > Math.max(from.length * 2 + 4, 12)) return null;

  return { from, to };
}

/** Learn a hotword (and tiered homophone replacement) from a user's manual correction. */
export function learnCorrection(dataDir: string, before: string, after: string): LearnResult {
  const diff = extractMinimalCorrection(before, after);
  if (!diff) return { learned: false };

  const store = loadVocabStore(dataDir);
  const ignoredSet = new Set(store.ignored.map((w) => w.toLowerCase()));
  if (ignoredSet.has(diff.to.toLowerCase())) return { learned: false };

  const alreadyKnownHotword =
    store.hotwords.some((w) => w.toLowerCase() === diff.to.toLowerCase()) ||
    DEFAULT_HOTWORDS.some((w) => w.toLowerCase() === diff.to.toLowerCase());
  const nextHotwords = [diff.to, ...store.hotwords.filter((w) => w.toLowerCase() !== diff.to.toLowerCase())].slice(
    0,
    MAX_LEARNED_HOTWORDS,
  );
  store.hotwords = nextHotwords;

  let promotedReplacement = false;
  // Promote to hard replacement immediately if:
  // 1) Latin/mixed or 3+ char error, OR
  // 2) `to` was ALREADY a known hotword (proving soft hotword boosting wasn't strong enough against this homophone).
  const isSafeImmediate =
    HAS_ASCII_LETTER.test(diff.from) ||
    HAS_ASCII_LETTER.test(diff.to) ||
    diff.from.length >= 3 ||
    alreadyKnownHotword;

  if (isSafeImmediate) {
    if (store.replacements[diff.from] !== diff.to) {
      store.replacements[diff.from] = diff.to;
      promotedReplacement = true;
    }
    delete store.candidates[diff.from];
  } else {
    const prev = store.candidates[diff.from];
    const nextCount = prev && prev.to === diff.to ? prev.count + 1 : 1;
    if (nextCount >= 2) {
      store.replacements[diff.from] = diff.to;
      delete store.candidates[diff.from];
      promotedReplacement = true;
    } else {
      store.candidates[diff.from] = { to: diff.to, count: nextCount, updatedAt: Date.now() };
    }
  }

  // Cap stored replacements and candidates to keep file bounded.
  const repEntries = Object.entries(store.replacements);
  if (repEntries.length > MAX_LEARNED_REPLACEMENTS) {
    store.replacements = Object.fromEntries(repEntries.slice(-MAX_LEARNED_REPLACEMENTS));
  }
  const candEntries = Object.entries(store.candidates);
  if (candEntries.length > MAX_CANDIDATES) {
    candEntries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    store.candidates = Object.fromEntries(candEntries.slice(0, MAX_CANDIDATES));
  }

  saveVocabStore(dataDir, store);
  return {
    learned: !alreadyKnownHotword || promotedReplacement,
    hotword: diff.to,
    from: diff.from,
    promotedReplacement,
  };
}

/** Undo a learned hotword/replacement and add it to the ignore list so it is not re-learned automatically. */
export function undoLearnedCorrection(
  dataDir: string,
  opts: { hotword?: string; from?: string },
): void {
  const store = loadVocabStore(dataDir);
  const hw = opts.hotword?.trim();
  const from = opts.from?.trim();
  const isDefaultHotword =
    !!hw && DEFAULT_HOTWORDS.some((w) => w.toLowerCase() === hw.toLowerCase());
  if (hw) {
    store.hotwords = store.hotwords.filter((w) => w.toLowerCase() !== hw.toLowerCase());
    if (!isDefaultHotword && !store.ignored.some((w) => w.toLowerCase() === hw.toLowerCase())) {
      store.ignored.push(hw);
    }
    if (!from) {
      for (const [k, v] of Object.entries(store.replacements)) {
        if (v.toLowerCase() === hw.toLowerCase()) delete store.replacements[k];
      }
    }
  }
  if (from) {
    delete store.replacements[from];
    delete store.candidates[from];
  }
  saveVocabStore(dataDir, store);
}

/** Merge built-in defaults, learned store, and optional credential-file overrides (capped at 150 hotwords). */
export function resolveEffectiveVocab(
  dataDir: string,
  extraHotwords?: readonly string[],
  extraReplacements?: Record<string, string>,
): { hotwords: string[]; replacements: Record<string, string> } {
  const store = loadVocabStore(dataDir);
  const ignored = new Set(store.ignored.map((w) => w.toLowerCase()));
  const seen = new Set<string>();
  const hotwords: string[] = [];

  // Prioritize user-learned & explicitly configured words first, then built-in defaults.
  for (const list of [store.hotwords, extraHotwords ?? [], DEFAULT_HOTWORDS]) {
    for (const raw of list) {
      const w = raw.trim();
      if (!w) continue;
      const key = w.toLowerCase();
      if (seen.has(key) || ignored.has(key)) continue;
      seen.add(key);
      hotwords.push(w);
      if (hotwords.length >= MAX_LEARNED_HOTWORDS) break;
    }
    if (hotwords.length >= MAX_LEARNED_HOTWORDS) break;
  }

  const replacements: Record<string, string> = {
    ...store.replacements,
    ...extraReplacements,
  };
  return { hotwords, replacements };
}

/** Apply built-in regex replacements and learned exact replacements without altering normal prose. */
export function applySpeechReplacements(
  text: string,
  extra?: Record<string, string>,
): string {
  let out = text;
  for (const [pattern, replacement] of DEFAULT_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  if (extra) {
    // Longer keys first so compound phrases beat sub-words.
    const entries = Object.entries(extra).sort((a, b) => b[0].length - a[0].length);
    for (const [from, to] of entries) {
      if (!from || !to) continue;
      if (HAS_ASCII_LETTER.test(from)) {
        const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        out = out.replace(new RegExp(`\\b${escaped}\\b`, "gi"), to);
      } else {
        out = out.split(from).join(to);
      }
    }
  }
  return out;
}
