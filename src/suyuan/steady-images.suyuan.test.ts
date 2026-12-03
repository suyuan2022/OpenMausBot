// @vitest-environment happy-dom
// suyuan fork (11-26): a picture that changes height above the screen moves the scroll with it (./steady-images.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import { installSteadyImages, isSteadyScroll, noteSteadyScroll, steadyScroll } from "./steady-images";

const at = (top: number, scrollTop = 0) => ({ scrollTop, getBoundingClientRect: () => ({ top }) }) as unknown as Element;

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("steadyScroll", () => {
  it("moves the scroll by the change of a picture whose top is above the screen", () => {
    expect(steadyScroll(at(100, 900), at(40), 180)).toBe(1080);
    expect(steadyScroll(at(100, 900), at(40), -60)).toBe(840);
  });

  it("leaves the scroll alone for a picture on or below the top of the screen, or one that kept its height", () => {
    expect(steadyScroll(at(100, 900), at(100), 180)).toBeNull();
    expect(steadyScroll(at(100, 900), at(300), 180)).toBeNull();
    expect(steadyScroll(at(100, 900), at(40), 0)).toBeNull();
  });

  it("clamps negative compensation at zero and marks steady writes so scroll direction ignores them", () => {
    expect(steadyScroll(at(100, 20), at(40), -60)).toBe(0);
    const scroller = document.createElement("div");
    expect(isSteadyScroll(scroller, 200)).toBe(false);
    noteSteadyScroll(scroller, 200);
    expect(isSteadyScroll(scroller, 200)).toBe(true);
    expect(isSteadyScroll(scroller, 201)).toBe(true);
    expect(isSteadyScroll(scroller, 240)).toBe(false);
  });
});

describe("installSteadyImages", () => {
  it("skips plain inline nodes and outside-scroller containers while still watching newly added chat images", async () => {
    const observed: Element[] = [];
    vi.stubGlobal("ResizeObserver", class {
      observe(el: Element) { observed.push(el); }
      disconnect() {}
    });

    const scroller = document.createElement("div");
    scroller.className = "glass-scroller";
    const outside = document.createElement("div");
    document.body.append(scroller, outside);

    const stop = installSteadyImages();
    try {
      const textSpan = document.createElement("span");
      textSpan.textContent = "streaming chunk";
      const spanQsaSpy = vi.spyOn(textSpan, "querySelectorAll");
      scroller.appendChild(textSpan);

      const outsideBox = document.createElement("div");
      const outsideImg = document.createElement("img");
      outsideBox.appendChild(outsideImg);
      const outsideQsaSpy = vi.spyOn(outsideBox, "querySelectorAll");
      outside.appendChild(outsideBox);

      const img = document.createElement("img");
      scroller.appendChild(img);

      const tile = document.createElement("span");
      tile.className = "group/image";
      tile.appendChild(document.createElement("img"));
      scroller.appendChild(tile);

      await Promise.resolve();
      expect(spanQsaSpy).not.toHaveBeenCalled();
      expect(outsideQsaSpy).not.toHaveBeenCalled();
      expect(observed).toEqual([img, tile]);
    } finally {
      stop();
    }
  });
});
