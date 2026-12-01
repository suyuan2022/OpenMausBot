// suyuan fork: caches MentionTextarea's computed layout metrics so typing and scrolling never force repeated
// getComputedStyle + 16× setProperty reflows; resyncs on mount, class/width changes, and root font/skin switches.
import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

const TEXT_LAYOUT = [
  "font-family", "font-size", "font-weight", "font-style", "font-stretch", "font-feature-settings", "font-variation-settings",
  "letter-spacing", "word-spacing", "line-height", "text-indent", "tab-size", "padding-top", "padding-right", "padding-bottom", "padding-left",
] as const;

export function useMentionTextareaSync(
  inputRef: RefObject<HTMLTextAreaElement | null>,
  value: string | number | readonly string[] | undefined,
  className: string | undefined,
) {
  const mirrorRef = useRef<HTMLDivElement>(null);
  const lineHeightRef = useRef(24);
  const singleHeightRef = useRef<number | null>(null);
  const appliedHeightRef = useRef<number | null>(null);
  const prevTextRef = useRef<string | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  const syncScroll = useCallback(() => {
    const input = inputRef.current;
    const mirror = mirrorRef.current;
    if (!input || !mirror) return;
    mirror.scrollTop = input.scrollTop;
    mirror.scrollLeft = input.scrollLeft;
  }, [inputRef]);

  const syncLayout = useCallback(() => {
    const input = inputRef.current;
    const mirror = mirrorRef.current;
    if (!input || !mirror) return;
    const style = getComputedStyle(input);
    for (const property of TEXT_LAYOUT) mirror.style.setProperty(property, style.getPropertyValue(property));
    lineHeightRef.current = parseFloat(style.lineHeight) || 24;
    mirror.style.width = `${input.clientWidth}px`;
    mirror.scrollTop = input.scrollTop;
    mirror.scrollLeft = input.scrollLeft;
  }, [inputRef]);

  const resize = useCallback((force = false) => {
    const input = inputRef.current;
    if (!input) return;
    const text = valueRef.current === undefined ? input.value : String(valueRef.current);
    const prevText = prevTextRef.current;
    const maxHeight = lineHeightRef.current * 6;
    const currentHeight = appliedHeightRef.current;
    const singleHeight = singleHeightRef.current;

    if (!force && currentHeight !== null) {
      if (text === prevText) {
        syncScroll();
        return;
      }
      if (text === "" && singleHeight !== null) {
        if (currentHeight !== singleHeight) {
          input.style.height = `${singleHeight}px`;
          appliedHeightRef.current = singleHeight;
        }
        prevTextRef.current = text;
        syncScroll();
        return;
      }
      const stayedSingle = singleHeight !== null && currentHeight === singleHeight && !text.includes("\n");
      const appended = prevText !== null && text.length > prevText.length && text.startsWith(prevText);
      if (stayedSingle || appended) {
        if (appended && currentHeight >= maxHeight) {
          prevTextRef.current = text;
          syncScroll();
          return;
        }
        const scrollHeight = input.scrollHeight;
        if (scrollHeight > currentHeight) {
          const next = Math.min(scrollHeight, maxHeight);
          input.style.height = `${next}px`;
          appliedHeightRef.current = next;
        }
        prevTextRef.current = text;
        syncScroll();
        return;
      }
    }

    const scrollTop = input.scrollTop;
    input.style.height = "auto";
    const measured = input.scrollHeight;
    const next = Math.min(measured, maxHeight);
    input.style.height = `${next}px`;
    input.scrollTop = scrollTop;
    appliedHeightRef.current = next;
    if (text === "" && measured > 0) singleHeightRef.current = next;
    prevTextRef.current = text;
    syncScroll();
  }, [inputRef, syncScroll]);

  const resetAndSync = useCallback(() => {
    singleHeightRef.current = null;
    appliedHeightRef.current = null;
    syncLayout();
    resize(true);
  }, [syncLayout, resize]);

  useLayoutEffect(resetAndSync, [className, resetAndSync]);

  useLayoutEffect(() => {
    resize(false);
  }, [value, resize]);

  useLayoutEffect(() => {
    let width = inputRef.current?.clientWidth;
    const observer = new ResizeObserver(() => {
      // Observe width only, so setting the measured height cannot create a resize loop.
      const nextWidth = inputRef.current?.clientWidth;
      if (nextWidth !== width) {
        width = nextWidth;
        resetAndSync();
      } else {
        syncScroll();
      }
    });
    if (inputRef.current) observer.observe(inputRef.current);
    const root = inputRef.current?.ownerDocument?.documentElement;
    const themeObserver = root && typeof MutationObserver !== "undefined"
      ? new MutationObserver(resetAndSync)
      : null;
    themeObserver?.observe(root!, { attributes: true, attributeFilter: ["data-font", "data-skin"] });
    return () => {
      observer.disconnect();
      themeObserver?.disconnect();
    };
  }, [inputRef, resetAndSync, syncScroll]);

  return { mirrorRef, syncScroll };
}
