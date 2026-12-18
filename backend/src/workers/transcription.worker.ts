import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { Job, UnrecoverableError, Worker } from "bullmq";
import { parseStreamSpeech } from "../utils/parseStreamTranscript";
import {
    computeSegmentIdsFingerprint,
    generateAndStoreMeetingSummary as defaultGenerateAndStoreMeetingSummary,
    SummarySnapshotChangedError,
} from "../services/meetingSummary.service";
import { meetingTrace, traceError, traceRuntime } from "../utils/meetingTrace";
import {
    closeTranscriptionQueue,
    createRedisConnectionOptions,
    enqueueTranscriptionJob as defaultEnqueueTranscriptionJob,
    getTranscriptionWorkerConfig,
    TRANSCRIPTION_QUEUE_NAME,
    TranscriptionJobPayload,
} from "../queues/transcription.queue";

const defaultPrisma = new PrismaClient();

export type ClaimedJob = {
    id: string;
    meetingId: string;
    sessionId: string;
    transcriptionUrl: string;
    attempt: number;
};

type ParsedSegment = {
    sequence: number;
    sessionId: string;
    speakerId: string;
    speakerName: string | null;
    startedAt: Date;
    endedAt: Date;
    startMs: number;
    endMs: number;
    text: string;
};

const getErrorMessage = (error: unknown) => {
    if (error instanceof Error) return `${error.name}: ${error.message}`;
    return String(error);
};

const defaultDownloadTranscript = async (url: string, timeoutMs: number) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) {
            throw new Error(`Unable to download Stream transcript (${response.status} ${response.statusText})`);
        }
        return await response.text();
    } finally {
        clearTimeout(timeout);
    }
};

const formatElapsedTime = (milliseconds: number) => {
    const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return [hours, minutes, seconds].map((value) => String(value).padStart(2, "0")).join(":");
};

export interface TranscriptionWorkerDeps {
    prisma?: PrismaClient;
    downloadTranscript?: (url: string, timeoutMs: number) => Promise<string>;
    generateAndStoreMeetingSummary?: typeof defaultGenerateAndStoreMeetingSummary;
    enqueueTranscriptionJob?: typeof defaultEnqueueTranscriptionJob;
}

