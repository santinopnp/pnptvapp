import { useState, useEffect } from 'react';
import { CheckCircle, XCircle, Clock, Loader2, FileText } from 'lucide-react';
import { approvals } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { getRoleConfig } from '../lib/roles';
import { TopBar } from '../components/TopBar';
import { RoleBadge } from '../components/RoleBadge';
import { Avatar } from '../components/Avatar';
import type { Approval } from '../lib/types';

const TYPE_LABELS: Record<Approval['type'], { label: string; color: string }> = {
  post: { label: 'Post', color: '#9333ea' },
  campaign: { label: 'Campaign', color: '#d97706' },
  dm: { label: 'Mass DM', color: '#D4007A' },
  email: { label: 'Email', color: '#3b82f6' },
  social: { label: 'Social', color: '#9333ea' },
};

function formatRelative(iso: string) {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) return 'just now';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}h ago`;
  return `${Math.floor(diff / 86400_000)}d ago`;
}

function PayloadPreview({ payload }: { payload: Record<string, unknown> }) {
  const keys = Object.keys(payload).slice(0, 3);
  return (
    <div
      className="rounded-lg px-3 py-2 text-xs font-mono space-y-0.5 mt-2"
      style={{ backgroundColor: '#0a0a0f', border: '1px solid #2a2a3a' }}
    >
      {keys.map((k) => (
        <div key={k} className="flex gap-2">
          <span style={{ color: '#8888aa' }}>{k}:</span>
          <span className="truncate" style={{ color: '#f0f0f5' }}>
            {typeof payload[k] === 'string'
              ? (payload[k] as string).slice(0, 80)
              : JSON.stringify(payload[k]).slice(0, 80)}
          </span>
        </div>
      ))}
      {Object.keys(payload).length > 3 && (
        <div style={{ color: '#8888aa' }}>+{Object.keys(payload).length - 3} more fields</div>
      )}
    </div>
  );
}

function ApprovalCard({
  approval,
  isAdmin,
  onApprove,
  onReject,
}: {
  approval: Approval;
  isAdmin: boolean;
  onApprove: (id: string) => void;
  onReject: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [note, setNote] = useState('');
  const [action, setAction] = useState<'approve' | 'reject' | null>(null);
  const typeInfo = TYPE_LABELS[approval.type];
  const submitterRoleConfig = getRoleConfig(approval.submitted_by_role);

  return (
    <div
      className="rounded-2xl border overflow-hidden"
      style={{ backgroundColor: '#111118', borderColor: '#2a2a3a' }}
    >
      <div className="p-4">
        <div className="flex items-start justify-between gap-3 mb-3">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className="text-xs px-2 py-0.5 rounded-full font-medium"
              style={{
                color: typeInfo.color,
                backgroundColor: `${typeInfo.color}1a`,
                border: `1px solid ${typeInfo.color}44`,
              }}
            >
              {typeInfo.label}
            </span>
            <span
              className="text-xs px-2 py-0.5 rounded-full"
              style={{
                color: approval.status === 'pending' ? '#d97706' : approval.status === 'approved' ? '#059669' : '#e11d48',
                backgroundColor:
                  approval.status === 'pending' ? 'rgba(217,119,6,0.1)' : approval.status === 'approved' ? 'rgba(5,150,105,0.1)' : 'rgba(225,29,72,0.1)',
                border: `1px solid ${approval.status === 'pending' ? 'rgba(217,119,6,0.3)' : approval.status === 'approved' ? 'rgba(5,150,105,0.3)' : 'rgba(225,29,72,0.3)'}`,
              }}
            >
              {approval.status === 'pending' && <Clock className="w-3 h-3 inline mr-1" />}
              {approval.status === 'approved' && <CheckCircle className="w-3 h-3 inline mr-1" />}
              {approval.status === 'rejected' && <XCircle className="w-3 h-3 inline mr-1" />}
              {approval.status}
            </span>
          </div>
          <span className="text-xs flex-shrink-0" style={{ color: '#8888aa' }}>
            {formatRelative(approval.submitted_at)}
          </span>
        </div>

        <div className="flex items-center gap-2 mb-3">
          <Avatar src={null} name={approval.submitted_by_name} size="xs" />
          <span className="text-sm" style={{ color: '#f0f0f5' }}>
            {approval.submitted_by_name}
          </span>
          <RoleBadge role={approval.submitted_by_role} size="sm" showIcon={false} />
        </div>

        {expanded && <PayloadPreview payload={approval.payload} />}

        <button
          onClick={() => setExpanded((v) => !v)}
          className="text-xs mt-2 transition-colors hover:opacity-80"
          style={{ color: submitterRoleConfig.color }}
        >
          {expanded ? 'Hide details' : 'View details'}
        </button>
      </div>

      {/* Admin actions */}
      {isAdmin && approval.status === 'pending' && (
        <div className="border-t px-4 py-3" style={{ borderColor: '#2a2a3a' }}>
          {action ? (
            <div className="space-y-2">
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={`Note for ${action === 'approve' ? 'approval' : 'rejection'} (optional)`}
                className="w-full px-3 py-2 rounded-lg text-sm outline-none"
                style={{
                  backgroundColor: '#1a1a24',
                  border: '1px solid #2a2a3a',
                  color: '#f0f0f5',
                }}
                autoFocus
              />
              <div className="flex gap-2">
                <button
                  onClick={() => {
                    if (action === 'approve') onApprove(approval.id);
                    else onReject(approval.id);
                    setAction(null);
                  }}
                  className="flex-1 py-2 rounded-xl text-sm font-medium transition-all hover:opacity-90"
                  style={{
                    background:
                      action === 'approve'
                        ? 'linear-gradient(135deg, #059669, #047857)'
                        : 'linear-gradient(135deg, #e11d48, #be123c)',
                    color: 'white',
                  }}
                >
                  Confirm {action}
                </button>
                <button
                  onClick={() => setAction(null)}
                  className="px-4 py-2 rounded-xl text-sm transition-colors hover:bg-white/5"
                  style={{ color: '#8888aa' }}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="flex gap-2">
              <button
                onClick={() => setAction('approve')}
                className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl text-sm font-medium transition-all hover:opacity-90"
                style={{
                  backgroundColor: 'rgba(5,150,105,0.12)',
                  border: '1px solid rgba(5,150,105,0.3)',
                  color: '#059669',
                }}
              >
                <CheckCircle className="w-4 h-4" />
                Approve
              </button>
              <button
                onClick={() => setAction('reject')}
                className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl text-sm font-medium transition-all hover:opacity-90"
                style={{
                  backgroundColor: 'rgba(225,29,72,0.1)',
                  border: '1px solid rgba(225,29,72,0.3)',
                  color: '#e11d48',
                }}
              >
                <XCircle className="w-4 h-4" />
                Reject
              </button>
            </div>
          )}
        </div>
      )}

      {approval.note && (
        <div
          className="border-t px-4 py-2 text-xs"
          style={{ borderColor: '#2a2a3a', color: '#8888aa' }}
        >
          Note: {approval.note}
        </div>
      )}
    </div>
  );
}

export function Approvals() {
  const { user } = useAuth();
  const [items, setItems] = useState<Approval[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'pending' | 'all'>('pending');
  const [error, setError] = useState<string | null>(null);

  const isAdmin = user?.role === 'admin';

  async function load() {
    setLoading(true);
    try {
      const data = await approvals.list();
      setItems(data);
    } catch {
      setError('Failed to load approvals.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function handleApprove(id: string) {
    try {
      await approvals.approve(id);
      setItems((prev) =>
        prev.map((a) => (a.id === id ? { ...a, status: 'approved' } : a))
      );
    } catch {
      setError('Failed to approve.');
    }
  }

  async function handleReject(id: string) {
    try {
      await approvals.reject(id);
      setItems((prev) =>
        prev.map((a) => (a.id === id ? { ...a, status: 'rejected' } : a))
      );
    } catch {
      setError('Failed to reject.');
    }
  }

  const filtered = filter === 'pending' ? items.filter((a) => a.status === 'pending') : items;
  const pendingCount = items.filter((a) => a.status === 'pending').length;

  return (
    <div className="min-h-screen" style={{ backgroundColor: '#0a0a0f' }}>
      <TopBar title="Approvals" back="/dashboard" />

      <main className="max-w-2xl mx-auto px-4 py-6">
        {/* Filter tabs */}
        <div
          className="flex rounded-xl p-1 mb-5"
          style={{ backgroundColor: '#111118', border: '1px solid #2a2a3a' }}
        >
          {(['pending', 'all'] as const).map((f) => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className="flex-1 py-2 rounded-lg text-sm font-medium transition-all"
              style={
                filter === f
                  ? {
                      backgroundColor: '#D4007A',
                      color: 'white',
                    }
                  : {
                      color: '#8888aa',
                    }
              }
            >
              {f === 'pending' ? `Pending (${pendingCount})` : 'All'}
            </button>
          ))}
        </div>

        {loading && (
          <div className="flex justify-center py-12">
            <Loader2 className="w-6 h-6 animate-spin" style={{ color: '#D4007A' }} />
          </div>
        )}

        {error && (
          <p className="text-center text-sm py-4" style={{ color: '#e11d48' }}>
            {error}
          </p>
        )}

        {!loading && filtered.length === 0 && (
          <div className="flex flex-col items-center justify-center py-12">
            <FileText className="w-10 h-10 mb-3" style={{ color: '#2a2a3a' }} />
            <p className="text-base font-medium" style={{ color: '#8888aa' }}>
              {filter === 'pending' ? 'No pending approvals' : 'No approvals yet'}
            </p>
          </div>
        )}

        <div className="space-y-3">
          {filtered.map((item) => (
            <ApprovalCard
              key={item.id}
              approval={item}
              isAdmin={isAdmin}
              onApprove={handleApprove}
              onReject={handleReject}
            />
          ))}
        </div>
      </main>
    </div>
  );
}
