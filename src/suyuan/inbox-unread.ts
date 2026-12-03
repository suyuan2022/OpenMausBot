// suyuan fork (FORK.md): the inbox lists what waits on the person and what they have not read. News they have read leaves
// the list, as if marked done: they read it in the inbox, or in the conversation it came from (server/suyuan/inbox-read.ts).
// While the person is reading one line inside the panel, that line stays in the list so stepping to the next still works;
// the moment they step back to the list, any read news leaves immediately.
import { useEffect, useMemo, useRef } from "react";
import type { InboxRow, InboxView } from "../../shared/inbox";
import { listedRows } from "@/components/inbox/inbox-view";
import { refreshInbox, useInboxPanel, useInboxSupport } from "@/state/inbox";

export const INBOX_CHANGED_EVENT = "suyuan:inbox-changed";
const EMPTY_OPENED: ReadonlySet<string> = new Set();

/** What the list shows: every ask, unread news, and the line currently open in the reading view. */
export function unreadRows(view: InboxView | null, openedHere: ReadonlySet<string>): InboxRow[] {
  return listedRows(view).filter((row) => row.tab === "needs-you" || row.unread || openedHere.has(row.id));
}

/** unreadRows for the open panel: keeps only the line currently being read so returning to the list clears read news. */
export function useUnreadRows(view: InboxView | null): InboxRow[] {
  const { reading } = useInboxPanel();
  const openedHere = useMemo(() => (reading ? new Set([reading]) : EMPTY_OPENED), [reading]);
  return unreadRows(view, openedHere);
}

/** Reading a conversation can read lines of the inbox that came from its background runs, which nothing else announces:
 * read the inbox again a moment after the person moves to another conversation or a bot's unread mark changes, and
 * immediately whenever the server broadcasts `inbox.changed` (including from another device). */
const CATCH_UP_MS = 600;

export function inboxCatchUpKey(state: { selectedId?: string | null; bots: ReadonlyArray<{ id: string; threadId?: string; unread?: boolean }> }): string {
  return `${state.selectedId ?? ""}|${state.bots.map((bot) => `${bot.id}:${bot.threadId ?? ""}:${bot.unread ? 1 : 0}`).join(",")}`;
}

export function useInboxCatchUp(key: string, loaded: boolean): void {
  const support = useInboxSupport();
  const asked = loaded && support === "yes";
  const lastKey = useRef<string | null>(null);
  useEffect(() => {
    if (!asked) {
      lastKey.current = null;
      return;
    }
    // Cold start already fetched the inbox once via useInboxLoader; only catch up on subsequent navigation or unread changes.
    if (lastKey.current === null) {
      lastKey.current = key;
      return;
    }
    if (lastKey.current === key) return;
    lastKey.current = key;
    const timer = setTimeout(() => void refreshInbox(), CATCH_UP_MS);
    return () => clearTimeout(timer);
  }, [key, asked]);
  useEffect(() => {
    if (!loaded || support === "no") return;
    const onChanged = () => { void refreshInbox(); };
    window.addEventListener(INBOX_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(INBOX_CHANGED_EVENT, onChanged);
  }, [loaded, support]);
}
