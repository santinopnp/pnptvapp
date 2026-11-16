import { type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { LogOut, ChevronLeft } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { RoleBadge } from './RoleBadge';
import { Avatar } from './Avatar';
import { RolePreviewPicker } from './RolePreviewPicker';

interface TopBarProps {
  title?: string;
  back?: string;
  actions?: ReactNode;
}

export function TopBar({ title, back, actions }: TopBarProps) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  return (
    <header
      className="flex items-center justify-between px-4 py-3 border-b sticky top-0 z-40"
      style={{
        background: 'rgba(10,6,12,0.95)',
        backdropFilter: 'blur(20px)',
        borderColor: 'rgba(255,255,255,0.08)',
      }}
    >
      <div className="flex items-center gap-3 min-w-0">
        {back && (
          <button
            onClick={() => navigate(back)}
            aria-label="Go back"
            className="p-2.5 rounded-lg transition-colors hover:bg-white/5 flex-shrink-0 -ml-1"
          >
            <ChevronLeft className="w-5 h-5" style={{ color: '#8888aa' }} />
          </button>
        )}
        {!back && (
          <Link to="/dashboard" className="flex items-center gap-2 flex-shrink-0">
            <div
              className="w-7 h-7 rounded-lg flex items-center justify-center font-bold text-white text-xs"
              style={{ background: 'linear-gradient(135deg, #D4007A, #9333ea)' }}
            >
              P
            </div>
            <span className="font-semibold text-sm hidden sm:block" style={{ color: '#f0f0f5' }}>
              Team Hub
            </span>
          </Link>
        )}
        {title && (
          <h1
            className="text-base font-semibold truncate"
            style={{ color: '#f0f0f5' }}
          >
            {title}
          </h1>
        )}
      </div>

      <div className="flex items-center gap-2 flex-shrink-0">
        {actions}
        {user && (
          <>
            <RolePreviewPicker />
            <RoleBadge role={user.role} size="sm" />
            <Avatar
              src={user.avatar_url}
              name={user.display_name}
              size="sm"
              className="cursor-pointer"
            />
            <button
              onClick={logout}
              aria-label="Sign out"
              className="p-2.5 rounded-lg transition-colors hover:bg-white/5"
            >
              <LogOut className="w-4 h-4" style={{ color: '#8888aa' }} />
            </button>
          </>
        )}
      </div>
    </header>
  );
}
