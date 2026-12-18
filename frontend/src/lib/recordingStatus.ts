export interface RecordingSnapshot {
  isRecording: boolean;
  updatedAt: number;
}

export interface StreamCallSnapshotInput {
  recording?: boolean;
  egress?: {
    individual_recording?: {
      status?: string;
    };
  };
  custom?: Record<string, unknown>;
}

export function isIndividualRecordingActive(status?: string): boolean {
  return status === "active" || status === "starting";
}

export function extractStreamRecordingState(
  input: StreamCallSnapshotInput
): RecordingSnapshot {
  const individualStatus = input.egress?.individual_recording?.status;
  const customUpdatedAt =
    typeof input.custom?.recordingUpdatedAt === "number"
      ? input.custom.recordingUpdatedAt
      : 0;
  const customActive =
    typeof input.custom?.recordingActive === "boolean"
      ? input.custom.recordingActive
      : undefined;

  if (individualStatus !== undefined) {
    const active =
      isIndividualRecordingActive(individualStatus) || Boolean(input.recording);
    return { isRecording: active, updatedAt: customUpdatedAt };
  }

  if (input.recording) {
    return { isRecording: true, updatedAt: customUpdatedAt };
  }

  if (customActive !== undefined) {
    return { isRecording: customActive, updatedAt: customUpdatedAt };
  }

  return { isRecording: false, updatedAt: customUpdatedAt };
}

export function reconcileRecordingSnapshot(
  current: RecordingSnapshot,
  incoming: RecordingSnapshot
): RecordingSnapshot {
  if (current.updatedAt > incoming.updatedAt) {
    return current;
  }
  return {
    isRecording: incoming.isRecording,
    updatedAt: Math.max(current.updatedAt, incoming.updatedAt),
  };
}

export function getRecordingTransitionToast(
  previous: boolean,
  next: boolean,
  initialized: boolean
): "started" | "stopped" | null {
  if (!initialized || previous === next) {
    return null;
  }
  return next ? "started" : "stopped";
}
