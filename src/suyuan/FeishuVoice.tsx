// suyuan fork (FORK.md): Feishu-style voice input mode for the Composer.
// Tap the mic icon -> switches the bottom composer dock to [Keyboard] + wide [按住 说话] bar;
// Press & hold the wide bar -> dark overlay with live-streaming deep-blue bubble + slide-up to cancel;
// Release -> review/polish screen where user edits and taps ✓ to send (stays in voice mode) or 填入输入框 (returns to keyboard).
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { Check, Mic, PencilLine, Undo2 } from "lucide-react";

import { ELEVATED_FLOAT, ELEVATED_TINT } from "@/components/elevated";
import { cn } from "@/lib/cn";
import {
  fetchAsrAvailable,
  learnAsrCorrection,
  startFeishuVoiceSession,
  undoAsrCorrection,
  type FeishuVoiceSession,
} from "./feishu-voice";
import "./feishu-voice.css";

const CANCEL_SLIDE_PX = 72;
const RECOVER_SLIDE_PX = 54;
const SHORT_PRESS_MS = 220;
const WAVE_WEIGHTS = [0.35, 0.55, 0.85, 0.65, 1.0, 0.78, 0.92, 0.6, 0.82, 0.48, 0.32];

type Phase = "idle" | "holding" | "polishing" | "review";

type ToastState = { message: string; undo?: { hotword?: string; from?: string } };

export interface UseFeishuVoiceOptions {
  enabled: boolean;
  disabled: boolean;
  compact?: boolean;
  triggerClassName?: string;
  onSendText: (text: string) => void;
  onInsertText: (text: string) => void;
  onFocusInput?: () => void;
}

export interface FeishuVoiceHandle {
  active: boolean;
  trigger: ReactNode;
  dock: ReactNode;
}

function KeyboardToggleIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M9.1 5.6L12 2.8L14.9 5.6Z" fill="currentColor" />
      <rect x="2.75" y="7.75" width="18.5" height="12.5" rx="2.6" stroke="currentColor" strokeWidth="1.8" />
      <circle cx="6.8" cy="11.6" r="1.05" fill="currentColor" />
      <circle cx="10.25" cy="11.6" r="1.05" fill="currentColor" />
      <circle cx="13.75" cy="11.6" r="1.05" fill="currentColor" />
      <circle cx="17.2" cy="11.6" r="1.05" fill="currentColor" />
      <rect x="6.75" y="15.1" width="10.5" height="1.9" rx="0.95" fill="currentColor" />
    </svg>
  );
}

