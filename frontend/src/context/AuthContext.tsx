/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import axios from "axios";
import api, { refreshAccessToken } from "../lib/axios";
import { getApiErrorMessage } from "@/lib/feedback";
import { useAuthStore } from "@/store/authStore";
import { useUserStore, type User } from "@/store/userStore";
import { buildGoogleOAuthUrl, getSafeRedirectPath, isAccessTokenExpired, parseAccessToken } from "@/lib/authToken";
import { broadcastAuthEvent, subscribeAuthEvents } from "@/lib/authSync";
import toast from "react-hot-toast";

type AuthContextType = {
  accessToken: string | null;
  user: User;
  isInitializing: boolean;
  isLoading: boolean;
  error: string | null;
  retry: () => void;
  signup: (email: string, password: string, otp: string) => Promise<boolean>;
  login: (email: string, password: string) => Promise<boolean>;
  logout: () => Promise<void>;
  handleGoogleAuth: (redirectTo?: string) => Promise<void>;
  setAccessToken: (token: string | null) => void;
};

const AuthContext = createContext<AuthContextType | undefined>(undefined);

function isUnauthenticatedSessionError(err: unknown): boolean {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    return status === 401 || status === 403;
  }
  return err instanceof Error && err.message === "Invalid session response";
}

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const accessToken = useAuthStore((state) => state.accessToken);
  const setAccessToken = useAuthStore((state) => state.setAccessToken);
  const { user, clearUser, setUser } = useUserStore();

  const decodedSession = parseAccessToken(accessToken);
  const hasUsableToken = Boolean(decodedSession && !isAccessTokenExpired(accessToken));
  const sessionId = hasUsableToken ? decodedSession!.userId : null;

  const [isInitializing, setIsInitializing] = useState(!hasUsableToken);
  const [isLoading, setIsLoading] = useState(hasUsableToken);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  useEffect(() => {
    return subscribeAuthEvents((event) => {
      if (event.type === "TOKEN_UPDATED") {
        setAccessToken(event.accessToken);
        setError(null);
        setIsInitializing(false);
      } else if (event.type === "LOGOUT") {
        setAccessToken(null);
        clearUser();
        setError(null);
        setIsInitializing(false);
        setIsLoading(false);
      }
    });
  }, [setAccessToken, clearUser]);

  // Bootstrap or refresh the session via the HttpOnly refresh cookie when no valid access token is in memory.
  useEffect(() => {
    if (hasUsableToken) {
      setIsInitializing(false);
      return;
    }

    let cancelled = false;
    setIsInitializing(true);
    setError(null);

    void refreshAccessToken()
      .then(() => {
        if (!cancelled) setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (isUnauthenticatedSessionError(err)) {
          setAccessToken(null);
          clearUser();
          setError(null);
        } else {
          setError("We couldn’t load your account. Check your connection and try again.");
        }
      })
      .finally(() => {
        if (!cancelled) setIsInitializing(false);
      });

    return () => {
      cancelled = true;
    };
  }, [hasUsableToken, attempt, setAccessToken, clearUser]);

  // Load user profile independently of GetStream availability.
  useEffect(() => {
    if (!sessionId) {
      if (!accessToken) clearUser();
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setError(null);

    api
      .get("/api/user/me")
      .then((profile) => {
        if (!cancelled) setUser(profile.data);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (isUnauthenticatedSessionError(err)) {
          setAccessToken(null);
          clearUser();
          setError(null);
        } else {
          setError("We couldn’t load your account. Check your connection and try again.");
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [sessionId, accessToken, attempt, clearUser, setUser, setAccessToken]);

  const signup = async (email: string, password: string, otp: string) => {
    const normalizedEmail = email.trim().toLowerCase();
    const cleanOtp = otp.trim();
    if (!normalizedEmail || !password || !cleanOtp) {
      toast.error("Enter your email, password, and verification code.");
      return false;
    }

    try {
      const res = await api.post("/api/auth/signup", {
        email: normalizedEmail,
        password,
        otp: cleanOtp,
      });
      const { accessToken: nextToken } = res.data;
      setAccessToken(nextToken);
      setError(null);
      if (nextToken) broadcastAuthEvent({ type: "TOKEN_UPDATED", accessToken: nextToken });
      return true;
    } catch (err) {
      console.error(err);
      toast.error(getApiErrorMessage(err, "Could not complete sign-up. Please try again."));
      return false;
    }
  };

  const login = async (email: string, password: string) => {
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail || !password) {
      toast.error("Enter both your email and password.");
      return false;
    }

    try {
      const res = await api.post("/api/auth/login", { email: normalizedEmail, password });
      const { accessToken: nextToken } = res.data;
      setAccessToken(nextToken);
      setError(null);
      if (nextToken) broadcastAuthEvent({ type: "TOKEN_UPDATED", accessToken: nextToken });
      return true;
    } catch (err) {
      console.error(err);
      if (axios.isAxiosError(err) && err.response?.status === 401) {
        toast.error("Incorrect email or password. New here? Create an account or use Google.");
      } else {
        toast.error(getApiErrorMessage(err, "Could not sign in. Please try again."));
      }
      return false;
    }
  };

  const handleGoogleAuth = async (redirectTo?: string) => {
    try {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const encode = (value: Uint8Array) =>
        btoa(String.fromCharCode(...value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const verifier = encode(bytes);
      sessionStorage.setItem("googleVerifier", verifier);
      if (redirectTo) {
        sessionStorage.setItem("googleRedirectTo", getSafeRedirectPath(redirectTo));
      } else {
        sessionStorage.removeItem("googleRedirectTo");
      }
      const challenge = encode(
        new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
      );
      window.location.href = buildGoogleOAuthUrl(import.meta.env.VITE_BACKEND_URL, challenge);
    } catch (err) {
      console.error(err);
      toast.error("Could not start Google sign-in. Please try again.");
    }
  };

  const logout = async () => {
    try {
      await api.post("/api/auth/logout");
    } catch (err) {
      console.error("Logout error", err);
    } finally {
      setAccessToken(null);
      clearUser();
      setError(null);
      broadcastAuthEvent({ type: "LOGOUT" });
    }
  };

  return (
    <AuthContext.Provider
      value={{
        accessToken,
        isInitializing,
        isLoading,
        error,
        retry,
        signup,
        user,
        logout,
        login,
        handleGoogleAuth,
        setAccessToken,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used within an AuthProvider");
  return context;
};
