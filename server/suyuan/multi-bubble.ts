// suyuan fork: server-side multi-bubble persistence for assistant text items.
// - Direct 1:1 non-routine threads split explicit `<<<SPLIT>>>` markers into real independent messages.
// - Routine hidden execution threads preserve raw markers so automation-reports.ts splits on main-chat delivery.
// - Group rooms strip markers into paragraph breaks (single message) so roomTurnFolds never collapses bubbles.
import { multiBubblePreviewText, splitMultiBubbleText } from "../../shared/suyuan/multi-bubble.ts";
import type { Message } from "../store.ts";

const MAX_TRACKED_THREADS = 500;
const firstReplyIds = new Map<string, string>();

function rememberReplyFirstMessageId(threadId: string, messageId: string): void {
  firstReplyIds.delete(threadId);
  firstReplyIds.set(threadId, messageId);
  if (firstReplyIds.size > MAX_TRACKED_THREADS) {
    firstReplyIds.delete(firstReplyIds.keys().next().value!);
  }
}

export function takeReplyFirstMessageId(threadId: string): string | undefined {
  const id = firstReplyIds.get(threadId);
  if (id !== undefined) firstReplyIds.delete(threadId);
  return id;
}

export function clearReplyFirstMessageId(threadId: string): void {
  firstReplyIds.delete(threadId);
}

export interface PersistAssistantTextOptions {
  threadId: string;
  text: string;
  turnId: string | undefined;
  itemId?: string;
  allowSplit: boolean;
  preserveMarkers: boolean;
  pushMessage: (m: Omit<Message, "id" | "at">) => Message;
}

export interface PersistAssistantTextResult {
  preview: string;
  firstMessageId?: string;
  messages: Message[];
}

export function persistAssistantText(opts: PersistAssistantTextOptions): PersistAssistantTextResult {
  const { threadId, text, turnId, itemId, allowSplit, preserveMarkers, pushMessage } = opts;
  const itemField = itemId ? { itemId } : {};

  if (preserveMarkers) {
    const posted = pushMessage({ role: "bot", kind: "text", text, turnId, ...itemField });
    rememberReplyFirstMessageId(threadId, posted.id);
    const parts = splitMultiBubbleText(text);
    return {
      preview: parts.length ? multiBubblePreviewText(parts) : text,
      firstMessageId: posted.id,
      messages: [posted],
    };
  }

  const parts = splitMultiBubbleText(text);
  if (parts.length === 0) return { preview: "", messages: [] };

  if (!allowSplit) {
    const joined = parts.length === 1 ? parts[0]! : multiBubblePreviewText(parts);
    const posted = pushMessage({ role: "bot", kind: "text", text: joined, turnId, ...itemField });
    rememberReplyFirstMessageId(threadId, posted.id);
    return { preview: multiBubblePreviewText(parts), firstMessageId: posted.id, messages: [posted] };
  }

  const messages: Message[] = [];
  for (const part of parts) {
    messages.push(pushMessage({ role: "bot", kind: "text", text: part, turnId, ...itemField }));
  }
  const firstMessageId = messages[0]!.id;
  rememberReplyFirstMessageId(threadId, firstMessageId);
  return { preview: multiBubblePreviewText(parts), firstMessageId, messages };
}
