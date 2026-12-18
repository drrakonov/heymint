import { useEffect, useRef } from "react";
import { AlertCircle, Clock3, Send, Sparkles } from "lucide-react";
import { Button } from "../ui/button";
import ChatAnswer, { type ChatSource } from "./ChatAnswer";

export interface ChatMessage {
  sender: "ai" | "user";
  text: string;
  sources?: ChatSource[];
  error?: boolean;
}

export type InsightStatus =
  | "no_speech"
  | "processing"
  | "ready"
  | "failed"
  | "forbidden"
  | "not-found"
  | "expired"
  | "connection-error";

interface MeetingChatProps {
  insightStatus: InsightStatus;
  isPartial?: boolean;
  messages: ChatMessage[];
  isChatLoading: boolean;
  chatInput: string;
  onChatInputChange: (value: string) => void;
  onSendMessage: () => void;
  onRetryFetch: () => void;
}

const SUGGESTED_QUESTIONS = [
  "What did we decide?",
  "What are the next steps?",
  "Summarize the key points",
] as const;

export default function MeetingChat({
  insightStatus,
  isPartial = false,
  messages,
  isChatLoading,
  chatInput,
  onChatInputChange,
  onSendMessage,
  onRetryFetch,
}: MeetingChatProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, isChatLoading]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 144)}px`;
  }, [chatInput]);

  const handleSuggestionClick = (question: string) => {
    onChatInputChange(question);
    textareaRef.current?.focus();
  };

  const canSend =
    Boolean(chatInput.trim()) &&
    !isChatLoading &&
    insightStatus === "ready";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        className="chat-scroll flex-1 overflow-y-auto px-4 sm:px-6"
      >
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col py-6 sm:py-8">
          {insightStatus !== "ready" ? (
            <div className="my-auto flex flex-col items-center py-12 text-center">
              <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-surface-1 text-primary">
                {insightStatus === "processing" ? (
                  <Clock3 size={20} className="animate-pulse" aria-hidden="true" />
                ) : insightStatus === "failed" || insightStatus === "connection-error" ? (
                  <AlertCircle size={20} className="text-danger" aria-hidden="true" />
                ) : (
                  <Sparkles size={20} aria-hidden="true" />
                )}
              </div>
              <p className="max-w-sm text-sm leading-relaxed text-text-secondary">
                {insightStatus === "no_speech"
                  ? "Meeting chat is unavailable because no speech was detected."
                  : insightStatus === "failed"
                    ? "Meeting chat is unavailable because processing failed."
                    : insightStatus === "connection-error"
                      ? "Reconnect and load the insights to use meeting chat."
                      : "Meeting chat will be ready when the transcript has finished processing."}
              </p>
              {insightStatus === "connection-error" && (
                <Button onClick={onRetryFetch} className="surface-control mt-5 px-5">
                  Try again
                </Button>
              )}
            </div>
          ) : (
            <div className="space-y-6">
              {messages.map((msg, idx) =>
                msg.sender === "user" ? (
                  <div key={idx} className="flex flex-row-reverse gap-3">
                    <div
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-1 text-xs font-semibold text-text-primary"
                      aria-hidden="true"
                    >
                      U
                    </div>
                    <div className="min-w-0 max-w-[82%] rounded-2xl border border-border bg-surface-1 px-4 py-3 text-sm leading-relaxed text-text-primary whitespace-pre-wrap break-words sm:max-w-[75%]">
                      {msg.text}
                    </div>
                  </div>
                ) : (
                  <div key={idx} className="flex flex-row gap-3">
                    <div
                      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold ${
                        msg.error
                          ? "border border-danger/30 bg-danger/10 text-danger"
                          : "bg-primary text-primary-foreground"
                      }`}
                      aria-hidden="true"
                    >
                      {msg.error ? <AlertCircle size={14} /> : <Sparkles size={14} />}
                    </div>
                    <div
                      role={msg.error ? "alert" : undefined}
                      className={`min-w-0 flex-1 rounded-2xl border px-4 py-3.5 text-sm leading-relaxed text-text-primary break-words sm:px-5 sm:py-4 ${
                        msg.error
                          ? "border-danger/25 bg-danger/10"
                          : "border-border bg-surface/80"
                      }`}
                    >
                      <ChatAnswer text={msg.text} sources={msg.sources} />
                    </div>
                  </div>
                )
              )}

              {isChatLoading && (
                <div role="status" aria-label="Generating answer" className="flex flex-row gap-3">
                  <div
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground"
                    aria-hidden="true"
                  >
                    <Sparkles size={14} />
                  </div>
                  <div className="flex items-center gap-1.5 rounded-xl border border-primary/20 bg-primary/10 px-3.5 py-3">
                    <span className="h-1.5 w-1.5 rounded-full bg-primary/70 animate-bounce" style={{ animationDelay: "0ms" }} />
                    <span className="h-1.5 w-1.5 rounded-full bg-primary/70 animate-bounce" style={{ animationDelay: "150ms" }} />
                    <span className="h-1.5 w-1.5 rounded-full bg-primary/70 animate-bounce" style={{ animationDelay: "300ms" }} />
                    <span className="sr-only">Generating response…</span>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="chat-composer shrink-0 border-t border-border/80 bg-[#090a0b]/95 px-4 pt-3 backdrop-blur-md sm:px-6">
        <div className="mx-auto w-full max-w-3xl">
          {insightStatus === "ready" && messages.length === 1 && (
            <div className="chat-suggestions mb-3 flex flex-wrap gap-2">
              {SUGGESTED_QUESTIONS.map((question) => (
                <button
                  key={question}
                  type="button"
                  onClick={() => handleSuggestionClick(question)}
                  className="hollow-pill px-4 py-2 text-xs"
                >
                  {question}
                </button>
              ))}
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              onSendMessage();
            }}
          >
            <div className="flex items-end gap-2 rounded-2xl border border-border bg-surface-1 p-1.5 pl-4 transition-colors focus-within:border-[#464a52] has-[textarea:focus-visible]:ring-2 has-[textarea:focus-visible]:ring-white/20">
              <textarea
                ref={textareaRef}
                rows={1}
                maxLength={2000}
                value={chatInput}
                onChange={(e) => onChatInputChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    onSendMessage();
                  }
                }}
                placeholder={
                  insightStatus === "ready"
                    ? "Ask anything about the meeting…"
                    : insightStatus === "no_speech"
                      ? "No speech detected"
                      : "Waiting for meeting insights…"
                }
                aria-label="Ask about this meeting"
                disabled={isChatLoading || insightStatus !== "ready"}
                className="max-h-[144px] min-h-[40px] w-full resize-none bg-transparent py-2 text-base text-text-primary placeholder:text-text-secondary/80 focus:outline-none disabled:opacity-50 sm:text-sm"
              />
              <button
                type="submit"
                aria-label="Send message"
                disabled={!canSend}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground transition-colors hover:bg-accent-hover disabled:bg-surface-2 disabled:text-text-secondary disabled:opacity-50"
              >
                <Send size={15} aria-hidden="true" />
              </button>
            </div>
            <p className="mt-2 flex items-center justify-between gap-2 px-1 text-[11px] text-text-secondary">
              <span>
                {isPartial
                  ? "Answers use processed recordings from this meeting so far. Unrecorded or in-progress parts aren’t included."
                  : "Answers use this meeting’s sources. Check important details."}
              </span>
              {chatInput.length > 1800 && (
                <span className="shrink-0 tabular-nums">{chatInput.length}/2000</span>
              )}
            </p>
          </form>
        </div>
      </div>
    </div>
  );
}
