// suyuan fork: the rows Simple mode never draws, told the same way by the page (src/suyuan/quiet-english.ts, which
// leaves them out of the chat) and by the server (server/suyuan/visible-page.ts, which reaches back past them so one
// answer fills a screen). One function, so the server never counts a row as shown that the page then leaves out.
import { isStoppedTurnName } from "../client-cancel.ts";
import { failedTurnCause } from "../failed-turn.ts";
import { isPureLeakedSystemHarnessMessage } from "../system-message-guard.ts";

export type QuietRow = {
  role?: string;
  kind?: string;
  text?: string | null;
  reaction?: unknown;
  helperFollowup?: unknown;
  dataResult?: unknown;
  comm?: unknown;
  threadRef?: unknown;
  relay?: unknown;
  checkBack?: unknown;
  tool?: { name: string } | null;
  compaction?: { fresh?: boolean } | null;
  attachments?: readonly unknown[] | null;
};

/** A step that is a status line (a recovery, a notice, a stopped turn): the same three names as `statusActivity` in
 * src/lib/activity-runs.ts, which the server cannot load (it formats text for the page). The suyuan test holds the two
 * together. */
export function isStatusStep(name: string | undefined): boolean {
  return name !== undefined && (name.startsWith("recovery:") || name.startsWith("notice:") || isStoppedTurnName(name));
}

/** Rows that render nothing in Simple mode (or are permanently hidden by no-clutter.css). Keeping hundreds of 0px ghost
 * rows in the transcript array starves useTranscriptViewport's 120/240-row window, causing blank screens and jumps when
 * scrolling past long tool-heavy research turns (12-02 shopping thread: 77.5% hidden rows, up to 170 in a row). */
export function isQuietSimpleRow(message: QuietRow, showToolCalls: boolean): boolean {
  if (message.reaction || message.helperFollowup) return true;
  if (message.kind === "compaction") return !message.compaction?.fresh;
  if (message.kind === "digest") return !showToolCalls;
  if (message.kind === "activity") {
    if (showToolCalls) return false;
    if (message.dataResult || message.comm || message.threadRef || message.relay || message.checkBack) return false;
    if (isStatusStep(message.tool?.name)) return false;
    return !(message.tool && failedTurnCause(message.tool.name) !== null);
  }
  if (message.role !== "user" && message.kind === "text" && !(message.attachments && message.attachments.length > 0)) {
    return isPureLeakedSystemHarnessMessage(message.text);
  }
  return false;
}
