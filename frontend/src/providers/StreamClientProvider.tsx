import { useEffect, useState, type ReactNode } from "react";
import { StreamVideo, StreamVideoClient } from "@stream-io/video-react-sdk";
import { useUserStore } from "@/store/userStore";
import Loader from "@/components/subComponents/Loader";
import ConnectionError from "@/components/subComponents/ConnectionError";
import api from "@/lib/axios";
import { withTimeout } from "@/lib/withTimeout";
import { useNavigate } from "react-router-dom";

export default function StreamVideoProvider({ children }: { children: ReactNode }) {
  const userId = useUserStore((state) => state.user?.id);
  const userName = useUserStore((state) => state.user?.name);
  const [videoClient, setVideoClient] = useState<StreamVideoClient | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const navigate = useNavigate();

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    let client: StreamVideoClient | null = null;
    setVideoClient(null);
    setError(false);

    const connect = async () => {
      try {
        const { data } = await withTimeout(api.post("/api/meeting/token"));
        if (cancelled) return;
        if (typeof data?.apiKey !== "string" || typeof data?.token !== "string") {
          throw new Error("Invalid meeting credentials");
        }

        let initialToken = data.token as string;
        client = new StreamVideoClient(data.apiKey, { maxConnectUserRetries: 1 });
        const connection = client.connectUser(
          { id: userId, name: userName || userId },
          async () => {
            if (initialToken) {
              const token = initialToken;
              initialToken = "";
              return token;
            }
            const refreshed = await api.post("/api/meeting/token");
            return refreshed.data.token;
          }
        );

        await withTimeout(connection);
        if (cancelled) {
          void client.disconnectUser().catch(() => undefined);
          return;
        }
        setVideoClient(client);
      } catch {
        if (!cancelled) setError(true);
        if (client) {
          void client.disconnectUser().catch(() => undefined);
        }
      }
    };

    void connect();

    return () => {
      cancelled = true;
      if (client) {
        void client.disconnectUser().catch(() => undefined);
      }
    };
  }, [userId, userName, attempt]);

  if (error) {
    return (
      <ConnectionError
        message="The meeting service couldn’t connect. Your meeting is still saved."
        onRetry={() => setAttempt((n) => n + 1)}
        onExit={() => navigate("/dashboard/meetings")}
      />
    );
  }
  if (!videoClient) return <Loader />;
  return <StreamVideo client={videoClient}>{children}</StreamVideo>;
}
