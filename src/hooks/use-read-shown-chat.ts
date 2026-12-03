import { useEffect, useRef } from "react";
import { shownChatIsUnread } from "@/lib/shown-chat-unread";
import { shownChatHeldUnread } from "@/state/read-visible";
import { useStore } from "@/state/store";
import { listCoversChat } from "@/suyuan/phone-home"; // suyuan fork: a chat under the phone's list is not being read

/** Replies that reached the shown chat while the window was in the background stay unread; once the window has focus
 * again, that chat is read through `select`, which also puts the "New" divider above them. A chat the person marked
 * unread stays so when nothing newer reached it. */
export function useReadShownChatOnFocus(): void {
  const { state, dispatch } = useStore();
  const latest = useRef(state);
  latest.current = state;
  useEffect(() => {
    const readShownChat = () => {
      const { selectedId, newChat } = latest.current;
      if (selectedId && !listCoversChat() && newChat?.botId !== selectedId && shownChatIsUnread(latest.current) && !shownChatHeldUnread(latest.current)) dispatch({ type: "select", id: selectedId });
    };
    window.addEventListener("focus", readShownChat);
    return () => window.removeEventListener("focus", readShownChat);
  }, [dispatch]);
}
