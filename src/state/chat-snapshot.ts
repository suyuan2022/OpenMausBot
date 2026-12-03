import { api, snapshotArrays } from "./api";
import { noteSnapshotTails } from "./held-tails";
import { MESSAGE_PAGE_SIZE, shortHeld } from "./message-history";
import { hydratedSelectedId } from "./snapshot-navigation";
import { listFirst, snapshotPath, takeBootSnapshot, visibleFloor } from "@/suyuan/boot-snapshot"; // suyuan fork
import type { Action, AppState, Bot, Group, Message } from "./store";

/** The fewest rows the first snapshot carries of a conversation nobody has open; the server reaches back further when
 * the sidebar, the unread divider or the team map reads an older line. */
export const SNAPSHOT_TAIL = 20;

type ThreadPage = { messages: Message[]; hasMore?: boolean; activeLeafId?: string | null };
type Hydrate = Extract<Action, { type: "hydrate" }>;
export type ChatSnapshot = { bots: Bot[]; groups?: Group[]; sections?: string[]; computerControl?: Hydrate["computerControl"]; botQueuedMessages?: Hydrate["botQueuedMessages"] };
type Read = <T>(path: string) => Promise<T>;

/**
 * Every bot and room, with one page of the conversations that may open and a tail of the others. The conversation the
 * snapshot will open on (or the one open by the time it lands) gets its whole page before it is applied; when that page
 * cannot be read, the tail is applied and paged back once the snapshot lands.
 */
export async function readChatSnapshot(current: () => Pick<AppState, "selectedId">, resumeId: string | undefined, read: Read = api): Promise<ChatSnapshot> {
  // suyuan fork: the list asked for as the page started is this read's answer; on a phone's list no conversation is open, so none waits for its page.
  const path = snapshotPath(current().selectedId, resumeId), onList = listFirst();
  const snapshot = snapshotArrays(await (takeBootSnapshot<ChatSnapshot>(path, read) ?? read<ChatSnapshot>(path)), "bots");
  const filled = new Set<string>();
  for (;;) {
    const id = hydratedSelectedId(current().selectedId, snapshot.bots, snapshot.groups ?? [], resumeId);
    const botOwner = snapshot.bots.find((bot) => bot.id === id);
    const groupOwner = botOwner ? undefined : snapshot.groups?.find((group) => group.id === id);
    const owner = botOwner ?? groupOwner;
    if (onList || !shortHeld(owner) || filled.has(owner.threadId)) break;
    filled.add(owner.threadId);
    const page = await read<ThreadPage>(`/api/threads/${encodeURIComponent(owner.threadId)}/messages?limit=${MESSAGE_PAGE_SIZE}${visibleFloor()}`).catch(() => null);
    if (!page) break;
    const patch = { messages: page.messages, hasMore: Boolean(page.hasMore), ...(page.activeLeafId !== undefined ? { activeLeafId: page.activeLeafId } : {}) };
    if (botOwner) {
      snapshot.bots = snapshot.bots.map((bot) => bot.id === botOwner.id && bot.threadId === botOwner.threadId ? { ...bot, ...patch } : bot);
    } else if (groupOwner && snapshot.groups) {
      snapshot.groups = snapshot.groups.map((group) => group.id === groupOwner.id && group.threadId === groupOwner.threadId ? { ...group, ...patch } : group);
    }
  }
  noteSnapshotTails([...snapshot.bots, ...(snapshot.groups ?? [])].filter((owner) => shortHeld(owner)));
  return snapshot;
}
