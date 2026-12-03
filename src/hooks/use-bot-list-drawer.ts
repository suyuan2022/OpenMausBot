import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { noteListOpen, opensOnHome } from "@/suyuan/phone-home"; // suyuan fork: a phone opens on the list

export interface DrawerPlace {
  selectedId: string;
  botThread: string | undefined;
  groupThread: string | undefined;
  view: string;
  pluginsOpen: boolean;
  settingsOpen: boolean;
}

// suyuan fork: the Inbox row and the inbox itself keep it open too; a line that opens a conversation closes it by asking (src/suyuan/phone-inbox.ts).
const KEEPS_LIST_OPEN = "[data-team-side], [data-sidebar-inbox], [data-inbox-panel]";

/**
 * The bot list that covers a narrow window. It closes when the person goes somewhere: another chat or page, or a
 * conversation they picked while it was open. A conversation that changes under it by itself (the one the app settles on
 * as it starts, a switch made on another device) leaves it open.
 */
export function useBotListDrawer(place: DrawerPlace) {
  // suyuan fork (src/suyuan/phone-home.ts): on a phone the list is where the app opens, and only the person leaves it.
  const [homeFirst] = useState(opensOnHome);
  const [open, setOpen] = useState(homeFirst);
  noteListOpen(open);
  const acted = useRef(false);
  const show = useCallback(() => { acted.current = false; setOpen(true); }, []);
  const hide = useCallback(() => setOpen(false), []);
  const noteAction = useCallback((event: SyntheticEvent) => {
    if (!(event.target instanceof Element && event.target.closest(KEEPS_LIST_OPEN))) acted.current = true;
  }, []);
  useEffect(() => {
    if (homeFirst && !acted.current) return;
    setOpen(false);
  }, [place.selectedId, place.view, place.pluginsOpen, place.settingsOpen]);
  useEffect(() => {
    if (acted.current) setOpen(false);
  }, [place.botThread, place.groupThread]);
  return { open, show, hide, noteAction };
}
