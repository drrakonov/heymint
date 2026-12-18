import "dotenv/config";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import expressAsyncHandler from "express-async-handler";
import { createMeetingCaptureService } from "../dist/services/meetingCapture.service.js";
import { createMeetingController } from "../dist/controllers/meeting.controller.js";
import { buildTranscriptChunks } from "../dist/utils/transcriptChunks.js";
import { buildChatSources, insufficientAnswer } from "../dist/services/meetingChatPolicy.js";
import { createMeetingSummaryService } from "../dist/services/meetingSummary.service.js";
import { createTranscriptionWorkerHandlers } from "../dist/workers/transcription.worker.js";
import { createSummarizerController } from "../dist/controllers/summarizer.controller.js";
import { createChatController } from "../dist/controllers/chat.controller.js";
import { createStreamWebhookHandler } from "../dist/controllers/streamWebhook.controller.js";
import { authenticate } from "../dist/middlewares/auth.middleware.js";
import { generateAccessToken } from "../dist/utils/jwt.js";

process.env.JWT_ACCESS_SECRET ||= "test-access-secret-12345";
process.env.TRANSCRIPTION_WORKER_MAX_ATTEMPTS ||= "5";

function cosineSimilarity(a: number[], b: number[]) {
    let dot = 0;
    let magA = 0;
    let magB = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        magA += a[i] * a[i];
        magB += b[i] * b[i];
    }
    if (magA === 0 || magB === 0) return 0;
    return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

function vectorForTopic(text: string): number[] {
    const lower = text.toLowerCase();
    const vec = new Array(768).fill(0);
    if (lower.includes("budget") || lower.includes("finance") || lower.includes("q3")) {
        vec[0] = 1;
    }
    if (lower.includes("kubernetes") || lower.includes("deploy") || lower.includes("infra")) {
        vec[1] = 1;
    }
    if (lower.includes("secret") || lower.includes("other-meeting")) {
        vec[2] = 1;
    }
    if (vec[0] === 0 && vec[1] === 0 && vec[2] === 0) {
        vec[3] = 1;
    }
    return vec;
}

test("Multi-segment chunking preserves meeting timeline and avoids bridging unrecorded gaps", () => {
    const seg1Start = new Date("2026-12-19T10:00:00.000Z");
    const seg1End = new Date("2026-12-19T10:20:00.000Z");
    const seg3Start = new Date("2026-12-19T10:35:00.000Z");
    const seg3End = new Date("2026-12-19T11:00:00.000Z");

    const rows = [
        {
            id: "seg-1",
            sessionId: "sess-1",
            transcriptionJobId: "job-1",
            sequence: 0,
            speakerId: "u1",
            speakerName: "Alice",
            startedAt: seg1Start,
            endedAt: new Date(seg1Start.getTime() + 30_000),
            text: "Let us finalize the Q3 budget.",
        },
        {
            id: "seg-2",
            sessionId: "sess-1",
            transcriptionJobId: "job-1",
            sequence: 1,
            speakerId: "u2",
            speakerName: "Bob",
            startedAt: new Date(seg1End.getTime() - 20_000),
            endedAt: seg1End,
            text: "Budget is capped at fifty thousand.",
        },
        // Unrecorded interval: 10:20 - 10:35
        {
            id: "seg-3",
            sessionId: "sess-1",
            transcriptionJobId: "job-3",
            sequence: 0,
            speakerId: "u1",
            speakerName: "Alice",
            startedAt: seg3Start,
            endedAt: new Date(seg3Start.getTime() + 45_000),
            text: "Now let us plan the Kubernetes deployment.",
        },
        {
            id: "seg-4",
            sessionId: "sess-1",
            transcriptionJobId: "job-3",
            sequence: 1,
            speakerId: "u2",
            speakerName: "Bob",
            startedAt: new Date(seg3End.getTime() - 30_000),
            endedAt: seg3End,
            text: "Deployment runs Friday night.",
        },
    ];

    const chunks = buildTranscriptChunks(rows);
    assert.equal(chunks.length, 2, "Separate recording segments must produce separate chunks");
    assert.deepEqual(
        chunks[0].segments.map((s) => s.segmentId),
        ["seg-1", "seg-2"]
    );
    assert.deepEqual(
        chunks[1].segments.map((s) => s.segmentId),
        ["seg-3", "seg-4"]
    );

    // Segment 1 timeline: 00:00 - 20:00
    assert.equal(chunks[0].segments[0].startMs, 0);
    assert.equal(chunks[0].segments[1].endMs, 20 * 60 * 1000);

    // Segment 3 timeline: 35:00 - 60:00 (must NOT reset to 0!)
    assert.equal(chunks[1].segments[0].startMs, 35 * 60 * 1000);
    assert.equal(chunks[1].segments[1].endMs, 60 * 60 * 1000);

    const sources = buildChatSources(undefined, [
        { id: "c1", content: chunks[0].content, segments: chunks[0].segments, similarity: 0.91 },
        { id: "c2", content: chunks[1].content, segments: chunks[1].segments, similarity: 0.89 },
    ]);
    assert.equal(sources.length, 2);
    assert.equal(sources[0].startMs, 0);
    assert.equal(sources[0].endMs, 20 * 60 * 1000);
    assert.equal(sources[1].startMs, 35 * 60 * 1000);
    assert.equal(sources[1].endMs, 60 * 60 * 1000);
});

