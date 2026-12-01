// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { installInboxSwipe, shouldCommitSwipe } from "./inbox-swipe";

function touchEvent(type: string, x: number, y: number, timeStamp: number) {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  Object.defineProperty(ev, "touches", { value: type === "touchend" || type === "touchcancel" ? [] : [{ clientX: x, clientY: y }] });
  Object.defineProperty(ev, "timeStamp", { value: timeStamp });
  return ev;
}

describe("inbox row swipe-left to mark done", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("evaluates commit threshold by distance or left flick velocity", () => {
    expect(shouldCommitSwipe(20, 0, 360)).toBe(false);
    expect(shouldCommitSwipe(-50, -0.5, 360)).toBe(false);
    expect(shouldCommitSwipe(-115, 0, 360)).toBe(true);
    expect(shouldCommitSwipe(-52, -0.9, 360)).toBe(true);
    expect(shouldCommitSwipe(-30, -0.9, 360)).toBe(false);
  });

  it("commits done when an info row is swiped left past threshold, and ignores needs-you ask rows", () => {
    vi.useFakeTimers();
    const list = document.createElement("div");
    list.setAttribute("data-inbox-list", "");

    const makeRow = (id: string, tab: string) => {
      const row = document.createElement("div");
      row.setAttribute("data-inbox-row", id);
      row.setAttribute("data-tab", tab);
      row.getBoundingClientRect = () => ({ width: 360, height: 64, top: 0, bottom: 64, left: 0, right: 360, x: 0, y: 0, toJSON: () => ({}) });
      const fg = document.createElement("button");
      fg.type = "button";
      const done = document.createElement("button");
      done.type = "button";
      done.setAttribute("data-inbox-action", "done");
      const onDone = vi.fn();
      done.addEventListener("click", onDone);
      const onOpen = vi.fn();
      fg.addEventListener("click", onOpen);
      const wrap = document.createElement("span");
      wrap.appendChild(done);
      row.append(fg, wrap);
      list.appendChild(row);
      return { row, fg, onDone, onOpen };
    };

    const info = makeRow("r1", "info");
    const ask = makeRow("r2", "needs-you");
    document.body.appendChild(list);

    const stop = installInboxSwipe(document);
    try {
      // Swipe info row left 140px -> commits done
      info.fg.dispatchEvent(touchEvent("touchstart", 300, 30, 100));
      info.fg.dispatchEvent(touchEvent("touchmove", 260, 32, 120));
      info.fg.dispatchEvent(touchEvent("touchmove", 160, 33, 160));
      expect(info.row.querySelector("[data-inbox-swipe-bg]")).not.toBeNull();
      info.fg.dispatchEvent(touchEvent("touchend", 160, 33, 170));
      vi.advanceTimersByTime(220);
      expect(info.onDone).toHaveBeenCalledTimes(1);
      expect(info.onOpen).not.toHaveBeenCalled();

      // Swipe ask row left -> ignored (never accidentally dismisses approvals/questions)
      ask.fg.dispatchEvent(touchEvent("touchstart", 300, 30, 500));
      ask.fg.dispatchEvent(touchEvent("touchmove", 150, 30, 550));
      ask.fg.dispatchEvent(touchEvent("touchend", 150, 30, 560));
      vi.advanceTimersByTime(220);
      expect(ask.onDone).not.toHaveBeenCalled();
      expect(ask.row.querySelector("[data-inbox-swipe-bg]")).toBeNull();
    } finally {
      stop();
    }
  });

  it("snaps back on short swipe and suppresses accidental click opening the chat", () => {
    vi.useFakeTimers();
    const list = document.createElement("div");
    list.setAttribute("data-inbox-list", "");
    const row = document.createElement("div");
    row.setAttribute("data-inbox-row", "r1");
    row.setAttribute("data-tab", "info");
    row.getBoundingClientRect = () => ({ width: 360, height: 64, top: 0, bottom: 64, left: 0, right: 360, x: 0, y: 0, toJSON: () => ({}) });
    const fg = document.createElement("button");
    const done = document.createElement("button");
    done.setAttribute("data-inbox-action", "done");
    const onDone = vi.fn();
    const onOpen = vi.fn();
    done.addEventListener("click", onDone);
    fg.addEventListener("click", onOpen);
    row.append(fg, done);
    list.appendChild(row);
    document.body.appendChild(list);

    const stop = installInboxSwipe(document);
    try {
      fg.dispatchEvent(touchEvent("touchstart", 300, 30, 100));
      fg.dispatchEvent(touchEvent("touchmove", 250, 31, 200));
      fg.dispatchEvent(touchEvent("touchend", 250, 31, 250));
      fg.click();
      vi.advanceTimersByTime(220);
      expect(onDone).not.toHaveBeenCalled();
      expect(onOpen).not.toHaveBeenCalled();
      expect(row.querySelector("[data-inbox-swipe-bg]")).toBeNull();
    } finally {
      stop();
    }
  });

  it("registers no non-passive touch listeners while idle and detaches touchmove after vertical scroll or release", () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    const list = document.createElement("div");
    list.setAttribute("data-inbox-list", "");
    const row = document.createElement("div");
    row.setAttribute("data-inbox-row", "r1");
    row.setAttribute("data-tab", "info");
    const fg = document.createElement("button");
    const done = document.createElement("button");
    done.setAttribute("data-inbox-action", "done");
    row.append(fg, done);
    list.appendChild(row);
    document.body.appendChild(list);

    const stop = installInboxSwipe(document);
    try {
      const nonPassive = addSpy.mock.calls.filter(([type, , opts]) =>
        (type === "touchstart" || type === "touchmove") && typeof opts === "object" && opts !== null && opts.passive === false,
      );
      expect(nonPassive).toEqual([]);
      expect(addSpy.mock.calls.filter(([type]) => type === "touchmove")).toEqual([]);

      fg.dispatchEvent(touchEvent("touchstart", 300, 30, 100));
      expect(addSpy.mock.calls.some(([type, , opts]) => type === "touchmove" && typeof opts === "object" && opts !== null && opts.passive === false)).toBe(true);
      fg.dispatchEvent(touchEvent("touchmove", 298, 60, 120));
      expect(removeSpy.mock.calls.some(([type]) => type === "touchmove")).toBe(true);
    } finally {
      stop();
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});
