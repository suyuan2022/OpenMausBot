// @vitest-environment happy-dom
// suyuan fork: on a phone the list of bots is where the app opens, and only the person leaves it.
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useBotListDrawer, type DrawerPlace } from "@/hooks/use-bot-list-drawer";
import { forgetStart, listCoversChat } from "./phone-home";

const EMPTY: DrawerPlace = { selectedId: "", botThread: undefined, groupThread: undefined, view: "chat", pluginsOpen: false, settingsOpen: false };
const LIZHI: DrawerPlace = { ...EMPTY, selectedId: "lizhi", botThread: "lizhi-main" };

let root: Root;
let container: HTMLElement;

/** The app's wiring: the back button, a bot's row, the inbox row, and the row of the bot already open (which the sidebar
 * closes the list for by itself: src/components/Sidebar.tsx). */
function Shell({ place }: { place: DrawerPlace }) {
  const drawer = useBotListDrawer(place);
  return h("div", { onClickCapture: drawer.open ? drawer.noteAction : undefined, onKeyDownCapture: drawer.open ? drawer.noteAction : undefined },
    h("button", { "aria-label": "back", "aria-expanded": drawer.open, onClick: drawer.show }),
    h("aside", null,
      h("button", { "data-row": "shopping" }),
      h("button", { "data-row": "same", onClick: drawer.hide }),
      h("div", { "data-sidebar-inbox": "" }, h("button", { "data-row": "inbox" }))));
}

const show = (place: DrawerPlace) => act(async () => root.render(h(Shell, { place })));
const press = (selector: string) => act(async () => container.querySelector<HTMLElement>(selector)!.click());
const open = () => container.querySelector('[aria-label="back"]')!.getAttribute("aria-expanded") === "true";

async function start(options: { phone: boolean; search?: string }) {
  forgetStart();
  vi.stubGlobal("matchMedia", () => ({ matches: options.phone, addEventListener() {}, removeEventListener() {} }));
  window.matchMedia = (() => ({ matches: options.phone, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(`https://bot.example/${options.search ?? ""}`);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await show(EMPTY);
}

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  forgetStart();
  vi.unstubAllGlobals();
});

it("opens on the list on a phone, and stays there while the bots load and the app settles on the last conversation", async () => {
  await start({ phone: true });
  expect(open()).toBe(true);
  expect(listCoversChat()).toBe(true);
  await show(LIZHI);
  expect(open(), "the live list landed and selected 荔枝, where he left: he is still on the list").toBe(true);
  await show({ ...LIZHI, botThread: "lizhi-other" });
  expect(open(), "the bot went back to its main thread by itself").toBe(true);
  await show({ ...EMPTY, selectedId: "shopping", botThread: "shopping-main" });
  expect(open(), "another device switched conversations").toBe(true);
});

it("leaves the list when he taps a bot, and comes back to it with the back button", async () => {
  await start({ phone: true });
  await show(LIZHI);
  await press('[data-row="shopping"]');
  await show({ ...EMPTY, selectedId: "shopping", botThread: "shopping-main" });
  expect(open()).toBe(false);
  expect(listCoversChat()).toBe(false);
  await press('[aria-label="back"]');
  expect(open()).toBe(true);
  await show(LIZHI);
  expect(open(), "back on the list, a change he did not make leaves it open again").toBe(true);
});

it("leaves the list when he taps the bot that is already selected", async () => {
  await start({ phone: true });
  await show(LIZHI);
  await press('[data-row="same"]');
  expect(open()).toBe(false);
});

it("stays on the list when he opens the inbox from it", async () => {
  await start({ phone: true });
  await show(LIZHI);
  await press('[data-row="inbox"]');
  await show({ ...LIZHI, botThread: "lizhi-other" });
  expect(open()).toBe(true);
});

it("leaves the list for a page he opened from it", async () => {
  await start({ phone: true });
  await show(LIZHI);
  await press('[data-row="shopping"]');
  await show({ ...LIZHI, view: "routines" });
  expect(open()).toBe(false);
});

it("opens inside the conversation of a tapped notification or a link", async () => {
  await start({ phone: true, search: "?pushBot=lizhi&pushThread=lizhi-main" });
  expect(open()).toBe(false);
  await show(LIZHI);
  expect(open()).toBe(false);
  await act(async () => root.unmount());
  container.remove();
  await start({ phone: true, search: "?thread=lizhi-main&bot=lizhi" });
  expect(open()).toBe(false);
});

it("is upstream's drawer in a wide window: closed at the start, closed by any change of place", async () => {
  await start({ phone: false });
  expect(open()).toBe(false);
  await press('[aria-label="back"]');
  await show(LIZHI);
  expect(open(), "upstream closes it when the selection changes, whoever changed it").toBe(false);
  expect(listCoversChat()).toBe(false);
});
