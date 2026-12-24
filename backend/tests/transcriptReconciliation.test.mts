import "dotenv/config";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import expressAsyncHandler from "express-async-handler";
import { Prisma } from "@prisma/client";
import { createSummarizerController } from "../dist/controllers/summarizer.controller.js";
import { createChatController } from "../dist/controllers/chat.controller.js";
import { createStreamWebhookHandler } from "../dist/controllers/streamWebhook.controller.js";
import { createMeetingSummaryService } from "../dist/services/meetingSummary.service.js";
import { createTranscriptionWorkerHandlers } from "../dist/workers/transcription.worker.js";
import { authenticate } from "../dist/middlewares/auth.middleware.js";
import { generateAccessToken } from "../dist/utils/jwt.js";

process.env.JWT_ACCESS_SECRET ||= "test-access-secret-12345";
process.env.TRANSCRIPTION_WORKER_MAX_ATTEMPTS ||= "5";

function makeP2002(message = "Unique constraint failed") {
    return new Prisma.PrismaClientKnownRequestError(message, {
        code: "P2002",
        clientVersion: "6.19.3",
    });
}

function createHarness() {
    const users = new Map<string, { id: string; name: string; email: string }>([
        ["host-1", { id: "host-1", name: "Amber Shukla", email: "amber@example.com" }],
        ["guest-1", { id: "guest-1", name: "Bob Guest", email: "bob@example.com" }],
    ]);
    const meetings = new Map<string, any>();
    const participants: any[] = [];
    const jobs: any[] = [];
    const segments: any[] = [];
    const summaries = new Map<string, any>();
    const chunks = new Map<string, any[]>();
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
                const rec = {
                    id: data.id || crypto.randomUUID(),
                    title: data.title,
                    desc: data.desc ?? "",
                    createdById: data.createdById,
                    createdAt: new Date(),
                    isDeleted: false,
                    isComplete: Boolean(data.isComplete),
                    startedAt: data.startedAt ?? null,
                    startingTime: data.startingTime ?? new Date(),
                    isProtected: Boolean(data.isProtected),
                    password: data.password ?? null,
                    meetingCode: data.meetingCode,
                    isScheduled: Boolean(data.isScheduled),
                    recordingStatus: data.recordingStatus ?? "STOPPED",
                    recordingStoppedByHost: Boolean(data.recordingStoppedByHost),
                    recordingStartedAt: data.recordingStartedAt ?? null,
                    recordingStoppedAt: data.recordingStoppedAt ?? null,
                };
                meetings.set(rec.id, rec);
                return { ...rec };
            },
            findUnique: async ({ where, select }: any) => {
                const found = [...meetings.values()].find((m) =>
                    where.id ? m.id === where.id : m.meetingCode === where.meetingCode
                );
                if (!found) return null;
                const copy: any = { ...found };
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
        transcriptionJob: {
            create: async ({ data }: any) => {
                if (jobs.some((j) => j.meetingId === data.meetingId && j.sourceId === data.sourceId)) {
                    throw makeP2002();
                }
                const rec = {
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
                    createdAt: new Date(Date.now() + jobs.length),
                    updatedAt: new Date(Date.now() + jobs.length),
                };
                jobs.push(rec);
                return { ...rec };
            },
            findUnique: async ({ where }: any) => {
                if (where.id) {
                    const found = jobs.find((j) => j.id === where.id);
                    return found ? { ...found } : null;
                }
                if (where.meetingId_sourceId) {
                    const { meetingId, sourceId } = where.meetingId_sourceId;
                    const found = jobs.find((j) => j.meetingId === meetingId && j.sourceId === sourceId);
                    return found ? { ...found } : null;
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
                    if (matchWhere(segments[i], where)) segments.splice(i, 1);
                }
            },
            createMany: async ({ data }: any) => {
                for (const row of data) {
                    segments.push({ id: crypto.randomUUID(), createdAt: new Date(), ...row });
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
                const rec = { id: summarySeq++, ...create };
                summaries.set(where.meetingId, rec);
                return rec;
            },
        },
        $queryRaw: async () => [],
        $transaction: async (fn: (tx: any) => Promise<any>) => fn(txClient),
    };

    const callStates = new Map<string, {
        ended_at?: string;
        transcribing: boolean;
        egress: { individual_recording: { status: string } };
        transcriptions: Array<{
            filename: string;
            url: string;
            session_id: string;
            start_time: string;
            end_time: string;
        }>;
        notFound?: boolean;
        throw503?: boolean;
        getCount: number;
        listCount: number;
    }>();

    const streamClient: any = {
        verifyAndParseWebhook: (raw: Buffer | string) => JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw),
        video: {
            call: (_type: string, id: string) => ({
                id,
                get: async () => {
                    const state = callStates.get(id);
                    if (!state || state.notFound) {
                        const err: any = new Error("Call not found");
                        err.status = 404;
                        throw err;
                    }
                    if (state.throw503) {
                        const err: any = new Error("Upstream Stream error");
                        err.status = 503;
                        throw err;
                    }
                    state.getCount++;
                    return {
                        call: {
                            id,
                            ended_at: state.ended_at,
                            transcribing: state.transcribing,
                            egress: state.egress,
                            session: state.ended_at ? { id: "sess-1", ended_at: state.ended_at } : { id: "sess-1" },
                        },
                    };
                },
                listTranscriptions: async () => {
                    const state = callStates.get(id);
                    if (!state || state.notFound) {
                        const err: any = new Error("Call not found");
                        err.status = 404;
                        throw err;
                    }
                    if (state.throw503) {
                        const err: any = new Error("Upstream Stream error");
                        err.status = 503;
                        throw err;
                    }
                    state.listCount++;
                    return { transcriptions: state.transcriptions };
                },
            }),
        },
    };

    return { prisma: txClient, store: { meetings, jobs, segments, summaries, chunks, callStates }, streamClient };
}

