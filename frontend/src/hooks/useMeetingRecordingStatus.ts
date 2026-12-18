import { useCallback, useEffect, useRef, useState } from "react";
import {
  CallingState,
  useCallStateHooks,
  type Call,
} from "@stream-io/video-react-sdk";
import axios from "axios";
import toast from "react-hot-toast";
import api from "@/lib/axios";
import { getApiErrorMessage } from "@/lib/feedback";
import {
  extractStreamRecordingState,
  getRecordingTransitionToast,
  reconcileRecordingSnapshot,
  type RecordingSnapshot,
  type StreamCallSnapshotInput,
} from "@/lib/recordingStatus";

interface RecordingStatusApiResponse {
  success: boolean;
  isRecording: boolean;
  recordingStoppedByHost: boolean;
  recordingUpdatedAt?: number;
  isHost: boolean;
  hasInsights?: boolean;
}

export function useMeetingRecordingStatus(
  call: Call | undefined,
  userId: string,
  initialIsHost = false
) {
  const {
    useCallCallingState,
    useIsCallRecordingInProgress,
    useCallEgress,
    useCallCustomData,
    useCallCreatedBy,
  } = useCallStateHooks();

  const callingState = useCallCallingState();
  const streamRecording = useIsCallRecordingInProgress();
  const egress = useCallEgress();
  const customData = useCallCustomData();
  const createdBy = useCallCreatedBy();

  const [snapshot, setSnapshot] = useState<RecordingSnapshot>(() =>
    extractStreamRecordingState({
      recording: call?.state.recording,
      egress: call?.state.egress as StreamCallSnapshotInput["egress"],
      custom: call?.state.custom,
    })
  );
  const [isHost, setIsHost] = useState<boolean>(
    () => initialIsHost || Boolean(call?.state.createdBy?.id === userId)
  );
  const [hasInsights, setHasInsights] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);

  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const initializedRef = useRef(false);
  const prevRecordingRef = useRef(snapshot.isRecording);
  const prevCallingStateRef = useRef(callingState);
  const liveSeqRef = useRef(0);

  const applySnapshot = useCallback(
    (incoming: RecordingSnapshot, allowToast: boolean) => {
      const next = reconcileRecordingSnapshot(snapshotRef.current, incoming);
      snapshotRef.current = next;
      setSnapshot(next);

      if (!initializedRef.current) {
        prevRecordingRef.current = next.isRecording;
        return;
      }

      if (allowToast) {
        const transition = getRecordingTransitionToast(
          prevRecordingRef.current,
          next.isRecording,
          initializedRef.current
        );
        if (transition === "started") {
          toast.success("Recording started", { id: "meeting-recording-status" });
        } else if (transition === "stopped") {
          toast("Recording stopped", { id: "meeting-recording-status" });
        }
      }
      prevRecordingRef.current = next.isRecording;
    },
    []
  );

  useEffect(() => {
    if (initialIsHost || createdBy?.id === userId) {
      setIsHost(true);
    }
  }, [initialIsHost, createdBy?.id, userId]);

  // Sync from reactive Stream CallState observables.
  useEffect(() => {
    if (callingState !== CallingState.JOINED) return;
    const derived = extractStreamRecordingState({
      recording: streamRecording,
      egress: egress as StreamCallSnapshotInput["egress"],
      custom: customData,
    });
    applySnapshot(derived, initializedRef.current);
  }, [callingState, streamRecording, egress, customData, applySnapshot]);

  // Subscribe to real-time Stream recording & custom status events.
  useEffect(() => {
    if (!call) return;

    const handleStarted = () => {
      liveSeqRef.current += 1;
      applySnapshot(
        { isRecording: true, updatedAt: snapshotRef.current.updatedAt + 1 },
        true
      );
    };

    const handleStopped = () => {
      liveSeqRef.current += 1;
      applySnapshot(
        { isRecording: false, updatedAt: snapshotRef.current.updatedAt + 1 },
        true
      );
    };

    const handleCallUpdated = (event: { call?: StreamCallSnapshotInput }) => {
      if (!event?.call) return;
      liveSeqRef.current += 1;
      applySnapshot(extractStreamRecordingState(event.call), true);
    };

    const handleCustomEvent = (event: { custom?: Record<string, unknown> }) => {
      const payload = event?.custom;
      if (!payload || payload.type !== "heymint.recording_status") return;
      if (typeof payload.isRecording !== "boolean") return;
      liveSeqRef.current += 1;
      applySnapshot(
        {
          isRecording: payload.isRecording,
          updatedAt:
            typeof payload.recordingUpdatedAt === "number"
              ? payload.recordingUpdatedAt
              : snapshotRef.current.updatedAt + 1,
        },
        true
      );
    };

    const unsubscribers = [
      call.on("call.recording_started", handleStarted),
      call.on("call.recording_stopped", handleStopped),
      call.on("call.recording_failed", handleStopped),
      call.on("call.updated", handleCallUpdated as Parameters<Call["on"]>[1]),
      call.on("custom", handleCustomEvent as Parameters<Call["on"]>[1]),
    ];

    return () => {
      for (const unsubscribe of unsubscribers) {
        if (typeof unsubscribe === "function") unsubscribe();
      }
    };
  }, [call, applySnapshot]);

  // Reconcile with backend on initial join and after reconnects.
  useEffect(() => {
    const previousState = prevCallingStateRef.current;
    prevCallingStateRef.current = callingState;

    if (!call || callingState !== CallingState.JOINED) return;

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const isReconnect =
      initializedRef.current && previousState !== CallingState.JOINED;

    const syncFromBackend = async (allow403Retry: boolean) => {
      const syncSeq = liveSeqRef.current;
      try {
        const { data } = await api.get<RecordingStatusApiResponse>(
          `/api/meeting/${call.id}/recording/status`,
          { timeout: 10_000 }
        );
        if (cancelled || !data.success) return;
        if (typeof data.isHost === "boolean") {
          setIsHost(data.isHost);
        }
        if (typeof data.hasInsights === "boolean") {
          setHasInsights(data.hasInsights);
        }
        if (liveSeqRef.current !== syncSeq) {
          if (!initializedRef.current) {
            initializedRef.current = true;
            prevRecordingRef.current = snapshotRef.current.isRecording;
          }
          return;
        }
        const incoming: RecordingSnapshot = {
          isRecording: Boolean(data.isRecording),
          updatedAt:
            typeof data.recordingUpdatedAt === "number"
              ? data.recordingUpdatedAt
              : snapshotRef.current.updatedAt,
        };
        if (!initializedRef.current) {
          initializedRef.current = true;
          applySnapshot(incoming, false);
        } else {
          applySnapshot(incoming, isReconnect);
        }
      } catch (error) {
        if (!cancelled && allow403Retry && axios.isAxiosError(error) && error.response?.status === 403) {
          retryTimer = setTimeout(() => void syncFromBackend(false), 1500);
          return;
        }
        // Fall back to Stream call state if backend check transiently fails.
        if (!cancelled && !initializedRef.current) {
          initializedRef.current = true;
          prevRecordingRef.current = snapshotRef.current.isRecording;
        }
      }
    };

    void syncFromBackend(true);

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [call, callingState, applySnapshot]);

  // After recording stops while the call continues, check lightly for partial insights readiness.
  useEffect(() => {
    if (!call || callingState !== CallingState.JOINED || snapshot.isRecording || hasInsights) {
      return;
    }

    let cancelled = false;
    const pollDelays = [5000, 10000, 15000, 20000];
    let step = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const checkInsights = async () => {
      try {
        const { data } = await api.get<RecordingStatusApiResponse>(
          `/api/meeting/${call.id}/recording/status`,
          { timeout: 10_000 }
        );
        if (cancelled) return;
        if (data.success && data.hasInsights) {
          setHasInsights(true);
          return;
        }
      } catch {
        // Ignore transient polling failures during active call.
      }
      if (!cancelled && step < pollDelays.length) {
        timer = setTimeout(() => void checkInsights(), pollDelays[step++]);
      }
    };

    timer = setTimeout(() => void checkInsights(), pollDelays[step++]);

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [call, callingState, snapshot.isRecording, hasInsights]);

  const startRecording = useCallback(async () => {
    if (!call || !isHost || isUpdating) return;
    setIsUpdating(true);
    try {
      const { data } = await api.post<RecordingStatusApiResponse>(
        `/api/meeting/${call.id}/recording/start`,
        undefined,
        { timeout: 45_000 }
      );
      if (data.success) {
        liveSeqRef.current += 1;
        applySnapshot(
          {
            isRecording: Boolean(data.isRecording),
            updatedAt:
              typeof data.recordingUpdatedAt === "number"
                ? data.recordingUpdatedAt
                : snapshotRef.current.updatedAt + 1,
          },
          true
        );
      }
    } catch (error) {
      toast.error(
        getApiErrorMessage(error, "Could not start recording. Please try again.")
      );
    } finally {
      setIsUpdating(false);
    }
  }, [call, isHost, isUpdating, applySnapshot]);

  const stopRecording = useCallback(async () => {
    if (!call || !isHost || isUpdating) return;
    setIsUpdating(true);
    try {
      const { data } = await api.post<RecordingStatusApiResponse>(
        `/api/meeting/${call.id}/recording/stop`,
        undefined,
        { timeout: 30_000 }
      );
      if (data.success) {
        liveSeqRef.current += 1;
        applySnapshot(
          {
            isRecording: Boolean(data.isRecording),
            updatedAt:
              typeof data.recordingUpdatedAt === "number"
                ? data.recordingUpdatedAt
                : snapshotRef.current.updatedAt + 1,
          },
          true
        );
      }
    } catch (error) {
      toast.error(
        getApiErrorMessage(error, "Could not stop recording. Please try again.")
      );
    } finally {
      setIsUpdating(false);
    }
  }, [call, isHost, isUpdating, applySnapshot]);

  return {
    isRecording: snapshot.isRecording,
    isHost,
    hasInsights,
    isUpdating,
    startRecording,
    stopRecording,
  };
}
