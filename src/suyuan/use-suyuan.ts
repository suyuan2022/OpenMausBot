// suyuan fork: the one hook src/App.tsx's shell calls, so thin-fork features plug into one place.
import { useEffect, useLayoutEffect, useRef } from "react";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useRoomPanel } from "@/lib/room-panel";
import { useShowThreads } from "@/lib/thread-preferences";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { useInboxPanel } from "@/state/inbox";
import type { Action, AppState } from "@/state/store";
import { noteQuietMode } from "./boot-snapshot";
import { chatAlone } from "./chat-alone";
import { keepHome } from "./home-cache";
import { notePhoneHome } from "./hero-pins";
import { noteHomes, noteThreadsShown, oneConversation } from "./home";
import { inboxCatchUpKey, useInboxCatchUp } from "./inbox-unread";
import { useInboxVisibleSeen } from "./inbox-seen";
import { installInboxSwipe } from "./inbox-swipe";
import { liftFrame, noteApp, noteAppGone } from "./last-frame";
import { useLeanTasks } from "./lean-tasks";
import { openAtLatest, shownChat } from "./open-at-latest";
import { noteAdvancedMode, noteShowToolCalls, noteUnreadLine } from "./quiet-english";
import "./chat-wrap.css";
import "./keyboard-fit.css";
import { installKeyboardFit } from "./keyboard-fit";
import "./no-clutter.css";
import "./no-zoom.css";
import { installNoZoom } from "./no-zoom";
import "./phone-code.css";
import "./phone-tables.css";
import "./quiet-rows.css";
import "./quiet-status.css";
import { installPreviewZoom } from "./preview-zoom";
import "./skill-burger.css";
import "./smooth-scroll.css";
import { installSteadyImages } from "./steady-images";
import "./steady-tables.css";
import { hideBackButton, installSwipeBack } from "./swipe-back";
import { installTablePlate } from "./table-plate";
import { installTileMenu } from "./tile-menu";
import { useWebPush } from "./use-web-push";
import "./wide-replies.css";

/** Long enough for the live chat to lay out and scroll before the frozen copy over it goes (./last-frame.ts). */
const SETTLE_MS = 150;
/** The list of bots is kept this long after it last changed (./home-cache.ts): a reply still arriving changes it many times a second. */
const KEEP_HOME_MS = 1_500;

export function useSuyuan(state: AppState, dispatch: (action: Action) => void): void {
  // During render, not in an effect: the sidebar, menus and chat render right after and read it (./home.ts).
  noteThreadsShown(useShowThreads());
  noteHomes(state.bots);
  notePhoneHome(useMediaQuery(PHONE_LAYOUT, false));
  const shown = shownChat(state);
  openAtLatest(shown);
  noteUnreadLine(state.unreadDivider?.messageId ?? null);
  noteShowToolCalls(showToolCallsEnabled(state.config));
  noteAdvancedMode(useAdvancedMode());
  // Known once the settings have loaded; the next start asks for its first list this way (./boot-snapshot.ts).
  if (state.config) noteQuietMode(oneConversation() && !showToolCallsEnabled(state.config));
  useLeanTasks(state, dispatch);
  useWebPush(state, dispatch);
  const loaded = state.hydrated === true;
  useInboxCatchUp(inboxCatchUpKey(state), loaded);
  const inboxOpen = useInboxPanel().open;
  const backLabel = t("app.openBotList");
  useInboxVisibleSeen(state, { inboxOpen, backLabel });
  const alone = chatAlone(state, { inboxOpen, roomOpen: useRoomPanel() !== null });
  // A layout effect runs inside React's commit, before the cover's watcher hears that #root changed.
  const thread = shown?.threadId ?? null;
  useLayoutEffect(() => noteApp(loaded, alone, thread), [loaded, alone, thread]);
  useLayoutEffect(() => noteAppGone, []);
  useEffect(() => {
    if (!loaded) return;
    const timer = setTimeout(liftFrame, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [loaded]);
  // The phone's list of bots as it is now, for the next start: a moment after it changes, and as the app goes out of sight.
  const latest = useRef(state);
  latest.current = state;
  useEffect(() => {
    if (!loaded) return;
    const timer = setTimeout(() => keepHome(latest.current), KEEP_HOME_MS);
    return () => clearTimeout(timer);
  }, [loaded, state.bots, state.groups, state.sections, state.config?.profile]);
  useEffect(() => {
    const keep = () => { if (document.visibilityState === "hidden") keepHome(latest.current); };
    const leave = () => keepHome(latest.current);
    document.addEventListener("visibilitychange", keep);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", keep);
      window.removeEventListener("pagehide", leave);
    };
  }, []);
  useEffect(() => installSwipeBack(), []);
  useEffect(() => installInboxSwipe(), []);
  useEffect(() => installNoZoom(), []);
  useEffect(() => installKeyboardFit(), []);
  useEffect(() => installPreviewZoom(), []);
  useEffect(() => installTablePlate(), []);
  useEffect(() => installTileMenu(), []);
  useEffect(() => installSteadyImages(), []);
  useEffect(() => hideBackButton(backLabel), [backLabel]);
}
