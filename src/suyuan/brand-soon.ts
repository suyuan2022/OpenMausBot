// suyuan fork: the first screen waited for /api/brand (src/main.tsx), up to 1.5 s when the relay is slow, though this
// server has no brand file and the answer changes nothing. A browser whose last answer was the default brand mounts
// without waiting for it; the answer still applies itself when it lands (applyBrand), so a server that gains a brand file
// shows it a moment late once and is waited on again from the next open.
const KEY = "suyuan-brand-default";

const remembered = (): boolean => {
  try { return localStorage.getItem(KEY) === "1"; } catch { return false; }
};

/** What the first mount waits on for the brand: nothing when this browser last saw the default one, else `asked`. */
export function brandBeforeMount(asked: Promise<{ source: string }>): Promise<unknown> {
  const wait = remembered() ? Promise.resolve() : asked;
  void asked.then((status) => {
    try {
      if (status.source === "default") localStorage.setItem(KEY, "1");
      else localStorage.removeItem(KEY);
    } catch { /* private mode: every open waits, as upstream does */ }
  }, () => {});
  return wait;
}
