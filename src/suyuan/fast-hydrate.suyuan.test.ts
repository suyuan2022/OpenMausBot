import { describe, expect, it, vi } from "vitest";
import { loadSnapshotBoundary } from "@/state/store";
import { loadPrioritizedSnapshot, type SnapshotPeripheral } from "./fast-hydrate";

describe("loadPrioritizedSnapshot", () => {
  it("runs chat with lightweight peripherals first, then starts heavy background snapshots after chat settles", async () => {
    const started: string[] = [];
    let finishChat!: () => void;
    const chat = () => new Promise<void>((resolve) => {
      started.push("chat");
      finishChat = resolve;
    });
    const parts: SnapshotPeripheral<"config" | "instances" | "routines" | "notifications" | "webhooks">[] = [
      { key: "config", load: async (protect) => { started.push(`config:${Boolean(protect)}`); } },
      { key: "instances", load: async (protect) => { started.push(`instances:${Boolean(protect)}`); } },
      { key: "routines", load: async (protect) => { started.push(`routines:${Boolean(protect)}`); } },
      { key: "notifications", load: async (protect) => { started.push(`notifications:${Boolean(protect)}`); } },
      { key: "webhooks", load: async (protect) => { started.push(`webhooks:${Boolean(protect)}`); } },
    ];
    const onFailure = vi.fn();
    const pending = loadPrioritizedSnapshot(loadSnapshotBoundary, chat, parts, onFailure, () => true, (e) => e as Error);
    await Promise.resolve();
    expect(started).toEqual(["chat", "config:false", "instances:false"]);
    finishChat();
    expect(await pending).toBe(true);
    expect(started).toEqual(["chat", "config:false", "instances:false", "routines:true", "notifications:true", "webhooks:true"]);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("leaves the heavy background snapshots to the next pass when one is already asked for (the stream said hello mid-snapshot)", async () => {
    const started: string[] = [];
    let superseded = false;
    const parts: SnapshotPeripheral<"config" | "routines" | "notifications">[] = [
      { key: "config", load: async () => { started.push("config"); } },
      { key: "routines", load: async () => { started.push("routines"); } },
      { key: "notifications", load: async () => { started.push("notifications"); } },
    ];
    const pass = () => loadPrioritizedSnapshot(loadSnapshotBoundary, async () => { started.push("chat"); }, parts, vi.fn(), () => true, (e) => e as Error, () => superseded);
    superseded = true;
    expect(await pass()).toBe(true);
    expect(started, "a weak connection does not pull the big lists twice").toEqual(["chat", "config"]);
    superseded = false;
    expect(await pass()).toBe(true);
    expect(started).toEqual(["chat", "config", "chat", "config", "routines", "notifications"]);
  });

  it("reports deferred peripheral failures through the retry handler without blocking chat hydration", async () => {
    const failed: string[] = [];
    const parts: SnapshotPeripheral<"config" | "routines">[] = [
      { key: "config", load: async () => {} },
      { key: "routines", load: async () => Promise.reject(new Error("routines down")) },
    ];
    const ready = await loadPrioritizedSnapshot(
      loadSnapshotBoundary,
      async () => {},
      parts,
      (part, error) => failed.push(`${part.key}:${error.message}`),
      () => true,
      (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ready).toBe(true);
    expect(failed).toEqual(["routines:routines down"]);
  });
});
