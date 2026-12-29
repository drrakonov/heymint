import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { PrismaClient } from "@prisma/client";
import { Request, Response } from "express";
import { generateAccessToken, generateRefreshToken } from "../utils/jwt";
import { setRefreshToken } from "./auth.controller";

const defaultPrisma = new PrismaClient();
const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
export const oauthChallengeValid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

export function createOauthController(deps: { prisma?: PrismaClient } = {}) {
    const prisma = deps.prisma ?? defaultPrisma;

    // Store a short-lived, hashed handoff in the existing token table. It is not a JWT.
    const completeGoogleLogin = async (req: Request, res: Response) => {
        const frontend = (process.env.CORS_ORIGIN || "http://localhost:5173").replace(/\/$/, "");
        const challenge = req.query.state;
        if (!oauthChallengeValid(challenge)) {
            res.redirect(`${frontend}/auth/login?error=google`);
            return;
        }
        const now = new Date();
        const code = randomBytes(32).toString("base64url");
        await prisma.$transaction(async (tx) => {
            await tx.refreshToken.deleteMany({
                where: { token: { startsWith: "oauth:" }, expiresAt: { lte: now } },
            });
            await tx.refreshToken.create({ data: {
                token: `oauth:${hash(code)}:${challenge}`,
                userId: (req.user as { id: string }).id,
                expiresAt: new Date(now.getTime() + 120_000),
            }});
        });
        res.setHeader("Cache-Control", "no-store");
        res.redirect(`${frontend}/auth/callback#code=${code}`);
    };

    const exchangeGoogleCode = async (req: Request, res: Response): Promise<any> => {
        const { code, verifier } = req.body;
        if (!oauthChallengeValid(code) || !oauthChallengeValid(verifier)) {
            return res.status(400).json({ message: "Restart Google sign-in." });
        }
        const challenge = hash(verifier);
        const key = `oauth:${hash(code)}:${challenge}`;
        const result = await prisma.$transaction(async tx => {
            const now = new Date();
            const handoff = await tx.refreshToken.findUnique({ where: { token: key } });
            if (!handoff || handoff.expiresAt <= now) return null;
            if (!timingSafeEqual(Buffer.from(handoff.token.split(":")[2]), Buffer.from(challenge))) return null;
            const consumed = await tx.refreshToken.deleteMany({ where: { id: handoff.id, expiresAt: { gt: now } } });
            if (consumed.count !== 1) return null;
            await tx.refreshToken.deleteMany({ where: { userId: handoff.userId, expiresAt: { lte: now } } });
            const refreshToken = generateRefreshToken(handoff.userId);
            await tx.refreshToken.create({ data: { token: refreshToken, userId: handoff.userId, expiresAt: new Date(now.getTime() + 7 * 86400_000) } });
            return { refreshToken, accessToken: generateAccessToken(handoff.userId) };
        });
        if (!result) return res.status(401).json({ message: "Google sign-in expired or was already used. Please restart it." });
        setRefreshToken(res, result.refreshToken);
        res.setHeader("Cache-Control", "no-store");
        return res.json({ accessToken: result.accessToken });
    };

    return { completeGoogleLogin, exchangeGoogleCode };
}

const defaultOauthController = createOauthController();
export const completeGoogleLogin = defaultOauthController.completeGoogleLogin;
export const exchangeGoogleCode = defaultOauthController.exchangeGoogleCode;
