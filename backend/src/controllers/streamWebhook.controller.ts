import { Prisma, PrismaClient } from "@prisma/client";
import { Request, Response } from "express";
import { streamClient as defaultStreamClient } from "../utils/streamClient";
import { meetingTrace, traceError } from "../utils/meetingTrace";
import { enqueueTranscriptionJob as defaultEnqueueTranscriptionJob } from "../queues/transcription.queue";
import { isStreamNotFoundError, isStreamRecordingRunning } from "../services/meetingCapture.service";

const defaultPrisma = new PrismaClient();

const getCallId = (callCid: string) => {
    const separatorIndex = callCid.indexOf(":");
    return separatorIndex === -1 ? callCid : callCid.slice(separatorIndex + 1);
};

const parseCallCid = (callCid: string) => {
    const separatorIndex = callCid.indexOf(":");
    if (separatorIndex === -1) {
        return { type: "default", id: callCid };
    }
    return {
        type: callCid.slice(0, separatorIndex) || "default",
        id: callCid.slice(separatorIndex + 1),
    };
};

export interface StreamWebhookDeps {
    prisma?: PrismaClient;
    streamClient?: typeof defaultStreamClient;
    enqueueTranscriptionJob?: typeof defaultEnqueueTranscriptionJob;
}

export function createStreamWebhookHandler(deps: StreamWebhookDeps = {}) {
    const prisma = deps.prisma ?? defaultPrisma;
    const streamClient = deps.streamClient ?? defaultStreamClient;
    const enqueueTranscriptionJob = deps.enqueueTranscriptionJob ?? defaultEnqueueTranscriptionJob;

    const getMeetingId = async (callCid: string) => {
        const meetingCode = getCallId(callCid);
        const meeting = await prisma.meeting.findUnique({
            where: { meetingCode },
            select: { id: true },
        });

        meetingTrace("webhook.meeting_lookup", { callCid, meetingCode, found: Boolean(meeting), meetingId: meeting?.id });
        if (!meeting) throw new Error(`Meeting ${meetingCode} was not found for Stream transcription`);
        return meeting.id;
    };

    const createWaitingJob = async (callCid: string, sourceId: string) => {
        const meetingId = await getMeetingId(callCid);
        await prisma.meeting.updateMany({
            where: { id: meetingId, startedAt: null },
            data: { startedAt: new Date() },
        });

        try {
            const job = await prisma.transcriptionJob.create({
                data: { sourceId, meetingId, status: "WAITING" },
            });
            meetingTrace("job.created", { callCid, meetingId, sourceId, jobId: job.id, status: job.status });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
                meetingTrace("job.waiting_duplicate", { callCid, meetingId, sourceId });
                return;
            }
            throw error;
        }
    };

    const enqueueReadyTranscript = async (
        callCid: string,
        sourceId: string,
        transcription: {
            session_id: string;
            url: string;
            filename: string;
        }
    ): Promise<{ jobId: string; meetingId: string } | null> => {
        if (!transcription?.url || !transcription?.session_id) {
            meetingTrace("transcription.ready_invalid_payload", {
                callCid,
                sourceId,
                hasUrl: Boolean(transcription?.url),
                hasSessionId: Boolean(transcription?.session_id),
            });
            return null;
        }

        const meetingId = await getMeetingId(callCid);
        await prisma.meeting.updateMany({
            where: { id: meetingId, startedAt: null },
            data: { startedAt: new Date() },
        });

        try {
            const job = await prisma.transcriptionJob.create({
                data: {
                    sourceId,
                    meetingId,
                    sessionId: transcription.session_id,
                    transcriptionUrl: transcription.url,
                    filename: transcription.filename,
                    status: "PENDING",
                },
            });
            meetingTrace("job.created", { callCid, meetingId, sourceId, jobId: job.id, sessionId: job.sessionId, status: job.status });
            return { jobId: job.id, meetingId: job.meetingId };
        } catch (error) {
            if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
                throw error;
            }
        }

        const updated = await prisma.transcriptionJob.updateMany({
            where: { meetingId, sourceId, status: { in: ["WAITING", "FAILED"] } },
            data: {
                meetingId,
                sessionId: transcription.session_id,
                transcriptionUrl: transcription.url,
                filename: transcription.filename,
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

    return async (req: Request, res: Response): Promise<any> => {
        const requestId = res.locals.meetingTraceId as string | undefined;
        const signature = req.headers["x-signature"];

        if (typeof signature !== "string") {
            meetingTrace("webhook.signature_missing", { requestId });
            return res.status(401).json({ success: false, message: "Missing Stream signature" });
        }

        let event: any;

        try {
            event = streamClient.verifyAndParseWebhook(req.body, signature);
            meetingTrace("webhook.verified", {
                requestId,
                type: event.type,
                callCid: "call_cid" in event ? event.call_cid : undefined,
                rawBody: Buffer.isBuffer(req.body),
            });
        } catch (error) {
            meetingTrace("webhook.verification_failed", { requestId, rawBody: Buffer.isBuffer(req.body), ...traceError(error) });
            return res.status(401).json({ success: false, message: "Invalid Stream signature" });
        }

        try {
            if (event.type === "call.recording_started") {
                const meetingCode = getCallId(event.call_cid);
                const { type, id } = parseCallCid(event.call_cid);
                const call = streamClient.video.call(type, id);
                let streamStillRecording = true;
                let startedAt = event.created_at ? new Date(event.created_at) : new Date();

                try {
                    const { call: liveCall } = await call.get();
                    streamStillRecording =
                        !liveCall.ended_at
                        && !liveCall.session?.ended_at
                        && (isStreamRecordingRunning(liveCall.egress.individual_recording?.status) || Boolean(liveCall.recording));
                } catch (error) {
                    if (isStreamNotFoundError(error)) {
                        streamStillRecording = false;
                    } else {
                        throw error;
                    }
                }

                if (!streamStillRecording) {
                    meetingTrace("recording.stale_start_ignored", { requestId, callCid: event.call_cid, sourceId: event.egress_id });
                    return res.sendStatus(200);
                }

                await prisma.meeting.updateMany({
                    where: { meetingCode, isComplete: false, startedAt: null },
                    data: { startedAt },
                });
                await prisma.meeting.updateMany({
                    where: {
                        meetingCode,
                        isComplete: false,
                        OR: [
                            { recordingStoppedAt: null },
                            { recordingStoppedAt: { lt: startedAt } },
                        ],
                    },
                    data: {
                        recordingStatus: "ACTIVE",
                        recordingStoppedByHost: false,
                        recordingStartedAt: startedAt,
                        recordingStoppedAt: null,
                    },
                });
                meetingTrace("recording.started", { requestId, callCid: event.call_cid, sourceId: event.egress_id });
                return res.sendStatus(200);
            }

            if (event.type === "call.recording_stopped" || event.type === "call.recording_failed") {
                const meetingCode = getCallId(event.call_cid);
                const { type, id } = parseCallCid(event.call_cid);
                const call = streamClient.video.call(type, id);
                let liveCall: Awaited<ReturnType<typeof call.get>>["call"] | null = null;
                let stillActive = false;

                try {
                    liveCall = (await call.get()).call;
                    stillActive =
                        !liveCall.ended_at
                        && !liveCall.session?.ended_at
                        && (isStreamRecordingRunning(liveCall.egress.individual_recording?.status) || Boolean(liveCall.recording));
                } catch (error) {
                    if (!isStreamNotFoundError(error)) {
                        throw error;
                    }
                }

                if (stillActive) {
                    meetingTrace("recording.stale_stop_ignored", { requestId, callCid: event.call_cid, type: event.type, sourceId: event.egress_id });
                    return res.sendStatus(200);
                }

                await prisma.meeting.updateMany({
                    where: { meetingCode, recordingStatus: "ACTIVE" },
                    data: {
                        recordingStatus: "STOPPED",
                        recordingStoppedAt: event.created_at ? new Date(event.created_at) : new Date(),
                    },
                });

                if (liveCall && !liveCall.ended_at && !liveCall.session?.ended_at && liveCall.custom?.recordingActive) {
                    try {
                        await call.update({
                            custom: {
                                ...(liveCall.custom || {}),
                                recordingActive: false,
                                recordingUpdatedAt: Date.now(),
                            },
                        });
                    } catch (error) {
                        meetingTrace("recording.webhook_custom_sync_failed", { requestId, callCid: event.call_cid, ...traceError(error) });
                    }
                }

                meetingTrace(event.type === "call.recording_failed" ? "recording.failed" : "recording.stopped", {
                    requestId,
                    callCid: event.call_cid,
                    sourceId: event.egress_id,
                });
                return res.sendStatus(200);
            }

            if (event.type === "call.recording_ready") {
                meetingTrace("recording.ready", {
                    requestId,
                    callCid: event.call_cid,
                    sourceId: event.egress_id,
                    recordingType: event.recording_type,
                    sessionId: event.call_recording?.session_id,
                    hasUrl: Boolean(event.call_recording?.url),
                });
                return res.sendStatus(200);
            }

            if (event.type === "call.transcription_started") {
                meetingTrace("transcription.started", { requestId, callCid: event.call_cid, sourceId: event.egress_id });
                if (typeof event.egress_id === "string" && event.egress_id) {
                    await createWaitingJob(event.call_cid, event.egress_id);
                }
                return res.sendStatus(200);
            }

            if (event.type === "call.transcription_stopped") {
                meetingTrace("transcription.stopped", { requestId, callCid: event.call_cid, sourceId: event.egress_id });
                return res.sendStatus(200);
            }

            if (event.type === "call.transcription_ready") {
                meetingTrace("transcription.ready", {
                    requestId,
                    callCid: event.call_cid,
                    sourceId: event.egress_id,
                    sessionId: event.call_transcription?.session_id,
                    hasTranscriptUrl: Boolean(event.call_transcription?.url),
                });
                if (typeof event.egress_id !== "string" || !event.egress_id) {
                    return res.sendStatus(200);
                }
                const readyJob = await enqueueReadyTranscript(event.call_cid, event.egress_id, event.call_transcription);
                if (readyJob) {
                    await enqueueTranscriptionJob(readyJob);
                    meetingTrace("job.enqueued", { requestId, jobId: readyJob.jobId, meetingId: readyJob.meetingId });
                }
                return res.sendStatus(200);
            }

            if (event.type === "call.transcription_failed") {
                meetingTrace("transcription.failed", {
                    requestId,
                    callCid: event.call_cid,
                    sourceId: event.egress_id,
                    hasProviderError: Boolean(event.error),
                });
                if (typeof event.egress_id !== "string" || !event.egress_id) {
                    return res.sendStatus(200);
                }
                const meetingId = await getMeetingId(event.call_cid);
                const maximumAttempts = Number(process.env.TRANSCRIPTION_WORKER_MAX_ATTEMPTS || 5);
                const lastError =
                    typeof event.error === "string"
                        ? event.error.slice(0, 4000)
                        : event.error
                            ? JSON.stringify(event.error).slice(0, 4000)
                            : "Stream transcription failed";

                try {
                    await prisma.transcriptionJob.create({
                        data: {
                            sourceId: event.egress_id,
                            meetingId,
                            status: "FAILED",
                            attempts: maximumAttempts,
                            lastError,
                        },
                    });
                } catch (error) {
                    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
                        throw error;
                    }
                    await prisma.transcriptionJob.updateMany({
                        where: { meetingId, sourceId: event.egress_id, status: { in: ["WAITING", "FAILED"] } },
                        data: {
                            status: "FAILED",
                            attempts: maximumAttempts,
                            lastError,
                        },
                    });
                }
                return res.sendStatus(200);
            }

            if (event.type === "call.session_started") {
                await prisma.meeting.updateMany({
                    where: { meetingCode: getCallId(event.call_cid), startedAt: null },
                    data: { startedAt: event.created_at },
                });
                meetingTrace("meeting.started", { requestId, callCid: event.call_cid });
                return res.sendStatus(200);
            }

            if (event.type === "call.ended") {
                const meetingCode = getCallId(event.call_cid);
                await prisma.meeting.updateMany({
                    where: { meetingCode, isComplete: false },
                    data: { isComplete: true },
                });
                await prisma.meeting.updateMany({
                    where: { meetingCode, recordingStatus: "ACTIVE" },
                    data: { recordingStatus: "STOPPED", recordingStoppedAt: new Date() },
                });
                meetingTrace("meeting.completed", { requestId, callCid: event.call_cid, source: "call.ended" });
                return res.sendStatus(200);
            }

            if (event.type !== "call.session_ended") {
                meetingTrace("webhook.ignored", { requestId, type: event.type });
                return res.sendStatus(200);
            }

            const call = streamClient.video.call(event.call.type, event.call.id);
            const callResponse = await call.get();
            meetingTrace("session.ended", {
                requestId,
                callCid: event.call_cid,
                recordingStatus: callResponse.call.egress.individual_recording?.status,
                transcribing: callResponse.call.transcribing,
            });
            // Ignore a delayed event belonging to an older session. Never stop a new session.
            const session = callResponse.call.session;
            if ((callResponse.call.current_session_id && callResponse.call.current_session_id !== event.session_id)
                || (session && session.id !== event.session_id)) {
                meetingTrace("session.stale_end_ignored", { requestId, callCid: event.call_cid });
                return res.sendStatus(200);
            }
            if (!callResponse.call.ended_at && session && !session.ended_at) {
                meetingTrace("session.active_end_ignored", { requestId, callCid: event.call_cid });
                return res.sendStatus(200);
            }
            const meetingCode = getCallId(event.call_cid);
            await prisma.meeting.updateMany({
                where: { meetingCode, isComplete: false },
                data: { isComplete: true },
            });
            await prisma.meeting.updateMany({
                where: { meetingCode, recordingStatus: "ACTIVE" },
                data: { recordingStatus: "STOPPED", recordingStoppedAt: new Date() },
            });
            meetingTrace("meeting.completed", { requestId, callCid: event.call_cid, source: "session_ended" });
            const stopOperations: Promise<unknown>[] = [];

            const recStatus = callResponse.call.egress.individual_recording?.status;
            if (recStatus === "active" || recStatus === "starting") {
                stopOperations.push(call.stopRecording({ recording_type: "individual" }));
            }
            if (callResponse.call.transcribing) {
                stopOperations.push(call.stopTranscription());
            }

            await Promise.all(stopOperations);
            meetingTrace("session.stop_finished", { requestId, callCid: event.call_cid, operations: stopOperations.length });
            return res.sendStatus(200);
        } catch (error) {
            meetingTrace("webhook.handler_failed", {
                requestId,
                type: event.type,
                callCid: "call_cid" in event ? event.call_cid : undefined,
                ...traceError(error),
            });
            return res.sendStatus(500);
        }
    };
}

export const handleStreamWebhook = createStreamWebhookHandler();
