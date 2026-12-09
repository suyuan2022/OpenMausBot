// A bot's automations report into the chat they belong to. A run still works in its own hidden conversation with a
// fresh session; when it ends with something to say, its last reply lands in that chat as one bot message named after
// the automation, and a run with nothing to tell writes nothing. A card a run waits on is copied there, and answering
// the copy answers the run. Nothing is written into a chat while a turn runs or settles in it: a line waits for the
// next flush, which the server runs whenever it releases what was queued behind a turn, ahead of that queue. A routine
// that delivers to the brief posts no line: its answer goes to the brief, which reads it as a small JSON result.
import { liveCardKind } from "../shared/live-approval.ts";
import type { AutomationLine } from "../shared/routine-run.ts";
import { ROUTINE_HANDOFF_WAIT } from "../shared/routines.ts";
import { signInWaits } from "../shared/sign-in-request.ts";
import { intlLocale } from "./language.ts";
import { needsInputQuestion } from "./runtime-coordinator.ts";
import type { RoutineManager, RoutineRun } from "./routines.ts";
import { serverLine } from "./server-lines.ts";
import type { BotRecord, Message, Store } from "./store.ts";
import { hostTimeZone } from "./turn-clock.ts";
import { AUTHORITY, fromNote, routineWho } from "./provenance-label.ts";
import {
  collectRecoverableRoutineTurns, extractTurnReport, findPostedRunFailure, findPostedRunReply,
  hasPostedRunReply, isQuietAutomationReply, runReportFailureKey, runReportReplyKey,
  shouldDeliverAutomationTurn, shouldNotifyAutomationTurn, stripLeadingProgressNote, type TurnAttachment,
} from "./suyuan/automation-report-turns.ts";
import type { AutomationQuietHours } from "./suyuan/automation-quiet-hours.ts";
import { multiBubblePreviewText, splitMultiBubbleText } from "../shared/suyuan/multi-bubble.ts";

const NEEDS_INPUT = /^\s*needs input:\s*/i;

export type RunReply = { quiet: true } | { quiet: false; text: string; question?: string };

/** What a run's last reply says to the person. Its last line being NOTHING NEW (even glued after a progress note) keeps the run quiet. */
export function readRunReply(text: string, attached = false): RunReply {
  if (isQuietAutomationReply(text) || (!text.trim() && !attached)) return { quiet: true };
  const cleaned = stripLeadingProgressNote(text);
  if (!attached && splitMultiBubbleText(cleaned).length === 0) return { quiet: true };
  const lines = cleaned.split(/\r?\n/);
  const question = needsInputQuestion(cleaned);
  if (question === undefined) return { quiet: false, text: cleaned };
  const at = lines.findLastIndex((line) => NEEDS_INPUT.test(line));
  return { quiet: false, text: [...lines.slice(0, at), lines[at]!.replace(NEEDS_INPUT, ""), ...lines.slice(at + 1)].join("\n").trim(), question };
}

/** A run puts its chat under To review only when the person is needed: it failed or was missed, waits on them (not on teammates), or ended on a question. */
export function routineRunNeedsReview(run: Pick<RoutineRun, "status" | "attention" | "output">, reply?: string): boolean {
  if (run.status === "failed" || run.status === "missed") return true;
  if (run.status === "waiting") return run.attention !== ROUTINE_HANDOFF_WAIT;
  return run.status === "completed" && needsInputQuestion(reply ?? run.output ?? "") !== undefined;
}

function inHostZone(at: number, locale: string, options: Intl.DateTimeFormatOptions): string {
  const format = (timeZone: string) => new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(at);
  try { return format(hostTimeZone()); } catch { return format("UTC"); }
}

const localTime = (at: number) =>
  inHostZone(at, "en-CA", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).replace(",", "");

// ICU 72+ puts a narrow no-break space (U+202F) before AM/PM.
const clockTime = (at: number, language?: string) =>
  inHostZone(at, intlLocale(language), { hour: "numeric", minute: "2-digit", timeZoneName: "short" }).replace(/\s/g, " ");

/** The line a run with nothing new posts when the automation's line before it in the chat said a run failed, in the
 * language of the chat's person. */
export function recoveredText(name: string, at: number, language?: string): string {
  return serverLine(language, "server.runs.recovered", { name, time: clockTime(at, language) });
}

