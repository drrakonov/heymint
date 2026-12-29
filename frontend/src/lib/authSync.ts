export type AuthSyncEvent =
  | { type: "TOKEN_UPDATED"; accessToken: string }
  | { type: "LOGOUT" };

const CHANNEL_NAME = "heymint:auth";
const LOCK_NAME = "heymint:auth-refresh";

let channel: BroadcastChannel | null = null;

function getChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  if (!channel) {
    channel = new BroadcastChannel(CHANNEL_NAME);
  }
  return channel;
}

export function broadcastAuthEvent(event: AuthSyncEvent): void {
  try {
    getChannel()?.postMessage(event);
  } catch {
    // Ignore broadcast failures if channel is unavailable or closing.
  }
}

export function subscribeAuthEvents(listener: (event: AuthSyncEvent) => void): () => void {
  const ch = getChannel();
  if (!ch) return () => {};
  const handler = (message: MessageEvent<AuthSyncEvent>) => {
    if (message.data && typeof message.data.type === "string") {
      listener(message.data);
    }
  };
  ch.addEventListener("message", handler);
  return () => ch.removeEventListener("message", handler);
}

export async function withRefreshLock<T>(task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks?.request) {
    return navigator.locks.request(LOCK_NAME, task);
  }
  return task();
}
