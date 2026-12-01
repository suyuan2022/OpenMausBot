// suyuan fork: upstream fetches every lazy screen in the background five seconds after a page on another machine
// opens, one per idle moment. This deployment is one person's phone behind a 3 Mbps relay: Safari has no
// requestIdleCallback, so that was 24 bundles a second apart, taking the line from the chat being read. Here each
// screen is fetched when it opens, and the background fetch runs only where it was asked for and can wait for idle.
import { preloadScreens } from "@/components/lazy-screens";

/** localStorage: "1" brings upstream's background fetch back on this device. */
export const PRELOAD_SCREENS_KEY = "omb-suyuan-preload-screens";

function askedFor(): boolean {
  try {
    return localStorage.getItem(PRELOAD_SCREENS_KEY) === "1";
  } catch {
    return false;
  }
}

/** Returns its cancel, as `preloadScreens` does. */
export function preloadScreensForSuyuan(hostname = location.hostname): () => void {
  if (!askedFor() || typeof requestIdleCallback !== "function") return () => {};
  return preloadScreens(hostname);
}
