// suyuan fork: the phone's list of bots is kept small and bare, shown only on a phone's plain start, and forgotten at once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group, Message } from "@/state/store";
import { forgetHome, HOME_KEY, HOME_MAX_CHARS, homeList, keepHome, usableHome, withKeptHome, type HomeList } from "./home-cache";
import { forgetStart } from "./phone-home";

const NOW = 1_800_000_000_000;
const row = (id: string, extra: Partial<Message> = {}): Message => ({ id, at: NOW - 1000, parentId: null, role: "bot", kind: "text", text: `words of ${id}`, ...extra } as Message);
const tool = (id: string, at: number): Message => ({ id, at, role: "bot", kind: "activity", tool: { name: "Bash", input: "cat ~/.ssh/id_rsa", output: "-----BEGIN PRIVATE KEY-----", ok: true } } as unknown as Message);
const bot = (id: string, messages: Message[], extra: Partial<Bot> = {}): Bot => ({
  id, name: `bot ${id}`, threadId: `${id}-main`, mainThreadId: `${id}-main`, color: "red", avatarUrl: null, unread: false, busy: false, messages, activeLeafId: null, hasMore: true,
  tasks: [
    { threadId: `${id}-main`, title: "main", busy: false, activity: "idle", unread: false, usage: { input: 9, output: 9 } },
    { threadId: `${id}-old-run`, title: "an old scheduled run", busy: false, activity: "idle", unread: false, routineRunId: "r1" },
    { threadId: `${id}-waiting`, title: "asks him", busy: false, activity: "waiting-on-you", unread: true },
  ],
  ...extra,
} as unknown as Bot);
const group = (id: string, messages: Message[]): Group => ({ id, name: `room ${id}`, threadId: `${id}-room`, memberIds: ["a"], messages, activeLeafId: null, hasMore: true, queue: [] } as unknown as Group);
const state = (bots: Bot[], groups: Group[] = []): Pick<AppState, "bots" | "groups" | "sections" | "hydrated"> => ({ bots, groups, sections: ["工作"], hydrated: true });

