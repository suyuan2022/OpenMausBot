// suyuan fork: an unopened conversation's snapshot tail still keeps every row in order so switching into it paginates
// cleanly, while dropping plain tool outputs that nobody sees until they open that conversation and expand the step
// (ToolActivity fetches `/api/threads/:threadId/messages/:messageId/tool` on demand whenever `clipped` is true).
// Structured workflow outputs (Skill Burger step runs and workflow_edit undo tokens) are preserved intact.
import { RUN_STEP_MARK } from "../../shared/skill-burger/layers.ts";
import type { MessagePage } from "../routes/threads.ts";
import type { Message } from "../store.ts";

const WORKFLOW_EDIT_TOOL = /(?:^|__)workflow_edit$/;

function slimTailRow(row: Message | Record<string, unknown>): Message | Record<string, unknown> {
  const message = row as Message;
  const tool = message.tool;
  if (
    !tool ||
    message.kind !== "activity" ||
    message.relay ||
    message.roomRequest ||
    message.comm ||
    message.threadRef ||
    message.dataResult ||
    !tool.output ||
    WORKFLOW_EDIT_TOOL.test(tool.name ?? "") ||
    (typeof tool.input === "string" && tool.input.includes(RUN_STEP_MARK))
  ) {
    return row;
  }
  return { ...message, tool: { ...tool, output: "", clipped: true } };
}

/** With `only`, just the rows it names lose their output (an open conversation's hidden steps, ./visible-page.ts). */
export function slimTailPage<P extends MessagePage>(page: P, only?: (row: MessagePage["messages"][number]) => boolean): P {
  let changed = false;
  const messages = page.messages.map((row) => {
    const slim = only && !only(row) ? row : slimTailRow(row);
    if (slim !== row) changed = true;
    return slim;
  });
  return changed ? { ...page, messages } : page;
}
