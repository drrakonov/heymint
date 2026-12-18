import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Clock,
  LockKeyhole,
  Search,
  Trash2,
  Users,
  Video,
  Sparkles,
  Plus,
  ArrowRight,
  Copy,
  X,
  RefreshCw,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Card } from "../ui/card";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import api from "@/lib/axios";
import toast from "react-hot-toast";
import { copyTextWithFeedback, getApiErrorMessage } from "@/lib/feedback";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import PageHeader from "../workspace/PageHeader";
import CopyClipboardBtn from "../subComponents/CopyClipboardBtn";

type Meeting = {
  title: string;
  hostName: string;
  description: string;
  type: "Free" | "Protected";
  isProtected: boolean;
  meetingTime?: string;
  isInstant?: boolean;
  meetingCode?: string;
  isOwner: boolean;
  isComplete?: boolean;
  isExpired?: boolean;
  isDraft?: boolean;
  canAccessInsights: boolean;
  hasInsights?: boolean;
  hasProcessingInsights?: boolean;
};

type PaginationMeta = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
};

type TabCounts = {
  upcoming: number;
  drafts: number;
  past: number;
};

interface MeetingCardProps extends Meeting {
  participantCount?: number;
  onDeleted: () => void;
}

export function MeetingCard({
  title,
  hostName,
  description,
  type,
  meetingTime,
  isInstant = false,
  participantCount,
  meetingCode,
  isOwner,
  isComplete = false,
  isExpired = false,
  isDraft = false,
  canAccessInsights,
  hasInsights = false,
  hasProcessingInsights = false,
  onDeleted,
}: MeetingCardProps) {
  const navigate = useNavigate();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  const handleJoinMeeting = () => {
    if (!meetingCode) return;
    navigate(`/meeting/${meetingCode}`);
  };

  const handleDeleteMeeting = async () => {
    if (!isOwner || !meetingCode || isDeleting) return;
    setIsDeleting(true);
    try {
      const res = await api.post("/api/meeting/delete-meeting", { meetingCode, isComplete: false });
      if (res.data.success) {
        toast.success("Meeting deleted.");
        onDeleted();
      } else {
        toast.error(res.data.message || "Could not delete the meeting.");
      }
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Could not delete the meeting. Please try again."));
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <Card className="workspace-panel w-full gap-0 p-0 transition duration-200 hover:border-primary/25">
      <div className="p-4 sm:p-6">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <h3 className="break-words text-lg font-semibold text-text-primary tracking-tight">{title}</h3>
            <div className="flex flex-wrap items-center gap-3 mt-2 text-xs text-text-secondary font-medium">
              <span className="flex min-w-0 items-center gap-1.5 break-all">
                <Users size={14} className="text-primary" />
                {hostName}
              </span>
              {isInstant && (
                <span className="flex items-center gap-1.5 text-primary">
                  <Video size={14} />
                  Instant
                </span>
              )}
            </div>
            <p className="text-sm mt-3 text-text-secondary line-clamp-2">{description}</p>
          </div>

          <div className="flex flex-col items-end gap-3">
            <div className="flex gap-2 items-center">
              <Badge
                variant="outline"
                className={`px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded-md border ${
                  type === "Protected"
                    ? "bg-primary/10 text-primary border-primary/20"
                    : "bg-surface text-text-secondary border-border"
                }`}
              >
                {type}
              </Badge>
            </div>
            <div className="flex items-center gap-2">
              {meetingCode && <CopyClipboardBtn meetingCode={meetingCode} />}
              {isOwner && !isComplete && meetingCode && (
                <button
                  aria-label={`Delete ${title}`}
                  onClick={() => setConfirmDelete(true)}
                  className="grid h-8 w-8 place-items-center rounded-md text-text-secondary hover:bg-danger/10 hover:text-danger transition-colors"
                >
                  <Trash2 size={16} />
                </button>
              )}
            </div>
          </div>
        </div>

        {!isComplete && !isExpired && meetingCode && (
          <button
            onClick={() => void copyTextWithFeedback(meetingCode, "Meeting code copied.", "Could not copy meeting code.")}
            className="mt-5 flex w-full items-center gap-2 rounded-lg border border-dashed border-white/10 px-3 py-2 text-left text-text-secondary hover:border-primary/30"
            title="Copy meeting code"
          >
            <span className="shrink-0 text-[10px] uppercase tracking-wider">Code</span>
            <code className="min-w-0 flex-1 truncate text-[11px]">{meetingCode}</code>
            <Copy size={12} />
          </button>
        )}

        {confirmDelete && (
          <div className="mt-4 rounded-xl border border-danger/25 bg-danger/5 p-4" role="alert">
            <p className="text-sm">Delete this meeting?</p>
            <p className="mt-1 text-xs text-text-secondary">The invite will no longer be available.</p>
            <div className="mt-3 flex gap-3">
              <button disabled={isDeleting} onClick={handleDeleteMeeting} className="text-xs font-medium text-danger">
                {isDeleting ? "Deleting…" : "Delete meeting"}
              </button>
              <button onClick={() => setConfirmDelete(false)} className="text-xs text-text-secondary">
                Keep meeting
              </button>
            </div>
          </div>
        )}

        <div className="mt-5 flex flex-col justify-between gap-4 border-t border-white/8 pt-4 sm:flex-row sm:items-center">
          <div className="flex items-center gap-4 text-xs font-medium text-text-secondary">
            {!isInstant && (
              <span className="flex items-center gap-1.5">
                <Calendar size={14} className="text-primary" />{" "}
                {meetingTime
                  ? new Date(meetingTime).toLocaleString("en-US", {
                      weekday: "short",
                      day: "2-digit",
                      month: "short",
                      hour: "2-digit",
                      minute: "2-digit",
                    })
                  : "-"}
              </span>
            )}
            {participantCount && (
              <span className="flex items-center gap-1.5">
                <Clock size={14} /> {participantCount} expected
              </span>
            )}
          </div>

          <div>
            {isExpired ? (
              <span className="text-xs text-text-secondary">Expired · never started</span>
            ) : isComplete && canAccessInsights && meetingCode ? (
              <Button
                onClick={() => navigate(`/meeting/${meetingCode}/insights`)}
                className="mint-button rounded-full px-4 py-2 text-sm font-semibold"
              >
                <Sparkles size={14} className="mr-2" /> View Insights
              </Button>
            ) : isComplete ? (
              <span className="flex items-center gap-2 text-xs font-medium text-text-secondary">
                <LockKeyhole size={14} /> Participants only
              </span>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                {hasInsights && canAccessInsights && meetingCode ? (
                  <Button
                    type="button"
                    onClick={() => navigate(`/meeting/${meetingCode}/insights`)}
                    className="hollow-pill rounded-full px-3.5 py-2 text-xs font-semibold"
                  >
                    <Sparkles size={13} className="mr-1.5 text-primary" /> Insights
                  </Button>
                ) : hasProcessingInsights && canAccessInsights && meetingCode ? (
                  <Button
                    type="button"
                    onClick={() => navigate(`/meeting/${meetingCode}/insights`)}
                    className="hollow-pill rounded-full px-3.5 py-2 text-xs font-semibold"
                  >
                    <Clock size={13} className="mr-1.5 text-primary animate-pulse" /> Processing
                  </Button>
                ) : null}
                <Button
                  onClick={handleJoinMeeting}
                  disabled={!meetingCode}
                  className="surface-control rounded-full px-4 py-2 text-sm font-semibold text-text-primary"
                >
                  {isOwner ? (isDraft ? "Open draft" : "Start Session") : "Join Now"}
                </Button>
              </div>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}

const MEETINGS_PAGE_SIZE = 12;

const Meetings = () => {
  const [params] = useSearchParams();
  const initialTab = params.get("tab");

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);
  const [searchQuery, setSearchQuery] = useState(params.get("search") || "");
  const [debouncedSearch, setDebouncedSearch] = useState(params.get("search") || "");
  const [filterType, setFilterType] = useState<"all" | "free" | "protected" | "instant">("all");
  const [activeTab, setActiveTab] = useState<"upcoming" | "past" | "drafts">(
    initialTab === "past" ? "past" : initialTab === "drafts" ? "drafts" : "upcoming"
  );
  const [page, setPage] = useState(1);
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta>({
    page: 1,
    limit: MEETINGS_PAGE_SIZE,
    total: 0,
    totalPages: 0,
    hasNextPage: false,
    hasPrevPage: false,
  });
  const [counts, setCounts] = useState<TabCounts>({ upcoming: 0, drafts: 0, past: 0 });

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setDebouncedSearch("");
      return;
    }
    const timer = setTimeout(() => setDebouncedSearch(trimmed), 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const handleTabChange = (tab: "upcoming" | "drafts" | "past") => {
    setActiveTab(tab);
    setPage(1);
  };

  const handleFilterChange = (value: "all" | "free" | "protected" | "instant") => {
    setFilterType(value);
    setPage(1);
  };

  const handleSearchChange = (value: string) => {
    setSearchQuery(value);
    setPage(1);
  };

  useEffect(() => {
    let cancelled = false;
    const getMeetings = async () => {
      setLoading(true);
      setError(false);
      try {
        const res = await api.get("/api/meeting/get-meetings", {
          params: {
            tab: activeTab,
            type: filterType,
            search: debouncedSearch || undefined,
            page,
            limit: MEETINGS_PAGE_SIZE,
          },
        });
        if (!cancelled && res.data.success) {
          const nextPagination: PaginationMeta | undefined = res.data.pagination;
          if (nextPagination && nextPagination.totalPages > 0 && page > nextPagination.totalPages) {
            setPage(nextPagination.totalPages);
            return;
          }
          setMeetings(res.data.meetings || []);
          if (nextPagination) setPagination(nextPagination);
          if (res.data.counts) {
            setCounts({
              upcoming: Number(res.data.counts.upcoming ?? 0),
              drafts: Number(res.data.counts.drafts ?? 0),
              past: Number(res.data.counts.past ?? 0),
            });
          }
        }
      } catch (err) {
        console.error("Failed to load meetings", err);
        if (!cancelled) setError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void getMeetings();
    return () => {
      cancelled = true;
    };
  }, [activeTab, filterType, debouncedSearch, page, reload]);

  const hasFilters = Boolean(searchQuery.trim() || filterType !== "all");

  return (
    <div className="page-shell">
      <div>
        <PageHeader
          eyebrow="Meeting library"
          title="Every conversation, together."
          description="Find a room, share an invite, or revisit a past meeting."
          action={
            <Link to="/dashboard/addmeeting" className="workspace-action mint-button">
              <Plus size={16} /> New meeting
            </Link>
          }
        />

        <div className="meeting-tabs">
          <button
            aria-pressed={activeTab === "upcoming"}
            onClick={() => handleTabChange("upcoming")}
            className="flex items-center justify-center whitespace-nowrap px-3 py-2 text-xs font-semibold"
          >
            Upcoming
            <span className="ml-2 tabular-nums opacity-65">{counts.upcoming}</span>
          </button>
          <button
            aria-pressed={activeTab === "drafts"}
            onClick={() => handleTabChange("drafts")}
            className="flex items-center justify-center whitespace-nowrap px-3 py-2 text-xs font-semibold"
          >
            Drafts
            <span className="ml-2 tabular-nums opacity-65">{counts.drafts}</span>
          </button>
          <button
            aria-pressed={activeTab === "past"}
            onClick={() => handleTabChange("past")}
            className="flex items-center justify-center whitespace-nowrap gap-1.5 px-3 py-2 text-xs font-semibold"
          >
            <Sparkles size={14} /> Past
            <span className="ml-1 tabular-nums opacity-65">{counts.past}</span>
          </button>
        </div>

        <div className="flex flex-col sm:flex-row gap-3 mb-8">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-text-secondary h-4 w-4" />
            <Input
              aria-label="Search meetings or hosts"
              placeholder="Search meetings or hosts"
              value={searchQuery}
              onChange={(e) => handleSearchChange(e.target.value)}
              className="surface-input pl-9"
            />
          </div>
          <Select value={filterType} onValueChange={handleFilterChange}>
            <SelectTrigger aria-label="Filter meeting type" className="surface-input w-full sm:w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="bg-popover border-border text-text-primary">
              <SelectItem value="all">All</SelectItem>
              <SelectItem value="free">Free</SelectItem>
              <SelectItem value="protected">Protected</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="mb-4 flex items-center justify-between text-xs text-text-secondary">
          <span>
            {loading
              ? "Loading your rooms…"
              : `${pagination.total} ${pagination.total === 1 ? "meeting" : "meetings"}`}
          </span>
          {hasFilters && (
            <button
              onClick={() => {
                setSearchQuery("");
                setDebouncedSearch("");
                setFilterType("all");
                setPage(1);
              }}
              className="flex items-center gap-1 hover:text-primary"
            >
              <X size={12} /> Clear filters
            </button>
          )}
        </div>

        <div className="grid items-start gap-4 lg:grid-cols-2">
          {loading ? (
            [1, 2].map((n) => (
              <div key={n} className="workspace-panel h-60 animate-pulse bg-white/5" aria-label="Loading meeting" />
            ))
          ) : error ? (
            <div className="workspace-empty workspace-panel col-span-full" role="alert">
              <p>Couldn’t load the meeting library.</p>
              <button className="workspace-action surface-control mt-5" onClick={() => setReload((n) => n + 1)}>
                <RefreshCw size={14} /> Try again
              </button>
            </div>
          ) : meetings.length > 0 ? (
            meetings.map((meeting, idx) => (
              <MeetingCard
                key={meeting.meetingCode ?? `${meeting.title}-${meeting.meetingTime}-${idx}`}
                {...meeting}
                onDeleted={() => setReload((n) => n + 1)}
              />
            ))
          ) : (
            <div className="workspace-panel workspace-empty col-span-full min-h-72">
              <span className="section-icon mb-5"><Video size={22} /></span>
              <h2 className="text-lg font-semibold">
                {hasFilters
                  ? "No matching meetings"
                  : activeTab === "drafts"
                    ? "No unfinished rooms."
                    : activeTab === "upcoming"
                      ? "Make room for a conversation."
                      : "Your meeting memory starts here."}
              </h2>
              <p className="mt-2 text-sm leading-6 text-text-secondary">
                {hasFilters
                  ? "Try a different title, host, or meeting type."
                  : activeTab === "drafts"
                    ? "Instant rooms you create but never join are kept here."
                    : activeTab === "upcoming"
                      ? "Create a room or join one with an invite."
                      : "Completed meetings appear here with access to their insights."}
              </p>
              {!hasFilters && (
                <Link to="/dashboard/addmeeting" className="workspace-action surface-control mt-6">
                  Create a meeting <ArrowRight size={14} />
                </Link>
              )}
            </div>
          )}
        </div>

        {!loading && !error && pagination.totalPages > 1 && (
          <nav
            aria-label="Meetings pagination"
            className="mt-8 flex items-center justify-between gap-4 border-t border-border/70 pt-6"
          >
            <Button
              type="button"
              disabled={!pagination.hasPrevPage}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="surface-control rounded-full px-4 text-xs font-medium"
            >
              <ChevronLeft size={14} aria-hidden="true" />
              <span>Previous</span>
            </Button>
            <span className="text-xs text-text-secondary tabular-nums">
              Page {pagination.page} of {pagination.totalPages}
            </span>
            <Button
              type="button"
              disabled={!pagination.hasNextPage}
              onClick={() => setPage((p) => p + 1)}
              className="surface-control rounded-full px-4 text-xs font-medium"
            >
              <span>Next</span>
              <ChevronRight size={14} aria-hidden="true" />
            </Button>
          </nav>
        )}
      </div>
    </div>
  );
};

export default Meetings;
