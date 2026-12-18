import "dotenv/config";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import expressAsyncHandler from "express-async-handler";
import jwt from "jsonwebtoken";
import { Prisma } from "@prisma/client";
import { createMeetingCaptureService } from "../dist/services/meetingCapture.service.js";
import { createMeetingController } from "../dist/controllers/meeting.controller.js";
import { createStreamWebhookHandler } from "../dist/controllers/streamWebhook.controller.js";
import { createSummarizerController } from "../dist/controllers/summarizer.controller.js";
import { createChatController } from "../dist/controllers/chat.controller.js";
import { createTranscriptionWorkerHandlers } from "../dist/workers/transcription.worker.js";
import { authenticate } from "../dist/middlewares/auth.middleware.js";
import { generateAccessToken } from "../dist/utils/jwt.js";
import { buildTranscriptChunks } from "../dist/utils/transcriptChunks.js";

process.env.JWT_ACCESS_SECRET ||= "test-access-secret-12345";
process.env.TRANSCRIPTION_WORKER_MAX_ATTEMPTS ||= "5";

type MeetingRecord = {
    id: string;
    title: string;
    desc: string;
    createdById: string;
    createdAt: Date;
    isDeleted: boolean;
    isComplete: boolean;
    startedAt: Date | null;
    startingTime: Date;
    isProtected: boolean;
    password: string | null;
    meetingCode: string;
    isScheduled: boolean;
    recordingStatus: "IDLE" | "ACTIVE" | "STOPPED";
    recordingStoppedByHost: boolean;
    recordingStartedAt: Date | null;
    recordingStoppedAt: Date | null;
};

type ParticipantRecord = {
    id: string;
    meetingId: string;
    userId: string;
    firstJoinedAt: Date;
    lastJoinedAt: Date;
    joinCount: number;
};

type JobRecord = {
    id: string;
    sourceId: string;
    meetingId: string;
    sessionId: string | null;
    transcriptionUrl: string | null;
    filename: string | null;
    status: "WAITING" | "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED";
    attempts: number;
    availableAt: Date;
    leaseToken: string | null;
    leaseExpiresAt: Date | null;
    lastError: string | null;
    createdAt: Date;
    updatedAt: Date;
};

type SegmentRecord = {
    id: string;
    meetingId: string;
    transcriptionJobId: string;
    sequence: number;
    sessionId: string;
    speakerId: string;
    speakerName: string | null;
    startedAt: Date;
    endedAt: Date;
    startMs: number;
    endMs: number;
    text: string;
    createdAt: Date;
};

function makeP2002(message: string) {
    return new Prisma.PrismaClientKnownRequestError(message, {
        code: "P2002",
        clientVersion: "6.19.3",
    });
}

