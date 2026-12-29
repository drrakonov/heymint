import axios from "axios";
import { useAuthStore } from "@/store/authStore";
import { isAccessTokenExpired, parseAccessToken } from "@/lib/authToken";
import { broadcastAuthEvent, withRefreshLock } from "@/lib/authSync";

const options = { baseURL: "/", withCredentials: true, timeout: 15_000 };
const api = axios.create(options);
// Refresh must never pass through the interceptor that waits for refresh.
const sessionApi = axios.create(options);
let refreshPromise: Promise<string> | null = null;

const AUTH_EXCLUDED_PATTERN = /\/auth\/(login|signup|refresh|logout|send-otp|google)/;

export function refreshAccessToken(): Promise<string> {
  if (!refreshPromise) {
    const previousToken = useAuthStore.getState().accessToken;
    refreshPromise = withRefreshLock(async () => {
      // Allow any queued BroadcastChannel message from a preceding lock holder to flush.
      if (typeof BroadcastChannel !== "undefined") {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      const currentToken = useAuthStore.getState().accessToken;
      if (currentToken && currentToken !== previousToken && !isAccessTokenExpired(currentToken)) {
        return currentToken;
      }

      try {
        const { data } = await sessionApi.post("/api/auth/refresh");
        if (typeof data?.accessToken !== "string" || !parseAccessToken(data.accessToken)) {
          throw new Error("Invalid session response");
        }

        const tokenAfterRequest = useAuthStore.getState().accessToken;
        if (previousToken !== null && tokenAfterRequest === null) {
          throw new Error("Session changed");
        }
        if (tokenAfterRequest && tokenAfterRequest !== previousToken && !isAccessTokenExpired(tokenAfterRequest)) {
          return tokenAfterRequest;
        }

        useAuthStore.getState().setAccessToken(data.accessToken);
        broadcastAuthEvent({ type: "TOKEN_UPDATED", accessToken: data.accessToken });
        return data.accessToken as string;
      } catch (error: unknown) {
        if (
          axios.isAxiosError(error) &&
          [401, 403].includes(error.response?.status ?? 0) &&
          useAuthStore.getState().accessToken === previousToken
        ) {
          useAuthStore.getState().setAccessToken(null);
          if (previousToken !== null) {
            broadcastAuthEvent({ type: "LOGOUT" });
          }
        }
        throw error;
      }
    }).finally(() => {
      refreshPromise = null;
    });
  }
  return refreshPromise;
}

api.interceptors.request.use(async (config) => {
  const excluded = AUTH_EXCLUDED_PATTERN.test(config.url ?? "");
  let token = useAuthStore.getState().accessToken;

  if (!excluded && token && isAccessTokenExpired(token)) {
    token = await refreshAccessToken();
  }

  token = useAuthStore.getState().accessToken;
  if (token) config.headers.set("Authorization", `Bearer ${token}`);
  else config.headers.delete("Authorization");
  return config;
});

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const request = error.config;
    // A wrong login or meeting password is not an expired session.
    const excluded = AUTH_EXCLUDED_PATTERN.test(request?.url ?? "");
    if (!request || excluded || error.response?.status !== 401 || request._retry) throw error;
    request._retry = true;
    const currentToken = useAuthStore.getState().accessToken;
    if (!currentToken) throw error;
    // A concurrent request may already have refreshed the rejected token.
    if (request.headers.Authorization === `Bearer ${currentToken}`) await refreshAccessToken();
    return api(request);
  }
);

export default api;
