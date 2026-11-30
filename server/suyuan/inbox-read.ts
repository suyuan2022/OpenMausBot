// suyuan fork (FORK.md): what the person has read, said once. A line in the inbox (server/host/place-inbox.ts) that came from
// a background run (work another bot passed on, a thread a bot opened on itself, a scheduled run) is read when the person
// reads the conversation that run reports to: the opener's conversation, up to a home. Upstream marks a line read only when
// its own thread is opened, and in Simple mode the person never opens a background run.
import { homeThread, isHome } from "./home.ts";

interface ReadStore {
  botByThread(threadId: string): { id: string } | null | undefined;
  bot(botId: string): { threadId: string; mainThreadChoice?: string } | null | undefined;
  tasks(botId: string): ReadonlyArray<{ threadId: string; createdAt: number; askedAt?: number; archivedAt?: number; routineRunId?: string; openedBy?: { threadId?: string } }>;
}

/** Runs reach a home in a few steps; a loop in the openers' chain stops here. */
const MAX_STEPS = 8;
const LEGACY_MATCH_WINDOW_MS = 15_000;
const LEGACY_FALLBACK_WINDOW_MS = 5_000;

/** The conversation a background run reports to: the thread that handed it over (the live handoff first, then the bot that
 * opened it), or for a scheduled run its bot's home. Null for a home, and for a thread nobody opened. */
export function reportsTo(store: ReadStore, threadId: string, assigner: (threadId: string) => string | null): string | null {
  const bot = store.botByThread(threadId);
  if (!bot || isHome(store, bot.id, threadId)) return null;
  const task = store.tasks(bot.id).find((one) => one.threadId === threadId);
  if (!task) return null;
  const opener = assigner(threadId) ?? task.openedBy?.threadId;
  if (opener && opener !== threadId) return opener;
  if (!task.routineRunId) return null;
  const owner = store.bot(bot.id);
  return owner ? homeThread(store.tasks(bot.id), owner.threadId, owner.mainThreadChoice) ?? null : null;
}

/** Whether reading `opened` reads a line from `lineThread`: it is that thread, or a run reporting to it, however deep. */
export function readsWith(store: ReadStore, lineThread: string, opened: string, assigner: (threadId: string) => string | null): boolean {
  let at: string | null = lineThread;
  for (let step = 0; at && step <= MAX_STEPS; step++) {
    if (at === opened) return true;
    at = reportsTo(store, at, assigner);
  }
  return false;
}

export interface InboxLineLike {
  id: string;
  kind: "message" | "result" | "notice";
  threadId: string;
  messageId?: string;
  sourceThreadId?: string;
  text: string;
  at: number;
}

export interface ThreadMessageLike {
  id: string;
  role: string;
  kind: string;
  at: number;
  text?: string;
}

export interface VisibleReadInput {
  threadId: string;
  messageIds: ReadonlySet<string>;
  atBottom?: boolean;
}

/** Strips the leading "<routine name>: " prefix a routine notification adds before the reply text. */
function bodySnippet(text: string): string {
  const colon = text.indexOf(": ");
  const body = colon > 0 && colon < 80 ? text.slice(colon + 2) : text;
  return body.replace(/\s+/g, " ").trim().slice(0, 24);
}

/** Resolves the chat message an inbox line corresponds to, including legacy lines stored before `messageId` existed. */
export function resolveLineMessageId(line: InboxLineLike, messages: readonly ThreadMessageLike[]): string | null {
  if (line.kind === "message") return line.id;
  if (line.messageId) return line.messageId;
  const snippet = bodySnippet(line.text);
  let textHit: { id: string; diff: number } | null = null;
  let timeHit: { id: string; diff: number } | null = null;
  for (const msg of messages) {
    if (msg.role !== "bot" || msg.kind !== "text") continue;
    const diff = Math.abs(msg.at - line.at);
    if (diff > LEGACY_MATCH_WINDOW_MS) continue;
    const norm = (msg.text ?? "").replace(/\s+/g, " ").trim();
    if (snippet && norm.includes(snippet) && (!textHit || diff < textHit.diff)) textHit = { id: msg.id, diff };
    if (diff <= LEGACY_FALLBACK_WINDOW_MS && (!timeHit || diff < timeHit.diff)) timeHit = { id: msg.id, diff };
  }
  return textHit?.id ?? timeHit?.id ?? null;
}

/** Whether a line is read when the person has `visible.messageIds` on screen in `visible.threadId`. */
export function lineReadByVisible(
  line: InboxLineLike,
  visible: VisibleReadInput,
  helpers: { messagesFor(threadId: string): readonly ThreadMessageLike[]; readsWith(lineThread: string, opened: string): boolean },
): boolean {
  const targetId = resolveLineMessageId(line, helpers.messagesFor(line.threadId));
  if (targetId && visible.messageIds.has(targetId)) return true;
  if (line.sourceThreadId && line.sourceThreadId === visible.threadId && (visible.atBottom || visible.messageIds.size > 0)) return true;
  if (line.threadId !== visible.threadId && helpers.readsWith(line.threadId, visible.threadId) && (visible.atBottom || visible.messageIds.size > 0)) return true;
  if (line.threadId === visible.threadId && !targetId && visible.atBottom === true) return true;
  return false;
}
