// suyuan fork: on a narrow relay, heavy background snapshots (routines/notifications/webhooks) must not compete with
// `/api/bots` for first paint; load them right after `/api/bots` settles, with live-frame protection enabled because
// live SSE frames already replay once the chat snapshot lands.
export interface SnapshotPeripheral<Key extends string> {
  key: Key;
  load(protectLiveFrames?: boolean): Promise<void>;
}

const DEFERRED_KEYS = new Set<string>(["routines", "notifications", "webhooks"]);

export async function loadPrioritizedSnapshot<Key extends string>(
  loadBoundary: (
    loadChat: () => Promise<void>,
    peripherals: readonly { key: Key; load(): Promise<void> }[],
    onFailure: (part: { key: Key; load(): Promise<void> }, error: Error) => void,
  ) => Promise<boolean>,
  loadChat: () => Promise<void>,
  peripherals: readonly SnapshotPeripheral<Key>[],
  onFailure: (part: { key: Key }, error: Error) => void,
  isAlive: () => boolean,
  normalize: (cause: unknown) => Error,
  /** Another whole snapshot is already asked for: on a weak connection the 1 s fallback starts one before the stream's
   * hello, and the hello asks for a second. That one loads the heavy lists; this one leaves them to it. */
  superseded: () => boolean = () => false,
): Promise<boolean> {
  const immediate = peripherals
    .filter((part) => !DEFERRED_KEYS.has(part.key))
    .map((part) => ({ key: part.key, load: () => part.load(false) }));
  const deferred = peripherals.filter((part) => DEFERRED_KEYS.has(part.key));
  const startDeferred = () => {
    if (!isAlive() || superseded()) return;
    for (const part of deferred) void part.load(true).catch((error) => onFailure(part, normalize(error)));
  };
  const chatThenDeferred = async () => {
    try {
      await loadChat();
    } finally {
      startDeferred();
    }
  };
  const ready = await loadBoundary(chatThenDeferred, immediate, onFailure);
  return isAlive() && ready;
}
