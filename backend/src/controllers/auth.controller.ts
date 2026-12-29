import { Prisma, PrismaClient } from "@prisma/client";
import { Request, Response } from "express";
import bcrypt from "bcrypt";
import { generateAccessToken, generateRefreshToken, verifyRefreshToken } from "../utils/jwt";
import {
    generateOtp,
    getOtpExpiryMinutes,
    normalizeEmail,
    OTP_RESEND_COOLDOWN_SECONDS,
    verifyAndConsumeOtp,
} from "../utils/otp";
import { sendOtpEmail } from "../utils/email";

// Host-only cookies work across frontend/backend origins without sharing the cookie
// with every subdomain. HTTPS deployments need SameSite=None for cross-site fetches.
export const refreshCookieOptions = () => {
    const secure = process.env.COOKIE_SECURE === "true"
        || process.env.NODE_ENV === "production"
        || process.env.BACKEND_URL?.startsWith("https://") === true;
    return { httpOnly: true, secure, sameSite: secure ? "none" as const : "lax" as const, path: "/" };
};

export const setRefreshToken = (res: Response, token: string) => {
    res.cookie(process.env.COOKIE_NAME || "refreshToken", token, {
        ...refreshCookieOptions(), maxAge: 7 * 24 * 60 * 60 * 1000,
    });
};

const defaultPrisma = new PrismaClient();

