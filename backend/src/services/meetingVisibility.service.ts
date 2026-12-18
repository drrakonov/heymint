import { Prisma } from "@prisma/client";
import { SCHEDULED_EXPIRY_MS, isMeetingExpired } from "../utils/meetingLifecycle";
import { Meeting } from "../utils/Types";

export type MeetingTab = "all" | "upcoming" | "drafts" | "past";
export type MeetingTypeFilter = "all" | "free" | "protected" | "instant";

export interface MeetingListQuery {
  tab: MeetingTab;
  type: MeetingTypeFilter;
  search: string;
  page: number;
  limit: number;
  ownerOnly: boolean;
  insightsOnly: boolean;
}

export const DEFAULT_MEETINGS_PAGE_SIZE = 12;
export const MAX_MEETINGS_PAGE_SIZE = 50;

const VALID_TABS = new Set<MeetingTab>(["all", "upcoming", "drafts", "past"]);
const VALID_TYPES = new Set<MeetingTypeFilter>(["all", "free", "protected", "instant"]);

export function parseMeetingListQuery(raw: Record<string, unknown>): MeetingListQuery {
  const rawTab = typeof raw.tab === "string" ? raw.tab.trim().toLowerCase() : "all";
  const tab: MeetingTab = VALID_TABS.has(rawTab as MeetingTab) ? (rawTab as MeetingTab) : "all";

  const rawType = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "all";
  const type: MeetingTypeFilter = VALID_TYPES.has(rawType as MeetingTypeFilter)
    ? (rawType as MeetingTypeFilter)
    : "all";

  const search = typeof raw.search === "string" ? raw.search.trim().slice(0, 100) : "";

  const parsedPage = Number(raw.page);
  const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? Math.floor(parsedPage) : 1;

  const parsedLimit = Number(raw.limit);
  const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1
    ? Math.min(Math.floor(parsedLimit), MAX_MEETINGS_PAGE_SIZE)
    : DEFAULT_MEETINGS_PAGE_SIZE;

  return {
    tab,
    type,
    search,
    page,
    limit,
    ownerOnly: raw.ownerOnly === "true",
    insightsOnly: raw.insightsOnly === "true",
  };
}

/**
 * Database-level visibility rules:
 * - Own meetings (including drafts, protected, and expired)
 * - Meetings the user legitimately participated in
 * - Discoverable free meetings (non-draft, non-expired, non-protected)
 */
export function buildMeetingVisibilityWhere(
  userId: string,
  expiryCutoff: Date
): Prisma.MeetingWhereInput {
  return {
    isDeleted: false,
    OR: [
      { createdById: userId },
      { participants: { some: { userId } } },
      {
        isProtected: false,
        OR: [
          { isComplete: true },
          { isScheduled: false, startedAt: { not: null }, isComplete: false },
          { isScheduled: true, isComplete: false, startingTime: { gt: expiryCutoff } },
        ],
      },
    ],
  };
}

export function buildMeetingTabWhere(
  tab: MeetingTab,
  userId: string,
  expiryCutoff: Date
): Prisma.MeetingWhereInput | undefined {
  switch (tab) {
    case "upcoming":
      return {
        isComplete: false,
        OR: [
          { startedAt: { not: null } },
          { isScheduled: true, startingTime: { gt: expiryCutoff } },
        ],
      };
    case "drafts":
      return {
        createdById: userId,
        isScheduled: false,
        startedAt: null,
        isComplete: false,
      };
    case "past":
      return {
        OR: [
          { isComplete: true },
          {
            isScheduled: true,
            startedAt: null,
            isComplete: false,
            startingTime: { lte: expiryCutoff },
          },
        ],
      };
    case "all":
    default:
      return undefined;
  }
}

export function buildMeetingFilterWhere(
  query: MeetingListQuery,
  userId: string,
  expiryCutoff: Date
): Prisma.MeetingWhereInput {
  const filters: Prisma.MeetingWhereInput[] = [
    buildMeetingVisibilityWhere(userId, expiryCutoff),
  ];

  const tabWhere = buildMeetingTabWhere(query.tab, userId, expiryCutoff);
  if (tabWhere) filters.push(tabWhere);

  if (query.ownerOnly) {
    filters.push({ createdById: userId });
  }

  if (query.insightsOnly) {
    filters.push({ isComplete: true });
  }

  if (query.type === "free") {
    filters.push({ isProtected: false });
  } else if (query.type === "protected") {
    filters.push({ isProtected: true });
  } else if (query.type === "instant") {
    filters.push({ isScheduled: false });
  }

  if (query.search) {
    filters.push({
      OR: [
        { title: { contains: query.search, mode: "insensitive" } },
        { createdBy: { name: { contains: query.search, mode: "insensitive" } } },
      ],
    });
  }

  return { AND: filters };
}

export function getMeetingOrderBy(tab: MeetingTab): Prisma.MeetingOrderByWithRelationInput[] {
  if (tab === "upcoming") {
    return [{ startingTime: "asc" }, { createdAt: "desc" }];
  }
  if (tab === "past") {
    return [{ startingTime: "desc" }, { createdAt: "desc" }];
  }
  return [{ createdAt: "desc" }];
}

export function getExpiryCutoff(now = Date.now()): Date {
  return new Date(now - SCHEDULED_EXPIRY_MS);
}

export type MeetingSummaryRow = {
  title: string;
  desc: string;
  isProtected: boolean;
  startingTime: Date;
  isScheduled: boolean;
  startedAt: Date | null;
  createdBy: { name: string };
  createdById: string;
  isComplete: boolean;
  meetingCode: string;
  participants: { id: string }[];
  summary?: { id: number } | null;
  transcriptionJobs?: { id: string }[];
};

export function toVisibleMeetingDTO(
  row: MeetingSummaryRow,
  userId: string,
  now = Date.now()
): Meeting {
  const isOwner = row.createdById === userId;
  const isExpired = isMeetingExpired(row, now);
  const isDraft = !row.isScheduled && !row.startedAt && !row.isComplete;
  const canAccessInsights =
    !isExpired && (!row.isProtected || isOwner || row.participants.length > 0);
  const canShareOrAccessCode =
    isOwner || (!isExpired && (!row.isComplete || canAccessInsights));
  const hasInsights = Boolean(row.summary);
  const hasProcessingInsights = !hasInsights && Boolean(row.transcriptionJobs?.length);

  return {
    title: row.title,
    description: row.desc,
    type: row.isProtected ? "Protected" : "Free",
    hostName: row.createdBy.name,
    meetingTime: row.startingTime.toISOString(),
    isProtected: row.isProtected,
    isInstant: !row.isScheduled,
    ...(canShareOrAccessCode ? { meetingCode: row.meetingCode } : {}),
    isOwner,
    isComplete: row.isComplete,
    isExpired,
    isDraft,
    canAccessInsights,
    hasInsights,
    hasProcessingInsights,
  };
}
