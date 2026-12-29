import { useAuth } from "@/context/AuthContext";
import { getSafeRedirectPath } from "@/lib/authToken";
import { Navigate, useLocation } from "react-router-dom";
import Loader from "../subComponents/Loader";
import ConnectionError from "../subComponents/ConnectionError";

export default function PublicOnlyRoute({ children }: { children: React.ReactNode }) {
  const { accessToken, user, isInitializing, isLoading, error, retry, logout } = useAuth();
  const location = useLocation();

  if (isInitializing || (accessToken && (isLoading || (!user && !error)))) {
    return <Loader />;
  }

  if (accessToken && user) {
    const destination = getSafeRedirectPath(location.state?.from);
    return <Navigate to={destination} replace />;
  }

  if (accessToken && error) {
    return <ConnectionError message={error} onRetry={retry} onExit={() => void logout()} />;
  }

  return <>{children}</>;
}
