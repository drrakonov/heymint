import { AlertCircle, ArrowLeft, CheckCircle2, Clock3, Lightbulb, LockKeyhole, Send, Sparkles, Target } from "lucide-react";
import { useEffect, useState, useRef } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Button } from "../ui/button";
import api from "@/lib/axios";
import Loader from "../subComponents/Loader";
import axios from "axios";
import ChatAnswer, { type ChatSource } from "./ChatAnswer";

interface SummaryJSON {
    overview: string;
    keyPoints: string[];
    actionItems: string[];
    decisions: string[];
}

interface MeetingDetails {
    title?: string;
    startingTime?: string;
    isProtected?: boolean;
}

function parseSummary(raw: string): SummaryJSON | null {
    try {
        const cleaned = raw.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
        const parsed = JSON.parse(cleaned);
        if (typeof parsed.overview === 'string' && Array.isArray(parsed.keyPoints)) {
            const strings = (value: unknown): string[] => Array.isArray(value)
                ? value.filter((item): item is string => typeof item === 'string')
                : [];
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

function FallbackSummary({ raw }: { raw: string }) {
    const lines = raw.split('\n').map(l => l.replace(/^[-*•]\s*/, '').trim()).filter(l => l.length > 5);
    return (
        <ul className="space-y-3 list-none">
            {lines.map((line, i) => (
                <li key={i} className="flex gap-3">
                    <div className="mt-1.5 h-1.5 w-1.5 rounded-full bg-primary shrink-0" />
                    <p className="text-text-primary text-sm leading-relaxed">{line}</p>
                </li>
            ))}
        </ul>
    );
}

function SectionCard({ icon, title, items, emptyText, accent = false }: { icon: React.ReactNode, title: string, items: string[], emptyText: string, accent?: boolean }) {
    return (
        <div className={`rounded-2xl p-5 ${accent ? 'bg-primary/[.06] border border-primary/20' : 'bg-surface-1/70 border border-border'}`}>
            <h3 className={`text-xs font-bold uppercase tracking-widest mb-4 flex items-center gap-2 ${accent ? 'text-primary' : 'text-text-secondary'}`}>
                {icon} {title}
            </h3>
            {items.length > 0 ? (
                <ul className="space-y-3 list-none">
                    {items.map((item, i) => (
                        <li key={i} className="flex gap-3 items-start">
                            <div className={`mt-1.5 h-1.5 w-1.5 rounded-full shrink-0 ${accent ? 'bg-primary' : 'bg-text-secondary/50'}`} />
                            <p className="text-text-primary text-sm leading-relaxed">{item}</p>
                        </li>
                    ))}
                </ul>
            ) : (
                <p className="text-sm text-text-secondary">{emptyText}</p>
            )}
        </div>
    );
}

export default function MeetingInsights() {
    const navigate = useNavigate();
    const { id } = useParams();
    const [chatInput, setChatInput] = useState("");
    const [isLoading, setIsLoading] = useState(true);
    const [rawSummary, setRawSummary] = useState<string>("");
    const [summary, setSummary] = useState<SummaryJSON | null>(null);
    const [meetingDetails, setMeetingDetails] = useState<MeetingDetails | null>(null);
    const [insightStatus, setInsightStatus] = useState<"no_speech" | "processing" | "ready" | "failed" | "forbidden" | "not-found" | "expired" | "connection-error">("processing");
    const [retryCount, setRetryCount] = useState(0);
    const [activePanel, setActivePanel] = useState<"summary" | "chat">("summary");
    const pageRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const viewport = window.visualViewport;
        const update = () => pageRef.current?.style.setProperty("--insight-viewport-height", `${viewport?.height ?? window.innerHeight}px`);
        update();
        viewport?.addEventListener("resize", update);
        window.addEventListener("resize", update);
        return () => { viewport?.removeEventListener("resize", update); window.removeEventListener("resize", update); };
    }, [isLoading]);

    // Chat state
    const [isChatLoading, setIsChatLoading] = useState(false);
    const [messages, setMessages] = useState<{ sender: "ai" | "user", text: string; sources?: ChatSource[]; error?: boolean }[]>([
        { sender: "ai", text: "Ask about this meeting’s decisions, key points, or next steps. I’ll include sources when available." }
    ]);
    const chatRequest = useRef<AbortController | null>(null);

    useEffect(() => {
        setMessages([{ sender: "ai", text: "Ask about this meeting’s decisions, key points, or next steps. I’ll include sources when available." }]);
        setChatInput("");
        setIsChatLoading(false);
        return () => {
            chatRequest.current?.abort();
            chatRequest.current = null;
        };
    }, [id]);
    
    // Auto-scroll ref
    const chatContainerRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        let cancelled = false;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        setIsLoading(true);
        setInsightStatus("processing");

        const fetchSummary = async (isFirstRequest = false) => {
            try {
                const res = await api.get(`/api/meeting/summary/${id}`);
                if (cancelled) return;

                if (res.data.success) {
                    setRawSummary(res.data.summary);
                    setSummary(parseSummary(res.data.summary));
                    setMeetingDetails(res.data.meeting);
                    setInsightStatus("ready");
                    return;
                }

                setMeetingDetails(res.data.meeting);
                if (res.data.status === "no_speech") { setInsightStatus("no_speech"); return; }
                if (res.data.status === "failed") {
                    setInsightStatus("failed");
                    return;
                }
                setInsightStatus("processing");
                retryTimer = setTimeout(() => fetchSummary(), 5000);
            } catch (err: unknown) {
                if (cancelled) return;
                console.error("Failed to fetch summary:", err);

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

        fetchSummary(true);
        return () => {
            cancelled = true;
            if (retryTimer) clearTimeout(retryTimer);
        };
    }, [id, retryCount]);

    // Scroll to bottom whenever messages change
    useEffect(() => {
        if (chatContainerRef.current) {
            chatContainerRef.current.scrollTop = chatContainerRef.current.scrollHeight;
        }
    }, [messages, isChatLoading]);

    const handleSendMessage = async () => {
        if (!chatInput.trim() || chatInput.trim().length > 2000 || chatRequest.current || isChatLoading || insightStatus !== "ready") return;
        
        const userText = chatInput.trim();
        setChatInput("");
        setMessages(prev => [...prev, { sender: "user", text: userText }]);
        setIsChatLoading(true);
        const request = new AbortController();
        chatRequest.current = request;

        try {
            const res = await api.post(`/api/meeting/chat/${id}`, { question: userText }, { timeout: 60_000, signal: request.signal });
            if (request.signal.aborted) return;
            if (res.data.success) {
                setMessages(prev => [...prev, { sender: "ai", text: res.data.answer, sources: Array.isArray(res.data.sources) ? res.data.sources : [] }]);
            } else {
                setMessages(prev => [...prev, { sender: "ai", text: "I couldn't produce an answer. Please try again.", error: true }]);
            }
        } catch (err) {
            if (request.signal.aborted) return;
            const status = axios.isAxiosError(err) ? err.response?.status : undefined;
            const text = status === 429 ? "Too many questions. Please wait a few minutes before asking again."
                : status === 403 ? "You no longer have access to this meeting's chat."
                : status === 502 ? "I couldn't produce a reliable answer. Try rephrasing your question."
                : "Meeting chat is temporarily unavailable. Please try again shortly.";
            setMessages(prev => [...prev, { sender: "ai", text, error: true }]);
        } finally {
            if (chatRequest.current === request) {
                chatRequest.current = null;
                setIsChatLoading(false);
            }
        }
    };

    if (isLoading) return <Loader />

    if (insightStatus === "forbidden" || insightStatus === "not-found" || insightStatus === "expired") {
        const isForbidden = insightStatus === "forbidden";
        return (
            <div className="mint-app-bg flex min-h-screen items-center justify-center p-4 text-text-primary">
                <div className="matte-panel w-full max-w-md rounded-[28px] p-8 text-center">
                    <div className="mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
                        {isForbidden ? <LockKeyhole size={22} /> : <AlertCircle size={22} />}
                    </div>
                    <h1 className="text-xl font-bold">{isForbidden ? "Participant access required" : insightStatus === "expired" ? "Meeting expired" : "Meeting not found"}</h1>
                    <p className="mt-3 text-sm leading-relaxed text-text-secondary">
                        {isForbidden
                            ? "Only the host and past participants can access insights for this protected meeting."
                            : insightStatus === "expired" ? "Nobody started this meeting within 24 hours of its scheduled time, so there are no insights." : "This meeting may have been removed or the link is incorrect."}
                    </p>
                    <Button onClick={() => navigate('/dashboard/meetings')} className="mint-button mt-6 rounded-full">
                        Back to meetings
                    </Button>
                </div>
            </div>
        );
    }

    return (
        <div ref={pageRef} className={`insights-page mint-app-bg min-h-dvh p-4 font-sans text-text-primary md:p-8 ${activePanel === "chat" ? "insights-chat-mode" : ""}`}>
            <div className="insights-header w-full max-w-7xl mx-auto mb-5 flex shrink-0 items-center justify-between">
                <div className="flex items-center gap-4">
                    <Button
                        aria-label="Back to meetings"
                        variant="ghost"
                        onClick={() => navigate('/dashboard/meetings')}
                        className="surface-control h-10 w-10 p-0"
                    >
                        <ArrowLeft size={20} />
                    </Button>
                    <div><span className="eyebrow">Meeting memory</span><h1 className="mt-1 text-2xl font-semibold tracking-tight">Insights</h1></div>
                </div>
            </div>

            <div className="insights-tabs" aria-label="Insights view">
                <button aria-pressed={activePanel === "summary"} onClick={() => setActivePanel("summary")}>Summary</button>
                <button aria-pressed={activePanel === "chat"} onClick={() => setActivePanel("chat")}>Ask the meeting</button>
            </div>
            <div className="insights-grid w-full max-w-7xl mx-auto grid grid-cols-1 lg:grid-cols-12 gap-5 lg:gap-8">
                
                {/* LEFT PANEL */}
                <div className={`min-w-0 break-words lg:col-span-7 space-y-6 ${activePanel !== "summary" ? "insights-hidden-mobile" : ""}`}>
                    {/* Details */}
                    <div className="matte-panel rounded-[26px] p-5 sm:p-8">
                        <h2 className="text-text-secondary text-xs font-bold uppercase tracking-widest mb-3">Details</h2>
                        <h3 className="text-xl font-bold mb-5">{meetingDetails?.title || "Meeting"}</h3>
                        
                        <div className="flex flex-wrap gap-8 text-sm text-text-secondary">
                            <div>
                                <span className="block mb-1 opacity-70">Date</span>
                                <span className="text-text-primary font-medium">
                                    {meetingDetails?.startingTime ? new Date(meetingDetails.startingTime).toLocaleDateString() : "Unknown"}
                                </span>
                            </div>
                            <div>
                                <span className="block mb-1 opacity-70">Type</span>
                                <span className="text-text-primary font-medium">{meetingDetails?.isProtected ? "Protected" : "Free"}</span>
                            </div>
                        </div>
                    </div>

                    {/* Summary */}
                    <div className="matte-panel rounded-[26px] p-5 sm:p-8">
                        <h2 className="text-text-secondary text-xs font-bold uppercase tracking-widest mb-6 flex items-center gap-2">
                            <Sparkles size={14} className="text-primary" /> 
                            AI Summary
                        </h2>
                        
                        {insightStatus === "no_speech" ? (
                            <div role="status" className="rounded-xl border border-white/10 p-5">
                                <p className="font-semibold">No speech detected</p>
                                <p className="mt-2 text-sm text-text-secondary">There was no usable speech in the transcript. Summary and chat are unavailable. Check your microphone before your next meeting.</p>
                            </div>
                        ) : insightStatus === "connection-error" ? (
                            <div role="alert" className="rounded-xl border border-white/10 bg-white/[.03] p-5">
                                <p className="text-sm font-semibold">We couldn’t load these insights.</p>
                                <p className="mt-2 text-sm text-text-secondary">Check your connection and try again.</p>
                                <Button onClick={() => setRetryCount(count => count + 1)} className="surface-control mt-4">Try again</Button>
                            </div>
                        ) : insightStatus === "processing" ? (
                            <div className="flex items-start gap-3 rounded-lg border border-primary/15 bg-primary/5 p-5">
                                <Clock3 size={18} className="mt-0.5 shrink-0 text-primary animate-pulse" />
                                <div>
                                    <p className="text-sm font-semibold text-text-primary">Generating meeting insights</p>
                                    <p className="mt-1 text-sm leading-relaxed text-text-secondary">The recording is being processed and transcribed by speaker. This page updates automatically.</p>
                                </div>
                            </div>
                        ) : insightStatus === "failed" ? (
                            <div className="flex items-start gap-3 rounded-lg border border-red-500/20 bg-red-500/5 p-5">
                                <AlertCircle size={18} className="mt-0.5 shrink-0 text-red-400" />
                                <div>
                                    <p className="text-sm font-semibold text-text-primary">Insights could not be generated</p>
                                    <p className="mt-1 text-sm leading-relaxed text-text-secondary">Processing failed for this meeting. Its summary and chat are unavailable.</p>
                                </div>
                            </div>
                        ) : !rawSummary ? (
                            <p className="text-text-secondary italic">No spoken content was found for this meeting.</p>
                        ) : summary ? (
                            <div className="space-y-6">
                                {/* Overview */}
                                <div className="text-text-primary text-sm leading-relaxed border-l-2 border-primary pl-4">
                                    {summary.overview}
                                </div>

                                {/* Key Points */}
                                <SectionCard
                                    icon={<Lightbulb size={12} />}
                                    title="Key Points"
                                    items={summary.keyPoints}
                                    emptyText="No key points identified."
                                />

                                {/* Action Items */}
                                <SectionCard
                                    icon={<Target size={12} />}
                                    title="Action Items"
                                    items={summary.actionItems}
                                    emptyText="No action items."
                                    accent
                                />

                                {/* Decisions */}
                                <SectionCard
                                    icon={<CheckCircle2 size={12} />}
                                    title="Decisions Made"
                                    items={summary.decisions}
                                    emptyText="No decisions recorded."
                                />
                            </div>
                        ) : (
                            <FallbackSummary raw={rawSummary} />
                        )}
                    </div>
                </div>

                {/* RIGHT PANEL: Chat */}
                <div className={`insights-chat-column min-w-0 lg:col-span-5 ${activePanel !== "chat" ? "insights-hidden-mobile" : ""}`}>
                    <div className="insights-chat matte-panel flex flex-col overflow-hidden rounded-[20px]">
                        
                        <div className="flex shrink-0 items-center justify-between border-b border-border p-4">
                            <h2 className="text-sm font-bold text-text-primary flex items-center gap-2">
                                <Sparkles size={16} className="text-primary" /> Ask AI
                            </h2>
                        </div>

                        <div 
                            ref={chatContainerRef}
                            className="chat-scroll flex-1 space-y-5 overflow-y-auto p-3 sm:p-5"
                        >
                            {insightStatus !== "ready" ? (
                                <div className="flex h-full items-center justify-center text-center">
                                    <div className="max-w-xs">
                                        <Sparkles size={22} className="mx-auto mb-3 text-primary/70" />
                                        <p className="text-sm text-text-secondary">
                                            {insightStatus === "no_speech" ? "Meeting chat is unavailable because no speech was detected." : insightStatus === "failed" ? "Meeting chat is unavailable because processing failed." : insightStatus === "connection-error" ? "Reconnect and load the insights to use meeting chat." : "Meeting chat will be ready when the transcript has finished processing."}
                                        </p>
                                    </div>
                                </div>
                            ) : messages.map((msg, idx) => (
                                <div key={idx} className={`flex gap-3 ${msg.sender === 'user' ? 'flex-row-reverse' : 'flex-row'}`}>
                                    <div className={`h-8 w-8 rounded-md flex items-center justify-center shrink-0 text-xs font-bold ${msg.sender === 'user' ? 'bg-surface-1 border border-border text-text-primary' : 'bg-primary text-primary-foreground'}`}>
                                        {msg.sender === 'user' ? 'U' : <Sparkles size={14} />}
                                    </div>
                                    <div className={`min-w-0 flex-1 p-3 sm:p-4 rounded-2xl max-w-[calc(100%_-_44px)] break-words text-sm leading-relaxed ${
                                        msg.sender === 'user'
                                            ? 'bg-surface-1 border border-border text-text-primary whitespace-pre-wrap'
                                            : msg.error ? 'bg-danger/10 border border-danger/25 text-text-primary' : 'bg-surface/80 border border-border text-text-primary'
                                    }`}>
                                        {msg.sender === 'user' ? msg.text : <ChatAnswer text={msg.text} sources={msg.sources}/>}
                                    </div>
                                </div>
                            ))}
                            
                            {isChatLoading && (
                                <div className="flex gap-3 flex-row">
                                    <div className="h-8 w-8 rounded-md flex items-center justify-center shrink-0 text-xs font-bold bg-primary text-primary-foreground">
                                        <Sparkles size={14} />
                                    </div>
                                    <div className="p-3 rounded-lg bg-primary/10 border border-primary/20 flex items-center gap-1.5">
                                        <div className="w-1.5 h-1.5 rounded-full bg-primary/60 animate-bounce" style={{ animationDelay: '0ms' }} />
                                        <div className="w-1.5 h-1.5 rounded-full bg-primary/60 animate-bounce" style={{ animationDelay: '150ms' }} />
                                        <div className="w-1.5 h-1.5 rounded-full bg-primary/60 animate-bounce" style={{ animationDelay: '300ms' }} />
                                    </div>
                                </div>
                            )}
                        </div>

                        {insightStatus === "ready" && messages.length === 1 && (
                            <div className="chat-suggestions flex shrink-0 flex-wrap gap-2 px-4 pb-4">
                                {["What did we decide?", "What are the next steps?", "Summarize the key points"].map((question) => (
                                    <button
                                        key={question}
                                        onClick={() => setChatInput(question)}
                                        className="hollow-pill px-4 py-2 text-xs"
                                    >
                                        {question}
                                    </button>
                                ))}
                            </div>
                        )}
                        <div className="chat-composer shrink-0 border-t border-border p-3 sm:p-4">
                            <div className="relative">
                                <input 
                                    type="text" 
                                    maxLength={2000}
                                    value={chatInput}
                                    onChange={(e) => setChatInput(e.target.value)}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) handleSendMessage();
                                    }}
                                    placeholder={insightStatus === "ready" ? "Ask anything about the meeting..." : insightStatus === "no_speech" ? "No speech detected" : "Waiting for meeting insights..."}
                                    aria-label="Ask about this meeting"
                                    className="surface-input w-full py-3 pl-4 pr-12 text-sm"
                                    disabled={isChatLoading || insightStatus !== "ready"}
                                />
                                <button 
                                    aria-label="Send message"
                                    onClick={handleSendMessage}
                                    disabled={!chatInput.trim() || isChatLoading || insightStatus !== "ready"}
                                    className="absolute right-1 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center bg-primary text-primary-foreground rounded-md disabled:opacity-50 disabled:bg-surface-1 disabled:text-text-secondary transition-colors"
                                >
                                    <Send size={14} />
                                </button>
                            </div>
                            <p className="mt-2 text-[10px] text-text-secondary">Answers use this meeting’s sources. Check important details.{chatInput.length > 1800 && <span className="float-right tabular-nums">{chatInput.length}/2000</span>}</p>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}