/** How the chat's own session reads an automation's line: as its own report, named and dated. */
export function automationContextText(line: AutomationLine, at: number, text: string): string {
  const what = line.partial ? "was partly done" : line.failed ? "could not finish" : line.needsYou ? "asked" : line.recovered ? "recovered" : "reported";
  return `${fromNote(routineWho(line.name), `run, ${what} at ${localTime(at)}`, AUTHORITY.info)}\n${text}`;
}

/** A sign-in, connection or credential card still waiting on the person, in plain words in their language; null once
 * it is settled. */
export function waitingCardText(message: Pick<Message, "kind" | "signIn" | "connector" | "secret">, language?: string): string | null {
  const { signIn, connector, secret } = message;
  if (message.kind === "signin" && signIn && signInWaits(signIn) && !signIn.resumed && !signIn.stopped) {
    const reason = signIn.reason?.trim();
    return reason ? serverLine(language, "server.connect.signInWhy", { site: signIn.site, reason: /[.!?]$/.test(reason) ? reason : `${reason}.` })
      : serverLine(language, "server.connect.signIn", { site: signIn.site });
  }
  if (message.kind === "connector" && connector && connector.status !== "connected" && !connector.dismissed && !connector.resumed && !connector.stopped) {
    return serverLine(language, "server.connect.app", { app: connector.label });
  }
  if (message.kind === "secret" && secret && !secret.provided && !secret.dismissed && !secret.superseded && !secret.resumed && !secret.stopped) {
    return serverLine(language, "server.connect.secret", { label: secret.label });
  }
  return null;
}

/** The newest run's lines of each automation: whatever else is dropped for room, the chat's session always gets these. */
export function newestAutomationLines(messages: readonly Pick<Message, "id" | "automation">[]): Set<string> {
  const newestRun = new Map<string, string>();
  for (const message of messages) if (message.automation) newestRun.set(message.automation.routineId, message.automation.runId);
  const kept = new Set<string>();
  for (const message of messages) {
    if (message.automation && newestRun.get(message.automation.routineId) === message.automation.runId) kept.add(message.id);
  }
  return kept;
}

const settledQuestion = (message: Message) => {
  const card = message.card;
  return message.kind === "options" && !message.automation && card?.requestType === "question"
    && card.requestId && !liveCardKind(card) ? card : undefined;
};

type Waiting =
  /** `messageId`: the line the run's reply is read from; null when its last turn said and sent nothing, absent when it is
   * unknown (a report still waiting after a restart). */
  | { kind: "reply"; run: RoutineRun; turnId?: string; messageId?: string | null; attachments?: TurnAttachment[]; intermediate?: boolean }
  | { kind: "failure"; run: RoutineRun; detail: string }
  | { kind: "card"; run: RoutineRun; threadId: string; messageId: string };

export interface AutomationReportDeps {
  store: Pick<Store, "activePath" | "appendMessage" | "bot" | "botByThread" | "messagesFor" | "onChange" | "patchMessage" | "patchTask" | "taskByThread">;
  routines(): Pick<RoutineManager, "listRuns" | "noteReport" | "runForThread"> | null;
  /** A turn runs or settles in this conversation. */
  busy(botId: string, threadId: string): boolean;
  /** After a line this conversation's session did not write: it reaches the next turn. The chat is marked unread here. */
  wrote(bot: BotRecord, threadId: string): void;
  notify(kind: "done" | "question", bot: BotRecord, threadId: string, detail: string, meta?: { messageId?: string; routineId?: string; executionThreadId?: string }): void;
  /** A run that delivers to the brief completed: its answer is the brief's to read. */
  brief?(run: RoutineRun, turnId?: string): void;
  /** The language a line in this conversation is written in (server/server-lines.ts); absent, English. */
  threadLanguage?(threadId: string): string | undefined;
  /** A line the app adds under a run's reply or its failure line, in the language of the chat it reports to, taken once
   * (host/refused-lending.ts, host/no-terminal.ts): it is said even when the bot's reply is quiet. */
  notes?: { has(runId: string): boolean; take(runId: string, language: string | undefined): string | null };
  /** suyuan fork: holds automated routine deliveries during quiet hours until the window ends. */
  quietHours?: AutomationQuietHours;
}

/** The reply with the app's own line under it, apart from the bot's words. */
const withNote = (reply: RunReply, note: string | null): RunReply =>
  !note ? reply : reply.quiet ? { quiet: false, text: note } : { ...reply, text: `${reply.text}\n\n${note}` };

