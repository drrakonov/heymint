import { AlertCircle, CheckCircle2, Clock3, Lightbulb, Target } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "../ui/button";
import type { InsightStatus } from "./MeetingChat";
import type { InsightsMeta } from "./MeetingInsights";

export interface SummaryJSON {
  overview: string;
  keyPoints: string[];
  actionItems: string[];
  decisions: string[];
}

interface MeetingSummaryProps {
  insightStatus: InsightStatus;
  insightsMeta?: InsightsMeta | null;
  rawSummary: string;
  summary: SummaryJSON | null;
  onRetryFetch: () => void;
}

function FallbackSummary({ raw }: { raw: string }) {
  const lines = raw
    .split("\n")
    .map((l) => l.replace(/^[-*•]\s*/, "").trim())
    .filter((l) => l.length > 5);

  return (
    <ul className="space-y-3.5 list-none">
      {lines.map((line, i) => (
        <li key={i} className="flex items-start gap-3">
          <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
          <p className="max-w-[70ch] text-sm leading-relaxed text-text-primary sm:text-[15px]">{line}</p>
        </li>
      ))}
    </ul>
  );
}

function SummarySection({
  icon,
  title,
  items,
  emptyText,
  accent = false,
}: {
  icon: ReactNode;
  title: string;
  items: string[];
  emptyText: string;
  accent?: boolean;
}) {
  return (
    <section
      className={`rounded-2xl border p-5 sm:p-6 ${
        accent
          ? "border-primary/20 bg-primary/[.05]"
          : "border-border bg-surface-1/60"
      }`}
    >
      <h2
        className={`mb-4 flex items-center gap-2 text-xs font-semibold tracking-wide ${
          accent ? "text-primary" : "text-text-secondary"
        }`}
      >
        <span aria-hidden="true">{icon}</span>
        <span>{title}</span>
      </h2>
      {items.length > 0 ? (
        <ul className="space-y-3 list-none">
          {items.map((item, i) => (
            <li key={i} className="flex items-start gap-3">
              <span
                className={`mt-2 h-1.5 w-1.5 shrink-0 rounded-full ${
                  accent ? "bg-primary" : "bg-text-secondary/50"
                }`}
                aria-hidden="true"
              />
              <p className="max-w-[70ch] text-sm leading-relaxed text-text-primary sm:text-[15px]">{item}</p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-text-secondary">{emptyText}</p>
      )}
    </section>
  );
}

export default function MeetingSummary({
  insightStatus,
  insightsMeta,
  rawSummary,
  summary,
  onRetryFetch,
}: MeetingSummaryProps) {
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6 sm:px-6 sm:py-10">
      {insightStatus === "no_speech" ? (
        <div role="status" className="matte-panel rounded-2xl p-6 sm:p-8">
          <p className="text-base font-semibold text-text-primary">No speech detected</p>
          <p className="mt-2 max-w-[65ch] text-sm leading-relaxed text-text-secondary">
            There was no usable speech in the transcript. Summary and chat are unavailable. Check your microphone before your next meeting.
          </p>
        </div>
      ) : insightStatus === "connection-error" ? (
        <div role="alert" className="matte-panel rounded-2xl p-6 sm:p-8">
          <p className="text-base font-semibold text-text-primary">We couldn’t load these insights.</p>
          <p className="mt-2 text-sm text-text-secondary">Check your connection and try again.</p>
          <Button onClick={onRetryFetch} className="surface-control mt-5 px-5">
            Try again
          </Button>
        </div>
      ) : insightStatus === "processing" ? (
        <div
          role="status"
          aria-live="polite"
          className="flex items-start gap-3.5 rounded-2xl border border-primary/15 bg-primary/5 p-6"
        >
          <Clock3 size={18} className="mt-0.5 shrink-0 text-primary animate-pulse" aria-hidden="true" />
          <div>
            <p className="text-sm font-semibold text-text-primary">
              {insightsMeta?.isRecording && !insightsMeta.isProcessingMore
                ? "Waiting for a completed recording segment…"
                : "Generating meeting insights…"}
            </p>
            <p className="mt-1.5 max-w-[65ch] text-sm leading-relaxed text-text-secondary">
              {insightsMeta?.isRecording && !insightsMeta.isProcessingMore
                ? "Insights become available automatically after the host stops recording or the meeting ends. This page updates automatically."
                : "The recording is being processed and transcribed by speaker. This page updates automatically."}
            </p>
          </div>
        </div>
      ) : insightStatus === "failed" ? (
        <div
          role="alert"
          className="flex items-start gap-3.5 rounded-2xl border border-danger/25 bg-danger/5 p-6"
        >
          <AlertCircle size={18} className="mt-0.5 shrink-0 text-danger" aria-hidden="true" />
          <div>
            <p className="text-sm font-semibold text-text-primary">Insights could not be generated</p>
            <p className="mt-1.5 max-w-[65ch] text-sm leading-relaxed text-text-secondary">
              Processing failed for this meeting. Its summary and chat are unavailable.
            </p>
          </div>
        </div>
      ) : !rawSummary ? (
        <p className="text-sm italic text-text-secondary">
          No spoken content was found for this meeting.
        </p>
      ) : summary ? (
        <div className="space-y-6 sm:space-y-8">
          <div className="max-w-[70ch] border-l-2 border-primary pl-4 text-sm leading-relaxed text-text-primary sm:pl-5 sm:text-base sm:leading-7">
            {summary.overview}
          </div>

          <SummarySection
            icon={<Lightbulb size={15} />}
            title="Key Points"
            items={summary.keyPoints}
            emptyText="No key points identified."
          />

          <SummarySection
            icon={<Target size={15} />}
            title="Action Items"
            items={summary.actionItems}
            emptyText="No action items."
            accent
          />

          <SummarySection
            icon={<CheckCircle2 size={15} />}
            title="Decisions Made"
            items={summary.decisions}
            emptyText="No decisions recorded."
          />
        </div>
      ) : (
        <FallbackSummary raw={rawSummary} />
      )}
    </div>
  );
}
