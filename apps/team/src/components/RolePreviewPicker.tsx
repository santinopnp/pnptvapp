import { useState, useRef, useEffect } from 'react';
import { Eye, Check } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { ALL_ROLES, getRoleConfig } from '../lib/roles';
import type { TeamRole } from '../lib/types';

export function RolePreviewPicker() {
  const { realUser, previewRole, setPreviewRole } = useAuth();
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', onClick);
    return () => window.removeEventListener('mousedown', onClick);
  }, [open]);

  if (!realUser || realUser.role !== 'admin') return null;

  const active = previewRole;
  const activeCfg = active ? getRoleConfig(active) : null;

  return (
    <div ref={wrapperRef} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors"
        style={{
          background: active ? `${activeCfg!.color}1a` : 'rgba(255,255,255,0.05)',
          border: `1px solid ${active ? activeCfg!.color + '55' : 'rgba(255,255,255,0.1)'}`,
          color: active ? activeCfg!.color : '#8888aa',
        }}
        aria-label="Preview as role"
        title={active ? `Previewing as ${activeCfg!.label}` : 'View as role'}
      >
        <Eye className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">
          {active ? `as ${activeCfg!.label}` : 'View as'}
        </span>
      </button>

      {open && (
        <div
          className="absolute right-0 top-full mt-2 w-52 rounded-xl overflow-hidden z-50"
          style={{
            background: 'rgba(15,10,20,0.98)',
            backdropFilter: 'blur(20px)',
            border: '1px solid rgba(255,255,255,0.1)',
            boxShadow: '0 12px 32px rgba(0,0,0,0.5)',
          }}
        >
          <div
            className="px-3 py-2 text-[10px] font-semibold uppercase tracking-widest"
            style={{ color: '#55557a', borderBottom: '1px solid rgba(255,255,255,0.06)' }}
          >
            Preview as
          </div>

          <button
            onClick={() => { setPreviewRole(null); setOpen(false); }}
            className="w-full flex items-center justify-between px-3 py-2 text-sm transition-colors hover:bg-white/5"
            style={{ color: active ? '#8888aa' : '#f0f0f5' }}
          >
            <span>My real role (Admin)</span>
            {!active && <Check className="w-3.5 h-3.5" style={{ color: '#D4007A' }} />}
          </button>

          <div style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }} />

          {ALL_ROLES.map((r: TeamRole) => {
            const cfg = getRoleConfig(r);
            const isActive = active === r;
            return (
              <button
                key={r}
                onClick={() => { setPreviewRole(r); setOpen(false); }}
                className="w-full flex items-center justify-between px-3 py-2 text-sm transition-colors hover:bg-white/5"
                style={{ color: isActive ? cfg.color : '#e0e0ea' }}
              >
                <span className="flex items-center gap-2">
                  <span className="text-base">{cfg.icon}</span>
                  <span>{cfg.label}</span>
                </span>
                {isActive && <Check className="w-3.5 h-3.5" style={{ color: cfg.color }} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
