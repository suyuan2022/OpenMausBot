// suyuan fork: the list of bots arrives without each bot's settled threads (`lean=1`, server/suyuan/visible-page.ts:
// old scheduled runs and finished hand-offs, a third of the answer), so the list is on screen sooner. Nothing on the
// list reads those threads, but a tap on an inbox line or a chip opens one by its id, and a thread the app does not
// know says "that conversation is gone". They are read here once the list is on screen, and put back beside the
// threads the app has: a thread it already knows is left as it is, live frames have the newer word on it.
import { useContext, useEffect, useRef, useState } from "react";
import { api } from "@/state/api";
import type { Action, AppState, Bot, BotAnnouncement } from "@/state/store";
import { StoreSourceContext } from "@/state/store-context";
import { quietMode } from "./boot-snapshot";
import { plainStart } from "./phone-home";

type Task = NonNullable<Bot["tasks"]>[number];
/** After the list has landed: the list's own drawing and the selected conversation's page go first. */
const AFTER_LIST_MS = 600;
const RETRY_MS = 5_000;

/** The actions that put `all` threads back on `bots`: one per bot that lacks any, carrying only the ones it lacks. */
export function missingTasks(bots: readonly Bot[], all: Readonly<Record<string, readonly Task[] | undefined>>): Action[] {
  return bots.flatMap((bot): Action[] => {
    const known = new Set((bot.tasks ?? []).map((task) => task.threadId));
    const missing = (all[bot.id] ?? []).filter((task) => !known.has(task.threadId));
    if (missing.length === 0) return [];
    // Without its rows: a bot frame that carries rows replaces a transcript mid-switch (src/state/store.tsx).
    const { messages: _messages, ...rest } = bot;
    const announced: BotAnnouncement = { ...rest, tasks: missing };
    return [{ type: "botPatched", bot: announced, tasksPartial: true }];
  });
}

/** Whether the app asked for the list without settled threads: Simple mode, on a start that names no conversation. */
export function leanAsked(): boolean {
  return quietMode() && plainStart();
}

export function useLeanTasks(state: Pick<AppState, "bots" | "hydrated">, dispatch: (action: Action) => void): void {
  const source = useContext(StoreSourceContext);
  /** Each bot's threads once they were whole: fewer than that later means a fresh list left them out again. */
  const whole = useRef(new Map<string, number>());
  const loading = useRef(false);
  const [retry, setRetry] = useState(0);
  const loaded = state.hydrated === true;
  const short = loaded && (whole.current.size === 0 || state.bots.some((bot) => (bot.tasks?.length ?? 0) < (whole.current.get(bot.id) ?? 0)));
  useEffect(() => {
    if (!short || !source || loading.current || !leanAsked()) return;
    const timer = setTimeout(() => {
      loading.current = true;
      void api<{ tasks?: Record<string, Task[]> }>("/api/suyuan/bot-tasks", { background: true }).then(({ tasks }) => {
        if (!tasks) return;
        // Read at the last moment: a frame may have changed a bot since this render.
        for (const action of missingTasks(source.getState().bots, tasks)) dispatch(action);
        whole.current = new Map(source.getState().bots.map((bot) => [bot.id, bot.tasks?.length ?? 0]));
      }, () => { setTimeout(() => setRetry((count) => count + 1), RETRY_MS); }).finally(() => { loading.current = false; });
    }, AFTER_LIST_MS);
    return () => clearTimeout(timer);
  }, [short, source, dispatch, retry]);
}
