// suyuan fork: the app's page opens from the device (public/suyuan-push-sw.js), so a start no longer waits a round trip
// for it. The worker reads the network's copy behind every start and says when it differs from what it served:
//   "suyuan-page-updated": a release went out. A page that has only just opened, with nothing being typed, reloads
//     once into it; one in use keeps running and the next start has the new page.
//   "suyuan-page-stale": the page named a file the server no longer has, so it cannot finish loading. It reloads from
//     the network whatever its age.
// Each kind reloads a tab at most once, and a release never reloads a tab that has reloaded already, so a server that
// answers differently every time cannot loop it.
const SOON_MS = 15_000;
const RELOADED_KEY = "suyuan:page-reloaded";

export type PageMessage = "suyuan-page-updated" | "suyuan-page-stale";

interface Page {
  /** Milliseconds since the page started. */
  age: number;
  typing: boolean;
  /** The kinds of message this tab already reloaded for. */
  reloaded: readonly string[];
}

/** Whether a page in that state reloads on the worker's message. */
export function reloadsFor(type: unknown, page: Page): type is PageMessage {
  if (type !== "suyuan-page-updated" && type !== "suyuan-page-stale") return false;
  if (type === "suyuan-page-stale") return !page.reloaded.includes(type);
  // A tab that already reloaded for either kind has the network's page.
  return page.reloaded.length === 0 && page.age < SOON_MS && !page.typing;
}

function reloaded(): string[] {
  try {
    return (sessionStorage.getItem(RELOADED_KEY) ?? "").split(",").filter(Boolean);
  } catch {
    return [];
  }
}

export function installPageUpdate(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    const type = (event.data as { type?: unknown } | null)?.type;
    const focus = document.activeElement;
    const typing = focus instanceof HTMLTextAreaElement || focus instanceof HTMLInputElement || (focus instanceof HTMLElement && focus.isContentEditable);
    const done = reloaded();
    if (!reloadsFor(type, { age: performance.now(), typing, reloaded: done })) return;
    try {
      sessionStorage.setItem(RELOADED_KEY, [...done, type].join(","));
    } catch {
      // Not remembered: without it a reload could repeat, so none is made.
      return;
    }
    location.reload();
  });
  // Messages wait until the page says it listens; ./use-web-push.ts says so again once the app has mounted.
  navigator.serviceWorker.startMessages();
}
