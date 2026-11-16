import { type ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import type { TeamRole } from '../lib/types';
import { Loader2, WifiOff } from 'lucide-react';

interface RoleGuardProps {
  children: ReactNode;
  allowedRoles?: TeamRole[];
}

export function RoleGuard({ children, allowedRoles }: RoleGuardProps) {
  const { user, loading, error, refetch } = useAuth();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ backgroundColor: '#0a0a0f' }}>
        <Loader2 className="w-8 h-8 animate-spin" style={{ color: '#D4007A' }} />
      </div>
    );
  }

  // P2-15: fetch_error means network/server issue — not logged out. Show retry, not login.
  if (error === 'fetch_error') {
    return (
      <div
        className="min-h-screen flex flex-col items-center justify-center gap-4 px-4"
        style={{ backgroundColor: '#0a0a0f' }}
      >
        <div
          className="w-14 h-14 rounded-2xl flex items-center justify-center"
          style={{ backgroundColor: 'rgba(225,29,72,0.12)' }}
        >
          <WifiOff className="w-7 h-7" style={{ color: '#e11d48' }} />
        </div>
        <div className="text-center">
          <h2 className="text-base font-semibold text-white mb-1">Connection error</h2>
          <p className="text-sm" style={{ color: '#8888aa' }}>
            Could not reach the server. Check your connection and try again.
          </p>
        </div>
        <button
          onClick={refetch}
          className="px-5 py-2.5 rounded-xl text-sm font-medium transition-all hover:opacity-90"
          style={{
            background: 'linear-gradient(135deg, #D4007A, #9333ea)',
            color: 'white',
          }}
        >
          Tap to retry
        </button>
      </div>
    );
  }

  if (!user || error === 'no_team_role') {
    return <Navigate to="/login" replace />;
  }

  if (allowedRoles && !allowedRoles.includes(user.role)) {
    return <Navigate to="/dashboard" replace />;
  }

  return <>{children}</>;
}