function storage() {
  const held = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => { held.set(key, value); },
    removeItem: (key: string) => { held.delete(key); },
  });
  return held;
}
const phone = (search = "") => {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
  vi.stubGlobal("location", { pathname: "/", search });
};

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { forgetStart(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("what is kept of the list", () => {
  it("is each bot as the list draws it, with the last two lines of words and no transcript", () => {
    const messages = [row("m1"), row("m2"), tool("s1", NOW - 900), row("m3"), row("m4", { text: "最后一句" })];
    const list = JSON.parse(homeList(state([bot("a", messages)]), NOW)!) as HomeList;
    const kept = list.bots[0]!;
    expect(kept).toMatchObject({ id: "a", name: "bot a", color: "red", threadId: "a-main", mainThreadId: "a-main", unread: false, hasMore: false, activeLeafId: null });
    expect(kept.messages.map((message) => message.id)).toEqual(["m3", "m4"]);
    expect(kept.messages[1]).toEqual({ id: "m4", at: NOW - 1000, role: "bot", kind: "text", text: "最后一句" });
    expect(list.sections).toEqual(["工作"]);
  });

  it("never holds a tool's input or output, a picture, a file or a card, and cuts long words short", () => {
    const long = row("long", { text: "字".repeat(5000) });
    const rich = row("rich", { attachments: [{ name: "contract.pdf" }], png: "AAAA", card: { options: ["x"] } } as unknown as Partial<Message>);
    const text = homeList(state([bot("a", [tool("s1", NOW - 5000), long, rich, tool("s2", NOW)])]), NOW)!;
    for (const secret of ["id_rsa", "PRIVATE KEY", "contract.pdf", "AAAA", "options"]) expect(text, secret).not.toContain(secret);
    const kept = (JSON.parse(text) as HomeList).bots[0]!.messages;
    expect(kept.map((message) => message.id), "the last row is a tool step: kept bare, for the list's order").toEqual(["long", "rich", "s2"]);
    expect(kept[0]!.text!.length).toBe(601);
    expect(kept[2]).toEqual({ id: "s2", at: NOW, role: "bot", kind: "activity", text: "", tool: { name: "Bash", ok: true } });
  });

  it("keeps only the threads the list reads, without their token counts", () => {
    const kept = (JSON.parse(homeList(state([bot("a", [row("m1")])]), NOW)!) as HomeList).bots[0]!;
    expect(kept.tasks!.map((task) => task.threadId)).toEqual(["a-main", "a-waiting"]);
    expect(JSON.stringify(kept.tasks)).not.toContain("usage");
  });

  it("stays under its size limit: a tighter cut for many long conversations, nothing at all when even that does not fit", () => {
    const many = Array.from({ length: 80 }, (_, i) => bot(`b${i}`, [row("x", { text: "字".repeat(900) }), row("y", { text: "字".repeat(900) })]));
    const tight = homeList(state(many), NOW)!;
    expect(tight.length).toBeLessThanOrEqual(HOME_MAX_CHARS);
    expect((JSON.parse(tight) as HomeList).bots[0]!.messages, "one line each, cut to 200").toHaveLength(1);
    const tooMany = Array.from({ length: 900 }, (_, i) => bot(`b${i}`, [row("x")]));
    expect(homeList(state(tooMany), NOW)).toBeNull();
  });

  it("holds rooms the same way", () => {
    const list = JSON.parse(homeList(state([bot("a", [row("m1")])], [group("g", [row("r1"), row("r2"), row("r3")])]), NOW)!) as HomeList;
    expect(list.groups[0]).toMatchObject({ id: "g", name: "room g", hasMore: false, queue: [] });
    expect(list.groups[0]!.messages.map((message) => message.id)).toEqual(["r2", "r3"]);
  });
});

describe("when the kept list may show", () => {
  const text = () => homeList(state([bot("a", [row("m1")]), bot("b", [row("m2")])]), NOW)!;

  it("is this version's, recent, and whole", () => {
    expect(usableHome(text(), NOW + 60_000)?.bots).toHaveLength(2);
    expect(usableHome(text(), NOW + 8 * 24 * 3600_000), "a week old").toBeNull();
    expect(usableHome(text().replace('"v":1', '"v":0'), NOW)).toBeNull();
    expect(usableHome(null, NOW)).toBeNull();
    expect(usableHome("{not json", NOW)).toBeNull();
    expect(usableHome(JSON.stringify({ v: 1, at: NOW, bots: [], groups: [], sections: [] }), NOW), "no bots: the app's own first screen says so").toBeNull();
    expect(usableHome(JSON.stringify({ v: 1, at: NOW, bots: [{ id: "a" }], groups: [], sections: [] }), NOW), "a bot without its name or thread").toBeNull();
  });

  it("is the app's first state on a phone's plain start, on the conversation it would resume", () => {
    const held = storage();
    phone();
    held.set(HOME_KEY, text());
    held.set("openmausbot.lastConversation.v1", "b");
    const first = withKeptHome({ bots: [] as Bot[], groups: [] as Group[], sections: [] as string[], selectedId: "", hydrated: undefined });
    expect(first.bots.map((one) => one.id)).toEqual(["a", "b"]);
    expect(first.selectedId).toBe("b");
    expect(first.hydrated, "everything that waits for the live list still waits").toBeUndefined();
  });

  it("is not shown in a wide window, nor on a start that names a conversation: those open as upstream opens them", () => {
    const held = storage();
    held.set(HOME_KEY, text());
    const empty = { bots: [] as Bot[], groups: [] as Group[], sections: [] as string[], selectedId: "" };
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("location", { pathname: "/", search: "" });
    expect(withKeptHome(empty)).toBe(empty);
    forgetStart();
    phone("?pushBot=a&pushThread=a-main");
    expect(withKeptHome(empty)).toBe(empty);
  });

  it("is the app's own empty start when nothing usable is kept", () => {
    const held = storage();
    phone();
    const empty = { bots: [] as Bot[], groups: [] as Group[], sections: [] as string[], selectedId: "" };
    expect(withKeptHome(empty)).toBe(empty);
    held.set(HOME_KEY, "{broken");
    expect(withKeptHome(empty)).toBe(empty);
  });
});

describe("keeping and forgetting", () => {
  it("keeps only a loaded list: last time's list still on screen is not kept over itself", () => {
    const held = storage();
    keepHome({ ...state([bot("a", [row("m1")])]), hydrated: undefined });
    expect(held.has(HOME_KEY)).toBe(false);
    keepHome(state([bot("a", [row("m1")])]));
    expect(held.get(HOME_KEY)).toContain('"bot a"');
  });

  it("forgets the list when there are no bots, when it does not fit, and when asked (signed out, pairing again)", () => {
    const held = storage();
    keepHome(state([bot("a", [row("m1")])]));
    keepHome(state([]));
    expect(held.has(HOME_KEY)).toBe(false);
    keepHome(state([bot("a", [row("m1")])]));
    keepHome(state(Array.from({ length: 900 }, (_, i) => bot(`b${i}`, [row("x")]))));
    expect(held.has(HOME_KEY), "an older list must not stand in").toBe(false);
    keepHome(state([bot("a", [row("m1")])]));
    forgetHome();
    expect(held.has(HOME_KEY)).toBe(false);
  });

  it("does not throw where storage is off", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("off"); }, setItem: () => { throw new Error("off"); }, removeItem: () => { throw new Error("off"); } });
    phone();
    expect(() => keepHome(state([bot("a", [row("m1")])]))).not.toThrow();
    expect(() => forgetHome()).not.toThrow();
    const empty = { bots: [] as Bot[], groups: [] as Group[], sections: [] as string[], selectedId: "" };
    expect(withKeptHome(empty)).toBe(empty);
  });
});