export function createAuthController(deps: { prisma?: PrismaClient } = {}) {
    const prisma = deps.prisma ?? defaultPrisma;

    const setupOtp = async (req: Request, res: Response): Promise<any> => {
        const email = normalizeEmail(String(req.body?.email || ""));
        if (!email) return res.status(400).json({ success: false, message: "Email is required" });

        try {
            const existingUser = await prisma.user.findFirst({
                where: { email: { equals: email, mode: "insensitive" } },
                select: { id: true },
            });
            if (existingUser) {
                return res.status(409).json({
                    success: false,
                    message: "An account with this email already exists",
                });
            }

            const now = new Date();
            const latestOtp = await prisma.otp.findFirst({
                where: { email: { equals: email, mode: "insensitive" }, expiresAt: { gt: now } },
                orderBy: { createdAt: "desc" },
            });

            if (latestOtp) {
                const elapsedMs = now.getTime() - latestOtp.createdAt.getTime();
                const cooldownMs = OTP_RESEND_COOLDOWN_SECONDS * 1000;
                if (elapsedMs < cooldownMs) {
                    const retryAfterSeconds = Math.ceil((cooldownMs - elapsedMs) / 1000);
                    return res.status(429).json({
                        success: false,
                        retryAfterSeconds,
                        message: `Please wait ${retryAfterSeconds}s before requesting another code.`,
                    });
                }
            }

            const otp = generateOtp();
            const emailResult = await sendOtpEmail(email, otp);
            if (!emailResult.ok) {
                return res.status(502).json({
                    success: false,
                    message: "Could not send verification email right now. Please try again.",
                });
            }

            const expiryMinutes = getOtpExpiryMinutes();
            const createdAt = new Date();
            const expiresAt = new Date(createdAt.getTime() + expiryMinutes * 60 * 1000);

            await prisma.$transaction(async (tx) => {
                await tx.otp.deleteMany({
                    where: {
                        OR: [
                            { email: { equals: email, mode: "insensitive" } },
                            { expiresAt: { lt: createdAt } },
                        ],
                    },
                });
                await tx.otp.create({
                    data: {
                        email,
                        code: otp,
                        expiresAt,
                        createdAt,
                    },
                });
            });

            return res.status(200).json({
                success: true,
                message: "OTP sent",
                expiresInSeconds: expiryMinutes * 60,
                resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
            });
        } catch (err) {
            console.error("Failed to send OTP:", err);
            return res.status(500).json({ success: false, message: "Failed to send verification code" });
        }
    };

    const signupErrorResponses = {
        conflict: { httpStatus: 409, message: "An account with this email already exists" },
        expired: { httpStatus: 400, code: "otp_expired", message: "Verification code expired. Please request a new code." },
        too_many_attempts: { httpStatus: 429, code: "otp_attempts_exceeded", message: "Too many incorrect attempts. Please request a new code." },
        invalid: { httpStatus: 400, code: "otp_invalid", message: "Invalid verification code. Please check and try again." },
    } as const;

    type SignupTxResult =
        | { status: keyof typeof signupErrorResponses }
        | { status: "created"; accessToken: string; refreshToken: string };

    const signup = async (req: Request, res: Response): Promise<any> => {
        const email = normalizeEmail(String(req.body?.email || ""));
        const password = String(req.body?.password || "");
        const otp = String(req.body?.otp || "").trim();

        if (!email || !password || !otp) {
            return res.status(400).json({
                success: false,
                message: "All fields are required",
            });
        }

        try {
            const result = await prisma.$transaction(async (tx): Promise<SignupTxResult> => {
                const existingUser = await tx.user.findFirst({
                    where: { email: { equals: email, mode: "insensitive" } },
                    select: { id: true },
                });
                if (existingUser) return { status: "conflict" };

                const otpCheck = await verifyAndConsumeOtp(tx, email, otp);
                if (!otpCheck.ok) return { status: otpCheck.reason };

                const hashedPassword = await bcrypt.hash(password, 10);
                const user = await tx.user.create({
                    data: { name: "User", email, password: hashedPassword },
                });

                const accessToken = generateAccessToken(user.id);
                const refreshToken = generateRefreshToken(user.id);

                await tx.refreshToken.create({
                    data: {
                        token: refreshToken,
                        userId: user.id,
                        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
                    },
                });

                return { status: "created", accessToken, refreshToken };
            });

            if (result.status !== "created") {
                const failure = signupErrorResponses[result.status];
                return res.status(failure.httpStatus).json({
                    success: false,
                    ...("code" in failure ? { code: failure.code } : {}),
                    message: failure.message,
                });
            }

            setRefreshToken(res, result.refreshToken);
            res.setHeader("Cache-Control", "no-store");
            return res.status(201).json({ accessToken: result.accessToken, message: "You are signed in" });
        } catch (err) {
            if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
                return res.status(409).json({
                    success: false,
                    message: "An account with this email already exists",
                });
            }
            console.error("Signup failed:", err);
            return res.status(500).json({ success: false, message: "Signup failed. Please try again." });
        }
    };

    const login = async (req: Request, res: Response): Promise<any> => {
        const email = normalizeEmail(String(req.body?.email || ""));
        const password = String(req.body?.password || "");

        if (!email || !password) {
            return res.status(400).json({
                message: "All fields are required",
            });
        }

        const user = await prisma.user.findFirst({
            where: { email: { equals: email, mode: "insensitive" } },
        });
        if (!user || !user.password) {
            return res.status(401).json({ message: "Invalid credentials" });
        }

        const isMatched = await bcrypt.compare(password, user.password);
        if (!isMatched) {
            return res.status(401).json({ message: "Invalid credentials" });
        }

        const accessToken = generateAccessToken(user.id);
        const refreshToken = generateRefreshToken(user.id);
        const now = new Date();

        await prisma.$transaction(async (tx) => {
            await tx.refreshToken.deleteMany({
                where: { userId: user.id, expiresAt: { lte: now } },
            });
            await tx.refreshToken.create({
                data: {
                    token: refreshToken,
                    userId: user.id,
                    expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
                },
            });
        });

        setRefreshToken(res, refreshToken);
        res.setHeader("Cache-Control", "no-store");
        return res.status(200).json({ accessToken, message: "You are loggedin" });
    };

    const refresh = async (req: Request, res: Response): Promise<any> => {
        const cookieName = process.env.COOKIE_NAME || "refreshToken";
        const token = req.cookies?.[cookieName];
        if (!token) {
            return res.status(401).json({ message: "token not found" });
        }

        try {
            let decoded: { userId?: unknown };
            try {
                decoded = verifyRefreshToken(token) as { userId?: unknown };
            } catch {
                res.clearCookie(cookieName, refreshCookieOptions());
                return res.status(401).json({ message: "Session expired. Please sign in again." });
            }

            if (typeof decoded?.userId !== "string" || !decoded.userId) {
                res.clearCookie(cookieName, refreshCookieOptions());
                return res.status(401).json({ message: "Session expired. Please sign in again." });
            }
            const userId = decoded.userId;

            const result = await prisma.$transaction(async (tx) => {
                const now = new Date();
                const exists = await tx.refreshToken.findUnique({ where: { token } });
                if (!exists) {
                    return { status: "invalid" as const };
                }
                if (exists.expiresAt <= now) {
                    await tx.refreshToken.deleteMany({ where: { id: exists.id } });
                    return { status: "expired" as const };
                }

                const user = await tx.user.findUnique({
                    where: { id: userId },
                    select: { id: true },
                });
                if (!user || exists.userId !== user.id) {
                    await tx.refreshToken.deleteMany({ where: { id: exists.id } });
                    return { status: "invalid" as const };
                }

                // Atomically consume the current refresh token so concurrent requests cannot rotate it twice.
                const consumed = await tx.refreshToken.deleteMany({
                    where: { id: exists.id, token, expiresAt: { gt: now } },
                });
                if (consumed.count !== 1) {
                    return { status: "invalid" as const };
                }

                await tx.refreshToken.deleteMany({
                    where: { userId: user.id, expiresAt: { lte: now } },
                });

                const accessToken = generateAccessToken(user.id);
                const newRefreshToken = generateRefreshToken(user.id);

                await tx.refreshToken.create({
                    data: {
                        token: newRefreshToken,
                        userId: user.id,
                        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
                    },
                });

                return { status: "rotated" as const, accessToken, refreshToken: newRefreshToken };
            });

            if (result.status === "expired") {
                res.clearCookie(cookieName, refreshCookieOptions());
                return res.status(403).json({ message: "Invalid refresh token" });
            }
            if (result.status === "invalid") {
                return res.status(403).json({ message: "Invalid refresh token" });
            }

            setRefreshToken(res, result.refreshToken);
            res.setHeader("Cache-Control", "no-store");
            return res.status(200).json({ accessToken: result.accessToken, message: "token refreshed..." });
        } catch (err) {
            console.error("Refresh token error:", err);
            return res.status(500).json({ message: "Invalid refresh token" });
        }
    };

    const logout = async (req: Request, res: Response): Promise<any> => {
        const cookieName = process.env.COOKIE_NAME || "refreshToken";
        const token = req.cookies?.[cookieName];
        if (token) {
            await prisma.refreshToken.deleteMany({ where: { token } });
        }

        res.clearCookie(cookieName, refreshCookieOptions());
        return res.status(200).json({ message: "Logged out" });
    };

    return { setupOtp, signup, login, refresh, logout };
}

const defaultAuthController = createAuthController();
export const setupOtp = defaultAuthController.setupOtp;
export const signup = defaultAuthController.signup;
export const login = defaultAuthController.login;
export const refresh = defaultAuthController.refresh;
export const logout = defaultAuthController.logout;