function createInMemoryPrisma() {
    const users = new Map<string, { id: string; name: string; email: string }>();
    const meetings = new Map<string, MeetingRecord>();
    const participants: ParticipantRecord[] = [];
    const jobs: JobRecord[] = [];
    const segments: SegmentRecord[] = [];
    const summaries = new Map<string, { id: number; meetingId: string; content: string; transcription: string | null }>();
    const chunks = new Map<string, Array<{ id: string; meetingId: string; content: string; segments: unknown; embedding: number[] }>>();
    let summarySeq = 1;

    const matchWhere = (row: Record<string, any>, where: Record<string, any> | undefined): boolean => {
        if (!where) return true;
        for (const [key, value] of Object.entries(where)) {
            if (key === "AND" && Array.isArray(value)) {
                if (!value.every((sub) => matchWhere(row, sub))) return false;
                continue;
            }
            if (key === "OR" && Array.isArray(value)) {
                if (!value.some((sub) => matchWhere(row, sub))) return false;
                continue;
            }
            if (value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) {
                if ("in" in value && Array.isArray(value.in)) {
                    if (!value.in.includes(row[key])) return false;
                    continue;
                }
                if ("not" in value) {
                    if (value.not === null && row[key] === null) return false;
                    if (value.not !== null && row[key] === value.not) return false;
                    continue;
                }
                if ("lt" in value && !(row[key] < value.lt)) return false;
                if ("lte" in value && !(row[key] <= value.lte)) return false;
                if ("gt" in value && !(row[key] > value.gt)) return false;
                continue;
            }
            if (row[key] !== value) return false;
        }
        return true;
    };

    const txClient: any = {
        user: {
            findUnique: async ({ where }: any) => users.get(where.id) ?? null,
            findMany: async ({ where }: any) => {
                const ids: string[] = where?.id?.in || [];
                return [...users.values()].filter((u) => ids.includes(u.id));
            },
        },
        meeting: {
            create: async ({ data }: any) => {
                const rec: MeetingRecord = {
                    id: data.id || crypto.randomUUID(),
                    title: data.title,
                    desc: data.desc,
                    createdById: data.createdById,
                    createdAt: new Date(),
                    isDeleted: false,
                    isComplete: false,
                    startedAt: data.startedAt ?? null,
                    startingTime: data.startingTime instanceof Date ? data.startingTime : new Date(data.startingTime),
                    isProtected: Boolean(data.isProtected),
                    password: data.password ?? null,
                    meetingCode: data.meetingCode,
                    isScheduled: Boolean(data.isScheduled),
                    recordingStatus: data.recordingStatus ?? "IDLE",
                    recordingStoppedByHost: Boolean(data.recordingStoppedByHost),
                    recordingStartedAt: data.recordingStartedAt ?? null,
                    recordingStoppedAt: data.recordingStoppedAt ?? null,
                };
                meetings.set(rec.id, rec);
                return rec;
            },
            findUnique: async ({ where, select }: any) => {
                const found = [...meetings.values()].find((m) =>
                    where.id ? m.id === where.id : m.meetingCode === where.meetingCode
                );
                if (!found) return null;
                const copy: any = { ...found };
                if (select?.createdBy) {
                    const owner = users.get(found.createdById);
                    copy.createdBy = { name: owner?.name || "Host" };
                }
                if (select?.participants) {
                    const uid = select.participants.where?.userId;
                    copy.participants = participants.filter((p) => p.meetingId === found.id && (!uid || p.userId === uid));
                }
                if (select?.summary) {
                    const sum = summaries.get(found.id);
                    copy.summary = sum ? { ...sum } : null;
                }
                if (select?.transcriptionJobs) {
                    copy.transcriptionJobs = jobs
                        .filter((j) => j.meetingId === found.id)
                        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
                }
                return copy;
            },
            findFirst: async ({ where }: any) => {
                const found = [...meetings.values()].find((m) => matchWhere(m, where));
                if (!found) return null;
                return { ...found, summary: summaries.get(found.id) ?? null };
            },
            findMany: async ({ where, select }: any) => {
                return [...meetings.values()]
                    .filter((m) => {
                        if (where?.AND) {
                            return !m.isDeleted;
                        }
                        return matchWhere(m, where);
                    })
                    .map((found) => {
                        const copy: any = { ...found };
                        if (select?.createdBy) {
                            copy.createdBy = { name: users.get(found.createdById)?.name || "Host" };
                        }
                        if (select?.participants) {
                            const uid = select.participants.where?.userId;
                            copy.participants = participants.filter((p) => p.meetingId === found.id && (!uid || p.userId === uid));
                        }
                        if (select?.summary) {
                            const sum = summaries.get(found.id);
                            copy.summary = sum ? { id: sum.id } : null;
                        }
                        return copy;
                    });
            },
            count: async ({ where }: any) => {
                return [...meetings.values()].filter((m) => !m.isDeleted && matchWhere(m, where)).length;
            },
            update: async ({ where, data }: any) => {
                const found = [...meetings.values()].find((m) =>
                    where.id ? m.id === where.id : m.meetingCode === where.meetingCode
                );
                if (!found) throw new Error("Meeting not found");
                Object.assign(found, data);
                return { ...found };
            },
            updateMany: async ({ where, data }: any) => {
                let count = 0;
                for (const m of meetings.values()) {
                    if (matchWhere(m, where)) {
                        Object.assign(m, data);
                        count++;
                    }
                }
                return { count };
            },
        },
        meetingParticipant: {
            findUnique: async ({ where }: any) => {
                const key = where.meetingId_userId;
                return participants.find((p) => p.meetingId === key.meetingId && p.userId === key.userId) ?? null;
            },
            create: async ({ data }: any) => {
                if (participants.some((p) => p.meetingId === data.meetingId && p.userId === data.userId)) {
                    throw makeP2002("Duplicate participant");
                }
                const rec: ParticipantRecord = {
                    id: crypto.randomUUID(),
                    meetingId: data.meetingId,
                    userId: data.userId,
                    firstJoinedAt: data.firstJoinedAt || new Date(),
                    lastJoinedAt: data.lastJoinedAt || new Date(),
                    joinCount: data.joinCount ?? 1,
                };
                participants.push(rec);
                return rec;
            },
            updateMany: async ({ where, data }: any) => {
                let count = 0;
                for (const p of participants) {
                    if (matchWhere(p, where)) {
                        if (data.lastJoinedAt) p.lastJoinedAt = data.lastJoinedAt;
                        if (data.joinCount?.increment) p.joinCount += data.joinCount.increment;
                        count++;
                    }
                }
                return { count };
            },
        },
        transcriptionJob: {
            create: async ({ data }: any) => {
                if (jobs.some((j) => j.meetingId === data.meetingId && j.sourceId === data.sourceId)) {
                    throw makeP2002("Duplicate transcription job");
                }
                const now = new Date(Date.now() + jobs.length);
                const rec: JobRecord = {
                    id: data.id || crypto.randomUUID(),
                    sourceId: data.sourceId,
                    meetingId: data.meetingId,
                    sessionId: data.sessionId ?? null,
                    transcriptionUrl: data.transcriptionUrl ?? null,
                    filename: data.filename ?? null,
                    status: data.status || "WAITING",
                    attempts: data.attempts ?? 0,
                    availableAt: new Date(),
                    leaseToken: null,
                    leaseExpiresAt: null,
                    lastError: data.lastError ?? null,
                    createdAt: now,
                    updatedAt: now,
                };
                jobs.push(rec);
                return { ...rec };
            },
            findUnique: async ({ where }: any) => {
                if (where.id) {
                    const job = jobs.find((j) => j.id === where.id);
                    return job ? { ...job } : null;
                }
                if (where.meetingId_sourceId) {
                    const { meetingId, sourceId } = where.meetingId_sourceId;
                    const job = jobs.find((j) => j.meetingId === meetingId && j.sourceId === sourceId);
                    return job ? { ...job } : null;
                }
                return null;
            },
            findMany: async ({ where }: any) => {
                return jobs.filter((j) => matchWhere(j, where)).map((j) => ({ ...j }));
            },
            update: async ({ where, data }: any) => {
                const job = jobs.find((j) => j.id === where.id);
                if (!job) throw new Error("Job not found");
                Object.assign(job, data, { updatedAt: new Date() });
                return { ...job };
            },
            updateMany: async ({ where, data }: any) => {
                let count = 0;
                for (const j of jobs) {
                    if (matchWhere(j, where)) {
                        Object.assign(j, data, { updatedAt: new Date() });
                        count++;
                    }
                }
                return { count };
            },
        },
        transcriptSegment: {
            deleteMany: async ({ where }: any) => {
                for (let i = segments.length - 1; i >= 0; i--) {
                    if (matchWhere(segments[i], where)) {
                        segments.splice(i, 1);
                    }
                }
            },
            createMany: async ({ data }: any) => {
                for (const item of data) {
                    segments.push({
                        id: crypto.randomUUID(),
                        createdAt: new Date(),
                        ...item,
                    });
                }
                return { count: data.length };
            },
            findMany: async ({ where }: any) => {
                return segments
                    .filter((s) => matchWhere(s, where))
                    .sort((a, b) =>
                        a.startedAt.getTime() - b.startedAt.getTime()
                        || a.transcriptionJobId.localeCompare(b.transcriptionJobId)
                        || a.sequence - b.sequence
                        || a.id.localeCompare(b.id)
                    )
                    .map((s) => ({ ...s }));
            },
        },
        summary: {
            findUnique: async ({ where }: any) => summaries.get(where.meetingId) ?? null,
            upsert: async ({ where, update, create }: any) => {
                const existing = summaries.get(where.meetingId);
                if (existing) {
                    Object.assign(existing, update);
                    return existing;
                }
                const created = { id: summarySeq++, ...create };
                summaries.set(where.meetingId, created);
                return created;
            },
        },
        $queryRaw: async () => [],
        $transaction: async (fn: (tx: any) => Promise<any>) => fn(txClient),
    };

    return {
        prisma: txClient as any,
        store: { users, meetings, participants, jobs, segments, summaries, chunks },
    };
}

