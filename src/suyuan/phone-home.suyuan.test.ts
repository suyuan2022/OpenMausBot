// suyuan fork: a phone opens on its list of bots; a notification, a link and a wide window open where they always did.
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetStart, listCoversChat, noteListOpen, onListNow, opensOnHome, plainStart, startsOnHome } from "./phone-home";

const window_ = (phone: boolean, search = "", pathname = "/") => {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: phone }) });
  vi.stubGlobal("location", { pathname, search });
};

afterEach(() => {
  forgetStart();
  vi.unstubAllGlobals();
});

describe("where a start opens", () => {
  it("is the list of bots on a phone, whatever conversation it was left on", () => {
    expect(startsOnHome({ pathname: "/", search: "" }, true)).toBe(true);
    expect(startsOnHome({ pathname: "/", search: "?lang=zh" }, true), "a query that names no conversation").toBe(true);
  });

  it("is the conversation named by a tapped notification or a link", () => {
    expect(startsOnHome({ pathname: "/", search: "?pushBot=b1&pushThread=t1" }, true)).toBe(false);
    expect(startsOnHome({ pathname: "/", search: "?thread=t1&bot=b1" }, true)).toBe(false);
    expect(startsOnHome({ pathname: "/", search: "?pushBot=b1" }, true), "half a notification names nothing").toBe(true);
  });

  it("is upstream's in a wide window, and on the pages that are not the app", () => {
    expect(startsOnHome({ pathname: "/", search: "" }, false)).toBe(false);
    for (const pathname of ["/pair", "/home", "/desktop-viewer"]) expect(startsOnHome({ pathname, search: "" }, true), pathname).toBe(false);
  });

  it("is read once: the app later takes the notification out of the address, and the start was still a notification's", () => {
    window_(true, "?pushBot=b1&pushThread=t1");
    expect(opensOnHome()).toBe(false);
    expect(plainStart()).toBe(false);
    window_(true, "");
    expect(opensOnHome(), "still how the page started").toBe(false);
    expect(plainStart()).toBe(false);
  });

  it("knows a start that names no conversation in a wide window too", () => {
    window_(false, "");
    expect(opensOnHome()).toBe(false);
    expect(plainStart()).toBe(true);
  });

  it("opens nowhere special where there is no window at all", () => {
    expect(opensOnHome()).toBe(false);
  });
});

describe("whether the list covers the conversation", () => {
  it("is the start's answer until the drawer has rendered, then the drawer's own", () => {
    window_(true);
    expect(onListNow(), "before the app has drawn: it will open on the list").toBe(true);
    noteListOpen(true);
    expect(listCoversChat()).toBe(true);
    expect(onListNow()).toBe(true);
    noteListOpen(false);
    expect(listCoversChat(), "he tapped a bot").toBe(false);
    expect(onListNow(), "a reconnect inside a conversation asks for that conversation's page").toBe(false);
  });

  it("is never so in a wide window, where the list stands beside the conversation", () => {
    window_(false);
    noteListOpen(true);
    expect(listCoversChat()).toBe(false);
    expect(onListNow()).toBe(false);
  });
});
