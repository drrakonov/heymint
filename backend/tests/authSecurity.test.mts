import "dotenv/config";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import cookieParser from "cookie-parser";
import expressAsyncHandler from "express-async-handler";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";

process.env.JWT_ACCESS_SECRET ||= "test-access-secret-12345";
process.env.JWT_REFRESH_SECRET ||= "test-refresh-secret-12345";
process.env.GOOGLE_CLIENT_ID ||= "test-google-client-id";
process.env.GOOGLE_CLIENT_SECRET ||= "test-google-client-secret";
process.env.CORS_ORIGIN ||= "http://localhost:5173";

const { createAuthController } = await import("../dist/controllers/auth.controller.js");
const { createOauthController } = await import("../dist/controllers/oauth.controller.js");
const { createRequireTrustedOrigin } = await import("../dist/routes/auth.routes.js");
const { generateRefreshToken, verifyRefreshToken } = await import("../dist/utils/jwt.js");

type UserRow = {
  id: string;
  name: string;
  email: string;
  password: string | null;
  provider: "local" | "google";
};

type RefreshTokenRow = {
  id: string;
  token: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
};

function createAuthPrisma() {
  const users = new Map<string, UserRow>();
  const refreshTokens = new Map<string, RefreshTokenRow>();

  const tx: any = {
    user: {
      findFirst: async ({ where }: any) => {
        const needle = where?.email?.equals?.toLowerCase?.();
        for (const u of users.values()) {
          if (needle && u.email.toLowerCase() === needle) return { ...u };
        }
        return null;
      },
      findUnique: async ({ where }: any) => {
        if (where?.id) {
          const u = users.get(where.id);
          return u ? { ...u } : null;
        }
        return null;
      },
    },
    refreshToken: {
      findUnique: async ({ where }: any) => {
        const row = refreshTokens.get(where.token);
        return row ? { ...row } : null;
      },
      create: async ({ data }: any) => {
        const row: RefreshTokenRow = {
          id: crypto.randomUUID(),
          token: data.token,
          userId: data.userId,
          createdAt: new Date(),
          expiresAt: data.expiresAt,
        };
        refreshTokens.set(row.token, row);
        return { ...row };
      },
      deleteMany: async ({ where }: any) => {
        let count = 0;
        for (const [tokenKey, row] of refreshTokens.entries()) {
          if (where?.id && row.id !== where.id) continue;
          if (where?.token && typeof where.token === "string" && row.token !== where.token) continue;
          if (typeof where?.token === "object" && where.token?.startsWith && !row.token.startsWith(where.token.startsWith)) continue;
          if (where?.userId && row.userId !== where.userId) continue;
          if (where?.expiresAt?.gt && !(row.expiresAt > where.expiresAt.gt)) continue;
          if (where?.expiresAt?.lte && !(row.expiresAt <= where.expiresAt.lte)) continue;
          refreshTokens.delete(tokenKey);
          count++;
        }
        return { count };
      },
    },
    $transaction: async (fn: (client: any) => Promise<any>) => fn(tx),
  };

  return { prisma: tx, users, refreshTokens };
}

function extractCookieValue(setCookieHeaders: string[], name = "refreshToken"): string | null {
  for (const header of setCookieHeaders) {
    if (header.startsWith(`${name}=`)) {
      return header.slice(name.length + 1).split(";")[0];
    }
  }
  return null;
}