function createMockStreamClient() {
    const calls = new Map<string, {
        id: string;
        created_by: { id: string };
        current_session_id: string;
        ended_at?: string;
        session: { id: string; started_at: string; ended_at?: string };
        recording: boolean;
        transcribing: boolean;
        egress: { individual_recording?: { status: string } };
        settings: {
            individual_recording: { mode: string; output_types?: string[] };
            transcription: { mode: string; language?: string };
        };
        custom: Record<string, any>;
        connectedUserIds: Set<string>;
        revokedPermissions: Map<string, string[]>;
        eventsSent: Array<{ user_id?: string; custom?: Record<string, any> }>;
        endCallCount: number;
        startRecordingCount: number;
        stopRecordingCount: number;
        startTranscriptionCount: number;
        stopTranscriptionCount: number;
    }>();

    const ensureCall = (id: string) => {
        let state = calls.get(id);
        if (!state) {
            state = {
                id,
                created_by: { id: "host-1" },
                current_session_id: "sess-1",
                session: { id: "sess-1", started_at: new Date().toISOString() },
                recording: false,
                transcribing: false,
                egress: { individual_recording: { status: "inactive" } },
                settings: {
                    individual_recording: { mode: "available", output_types: ["audio_only"] },
                    transcription: { mode: "auto-on", language: "auto" },
                },
                custom: {},
                connectedUserIds: new Set(["host-1"]),
                revokedPermissions: new Map(),
                eventsSent: [],
                endCallCount: 0,
                startRecordingCount: 0,
                stopRecordingCount: 0,
                startTranscriptionCount: 0,
                stopTranscriptionCount: 0,
            };
            calls.set(id, state);
        }
        return state;
    };

    const streamClient = {
        upsertUsers: async () => ({}),
        generateUserToken: ({ user_id }: { user_id: string }) => `stream-token-${user_id}`,
        verifyAndParseWebhook: (rawBody: Buffer | string, signature: string) => {
            if (signature !== "valid-sig") throw new Error("Invalid signature");
            return JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody);
        },
        video: {
            call: (_type: string, id: string) => {
                const state = ensureCall(id);
                return {
                    id,
                    get: async () => ({
                        call: {
                            ...state,
                            egress: { ...state.egress },
                            settings: { ...state.settings },
                            custom: { ...state.custom },
                            session: { ...state.session },
                        },
                    }),
                    update: async (payload: any) => {
                        if (payload?.settings_override?.individual_recording) {
                            state.settings.individual_recording = payload.settings_override.individual_recording;
                        }
                        if (payload?.settings_override?.transcription) {
                            state.settings.transcription = payload.settings_override.transcription;
                        }
                        if (payload?.custom) {
                            state.custom = { ...payload.custom };
                        }
                        return { call: state };
                    },
                    startRecording: async () => {
                        state.startRecordingCount++;
                        state.egress.individual_recording = { status: "active" };
                        return {};
                    },
                    stopRecording: async () => {
                        state.stopRecordingCount++;
                        state.egress.individual_recording = { status: "stopped" };
                        return {};
                    },
                    startTranscription: async () => {
                        state.startTranscriptionCount++;
                        state.transcribing = true;
                        return {};
                    },
                    stopTranscription: async () => {
                        state.stopTranscriptionCount++;
                        state.transcribing = false;
                        return {};
                    },
                    end: async () => {
                        state.endCallCount++;
                        state.ended_at = new Date().toISOString();
                        state.session.ended_at = state.ended_at;
                        return {};
                    },
                    sendCallEvent: async (evt: any) => {
                        state.eventsSent.push(evt);
                        return {};
                    },
                    updateUserPermissions: async ({ user_id, revoke_permissions }: any) => {
                        state.revokedPermissions.set(user_id, revoke_permissions || []);
                        return {};
                    },
                    queryCallParticipants: async () => ({
                        participants: [...state.connectedUserIds].map((uid) => ({
                            user: { id: uid },
                            joined_at: new Date().toISOString(),
                        })),
                    }),
                };
            },
        },
    };

    return { streamClient: streamClient as any, calls, ensureCall };
}

