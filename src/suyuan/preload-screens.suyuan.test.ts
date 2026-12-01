// @vitest-environment happy-dom
// suyuan fork: no screen is fetched in the background unless this device asked for it and can wait for an idle moment.
import { afterEach, describe, expect, it, vi } from "vitest";

const upstream = vi.hoisted(() => ({ cancel: vi.fn(), preloadScreens: vi.fn() }));
vi.mock("@/components/lazy-screens", () => ({ preloadScreens: upstream.preloadScreens }));

import { PRELOAD_SCREENS_KEY, preloadScreensForSuyuan } from "./preload-screens";

afterEach(() => {
  localStorage.clear();
  upstream.preloadScreens.mockReset();
  upstream.cancel.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("preloadScreensForSuyuan", () => {
  it("fetches nothing ahead by default, on this machine or through the relay, with or without idle time", () => {
    for (const idle of [undefined, vi.fn()]) {
      vi.stubGlobal("requestIdleCallback", idle);
      for (const host of ["bot.example", "cloud.example", "192.168.1.20", "localhost", "127.0.0.1"]) {
        const stop = preloadScreensForSuyuan(host);
        expect(() => stop()).not.toThrow();
      }
      expect(preloadScreensForSuyuan()).toBeTypeOf("function");
    }
    expect(upstream.preloadScreens).not.toHaveBeenCalled();
  });

  it("hands over to upstream's background fetch, and its cancel, on a device that asked for it", () => {
    localStorage.setItem(PRELOAD_SCREENS_KEY, "1");
    vi.stubGlobal("requestIdleCallback", vi.fn());
    upstream.preloadScreens.mockReturnValue(upstream.cancel);
    const stop = preloadScreensForSuyuan("bot.example");
    expect(upstream.preloadScreens).toHaveBeenCalledWith("bot.example");
    stop();
    expect(upstream.cancel).toHaveBeenCalledTimes(1);
  });

  it("still fetches nothing where no idle moment can be waited for (Safari), or the setting cannot be read", () => {
    localStorage.setItem(PRELOAD_SCREENS_KEY, "1");
    vi.stubGlobal("requestIdleCallback", undefined);
    preloadScreensForSuyuan("bot.example");
    vi.stubGlobal("requestIdleCallback", vi.fn());
    localStorage.setItem(PRELOAD_SCREENS_KEY, "true");
    preloadScreensForSuyuan("bot.example");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("storage refused"); });
    preloadScreensForSuyuan("bot.example");
    expect(upstream.preloadScreens).not.toHaveBeenCalled();
  });
});
