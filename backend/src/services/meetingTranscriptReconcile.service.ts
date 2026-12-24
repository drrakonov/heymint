import { Prisma, PrismaClient } from "@prisma/client";
import { enqueueTranscriptionJob as defaultEnqueueTranscriptionJob } from "../queues/transcription.queue";
import { streamClient as defaultStreamClient } from "../utils/streamClient";
import { meetingTrace, traceError } from "../utils/meetingTrace";
import { isStreamNotFoundError, isStreamRecordingRunning } from "./meetingCapture.service";

const defaultPrisma = new PrismaClient();

export const TRANSCRIPT_FINALIZATION_GRACE_MS = 15_000;
const STALE_STREAM_CAPTURE_MS = 5 * 60 * 1000;

export type StreamTranscriptionItem = {
    session_id?: string | null;
    url?: string | null;
    filename?: string | null;
    start_time?: Date | string | null;
    end_time?: Date | string | null;
};

export type ReconcileOutcome =
    | "still_finalizing"
    | "jobs_enqueued"
    | "already_synced"
    | "no_speech"
    | "failed_or_incomplete"
    | "reconcile_error";

const stripUrlQuery = (url?: string | null): string => {
    if (!url || typeof url !== "string") return "";
    const trimmed = url.trim();
    if (!trimmed) return "";
    try {
        const parsed = new URL(trimmed);
        return `${parsed.origin}${parsed.pathname}`;
    } catch {
        const queryIndex = trimmed.indexOf("?");
        return queryIndex === -1 ? trimmed : trimmed.slice(0, queryIndex);
    }
};

const parseTimestampMs = (value?: Date | string | null): number | null => {
    if (!value) return null;
    const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
    return Number.isFinite(ms) ? ms : null;
};

export function resolveTranscriptionSourceId(
    egressId: unknown,
    transcription?: StreamTranscriptionItem | null
): string | null {
    if (typeof egressId === "string" && egressId.trim()) {
        return egressId.trim();
    }

    const filename = typeof transcription?.filename === "string" ? transcription.filename.trim() : "";
    if (filename) {
        return `stream_transcript:${filename}`;
    }

    const sessionId = typeof transcription?.session_id === "string" ? transcription.session_id.trim() : "";
    if (sessionId) {
        const startMs = parseTimestampMs(transcription?.start_time);
        return startMs !== null
            ? `stream_transcript:${sessionId}:${startMs}`
            : `stream_transcript:${sessionId}`;
    }

    return null;
}

export function resolveTranscriptionEventSourceId(event: {
    egress_id?: unknown;
    session_id?: unknown;
    call_transcription?: StreamTranscriptionItem | null;
}): string | null {
    const resolved = resolveTranscriptionSourceId(event.egress_id, event.call_transcription);
    if (resolved) return resolved;

    if (typeof event.session_id === "string" && event.session_id.trim()) {
        return `call_transcriber_session:${event.session_id.trim()}`;
    }

    return null;
}

