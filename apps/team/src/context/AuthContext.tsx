import {
  createContext,
  useContext,
  useEffect,
  useState,
  useMemo,
  useCallback,
  type ReactNode,
} from 'react';
import { team, ApiError } from '../lib/api';
import type { TeamMember, TeamRole } from '../lib/types';

interface AuthState {
  user: TeamMember | null;              // user with (preview-shadowed) role — for UI theming
  realUser: TeamMember | null;          // untouched user — use for permission checks
  previewRole: TeamRole | null;         // admin-only override; null = no override
  setPreviewRole: (role: TeamRole | null) => void;
  loading: boolean;
  error: string | null;
  refetch: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);
const PREVIEW_KEY = 'pnptv_team_preview_role';

export function AuthProvider({ children }: { children: ReactNode }) {
  const [realUser, setRealUser] = useState<TeamMember | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [previewRole, setPreviewRoleState] = useState<TeamRole | null>(() => {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(PREVIEW_KEY) : null;
    return (saved as TeamRole) || null;
  });

  const setPreviewRole = useCallback((role: TeamRole | null) => {
    setPreviewRoleState(role);
    if (role) localStorage.setItem(PREVIEW_KEY, role);
    else localStorage.removeItem(PREVIEW_KEY);
  }, []);

  const fetchMe = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const me = await team.me();
      setRealUser(me);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setRealUser(null);
      } else if (err instanceof ApiError && err.status === 403) {
        setRealUser(null);
        setError('no_team_role');
      } else {
        setRealUser(null);
        setError('fetch_error');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await fetch('/api/webapp/auth/logout', {
        method: 'POST',
        credentials: 'include',
      });
    } catch {
      // ignore
    }
    setRealUser(null);
    setPreviewRole(null);
  }, [setPreviewRole]);

  useEffect(() => {
    fetchMe();
  }, [fetchMe]);

  // Only admins can preview other roles; clear preview if real user is not admin
  useEffect(() => {
    if (realUser && realUser.role !== 'admin' && previewRole) {
      setPreviewRole(null);
    }
  }, [realUser, previewRole, setPreviewRole]);

  const user = useMemo<TeamMember | null>(() => {
    if (!realUser) return null;
    if (previewRole && realUser.role === 'admin') {
      return { ...realUser, role: previewRole };
    }
    return realUser;
  }, [realUser, previewRole]);

  return (
    <AuthContext.Provider
      value={{ user, realUser, previewRole, setPreviewRole, loading, error, refetch: fetchMe, logout }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
