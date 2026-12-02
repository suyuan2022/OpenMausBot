// suyuan fork (FORK.md): when a 1:1 bot's engine cannot steer mid-turn (e.g. Antigravity ACP),
// sending a message while it is replying defaults to "restart" (stop current turn & send now)
// instead of landing in the queue bar and waiting for a manual "停止并发送" click.
import {
  DEFAULT_FOLLOW_UP,
  followUpChoices,
  resolveFollowUp,
  type FollowUp,
  type FollowUpDefault,
} from "../../shared/follow-up";

export function resolveSuyuanFollowUp(input: {
  running: boolean;
  /** Ctrl/⌘ held with the send key, or with the click. */
  alternate: boolean;
  preferred?: FollowUpDefault;
  canSteer: boolean;
}): FollowUp | null {
  if (!input.running) return null;
  if (input.canSteer) return resolveFollowUp(input);
  const preferred = input.preferred ?? DEFAULT_FOLLOW_UP;
  if (preferred === "queue") return input.alternate ? "restart" : "queue";
  return input.alternate ? "queue" : "restart";
}

export function suyuanFollowUpChoices(preferred: FollowUpDefault, canSteer: boolean): FollowUp[] {
  if (canSteer) return followUpChoices(preferred, canSteer);
  return preferred === "queue" ? ["queue", "restart"] : ["restart", "queue"];
}
