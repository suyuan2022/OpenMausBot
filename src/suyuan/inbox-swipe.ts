// suyuan fork (FORK.md): on a touch screen, swiping an info row in the inbox left reveals a Done backdrop and clears
// the row when released past the threshold or flicked fast, matching iOS Mail. Asks (`data-tab="needs-you"`) and Done
// rows are never swiped away. Direction is left-only, so it never conflicts with swipe-back.ts (left-edge swipe right).
import { t } from "@/lib/i18n";

const DECIDE_PX = 10;
const STEEPEST = 1;
const COMMIT_SHARE = 0.3;
const COMMIT_MAX_PX = 110;
const FLING = 0.75;
const FLING_PX = 48;
const SETTLE_MS = 180;
const CLICK_GUARD_MS = 350;

const CHECK_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;

interface SwipeDrag {
  row: HTMLElement;
  foreground: HTMLElement;
  doneButton: HTMLButtonElement;
  backdrop: HTMLElement | null;
  width: number;
  startX: number;
  startY: number;
  x: number;
  at: number;
  speed: number;
  locked: boolean;
}

/** Whether a swipe distance + flick speed commits clearing the row. */
export function shouldCommitSwipe(dx: number, speed: number, width: number): boolean {
  if (dx >= 0) return false;
  const dist = -dx;
  const threshold = Math.min(COMMIT_MAX_PX, Math.max(64, width * COMMIT_SHARE));
  return dist >= threshold || (speed <= -FLING && dist >= FLING_PX);
}

function findSwipeTarget(target: EventTarget | null): { row: HTMLElement; foreground: HTMLElement; doneButton: HTMLButtonElement } | null {
  if (!(target instanceof Element)) return null;
  const row = target.closest<HTMLElement>('[data-inbox-list] [data-inbox-row][data-tab="info"]');
  if (!row) return null;
  const foreground = row.querySelector<HTMLElement>(":scope > button");
  const doneButton = row.querySelector<HTMLButtonElement>('button[data-inbox-action="done"]');
  if (!foreground || !doneButton) return null;
  return { row, foreground, doneButton };
}

function createBackdrop(doc: Document): HTMLElement {
  const bg = doc.createElement("div");
  bg.setAttribute("data-inbox-swipe-bg", "");
  bg.setAttribute("aria-hidden", "true");
  Object.assign(bg.style, {
    position: "absolute",
    inset: "0",
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: "6px",
    paddingRight: "16px",
    borderRadius: "inherit",
    backgroundColor: "var(--color-success)",
    color: "var(--color-success-ink)",
    fontSize: "13px",
    fontWeight: "600",
    pointerEvents: "none",
    zIndex: "0",
    opacity: "0.72",
    transition: "opacity 120ms ease",
  });
  const icon = doc.createElement("span");
  icon.innerHTML = CHECK_SVG;
  icon.style.display = "inline-flex";
  const label = doc.createElement("span");
  label.textContent = t("common.done");
  bg.append(icon, label);
  return bg;
}

function clearStyles(row: HTMLElement, foreground: HTMLElement, backdrop: HTMLElement | null): void {
  backdrop?.remove();
  row.style.removeProperty("overflow");
  foreground.style.removeProperty("position");
  foreground.style.removeProperty("z-index");
  foreground.style.removeProperty("background-color");
  foreground.style.removeProperty("border-radius");
  foreground.style.removeProperty("transition");
  foreground.style.removeProperty("will-change");
  foreground.style.removeProperty("translate");
}