function authToken(userId: string) {
    return generateAccessToken(userId);
}

async function startTestServer(deps: {
    meetingController: ReturnType<typeof createMeetingController>;
    summarizerController: ReturnType<typeof createSummarizerController>;
    chatController: ReturnType<typeof createChatController>;
    webhookHandler: ReturnType<typeof createStreamWebhookHandler>;
}) {
    const app = express();
    app.post("/api/webhooks/stream", express.raw({ type: "application/json" }), deps.webhookHandler);
    app.use(express.json());
    app.get("/api/meeting/validate-access", authenticate, expressAsyncHandler(deps.meetingController.validateJoinAccess));
    app.get("/api/meeting/get-meetings", authenticate, expressAsyncHandler(deps.meetingController.getAllMeetings));
    app.post("/api/meeting/:meetingCode/participants", authenticate, expressAsyncHandler(deps.meetingController.addMeetingParticipant));
    app.get("/api/meeting/:meetingCode/recording/status", authenticate, expressAsyncHandler(deps.meetingController.getMeetingRecordingStatus));
    app.post("/api/meeting/:meetingCode/recording/start", authenticate, expressAsyncHandler(deps.meetingController.startMeetingRecording));
    app.post("/api/meeting/:meetingCode/recording/stop", authenticate, expressAsyncHandler(deps.meetingController.stopMeetingRecording));
    app.post("/api/meeting/:meetingCode/end", authenticate, expressAsyncHandler(deps.meetingController.endMeeting));
    app.get("/api/meeting/summary/:id", authenticate, expressAsyncHandler(deps.summarizerController.getMeetingSummary));
    app.post("/api/meeting/chat/:id", authenticate, expressAsyncHandler(deps.chatController.handleSummaryChat));

    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}`;
    return {
        baseUrl,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

test("Host-only recording stop permissions, mid-meeting partial processing, AI chat, and lifecycle edge cases", async () => {
    const { prisma, store } = createInMemoryPrisma();
    const { streamClient, ensureCall } = createMockStreamClient();

    store.users.set("host-1", { id: "host-1", name: "Alice Host", email: "alice@example.com" });
    store.users.set("guest-1", { id: "guest-1", name: "Bob Guest", email: "bob@example.com" });
    store.users.set("outsider-1", { id: "outsider-1", name: "Eve Outsider", email: "eve@example.com" });

    const meeting = await prisma.meeting.create({
        data: {
            id: "meeting-uuid-1",
            title: "Architecture Sync",
            desc: "Protected design review",
            createdById: "host-1",
            startingTime: new Date(),
            isProtected: true,
            password: "secret",
            meetingCode: "room-abc",
            isScheduled: false,
        },
    });

    const streamCall = ensureCall("room-abc");
    streamCall.connectedUserIds.add("guest-1");

    const queuedPayloads: Array<{ jobId: string; meetingId: string }> = [];
    const enqueueTranscriptionJob = async (payload: { jobId: string; meetingId: string }) => {
        if (!queuedPayloads.some((p) => p.jobId === payload.jobId)) {
            queuedPayloads.push(payload);
        }
        return {} as any;
    };

    const captureService = createMeetingCaptureService({ streamClient, startingRetryDelayMs: 0 });
    const meetingController = createMeetingController({
        prisma,
        streamClient,
        ensureMeetingCapture: captureService.ensureMeetingCapture,
        stopMeetingCapture: captureService.stopMeetingCapture,
        revokeNonHostRecordingPermissions: captureService.revokeNonHostRecordingPermissions,
        streamApiKey: "test-key",
    });
    const webhookHandler = createStreamWebhookHandler({
        prisma,
        streamClient,
        enqueueTranscriptionJob,
    });
    const summarizerController = createSummarizerController({ prisma });

    const storedChunksByMeeting = store.chunks;
    const chatController = createChatController({
        prisma,
        embedMeetingText: async () => new Array(768).fill(0.1),
        queryChunks: async (meetingId) => {
            const list = storedChunksByMeeting.get(meetingId) || [];
            return list.map((c) => ({
                id: c.id,
                content: c.content,
                segments: c.segments,
                similarity: 0.92,
            }));
        },
        groq: {
            chat: {
                completions: {
                    create: async () => ({
                        choices: [
                            {
                                finish_reason: "stop",
                                message: {
                                    content: JSON.stringify({
                                        status: "answered",
                                        answer: "Alice Host confirmed the API launch is scheduled for Friday.",
                                        sourceIds: ["T1"],
                                    }),
                                },
                            },
                        ],
                    }),
                },
            },
        } as any,
    });

    const transcriptsByUrl = new Map<string, string>();
    const workerHandlers = createTranscriptionWorkerHandlers({
        prisma,
        downloadTranscript: async (url) => {
            const content = transcriptsByUrl.get(url);
            if (!content) throw new Error("Transcript missing");
            return content;
        },
        enqueueTranscriptionJob,
        generateAndStoreMeetingSummary: async (meetingId, formattedTranscript) => {
            const summaryJson = JSON.stringify({
                overview: `Summary from ${formattedTranscript.split("\n").length} utterances`,
                keyPoints: ["Confirmed API launch timeline"],
                actionItems: ["Bob Guest to verify rollout checklist"],
                decisions: ["Launch API on Friday"],
            });
            await prisma.summary.upsert({
                where: { meetingId },
                update: { content: summaryJson, transcription: formattedTranscript },
                create: { meetingId, content: summaryJson, transcription: formattedTranscript },
            });
            const rows = await prisma.transcriptSegment.findMany({ where: { meetingId } });
            const built = buildTranscriptChunks(rows);
            storedChunksByMeeting.set(
                meetingId,
                built.map((chunk, idx) => ({
                    id: `chunk-${idx}`,
                    meetingId,
                    content: chunk.content,
                    segments: chunk.segments,
                    embedding: new Array(768).fill(0.1),
                }))
            );
            return summaryJson;
        },
    });

    const server = await startTestServer({
        meetingController,
        summarizerController,
        chatController,
        webhookHandler,
    });

    try {
        const hostToken = authToken("host-1");
        const guestToken = authToken("guest-1");
        const outsiderToken = authToken("outsider-1");

        // 1. Unauthenticated stop fails with 401.
        const unauthStop = await fetch(`${server.baseUrl}/api/meeting/room-abc/recording/stop`, { method: "POST" });
        assert.equal(unauthStop.status, 401);

        // 2. Host validates access and starts recording.
        const hostStart = await fetch(`${server.baseUrl}/api/meeting/room-abc/recording/start`, {
            method: "POST",
            headers: { Authorization: `Bearer ${hostToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ auto: true }),
        });
        assert.equal(hostStart.status, 200);
        const hostStartBody = await hostStart.json() as any;
        assert.equal(hostStartBody.isRecording, true);
        assert.equal(streamCall.egress.individual_recording?.status, "active");
        assert.equal(streamCall.transcribing, true);
        assert.equal(store.meetings.get(meeting.id)?.recordingStatus, "ACTIVE");

        // 3. Guest validates access & records attendance; direct Stream recording capabilities are revoked.
        const guestAccess = await fetch(`${server.baseUrl}/api/meeting/validate-access?meetingCode=room-abc`, {
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestAccess.status, 200);
        const guestAccessBody = await guestAccess.json() as any;
        assert.equal(guestAccessBody.isHost, false);
        assert.equal(guestAccessBody.recordingActive, true);
        assert.ok(streamCall.revokedPermissions.get("guest-1")?.includes("stop-record-call"));
        assert.ok(streamCall.revokedPermissions.get("guest-1")?.includes("stop-transcription-call"));

        const guestJoin = await fetch(`${server.baseUrl}/api/meeting/room-abc/participants`, {
            method: "POST",
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestJoin.status, 200);

        // 4. Outsider cannot check protected meeting recording status; joined guest can.
        const outsiderStatus = await fetch(`${server.baseUrl}/api/meeting/room-abc/recording/status`, {
            headers: { Authorization: `Bearer ${outsiderToken}` },
        });
        assert.equal(outsiderStatus.status, 403);

        const guestStatus = await fetch(`${server.baseUrl}/api/meeting/room-abc/recording/status`, {
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestStatus.status, 200);
        const guestStatusBody = await guestStatus.json() as any;
        assert.equal(guestStatusBody.isRecording, true);
        assert.equal(guestStatusBody.isHost, false);

        // 5. Non-host guest CANNOT stop recording via API (403) and recording remains active.
        const guestStop = await fetch(`${server.baseUrl}/api/meeting/room-abc/recording/stop`, {
            method: "POST",
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestStop.status, 403);
        assert.equal(streamCall.egress.individual_recording?.status, "active");
        assert.equal(store.meetings.get(meeting.id)?.recordingStatus, "ACTIVE");

        // 6. Webhook: call.transcription_started creates WAITING job.
        const startedWebhook = await fetch(`${server.baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "valid-sig" },
            body: JSON.stringify({
                type: "call.transcription_started",
                call_cid: "default:room-abc",
                egress_id: "egress-1",
            }),
        });
        assert.equal(startedWebhook.status, 200);
        assert.equal(store.jobs.length, 1);
        assert.equal(store.jobs[0].status, "WAITING");

        // 7. Host stops recording mid-meeting -> recording stops, meeting CONTINUES (isComplete = false).
        const hostStop = await fetch(`${server.baseUrl}/api/meeting/room-abc/recording/stop`, {
            method: "POST",
            headers: { Authorization: `Bearer ${hostToken}` },
        });
        assert.equal(hostStop.status, 200);
        const hostStopBody = await hostStop.json() as any;
        assert.equal(hostStopBody.isRecording, false);
        assert.equal(hostStopBody.recordingStoppedByHost, true);

        assert.equal(streamCall.stopRecordingCount, 1);
        assert.equal(streamCall.stopTranscriptionCount, 1);
        assert.equal(streamCall.endCallCount, 0);
        assert.equal(streamCall.settings.individual_recording.mode, "available");
        assert.equal(streamCall.settings.transcription.mode, "available");
        assert.equal(streamCall.custom.recordingActive, false);
        assert.equal(streamCall.custom.recordingStoppedByHost, true);
        assert.equal(store.meetings.get(meeting.id)?.isComplete, false);
        assert.equal(store.meetings.get(meeting.id)?.recordingStatus, "STOPPED");
        assert.equal(store.meetings.get(meeting.id)?.recordingStoppedByHost, true);

        // 8. Host refreshes/reconnects while meeting continues: auto-start MUST NOT restart recording!
        const autoReconnectStart = await fetch(`${server.baseUrl}/api/meeting/room-abc/recording/start`, {
            method: "POST",
            headers: { Authorization: `Bearer ${hostToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ auto: true }),
        });
        assert.equal(autoReconnectStart.status, 200);
        const autoReconnectBody = await autoReconnectStart.json() as any;
        assert.equal(autoReconnectBody.isRecording, false);
        assert.equal(autoReconnectBody.recordingStoppedByHost, true);
        assert.equal(streamCall.startRecordingCount, 1);

        // 9. Stale call.recording_started webhook arriving after stop is ignored because Stream is stopped.
        const staleStartWebhook = await fetch(`${server.baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "valid-sig" },
            body: JSON.stringify({
                type: "call.recording_started",
                call_cid: "default:room-abc",
                egress_id: "egress-1",
                created_at: new Date().toISOString(),
            }),
        });
        assert.equal(staleStartWebhook.status, 200);
        assert.equal(store.meetings.get(meeting.id)?.recordingStatus, "STOPPED");

        // 10. Partial recording transcript becomes ready -> BullMQ enqueued (deduplicated across duplicate webhooks).
        const t0 = new Date("2026-12-19T00:00:00.000Z");
        const t1 = new Date("2026-12-19T00:00:12.000Z");
        const t2 = new Date("2026-12-19T00:00:25.000Z");
        const t3 = new Date("2026-12-19T00:00:40.000Z");
        const transcriptContent = [
            JSON.stringify({ type: "speech", speaker_id: "host-1", start_time: t0.toISOString(), stop_time: t1.toISOString(), text: "Let us launch the API on Friday." }),
            JSON.stringify({ type: "speech", speaker_id: "guest-1", start_time: t2.toISOString(), stop_time: t3.toISOString(), text: "Agreed, I will verify the rollout checklist." }),
        ].join("\n");

        const readyPayload = JSON.stringify({
            type: "call.transcription_ready",
            call_cid: "default:room-abc",
            egress_id: "egress-1",
            call_transcription: {
                session_id: "sess-1",
                url: "https://stream.example/transcript-1.jsonl",
                filename: "t1.jsonl",
            },
        });
        const ready1 = await fetch(`${server.baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "valid-sig" },
            body: readyPayload,
        });
        const ready2 = await fetch(`${server.baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "valid-sig" },
            body: readyPayload,
        });
        assert.equal(ready1.status, 200);
        assert.equal(ready2.status, 200);
        assert.equal(queuedPayloads.length, 1);

        // 11. Worker processes the partial recording job (transient error -> retry succeeds).
        await assert.rejects(() =>
            workerHandlers.handleBullJob({ data: queuedPayloads[0], attemptsMade: 0 } as any, 5, 5000)
        );
        assert.equal(store.jobs[0].status, "FAILED");
        assert.equal(store.jobs[0].attempts, 1);

        transcriptsByUrl.set("https://stream.example/transcript-1.jsonl", transcriptContent);
        await workerHandlers.handleBullJob({ data: queuedPayloads[0], attemptsMade: 1 } as any, 5, 5000);
        assert.equal(store.jobs[0].status, "COMPLETED");
        assert.equal(store.segments.length, 2);
        assert.equal(store.segments[0].speakerName, "Alice Host");
        assert.equal(store.segments[1].speakerName, "Bob Guest");
        assert.ok(store.summaries.has(meeting.id));
        assert.ok((storedChunksByMeeting.get(meeting.id)?.length || 0) >= 1);

        // Delayed transcription_failed webhook cannot overwrite COMPLETED job.
        await fetch(`${server.baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "valid-sig" },
            body: JSON.stringify({
                type: "call.transcription_failed",
                call_cid: "default:room-abc",
                egress_id: "egress-1",
                error: "late failure",
            }),
        });
        assert.equal(store.jobs[0].status, "COMPLETED");

        // 12. Even while meeting is still ongoing (isComplete === false), authorized participants access insights & AI chat!
        assert.equal(store.meetings.get(meeting.id)?.isComplete, false);
        const guestSummary = await fetch(`${server.baseUrl}/api/meeting/summary/room-abc`, {
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestSummary.status, 200);
        const guestSummaryBody = await guestSummary.json() as any;
        assert.equal(guestSummaryBody.success, true);
        assert.match(guestSummaryBody.summary, /Launch API on Friday/);

        const outsiderSummary = await fetch(`${server.baseUrl}/api/meeting/summary/room-abc`, {
            headers: { Authorization: `Bearer ${outsiderToken}` },
        });
        assert.equal(outsiderSummary.status, 403);

        const guestChat = await fetch(`${server.baseUrl}/api/meeting/chat/room-abc`, {
            method: "POST",
            headers: { Authorization: `Bearer ${guestToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ question: "When are we launching the API?" }),
        });
        assert.equal(guestChat.status, 200);
        const guestChatBody = await guestChat.json() as any;
        assert.equal(guestChatBody.status, "answered");
        assert.equal(guestChatBody.sources.length, 1);
        assert.equal(guestChatBody.sources[0].kind, "transcript");
        assert.equal(guestChatBody.sources[0].startMs, 0);
        assert.ok(guestChatBody.sources[0].endMs >= 40000);
        assert.deepEqual(guestChatBody.sources[0].speakers, ["Alice Host", "Bob Guest"]);

        const outsiderChat = await fetch(`${server.baseUrl}/api/meeting/chat/room-abc`, {
            method: "POST",
            headers: { Authorization: `Bearer ${outsiderToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ question: "What did they decide?" }),
        });
        assert.equal(outsiderChat.status, 403);

        // Ongoing meeting in get-meetings reports hasInsights: true.
        const guestList = await fetch(`${server.baseUrl}/api/meeting/get-meetings`, {
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestList.status, 200);
        const guestListBody = await guestList.json() as any;
        assert.equal(guestListBody.meetings[0].hasInsights, true);
        assert.equal(guestListBody.meetings[0].isComplete, false);

        // 13. Host can manually restart recording in the same ongoing meeting; while new job is WAITING, previous summary remains readable!
        const manualRestart = await fetch(`${server.baseUrl}/api/meeting/room-abc/recording/start`, {
            method: "POST",
            headers: { Authorization: `Bearer ${hostToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({}),
        });
        assert.equal(manualRestart.status, 200);
        assert.equal(store.meetings.get(meeting.id)?.recordingStatus, "ACTIVE");
        assert.equal(store.meetings.get(meeting.id)?.recordingStoppedByHost, false);

        await fetch(`${server.baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "valid-sig" },
            body: JSON.stringify({
                type: "call.transcription_started",
                call_cid: "default:room-abc",
                egress_id: "egress-2",
            }),
        });
        const liveSummaryDuringRec2 = await fetch(`${server.baseUrl}/api/meeting/summary/room-abc`, {
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(liveSummaryDuringRec2.status, 200);

        // 14. Stale call.session_ended for old session is ignored; real call.session_ended completes meeting & stops active capture.
        streamCall.current_session_id = "sess-2";
        streamCall.session = { id: "sess-2", started_at: new Date().toISOString() };
        const staleSessionEnd = await fetch(`${server.baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "valid-sig" },
            body: JSON.stringify({
                type: "call.session_ended",
                call_cid: "default:room-abc",
                session_id: "sess-1",
                call: { type: "default", id: "room-abc" },
            }),
        });
        assert.equal(staleSessionEnd.status, 200);
        assert.equal(store.meetings.get(meeting.id)?.isComplete, false);
        assert.equal(store.meetings.get(meeting.id)?.recordingStatus, "ACTIVE");

        // Second recording has no speech -> preserves first summary!
        streamCall.ended_at = new Date().toISOString();
        streamCall.session.ended_at = streamCall.ended_at;
        const realSessionEnd = await fetch(`${server.baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "valid-sig" },
            body: JSON.stringify({
                type: "call.session_ended",
                call_cid: "default:room-abc",
                session_id: "sess-2",
                call: { type: "default", id: "room-abc" },
            }),
        });
        assert.equal(realSessionEnd.status, 200);
        assert.equal(store.meetings.get(meeting.id)?.isComplete, true);
        assert.equal(store.meetings.get(meeting.id)?.recordingStatus, "STOPPED");

        transcriptsByUrl.set("https://stream.example/transcript-2-empty.jsonl", JSON.stringify({ type: "meta" }));
        await fetch(`${server.baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "valid-sig" },
            body: JSON.stringify({
                type: "call.transcription_ready",
                call_cid: "default:room-abc",
                egress_id: "egress-2",
                call_transcription: {
                    session_id: "sess-2",
                    url: "https://stream.example/transcript-2-empty.jsonl",
                    filename: "t2.jsonl",
                },
            }),
        });
        const job2 = queuedPayloads.find((p) => p.jobId !== queuedPayloads[0].jobId)!;
        assert.ok(job2);
        await workerHandlers.handleBullJob({ data: job2, attemptsMade: 0 } as any, 5, 5000);
        assert.equal(store.jobs[1].status, "COMPLETED");

        const postEndSummary = await fetch(`${server.baseUrl}/api/meeting/summary/room-abc`, {
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(postEndSummary.status, 200);
        const postEndBody = await postEndSummary.json() as any;
        assert.match(postEndBody.summary, /Launch API on Friday/);
    } finally {
        await server.close();
    }
});

test("Worker reconcilePendingJobs re-enqueues unqueued PENDING jobs on startup", async () => {
    const { prisma, store } = createInMemoryPrisma();
    const enqueued: Array<{ jobId: string; meetingId: string }> = [];

    const meeting = await prisma.meeting.create({
        data: {
            id: "meeting-rec-1",
            title: "Crash recovery check",
            desc: "Test",
            createdById: "host-1",
            startingTime: new Date(),
            isProtected: false,
            meetingCode: "room-crash",
        },
    });

    await prisma.transcriptionJob.create({
        data: {
            sourceId: "egress-pending",
            meetingId: meeting.id,
            sessionId: "sess-1",
            transcriptionUrl: "https://stream.example/pending.jsonl",
            status: "PENDING",
        },
    });
    await prisma.transcriptionJob.create({
        data: {
            sourceId: "egress-waiting",
            meetingId: meeting.id,
            status: "WAITING",
        },
    });

    const workerHandlers = createTranscriptionWorkerHandlers({
        prisma,
        enqueueTranscriptionJob: async (payload) => {
            enqueued.push(payload);
            return {} as any;
        },
    });

    await workerHandlers.reconcilePendingJobs();
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].jobId, store.jobs[0].id);
});

test("Unexpected provider stop, stale stop webhooks, multi-segment merge, and deleted/completed guards", async () => {
    const { prisma, store } = createInMemoryPrisma();
    const { streamClient, ensureCall } = createMockStreamClient();

    store.users.set("host-1", { id: "host-1", name: "Alice Host", email: "alice@example.com" });
    store.users.set("guest-1", { id: "guest-1", name: "Bob Guest", email: "bob@example.com" });

    const meeting = await prisma.meeting.create({
        data: {
            id: "meeting-multi-1",
            title: "Multi-segment Meeting",
            desc: "Open room",
            createdById: "host-1",
            startingTime: new Date(),
            isProtected: false,
            meetingCode: "room-multi",
        },
    });
    const streamCall = ensureCall("room-multi");

    const queuedPayloads: Array<{ jobId: string; meetingId: string }> = [];
    const enqueueTranscriptionJob = async (payload: { jobId: string; meetingId: string }) => {
        queuedPayloads.push(payload);
        return {} as any;
    };

    const captureService = createMeetingCaptureService({ streamClient, startingRetryDelayMs: 0 });
    const meetingController = createMeetingController({
        prisma,
        streamClient,
        ensureMeetingCapture: captureService.ensureMeetingCapture,
        stopMeetingCapture: captureService.stopMeetingCapture,
        revokeNonHostRecordingPermissions: captureService.revokeNonHostRecordingPermissions,
        streamApiKey: "test-key",
    });
    const webhookHandler = createStreamWebhookHandler({ prisma, streamClient, enqueueTranscriptionJob });
    const summarizerController = createSummarizerController({ prisma });
    const chatController = createChatController({ prisma });

    const transcripts = new Map<string, string>();
    const workerHandlers = createTranscriptionWorkerHandlers({
        prisma,
        downloadTranscript: async (url) => transcripts.get(url)!,
        enqueueTranscriptionJob,
        generateAndStoreMeetingSummary: async (meetingId, formattedTranscript) => {
            const summaryJson = JSON.stringify({
                overview: formattedTranscript,
                keyPoints: ["Merged segments"],
                actionItems: [],
                decisions: [],
            });
            await prisma.summary.upsert({
                where: { meetingId },
                update: { content: summaryJson, transcription: formattedTranscript },
                create: { meetingId, content: summaryJson, transcription: formattedTranscript },
            });
            return summaryJson;
        },
    });

    const server = await startTestServer({
        meetingController,
        summarizerController,
        chatController,
        webhookHandler,
    });

    try {
        const hostToken = authToken("host-1");

        // Start recording.
        await fetch(`${server.baseUrl}/api/meeting/room-multi/recording/start`, {
            method: "POST",
            headers: { Authorization: `Bearer ${hostToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({}),
        });
        assert.equal(store.meetings.get(meeting.id)?.recordingStatus, "ACTIVE");

        // Stale call.recording_stopped while Stream still reports active is ignored.
        await fetch(`${server.baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "valid-sig" },
            body: JSON.stringify({
                type: "call.recording_stopped",
                call_cid: "default:room-multi",
                egress_id: "old-egress",
                created_at: new Date().toISOString(),
            }),
        });
        assert.equal(store.meetings.get(meeting.id)?.recordingStatus, "ACTIVE");

        // Unexpected provider-side stop (Stream stops recording without host calling /recording/stop).
        streamCall.egress.individual_recording = { status: "stopped" };
        streamCall.transcribing = false;
        await fetch(`${server.baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "valid-sig" },
            body: JSON.stringify({
                type: "call.recording_stopped",
                call_cid: "default:room-multi",
                egress_id: "egress-a",
                created_at: new Date().toISOString(),
            }),
        });
        assert.equal(store.meetings.get(meeting.id)?.recordingStatus, "STOPPED");
        assert.equal(store.meetings.get(meeting.id)?.recordingStoppedByHost, false);
        assert.equal(streamCall.custom.recordingActive, false);
        assert.equal(store.meetings.get(meeting.id)?.isComplete, false);

        // Process segment A and segment B -> chronological merge in Summary.
        transcripts.set(
            "https://stream.example/a.jsonl",
            JSON.stringify({
                type: "speech",
                speaker_id: "host-1",
                start_time: "2026-12-19T00:00:00.000Z",
                stop_time: "2026-12-19T00:00:05.000Z",
                text: "First part discussion.",
            })
        );
        transcripts.set(
            "https://stream.example/b.jsonl",
            JSON.stringify({
                type: "speech",
                speaker_id: "guest-1",
                start_time: "2026-12-19T00:01:00.000Z",
                stop_time: "2026-12-19T00:01:08.000Z",
                text: "Second part follow-up.",
            })
        );

        for (const [egressId, url] of [
            ["egress-a", "https://stream.example/a.jsonl"],
            ["egress-b", "https://stream.example/b.jsonl"],
        ]) {
            await fetch(`${server.baseUrl}/api/webhooks/stream`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-signature": "valid-sig" },
                body: JSON.stringify({
                    type: "call.transcription_ready",
                    call_cid: "default:room-multi",
                    egress_id: egressId,
                    call_transcription: { session_id: "sess-1", url, filename: `${egressId}.jsonl` },
                }),
            });
        }
        assert.equal(queuedPayloads.length, 2);
        await workerHandlers.handleBullJob({ data: queuedPayloads[0], attemptsMade: 0 } as any, 5, 5000);
        await workerHandlers.handleBullJob({ data: queuedPayloads[1], attemptsMade: 0 } as any, 5, 5000);

        const mergedSummary = JSON.parse(store.summaries.get(meeting.id)!.content);
        assert.match(mergedSummary.overview, /First part discussion/);
        assert.match(mergedSummary.overview, /Second part follow-up/);
        assert.ok(mergedSummary.overview.indexOf("First part") < mergedSummary.overview.indexOf("Second part"));

        // Completed meeting returns 409 on recording/stop and recording/start.
        await prisma.meeting.update({ where: { id: meeting.id }, data: { isComplete: true } });
        const completedStop = await fetch(`${server.baseUrl}/api/meeting/room-multi/recording/stop`, {
            method: "POST",
            headers: { Authorization: `Bearer ${hostToken}` },
        });
        assert.equal(completedStop.status, 409);

        // Deleted meeting returns 404 on recording/stop.
        await prisma.meeting.update({ where: { id: meeting.id }, data: { isDeleted: true } });
        const deletedStop = await fetch(`${server.baseUrl}/api/meeting/room-multi/recording/stop`, {
            method: "POST",
            headers: { Authorization: `Bearer ${hostToken}` },
        });
        assert.equal(deletedStop.status, 404);
    } finally {
        await server.close();
    }
});
