// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MentionTextarea } from "./MentionTextarea";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

it("draws its words in the field's own type and padding, so the caret stays at the end of the text", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.head.appendChild(document.createElement("style")).textContent =
    ".dock { font-size: 14px; line-height: 20px; padding: 4px 2px } .wide { font-size: 15px; line-height: 24px; padding: 4px }";
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const inputRef = createRef<HTMLTextAreaElement>();
  const show = (className: string) => act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className, value: "asdasdasdasjashdjas", onChange: () => {} }));
  });
  const mirror = () => document.querySelector<HTMLElement>(".mention-editor-mirror")!.style;
  await show("dock");
  expect([mirror().fontSize, mirror().lineHeight, mirror().paddingLeft]).toEqual(["14px", "20px", "2px"]);
  await show("wide");
  expect([mirror().fontSize, mirror().lineHeight, mirror().paddingLeft], "and follows the field when its classes change").toEqual(["15px", "24px", "4px"]);
  act(() => root.unmount());
});

it("uses native textarea rendering during composition and restores mention rendering on end or blur", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const inputRef = createRef<HTMLTextAreaElement>();
  const onCompositionStart = vi.fn();
  const onCompositionEnd = vi.fn();
  act(() => root.render(createElement(MentionTextarea, { inputRef, peers: [], onCompositionStart, onCompositionEnd })));
  const input = inputRef.current!;
  const editor = host.querySelector(".mention-editor")!;
  act(() => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  expect(editor.hasAttribute("data-composing")).toBe(true);
  expect(onCompositionStart).toHaveBeenCalledOnce();
  act(() => input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  expect(editor.hasAttribute("data-composing")).toBe(false);
  expect(onCompositionEnd).toHaveBeenCalledOnce();
  act(() => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  expect(editor.hasAttribute("data-composing")).toBe(true);
  act(() => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(editor.hasAttribute("data-composing")).toBe(false);
  act(() => root.unmount());
});

it("avoids recomputing layout styles while typing or scrolling, and still grows, shrinks, and resets height", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.head.appendChild(document.createElement("style")).textContent =
    ".dock { font-size: 14px; line-height: 20px; padding: 4px 2px }";
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const inputRef = createRef<HTMLTextAreaElement>();
  const computedSpy = vi.spyOn(window, "getComputedStyle");

  const renderValue = (value: string, className = "dock ready") => act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className, value, onChange: () => {} }));
  });

  await renderValue("", "dock");
  const input = inputRef.current!;
  const mirror = host.querySelector<HTMLElement>(".mention-editor-mirror")!;
  const setPropSpy = vi.spyOn(mirror.style, "setProperty");

  let simulatedScrollHeight = 28;
  Object.defineProperty(input, "scrollHeight", { configurable: true, get: () => simulatedScrollHeight });

  await renderValue("", "dock ready");
  expect(input.style.height).toBe("28px");

  computedSpy.mockClear();
  setPropSpy.mockClear();

  // Typing 15 single-line characters and scrolling should not re-read computed styles or setProperty.
  let text = "";
  for (let i = 0; i < 15; i += 1) {
    text += "a";
    await renderValue(text);
  }
  input.scrollTop = 12;
  input.scrollLeft = 4;
  act(() => input.dispatchEvent(new Event("scroll")));
  expect(mirror.scrollTop).toBe(12);
  expect(mirror.scrollLeft).toBe(4);
  expect(computedSpy).not.toHaveBeenCalled();
  expect(setPropSpy).not.toHaveBeenCalled();

  // Growing across multiple lines and capping at 6 * lineHeight (120px).
  simulatedScrollHeight = 68;
  await renderValue(`${text}\nline2\nline3`);
  expect(input.style.height).toBe("68px");

  simulatedScrollHeight = 240;
  await renderValue(`${text}\nline2\nline3\n4\n5\n6\n7\n8`);
  expect(input.style.height).toBe("120px");

  // Deleting back shrinks to the shorter height, and clearing restores single-line height.
  simulatedScrollHeight = 48;
  await renderValue("line1\nline2");
  expect(input.style.height).toBe("48px");

  simulatedScrollHeight = 28;
  await renderValue("");
  expect(input.style.height).toBe("28px");
  expect(computedSpy).not.toHaveBeenCalled();
  expect(setPropSpy).not.toHaveBeenCalled();

  // Switching the root font resyncs mirror styles and height cache without needing a width or className change.
  document.documentElement.setAttribute("data-font", "geist");
  await Promise.resolve();
  expect(computedSpy).toHaveBeenCalled();
  expect(setPropSpy).toHaveBeenCalled();
  document.documentElement.removeAttribute("data-font");

  computedSpy.mockRestore();
  setPropSpy.mockRestore();
  act(() => root.unmount());
});
