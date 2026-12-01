// suyuan fork: how much of a reply still streaming is drawn. Upstream holds the last word until the space after it, so
// a secret is masked whole or not shown; Chinese has no spaces, so a whole paragraph waited for its end. Here the held
// word is only the run of characters after the last space or Chinese character, which is all a half-typed key can be:
// the shapes shared/redact.ts masks are ASCII, but for a URL's password and PEM private-key blocks, held apart below.

const SPACE = /\s/;
/** Characters a word never runs through, when they are not ASCII: Chinese, Japanese and Korean text, and punctuation
 * and signs (the full-width comma and stop, curly quotes, the long dash, the wave dash, an arrow). */
const ENDS_WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{P}\p{Sm}\p{Sc}]/u;
/** Combining marks and variation selectors stay glued to their base character so glyphs like が or ↔️ never split. */
const CLUSTER_EXT = /[\p{M}\uFE0E\uFE0F]/u;
/** From `://`: `scheme://user:`, the password after it, and the `@` that ends it when it has arrived. The same
 * characters as URL_USERINFO in shared/redact.ts, which masks the password once the `@` is there. */
const URL_USERINFO = /^(:\/\/[^\s/:@'"]+:)[^\s/@'"«»]*(@?)/;
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

function prevCodePointStart(text: string, end: number): number {
  const low = text.charCodeAt(end - 1);
  const pair = low >= 0xdc00 && low <= 0xdfff && end > 1 && text.charCodeAt(end - 2) >= 0xd800 && text.charCodeAt(end - 2) <= 0xdbff;
  return end - (pair ? 2 : 1);
}

function afterLastWordEnd(text: string): number {
  for (let end = text.length; end > 0;) {
    const clusterEnd = end;
    let start = prevCodePointStart(text, end);
    let char = text.slice(start, end);
    while (start > 0 && CLUSTER_EXT.test(char)) {
      end = start;
      start = prevCodePointStart(text, end);
      char = text.slice(start, end);
    }
    const code = char.charCodeAt(0);
    if (SPACE.test(char) || (code > 0x7f && ENDS_WORD.test(char))) return clusterEnd;
    end = start;
  }
  return 0;
}

/** Security invariant: a URL's password may hold any character, Chinese too, so the word rule alone would draw it. It
 * is drawn only with the `@` that gets it masked: until `cut` passes that `@`, the text stops where the password
 * starts. Only the last run without a space can hold such a URL; `text.length` when none does. */
function urlPasswordHeldFrom(text: string, cut: number): number {
  let url = text.lastIndexOf("://");
  if (url < 0) return text.length;
  let run = text.length;
  while (run > 0 && !SPACE.test(text[run - 1]!)) run -= 1;
  let held = text.length;
  for (; url >= run; url = url > 0 ? text.lastIndexOf("://", url - 1) : -1) {
    const userinfo = URL_USERINFO.exec(text.slice(url));
    if (!userinfo) continue;
    const end = url + userinfo[0].length;
    if (userinfo[2] ? end > cut : end === text.length) held = Math.min(held, url + userinfo[1]!.length);
  }
  return held;
}

/** Security invariant: a multi-line PEM private key block is only redacted once its END line is wholly inside the
 * drawn prefix (`cut`), so hold back at BEGIN whenever any BEGIN before `cut` lacks a completed END before `cut`. */
function pemKeyHeldFrom(text: string, cut: number): number {
  const shown = text.slice(0, cut);
  if (!shown.includes("PRIVATE KEY-----")) return text.length;
  PEM_BEGIN.lastIndex = 0;
  let lastBegin = -1;
  let m: RegExpExecArray | null;
  while ((m = PEM_BEGIN.exec(shown)) !== null) lastBegin = m.index;
  if (lastBegin < 0) return text.length;
  PEM_END.lastIndex = lastBegin;
  return PEM_END.exec(shown) ? text.length : lastBegin;
}

/** Where a streaming reply's drawn text ends: after the last space, line break or word-ending character. What follows
 * is a word still arriving (ASCII punctuation is part of it, as upstream has it) and waits. */
export function liveCut(text: string): number {
  const cut = afterLastWordEnd(text);
  return Math.min(cut, urlPasswordHeldFrom(text, cut), pemKeyHeldFrom(text, cut));
}
