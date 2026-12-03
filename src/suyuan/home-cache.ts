// suyuan fork: the phone's list of bots (首页) is on screen the moment the app is back, from what the list showed last
// time, and the live list replaces it in place when it arrives. Before, a cold start showed either a frozen picture of
// the last chat for four seconds (./last-frame.ts) or "Connecting to your bots…" until the bots had loaded, 5.5 to 7.5
// seconds over a slow relay (12-03 screen recording).
//
// What is kept, in localStorage: each bot and room as the list draws it (name, avatar, colours, pin, unread, the thread
// it shows and its home), the last two lines of words of each conversation, cut short, and the time of its last row.
// Never a transcript, a tool's input or output, a picture or a file. The stored list is real state, not a picture: the
// same sidebar draws it, it scrolls, and a tap opens the bot. Until the live list arrives a conversation shows only
// those last lines.
//
// Only a signed-in page reads it: src/main.tsx mounts the app after the session answers, and forgets the list when the
// answer is "signed out"; the pairing page forgets it too, and so does the app's shell going away (./last-frame.ts).
import { isReceipt, lastNonReceipt } from "@/lib/receipts";
import { readLastConversation } from "@/lib/last-conversation";
import { hydratedSelectedId, visibleMessages } from "@/state/snapshot-navigation";
import type { AppState, Bot, Group, Message } from "@/state/store";
import { isQuietSimpleRow } from "../../shared/suyuan/quiet-rows";
import { opensOnHome } from "./phone-home";

export const HOME_KEY = "suyuan:home-list";
const VERSION = 1;
/** Counted on the stored JSON: WebKit charges two bytes a character against about 5 MB a site. */
export const HOME_MAX_CHARS = 60_000;
/** Older than this the list would show bots as they were too long ago. */
const MAX_AGE_MS = 7 * 24 * 3600_000;
/** The lines of words kept of a conversation, and how much of each: first the roomier pair, then the tighter one. */
const BUDGETS = [{ rows: 2, chars: 600 }, { rows: 1, chars: 200 }] as const;
/** What a kept line of words carries: who said it and when, nothing that could load or run. */
const LINE_FIELDS = ["id", "at", "role", "kind", "turnId", "turnTerminal", "turnCompletedAt", "turnSucceeded", "from", "sender", "automated"] as const;

type Owner = Pick<Bot, "messages" | "activeLeafId">;
type Task = NonNullable<Bot["tasks"]>[number];

export interface HomeProfile {
  name?: string;
  avatarUrl?: string;
}

export interface HomeList {
  v: number;
  at: number;
  bots: Bot[];
  groups: Group[];
  sections: string[];
  profile?: HomeProfile;
}

function lineOf(message: Message, chars: number): Message {
  const line: Record<string, unknown> = {};
  for (const field of LINE_FIELDS) if (message[field as keyof Message] !== undefined) line[field] = message[field as keyof Message];
  const text = message.text ?? "";
  line.text = text.length > chars ? `${text.slice(0, chars)}…` : text;
  return line as unknown as Message;
}

/** The last lines of words of the branch on screen, and after them the conversation's last row when that is a tool step,
 * as a bare step: the list orders by its time (./list-order.ts). Any other kind of row (a card, a screen) is left out:
 * drawn without what it carries it would be a broken card. */
function lastLines(owner: Owner, budget: { rows: number; chars: number }): Message[] {
  const branch = visibleMessages(owner);
  const words = branch.filter((message) => message.kind === "text" && Boolean(message.text) && !isQuietSimpleRow(message, false));
  const lines = words.slice(-budget.rows).map((message) => lineOf(message, budget.chars));
  const last = lastNonReceipt(branch);
  if (last && !isReceipt(last) && last.kind === "activity" && last.tool && last.at >= (lines.at(-1)?.at ?? 0)) {
    const step = lineOf({ ...last, text: undefined } as Message, 0);
    (step as { tool?: unknown }).tool = { name: last.tool.name, ...(last.tool.ok === undefined ? {} : { ok: last.tool.ok }) };
    lines.push(step);
  }
  return lines;
}

/** A thread the list reads: the one the bot shows, its home, and any that is working, unread or waiting. */
function listed(bot: Pick<Bot, "threadId" | "mainThreadId">, task: Task): boolean {
  return task.threadId === bot.threadId || task.threadId === bot.mainThreadId || Boolean(task.busy) || (task.activity ?? "idle") !== "idle" || Boolean(task.unread) || Boolean(task.openAsks);
}

function keptTask(task: Task): Task {
  const { usage: _usage, ...rest } = task as Task & { usage?: unknown };
  return rest as Task;
}