test("Ended meeting with empty Stream transcript and 0 DB jobs reconciles to no_speech instead of infinite pending", async () => {
    const { prisma, store, streamClient } = createHarness();
    const enqueued: Array<{ jobId: string; meetingId: string }> = [];
    const transcriptFiles = new Map<string, string>([
        ["https://stream.example/empty.jsonl?sig=1", ""],
    ]);

    const endedAt = new Date(Date.now() - 60_000);
    await prisma.meeting.create({
        data: {
            id: "m-no",
            title: "no",
            createdById: "host-1",
            meetingCode: "code-no",
            isProtected: false,
            isComplete: true,
            startedAt: new Date(endedAt.getTime() - 47_000),
            recordingStatus: "STOPPED",
            recordingStartedAt: new Date(endedAt.getTime() - 47_000),
            recordingStoppedAt: endedAt,
        },
    });
    store.callStates.set("code-no", {
        ended_at: endedAt.toISOString(),
        transcribing: false,
        egress: { individual_recording: { status: "inactive" } },
        transcriptions: [{
            filename: "transcript_default_code-no_1.jsonl",
            url: "https://stream.example/empty.jsonl?sig=1",
            session_id: "sess-no",
            start_time: new Date(endedAt.getTime() - 47_000).toISOString(),
            end_time: endedAt.toISOString(),
        }],
        getCount: 0,
        listCount: 0,
    });

    const workerHandlers = createTranscriptionWorkerHandlers({
        prisma,
        downloadTranscript: async (url) => transcriptFiles.get(url) ?? "",
    });

    const summarizer = createSummarizerController({
        prisma,
        streamClient,
        enqueueTranscriptionJob: async (p) => {
            enqueued.push(p);
            return {} as any;
        },
    });
    const chatCtrl = createChatController({
        prisma,
        streamClient,
        embedMeetingText: async () => { throw new Error("Must not call embeddings for no_speech"); },
        enqueueTranscriptionJob: async (p) => {
            enqueued.push(p);
            return {} as any;
        },
    });

    const app = express();
    app.use(express.json());
    app.get("/api/meeting/summary/:id", authenticate, expressAsyncHandler(summarizer.getMeetingSummary));
    app.post("/api/meeting/chat/:id", authenticate, expressAsyncHandler(chatCtrl.handleSummaryChat));
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const token = generateAccessToken("host-1");

    try {
        // First request reconciles from Stream and queues the discovered transcript.
        const r1 = await fetch(`${baseUrl}/api/meeting/summary/code-no`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(r1.status, 202);
        assert.equal(enqueued.length, 1);
        assert.equal(store.jobs.length, 1);
        assert.equal(store.jobs[0].status, "PENDING");

        // Second request (even if Stream rotates query string) does NOT duplicate the job.
        store.callStates.get("code-no")!.transcriptions[0].url = "https://stream.example/empty.jsonl?sig=2";
        const r2 = await fetch(`${baseUrl}/api/meeting/summary/code-no`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(r2.status, 202);
        assert.equal(enqueued.length, 1);
        assert.equal(store.jobs.length, 1);

        // Worker processes 0-byte transcript -> COMPLETED (no_speech).
        await workerHandlers.handleBullJob({ data: enqueued[0], attemptsMade: 0 } as any, 5, 5000);
        assert.equal(store.jobs[0].status, "COMPLETED");

        // Subsequent poll settles immediately to 200 status:"no_speech" without hitting Stream again.
        const getsBefore = store.callStates.get("code-no")!.getCount;
        const r3 = await fetch(`${baseUrl}/api/meeting/summary/code-no`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        const b3 = await r3.json() as any;
        assert.equal(r3.status, 200);
        assert.equal(b3.status, "no_speech");
        assert.equal(b3.success, false);
        assert.equal(store.callStates.get("code-no")!.getCount, getsBefore);

        // Chat returns 409 no_speech cleanly.
        const c1 = await fetch(`${baseUrl}/api/meeting/chat/code-no`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ question: "What happened?" }),
        });
        const cb1 = await c1.json() as any;
        assert.equal(c1.status, 409);
        assert.equal(cb1.status, "no_speech");
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("Missed webhook with real spoken Stream transcript recovers via reconciliation and deduplicates concurrent requests", async () => {
    const { prisma, store, streamClient } = createHarness();
    const enqueued: Array<{ jobId: string; meetingId: string }> = [];
    const endedAt = new Date(Date.now() - 45_000);

    await prisma.meeting.create({
        data: {
            id: "m-spoken",
            title: "Recovered Spoken Meeting",
            createdById: "host-1",
            meetingCode: "code-spoken",
            isComplete: true,
            recordingStatus: "STOPPED",
            recordingStartedAt: new Date(endedAt.getTime() - 60_000),
            recordingStoppedAt: endedAt,
        },
    });
    store.callStates.set("code-spoken", {
        ended_at: endedAt.toISOString(),
        transcribing: false,
        egress: { individual_recording: { status: "inactive" } },
        transcriptions: [{
            filename: "spoken.jsonl",
            url: "https://stream.example/spoken.jsonl",
            session_id: "sess-spoken",
            start_time: new Date(endedAt.getTime() - 60_000).toISOString(),
            end_time: endedAt.toISOString(),
        }],
        getCount: 0,
        listCount: 0,
    });

    const summarySvc = createMeetingSummaryService({
        prisma,
        groq: {
            chat: {
                completions: {
                    create: async () => ({
                        choices: [{
                            finish_reason: "stop",
                            message: {
                                content: JSON.stringify({
                                    overview: "Shipped the reconciliation fix.",
                                    keyPoints: ["Fixed missed webhooks"],
                                    actionItems: [],
                                    decisions: ["Deploy backend"],
                                }),
                            },
                        }],
                    }),
                },
            },
        } as any,
        chunkTheTranscription: async () => undefined,
    });

    const workerHandlers = createTranscriptionWorkerHandlers({
        prisma,
        downloadTranscript: async () => JSON.stringify({
            type: "speech",
            speaker_id: "host-1",
            start_time: new Date(endedAt.getTime() - 50_000).toISOString(),
            stop_time: new Date(endedAt.getTime() - 40_000).toISOString(),
            text: "Shipped the reconciliation fix today.",
        }),
        generateAndStoreMeetingSummary: summarySvc.generateAndStoreMeetingSummary,
    });

    const summarizer = createSummarizerController({
        prisma,
        streamClient,
        enqueueTranscriptionJob: async (p) => {
            enqueued.push(p);
            return {} as any;
        },
    });

    const app = express();
    app.get("/api/meeting/summary/:id", authenticate, expressAsyncHandler(summarizer.getMeetingSummary));
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const token = generateAccessToken("host-1");

    try {
        // Fire 3 concurrent requests while jobs=0 -> coalesced into a single job creation & enqueue.
        const responses = await Promise.all([
            fetch(`${baseUrl}/api/meeting/summary/code-spoken`, { headers: { Authorization: `Bearer ${token}` } }),
            fetch(`${baseUrl}/api/meeting/summary/code-spoken`, { headers: { Authorization: `Bearer ${token}` } }),
            fetch(`${baseUrl}/api/meeting/summary/code-spoken`, { headers: { Authorization: `Bearer ${token}` } }),
        ]);
        for (const r of responses) assert.equal(r.status, 202);
        assert.equal(store.jobs.length, 1);
        assert.equal(enqueued.length, 1);

        await workerHandlers.handleBullJob({ data: enqueued[0], attemptsMade: 0 } as any, 5, 5000);
        const ready = await fetch(`${baseUrl}/api/meeting/summary/code-spoken`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        const readyBody = await ready.json() as any;
        assert.equal(ready.status, 200);
        assert.equal(readyBody.success, true);
        assert.match(readyBody.summary, /Shipped the reconciliation fix/);
        assert.equal(readyBody.insightsMeta.isComplete, true);
        assert.equal(readyBody.insightsMeta.isPartial, false);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("Grace window, active Stream transcribing, transient 503, 404 Stream call, Redis outage, and orphaned WAITING jobs", async () => {
    const { prisma, store, streamClient } = createHarness();
    let nowClock = Date.parse("2026-12-24T17:00:00.000Z");
    let failEnqueue = false;
    const enqueued: Array<{ jobId: string; meetingId: string }> = [];

    const summarizer = createSummarizerController({
        prisma,
        streamClient,
        enqueueTranscriptionJob: async (p) => {
            if (failEnqueue) throw new Error("Redis unavailable");
            enqueued.push(p);
            return {} as any;
        },
        finalizationGraceMs: 15_000,
        now: () => nowClock,
    });
    const chatCtrl = createChatController({
        prisma,
        streamClient,
        finalizationGraceMs: 15_000,
        now: () => nowClock,
    });

    const app = express();
    app.use(express.json());
    app.get("/api/meeting/summary/:id", authenticate, expressAsyncHandler(summarizer.getMeetingSummary));
    app.post("/api/meeting/chat/:id", authenticate, expressAsyncHandler(chatCtrl.handleSummaryChat));
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const token = generateAccessToken("host-1");

    try {
        // 1. Just-ended meeting within 15s grace period with [] transcriptions must NOT prematurely return no_speech.
        const justEndedAt = new Date(nowClock - 2_000);
        await prisma.meeting.create({
            data: {
                id: "m-grace",
                title: "Just ended",
                createdById: "host-1",
                meetingCode: "code-grace",
                isComplete: true,
                recordingStatus: "STOPPED",
                recordingStartedAt: new Date(justEndedAt.getTime() - 20_000),
                recordingStoppedAt: justEndedAt,
            },
        });
        store.callStates.set("code-grace", {
            ended_at: justEndedAt.toISOString(),
            transcribing: false,
            egress: { individual_recording: { status: "inactive" } },
            transcriptions: [],
            getCount: 0,
            listCount: 0,
        });
        const graceRes = await fetch(`${baseUrl}/api/meeting/summary/code-grace`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(graceRes.status, 202);

        // 2. While Stream still reports transcribing:true even after 20s, keep returning 202.
        nowClock += 20_000;
        store.callStates.get("code-grace")!.transcribing = true;
        const activeTrRes = await fetch(`${baseUrl}/api/meeting/summary/code-grace`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(activeTrRes.status, 202);

        // 3. Transient Stream 503 during reconcile returns 202 safely instead of crashing or misclassifying as no_speech.
        store.callStates.get("code-grace")!.transcribing = false;
        store.callStates.get("code-grace")!.throw503 = true;
        const errRes = await fetch(`${baseUrl}/api/meeting/summary/code-grace`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(errRes.status, 202);

        // 4. Once Stream recovers and confirms 0 transcripts past grace period -> 200 no_speech + 409 chat no_speech.
        store.callStates.get("code-grace")!.throw503 = false;
        const settledRes = await fetch(`${baseUrl}/api/meeting/summary/code-grace`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(settledRes.status, 200);
        assert.equal((await settledRes.json() as any).status, "no_speech");

        const chatEmpty = await fetch(`${baseUrl}/api/meeting/chat/code-grace`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ question: "Summary?" }),
        });
        assert.equal(chatEmpty.status, 409);
        assert.equal((await chatEmpty.json() as any).status, "no_speech");

        // 5. Stream call 404 with 0 DB jobs resolves to no_speech immediately.
        await prisma.meeting.create({
            data: {
                id: "m-404",
                title: "Missing Call",
                createdById: "host-1",
                meetingCode: "code-404",
                isComplete: true,
                recordingStatus: "STOPPED",
            },
        });
        store.callStates.set("code-404", {
            transcribing: false,
            egress: { individual_recording: { status: "inactive" } },
            transcriptions: [],
            notFound: true,
            getCount: 0,
            listCount: 0,
        });
        const missingCallRes = await fetch(`${baseUrl}/api/meeting/summary/code-404`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(missingCallRes.status, 200);
        assert.equal((await missingCallRes.json() as any).status, "no_speech");

        // 6. Ongoing meeting (isComplete: false) with 0 DB jobs does NOT reconcile and returns 202.
        await prisma.meeting.create({
            data: {
                id: "m-live",
                title: "Ongoing",
                createdById: "host-1",
                meetingCode: "code-live",
                isComplete: false,
                recordingStatus: "ACTIVE",
            },
        });
        store.callStates.set("code-live", {
            transcribing: false,
            egress: { individual_recording: { status: "inactive" } },
            transcriptions: [],
            getCount: 0,
            listCount: 0,
        });
        const liveRes = await fetch(`${baseUrl}/api/meeting/summary/code-live`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(liveRes.status, 202);
        assert.equal(store.callStates.get("code-live")!.getCount, 0);

        // 7. Orphaned WAITING job promoted when Stream has transcript (even if Redis enqueue transiently fails, DB transitions to PENDING).
        const endedWaitingAt = new Date(nowClock - 60_000);
        await prisma.meeting.create({
            data: {
                id: "m-wait-promote",
                title: "Waiting Promote",
                createdById: "host-1",
                meetingCode: "code-wait-promote",
                isComplete: true,
                recordingStatus: "STOPPED",
                recordingStartedAt: new Date(endedWaitingAt.getTime() - 30_000),
                recordingStoppedAt: endedWaitingAt,
            },
        });
        await prisma.transcriptionJob.create({
            data: {
                id: "job-wait-1",
                sourceId: "call_transcriber:unique",
                meetingId: "m-wait-promote",
                status: "WAITING",
            },
        });
        store.callStates.set("code-wait-promote", {
            ended_at: endedWaitingAt.toISOString(),
            transcribing: false,
            egress: { individual_recording: { status: "inactive" } },
            transcriptions: [{
                filename: "promoted.jsonl",
                url: "https://stream.example/promoted.jsonl",
                session_id: "sess-wp",
                start_time: new Date(endedWaitingAt.getTime() - 30_000).toISOString(),
                end_time: endedWaitingAt.toISOString(),
            }],
            getCount: 0,
            listCount: 0,
        });
        failEnqueue = true;
        const redisFailRes = await fetch(`${baseUrl}/api/meeting/summary/code-wait-promote`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(redisFailRes.status, 202);
        failEnqueue = false;
        const promotedJob = store.jobs.find((j) => j.id === "job-wait-1")!;
        assert.equal(promotedJob.status, "PENDING");
        assert.equal(promotedJob.filename, "promoted.jsonl");

        // 8. Orphaned WAITING job with 0 Stream transcripts past grace period fails cleanly instead of hanging forever.
        await prisma.meeting.create({
            data: {
                id: "m-wait-orphan",
                title: "Waiting Orphan",
                createdById: "host-1",
                meetingCode: "code-wait-orphan",
                isComplete: true,
                recordingStatus: "STOPPED",
                recordingStartedAt: new Date(endedWaitingAt.getTime() - 30_000),
                recordingStoppedAt: endedWaitingAt,
            },
        });
        await prisma.transcriptionJob.create({
            data: {
                id: "job-wait-orphan",
                sourceId: "call_transcriber:unique",
                meetingId: "m-wait-orphan",
                status: "WAITING",
            },
        });
        store.callStates.set("code-wait-orphan", {
            ended_at: endedWaitingAt.toISOString(),
            transcribing: false,
            egress: { individual_recording: { status: "inactive" } },
            transcriptions: [],
            getCount: 0,
            listCount: 0,
        });
        const orphanRes = await fetch(`${baseUrl}/api/meeting/summary/code-wait-orphan`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(orphanRes.status, 500);
        assert.equal((await orphanRes.json() as any).status, "failed");
        assert.equal(store.jobs.find((j) => j.id === "job-wait-orphan")!.status, "FAILED");

        // 9. Completed meeting with existing partial summary + orphaned second WAITING segment reconciles the WAITING segment too.
        await prisma.meeting.create({
            data: {
                id: "m-partial-orphan",
                title: "Partial With Orphan Waiting",
                createdById: "host-1",
                meetingCode: "code-partial-orphan",
                isComplete: true,
                recordingStatus: "STOPPED",
                recordingStartedAt: new Date(endedWaitingAt.getTime() - 30_000),
                recordingStoppedAt: endedWaitingAt,
            },
        });
        await prisma.summary.upsert({
            where: { meetingId: "m-partial-orphan" },
            create: {
                meetingId: "m-partial-orphan",
                content: JSON.stringify({ overview: "First segment summary", keyPoints: [], actionItems: [], decisions: [] }),
                transcription: "First segment",
            },
            update: {},
        });
        await prisma.transcriptionJob.create({
            data: { id: "job-po-1", sourceId: "egress-1", meetingId: "m-partial-orphan", status: "COMPLETED", filename: "seg1.jsonl" },
        });
        await prisma.transcriptionJob.create({
            data: { id: "job-po-2", sourceId: "egress-2", meetingId: "m-partial-orphan", status: "WAITING" },
        });
        store.callStates.set("code-partial-orphan", {
            ended_at: endedWaitingAt.toISOString(),
            transcribing: false,
            egress: { individual_recording: { status: "inactive" } },
            transcriptions: [{
                filename: "seg1.jsonl",
                url: "https://stream.example/seg1.jsonl",
                session_id: "sess-po",
                start_time: new Date(endedWaitingAt.getTime() - 30_000).toISOString(),
                end_time: endedWaitingAt.toISOString(),
            }],
            getCount: 0,
            listCount: 0,
        });
        const poRes = await fetch(`${baseUrl}/api/meeting/summary/code-partial-orphan`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        const poBody = await poRes.json() as any;
        assert.equal(poRes.status, 200);
        assert.equal(poBody.success, true);
        assert.equal(poBody.insightsMeta.isPartial, false);
        assert.equal(poBody.insightsMeta.isRecording, false);
        assert.equal(poBody.insightsMeta.hasFailedSegments, true);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("Webhooks missing egress_id use fallback sourceId cleanly, and static reused egress_id disambiguates distinct segments", async () => {
    const { prisma, store, streamClient } = createHarness();
    const enqueued: Array<{ jobId: string; meetingId: string }> = [];

    await prisma.meeting.create({
        data: {
            id: "m-wh",
            title: "Webhook Edge Cases",
            createdById: "host-1",
            meetingCode: "code-wh",
            isComplete: false,
            recordingStatus: "ACTIVE",
        },
    });

    const webhook = createStreamWebhookHandler({
        prisma,
        streamClient,
        enqueueTranscriptionJob: async (p) => {
            enqueued.push(p);
            return {} as any;
        },
    });

    const app = express();
    app.post("/api/webhooks/stream", express.raw({ type: "application/json" }), webhook);
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
        // 1. call.transcription_ready without egress_id uses filename fallback and is enqueued once across duplicates.
        const payloadNoEgress = {
            type: "call.transcription_ready",
            call_cid: "default:code-wh",
            call_transcription: {
                session_id: "sess-wh-1",
                filename: "no_egress_seg1.jsonl",
                url: "https://stream.example/no_egress_seg1.jsonl",
            },
        };
        const r1 = await fetch(`${baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "sig" },
            body: JSON.stringify(payloadNoEgress),
        });
        assert.equal(r1.status, 200);
        assert.equal(store.jobs.length, 1);
        assert.equal(enqueued.length, 1);

        // Mark COMPLETED, replay duplicate without egress_id -> must NOT enqueue again.
        store.jobs[0].status = "COMPLETED";
        const rDup = await fetch(`${baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "sig" },
            body: JSON.stringify(payloadNoEgress),
        });
        assert.equal(rDup.status, 200);
        assert.equal(store.jobs.length, 1);
        assert.equal(enqueued.length, 1);

        // 2. Restarted segments both sending static egress_id "call_transcriber:unique" with different filenames both get created.
        const rSegA = await fetch(`${baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "sig" },
            body: JSON.stringify({
                type: "call.transcription_ready",
                call_cid: "default:code-wh",
                egress_id: "call_transcriber:unique",
                call_transcription: {
                    session_id: "sess-wh-1",
                    filename: "segA.jsonl",
                    url: "https://stream.example/segA.jsonl",
                },
            }),
        });
        assert.equal(rSegA.status, 200);
        assert.equal(store.jobs.length, 2);
        store.jobs[1].status = "COMPLETED";

        // Replay segA -> duplicate ignored.
        await fetch(`${baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "sig" },
            body: JSON.stringify({
                type: "call.transcription_ready",
                call_cid: "default:code-wh",
                egress_id: "call_transcriber:unique",
                call_transcription: {
                    session_id: "sess-wh-1",
                    filename: "segA.jsonl",
                    url: "https://stream.example/segA.jsonl",
                },
            }),
        });
        assert.equal(store.jobs.length, 2);

        // New segment B with same static egress_id but different filename segB.jsonl -> created and enqueued!
        const rSegB = await fetch(`${baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "sig" },
            body: JSON.stringify({
                type: "call.transcription_ready",
                call_cid: "default:code-wh",
                egress_id: "call_transcriber:unique",
                call_transcription: {
                    session_id: "sess-wh-1",
                    filename: "segB.jsonl",
                    url: "https://stream.example/segB.jsonl",
                },
            }),
        });
        assert.equal(rSegB.status, 200);
        assert.equal(store.jobs.length, 3);
        assert.equal(store.jobs[2].filename, "segB.jsonl");
        assert.equal(enqueued.length, 3);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});
