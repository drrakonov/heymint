import { Route, BrowserRouter, Routes, Navigate } from 'react-router-dom'
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { AuthProvider } from './context/AuthContext'
import AuthRedirect from './components/helpers/AuthRedirect'
import ProtectedRoute from './components/helpers/ProtectedRoute'
import PublicOnlyRoute from './components/helpers/PublicOnlyRoute'
import "@stream-io/video-react-sdk/dist/css/styles.css";
import "./App.css";
import AppToaster from './components/ui/AppToaster'
import Loader from './components/subComponents/Loader'
import LandingIntro from './components/landing/LandingIntro'
import StreamVideoProvider from './providers/StreamClientProvider'

const MeetingInsights = lazy(() => import('./components/meeting/MeetingInsights'));
const Auth = lazy(() => import('./components/Auth'));
const Login = lazy(() => import('./components/Login'));
const Signup = lazy(() => import('./components/Signup'));
const Landing = lazy(() => import('./components/Landing'));
const Dashboard = lazy(() => import('./components/dashboard/Dashboard'));
const HeroLayout = lazy(() => import('./components/HeroLayout'));
const Help = lazy(() => import('./components/dashboard/Help'));
const AddMeetingModal = lazy(() => import('./components/dashboard/AddMeetingModal'));
const JoinMeetingModal = lazy(() => import('./components/dashboard/JoinMeetingModal'));
const DashboardLayout = lazy(() => import('./components/dashboard/DashboardLayout'));
const Profile = lazy(() => import('./components/dashboard/Profile'));
const Meetings = lazy(() => import('./components/dashboard/Meetings'));
const Profileupdate = lazy(() => import('./components/subComponents/Profileupdate'));
const MeetingShower = lazy(() => import('./components/meeting/MeetingShower'));
const Errorpage = lazy(() => import('./components/Errorpage'));

function LandingRoute({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const markReady = () => setReady(true);
    window.addEventListener("heymint:landing-ready", markReady, { once: true });
    const frame = window.requestAnimationFrame(() => {
      if (document.querySelector(".lp-shell")) markReady();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("heymint:landing-ready", markReady);
    };
  }, []);

  return (
    <>
      <LandingIntro ready={ready} />
      <Suspense fallback={<div className="min-h-dvh bg-[#090a0b]" aria-hidden="true" />}>
        {children}
      </Suspense>
    </>
  );
}

function App() {

  return (
    <BrowserRouter>
    <AppToaster />
      <AuthProvider>
        <Suspense fallback={<Loader />}>
        <Routes>


          <Route path='/' element={<LandingRoute><HeroLayout /></LandingRoute>}>
            <Route index element={<Landing />} />
          </Route>
          <Route path='*' element={<Errorpage />} />


          <Route path="/auth/callback" element={<AuthRedirect />} />
          <Route path='/auth' element={
            <PublicOnlyRoute>
              <Auth />
            </PublicOnlyRoute>
          }>
            <Route index element={<Navigate to="login" replace />} />
            <Route path='login' element={<Login />} />
            <Route path='signup' element={<Signup />} />
          </Route>

          <Route path='/dashboard' element={
            <ProtectedRoute>
                <DashboardLayout />
            </ProtectedRoute>
          }>
            <Route index element={<Dashboard />} />
            <Route path='profile' element={<Profile />} />
            <Route path='meetings' element={<Meetings />} />
            <Route path='help' element={<Help />} />
            <Route path='addmeeting' element={<AddMeetingModal />} />
            <Route path='joinmeeting' element={<JoinMeetingModal />} />
            <Route path='profile-update' element={<Profileupdate />} />
          </Route>

          <Route path='/meeting/:id' element={<ProtectedRoute><StreamVideoProvider><MeetingShower /></StreamVideoProvider></ProtectedRoute>} />
          <Route path='/meeting/:id/insights' element={<ProtectedRoute><MeetingInsights /></ProtectedRoute>} />

        </Routes>
        </Suspense>
      </AuthProvider>
    </BrowserRouter>
  );
}

export default App
