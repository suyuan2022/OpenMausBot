// suyuan fork (FORK.md): in Simple mode (both phone and desktop) the Inbox sits as a round icon button in the sidebar
// header's top-right [data-sidebar-top-buttons] slot so Sidebar.tsx stays untouched and the bot list is not pushed down
// by a full-width Inbox row.
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Inbox } from "lucide-react";

import { PHONE_TOP_BUTTON, SIMPLE_CORNER_BUTTON, SIMPLE_TOP_BUTTON } from "@/components/SidebarSimpleTop";
import { cn } from "@/lib/cn";

export function PhoneInboxButton({
  phone,
  count,
  label,
  open,
  onToggle,
}: {
  phone: boolean;
  count: number;
  label: string;
  open: boolean;
  onToggle: () => void;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [slot, setSlot] = useState<Element | null>(null);

  useLayoutEffect(() => {
    const aside = anchorRef.current?.closest("aside");
    const target = aside?.querySelector("[data-sidebar-top-buttons]") ?? null;
    setSlot(target);
  }, []);

  const corner = Boolean(slot?.closest('[data-sidebar-top-row="corner"]'));
  const buttonStyle = phone
    ? cn(PHONE_TOP_BUTTON, "order-first relative me-1", open && "bg-raised")
    : corner
      ? cn(SIMPLE_CORNER_BUTTON, "order-first relative", open && "bg-ink/[0.06] text-ink")
      : cn(SIMPLE_TOP_BUTTON, "order-first relative", open && "bg-raised text-ink");
  const iconSize = phone ? 20 : corner ? 15 : 16;

  const button = (
    <button
      type="button"
      data-sidebar-inbox={count}
      data-phone-inbox-button=""
      aria-label={label}
      title={label}
      aria-pressed={open}
      onClick={onToggle}
      className={buttonStyle}
    >
      <Inbox size={iconSize} strokeWidth={1.75} aria-hidden="true" />
      {count > 0 && (
        <span
          aria-hidden="true"
          data-inbox-dot=""
          className={cn(
            "absolute rounded-full bg-danger ring-2 ring-app",
            corner ? "right-0 top-0 size-2" : "right-0.5 top-0.5 size-2.5",
          )}
        />
      )}
    </button>
  );

  if (slot) {
    return (
      <>
        <span ref={anchorRef} hidden />
        {createPortal(button, slot)}
      </>
    );
  }

  return (
    <>
      <span ref={anchorRef} hidden />
      {button}
    </>
  );
}