export function createAutomationReports(deps: AutomationReportDeps) {
  const { store } = deps;
  const waiting = new Map<string, Waiting>();
  let resumed = false;
  let flushing = false;

  const destination = (run: RoutineRun): { bot: BotRecord; threadId: string } | null => {
    const bot = run.resultsThreadId && run.resultsThreadId !== run.threadId ? store.bot(run.botId) : undefined;
    const task = bot && !bot.hidden ? store.taskByThread(bot.id, run.resultsThreadId!) : undefined;
    return bot && task && !task.routineRunId ? { bot, threadId: task.threadId } : null;
  };

  const lineOf = (run: RoutineRun, extra: Pick<AutomationLine, "needsYou" | "failed" | "partial" | "recovered" | "copyOf" | "turnId" | "continued">): AutomationLine => ({
    routineId: run.routineId, runId: run.id, name: run.routineName, trigger: run.eventSource ?? run.triggerSource ?? (run.manual ? "manual" : "schedule"),
    executionThreadId: run.threadId!, scheduledFor: run.scheduledFor, ...extra,
  });

  const hasQueuedReply = (runId: string, excludeKey?: string): boolean => {
    for (const [key, entry] of waiting) {
      if (key !== excludeKey && entry.kind === "reply" && entry.run.id === runId) return true;
    }
    return false;
  };

  /** The automation's line before this run's in the chat, written or still waiting ahead of it, says a run failed. */
  const lastSaidFailed = (run: RoutineRun, threadId: string, currentKey: string): boolean => {
    let queued: Waiting | undefined;
    for (const [key, line] of waiting) {
      if (key === currentKey) break;
      if (line.kind !== "card" && line.run.routineId === run.routineId && destination(line.run)?.threadId === threadId) queued = line;
    }
    if (queued) return queued.kind === "failure";
    const newest = store.messagesFor(threadId).findLast((message) => message.automation?.routineId === run.routineId && !message.automation.copyOf);
    return newest?.automation?.failed === true;
  };

  const copyOf = (run: RoutineRun, threadId: string, originalId: string) =>
    store.messagesFor(threadId).find((message) => message.automation?.runId === run.id && message.automation.copyOf === originalId);

  const settleQuestionCopy = (threadId: string, executionThreadId: string, copy: Message, card: NonNullable<Message["card"]>) => {
    const line = copy.automation;
    if (line?.executionThreadId !== executionThreadId || copy.kind !== "options"
        || copy.card?.requestType !== "question" || copy.card.requestId !== card.requestId) return;
    if (!line.needsYou && JSON.stringify(copy.card) === JSON.stringify(card)) return;
    const { needsYou: _settled, ...automation } = line;
    store.patchMessage(threadId, copy.id, { card: { ...card }, automation });
  };

  const reconcileQuestionCopies = (runs: RoutineRun[]) => {
    const runsById = new Map<string, RoutineRun>();
    const resultsThreads = new Set<string>();
    for (const run of runs) {
      if (run.target !== "bot" || !run.threadId || !store.taskByThread(run.botId, run.threadId)) continue;
      const target = destination(run);
      if (!target) continue;
      runsById.set(run.id, run);
      resultsThreads.add(target.threadId);
    }
    for (const threadId of resultsThreads) {
      for (const copy of store.messagesFor(threadId)) {
        const line = copy.automation;
        if (!line?.needsYou || !line.copyOf || copy.kind !== "options" || copy.card?.requestType !== "question") continue;
        const run = runsById.get(line.runId);
        if (!run?.threadId || run.resultsThreadId !== threadId || run.threadId !== line.executionThreadId) continue;
        const original = store.messagesFor(run.threadId).find((message) => message.id === line.copyOf);
        const card = original && settledQuestion(original);
        if (card) settleQuestionCopy(threadId, run.threadId, copy, card);
      }
    }
  };

  /** An option card is copied whole and answered through its request; any other card the run waits on is named. */
  const writeCopy = (line: Extract<Waiting, { kind: "card" }>, target: { bot: BotRecord; threadId: string }) => {
    const original = store.messagesFor(line.threadId).find((message) => message.id === line.messageId);
    const named = original ? waitingCardText(original, deps.threadLanguage?.(target.threadId)) : null;
    if (!original || (!named && !liveCardKind(original.card))) return;
    const automation = lineOf(line.run, { needsYou: true, copyOf: original.id });
    store.appendMessage(target.threadId, named ? { role: "bot", kind: "text", text: named, automation } : { role: "bot", kind: "options", card: { ...original.card! }, automation });
    if (named) deps.wrote(target.bot, target.threadId);
    store.patchTask(target.bot.id, target.threadId, { unread: true });
  };

  /** False while the chat it goes to is busy. */
  const write = (key: string, line: Waiting): boolean => {
    const { run } = line;
    const target = destination(run);
    if (!target) {
      if (line.kind !== "card" && !(line.kind === "reply" && line.intermediate)) deps.routines()?.noteReport(run.id, undefined);
      return true;
    }
    if (deps.busy(target.bot.id, target.threadId)) return false;
    if (deps.quietHours?.shouldHold(run)) {
      deps.quietHours.scheduleFlush(flush);
      return false;
    }
    if (line.kind === "card") {
      writeCopy(line, target);
      return true;
    }
    const targetMessages = store.messagesFor(target.threadId);
    const language = deps.threadLanguage?.(target.threadId);
    if (line.kind === "failure") {
      const written = findPostedRunFailure(targetMessages, run.id);
      if (written) {
        deps.routines()?.noteReport(run.id, { state: "posted", threadId: target.threadId, messageId: written.id });
        return true;
      }
      const note = deps.notes?.take(run.id, language) ?? null;
      const said = withNote({
        quiet: false,
        text: line.detail ? serverLine(language, run.partial ? "server.runs.partlyDoneWhy" : "server.runs.didNotFinishWhy", { detail: line.detail }) : serverLine(language, "server.runs.didNotFinish"),
      }, note);
      const posted = store.appendMessage(target.threadId, {
        role: "bot", kind: "text", text: said.quiet ? "" : said.text,
        automation: lineOf(run, { failed: true, ...(run.partial ? { partial: true as const } : {}) }),
      });
      deps.routines()?.noteReport(run.id, { state: "posted", threadId: target.threadId, messageId: posted.id });
      deps.wrote(target.bot, target.threadId);
      store.patchTask(target.bot.id, target.threadId, { unread: true });
      return true;
    }

    const extracted = line.messageId === null
      ? { source: undefined, attachments: line.attachments ?? [] }
      : extractTurnReport(run.threadId ? store.activePath(run.threadId) : [], line.turnId, line.messageId);
    const source = extracted.source;
    const attachments = line.attachments ?? extracted.attachments;
    const turnKey = line.turnId ?? source?.id;
    const written = findPostedRunReply(targetMessages, run.id, turnKey);
    if (written) {
      deps.routines()?.noteReport(run.id, { state: "posted", threadId: target.threadId, messageId: written.id });
      return true;
    }
    const priorPosted = hasPostedRunReply(targetMessages, run.id);
    const note = !line.intermediate ? deps.notes?.take(run.id, language) ?? null : null;
    const raw = readRunReply(source?.text ?? "", attachments.length > 0);
    if (raw.quiet && !note && (line.intermediate || priorPosted || hasQueuedReply(run.id, key))) return true;
    const said = withNote(raw, note);
    const recovered = said.quiet && lastSaidFailed(run, target.threadId, key);
    if (said.quiet && !recovered) {
      deps.routines()?.noteReport(run.id, { state: "quiet" });
      return true;
    }
    const reply: Extract<RunReply, { quiet: false }> = said.quiet ? { quiet: false, text: recoveredText(run.routineName, run.finishedAt ?? Date.now(), language) } : said;
    const files = recovered ? [] : attachments;
    const rawParts = recovered ? [reply.text] : splitMultiBubbleText(reply.text);
    const parts = rawParts.length ? rawParts : [""];
    const stampTurn = Boolean((line.intermediate || priorPosted) && turnKey);
    const baseLine = {
      ...(recovered ? { recovered: true as const } : reply.question ? { needsYou: true as const } : {}),
      ...(stampTurn ? { turnId: turnKey } : {}),
    };
    let firstPosted!: Message;
    for (let i = 0; i < parts.length; i += 1) {
      const bubble = store.appendMessage(target.threadId, {
        role: "bot", kind: "text", text: parts[i]!,
        ...(i === 0 && files.length ? { attachments: files } : {}),
        automation: lineOf(run, { ...baseLine, ...(i > 0 ? { continued: true as const } : {}) }),
      });
      if (i === 0) firstPosted = bubble;
    }
    const posted = firstPosted;
    deps.routines()?.noteReport(run.id, { state: "posted", threadId: target.threadId, messageId: posted.id });
    deps.wrote(target.bot, target.threadId);
    if (reply.question !== undefined || routineRunNeedsReview(run)) store.patchTask(target.bot.id, target.threadId, { unread: true });
    if (shouldNotifyAutomationTurn({ intermediate: line.intermediate, recovered, question: reply.question })) {
      const preview = multiBubblePreviewText(parts);
      const summary = reply.question ?? (preview || (files[0] && "name" in files[0] && files[0].name) || "Attachment");
      deps.notify(reply.question ? "question" : "done", target.bot, target.threadId, `${run.routineName}: ${summary}`, { messageId: posted.id, routineId: run.routineId, ...(run.threadId ? { executionThreadId: run.threadId } : {}) });
    }
    return true;
  };

  const flush = () => {
    const manager = deps.routines();
    if (flushing || !manager) return;
    flushing = true;
    try {
      if (!resumed) {
        resumed = true;
        const runs = manager.listRuns().reverse();
        reconcileQuestionCopies(runs);
        for (const run of runs) {
          if (run.report?.state !== "pending") continue;
          const failed = run.status === "failed";
          if (!hasQueuedReply(run.id)) {
            const turns = run.threadId ? collectRecoverableRoutineTurns(store.activePath(run.threadId), { failedRun: failed }) : [];
            if (turns.length === 0 && !failed) {
              waiting.set(runReportReplyKey(run.id), { kind: "reply", run, ...(run.status !== "completed" ? { intermediate: true } : {}) });
            } else {
              for (let i = 0; i < turns.length; i += 1) {
                const turn = turns[i]!;
                const turnKey = turn.turnId ?? turn.messageId;
                const key = runReportReplyKey(run.id, turnKey);
                if (waiting.has(key)) continue;
                const intermediate = i < turns.length - 1 || run.status !== "completed";
                waiting.set(key, {
                  kind: "reply", run,
                  ...(turn.turnId ? { turnId: turn.turnId } : {}),
                  ...(turn.messageId ? { messageId: turn.messageId } : {}),
                  ...(intermediate ? { intermediate: true } : {}),
                });
              }
            }
          }
          if (failed) {
            const failKey = runReportFailureKey(run.id);
            if (!waiting.has(failKey)) waiting.set(failKey, { kind: "failure", run, detail: run.error ?? "" });
          }
        }
      }
      for (const [key, line] of waiting) if (write(key, line)) waiting.delete(key);
    } finally {
      flushing = false;
    }
  };

  const hold = (key: string, line: Waiting) => {
    if (line.kind !== "card") deps.routines()?.noteReport(line.run.id, { state: "pending" });
    waiting.set(key, line);
    flush();
  };

  store.onChange((change) => {
    if (change.type !== "message" && change.type !== "message.patch") return;
    const { message } = change;
    const option = message.kind === "options" && Boolean(message.card?.requestId);
    if (message.automation || (!option && message.kind !== "signin" && message.kind !== "connector" && message.kind !== "secret")) return;
    const run = deps.routines()?.runForThread(change.threadId);
    if (run?.target !== "bot") return;
    const source = store.taskByThread(run.botId, change.threadId);
    if (!source) return;
    const settled = change.type === "message.patch" ? settledQuestion(message) : undefined;
    if (!settled && source.routineRunId !== run.id) return;
    const target = destination(run);
    if (!target) return;
    if (change.type === "message") {
      if (option ? !message.card!.autoApplied : waitingCardText(message)) {
        hold(`card:${message.id}`, { kind: "card", run, threadId: change.threadId, messageId: message.id });
      }
      return;
    }
    const copy = copyOf(run, target.threadId, message.id);
    if (!copy) return;
    if (settled) {
      settleQuestionCopy(target.threadId, change.threadId, copy, settled);
      return;
    }
    if (option && JSON.stringify(copy.card) !== JSON.stringify(message.card)) store.patchMessage(target.threadId, copy.id, { card: { ...message.card! } });
    if (!option && copy.automation?.needsYou && !waitingCardText(message)) {
      const { needsYou: _settled, ...line } = copy.automation;
      store.patchMessage(target.threadId, copy.id, { automation: line });
    }
  });

  deps.quietHours?.registerFlush(flush);

  return {
    flush,
    /** A run's turn ended: each non-quiet turn delivers its reply and turn attachments to the chat it reports to. */
    runSettled(run: RoutineRun, turnId?: string): void {
      if (!shouldDeliverAutomationTurn(run)) return;
      if (run.deliver === "brief") {
        if (run.status === "completed") deps.brief?.(run, turnId);
        return;
      }
      const intermediate = run.status === "waiting";
      const { source, attachments } = extractTurnReport(store.activePath(run.threadId!), turnId);
      const reply = readRunReply(source?.text ?? "", attachments.length > 0);
      const bot = store.bot(run.botId);
      const target = destination(run);
      const turnKey = turnId ?? source?.id;
      const key = runReportReplyKey(run.id, turnKey);
      if (target) {
        if (!reply.quiet || (!intermediate && deps.notes?.has(run.id))) {
          hold(key, {
            kind: "reply", run,
            ...(turnId ? { turnId } : {}),
            messageId: source ? source.id : null,
            attachments,
            ...(intermediate ? { intermediate: true } : {}),
          });
        } else if (!intermediate) {
          for (const [entryKey, entry] of waiting) {
            if (entryKey === key || entry.kind !== "reply" || entry.run.id !== run.id || !entry.intermediate) continue;
            const entryExtracted = entry.messageId === null
              ? { source: undefined, attachments: entry.attachments ?? [] }
              : extractTurnReport(run.threadId ? store.activePath(run.threadId) : [], entry.turnId, entry.messageId);
            const entryAttachments = entry.attachments ?? entryExtracted.attachments;
            const entryReply = readRunReply(entryExtracted.source?.text ?? "", entryAttachments.length > 0);
            if (entryAttachments.length === 0 && (entryReply.quiet || entryReply.question === undefined)) {
              waiting.delete(entryKey);
            }
          }
          const prior = hasPostedRunReply(store.messagesFor(target.threadId), run.id) || hasQueuedReply(run.id, key);
          if (prior) return;
          if (lastSaidFailed(run, target.threadId, key)) {
            hold(key, { kind: "reply", run, ...(turnId ? { turnId } : {}), messageId: source ? source.id : null, attachments });
          } else {
            deps.routines()?.noteReport(run.id, { state: "quiet" });
          }
        }
      } else {
        const noted = !intermediate ? withNote(reply, deps.notes?.take(run.id, deps.threadLanguage?.(run.threadId!)) ?? null) : reply;
        if (noted.quiet) {
          if (!intermediate) deps.routines()?.noteReport(run.id, { state: "quiet" });
        } else if (bot && shouldNotifyAutomationTurn({ intermediate, question: noted.question })) {
          const preview = multiBubblePreviewText(splitMultiBubbleText(noted.text));
          const send = () => deps.notify(noted.question ? "question" : "done", bot, run.threadId!, noted.question ?? (preview || (attachments[0] && "name" in attachments[0] && attachments[0].name) || "Attachment"), { ...(source ? { messageId: source.id } : {}), routineId: run.routineId, executionThreadId: run.threadId! });
          if (deps.quietHours) deps.quietHours.deferOrRun(run, send, `direct-reply:${run.id}:${turnKey ?? ""}`);
          else send();
        }
      }
    },
    /** A run failed in a way the person is told about: one line says so where its reports go. */
    runFailed(run: RoutineRun, detail: string): void {
      if (run.target === "bot" && run.status === "failed" && run.deliver !== "brief" && run.threadId && destination(run)) {
        hold(runReportFailureKey(run.id), { kind: "failure", run, detail });
      }
    },
    /** This run's result, questions and failure come to its bot's chat as lines of their own, or through the brief.
     * A missed run, or one that failed before it had a conversation, has no line to say so, and keeps its card,
     * unless it delivers to the brief, which lists it as missed. */
    speaksFor(run: RoutineRun): boolean {
      return run.target === "bot" && destination(run) !== null
        && (run.deliver === "brief" || (run.status !== "missed" && (run.status !== "failed" || Boolean(run.threadId))));
    },
    /** This conversation is a run's own, and its replies reach the chat the run reports to. */
    reportsElsewhere(threadId: string): boolean {
      const run = deps.routines()?.runForThread(threadId);
      return run?.target === "bot" && run.deliver !== "brief" && destination(run) !== null;
    },
    /** Where an answer to this card goes: a copy of a run's card answers it in the run's own conversation. */
    answeredIn(threadId: string, requestId: string): string {
      const owner = store.botByThread(threadId);
      const execution = owner && store.messagesFor(threadId).find((message) => message.card?.requestId === requestId && message.automation)?.automation?.executionThreadId;
      return owner && execution && store.taskByThread(owner.id, execution) ? execution : threadId;
    },
  };
}

export type AutomationReports = ReturnType<typeof createAutomationReports>;
