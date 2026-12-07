import { randomInt, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@prisma/client";

export const OTP_RESEND_COOLDOWN_SECONDS = 30;
export const MAX_OTP_ATTEMPTS = 5;

const failedAttempts = new Map<string, { count: number; expiresAt: number }>();

const pruneExpiredAttempts = (now: number) => {
    for (const [id, entry] of failedAttempts) {
        if (entry.expiresAt <= now) failedAttempts.delete(id);
    }
};

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export const getOtpExpiryMinutes = () => {
    const parsed = Number(process.env.OTP_EXPIRY_MINUTES || 3);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 30) return 3;
    return parsed;
};

export const generateOtp = () => randomInt(0, 1_000_000).toString().padStart(6, "0");

export type OtpVerificationResult =
    | { ok: true }
    | { ok: false; reason: "invalid" | "expired" | "too_many_attempts" };

export const verifyAndConsumeOtp = async (
    tx: Prisma.TransactionClient,
    rawEmail: string,
    rawOtp: string
): Promise<OtpVerificationResult> => {
    const email = normalizeEmail(rawEmail);
    const otp = rawOtp.trim();
    const now = new Date();
    pruneExpiredAttempts(now.getTime());

    const record = await tx.otp.findFirst({
        where: { email: { equals: email, mode: "insensitive" } },
        orderBy: { createdAt: "desc" },
    });

    if (!record) return { ok: false, reason: "invalid" };

    if (record.expiresAt <= now) {
        failedAttempts.delete(record.id);
        await tx.otp.deleteMany({ where: { email: { equals: email, mode: "insensitive" } } });
        return { ok: false, reason: "expired" };
    }

    const expected = Buffer.from(record.code, "utf8");
    const actual = Buffer.from(otp, "utf8");
    const matches = expected.length === actual.length && timingSafeEqual(expected, actual);

    if (!matches) {
        const nextCount = (failedAttempts.get(record.id)?.count ?? 0) + 1;
        if (nextCount >= MAX_OTP_ATTEMPTS) {
            failedAttempts.delete(record.id);
            await tx.otp.deleteMany({ where: { id: record.id } });
            return { ok: false, reason: "too_many_attempts" };
        }
        failedAttempts.set(record.id, { count: nextCount, expiresAt: record.expiresAt.getTime() });
        return { ok: false, reason: "invalid" };
    }

    // Atomic delete prevents two concurrent signup requests from reusing one OTP.
    const consumed = await tx.otp.deleteMany({
        where: { id: record.id, expiresAt: { gt: now } },
    });
    failedAttempts.delete(record.id);

    if (consumed.count !== 1) return { ok: false, reason: "invalid" };
    return { ok: true };
};
