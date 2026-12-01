import { cn } from "@/lib/cn";
import { useState, type RefObject, type TextareaHTMLAttributes } from "react";
import { type MentionPeer } from "@/lib/mentions";
import { useMentionTextareaSync } from "@/suyuan/mention-textarea-sync"; // suyuan fork
import { MentionText } from "./MentionText";

export function MentionTextarea({ inputRef, peers, everyone = false, wrapperClassName, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & {
  wrapperClassName?: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  peers: readonly MentionPeer[];
  everyone?: boolean;
}) {
  const [composing, setComposing] = useState(false);
  const { mirrorRef, syncScroll } = useMentionTextareaSync(inputRef, props.value, props.className); // suyuan fork
  return <div data-composing={composing || undefined} className={cn("mention-editor relative min-w-0 flex-1 self-center", wrapperClassName)}>
    <div ref={mirrorRef} dir={props.dir} aria-hidden="true" className="mention-editor-mirror pointer-events-none absolute inset-0 overflow-hidden">
      <MentionText text={String(props.value ?? "")} peers={peers} everyone={everyone} />{"\n"}
    </div>
    <textarea {...props} ref={inputRef}
      onCompositionStart={(event) => { setComposing(true); props.onCompositionStart?.(event); }}
      onCompositionEnd={(event) => { setComposing(false); props.onCompositionEnd?.(event); }}
      onBlur={(event) => { setComposing(false); props.onBlur?.(event); }}
      onScroll={(event) => { syncScroll(); props.onScroll?.(event); }} />
  </div>;
}
