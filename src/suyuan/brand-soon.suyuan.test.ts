import { beforeEach, describe, expect, it, vi } from "vitest";
import { brandBeforeMount } from "./brand-soon";

const settled = async (wait: Promise<unknown>) => Promise.race([wait.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 0))]);

describe("the brand before the first mount", () => {
  let kept: Map<string, string>;
  beforeEach(() => {
    kept = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => { kept.set(key, value); },
      removeItem: (key: string) => { kept.delete(key); },
    });
  });

  it("waits for the first answer, then mounts without it while the server keeps the default brand", async () => {
    let answer!: (status: { source: string }) => void;
    const first = new Promise<{ source: string }>((resolve) => { answer = resolve; });
    const wait = brandBeforeMount(first);
    expect(await settled(wait), "a browser that has never asked waits, as upstream does").toBe(false);
    answer({ source: "default" });
    expect(await settled(wait)).toBe(true);

    const slow = new Promise<{ source: string }>(() => {});
    expect(await settled(brandBeforeMount(slow)), "the next open does not wait on a slow relay").toBe(true);
  });

  it("waits again once the server has a brand file", async () => {
    await brandBeforeMount(Promise.resolve({ source: "default" }));
    await Promise.resolve();
    // This open still mounts at once, and learns of the file.
    await brandBeforeMount(Promise.resolve({ source: "file" }));
    await Promise.resolve();
    expect(await settled(brandBeforeMount(new Promise(() => {})))).toBe(false);
  });

  it("waits every time when the browser keeps nothing", async () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => {} });
    await brandBeforeMount(Promise.resolve({ source: "default" }));
    await Promise.resolve();
    expect(await settled(brandBeforeMount(new Promise(() => {})))).toBe(false);
  });
});
