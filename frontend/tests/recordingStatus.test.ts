import test from "node:test";
import assert from "node:assert/strict";
import {
  extractStreamRecordingState,
  getRecordingTransitionToast,
  reconcileRecordingSnapshot,
} from "../src/lib/recordingStatus.ts";

test("extractStreamRecordingState detects individual recording active even when composite recording flag is false", () => {
  const active = extractStreamRecordingState({
    recording: false,
    egress: { individual_recording: { status: "active" } },
  });
  assert.equal(active.isRecording, true);

  const starting = extractStreamRecordingState({
    recording: false,
    egress: { individual_recording: { status: "starting" } },
  });
  assert.equal(starting.isRecording, true);

  const stopped = extractStreamRecordingState({
    recording: false,
    egress: { individual_recording: { status: "stopped" } },
    custom: { recordingActive: true },
  });
  assert.equal(stopped.isRecording, false);
});

test("extractStreamRecordingState falls back to custom metadata when individual_recording is absent", () => {
  const active = extractStreamRecordingState({
    custom: { recordingActive: true, recordingUpdatedAt: 1200 },
  });
  assert.deepEqual(active, { isRecording: true, updatedAt: 1200 });

  const inactive = extractStreamRecordingState({});
  assert.deepEqual(inactive, { isRecording: false, updatedAt: 0 });
});

test("reconcileRecordingSnapshot prevents stale updates from overwriting newer recording state", () => {
  const current = { isRecording: false, updatedAt: 2000 };
  const stale = { isRecording: true, updatedAt: 1500 };
  assert.deepEqual(reconcileRecordingSnapshot(current, stale), current);

  const staleUntimestamped = { isRecording: true, updatedAt: 0 };
  assert.deepEqual(reconcileRecordingSnapshot(current, staleUntimestamped), current);

  const newer = { isRecording: true, updatedAt: 2500 };
  assert.deepEqual(reconcileRecordingSnapshot(current, newer), newer);
});

test("getRecordingTransitionToast emits notifications only for post-join transitions", () => {
  // Joining an already-recording meeting should not emit a start toast.
  assert.equal(getRecordingTransitionToast(false, true, false), null);
  assert.equal(getRecordingTransitionToast(true, true, false), null);

  // Live transitions while joined emit start/stop notifications.
  assert.equal(getRecordingTransitionToast(false, true, true), "started");
  assert.equal(getRecordingTransitionToast(true, false, true), "stopped");

  // Duplicate events do not emit duplicate notifications.
  assert.equal(getRecordingTransitionToast(true, true, true), null);
  assert.equal(getRecordingTransitionToast(false, false, true), null);
});

test("reconcileRecordingSnapshot handles monotonic server/event sequence without client clock skew", () => {
  // Simulate server custom.recordingUpdatedAt far in the future relative to client clock.
  const serverStart = { isRecording: true, updatedAt: 9_999_999_999_000 };
  // Live call.recording_stopped bumps current updatedAt + 1 instead of using skewed client Date.now().
  const liveStop = reconcileRecordingSnapshot(serverStart, {
    isRecording: false,
    updatedAt: serverStart.updatedAt + 1,
  });
  assert.deepEqual(liveStop, { isRecording: false, updatedAt: 9_999_999_999_001 });

  // Stale observable carrying earlier serverStart timestamp cannot overwrite liveStop.
  const staleObservable = extractStreamRecordingState({
    recording: false,
    egress: { individual_recording: { status: "active" } },
    custom: { recordingUpdatedAt: 9_999_999_999_000 },
  });
  assert.deepEqual(reconcileRecordingSnapshot(liveStop, staleObservable), liveStop);

  // Subsequent server metadata sync after stop reconciles cleanly.
  const serverStop = { isRecording: false, updatedAt: 9_999_999_999_500 };
  assert.deepEqual(reconcileRecordingSnapshot(liveStop, serverStop), serverStop);
});