test("Real-time partial insights: multi-segment RAG, embedding retry reuse, failed later segment preservation, and cross-meeting isolation", async () => {
    const users = new Map([
        ["host-1", { id: "host-1", name: "Alice Host" }],
        ["guest-1", { id: "guest-1", name: "Bob Guest" }],
        ["outsider-1", { id: "outsider-1", name: "Eve Outsider" }],
    ]);

    const meetings = new Map<string, any>([
        [
            "m-alpha",
            {
                id: "m-alpha",
                title: "Alpha Sync",
                desc: "Multi-segment room",
                createdById: "host-1",
                createdAt: new Date("2026-12-19T10:00:00.000Z"),
                startingTime: new Date("2026-12-19T10:00:00.000Z"),
                startedAt: new Date("2026-12-19T10:00:00.000Z"),
                isDeleted: false,
                isComplete: false,
                isProtected: true,
                isScheduled: false,
                meetingCode: "room-alpha",
                recordingStatus: "ACTIVE",
                recordingStoppedByHost: false,
            },
        ],
        [
            "m-beta",
            {
                id: "m-beta",
                title: "Beta Secret",
                desc: "Other meeting",
                createdById: "outsider-1",
                createdAt: new Date("2026-12-19T10:00:00.000Z"),
                startingTime: new Date("2026-12-19T10:00:00.000Z"),
                startedAt: new Date("2026-12-19T10:00:00.000Z"),
                isDeleted: false,
                isComplete: true,
                isProtected: true,
                isScheduled: false,
                meetingCode: "room-beta",
                recordingStatus: "STOPPED",
                recordingStoppedByHost: false,
            },
        ],
    ]);

    const participants = [
        { id: "p1", meetingId: "m-alpha", userId: "guest-1", firstJoinedAt: new Date(), lastJoinedAt: new Date(), joinCount: 1 },
    ];
    const jobs: any[] = [];
    const segments: any[] = [];
    const summaries = new Map<string, { id: number; meetingId: string; content: string; transcription: string }>();
    const chunks: Array<{ id: string; meetingId: string; content: string; segments: any; embedding: number[] }> = [
        {
            id: "beta-chunk",
            meetingId: "m-beta",
            content: "Eve Outsider: Confidential secret budget numbers for Beta.",
            segments: [
                {
                    segmentId: "beta-seg-1",
                    transcriptionJobId: "beta-job",
                    sequence: 0,
                    partIndex: 0,
                    partCount: 1,
                    sessionId: "beta-sess",
                    speakerId: "outsider-1",
                    speakerName: "Eve Outsider",
                    startedAt: "2026-12-19T10:00:00.000Z",
                    endedAt: "2026-12-19T10:00:10.000Z",
                    startMs: 0,
                    endMs: 10_000,
                    text: "Confidential secret budget numbers for Beta.",
                },
            ],
            embedding: vectorForTopic("secret budget"),
        },
    ];

    const prisma: any = {
        user: {
            findMany: async ({ where }: any) => {
                const ids: string[] = where?.id?.in || [];
                return [...users.values()].filter((u) => ids.includes(u.id));
            },
        },
        meeting: {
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
                    copy.summary = summaries.get(found.id) ?? null;
                }
                if (select?.transcriptionJobs) {
                    copy.transcriptionJobs = jobs
                        .filter((j) => j.meetingId === found.id)
                        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
                }
                return copy;
            },
            findFirst: async ({ where }: any) => {
                const orList = where?.OR || [];
                const found = [...meetings.values()].find((m) =>
                    orList.some((cond: any) => (cond.id && m.id === cond.id) || (cond.meetingCode && m.meetingCode === cond.meetingCode))
                );
                if (!found) return null;
                return { ...found, summary: summaries.get(found.id) ?? null };
            },
            updateMany: async ({ where, data }: any) => {
                let count = 0;
                for (const m of meetings.values()) {
                    const matchesId = !where.id || m.id === where.id;
                    const matchesCode = !where.meetingCode || m.meetingCode === where.meetingCode;
                    const matchesComplete = where.isComplete === undefined || m.isComplete === where.isComplete;
                    const matchesStartedAt = where.startedAt === undefined || m.startedAt === where.startedAt;
                    const matchesRecStatus = where.recordingStatus === undefined || m.recordingStatus === where.recordingStatus;
                    if (matchesId && matchesCode && matchesComplete && matchesStartedAt && matchesRecStatus) {
                        Object.assign(m, data);
                        count++;
                    }
                }
                return { count };
            },
        },
        transcriptionJob: {
            create: async ({ data }: any) => {
                const rec = {
                    id: crypto.randomUUID(),
                    sourceId: data.sourceId,
                    meetingId: data.meetingId,
                    sessionId: data.sessionId ?? null,
                    transcriptionUrl: data.transcriptionUrl ?? null,
                    filename: data.filename ?? null,
                    status: data.status || "WAITING",
                    attempts: data.attempts ?? 0,
                    lastError: data.lastError ?? null,
                    createdAt: new Date(Date.now() + jobs.length),
                };
                jobs.push(rec);
                return { ...rec };
            },
            findUnique: async ({ where }: any) => {
                const found = jobs.find((j) =>
                    where.id ? j.id === where.id : j.meetingId === where.meetingId_sourceId.meetingId && j.sourceId === where.meetingId_sourceId.sourceId
                );
                return found ? { ...found } : null;
            },
            findMany: async ({ where }: any) => jobs.filter((j) => j.meetingId === where.meetingId),
            update: async ({ where, data }: any) => {
                const found = jobs.find((j) => j.id === where.id)!;
                Object.assign(found, data);
                return { ...found };
            },
            updateMany: async ({ where, data }: any) => {
                let count = 0;
                for (const j of jobs) {
                    const statusMatch = !where.status?.in || where.status.in.includes(j.status);
                    const idMatch = !where.id || j.id === where.id;
                    const sourceMatch = !where.sourceId || j.sourceId === where.sourceId;
                    const meetingMatch = !where.meetingId || j.meetingId === where.meetingId;
                    if (idMatch && sourceMatch && meetingMatch && statusMatch) {
                        Object.assign(j, data);
                        count++;
                    }
                }
                return { count };
            },
        },
        transcriptSegment: {
            deleteMany: async ({ where }: any) => {
                for (let i = segments.length - 1; i >= 0; i--) {
                    if (segments[i].transcriptionJobId === where.transcriptionJobId) segments.splice(i, 1);
                }
            },
            createMany: async ({ data }: any) => {
                for (const row of data) {
                    segments.push({ id: crypto.randomUUID(), ...row });
                }
                return { count: data.length };
            },
            findMany: async ({ where }: any) =>
                segments
                    .filter((s) => s.meetingId === where.meetingId)
                    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime() || a.sequence - b.sequence),
        },
        summary: {
            findUnique: async ({ where }: any) => summaries.get(where.meetingId) ?? null,
            upsert: async ({ where, update, create }: any) => {
                const existing = summaries.get(where.meetingId);
                if (existing) {
                    Object.assign(existing, update);
                    return existing;
                }
                const created = { id: summaries.size + 1, ...create };
                summaries.set(where.meetingId, created);
                return created;
            },
        },
        $queryRaw: async () => [],
        $transaction: async (fn: (tx: any) => Promise<any>) => fn(prisma),
    };

    let summaryGroqCalls = 0;
    let shouldFailEmbedding = false;
    let lastTranscriptToGroq = "";

    const summaryService = createMeetingSummaryService({
        prisma,
        groq: {
            chat: {
                completions: {
                    create: async ({ messages }: any) => {
                        summaryGroqCalls++;
                        lastTranscriptToGroq = messages[1].content;
                        return {
                            choices: [
                                {
                                    finish_reason: "stop",
                                    message: {
                                        content: JSON.stringify({
                                            overview: `Processed transcript lines: ${lastTranscriptToGroq.split("\n").length}`,
                                            keyPoints: ["Q3 budget reviewed"],
                                            actionItems: ["Verify infra rollout"],
                                            decisions: ["Approve Q3 budget"],
                                        }),
                                    },
                                },
                            ],
                        };
                    },
                },
            },
        } as any,
        chunkTheTranscription: async (meetingId) => {
            if (shouldFailEmbedding) {
                throw new Error("Transient embedding error");
            }
            const rows = await prisma.transcriptSegment.findMany({ where: { meetingId } });
            const built = buildTranscriptChunks(rows);
            for (let i = chunks.length - 1; i >= 0; i--) {
                if (chunks[i].meetingId === meetingId) chunks.splice(i, 1);
            }
            for (const c of built) {
                chunks.push({
                    id: crypto.randomUUID(),
                    meetingId,
                    content: c.content,
                    segments: c.segments,
                    embedding: vectorForTopic(c.content),
                });
            }
        },
    });

    const transcripts = new Map<string, string>();
    const queued: Array<{ jobId: string; meetingId: string }> = [];
    const workerHandlers = createTranscriptionWorkerHandlers({
        prisma,
        downloadTranscript: async (url) => transcripts.get(url)!,
        generateAndStoreMeetingSummary: summaryService.generateAndStoreMeetingSummary,
        enqueueTranscriptionJob: async (p) => {
            queued.push(p);
            return {} as any;
        },
    });

    let embeddingQueries = 0;
    let chatGroqCalls = 0;
    const chatController = createChatController({
        prisma,
        embedMeetingText: async (text) => {
            embeddingQueries++;
            return vectorForTopic(text);
        },
        queryChunks: async (meetingId, vectorString) => {
            const qVec: number[] = JSON.parse(vectorString);
            return chunks
                .filter((c) => c.meetingId === meetingId && Array.isArray(c.segments) && c.segments.length > 0)
                .map((c) => ({
                    id: c.id,
                    content: c.content,
                    segments: c.segments,
                    similarity: cosineSimilarity(c.embedding, qVec),
                }))
                .sort((a, b) => b.similarity - a.similarity)
                .slice(0, 5);
        },
        groq: {
            chat: {
                completions: {
                    create: async ({ messages }: any) => {
                        chatGroqCalls++;
                        const payload = JSON.parse(messages[1].content);
                        const userQuestion = JSON.parse(messages[2].content).question as string;
                        const sources = payload.sources as Array<{ id: string; kind: string; excerpt: string }>;

                        if (userQuestion.toLowerCase().includes("unrecorded lunch")) {
                            return {
                                choices: [
                                    {
                                        finish_reason: "stop",
                                        message: {
                                            content: JSON.stringify({
                                                status: "insufficient_context",
                                                answer: "Not covered in processed transcripts.",
                                                sourceIds: [],
                                            }),
                                        },
                                    },
                                ],
                            };
                        }

                        const transcriptIds = sources.filter((s) => s.kind === "transcript").map((s) => s.id);
                        return {
                            choices: [
                                {
                                    finish_reason: "stop",
                                    message: {
                                        content: JSON.stringify({
                                            status: "answered",
                                            answer: `Grounded answer using ${transcriptIds.join(", ")}`,
                                            sourceIds: transcriptIds,
                                        }),
                                    },
                                },
                            ],
                        };
                    },
                },
            },
        } as any,
    });

    const summarizerController = createSummarizerController({ prisma });
    const streamClient: any = {
        verifyAndParseWebhook: (raw: Buffer | string) => JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw),
        video: {
            call: (_t: string, id: string) => ({
                id,
                get: async () => ({
                    call: {
                        ended_at: meetings.get("m-alpha").isComplete ? new Date().toISOString() : undefined,
                        current_session_id: "sess-1",
                        session: { id: "sess-1", ended_at: meetings.get("m-alpha").isComplete ? new Date().toISOString() : undefined },
                        recording: false,
                        transcribing: false,
                        egress: { individual_recording: { status: "stopped" } },
                        custom: {},
                    },
                }),
                stopRecording: async () => ({}),
                stopTranscription: async () => ({}),
            }),
        },
    };
    const webhookHandler = createStreamWebhookHandler({
        prisma,
        streamClient,
        enqueueTranscriptionJob: async (p) => {
            queued.push(p);
            return {} as any;
        },
    });

    const app = express();
    app.post("/api/webhooks/stream", express.raw({ type: "application/json" }), webhookHandler);
    app.use(express.json());
    app.get("/api/meeting/summary/:id", authenticate, expressAsyncHandler(summarizerController.getMeetingSummary));
    app.post("/api/meeting/chat/:id", authenticate, expressAsyncHandler(chatController.handleSummaryChat));

    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
        const guestToken = generateAccessToken("guest-1");
        const outsiderToken = generateAccessToken("outsider-1");

        // Segment 1 (10:00 - 10:20) ready and processed while meeting is ongoing.
        transcripts.set(
            "https://stream.example/seg1.jsonl",
            JSON.stringify({
                type: "speech",
                speaker_id: "host-1",
                start_time: "2026-12-19T10:00:00.000Z",
                stop_time: "2026-12-19T10:20:00.000Z",
                text: "We approved the Q3 budget today.",
            })
        );
        await fetch(`${baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "sig" },
            body: JSON.stringify({
                type: "call.transcription_ready",
                call_cid: "default:room-alpha",
                egress_id: "seg-1",
                call_transcription: { session_id: "sess-1", url: "https://stream.example/seg1.jsonl", filename: "seg1.jsonl" },
            }),
        });
        await workerHandlers.handleBullJob({ data: queued[0], attemptsMade: 0 } as any, 5, 5000);

        // Segment 2 starts processing AND fails on embedding attempt 1 -> Segment 1 summary/chunks stay intact,
        // and GET /summary/:id MUST STILL return Segment 1 summary (200) with isProcessingMore=true!
        transcripts.set(
            "https://stream.example/seg3.jsonl",
            JSON.stringify({
                type: "speech",
                speaker_id: "guest-1",
                start_time: "2026-12-19T10:35:00.000Z",
                stop_time: "2026-12-19T11:00:00.000Z",
                text: "Kubernetes deploy is set for Friday.",
            })
        );
        await fetch(`${baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "sig" },
            body: JSON.stringify({
                type: "call.transcription_ready",
                call_cid: "default:room-alpha",
                egress_id: "seg-3",
                call_transcription: { session_id: "sess-1", url: "https://stream.example/seg3.jsonl", filename: "seg3.jsonl" },
            }),
        });

        // While job 2 is PENDING, Segment 1 summary is still served!
        const duringPending = await fetch(`${baseUrl}/api/meeting/summary/room-alpha`, {
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(duringPending.status, 200);
        const duringPendingBody = await duringPending.json() as any;
        assert.equal(duringPendingBody.success, true);
        assert.equal(duringPendingBody.insightsMeta.isPartial, true);
        assert.equal(duringPendingBody.insightsMeta.isProcessingMore, true);
        assert.equal(duringPendingBody.insightsMeta.completedSegments, 1);

        // Simulate embedding failure on attempt 1 for seg-3, then recovery on attempt 2 (summary reused, no duplicate Groq call!).
        shouldFailEmbedding = true;
        await assert.rejects(() =>
            workerHandlers.handleBullJob({ data: queued[1], attemptsMade: 0 } as any, 5, 5000)
        );
        assert.equal(jobs[1].status, "FAILED");
        // Verify seg-1 chunk is still intact after seg-3 embedding failure!
        assert.equal(chunks.filter((c) => c.meetingId === "m-alpha").length, 1);

        const callsBeforeRetry = summaryGroqCalls;
        shouldFailEmbedding = false;
        await workerHandlers.handleBullJob({ data: queued[1], attemptsMade: 1 } as any, 5, 5000);
        assert.equal(jobs[1].status, "COMPLETED");
        assert.equal(summaryGroqCalls, callsBeforeRetry, "Retry after embedding failure must reuse generated summary");
        assert.match(lastTranscriptToGroq, /\[Unrecorded interval: 00:20:00 - 00:35:00 \(no transcript recorded\)\]/);

        // Now both Segment 1 (10:00-10:20) and Segment 3 (10:35-11:00) are queryable together while meeting is STILL ongoing!
        const multiChat = await fetch(`${baseUrl}/api/meeting/chat/room-alpha`, {
            method: "POST",
            headers: { Authorization: `Bearer ${guestToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ question: "What did we decide about Q3 budget and Kubernetes deploy?" }),
        });
        assert.equal(multiChat.status, 200);
        const multiChatBody = await multiChat.json() as any;
        assert.equal(multiChatBody.status, "answered");
        assert.equal(multiChatBody.sources.length, 2);
        assert.equal(multiChatBody.sources[0].startMs, 0);
        assert.equal(multiChatBody.sources[0].endMs, 20 * 60 * 1000);
        assert.equal(multiChatBody.sources[1].startMs, 35 * 60 * 1000);
        assert.equal(multiChatBody.sources[1].endMs, 60 * 60 * 1000);

        // Unrecorded interval question returns insufficient_context with clear explanation and zero sources.
        const gapChat = await fetch(`${baseUrl}/api/meeting/chat/room-alpha`, {
            method: "POST",
            headers: { Authorization: `Bearer ${guestToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ question: "What was discussed during the unrecorded lunch break?" }),
        });
        assert.equal(gapChat.status, 200);
        const gapChatBody = await gapChat.json() as any;
        assert.equal(gapChatBody.status, "insufficient_context");
        assert.equal(gapChatBody.answer, insufficientAnswer);
        assert.deepEqual(gapChatBody.sources, []);

        // Cross-meeting isolation: querying room-alpha for "secret budget" must NEVER return m-beta's chunk!
        const isolationChat = await fetch(`${baseUrl}/api/meeting/chat/room-alpha`, {
            method: "POST",
            headers: { Authorization: `Bearer ${guestToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ question: "What are the confidential secret budget numbers?" }),
        });
        assert.equal(isolationChat.status, 200);
        const isolationBody = await isolationChat.json() as any;
        assert.ok(isolationBody.sources.every((s: any) => !s.excerpt.includes("Beta")));

        // Authorization check precedes retrieval: outsider gets 403 and does NOT trigger embeddings or Groq!
        const embeddingsBeforeOutsider = embeddingQueries;
        const chatCallsBeforeOutsider = chatGroqCalls;
        const outsiderChat = await fetch(`${baseUrl}/api/meeting/chat/room-alpha`, {
            method: "POST",
            headers: { Authorization: `Bearer ${outsiderToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ question: "Tell me the budget" }),
        });
        assert.equal(outsiderChat.status, 403);
        assert.equal(embeddingQueries, embeddingsBeforeOutsider);
        assert.equal(chatGroqCalls, chatCallsBeforeOutsider);

        // Later segment permanent failure does NOT erase earlier completed insights!
        await fetch(`${baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "sig" },
            body: JSON.stringify({
                type: "call.transcription_failed",
                call_cid: "default:room-alpha",
                egress_id: "seg-4-failed",
                error: "Provider error",
            }),
        });
        const afterFailureSummary = await fetch(`${baseUrl}/api/meeting/summary/room-alpha`, {
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(afterFailureSummary.status, 200);
        const afterFailureBody = await afterFailureSummary.json() as any;
        assert.equal(afterFailureBody.success, true);
        assert.equal(afterFailureBody.insightsMeta.hasFailedSegments, true);
        assert.equal(afterFailureBody.insightsMeta.completedSegments, 2);

        // Meeting completes via webhook -> final state reflects isComplete=true while preserving all completed segments.
        await fetch(`${baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "sig" },
            body: JSON.stringify({
                type: "call.ended",
                call_cid: "default:room-alpha",
            }),
        });
        const finalSummary = await fetch(`${baseUrl}/api/meeting/summary/room-alpha`, {
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(finalSummary.status, 200);
        const finalBody = await finalSummary.json() as any;
        assert.equal(finalBody.insightsMeta.isComplete, true);
        assert.equal(finalBody.insightsMeta.isPartial, false);
        assert.equal(finalBody.insightsMeta.completedSegments, 2);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("Concurrent start/stop coalescing, end-while-recording, malformed ready payload guard, and concurrent summary snapshot safety", async () => {
    const meetingState = {
        id: "m-conc",
        title: "Concurrency Test",
        desc: "Test",
        createdById: "host-1",
        isDeleted: false,
        isComplete: false,
        startedAt: new Date("2026-12-19T10:00:00.000Z"),
        startingTime: new Date("2026-12-19T10:00:00.000Z"),
        isProtected: true,
        isScheduled: false,
        meetingCode: "room-conc",
        recordingStatus: "IDLE" as "IDLE" | "ACTIVE" | "STOPPED",
        recordingStoppedByHost: false,
        recordingStartedAt: null as Date | null,
        recordingStoppedAt: null as Date | null,
    };
    const participants: any[] = [];
    const jobs: any[] = [];
    const segments: any[] = [];
    const summaries = new Map<string, any>();

    const prisma: any = {
        user: {
            findMany: async () => [{ id: "host-1", name: "Alice Host" }],
        },
        meeting: {
            findUnique: async ({ where, select }: any) => {
                if (where.meetingCode !== meetingState.meetingCode && where.id !== meetingState.id) return null;
                const copy: any = { ...meetingState };
                if (select?.participants) {
                    copy.participants = participants.filter((p) => p.userId === select.participants.where?.userId);
                }
                if (select?.summary) copy.summary = summaries.get(meetingState.id) ?? null;
                return copy;
            },
            findFirst: async () => ({ ...meetingState, summary: summaries.get(meetingState.id) ?? null }),
            update: async ({ data }: any) => {
                Object.assign(meetingState, data);
                return { ...meetingState };
            },
            updateMany: async ({ data }: any) => {
                Object.assign(meetingState, data);
                return { count: 1 };
            },
        },
        meetingParticipant: {
            findUnique: async ({ where }: any) =>
                participants.find((p) => p.userId === where.meetingId_userId.userId) ?? null,
            create: async ({ data }: any) => {
                const p = { id: crypto.randomUUID(), joinCount: 1, ...data };
                participants.push(p);
                return p;
            },
            updateMany: async ({ data }: any) => {
                if (participants[0]) {
                    if (data.lastJoinedAt) participants[0].lastJoinedAt = data.lastJoinedAt;
                    if (data.joinCount?.increment) participants[0].joinCount += data.joinCount.increment;
                }
                return { count: 1 };
            },
        },
        transcriptionJob: {
            create: async ({ data }: any) => {
                const j = { id: crypto.randomUUID(), status: "WAITING", attempts: 0, ...data, createdAt: new Date() };
                jobs.push(j);
                return j;
            },
            update: async ({ where, data }: any) => {
                const j = jobs.find((item) => item.id === where.id)!;
                Object.assign(j, data);
                return j;
            },
            updateMany: async () => ({ count: 0 }),
        },
        transcriptSegment: {
            deleteMany: async ({ where }: any) => {
                for (let i = segments.length - 1; i >= 0; i--) {
                    if (segments[i].transcriptionJobId === where.transcriptionJobId) segments.splice(i, 1);
                }
            },
            createMany: async ({ data }: any) => {
                for (const row of data) segments.push({ id: crypto.randomUUID(), ...row });
                return { count: data.length };
            },
            findMany: async ({ where }: any) => {
                const list = segments
                    .filter((s) => s.meetingId === where.meetingId)
                    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime() || a.sequence - b.sequence);
                return list;
            },
        },
        summary: {
            upsert: async ({ where, update, create }: any) => {
                const existing = summaries.get(where.meetingId);
                if (existing) {
                    Object.assign(existing, update);
                    return existing;
                }
                const created = { id: 1, ...create };
                summaries.set(where.meetingId, created);
                return created;
            },
        },
        $queryRaw: async () => [],
        $transaction: async (fn: (tx: any) => Promise<any>) => fn(prisma),
    };

    const callState = {
        id: "room-conc",
        created_by: { id: "host-1" },
        current_session_id: "sess-1",
        ended_at: undefined as string | undefined,
        session: { id: "sess-1", started_at: new Date().toISOString(), ended_at: undefined as string | undefined },
        recording: false,
        transcribing: false,
        egress: { individual_recording: { status: "inactive" } },
        settings: {
            individual_recording: { mode: "available", output_types: ["audio_only"] },
            transcription: { mode: "available", language: "auto" },
        },
        custom: {},
    };
    let startRecCalls = 0;
    let stopRecCalls = 0;
    let endCalls = 0;
    const revokedHistory: Array<{ userId: string; perms: string[] }> = [];

    const streamClient: any = {
        verifyAndParseWebhook: (raw: Buffer | string) => JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw),
        video: {
            call: () => ({
                id: "room-conc",
                get: async () => ({ call: { ...callState, egress: { ...callState.egress }, settings: { ...callState.settings }, session: { ...callState.session } } }),
                update: async (p: any) => {
                    if (p?.settings_override?.individual_recording) callState.settings.individual_recording = p.settings_override.individual_recording;
                    if (p?.settings_override?.transcription) callState.settings.transcription = p.settings_override.transcription;
                    if (p?.custom) callState.custom = p.custom;
                    return { call: callState };
                },
                startRecording: async () => {
                    startRecCalls++;
                    await new Promise((r) => setTimeout(r, 15));
                    callState.egress.individual_recording = { status: "active" };
                    return {};
                },
                stopRecording: async () => {
                    stopRecCalls++;
                    callState.egress.individual_recording = { status: "stopped" };
                    return {};
                },
                startTranscription: async () => {
                    callState.transcribing = true;
                    return {};
                },
                stopTranscription: async () => {
                    callState.transcribing = false;
                    return {};
                },
                end: async () => {
                    endCalls++;
                    callState.ended_at = new Date().toISOString();
                    callState.session.ended_at = callState.ended_at;
                    return {};
                },
                sendCallEvent: async () => ({}),
                updateUserPermissions: async ({ user_id, revoke_permissions }: any) => {
                    revokedHistory.push({ userId: user_id, perms: revoke_permissions });
                    return {};
                },
                queryCallParticipants: async () => ({
                    participants: [{ user: { id: "guest-1" }, joined_at: new Date().toISOString() }],
                }),
            }),
        },
    };

    const captureService = createMeetingCaptureService({ streamClient, startingRetryDelayMs: 0 });
    const meetingController = createMeetingController({
        prisma,
        streamClient,
        ensureMeetingCapture: captureService.ensureMeetingCapture,
        stopMeetingCapture: captureService.stopMeetingCapture,
        revokeNonHostRecordingPermissions: captureService.revokeNonHostRecordingPermissions,
    });
    const enqueued: any[] = [];
    const webhookHandler = createStreamWebhookHandler({
        prisma,
        streamClient,
        enqueueTranscriptionJob: async (p) => {
            enqueued.push(p);
            return {} as any;
        },
    });

    // 1. Concurrent start + stop coalesce sequentially without crashing or duplicating Stream calls.
    await Promise.all([
        captureService.ensureMeetingCapture("room-conc"),
        captureService.stopMeetingCapture("room-conc", "host-1"),
    ]);
    assert.equal(startRecCalls, 1);
    assert.equal(stopRecCalls, 1);
    assert.equal(callState.egress.individual_recording.status, "stopped");

    // 2. Malformed call.transcription_ready without url/session_id does NOT enqueue a job; recording_stopped does NOT enqueue a job.
    const app = express();
    app.post("/api/webhooks/stream", express.raw({ type: "application/json" }), webhookHandler);
    app.use(express.json());
    app.post("/api/meeting/:meetingCode/participants", authenticate, expressAsyncHandler(meetingController.addMeetingParticipant));
    app.post("/api/meeting/:meetingCode/end", authenticate, expressAsyncHandler(meetingController.endMeeting));

    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
        await fetch(`${baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "sig" },
            body: JSON.stringify({ type: "call.recording_stopped", call_cid: "default:room-conc", egress_id: "e1" }),
        });
        await fetch(`${baseUrl}/api/webhooks/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-signature": "sig" },
            body: JSON.stringify({
                type: "call.transcription_ready",
                call_cid: "default:room-conc",
                egress_id: "e1",
                call_transcription: { session_id: "", url: "" },
            }),
        });
        assert.equal(enqueued.length, 0);

        // 3. Participant join & rejoin both revoke Stream permissions.
        const guestToken = generateAccessToken("guest-1");
        const j1 = await fetch(`${baseUrl}/api/meeting/room-conc/participants`, {
            method: "POST",
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        const j2 = await fetch(`${baseUrl}/api/meeting/room-conc/participants`, {
            method: "POST",
            headers: { Authorization: `Bearer ${guestToken}` },
        });
        assert.equal(j1.status, 200);
        assert.equal(j2.status, 200);
        assert.equal(revokedHistory.length, 2);
        assert.ok(revokedHistory[1].perms.includes("stop-record-call"));

        // 4. Ending an actively recording meeting ends call, transitions recordingStatus -> STOPPED, and sets isComplete -> true.
        await captureService.ensureMeetingCapture("room-conc");
        meetingState.recordingStatus = "ACTIVE";
        const hostToken = generateAccessToken("host-1");
        const endRes = await fetch(`${baseUrl}/api/meeting/room-conc/end`, {
            method: "POST",
            headers: { Authorization: `Bearer ${hostToken}` },
        });
        assert.equal(endRes.status, 200);
        assert.equal(endCalls, 1);
        assert.equal(meetingState.isComplete, true);
        assert.equal(meetingState.recordingStatus, "STOPPED");

        // 5. Concurrent worker snapshot protection: if a newer segment arrives mid-Groq, worker retries with latest snapshot!
        let groqCallIndex = 0;
        const summaryService = createMeetingSummaryService({
            prisma,
            groq: {
                chat: {
                    completions: {
                        create: async ({ messages }: any) => {
                            groqCallIndex++;
                            if (groqCallIndex === 1) {
                                // Simulate a concurrent second job inserting a newer segment while Groq #1 was in flight!
                                segments.push({
                                    id: "seg-concurrent-2",
                                    meetingId: "m-conc",
                                    transcriptionJobId: "job-c2",
                                    sequence: 0,
                                    sessionId: "sess-1",
                                    speakerId: "host-1",
                                    speakerName: "Alice Host",
                                    startedAt: new Date("2026-12-19T10:05:00.000Z"),
                                    endedAt: new Date("2026-12-19T10:05:10.000Z"),
                                    startMs: 0,
                                    endMs: 10_000,
                                    text: "Concurrent second segment.",
                                });
                            }
                            return {
                                choices: [
                                    {
                                        finish_reason: "stop",
                                        message: {
                                            content: JSON.stringify({
                                                overview: messages[1].content,
                                                keyPoints: [],
                                                actionItems: [],
                                                decisions: [],
                                            }),
                                        },
                                    },
                                ],
                            };
                        },
                    },
                },
            } as any,
            chunkTheTranscription: async () => undefined,
        });

        await prisma.transcriptionJob.create({
            data: {
                id: "job-c1",
                sourceId: "src-c1",
                meetingId: "m-conc",
                sessionId: "sess-1",
                transcriptionUrl: "https://stream.example/c1.jsonl",
                status: "PENDING",
            },
        });
        const workerHandlers = createTranscriptionWorkerHandlers({
            prisma,
            downloadTranscript: async () =>
                JSON.stringify({
                    type: "speech",
                    speaker_id: "host-1",
                    start_time: "2026-12-19T10:00:00.000Z",
                    stop_time: "2026-12-19T10:00:05.000Z",
                    text: "First concurrent segment.",
                }),
            generateAndStoreMeetingSummary: summaryService.generateAndStoreMeetingSummary,
        });

        await workerHandlers.processJob(
            {
                id: "job-c1",
                meetingId: "m-conc",
                sessionId: "sess-1",
                transcriptionUrl: "https://stream.example/c1.jsonl",
                attempt: 1,
            },
            5000
        );
        assert.equal(groqCallIndex, 2, "Worker must detect snapshot change and regenerate summary with both segments");
        const finalStored = JSON.parse(summaries.get("m-conc").content);
        assert.match(finalStored.overview, /First concurrent segment/);
        assert.match(finalStored.overview, /Concurrent second segment/);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});
