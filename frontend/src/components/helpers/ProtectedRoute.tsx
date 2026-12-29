import { useAuth } from "@/context/AuthContext";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import Loader from "../subComponents/Loader";
import ConnectionError from "../subComponents/ConnectionError";

const ProtectedRoute = ({ children }: { children: React.ReactNode }) => {
  const { accessToken, user, isInitializing, isLoading, error, retry } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  if (isInitializing || isLoading || (accessToken && !user && !error)) {
    return <Loader />;
  }

  if (error) {
    return (
      <ConnectionError
        message={error}
        onRetry={retry}
        onExit={() => navigate("/", { replace: true })}
      />
    );
  }

  if (!accessToken || !user) {
    const from = `${location.pathname}${location.search}${location.hash}`;
    return <Navigate to="/auth/login" state={{ from }} replace />;
  }

  return <>{children}</>;
};

export default ProtectedRoute;
