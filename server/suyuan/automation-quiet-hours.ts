// suyuan fork: hold automated routine reports and failure notifications during quiet hours (default 00:00–10:00 in the
// host time zone) and flush them together once quiet hours end. Person-initiated chats, manual routine runs, and
// explicitly urgent routines are never held.
import type { RoutineRun } from "../routines.ts";
import { hostTimeZone } from "../turn-clock.ts";

export const DEFAULT_AUTOMATION_QUIET_HOURS = "0-10";

export interface QuietHoursWindow {
  /** Minutes since local midnight [0, 1440), inclusive. */
  startMin: number;
  /** Minutes since local midnight [0, 1440), exclusive. */
  endMin: number;
}

export type QuietHoursRun = Pick<RoutineRun, "manual" | "routineName" | "triggerSource" | "eventSource">;

export interface AutomationQuietHours {
  window(): QuietHoursWindow | null;
  inQuietHours(at?: number): boolean;
  shouldHold(run: QuietHoursRun | null | undefined, at?: number): boolean;
  msUntilQuietEnd(at?: number): number;
  registerFlush(flush: () => void): void;
  scheduleFlush(flush?: () => void): void;
  /** Runs `fn` immediately when allowed; otherwise queues it (deduped by `key`) until quiet hours end. */
  deferOrRun(run: QuietHoursRun | null | undefined, fn: () => void, key?: string): boolean;
  cancelDeferred(key: string): void;
  flushNow(): void;
  pendingCount(): number;
  dispose(): void;
}

const URGENT_ROUTINE = /(?:\[紧急\]|【紧急】|\[urgent\])/i;

function parseMinute(token: string): number | null {
  const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(token.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = m[2] === undefined ? 0 : Number(m[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (hour === 24 && minute === 0) return 0;
  if (hour < 0 || hour > 23) return null;
  return hour * 60 + minute;
}

export function parseQuietHoursWindow(raw: string | undefined): QuietHoursWindow | null {
  const spec = (raw ?? DEFAULT_AUTOMATION_QUIET_HOURS).trim();
  if (!spec || /^(?:off|none|false|disabled|0)$/i.test(spec)) return null;
  const parts = spec.split("-");
  if (parts.length !== 2) return parseQuietHoursWindow(DEFAULT_AUTOMATION_QUIET_HOURS);
  const startMin = parseMinute(parts[0]!);
  const endMin = parseMinute(parts[1]!);
  if (startMin === null || endMin === null || startMin === endMin) return null;
  return { startMin, endMin };
}

function localClock(at: number, timeZone: string): { minuteOfDay: number; second: number } {
  const read = (tz: string) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(at);
    const num = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const hour = num("hour") % 24;
    return { minuteOfDay: hour * 60 + num("minute"), second: num("second") };
  };
  try {
    return read(timeZone);
  } catch {
    return read("UTC");
  }
}

export function isMinuteInQuietHours(minuteOfDay: number, window: QuietHoursWindow): boolean {
  if (window.startMin < window.endMin) {
    return minuteOfDay >= window.startMin && minuteOfDay < window.endMin;
  }
  return minuteOfDay >= window.startMin || minuteOfDay < window.endMin;
}

export function isUrgentAutomation(run: Pick<RoutineRun, "routineName"> | null | undefined): boolean {
  return Boolean(run?.routineName && URGENT_ROUTINE.test(run.routineName));
}

export function msUntilWindowEnds(at: number, window: QuietHoursWindow, timeZone: string): number {
  const clock = localClock(at, timeZone);
  if (!isMinuteInQuietHours(clock.minuteOfDay, window)) return 0;
  let minutesLeft = window.endMin - clock.minuteOfDay;
  if (minutesLeft <= 0) minutesLeft += 24 * 60;
  const msIntoMinute = clock.second * 1000 + ((at % 1000) + 1000) % 1000;
  let waitMs = Math.max(1_000, minutesLeft * 60_000 - msIntoMinute + 500);
  // Guard against DST transitions where wall-clock difference differs from elapsed UTC milliseconds.
  for (let i = 0; i < 4; i += 1) {
    const candidate = at + waitMs;
    const after = localClock(candidate, timeZone);
    if (!isMinuteInQuietHours(after.minuteOfDay, window)) return waitMs;
    let extraMin = window.endMin - after.minuteOfDay;
    if (extraMin <= 0) extraMin += 24 * 60;
    waitMs += Math.max(1_000, extraMin * 60_000 - after.second * 1000 + 500);
  }
  return waitMs;
}

export function createAutomationQuietHours(options: {
  spec?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  timeZone?: () => string;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
} = {}): AutomationQuietHours {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const timeZone = options.timeZone ?? hostTimeZone;
  const setTimer = options.setTimer ?? ((fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  });
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));

  const flushes = new Set<() => void>();
  const deferred = new Map<string, () => void>();
  let anonymousId = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerDueAt = Infinity;

  const currentWindow = () => parseQuietHoursWindow(options.spec ?? env.OMB_AUTOMATION_QUIET_HOURS);

  const inQuietHours = (at = now()): boolean => {
    const win = currentWindow();
    if (!win) return false;
    return isMinuteInQuietHours(localClock(at, timeZone()).minuteOfDay, win);
  };

  const shouldHold = (run: QuietHoursRun | null | undefined, at = now()): boolean => {
    if (!run || run.manual === true || isUrgentAutomation(run)) return false;
    return inQuietHours(at);
  };

  const msUntilQuietEnd = (at = now()): number => {
    const win = currentWindow();
    return win ? msUntilWindowEnds(at, win, timeZone()) : 0;
  };

  const clearScheduled = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
      timerDueAt = Infinity;
    }
  };

  const flushNow = () => {
    clearScheduled();
    if (inQuietHours()) {
      if (flushes.size > 0 || deferred.size > 0) scheduleFlush();
      return;
    }
    for (const flush of flushes) flush();
    const pending = [...deferred.values()];
    deferred.clear();
    for (const runFn of pending) runFn();
  };

  const registerFlush = (flush: () => void) => {
    flushes.add(flush);
  };

  const scheduleFlush = (flush?: () => void) => {
    if (flush) flushes.add(flush);
    const at = now();
    const waitMs = msUntilQuietEnd(at);
    if (waitMs <= 0) return;
    const dueAt = at + waitMs;
    if (timer !== null && timerDueAt <= dueAt + 1_000) return;
    clearScheduled();
    timerDueAt = dueAt;
    timer = setTimer(() => {
      timer = null;
      timerDueAt = Infinity;
      flushNow();
    }, waitMs);
  };

  const deferOrRun = (run: QuietHoursRun | null | undefined, fn: () => void, key?: string): boolean => {
    if (!shouldHold(run)) {
      fn();
      return true;
    }
    const id = key ?? `anon:${++anonymousId}`;
    deferred.set(id, fn);
    scheduleFlush();
    return false;
  };

  const cancelDeferred = (key: string) => {
    deferred.delete(key);
  };

  const dispose = () => {
    clearScheduled();
    deferred.clear();
    flushes.clear();
  };

  return {
    window: currentWindow,
    inQuietHours,
    shouldHold,
    msUntilQuietEnd,
    registerFlush,
    scheduleFlush,
    deferOrRun,
    cancelDeferred,
    flushNow,
    pendingCount: () => deferred.size,
    dispose,
  };
}
