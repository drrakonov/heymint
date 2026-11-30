import "dotenv/config";
import { JobsOptions, Queue, RedisOptions } from "bullmq";
import { meetingTrace, traceError } from "../utils/meetingTrace";

export const TRANSCRIPTION_QUEUE_NAME = "transcription-jobs";
const DEFAULT_REDIS_URL = "redis://127.0.0.1:6379";

export interface TranscriptionJobPayload {
    jobId: string;
    meetingId: string;
}

export interface TranscriptionWorkerConfig {
    maxAttempts: number;
    backoffDelayMs: number;
    lockDurationMs: number;
    downloadTimeoutMs: number;
}

export const getTranscriptionWorkerConfig = (): TranscriptionWorkerConfig => {
    const config: TranscriptionWorkerConfig = {
        maxAttempts: Number(process.env.TRANSCRIPTION_WORKER_MAX_ATTEMPTS || 5),
        backoffDelayMs: Number(process.env.TRANSCRIPTION_WORKER_BACKOFF_MS || 60000),
        lockDurationMs: Number(
            process.env.TRANSCRIPTION_WORKER_LOCK_MS ||
            process.env.TRANSCRIPTION_WORKER_LEASE_MS ||
            120000
        ),
        downloadTimeoutMs: Number(process.env.TRANSCRIPTION_DOWNLOAD_TIMEOUT_MS || 60000),
    };

    const invalid =
        !Number.isInteger(config.maxAttempts) || config.maxAttempts <= 0 ||
        !Number.isFinite(config.backoffDelayMs) || config.backoffDelayMs <= 0 ||
        !Number.isFinite(config.lockDurationMs) || config.lockDurationMs <= 0 ||
        !Number.isFinite(config.downloadTimeoutMs) || config.downloadTimeoutMs <= 0;

    if (invalid) {
        throw new Error("Transcription worker timing and retry settings must be positive numbers");
    }

    return config;
};

/**
 * Builds BullMQ Redis connection options from REDIS_URL.
 * Workers require maxRetriesPerRequest=null for blocking commands; API queues use short timeouts so webhooks fail fast.
 */
export const createRedisConnectionOptions = (mode: "queue" | "worker"): RedisOptions => {
    const rawUrl = process.env.REDIS_URL || DEFAULT_REDIS_URL;
    let parsed: URL;

    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error(`Invalid REDIS_URL: ${rawUrl}`);
    }

    if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
        throw new Error(`Unsupported REDIS_URL protocol: ${parsed.protocol}`);
    }


    const dbSegment = parsed.pathname.replace(/^\//, "");
    const db = dbSegment ? Number(dbSegment) : undefined;
    if (db !== undefined && (!Number.isInteger(db) || db < 0)) {
        throw new Error(`Invalid Redis database index in REDIS_URL: ${dbSegment}`);
    }

    const base: RedisOptions = {
        host: parsed.hostname || "127.0.0.1",
        port: parsed.port ? Number(parsed.port) : 6379,
        ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
        ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
        ...(db !== undefined ? { db } : {}),
        ...(parsed.protocol === "rediss:" ? { tls: {} } : {}),
    };

    if (mode === "worker") {
        return { ...base, maxRetriesPerRequest: null };
    }

    return {
        ...base,
        maxRetriesPerRequest: 2,
        connectTimeout: 5000,
        commandTimeout: 5000,
    };
};

let queueInstance: Queue<TranscriptionJobPayload> | null = null;

export const getTranscriptionQueue = (): Queue<TranscriptionJobPayload> => {
    if (queueInstance) return queueInstance;

    const { maxAttempts, backoffDelayMs } = getTranscriptionWorkerConfig();
    const defaultJobOptions: JobsOptions = {
        attempts: maxAttempts,
        backoff: {
            type: "exponential",
            delay: backoffDelayMs,
        },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 200 },
    };

    const queue = new Queue<TranscriptionJobPayload>(TRANSCRIPTION_QUEUE_NAME, {
        connection: createRedisConnectionOptions("queue"),
        defaultJobOptions,
    });

    queue.on("error", (error) => {
        meetingTrace("queue.error", traceError(error));
    });

    queueInstance = queue;
    return queue;
};

/**
 * Enqueues a transcription job keyed by its database ID for idempotency,
 * clearing any prior terminal BullMQ record so re-queued retries can run.
 */
export const enqueueTranscriptionJob = async (payload: TranscriptionJobPayload) => {
    const queue = getTranscriptionQueue();
    const existing = await queue.getJob(payload.jobId);

    if (existing) {
        const state = await existing.getState();
        if (state === "completed" || state === "failed") {
            await existing.remove();
        } else if (state !== "unknown") {
            return existing;
        }
    }

    return queue.add("process-transcription", payload, { jobId: payload.jobId });
};

export const closeTranscriptionQueue = async () => {
    if (!queueInstance) return;
    const queue = queueInstance;
    queueInstance = null;
    await queue.close();
};
