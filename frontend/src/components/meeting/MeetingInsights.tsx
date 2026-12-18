import { AlertCircle, ArrowLeft, Clock3, FileText, LockKeyhole, MessageSquareText } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useNavigate, useParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import api from "@/lib/axios";
import Loader from "../subComponents/Loader";
import { Button } from "../ui/button";
import MeetingChat, { type ChatMessage, type InsightStatus } from "./MeetingChat";
import MeetingSummary, { type SummaryJSON } from "./MeetingSummary";

interface MeetingDetails {
  title?: string;
  startingTime?: string;
  isProtected?: boolean;
  isComplete?: boolean;
}

export interface InsightsMeta {
  isComplete: boolean;
  isPartial: boolean;
  isRecording: boolean;
  isProcessingMore: boolean;
  hasFailedSegments: boolean;
  completedSegments: number;
}

const INITIAL_CHAT_MESSAGE: ChatMessage = {
  sender: "ai",
  text: "Ask about this meeting’s decisions, key points, or next steps. I’ll include sources when available.",
};

function parseSummary(raw: string): SummaryJSON | null {
  try {
    const cleaned = raw.replace(/```json\s*/g, "").replace(/```\s*/g, "").trim();
    const parsed = JSON.parse(cleaned);
    if (typeof parsed.overview === "string" && Array.isArray(parsed.keyPoints)) {
      const strings = (value: unknown): string[] =>
        Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
      return {
        overview: parsed.overview,
        keyPoints: strings(parsed.keyPoints),
        actionItems: strings(parsed.actionItems),
        decisions: strings(parsed.decisions),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function formatMeetingDate(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date);
}

export default function MeetingInsights() {
  const navigate = useNavigate();
  const { id } = useParams();
  const tabId = useId();

  const [activeView, setActiveView] = useState<"chat" | "summary">("chat");
  const [isLoading, setIsLoading] = useState(true);
  const [rawSummary, setRawSummary] = useState("");
  const [summary, setSummary] = useState<SummaryJSON | null>(null);
  const [meetingDetails, setMeetingDetails] = useState<MeetingDetails | null>(null);
  const [insightsMeta, setInsightsMeta] = useState<InsightsMeta | null>(null);
  const [insightStatus, setInsightStatus] = useState<InsightStatus>("processing");
  const [retryCount, setRetryCount] = useState(0);

  const [chatInput, setChatInput] = useState("");
  const [isChatLoading, setIsChatLoading] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([INITIAL_CHAT_MESSAGE]);

  const chatRequest = useRef<AbortController | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const lastSummaryRef = useRef<string>("");

  useEffect(() => {
    const viewport = window.visualViewport;
    const update = () => {
      pageRef.current?.style.setProperty(
        "--insight-viewport-height",
        `${viewport?.height ?? window.innerHeight}px`
      );
    };
    update();
    viewport?.addEventListener("resize", update);
    window.addEventListener("resize", update);
    return () => {
      viewport?.removeEventListener("resize", update);
      window.removeEventListener("resize", update);
    };
  }, [isLoading]);

  useEffect(() => {
    chatRequest.current?.abort();
    chatRequest.current = null;
    setMessages([INITIAL_CHAT_MESSAGE]);
    setChatInput("");
    setIsChatLoading(false);
    setActiveView("chat");
    lastSummaryRef.current = "";
    return () => {
      chatRequest.current?.abort();
      chatRequest.current = null;
    };
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    setIsLoading(true);
    setInsightStatus("processing");
    setRawSummary("");
    setSummary(null);
    setInsightsMeta(null);

    const fetchSummary = async (isFirstRequest = false) => {
      try {
        const res = await api.get(`/api/meeting/summary/${id}`);
        if (cancelled) return;

        const meta = (res.data.insightsMeta ?? null) as InsightsMeta | null;
        setInsightsMeta(meta);
        setMeetingDetails(res.data.meeting);

        if (res.data.success) {
          const nextSummary = String(res.data.summary || "");
          if (lastSummaryRef.current && lastSummaryRef.current !== nextSummary) {
            toast.success("Insights updated with a newly processed recording.", {
              id: "insights-updated",
            });
          }
          lastSummaryRef.current = nextSummary;
          setRawSummary(nextSummary);
          setSummary(parseSummary(nextSummary));
          setInsightStatus("ready");

          // Keep refreshing quietly while the meeting is ongoing or newer segments are still recording/processing.
          if (meta && (meta.isPartial || meta.isProcessingMore || meta.isRecording)) {
            retryTimer = setTimeout(() => void fetchSummary(false), 5000);
          }
          return;
        }

        if (res.data.status === "no_speech") {
          setInsightStatus("no_speech");
          return;
        }
        if (res.data.status === "failed") {
          setInsightStatus("failed");
          return;
        }
        setInsightStatus("processing");
        retryTimer = setTimeout(() => void fetchSummary(false), 5000);
      } catch (err: unknown) {
        if (cancelled) return;
        console.error("Failed to fetch summary:", err);

        // If we already have partial insights loaded, keep them visible and retry quietly on transient errors.
        const status = axios.isAxiosError(err) ? err.response?.status : undefined;
        if (lastSummaryRef.current && status !== 403 && status !== 404 && status !== 410) {
          retryTimer = setTimeout(() => void fetchSummary(false), 8000);
          return;
        }

        if (axios.isAxiosError(err) && err.response?.status === 403) {
          setInsightStatus("forbidden");
        } else if (axios.isAxiosError(err) && err.response?.status === 410) {
          setInsightStatus("expired");
        } else if (axios.isAxiosError(err) && err.response?.status === 404) {
          setInsightStatus("not-found");
        } else if (axios.isAxiosError(err) && err.response?.data?.status === "failed") {
          setMeetingDetails(err.response.data.meeting as MeetingDetails);
          setInsightStatus("failed");
        } else {
          setInsightStatus("connection-error");
        }
      } finally {
        if (isFirstRequest && !cancelled) setIsLoading(false);
      }
    };

    void fetchSummary(true);
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [id, retryCount]);

  const handleBack = () => {
    if (window.history.state?.idx > 0) {
      navigate(-1);
    } else {
      navigate("/dashboard/meetings?tab=past");
    }
  };

  const handleSendMessage = async () => {
    const userText = chatInput.trim();
    if (
      !userText ||
      userText.length > 2000 ||
      chatRequest.current ||
      isChatLoading ||
      insightStatus !== "ready"
    ) {
      return;
    }

    setChatInput("");
    setMessages((prev) => [...prev, { sender: "user", text: userText }]);
    setIsChatLoading(true);
    const request = new AbortController();
    chatRequest.current = request;

    try {
      const res = await api.post(
        `/api/meeting/chat/${id}`,
        { question: userText },
        { timeout: 60_000, signal: request.signal }
      );
      if (request.signal.aborted) return;
      if (res.data.success) {
        setMessages((prev) => [
          ...prev,
          {
            sender: "ai",
            text: res.data.answer,
            sources: Array.isArray(res.data.sources) ? res.data.sources : [],
          },
        ]);
      } else {
        setMessages((prev) => [
          ...prev,
          { sender: "ai", text: "I couldn’t produce an answer. Please try again.", error: true },
        ]);
      }
    } catch (err) {
      if (request.signal.aborted) return;
      const status = axios.isAxiosError(err) ? err.response?.status : undefined;
      const text =
        status === 429
          ? "Too many questions. Please wait a few minutes before asking again."
          : status === 403
            ? "You no longer have access to this meeting’s chat."
            : status === 502
              ? "I couldn’t produce a reliable answer. Try rephrasing your question."
              : "Meeting chat is temporarily unavailable. Please try again shortly.";
      setMessages((prev) => [...prev, { sender: "ai", text, error: true }]);
    } finally {
      if (chatRequest.current === request) {
        chatRequest.current = null;
        setIsChatLoading(false);
      }
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const order: ("chat" | "summary")[] = ["chat", "summary"];
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % order.length
        : event.key === "ArrowLeft"
          ? (index + order.length - 1) % order.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? order.length - 1
              : -1;
    if (next < 0) return;
    event.preventDefault();
    setActiveView(order[next]);
    tabRefs.current[next]?.focus();
  };

  if (isLoading) return <Loader />;

  if (insightStatus === "forbidden" || insightStatus === "not-found" || insightStatus === "expired") {
    const isForbidden = insightStatus === "forbidden";
    return (
      <div className="mint-app-bg flex min-h-dvh items-center justify-center p-4 text-text-primary">
        <div className="matte-panel w-full max-w-md rounded-[28px] p-8 text-center">
          <div className="mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
            {isForbidden ? <LockKeyhole size={22} aria-hidden="true" /> : <AlertCircle size={22} aria-hidden="true" />}
          </div>
          <h1 className="text-xl font-bold">
            {isForbidden
              ? "Participant access required"
              : insightStatus === "expired"
                ? "Meeting expired"
                : "Meeting not found"}
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-text-secondary">
            {isForbidden
              ? "Only the host and past participants can access insights for this protected meeting."
              : insightStatus === "expired"
                ? "Nobody started this meeting within 24 hours of its scheduled time, so there are no insights."
                : "This meeting may have been removed or the link is incorrect."}
          </p>
          <Button onClick={handleBack} className="mint-button mt-6 rounded-full">
            Go back
          </Button>
        </div>
      </div>
    );
  }

  const formattedDate = formatMeetingDate(meetingDetails?.startingTime);
  const partialNotice =
    insightStatus === "ready" && insightsMeta
      ? insightsMeta.isProcessingMore
        ? "Processing a newly stopped recording segment — showing completed insights so far."
        : insightsMeta.isRecording
          ? "Recording is active — summary and AI answers currently cover previously processed segments."
          : !insightsMeta.isComplete
            ? "Meeting in progress — summary and AI answers reflect recorded and processed portions so far."
            : insightsMeta.hasFailedSegments
              ? "A later recording segment could not be processed. Previously completed portions remain available."
              : null
      : null;

  return (
    <div
      ref={pageRef}
      className={`mint-app-bg flex flex-col font-sans text-text-primary ${
        activeView === "chat"
          ? "h-[var(--insight-viewport-height,100dvh)] overflow-hidden"
          : "min-h-dvh"
      }`}
    >
      <header className="sticky top-0 z-30 shrink-0 border-b border-border/80 bg-[#090a0b]/92 backdrop-blur-md">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:flex-nowrap sm:px-6 lg:px-8">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <Button
              type="button"
              aria-label="Back to previous page"
              variant="ghost"
              onClick={handleBack}
              className="surface-control h-10 w-10 shrink-0 p-0"
            >
              <ArrowLeft size={18} aria-hidden="true" />
            </Button>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold tracking-tight text-text-primary sm:text-xl">
                Insights
              </h1>
              <p className="flex items-center gap-2 truncate text-xs text-text-secondary">
                <span className="truncate text-text-primary/90">{meetingDetails?.title || "Meeting"}</span>
                {formattedDate && (
                  <>
                    <span className="text-border" aria-hidden="true">/</span>
                    <span className="shrink-0">{formattedDate}</span>
                  </>
                )}
                <span className="text-border" aria-hidden="true">/</span>
                <span className="shrink-0">{meetingDetails?.isProtected ? "Protected" : "Free"}</span>
              </p>
            </div>
          </div>

          <div
            role="tablist"
            aria-label="Insights view"
            className="insights-switcher w-full shrink-0 sm:w-auto"
          >
            <button
              ref={(el) => {
                tabRefs.current[0] = el;
              }}
              type="button"
              role="tab"
              id={`${tabId}-chat`}
              aria-controls={`${tabId}-panel`}
              aria-selected={activeView === "chat"}
              tabIndex={activeView === "chat" ? 0 : -1}
              onClick={() => setActiveView("chat")}
              onKeyDown={(e) => handleTabKeyDown(e, 0)}
              className="insights-switcher-btn"
            >
              <MessageSquareText size={15} aria-hidden="true" />
              <span>Chat</span>
            </button>
            <button
              ref={(el) => {
                tabRefs.current[1] = el;
              }}
              type="button"
              role="tab"
              id={`${tabId}-summary`}
              aria-controls={`${tabId}-panel`}
              aria-selected={activeView === "summary"}
              tabIndex={activeView === "summary" ? 0 : -1}
              onClick={() => setActiveView("summary")}
              onKeyDown={(e) => handleTabKeyDown(e, 1)}
              className="insights-switcher-btn"
            >
              <FileText size={15} aria-hidden="true" />
              <span>Summary</span>
            </button>
          </div>
        </div>
      </header>

      {partialNotice && (
        <div
          role="status"
          aria-live="polite"
          className="shrink-0 border-b border-primary/15 bg-primary/[.06] px-4 py-2 text-xs text-text-secondary sm:px-6"
        >
          <div className="mx-auto flex max-w-5xl items-center gap-2">
            <Clock3 size={13} className="shrink-0 text-primary" aria-hidden="true" />
            <span>{partialNotice}</span>
          </div>
        </div>
      )}

      <main
        id={`${tabId}-panel`}
        role="tabpanel"
        aria-labelledby={`${tabId}-${activeView}`}
        className={activeView === "chat" ? "flex min-h-0 flex-1 flex-col" : "flex-1"}
      >
        {activeView === "chat" ? (
          <MeetingChat
            insightStatus={insightStatus}
            isPartial={Boolean(insightsMeta?.isPartial)}
            messages={messages}
            isChatLoading={isChatLoading}
            chatInput={chatInput}
            onChatInputChange={setChatInput}
            onSendMessage={() => void handleSendMessage()}
            onRetryFetch={() => setRetryCount((count) => count + 1)}
          />
        ) : (
          <MeetingSummary
            insightStatus={insightStatus}
            insightsMeta={insightsMeta}
            rawSummary={rawSummary}
            summary={summary}
            onRetryFetch={() => setRetryCount((count) => count + 1)}
          />
        )}
      </main>
    </div>
  );
}
