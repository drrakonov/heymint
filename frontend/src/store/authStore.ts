import { create } from "zustand";
import { parseAccessToken } from "@/lib/authToken";

// Purge any legacy persisted access token from localStorage; access tokens stay in memory only.
try {
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem("accessToken");
  }
} catch {
  // Ignore storage access errors in restricted environments.
}

interface AuthState {
  accessToken: string | null;
  setAccessToken: (token: string | null) => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  accessToken: null,
  setAccessToken: (token) => {
    const validToken = token && parseAccessToken(token) ? token : null;
    set({ accessToken: validToken });
  },
}));
