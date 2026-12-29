import { jwtDecode } from "jwt-decode";

export interface DecodedAccessToken {
  userId: string;
  exp?: number;
}

export function parseAccessToken(token: string | null | undefined): DecodedAccessToken | null {
  if (typeof token !== "string" || !token.trim()) return null;
  try {
    const decoded = jwtDecode<{ userId?: unknown; exp?: unknown }>(token);
    if (typeof decoded?.userId !== "string" || !decoded.userId.trim()) return null;
    if (decoded.exp !== undefined && typeof decoded.exp !== "number") return null;
    return { userId: decoded.userId, exp: decoded.exp };
  } catch {
    return null;
  }
}

export function isAccessTokenExpired(
  token: string | null | undefined,
  nowMs = Date.now(),
  skewSeconds = 30
): boolean {
  const parsed = parseAccessToken(token);
  if (!parsed || typeof parsed.exp !== "number") return true;
  return nowMs >= (parsed.exp - skewSeconds) * 1000;
}

export function getSafeRedirectPath(from: unknown, fallback = "/dashboard"): string {
  if (typeof from !== "string") return fallback;
  const trimmed = from.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return fallback;
  }
  if (trimmed === "/auth" || trimmed.startsWith("/auth/") || trimmed.startsWith("/auth?")) {
    return fallback;
  }
  return trimmed;
}

export function buildGoogleOAuthUrl(backendUrl: string | undefined, challenge: string): string {
  const base = (backendUrl ?? "").trim().replace(/\/$/, "");
  return `${base}/api/auth/google?challenge=${encodeURIComponent(challenge)}`;
}