function keptProfile(profile: { name?: string; avatarUrl?: string } | undefined): HomeProfile | undefined {
  if (!profile) return undefined;
  const out: HomeProfile = {};
  if (typeof profile.name === "string" && profile.name.trim()) out.name = profile.name;
  if (typeof profile.avatarUrl === "string" && profile.avatarUrl.startsWith("/api/attachments/")) out.avatarUrl = profile.avatarUrl;
  return out.name || out.avatarUrl ? out : undefined;
}

/** The list as it is kept: null when even the tighter cut does not fit. */
export function homeList(state: Pick<AppState, "bots" | "groups" | "sections"> & { config?: AppState["config"] }, now: number): string | null {
  const profile = keptProfile(state.config?.profile);
  for (const budget of BUDGETS) {
    const list: HomeList = {
      v: VERSION,
      at: now,
      // The kept rows are not a chain: no leaf, so every one of them is on the branch; nothing more to page in.
      bots: state.bots.map((bot) => ({ ...bot, messages: lastLines(bot, budget), activeLeafId: null, hasMore: false, pinnedMessageId: undefined,
        ...(bot.tasks ? { tasks: bot.tasks.filter((task) => listed(bot, task)).map(keptTask) } : {}) })),
      groups: state.groups.map((group) => ({ ...group, messages: lastLines(group, budget), activeLeafId: null, hasMore: false, pinnedMessageId: undefined })),
      sections: state.sections ?? [],
      ...(profile ? { profile } : {}),
    };
    const text = JSON.stringify(list);
    if (text.length <= HOME_MAX_CHARS) return text;
  }
  return null;
}

const hasShape = (owner: unknown): owner is { id: string; threadId: string; messages: unknown[] } => {
  const one = owner as { id?: unknown; threadId?: unknown; name?: unknown; messages?: unknown } | null;
  return typeof one?.id === "string" && typeof one.threadId === "string" && typeof one.name === "string" && Array.isArray(one.messages);
};

/** The kept list when it can still be shown: this version, recent, every bot and room whole. */
export function usableHome(text: string | null, now: number): HomeList | null {
  if (!text) return null;
  try {
    const list = JSON.parse(text) as Partial<HomeList>;
    if (list.v !== VERSION || typeof list.at !== "number" || now - list.at > MAX_AGE_MS) return null;
    if (!Array.isArray(list.bots) || !Array.isArray(list.groups) || !Array.isArray(list.sections)) return null;
    if (list.bots.length === 0 || ![...list.bots, ...list.groups].every(hasShape)) return null;
    return list as HomeList;
  } catch {
    return null;
  }
}

export function forgetHome(): void {
  try {
    localStorage.removeItem(HOME_KEY);
  } catch {
    // Nothing kept to forget.
  }
}

/** Clears cached images & avatars from Service Worker Cache Storage on sign-out or /pair. */
export function forgetMediaCache(): void {
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: "suyuan-clear-media" });
  } catch {
    // No active worker.
  }
  try {
    void globalThis.caches?.delete("omb-suyuan-media-v1").catch(() => {});
  } catch {
    // Cache storage unavailable.
  }
}

/** Keeps the list as the app has it. Only a loaded list is kept: one still showing last time's would lose a day. */
export function keepHome(state: Pick<AppState, "bots" | "groups" | "sections" | "hydrated"> & { config?: AppState["config"] }): void {
  if (state.hydrated !== true) return;
  try {
    const text = state.bots.length ? homeList(state, Date.now()) : null;
    if (text) localStorage.setItem(HOME_KEY, text);
    else forgetHome();
  } catch {
    // Storage full or off: an older list must not stand in for this one.
    forgetHome();
  }
}

/** Cached owner profile snippet for immediate top-left avatar display before /api/config settles. */
export function keptHomeProfile(): HomeProfile | undefined {
  if (!opensOnHome()) return undefined;
  try {
    const list = usableHome(localStorage.getItem(HOME_KEY), Date.now());
    return keptProfile(list?.profile);
  } catch {
    return undefined;
  }
}

/** The app's first state: on a phone that opens on its list, the list as it was kept, on the conversation it would
 * resume. `hydrated` stays unset, so everything that waits for the live list still waits. */
export function withKeptHome<S extends Pick<AppState, "bots" | "groups" | "sections" | "selectedId">>(state: S): S {
  if (!opensOnHome()) return state;
  let text: string | null = null;
  try {
    text = localStorage.getItem(HOME_KEY);
  } catch {
    return state;
  }
  const list = usableHome(text, Date.now());
  if (!list) return state;
  return { ...state, bots: list.bots, groups: list.groups, sections: list.sections,
    selectedId: hydratedSelectedId(state.selectedId, list.bots, list.groups, readLastConversation() ?? undefined) };
}