export function createTranscriptionWorkerHandlers(deps: TranscriptionWorkerDeps = {}) {
    const prisma = deps.prisma ?? defaultPrisma;
    const downloadTranscript = deps.downloadTranscript ?? defaultDownloadTranscript;
    const generateAndStoreMeetingSummary = deps.generateAndStoreMeetingSummary ?? defaultGenerateAndStoreMeetingSummary;
    const enqueueTranscriptionJob = deps.enqueueTranscriptionJob ?? defaultEnqueueTranscriptionJob;

    const parseTranscript = async (job: ClaimedJob, rawTranscript: string): Promise<ParsedSegment[]> => {
        const meeting = await prisma.meeting.findUnique({
            where: { id: job.meetingId },
            select: { startingTime: true, createdAt: true },
        });
        const baseTime = (meeting?.startingTime || meeting?.createdAt || new Date()).getTime();

        const speech = parseStreamSpeech(rawTranscript, baseTime);
        if (!speech.length) return [];

        const speakerIds = [...new Set(speech.map((line) => line.speaker_id))];
        const users = await prisma.user.findMany({
            where: { id: { in: speakerIds } },
            select: { id: true, name: true },
        });
        const speakerNames = new Map(users.map((user) => [user.id, user.name]));
        const transcriptStartedAt = speech[0].startedAt.getTime();

        return speech.map((line, sequence) => ({
            sequence,
            sessionId: job.sessionId,
            speakerId: line.speaker_id,
            speakerName: speakerNames.get(line.speaker_id) ?? null,
            startedAt: line.startedAt,
            endedAt: line.endedAt,
            startMs: Math.max(0, line.startedAt.getTime() - transcriptStartedAt),
            endMs: Math.max(0, line.endedAt.getTime() - transcriptStartedAt),
            text: line.text!.trim(),
        }));
    };

    const markJobFailed = async (jobId: string, meetingId: string, attempts: number, maxAttempts: number, error: unknown) => {
        try {
            const updated = await prisma.transcriptionJob.updateMany({
                where: { id: jobId },
                data: {
                    status: "FAILED",
                    attempts,
                    lastError: getErrorMessage(error).slice(0, 4000),
                },
            });
            meetingTrace("worker.failure_saved", {
                jobId,
                meetingId,
                updatedRows: updated.count,
                attempt: attempts,
                willRetry: attempts < maxAttempts,
            });
        } catch (dbError) {
            meetingTrace("worker.failure_save_error", { jobId, meetingId, ...traceError(dbError) });
        }
    };

    const processJob = async (job: ClaimedJob, downloadTimeoutMs: number) => {
        const trace = { jobId: job.id, meetingId: job.meetingId, sessionId: job.sessionId, attempt: job.attempt };
        meetingTrace("worker.download_started", trace);

        const rawTranscript = await downloadTranscript(job.transcriptionUrl, downloadTimeoutMs);
        meetingTrace("worker.download_finished", { ...trace, characters: rawTranscript.length });

        const segments = await parseTranscript(job, rawTranscript);
        meetingTrace("worker.transcript_parsed", { ...trace, segments: segments.length });

        if (!segments.length) {
            await prisma.transcriptionJob.update({
                where: { id: job.id },
                data: { status: "COMPLETED", lastError: null },
            });
            meetingTrace("worker.no_speech", { ...trace, outcome: "COMPLETED", retry: false });
            return;
        }

        await prisma.$transaction(async (transaction) => {
            await transaction.$queryRaw`SELECT id FROM "Meeting" WHERE id = ${job.meetingId} FOR UPDATE`;
            await transaction.transcriptSegment.deleteMany({ where: { transcriptionJobId: job.id } });
            await transaction.transcriptSegment.createMany({
                data: segments.map((segment) => ({
                    ...segment,
                    meetingId: job.meetingId,
                    transcriptionJobId: job.id,
                })),
            });
        });

        meetingTrace("worker.segments_stored", { ...trace, segments: segments.length });

        for (let summaryAttempt = 0; summaryAttempt < 3; summaryAttempt++) {
            const meetingSegments = await prisma.transcriptSegment.findMany({
                where: { meetingId: job.meetingId },
                orderBy: [{ startedAt: "asc" }, { transcriptionJobId: "asc" }, { sequence: "asc" }, { id: "asc" }],
            });
            const meetingStartedAt = meetingSegments[0]?.startedAt.getTime();
            if (meetingStartedAt === undefined) throw new Error("Meeting transcript is empty after persistence");

            const segmentFingerprint = computeSegmentIdsFingerprint(meetingSegments.map((segment) => segment.id));
            const formattedLines: string[] = [];
            for (let i = 0; i < meetingSegments.length; i++) {
                const segment = meetingSegments[i];
                const prev = i > 0 ? meetingSegments[i - 1] : null;
                if (prev && prev.transcriptionJobId !== segment.transcriptionJobId) {
                    const gapStartMs = prev.endedAt.getTime() - meetingStartedAt;
                    const gapEndMs = segment.startedAt.getTime() - meetingStartedAt;
                    if (gapEndMs - gapStartMs >= 1000) {
                        formattedLines.push(
                            `[Unrecorded interval: ${formatElapsedTime(gapStartMs)} - ${formatElapsedTime(gapEndMs)} (no transcript recorded)]`
                        );
                    }
                }
                const startMs = segment.startedAt.getTime() - meetingStartedAt;
                const endMs = segment.endedAt.getTime() - meetingStartedAt;
                const speaker = segment.speakerName || segment.speakerId;
                formattedLines.push(`[${formatElapsedTime(startMs)} - ${formatElapsedTime(endMs)}] ${speaker}: ${segment.text}`);
            }
            const formattedTranscript = formattedLines.join("\n");

            meetingTrace("worker.summary_started", { ...trace, summaryAttempt: summaryAttempt + 1 });
            try {
                await generateAndStoreMeetingSummary(job.meetingId, formattedTranscript, segmentFingerprint);
                break;
            } catch (error) {
                if (!(error instanceof SummarySnapshotChangedError) || summaryAttempt === 2) {
                    throw error;
                }
                meetingTrace("worker.summary_snapshot_changed", { ...trace, retry: summaryAttempt + 1 });
            }
        }
        meetingTrace("worker.summary_and_index_finished", trace);

        await prisma.transcriptionJob.update({
            where: { id: job.id },
            data: { status: "COMPLETED", lastError: null },
        });
        meetingTrace("worker.completion_update", { ...trace, updatedRows: 1 });
    };

    const handledAttemptFailures = new Set<string>();

    const recordHandledFailure = (jobId: string, attempt: number) => {
        if (handledAttemptFailures.size > 100) handledAttemptFailures.clear();
        handledAttemptFailures.add(`${jobId}:${attempt}`);
    };

    const handleBullJob = async (bullJob: Job<TranscriptionJobPayload>, maxAttempts: number, downloadTimeoutMs: number) => {
        const { jobId, meetingId } = bullJob.data;
        const attempt = bullJob.attemptsMade + 1;
        const trace = { jobId, meetingId, attempt };

        const dbJob = await prisma.transcriptionJob.findUnique({
            where: { id: jobId },
            select: { id: true, meetingId: true, sessionId: true, transcriptionUrl: true, status: true },
        });

        if (!dbJob) {
            meetingTrace("worker.job_missing", trace);
            throw new UnrecoverableError(`TranscriptionJob ${jobId} was not found`);
        }

        if (dbJob.status === "COMPLETED") {
            meetingTrace("worker.already_completed", trace);
            return;
        }

        if (!dbJob.transcriptionUrl || !dbJob.sessionId) {
            const missingError = new Error("TranscriptionJob is missing transcriptionUrl or sessionId");
            await markJobFailed(dbJob.id, dbJob.meetingId, maxAttempts, maxAttempts, missingError);
            recordHandledFailure(dbJob.id, attempt);
            throw new UnrecoverableError(missingError.message);
        }

        await prisma.transcriptionJob.update({
            where: { id: dbJob.id },
            data: { status: "PROCESSING", attempts: attempt, lastError: null },
        });

        meetingTrace("worker.job_claimed", { ...trace, sessionId: dbJob.sessionId });

        try {
            await processJob(
                {
                    id: dbJob.id,
                    meetingId: dbJob.meetingId,
                    sessionId: dbJob.sessionId,
                    transcriptionUrl: dbJob.transcriptionUrl,
                    attempt,
                },
                downloadTimeoutMs
            );
            meetingTrace("worker.job_completed", trace);
        } catch (error) {
            if (error instanceof UnrecoverableError) {
                await markJobFailed(dbJob.id, dbJob.meetingId, maxAttempts, maxAttempts, error);
                recordHandledFailure(dbJob.id, attempt);
                throw error;
            }
            meetingTrace("worker.job_failed", { ...trace, ...traceError(error) });
            await markJobFailed(dbJob.id, dbJob.meetingId, attempt, maxAttempts, error);
            recordHandledFailure(dbJob.id, attempt);
            throw error;
        }
    };

    /**
     * One-time startup sweep for any PENDING jobs in Postgres that missed Redis enqueueing
     * (e.g., created prior to migration or interrupted before queue handoff). Zero recurring queries.
     */
    const reconcilePendingJobs = async () => {
        const pendingJobs = await prisma.transcriptionJob.findMany({
            where: {
                status: "PENDING",
                transcriptionUrl: { not: null },
                sessionId: { not: null },
            },
            orderBy: { createdAt: "asc" },
            select: { id: true, meetingId: true },
        });

        for (const job of pendingJobs) {
            await enqueueTranscriptionJob({ jobId: job.id, meetingId: job.meetingId });
        }

        if (pendingJobs.length > 0) {
            meetingTrace("worker.reconciled_pending", { count: pendingJobs.length });
        }
    };

    return {
        processJob,
        handleBullJob,
        reconcilePendingJobs,
        markJobFailed,
        handledAttemptFailures,
    };
}