test("createRequireTrustedOrigin enforces trusted Origin and Referer headers", async () => {
  const app = express();
  app.post("/guarded", createRequireTrustedOrigin("https://app.heymint.example/"), (_req, res) => {
    res.json({ ok: true });
  });

  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    assert.equal(
      (await fetch(`${baseUrl}/guarded`, { method: "POST", headers: { Origin: "https://app.heymint.example" } })).status,
      200
    );
    assert.equal(
      (await fetch(`${baseUrl}/guarded`, { method: "POST", headers: { Origin: "https://evil.example" } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/guarded`, { method: "POST", headers: { Referer: "https://app.heymint.example/dashboard" } })).status,
      200
    );
    assert.equal(
      (await fetch(`${baseUrl}/guarded`, { method: "POST", headers: { Referer: "https://evil.example/attack" } })).status,
      403
    );
    assert.equal((await fetch(`${baseUrl}/guarded`, { method: "POST" })).status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("auth refresh rotates tokens atomically, rejects concurrent reuse cleanly, and prunes expired tokens", async () => {
  const { prisma, users, refreshTokens } = createAuthPrisma();
  const passwordHash = await bcrypt.hash("secret123", 10);
  users.set("user-1", {
    id: "user-1",
    name: "Alice",
    email: "alice@example.com",
    password: passwordHash,
    provider: "local",
  });

  // Seed an expired refresh token for user-1 to verify pruning.
  const staleToken = generateRefreshToken("user-1");
  refreshTokens.set(staleToken, {
    id: "stale-id",
    token: staleToken,
    userId: "user-1",
    createdAt: new Date(Date.now() - 8 * 86400_000),
    expiresAt: new Date(Date.now() - 60_000),
  });

  const controller = createAuthController({ prisma });
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.post("/api/auth/login", expressAsyncHandler(controller.login));
  app.post("/api/auth/refresh", createRequireTrustedOrigin("http://localhost:5173"), expressAsyncHandler(controller.refresh));
  app.post("/api/auth/logout", createRequireTrustedOrigin("http://localhost:5173"), expressAsyncHandler(controller.logout));

  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "Alice@Example.com", password: "secret123" }),
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.headers.get("cache-control"), "no-store");
    const loginBody = (await loginRes.json()) as { accessToken: string };
    assert.ok(loginBody.accessToken);
    const decodedAccess = jwt.verify(loginBody.accessToken, process.env.JWT_ACCESS_SECRET!) as { userId: string };
    assert.equal(decodedAccess.userId, "user-1");

    assert.equal(refreshTokens.has(staleToken), false);
    const cookie1 = extractCookieValue(loginRes.headers.getSetCookie());
    assert.ok(cookie1);
    assert.equal((verifyRefreshToken(cookie1) as { userId: string }).userId, "user-1");

    // Concurrent refresh calls with the same token: exactly one succeeds (200), the other rejects cleanly (403, never 500).
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/auth/refresh`, {
        method: "POST",
        headers: { Origin: "http://localhost:5173", Cookie: `refreshToken=${cookie1}` },
      }),
      fetch(`${baseUrl}/api/auth/refresh`, {
        method: "POST",
        headers: { Origin: "http://localhost:5173", Cookie: `refreshToken=${cookie1}` },
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 403]);

    const winner = r1.status === 200 ? r1 : r2;
    const loser = r1.status === 200 ? r2 : r1;
    const cookie2 = extractCookieValue(winner.headers.getSetCookie());
    assert.ok(cookie2 && cookie2 !== cookie1);
    assert.equal(refreshTokens.has(cookie1), false);
    assert.equal(refreshTokens.has(cookie2), true);
    // Loser must not clear the newly rotated cookie.
    assert.equal(loser.headers.getSetCookie().length, 0);

    // Expired DB token returns 403 and clears the cookie.
    const expiredCookie = generateRefreshToken("user-1");
    refreshTokens.set(expiredCookie, {
      id: "exp-id",
      token: expiredCookie,
      userId: "user-1",
      createdAt: new Date(Date.now() - 8 * 86400_000),
      expiresAt: new Date(Date.now() - 1000),
    });
    const expRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: "POST",
      headers: { Origin: "http://localhost:5173", Cookie: `refreshToken=${expiredCookie}` },
    });
    assert.equal(expRes.status, 403);
    assert.equal(refreshTokens.has(expiredCookie), false);
    assert.equal(extractCookieValue(expRes.headers.getSetCookie()), "");

    // Logout revokes cookie2 and clears cookie.
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { Origin: "http://localhost:5173", Cookie: `refreshToken=${cookie2}` },
    });
    assert.equal(logoutRes.status, 200);
    assert.equal(refreshTokens.has(cookie2), false);
    assert.equal(extractCookieValue(logoutRes.headers.getSetCookie()), "");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Google OAuth PKCE handoff is single-use and rejects mismatched verifiers", async () => {
  const { prisma, refreshTokens } = createAuthPrisma();
  const oauth = createOauthController({ prisma });

  const verifierBytes = crypto.randomBytes(32);
  const verifier = verifierBytes.toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const wrongVerifier = crypto.randomBytes(32).toString("base64url");

  const app = express();
  app.use(express.json());
  app.get("/api/auth/google/callback", (req, res, next) => {
    (req as any).user = { id: "google-user-1" };
    next();
  }, expressAsyncHandler(oauth.completeGoogleLogin));
  app.post("/api/auth/google/exchange", createRequireTrustedOrigin("http://localhost:5173"), expressAsyncHandler(oauth.exchangeGoogleCode));

  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    // Invalid state redirects to /auth/login?error=google
    const badCb = await fetch(`${baseUrl}/api/auth/google/callback?state=invalid`, { redirect: "manual" });
    assert.equal(badCb.status, 302);
    assert.equal(badCb.headers.get("location"), "http://localhost:5173/auth/login?error=google");

    // Valid state redirects to /auth/callback#code=...
    const goodCb = await fetch(`${baseUrl}/api/auth/google/callback?state=${challenge}`, { redirect: "manual" });
    assert.equal(goodCb.status, 302);
    const location = goodCb.headers.get("location")!;
    assert.ok(location.startsWith("http://localhost:5173/auth/callback#code="));
    const code = location.split("#code=")[1];

    // Wrong verifier fails with 401 and does not consume handoff
    const wrongRes = await fetch(`${baseUrl}/api/auth/google/exchange`, {
      method: "POST",
      headers: { Origin: "http://localhost:5173", "Content-Type": "application/json" },
      body: JSON.stringify({ code, verifier: wrongVerifier }),
    });
    assert.equal(wrongRes.status, 401);

    // Valid verifier succeeds once
    const okRes = await fetch(`${baseUrl}/api/auth/google/exchange`, {
      method: "POST",
      headers: { Origin: "http://localhost:5173", "Content-Type": "application/json" },
      body: JSON.stringify({ code, verifier }),
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { accessToken: string };
    assert.ok(okBody.accessToken);
    assert.ok(extractCookieValue(okRes.headers.getSetCookie()));
    assert.equal(refreshTokens.size, 1);

    // Replay of the same code fails with 401
    const replayRes = await fetch(`${baseUrl}/api/auth/google/exchange`, {
      method: "POST",
      headers: { Origin: "http://localhost:5173", "Content-Type": "application/json" },
      body: JSON.stringify({ code, verifier }),
    });
    assert.equal(replayRes.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