export async function upsertReadyTranscriptionJob(params: {
    prisma: PrismaClient;
    meetingId: string;
    callCid: string;
    sourceId: string;
    transcription: {
        session_id: string;
        url: string;
        filename?: string | null;
    };
}): Promise<{ jobId: string; meetingId: string } | null> {
    const { prisma, meetingId, callCid, transcription } = params;
    const filename = typeof transcription.filename === "string" && transcription.filename.trim()
        ? transcription.filename.trim()
        : null;

    if (!transcription?.url || !transcription?.session_id) {
        meetingTrace("transcription.ready_invalid_payload", {
            callCid,
            sourceId: params.sourceId,
            hasUrl: Boolean(transcription?.url),
            hasSessionId: Boolean(transcription?.session_id),
        });
        return null;
    }

    const createOrPromoteForSource = async (
        sourceId: string,
        allowFilenameDisambiguation: boolean
    ): Promise<{ jobId: string; meetingId: string } | null> => {
        try {
            const job = await prisma.transcriptionJob.create({
                data: {
                    sourceId,
                    meetingId,
                    sessionId: transcription.session_id,
                    transcriptionUrl: transcription.url,
                    filename,
                    status: "PENDING",
                },
            });
            meetingTrace("job.created", {
                callCid,
                meetingId,
                sourceId,
                jobId: job.id,
                sessionId: job.sessionId,
                status: job.status,
            });
            return { jobId: job.id, meetingId: job.meetingId };
        } catch (error) {
            if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
                throw error;
            }
        }

        const existingBeforeUpdate = await prisma.transcriptionJob.findUnique({
            where: { meetingId_sourceId: { meetingId, sourceId } },
            select: {
                id: true,
                meetingId: true,
                status: true,
                transcriptionUrl: true,
                sessionId: true,
                filename: true,
            },
        });

        // Stream can emit static egress_id values (such as "call_transcriber:unique") across restarted segments.
        if (
            allowFilenameDisambiguation
            && existingBeforeUpdate
            && existingBeforeUpdate.filename
            && filename
            && existingBeforeUpdate.filename !== filename
            && !["WAITING", "FAILED"].includes(existingBeforeUpdate.status)
        ) {
            return createOrPromoteForSource(`${sourceId}:${filename}`, false);
        }

        const updated = await prisma.transcriptionJob.updateMany({
            where: { meetingId, sourceId, status: { in: ["WAITING", "FAILED"] } },
            data: {
                meetingId,
                sessionId: transcription.session_id,
                transcriptionUrl: transcription.url,
                filename,
                status: "PENDING",
                attempts: 0,
                lastError: null,
            },
        });
        meetingTrace("job.ready_update", {
            callCid,
            meetingId,
            sourceId,
            sessionId: transcription.session_id,
            updatedRows: updated.count,
            outcome: updated.count ? "PENDING" : "existing_job_not_waiting_or_failed",
        });

        const existingJob = await prisma.transcriptionJob.findUnique({
            where: { meetingId_sourceId: { meetingId, sourceId } },
            select: { id: true, meetingId: true, status: true, transcriptionUrl: true, sessionId: true },
        });

        if (!existingJob || !existingJob.transcriptionUrl || !existingJob.sessionId) {
            return null;
        }

        // Re-enqueue if transitioned to PENDING or if a previous webhook retry left it PENDING without reaching Redis.
        if (updated.count > 0 || existingJob.status === "PENDING") {
            return { jobId: existingJob.id, meetingId: existingJob.meetingId };
        }

        return null;
    };

    return createOrPromoteForSource(params.sourceId, true);
}

export interface ReconcileTranscriptDeps {
    prisma?: PrismaClient;
    streamClient?: typeof defaultStreamClient;
    enqueueTranscriptionJob?: typeof defaultEnqueueTranscriptionJob;
    finalizationGraceMs?: number;
}