/** Installs touch-left-to-clear on inbox info rows; returns cleanup function. */
export function installInboxSwipe(doc: Document = document): () => void {
  let drag: SwipeDrag | null = null;
  let suppressClickUntil = 0;
  let suppressRow: HTMLElement | null = null;
  let committingDone = false;
  let tracking = false;

  const detach = () => {
    if (!tracking) return;
    tracking = false;
    doc.removeEventListener("touchmove", move);
    doc.removeEventListener("touchend", end);
    doc.removeEventListener("touchcancel", cancel);
  };

  const attach = () => {
    if (tracking) return;
    tracking = true;
    doc.addEventListener("touchmove", move, { passive: false });
    doc.addEventListener("touchend", end);
    doc.addEventListener("touchcancel", cancel);
  };

  const suppressClick = (event: MouseEvent) => {
    if (committingDone || Date.now() >= suppressClickUntil) return;
    if (suppressRow && event.target instanceof Node && !suppressRow.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const triggerDone = (button: HTMLButtonElement) => {
    committingDone = true;
    try {
      button.click();
    } finally {
      committingDone = false;
    }
  };

  const finish = (commit: boolean) => {
    detach();
    if (!drag) return;
    const { row, foreground, doneButton, backdrop, locked } = drag;
    drag = null;
    if (!locked) return;
    suppressClickUntil = Date.now() + CLICK_GUARD_MS;
    suppressRow = row;
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (commit) {
      if (reduced) {
        clearStyles(row, foreground, backdrop);
        triggerDone(doneButton);
        return;
      }
      foreground.style.transition = `translate ${SETTLE_MS}ms ease-out`;
      foreground.style.translate = "-100% 0";
      setTimeout(() => {
        clearStyles(row, foreground, backdrop);
        triggerDone(doneButton);
      }, SETTLE_MS);
      return;
    }
    if (reduced) {
      clearStyles(row, foreground, backdrop);
      return;
    }
    foreground.style.transition = `translate ${SETTLE_MS}ms ease-out`;
    foreground.style.translate = "0 0";
    setTimeout(() => clearStyles(row, foreground, backdrop), SETTLE_MS + 10);
  };

  const start = (event: TouchEvent) => {
    finish(false);
    const touch = event.touches[0];
    if (event.touches.length !== 1 || !touch) return;
    const found = findSwipeTarget(event.target);
    if (!found) return;
    const width = found.row.getBoundingClientRect().width || 360;
    drag = {
      ...found,
      backdrop: null,
      width,
      startX: touch.clientX,
      startY: touch.clientY,
      x: touch.clientX,
      at: event.timeStamp,
      speed: 0,
      locked: false,
    };
    attach();
  };

  const move = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!drag || !touch) {
      drag = null;
      detach();
      return;
    }
    const dx = touch.clientX - drag.startX;
    if (!drag.locked) {
      const dy = touch.clientY - drag.startY;
      if (Math.hypot(dx, dy) < DECIDE_PX) return;
      if (dx >= 0 || Math.abs(dy) > Math.abs(dx) * STEEPEST) {
        drag = null;
        detach();
        return;
      }
      drag.locked = true;
      drag.row.style.overflow = "hidden";
      drag.backdrop = createBackdrop(doc);
      drag.row.prepend(drag.backdrop);
      drag.foreground.style.position = "relative";
      drag.foreground.style.zIndex = "1";
      drag.foreground.style.backgroundColor = "var(--color-app)";
      drag.foreground.style.borderRadius = "inherit";
      drag.foreground.style.transition = "none";
      drag.foreground.style.willChange = "translate";
    }
    event.preventDefault();
    const elapsed = event.timeStamp - drag.at;
    if (elapsed > 0) drag.speed = (touch.clientX - drag.x) / elapsed;
    drag.x = touch.clientX;
    drag.at = event.timeStamp;
    const clamped = Math.max(-drag.width, Math.min(0, dx));
    drag.foreground.style.translate = `${clamped}px 0`;
    if (drag.backdrop) {
      drag.backdrop.style.opacity = shouldCommitSwipe(clamped, 0, drag.width) ? "1" : "0.72";
    }
  };

  const end = () => {
    if (!drag) {
      detach();
      return;
    }
    const dx = drag.x - drag.startX;
    finish(shouldCommitSwipe(dx, drag.speed, drag.width));
  };

  const cancel = () => finish(false);

  doc.addEventListener("touchstart", start, { passive: true });
  doc.addEventListener("click", suppressClick, true);
  return () => {
    finish(false);
    doc.removeEventListener("touchstart", start);
    doc.removeEventListener("click", suppressClick, true);
  };
}
