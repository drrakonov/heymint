import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGoogleOAuthUrl,
  getSafeRedirectPath,
  isAccessTokenExpired,
  parseAccessToken,
} from "../src/lib/authToken.ts";

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature`;
}

test("parseAccessToken validates structure and required userId claim", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const valid = makeJwt({ userId: "user-123", exp: nowSec + 900 });
  assert.deepEqual(parseAccessToken(valid), { userId: "user-123", exp: nowSec + 900 });

  assert.equal(parseAccessToken(null), null);
  assert.equal(parseAccessToken(""), null);
  assert.equal(parseAccessToken("not-a-jwt"), null);
  assert.equal(parseAccessToken(makeJwt({ exp: nowSec + 900 })), null);
  assert.equal(parseAccessToken(makeJwt({ userId: "  ", exp: nowSec + 900 })), null);
  assert.equal(parseAccessToken(makeJwt({ userId: "user-123", exp: "invalid" })), null);
});

test("isAccessTokenExpired detects expired, near-expiry, and malformed tokens", () => {
  const nowMs = 1_700_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  const fresh = makeJwt({ userId: "u1", exp: nowSec + 300 });
  const withinSkew = makeJwt({ userId: "u1", exp: nowSec + 15 });
  const expired = makeJwt({ userId: "u1", exp: nowSec - 10 });
  const noExp = makeJwt({ userId: "u1" });

  assert.equal(isAccessTokenExpired(fresh, nowMs, 30), false);
  assert.equal(isAccessTokenExpired(withinSkew, nowMs, 30), true);
  assert.equal(isAccessTokenExpired(expired, nowMs, 30), true);
  assert.equal(isAccessTokenExpired(noExp, nowMs, 30), true);
  assert.equal(isAccessTokenExpired("malformed", nowMs, 30), true);
});

test("getSafeRedirectPath prevents open redirects and auth-route loops", () => {
  assert.equal(getSafeRedirectPath("/dashboard"), "/dashboard");
  assert.equal(getSafeRedirectPath("/dashboard/meetings?tab=past"), "/dashboard/meetings?tab=past");
  assert.equal(getSafeRedirectPath("/meeting/abc-123"), "/meeting/abc-123");

  assert.equal(getSafeRedirectPath("https://evil.example/steal"), "/dashboard");
  assert.equal(getSafeRedirectPath("//evil.example"), "/dashboard");
  assert.equal(getSafeRedirectPath("/\\evil.example"), "/dashboard");
  assert.equal(getSafeRedirectPath("/auth"), "/dashboard");
  assert.equal(getSafeRedirectPath("/auth/login"), "/dashboard");
  assert.equal(getSafeRedirectPath("/auth/signup"), "/dashboard");
  assert.equal(getSafeRedirectPath(undefined), "/dashboard");
});

test("buildGoogleOAuthUrl handles configured and unset VITE_BACKEND_URL", () => {
  assert.equal(
    buildGoogleOAuthUrl("https://backend-heymint.drakonov.lol/", "abc123"),
    "https://backend-heymint.drakonov.lol/api/auth/google?challenge=abc123"
  );
  assert.equal(
    buildGoogleOAuthUrl(undefined, "abc123"),
    "/api/auth/google?challenge=abc123"
  );
  assert.equal(
    buildGoogleOAuthUrl("", "abc123"),
    "/api/auth/google?challenge=abc123"
  );
});
