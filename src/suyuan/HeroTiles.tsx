// suyuan fork: the Chief's hero on a phone once the person pinned bots: the Chief and those bots side by side as the
// desk's tiles (hero-pins.ts), the Chief first with its crown. A long press on a tile opens its menu (tile-menu.ts).
import { useEffect, useMemo, useState } from "react";

import { botRowProps, type MenuState } from "@/components/Sidebar";
import { SidebarTileGrid } from "@/components/SidebarTiles";
import { useSidebarDensity } from "@/lib/sidebar-preferences";
import { sameFields, sameItems, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { AppState, Bot } from "@/state/store";

import { onRenameAsked } from "./hero-pins";
import "./phone-tiles.css";

type HeroTilesState = Pick<
  AppState,
  "activeView" | "selectedId" | "revealThread" | "deletingBots" | "mascotMotion" | "pendingQueued" | "routineRuns" | "instances" | "liveCall" | "config" | "newChat"
>;

const NO_DELETING: AppState["deletingBots"] = {};
const NO_QUEUED: AppState["pendingQueued"] = {};
const NO_RUNS: AppState["routineRuns"] = [];

function sameHeroTilesState(a: HeroTilesState, b: HeroTilesState): boolean {
  return (
    a.activeView === b.activeView &&
    a.selectedId === b.selectedId &&
    a.revealThread === b.revealThread &&
    a.mascotMotion === b.mascotMotion &&
    a.instances === b.instances &&
    a.liveCall === b.liveCall &&
    a.config === b.config &&
    a.newChat === b.newChat &&
    sameFields(a.deletingBots, b.deletingBots) &&
    sameFields(a.pendingQueued, b.pendingQueued) &&
    sameItems(a.routineRuns, b.routineRuns)
  );
}

export function HeroTiles({ chief, pins, onMenu }: { chief: Bot; pins: readonly Bot[]; onMenu: (menu: MenuState) => void }) {
  const dispatch = useStoreDispatch();
  const { tileIds, tileThreadIds } = useMemo(() => {
    const bots = [chief, ...pins];
    const ids = new Set<string>();
    const threads = new Set<string>();
    for (const bot of bots) {
      ids.add(bot.id);
      threads.add(bot.threadId);
      for (const task of bot.tasks ?? []) threads.add(task.threadId);
    }
    return { tileIds: ids, tileThreadIds: threads };
  }, [chief, pins]);
  const state = useStoreSelector<HeroTilesState>((s) => {
    const tileSelected = s.activeView === "chat" && tileIds.has(s.selectedId);
    let deletingBots: AppState["deletingBots"] = NO_DELETING;
    for (const id of tileIds) {
      if (s.deletingBots[id] === true) {
        if (deletingBots === NO_DELETING) deletingBots = {};
        deletingBots[id] = true;
      }
    }
    let pendingQueued: AppState["pendingQueued"] = NO_QUEUED;
    for (const threadId of tileThreadIds) {
      const entries = s.pendingQueued[threadId];
      if (!entries?.length) continue;
      if (pendingQueued === NO_QUEUED) pendingQueued = {};
      pendingQueued[threadId] = entries;
    }
    let routineRuns: AppState["routineRuns"] = NO_RUNS;
    if (s.routineRuns.length) {
      const matched = s.routineRuns.filter((run) => tileIds.has(run.botId) || (run.threadId !== undefined && tileThreadIds.has(run.threadId)));
      if (matched.length) routineRuns = matched;
    }
    return {
      activeView: tileSelected ? "chat" : "team-map",
      selectedId: tileSelected ? s.selectedId : "",
      revealThread: s.revealThread && tileThreadIds.has(s.revealThread.threadId) ? s.revealThread : null,
      deletingBots,
      mascotMotion: tileSelected && s.mascotMotion && s.mascotMotion.botId === s.selectedId ? s.mascotMotion : null,
      pendingQueued,
      routineRuns,
      instances: s.instances,
      liveCall: s.liveCall && tileIds.has(s.liveCall.botId) ? s.liveCall : null,
      config: s.config,
      newChat: s.newChat && tileIds.has(s.newChat.botId) ? s.newChat : null,
    };
  }, sameHeroTilesState);
  const density = useSidebarDensity();
  const [rename, setRename] = useState<{ botId: string; nonce: number } | null>(null);
  useEffect(() => onRenameAsked((botId) => setRename((current) => ({ botId, nonce: (current?.nonce ?? 0) + 1 }))), []);
  const row = (bot: Bot) => botRowProps(state, dispatch, bot, { density, query: "", onMenu, renameRequest: rename?.botId === bot.id ? rename.nonce : 0 });
  // data-sidebar-hero, as upstream's hero carries it: the phone's list closes on a tap of the bot already open too
  // (Sidebar.tsx's onClick).
  return <div data-suyuan-hero-tiles="" data-sidebar-hero={chief.id}><SidebarTileGrid primary={chief} pinned={[...pins]} row={row} /></div>;
}