export function createMeetingTranscriptReconcileService(deps: ReconcileTranscriptDeps = {}) {
    const prisma = deps.prisma ?? defaultPrisma;
    const streamClient = deps.streamClient ?? defaultStreamClient;
    const enqueueTranscriptionJob = deps.enqueueTranscriptionJob ?? defaultEnqueueTranscriptionJob;
    const finalizationGraceMs = deps.finalizationGraceMs ?? TRANSCRIPT_FINALIZATION_GRACE_MS;
    const inFlight = new Map<string, Promise<ReconcileOutcome>>();

    const enqueueSafely = async (payload: { jobId: string; meetingId: string }) => {
        try {
            await enqueueTranscriptionJob(payload);
            meetingTrace("reconcile.job_enqueued", payload);
        } catch (error) {
            meetingTrace("reconcile.enqueue_failed", { ...payload, ...traceError(error) });
        }
    };

    const markOrphanedWaitingJobsFailed = async (
        waitingJobs: Array<{ id: string }>,
        meetingId: string,
        maxAttempts: number,
        reason: string
    ) => {
        for (const job of waitingJobs) {
            await prisma.transcriptionJob.updateMany({
                where: { id: job.id, status: { in: ["WAITING"] } },
                data: {
                    status: "FAILED",
                    attempts: maxAttempts,
                    lastError: reason,
                },
            });
        }
        if (waitingJobs.length > 0) {
            meetingTrace("reconcile.orphaned_waiting_failed", {
                meetingId,
                count: waitingJobs.length,
                reason,
            });
        }
    };

    const runReconcile = async (params: {
        meetingId: string;
        meetingCode: string;
        recordingStartedAt?: Date | null;
        recordingStoppedAt?: Date | null;
        nowMs?: number;
    }): Promise<ReconcileOutcome> => {
        const { meetingId, meetingCode, recordingStartedAt, recordingStoppedAt } = params;
        const nowMs = params.nowMs ?? Date.now();
        const maxAttempts = Number(process.env.TRANSCRIPTION_WORKER_MAX_ATTEMPTS || 5);

        const jobs = (
            await prisma.transcriptionJob.findMany({
                where: { meetingId },
                select: {
                    id: true,
                    sourceId: true,
                    status: true,
                    filename: true,
                    transcriptionUrl: true,
                    sessionId: true,
                    createdAt: true,
                },
            })
        ).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

        const remainingWaitingJobs = jobs.filter((job) => job.status === "WAITING");
        const nonWaitingJobs = jobs.filter((job) => job.status !== "WAITING");

        const call = streamClient.video.call("default", meetingCode);
        let liveCall: Awaited<ReturnType<typeof call.get>>["call"] | null = null;
        let transcriptions: StreamTranscriptionItem[] = [];

        try {
            const callResponse = await call.get();
            liveCall = callResponse.call;
            if (typeof call.listTranscriptions === "function") {
                const listResponse = await call.listTranscriptions();
                transcriptions = Array.isArray(listResponse?.transcriptions)
                    ? listResponse.transcriptions
                    : [];
            }
        } catch (error) {
            if (isStreamNotFoundError(error)) {
                meetingTrace("reconcile.stream_call_not_found", { meetingId, meetingCode });
                if (remainingWaitingJobs.length > 0) {
                    await markOrphanedWaitingJobsFailed(
                        remainingWaitingJobs,
                        meetingId,
                        maxAttempts,
                        "Stream call was not found after meeting ended"
                    );
                    return "failed_or_incomplete";
                }
                return nonWaitingJobs.length > 0 ? "already_synced" : "no_speech";
            }

            meetingTrace("reconcile.stream_error", { meetingId, meetingCode, ...traceError(error) });
            return "reconcile_error";
        }

        const validTranscriptions = transcriptions
            .filter((item): item is StreamTranscriptionItem & { session_id: string; url: string } =>
                Boolean(item && typeof item.url === "string" && item.url && typeof item.session_id === "string" && item.session_id)
            )
            .sort((a, b) => (parseTimestampMs(a.start_time) ?? 0) - (parseTimestampMs(b.start_time) ?? 0));

        const endedAtMs =
            parseTimestampMs(liveCall?.ended_at)
            ?? parseTimestampMs(liveCall?.session?.ended_at)
            ?? recordingStoppedAt?.getTime()
            ?? null;

        const recStatus = liveCall?.egress?.individual_recording?.status;
        const captureBusy = Boolean(liveCall?.transcribing) || isStreamRecordingRunning(recStatus) || recStatus === "stopping";
        const isStaleCaptureFlag = endedAtMs !== null && nowMs - endedAtMs > STALE_STREAM_CAPTURE_MS;
        const isStreamActive = captureBusy && !isStaleCaptureFlag;

        const knownFilenames = new Set(
            jobs.map((job) => job.filename?.trim()).filter((value): value is string => Boolean(value))
        );
        const knownUrls = new Set(
            jobs.map((job) => stripUrlQuery(job.transcriptionUrl)).filter(Boolean)
        );
        const knownSourceIds = new Set(jobs.map((job) => job.sourceId));

        let enqueuedCount = 0;

        for (const item of validTranscriptions) {
            const normalizedFilename = typeof item.filename === "string" ? item.filename.trim() : "";
            const normalizedUrl = stripUrlQuery(item.url);
            const fallbackSourceId = resolveTranscriptionSourceId(undefined, item);

            const alreadyTracked =
                (normalizedFilename && knownFilenames.has(normalizedFilename))
                || (normalizedUrl && knownUrls.has(normalizedUrl))
                || (fallbackSourceId && knownSourceIds.has(fallbackSourceId));

            if (alreadyTracked) {
                continue;
            }

            if (remainingWaitingJobs.length > 0) {
                const waitingJob = remainingWaitingJobs.shift()!;
                const updated = await prisma.transcriptionJob.updateMany({
                    where: { id: waitingJob.id, status: { in: ["WAITING"] } },
                    data: {
                        sessionId: item.session_id,
                        transcriptionUrl: item.url,
                        filename: normalizedFilename || null,
                        status: "PENDING",
                        attempts: 0,
                        lastError: null,
                    },
                });
                if (updated.count > 0) {
                    if (normalizedFilename) knownFilenames.add(normalizedFilename);
                    if (normalizedUrl) knownUrls.add(normalizedUrl);
                    await enqueueSafely({ jobId: waitingJob.id, meetingId });
                    enqueuedCount++;
                    continue;
                }
            }

            if (!fallbackSourceId) {
                continue;
            }

            const createdOrPromoted = await upsertReadyTranscriptionJob({
                prisma,
                meetingId,
                callCid: `default:${meetingCode}`,
                sourceId: fallbackSourceId,
                transcription: {
                    session_id: item.session_id,
                    url: item.url,
                    filename: normalizedFilename || null,
                },
            });

            if (createdOrPromoted) {
                if (normalizedFilename) knownFilenames.add(normalizedFilename);
                if (normalizedUrl) knownUrls.add(normalizedUrl);
                knownSourceIds.add(fallbackSourceId);
                await enqueueSafely(createdOrPromoted);
                enqueuedCount++;
            }
        }

        if (enqueuedCount > 0) {
            meetingTrace("reconcile.completed_with_enqueues", { meetingId, meetingCode, enqueuedCount });
            return "jobs_enqueued";
        }

        if (isStreamActive) {
            return "still_finalizing";
        }

        const withinFinalizationGrace =
            validTranscriptions.length === 0
            && (Boolean(recordingStartedAt) || remainingWaitingJobs.length > 0)
            && endedAtMs !== null
            && nowMs - endedAtMs < finalizationGraceMs;

        if (withinFinalizationGrace) {
            return "still_finalizing";
        }

        if (remainingWaitingJobs.length > 0) {
            await markOrphanedWaitingJobsFailed(
                remainingWaitingJobs,
                meetingId,
                maxAttempts,
                "Transcription did not produce a finalized transcript after meeting ended"
            );
            return "failed_or_incomplete";
        }

        if (validTranscriptions.length === 0 && nonWaitingJobs.length === 0) {
            meetingTrace("reconcile.confirmed_no_speech", { meetingId, meetingCode });
            return "no_speech";
        }

        return "already_synced";
    };

    const reconcileCompletedMeetingTranscriptions = (params: {
        meetingId: string;
        meetingCode: string;
        recordingStartedAt?: Date | null;
        recordingStoppedAt?: Date | null;
        nowMs?: number;
    }): Promise<ReconcileOutcome> => {
        const existing = inFlight.get(params.meetingId);
        if (existing) return existing;

        const task = runReconcile(params).finally(() => {
            inFlight.delete(params.meetingId);
        });
        inFlight.set(params.meetingId, task);
        return task;
    };

    return { reconcileCompletedMeetingTranscriptions };
}

export const { reconcileCompletedMeetingTranscriptions } = createMeetingTranscriptReconcileService();