const defaultHandlers = createTranscriptionWorkerHandlers();
export const processJob = defaultHandlers.processJob;

const pendingFailureSyncs = new Set<Promise<void>>();

const main = async () => {
    const config = getTranscriptionWorkerConfig();
    traceRuntime("worker");

    const worker = new Worker<TranscriptionJobPayload>(
        TRANSCRIPTION_QUEUE_NAME,
        (bullJob) => defaultHandlers.handleBullJob(bullJob, config.maxAttempts, config.downloadTimeoutMs),
        {
            connection: createRedisConnectionOptions("worker"),
            // Serialized execution protects Groq's shared 8K TPM in-memory TokenPacer.
            concurrency: 1,
            lockDuration: config.lockDurationMs,
            stalledInterval: Math.max(30000, Math.floor(config.lockDurationMs / 2)),
            maxStalledCount: 2,
        }
    );

    worker.on("error", (error) => {
        meetingTrace("worker.queue_error", traceError(error));
    });

    worker.on("stalled", (jobId) => {
        meetingTrace("worker.job_stalled", { jobId });
    });

    worker.on("failed", (job, error) => {
        if (!job?.data?.jobId) return;
        const key = `${job.data.jobId}:${job.attemptsMade}`;
        if (defaultHandlers.handledAttemptFailures.delete(key)) return;

        // Sync jobs that failed outside handleBullJob (e.g., exceeded maxStalledCount after worker crashes).
        const attempts = error instanceof UnrecoverableError
            ? config.maxAttempts
            : Math.max(1, job.attemptsMade || 1);
        meetingTrace("worker.external_failure", {
            jobId: job.data.jobId,
            meetingId: job.data.meetingId,
            attempts,
            ...traceError(error),
        });
        const sync = defaultHandlers.markJobFailed(job.data.jobId, job.data.meetingId, attempts, config.maxAttempts, error)
            .finally(() => { pendingFailureSyncs.delete(sync); });
        pendingFailureSyncs.add(sync);
    });

    await worker.waitUntilReady();
    await defaultHandlers.reconcilePendingJobs();

    meetingTrace("worker.started", {
        mode: "bullmq",
        queue: TRANSCRIPTION_QUEUE_NAME,
        concurrency: 1,
        maxAttempts: config.maxAttempts,
        backoffDelayMs: config.backoffDelayMs,
        lockDurationMs: config.lockDurationMs,
        downloadTimeoutMs: config.downloadTimeoutMs,
    });

    let shuttingDown = false;
    const shutdown = async (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        meetingTrace("worker.stopping", { signal });
        try {
            await worker.close();
            await Promise.allSettled([...pendingFailureSyncs]);
            await closeTranscriptionQueue();
        } finally {
            await defaultPrisma.$disconnect();
        }
    };

    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
};

if (require.main === module) {
    main().catch(async (error) => {
        meetingTrace("worker.fatal", traceError(error));
        await closeTranscriptionQueue().catch(() => undefined);
        await defaultPrisma.$disconnect().catch(() => undefined);
        process.exitCode = 1;
    });
}
