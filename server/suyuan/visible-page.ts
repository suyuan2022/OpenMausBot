// suyuan fork: what the page asks for while it shows each bot as one conversation with its tool steps hidden (Simple
// mode), so a cold open and a tap on a bot cost one answer each over the relay.
//
// `minVisible=<n>` on a conversation's page: the newest 200 rows of a research-heavy chat can hold two lines the chat
// draws among 198 tool steps it does not (12-03, shopping). The page then asked for the rows before, two to four times
// in a row, a full round trip each, under "Loading earlier messages…". With `minVisible` the server keeps reading
// back until the answer holds that many rows Simple mode draws (shared/suyuan/quiet-rows.ts, the page's own test), up to
// VISIBLE_SCAN_MAX rows; the hidden steps travel without their output, as in a tail (./slim-tail.ts).
//
// `lean=1` on the list of bots: a bot's threads that are settled (idle, read, asking nothing) are left out, except the
// one it shows and its home. 荔枝 alone carried 220 old scheduled runs, 177 KB of 487 KB. The page reads the rest from
// GET /api/suyuan/bot-tasks once the list is on screen (src/suyuan/lean-tasks.ts).
import { isQuietSimpleRow, type QuietRow } from "../../shared/suyuan/quiet-rows.ts";
import type { MessagePage } from "../routes/threads.ts";
import { slimTailPage } from "./slim-tail.ts";

/** The most rows Simple mode draws that a client may ask one answer to hold. */
export const MIN_VISIBLE_MAX = 60;
/** The most rows one answer reads, however few of them are drawn: five of the server's largest pages. */
export const VISIBLE_SCAN_MAX = 1_000;
const SCAN_STEP = 200;

/** `minVisible` as asked: undefined when absent or unusable (the page is then answered as upstream answers it). */
export function minVisibleParam(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const asked = Number(raw);
  return Number.isInteger(asked) && asked > 0 ? Math.min(asked, MIN_VISIBLE_MAX) : undefined;
}

const hidden = (row: MessagePage["messages"][number]) => isQuietSimpleRow(row as QuietRow, false);

/** How many of the rows Simple mode draws. */
export function shownRows(messages: MessagePage["messages"]): number {
  let shown = 0;
  for (const row of messages) if (!hidden(row)) shown += 1;
  return shown;
}

/**
 * `page` with the rows before it read in until it holds `minVisible` rows Simple mode draws, the conversation runs out,
 * or VISIBLE_SCAN_MAX rows are held. Rows stay in order and whole, `hasMore` is the oldest page's, the leaf the newest
 * page's; only a hidden plain tool step loses its output. `page` itself when `minVisible` is undefined.
 */
export function fillVisible<P extends MessagePage>(page: P, minVisible: number | undefined, before: (id: string, limit: number) => MessagePage | null): P {
  if (minVisible === undefined) return page;
  let messages = page.messages, hasMore = page.hasMore, shown = shownRows(messages);
  while (shown < minVisible && hasMore && messages.length > 0 && messages.length < VISIBLE_SCAN_MAX) {
    const first = (messages[0] as { id?: unknown }).id;
    const older = typeof first === "string" ? before(first, Math.min(SCAN_STEP, VISIBLE_SCAN_MAX - messages.length)) : null;
    if (!older || older.messages.length === 0) break;
    messages = [...older.messages, ...messages];
    hasMore = older.hasMore;
    shown += shownRows(older.messages);
  }
  return slimTailPage(messages === page.messages ? page : { ...page, messages, hasMore }, hidden);
}

type LeanTask = { threadId: string; busy?: boolean; activity?: string; unread?: boolean; openAsks?: number; waitingForTeammates?: boolean; snoozedUntil?: number };
type LeanBot = { threadId?: unknown; mainThreadId?: unknown; tasks?: readonly LeanTask[] };

/** A thread nothing on the list of bots reads: idle, read, asking nothing, waiting on nobody. */
const settled = (task: LeanTask) =>
  !task.busy && (task.activity ?? "idle") === "idle" && !task.unread && !(task.openAsks ?? 0) && !task.waitingForTeammates && task.snoozedUntil === undefined;

/** The bot without its settled threads, keeping the one it shows and its home; the same object when none is left out. */
export function leanBot<B extends LeanBot>(bot: B): B {
  if (!bot.tasks) return bot;
  const tasks = bot.tasks.filter((task) => task.threadId === bot.threadId || task.threadId === bot.mainThreadId || !settled(task));
  return tasks.length === bot.tasks.length ? bot : { ...bot, tasks };
}
