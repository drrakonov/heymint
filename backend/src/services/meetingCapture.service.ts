import { streamClient as defaultStreamClient } from "../utils/streamClient";
import { meetingTrace, traceError } from "../utils/meetingTrace";

export const isStreamRecordingRunning = (status?: string) =>
    status === "active" || status === "starting";

export const isStreamNotFoundError = (error: unknown) => {
    const err = error as { status?: number; code?: number } | null;
    return err?.status === 404 || err?.code === 16;
};

export const NON_HOST_REVOKED_PERMISSIONS = [
    "start-record-call",
    "stop-record-call",
    "start-individual-record-call",
    "stop-individual-record-call",
    "start-transcription-call",
    "stop-transcription-call",
    "update-call-settings",
    "end-call",
] as const;

type StreamClientLike = typeof defaultStreamClient;

export function createMeetingCaptureService(deps: {
    streamClient?: StreamClientLike;
    startingRetryDelayMs?: number;
} = {}) {
    const streamClient = deps.streamClient ?? defaultStreamClient;
    const startingRetryDelayMs = deps.startingRetryDelayMs ?? 600;
    const starts = new Map<string, Promise<{ recordingUpdatedAt: number }>>();
    const stops = new Map<string, Promise<{ alreadyStopped: boolean; recordingStatus?: string; recordingUpdatedAt: number }>>();

    // Coalesce overlapping requests in this process. Provider state is rechecked after
    // conflicts as another API instance may also be starting the same capture.
    function ensureMeetingCapture(meetingCode: string): Promise<{ recordingUpdatedAt: number }> {
        const existing = starts.get(meetingCode);
        if (existing) return existing;
        const task = (async () => {
            const pendingStop = stops.get(meetingCode);
            if (pendingStop) {
                await pendingStop.catch(() => undefined);
            }
            return start(meetingCode);
        })().finally(() => { starts.delete(meetingCode); });
        starts.set(meetingCode, task);
        return task;
    }

    function stopMeetingCapture(
        meetingCode: string,
        actorUserId?: string
    ): Promise<{ alreadyStopped: boolean; recordingStatus?: string; recordingUpdatedAt: number }> {
        const existing = stops.get(meetingCode);
        if (existing) return existing;
        const task = (async () => {
            const pendingStart = starts.get(meetingCode);
            if (pendingStart) {
                await pendingStart.catch(() => undefined);
            }
            return stop(meetingCode, actorUserId);
        })().finally(() => { stops.delete(meetingCode); });
        stops.set(meetingCode, task);
        return task;
    }

    async function syncCallRecordingMetadata(
        call: ReturnType<StreamClientLike["video"]["call"]>,
        currentCustom: Record<string, any> | undefined,
        active: boolean,
        stoppedByHost: boolean,
        actorUserId?: string
    ) {
        const updatedAt = Date.now();
        try {
            await call.update({
                settings_override: active
                    ? {
                        individual_recording: { mode: "auto-on", output_types: ["audio_only"] },
                        transcription: { mode: "auto-on", language: "auto" },
                    }
                    : {
                        individual_recording: { mode: "available", output_types: ["audio_only"] },
                        transcription: { mode: "available", language: "auto" },
                    },
                custom: {
                    ...(currentCustom || {}),
                    recordingActive: active,
                    recordingStoppedByHost: stoppedByHost,
                    recordingUpdatedAt: updatedAt,
                },
            });
        } catch (error) {
            meetingTrace("recording.metadata_sync_failed", {
                meetingCode: call.id,
                active,
                ...traceError(error),
            });
        }

        if (typeof call.sendCallEvent === "function") {
            try {
                await call.sendCallEvent({
                    ...(actorUserId ? { user_id: actorUserId } : {}),
                    custom: {
                        type: "heymint.recording_status",
                        isRecording: active,
                        stoppedByHost,
                        recordingUpdatedAt: updatedAt,
                    },
                });
            } catch (error) {
                meetingTrace("recording.event_emit_failed", {
                    meetingCode: call.id,
                    active,
                    ...traceError(error),
                });
            }
        }
        return updatedAt;
    }

    async function start(meetingCode: string): Promise<{ recordingUpdatedAt: number }> {
        const call = streamClient.video.call("default", meetingCode);
        const { call: current } = await call.get();
        if (current.ended_at || !current.current_session_id || current.session?.ended_at) {
            throw new Error("Meeting session is not active");
        }
        const sessionId = current.current_session_id;
        meetingTrace("recording.call_state", {
            meetingCode,
            sessionId,
            transcribing: current.transcribing,
            recordingStatus: current.egress.individual_recording?.status,
        });
        if (isStreamRecordingRunning(current.egress.individual_recording?.status) && current.transcribing) {
            if (!current.custom?.recordingActive || current.custom?.recordingStoppedByHost) {
                const updatedAt = await syncCallRecordingMetadata(call, current.custom, true, false, current.created_by?.id);
                return { recordingUpdatedAt: updatedAt };
            }
            const existingUpdatedAt =
                typeof current.custom?.recordingUpdatedAt === "number"
                    ? current.custom.recordingUpdatedAt
                    : Date.now();
            return { recordingUpdatedAt: existingUpdatedAt };
        }
        if (current.egress.individual_recording?.status === "stopping") {
            throw new Error("Recording is still stopping; retry shortly");
        }

        let updatedAt = Date.now();
        if (!isStreamRecordingRunning(current.egress.individual_recording?.status)) {
            const needsModeUpdate =
                current.settings?.individual_recording?.mode !== "auto-on"
                || current.settings?.transcription?.mode !== "auto-on"
                || !current.custom?.recordingActive
                || Boolean(current.custom?.recordingStoppedByHost);

            if (needsModeUpdate) {
                updatedAt = Date.now();
                await call.update({
                    settings_override: {
                        individual_recording: { mode: "auto-on", output_types: ["audio_only"] },
                        transcription: { mode: "auto-on", language: "auto" },
                    },
                    custom: {
                        ...(current.custom || {}),
                        recordingActive: true,
                        recordingStoppedByHost: false,
                        recordingUpdatedAt: updatedAt,
                    },
                });
            }
            meetingTrace("recording.stream_start_requested", { meetingCode, sessionId });
            try {
                await call.startRecording({ recording_type: "individual" });
            } catch (error) {
                const fresh = (await call.get()).call;
                if (fresh.current_session_id !== sessionId || !isStreamRecordingRunning(fresh.egress.individual_recording?.status)) {
                    throw error;
                }
            }
            meetingTrace("recording.stream_start_accepted", { meetingCode, sessionId });
        }

        if (!current.transcribing) {
            meetingTrace("transcription.stream_start_requested", { meetingCode, sessionId });
            try {
                await call.startTranscription({ language: "auto" });
            } catch (error) {
                const fresh = (await call.get()).call;
                // Never roll back working audio capture because transcription failed.
                if (fresh.current_session_id !== sessionId || !fresh.transcribing) throw error;
            }
            meetingTrace("transcription.stream_start_accepted", { meetingCode, sessionId });
        }

        if (isStreamRecordingRunning(current.egress.individual_recording?.status)
            && (!current.custom?.recordingActive || current.custom?.recordingStoppedByHost)) {
            updatedAt = await syncCallRecordingMetadata(call, current.custom, true, false, current.created_by?.id);
        } else {
            updatedAt = Date.now();
            if (typeof call.sendCallEvent === "function") {
                try {
                    await call.sendCallEvent({
                        ...(current.created_by?.id ? { user_id: current.created_by.id } : {}),
                        custom: {
                            type: "heymint.recording_status",
                            isRecording: true,
                            stoppedByHost: false,
                            recordingUpdatedAt: updatedAt,
                        },
                    });
                } catch (error) {
                    meetingTrace("recording.event_emit_failed", {
                        meetingCode,
                        active: true,
                        ...traceError(error),
                    });
                }
            }
        }
        return { recordingUpdatedAt: updatedAt };
    }

    async function stop(
        meetingCode: string,
        actorUserId?: string
    ): Promise<{ alreadyStopped: boolean; recordingStatus?: string; recordingUpdatedAt: number }> {
        const call = streamClient.video.call("default", meetingCode);
        let current;
        try {
            current = (await call.get()).call;
        } catch (error) {
            if (isStreamNotFoundError(error)) {
                return { alreadyStopped: true, recordingStatus: "inactive", recordingUpdatedAt: Date.now() };
            }
            throw error;
        }

        let recordingStatus = current.egress.individual_recording?.status;
        let isTranscribing = Boolean(current.transcribing);

        if (recordingStatus === "starting" && startingRetryDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, startingRetryDelayMs));
            current = (await call.get()).call;
            recordingStatus = current.egress.individual_recording?.status;
            isTranscribing = Boolean(current.transcribing);
        }

        meetingTrace("recording.stop_state", { meetingCode, recordingStatus, transcribing: isTranscribing });

        if (!isStreamRecordingRunning(recordingStatus) && !isTranscribing) {
            let updatedAt = Date.now();
            if (!current.ended_at && !current.session?.ended_at) {
                updatedAt = await syncCallRecordingMetadata(call, current.custom, false, true, actorUserId || current.created_by?.id);
            }
            return {
                alreadyStopped: recordingStatus !== "stopping",
                recordingStatus: recordingStatus || "inactive",
                recordingUpdatedAt: updatedAt,
            };
        }

        const stopOperations: Promise<unknown>[] = [];
        if (isStreamRecordingRunning(recordingStatus)) {
            stopOperations.push(call.stopRecording({ recording_type: "individual" }));
        }
        if (isTranscribing) {
            stopOperations.push(call.stopTranscription());
        }

        const results = await Promise.allSettled(stopOperations);
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");

        let finalRecordingStatus = recordingStatus;
        if (failures.length > 0) {
            const fresh = (await call.get()).call;
            finalRecordingStatus = fresh.egress.individual_recording?.status;
            if (finalRecordingStatus === "starting") {
                throw new Error("Recording is still starting; retry shortly");
            }
            if (isStreamRecordingRunning(finalRecordingStatus) || fresh.transcribing) {
                throw failures[0].reason;
            }
        }

        let updatedAt = Date.now();
        if (!current.ended_at && !current.session?.ended_at) {
            updatedAt = await syncCallRecordingMetadata(call, current.custom, false, true, actorUserId || current.created_by?.id);
        }

        meetingTrace("recording.stop_finished", { meetingCode, operations: stopOperations.length });
        return {
            alreadyStopped: false,
            recordingStatus: finalRecordingStatus || "stopped",
            recordingUpdatedAt: updatedAt,
        };
    }

    async function revokeNonHostRecordingPermissions(meetingCode: string, userId: string) {
        const call = streamClient.video.call("default", meetingCode);
        if (typeof call.updateUserPermissions !== "function") return;
        try {
            await call.updateUserPermissions({
                user_id: userId,
                revoke_permissions: [...NON_HOST_REVOKED_PERMISSIONS],
            });
        } catch (error) {
            if (!isStreamNotFoundError(error)) {
                meetingTrace("recording.permission_revoke_failed", {
                    meetingCode,
                    userId,
                    ...traceError(error),
                });
            }
        }
    }

    return {
        ensureMeetingCapture,
        stopMeetingCapture,
        revokeNonHostRecordingPermissions,
    };
}

export const {
    ensureMeetingCapture,
    stopMeetingCapture,
    revokeNonHostRecordingPermissions,
} = createMeetingCaptureService();