export function useFeishuVoice({
  enabled,
  disabled,
  compact,
  triggerClassName,
  onSendText,
  onInsertText,
  onFocusInput,
}: UseFeishuVoiceOptions): FeishuVoiceHandle {
  const [available, setAvailable] = useState(false);
  const [voiceMode, setVoiceMode] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [cancelling, setCancelling] = useState(false);
  const [liveText, setLiveText] = useState("");
  const [reviewText, setReviewText] = useState("");
  const [level, setLevel] = useState(0);
  const [toast, setToast] = useState<ToastState | null>(null);

  const sessionRef = useRef<FeishuVoiceSession | null>(null);
  const phaseRef = useRef<Phase>("idle");
  const cancellingRef = useRef(false);
  const startYRef = useRef(0);
  const startedAtRef = useRef(0);
  const lastTouchAtRef = useRef(0);
  const liveTextRef = useRef("");
  const rawRecognizedRef = useRef("");
  const toastTimerRef = useRef<number | null>(null);
  const liveBoxRef = useRef<HTMLDivElement>(null);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const onFocusInputRef = useRef(onFocusInput);
  onFocusInputRef.current = onFocusInput;

  const transition = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  cancellingRef.current = cancelling;
  liveTextRef.current = liveText;

  const showToast = useCallback(
    (message: string, ms = 2400, undo?: { hotword?: string; from?: string }) => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      setToast({ message, ...(undo ? { undo } : {}) });
      toastTimerRef.current = window.setTimeout(() => {
        setToast(null);
        toastTimerRef.current = null;
      }, ms);
    },
    [],
  );

  const maybeLearnFromEdit = useCallback(
    (edited: string) => {
      const original = rawRecognizedRef.current.trim();
      rawRecognizedRef.current = "";
      if (!original || original === edited) return;
      void learnAsrCorrection(original, edited).then((res) => {
        if (res.learned && res.hotword) {
          const msg =
            res.promotedReplacement && res.from
              ? `已记住自动纠错「${res.from} → ${res.hotword}」`
              : `已记住热词「${res.hotword}」`;
          showToast(msg, 4500, { hotword: res.hotword, from: res.from });
        }
      });
    },
    [showToast],
  );

  useEffect(() => {
    let alive = true;
    void fetchAsrAvailable().then((ok) => {
      if (alive) setAvailable(ok);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (liveBoxRef.current) {
      liveBoxRef.current.scrollTop = liveBoxRef.current.scrollHeight;
    }
  }, [liveText]);

  useEffect(() => {
    if (phase === "review" && editRef.current) {
      const el = editRef.current;
      el.style.height = "auto";
      el.style.height = `${Math.min(220, Math.max(54, el.scrollHeight))}px`;
    }
  }, [phase, reviewText]);

  const cleanupSession = useCallback(() => {
    sessionRef.current?.cancel();
    sessionRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      cleanupSession();
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, [cleanupSession]);

  const abortHold = useCallback(() => {
    if (phaseRef.current !== "holding") return;
    cleanupSession();
    transition("idle");
    setCancelling(false);
    setLiveText("");
    setLevel(0);
  }, [cleanupSession, transition]);

  useEffect(() => {
    if (!enabled && phaseRef.current === "holding") {
      abortHold();
    }
  }, [enabled, abortHold]);

  const finishHold = useCallback(async () => {
    if (phaseRef.current !== "holding") return;
    const heldMs = Date.now() - startedAtRef.current;
    const wasCancelling = cancellingRef.current;
    const currentSession = sessionRef.current;

    if (wasCancelling) {
      sessionRef.current = null;
      currentSession?.cancel();
      transition("idle");
      setCancelling(false);
      setLiveText("");
      setLevel(0);
      return;
    }

    if (heldMs < SHORT_PRESS_MS && !liveTextRef.current.trim()) {
      sessionRef.current = null;
      currentSession?.cancel();
      transition("idle");
      setCancelling(false);
      setLiveText("");
      setLevel(0);
      showToast("按住说话，松开转文字");
      return;
    }

    transition("polishing");
    setCancelling(false);
    setLevel(0);
    setReviewText(liveTextRef.current.trim());

    const finalText = currentSession ? (await currentSession.stop()).trim() : liveTextRef.current.trim();
    sessionRef.current = null;

    const currentPhase = (): Phase => phaseRef.current;
    if (currentPhase() !== "polishing") return;
    if (!finalText) {
      transition("idle");
      setLiveText("");
      setReviewText("");
      showToast("没有识别到语音，请按住多说一会儿");
      return;
    }
    rawRecognizedRef.current = finalText;
    setReviewText(finalText);
    transition("review");
  }, [showToast, transition]);

  // Attach non-passive move/end listeners ONLY while actively holding (zero idle overhead).
  useEffect(() => {
    if (phase !== "holding") return;

    const updateSlide = (clientY: number) => {
      const dy = startYRef.current - clientY;
      if (!cancellingRef.current && dy > CANCEL_SLIDE_PX) {
        setCancelling(true);
      } else if (cancellingRef.current && dy < RECOVER_SLIDE_PX) {
        setCancelling(false);
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      e.preventDefault();
      const touch = e.touches[0];
      if (touch) updateSlide(touch.clientY);
    };
    const onTouchEnd = () => {
      void finishHold();
    };
    const onTouchCancel = () => {
      abortHold();
    };
    const onMouseMove = (e: MouseEvent) => {
      updateSlide(e.clientY);
    };
    const onMouseUp = () => {
      void finishHold();
    };
    const onBlur = () => {
      abortHold();
    };

    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", onTouchEnd);
    window.addEventListener("touchcancel", onTouchCancel);
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    window.addEventListener("blur", onBlur);

    return () => {
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchCancel);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [phase, finishHold, abortHold]);

  const beginHold = useCallback(
    (clientY: number) => {
      if (disabled || phaseRef.current !== "idle") return;
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      startYRef.current = clientY;
      startedAtRef.current = Date.now();
      setCancelling(false);
      setLiveText("");
      setReviewText("");
      setLevel(0);
      transition("holding");

      sessionRef.current = startFeishuVoiceSession({
        onLevel(lv) {
          if (phaseRef.current === "holding") setLevel(lv);
        },
        onPartial(text) {
          if (phaseRef.current === "holding" || phaseRef.current === "polishing") {
            setLiveText(text);
          }
        },
        onFinal(text) {
          if (phaseRef.current === "polishing") {
            setReviewText(text.trim());
          }
        },
        onError(message) {
          sessionRef.current = null;
          transition("idle");
          setCancelling(false);
          setLiveText("");
          setReviewText("");
          setLevel(0);
          showToast(message, 3200);
        },
      });
    },
    [disabled, showToast, transition],
  );

  const enterVoiceMode = useCallback(() => {
    if (disabled) return;
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setVoiceMode(true);
  }, [disabled]);

  const exitVoiceMode = useCallback((focusInput = false) => {
    if (focusInput && onFocusInputRef.current) {
      // Flush synchronously inside the tap gesture so iOS Safari opens the keyboard immediately.
      flushSync(() => setVoiceMode(false));
      onFocusInputRef.current();
    } else {
      setVoiceMode(false);
    }
  }, []);

  const handleConfirmSend = () => {
    const text = reviewText.trim();
    if (!text) return;
    maybeLearnFromEdit(text);
    transition("idle");
    setLiveText("");
    setReviewText("");
    onSendText(text);
  };

  const handleInsertToComposer = () => {
    const text = reviewText.trim();
    if (text) maybeLearnFromEdit(text);
    transition("idle");
    setLiveText("");
    setReviewText("");
    if (text) onInsertText(text);
    exitVoiceMode(true);
  };

  const handleCancelReview = () => {
    cleanupSession();
    rawRecognizedRef.current = "";
    transition("idle");
    setLiveText("");
    setReviewText("");
  };

  const active = enabled && available && voiceMode;

  if (!available) {
    return { active: false, trigger: null, dock: null };
  }

  const overlay =
    phase !== "idle" && typeof document !== "undefined"
      ? createPortal(
          <div className="suyuan-fv-backdrop" data-feishu-voice-overlay={phase} role="dialog" aria-modal="true" aria-label="语音转文字">
            <div className="suyuan-fv-stage">
              <div className="suyuan-fv-bubble" data-cancelling={phase === "holding" && cancelling ? "true" : "false"}>
                {phase === "holding" ? (
                  <>
                    <div className="suyuan-fv-live-text" ref={liveBoxRef} data-feishu-voice-live="">
                      {cancelling ? "松开取消" : liveText || "…"}
                    </div>
                    <div className="suyuan-fv-bubble-foot">
                      <span className="suyuan-fv-polish-tag">{cancelling ? "" : "边说边转文字"}</span>
                      {!cancelling && (
                        <div className="suyuan-fv-wave" aria-hidden="true">
                          {WAVE_WEIGHTS.map((w, i) => {
                            const h = Math.round(4 + Math.max(0.08, level) * 16 * w);
                            return <span key={i} style={{ height: `${h}px` }} />;
                          })}
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <textarea
                      ref={editRef}
                      className="suyuan-fv-edit-area"
                      data-feishu-voice-review=""
                      value={reviewText}
                      onChange={(e) => setReviewText(e.target.value)}
                      placeholder={phase === "polishing" ? "正在整理文字…" : "点击此处可修改文字"}
                      aria-label="转写结果"
                      rows={2}
                    />
                    <div className="suyuan-fv-bubble-foot">
                      <span className="suyuan-fv-polish-tag">
                        {phase === "polishing" ? "正在整理错别字与标点…" : "点击文字可直接修改"}
                      </span>
                    </div>
                  </>
                )}
              </div>
            </div>

            {phase === "holding" ? (
              <>
                <div className="suyuan-fv-hint" data-cancelling={cancelling ? "true" : "false"}>
                  {cancelling ? "松开取消" : "松开转文字，上滑取消"}
                </div>
                <div className="suyuan-fv-dome" data-cancelling={cancelling ? "true" : "false"} aria-hidden="true">
                  <Mic size={30} strokeWidth={1.9} />
                </div>
              </>
            ) : (
              <div className="suyuan-fv-review-dock">
                <div className="suyuan-fv-review-secondary">
                  <button type="button" className="suyuan-fv-sec-btn" data-feishu-voice-cancel="" onClick={handleCancelReview}>
                    <Undo2 size={22} strokeWidth={2} />
                    <span>取消</span>
                  </button>
                  <button
                    type="button"
                    className="suyuan-fv-sec-btn"
                    data-feishu-voice-insert=""
                    disabled={phase === "polishing" || !reviewText.trim()}
                    onClick={handleInsertToComposer}
                  >
                    <PencilLine size={22} strokeWidth={2} />
                    <span>填入输入框</span>
                  </button>
                </div>
                <button
                  type="button"
                  className="suyuan-fv-confirm-btn"
                  data-feishu-voice-send=""
                  disabled={phase === "polishing" || !reviewText.trim()}
                  aria-label="确认发送"
                  onClick={handleConfirmSend}
                >
                  <Check size={30} strokeWidth={2.6} />
                </button>
              </div>
            )}
          </div>,
          document.body,
        )
      : null;

  const toastNode =
    toast && typeof document !== "undefined"
      ? createPortal(
          <div className="suyuan-fv-toast" role="status" data-feishu-voice-toast="">
            <span>{toast.message}</span>
            {toast.undo && (
              <button
                type="button"
                className="suyuan-fv-toast-undo"
                data-feishu-voice-undo=""
                onClick={() => {
                  const u = toast.undo;
                  if (!u) return;
                  void undoAsrCorrection(u);
                  showToast(u.hotword ? `已撤销「${u.hotword}」` : "已撤销", 1600);
                }}
              >
                撤销
              </button>
            )}
          </div>,
          document.body,
        )
      : null;

  const trigger =
    enabled && !voiceMode ? (
      <button
        type="button"
        disabled={disabled}
        data-feishu-voice-btn=""
        aria-label="切换语音输入"
        title="切换语音输入"
        onClick={enterVoiceMode}
        className={cn(
          "suyuan-fv-trigger flex shrink-0 items-center justify-center rounded-full",
          compact ? "size-7" : "size-8",
          triggerClassName,
        )}
      >
        <Mic size={16} className="[&_rect]:fill-current" />
      </button>
    ) : null;

  const dock = (
    <>
      {active && (
        <div className="suyuan-fv-bar relative z-[1] flex items-center gap-2.5" data-feishu-voice-bar="">
          <button
            type="button"
            data-feishu-voice-keyboard=""
            aria-label="切换键盘输入"
            title="切换键盘输入"
            onClick={() => exitVoiceMode(true)}
            className={cn(
              "suyuan-fv-kbd-btn flex size-11 shrink-0 items-center justify-center rounded-[14px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
              ELEVATED_FLOAT,
              ELEVATED_TINT,
            )}
          >
            <KeyboardToggleIcon />
          </button>
          <button
            type="button"
            disabled={disabled}
            data-feishu-voice-hold=""
            data-holding={phase === "holding" ? "true" : "false"}
            aria-label="按住说话转文字"
            title="按住说话，松开转文字确认后发送"
            onTouchStart={(e) => {
              if (disabled) return;
              const touch = e.touches[0];
              if (!touch) return;
              e.stopPropagation();
              lastTouchAtRef.current = Date.now();
              beginHold(touch.clientY);
            }}
            onMouseDown={(e) => {
              if (disabled || e.button !== 0 || Date.now() - lastTouchAtRef.current < 700) return;
              e.preventDefault();
              beginHold(e.clientY);
            }}
            onContextMenu={(e) => e.preventDefault()}
            className={cn(
              "suyuan-fv-hold-bar flex h-11 min-w-0 flex-1 items-center justify-center rounded-[14px] text-[15px] font-semibold tracking-[0.04em] text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:cursor-default disabled:opacity-50",
              ELEVATED_FLOAT,
              ELEVATED_TINT,
            )}
          >
            {phase === "holding" ? "松开 结束" : "按住 说话"}
          </button>
        </div>
      )}
      {overlay}
      {toastNode}
    </>
  );

  return { active, trigger, dock };
}

export function FeishuVoiceControl({
  disabled,
  compact,
  className,
  onSendText,
  onInsertText,
  onFocusInput,
}: {
  disabled: boolean;
  compact?: boolean;
  className?: string;
  onSendText: (text: string) => void;
  onInsertText: (text: string) => void;
  onFocusInput?: () => void;
}) {
  const voice = useFeishuVoice({
    enabled: true,
    disabled,
    compact,
    triggerClassName: className,
    onSendText,
    onInsertText,
    onFocusInput,
  });
  return (
    <>
      {voice.trigger}
      {voice.dock}
    </>
  );
}
