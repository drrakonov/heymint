import { PrismaClient } from "@prisma/client";
import { enqueueTranscriptionJob as defaultEnqueueTranscriptionJob } from "../queues/transcription.queue";
import { getMeetingInsightAccess } from "../services/meetingInsightAccess.service";
import {
    createMeetingTranscriptReconcileService,
    ReconcileOutcome,
} from "../services/meetingTranscriptReconcile.service";
import { streamClient as defaultStreamClient } from "../utils/streamClient";
import { meetingTrace, traceError } from "../utils/meetingTrace";

const defaultPrisma = new PrismaClient();

export interface SummarizerControllerDeps {
    prisma?: PrismaClient;
    streamClient?: typeof defaultStreamClient;
    enqueueTranscriptionJob?: typeof defaultEnqueueTranscriptionJob;
    finalizationGraceMs?: number;
    now?: () => number;
}

export function createSummarizerController(deps: SummarizerControllerDeps = {}) {
    const prisma = deps.prisma ?? defaultPrisma;
    const reconcileService = createMeetingTranscriptReconcileService({
        prisma,
        streamClient: deps.streamClient,
        enqueueTranscriptionJob: deps.enqueueTranscriptionJob,
        finalizationGraceMs: deps.finalizationGraceMs,
    });

    const loadInsightState = async (
        meetingId: string,
        isComplete: boolean,
        maximumAttempts: number
    ) => {
        const insightData = await prisma.meeting.findUnique({
            where: { id: meetingId },
            select: {
                recordingStatus: true,
                recordingStartedAt: true,
                recordingStoppedAt: true,
                summary: { select: { content: true } },
                transcriptionJobs: {
                    orderBy: { createdAt: "desc" },
                    select: { status: true, attempts: true },
                },
            },
        });

        const jobs = insightData?.transcriptionJobs || [];
        const activeProcessing = jobs.find(
            (job) =>
                ["PENDING", "PROCESSING"].includes(job.status)
                || (job.status === "FAILED" && job.attempts < maximumAttempts)
        );
        const waitingJob = jobs.find((job) => job.status === "WAITING");
        const failed = jobs.some((job) => job.status === "FAILED" && job.attempts >= maximumAttempts);
        const isRecording = insightData?.recordingStatus === "ACTIVE" || Boolean(waitingJob);
        const isProcessingMore = Boolean(activeProcessing);

        const insightsMeta = {
            isComplete,
            isPartial: !isComplete || isProcessingMore || isRecording,
            isRecording,
            isProcessingMore,
            hasFailedSegments: failed,
            completedSegments: jobs.filter((job) => job.status === "COMPLETED").length,
        };

        return {
            insightData,
            jobs,
            activeProcessing,
            waitingJob,
            failed,
            insightsMeta,
        };
    };

    const getMeetingSummary = async (req: any, res: any) => {
        try {
            const { id } = req.params; // this is the meetingCode
            const userId = req.user?.id;
            meetingTrace("insights.requested", { meetingCode: String(id), authenticated: Boolean(userId) });

            if (!userId) {
                return res.status(401).json({ success: false, message: "User is not authenticated" });
            }

            const access = await getMeetingInsightAccess(prisma, String(id), userId);

            meetingTrace("insights.access_checked", { meetingCode: String(id), found: Boolean(access), allowed: access?.canAccess });
            if (!access) {
                return res.status(404).json({ success: false, message: "Meeting not found" });
            }

            if (!access.canAccess) {
                return res.status(403).json({ success: false, message: "Only past participants can access these meeting insights" });
            }

            if (access.isExpired) {
                return res.status(410).json({ success: false, status: "expired", message: "This meeting expired without starting. There are no meeting insights." });
            }

            const maximumAttempts = Number(process.env.TRANSCRIPTION_WORKER_MAX_ATTEMPTS || 5);
            let state = await loadInsightState(access.meeting.id, access.meeting.isComplete, maximumAttempts);

            let reconcileOutcome: ReconcileOutcome | null = null;
            if (
                access.meeting.isComplete
                && !state.activeProcessing
                && (Boolean(state.waitingJob) || (!state.insightData?.summary && !state.jobs.length))
            ) {
                reconcileOutcome = await reconcileService.reconcileCompletedMeetingTranscriptions({
                    meetingId: access.meeting.id,
                    meetingCode: String(id),
                    recordingStartedAt: state.insightData?.recordingStartedAt ?? null,
                    recordingStoppedAt: state.insightData?.recordingStoppedAt ?? null,
                    nowMs: deps.now?.(),
                });

                if (reconcileOutcome === "jobs_enqueued" || reconcileOutcome === "failed_or_incomplete") {
                    state = await loadInsightState(access.meeting.id, access.meeting.isComplete, maximumAttempts);
                }
            }

            const { insightData, jobs, activeProcessing, waitingJob, failed, insightsMeta } = state;
            const meetingDetails = access.meeting;

            meetingTrace("insights.state", {
                meetingCode: String(id),
                meetingId: access.meeting.id,
                hasSummary: Boolean(insightData?.summary),
                jobs: jobs.length,
                pending: Boolean(activeProcessing || waitingJob),
                failed,
                reconcileOutcome,
            });

            // Once any segment has produced a summary, keep it accessible immediately
            // even while the meeting continues or a newer segment is recording/processing/failed.
            if (insightData?.summary) {
                return res.status(200).json({
                    success: true,
                    summary: insightData.summary.content,
                    meeting: meetingDetails,
                    insightsMeta,
                });
            }

            const pending = activeProcessing || waitingJob;
            if (pending) {
                return res.status(202).json({
                    success: false,
                    status: pending.status.toLowerCase(),
                    message: "Meeting insights are being generated",
                    meeting: meetingDetails,
                    insightsMeta,
                });
            }

            if (failed) {
                return res.status(500).json({
                    success: false,
                    status: "failed",
                    message: "Meeting insights could not be generated",
                    meeting: meetingDetails,
                    insightsMeta,
                });
            }

            if (!jobs.length && reconcileOutcome !== "no_speech") {
                return res.status(202).json({
                    success: false,
                    status: "waiting_for_recording",
                    message: "Meeting insights are being generated",
                    meeting: meetingDetails,
                    insightsMeta,
                });
            }

            return res.status(200).json({
                success: false,
                status: "no_speech",
                message: "No speech was detected in this meeting. Summary and chat are unavailable.",
                meeting: meetingDetails,
                insightsMeta,
            });
        } catch (err) {
            meetingTrace("insights.failed", { meetingCode: String(req.params.id), ...traceError(err) });
            return res.status(500).json({ success: false, message: "Internal server error" });
        }
    };

    return { getMeetingSummary };
}

export const { getMeetingSummary } = createSummarizerController();
