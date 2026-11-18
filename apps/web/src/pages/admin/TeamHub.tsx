import React, { useState, useEffect, useCallback } from "react";
import { UserPlus, Trash2, RefreshCw, ExternalLink, Users, CheckCircle, XCircle, Clock } from "lucide-react";

class TeamHubErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { err: Error | null }
> {
  state = { err: null as Error | null };
  static getDerivedStateFromError(err: Error) { return { err }; }
  componentDidCatch(err: Error, info: React.ErrorInfo) {
    // Echo to console so DevTools shows the full component stack.
    // eslint-disable-next-line no-console
    console.error("TeamHub crashed:", err, info);
  }
  render() {
    if (!this.state.err) return this.props.children;
    const err = this.state.err as Error;
    return (
      <div className="p-6 max-w-2xl mx-auto">
        <div className="rounded-xl border border-red-400/30 bg-red-400/5 p-4 space-y-2">
          <p className="text-sm font-semibold text-red-300">Team Hub crashed on render</p>
          <p className="text-xs text-red-200/80 break-all">{err.name}: {err.message}</p>
          <pre className="text-[10px] text-red-200/60 whitespace-pre-wrap max-h-64 overflow-auto">{err.stack}</pre>
          <button
            onClick={() => window.location.reload()}
            className="h-8 px-3 rounded-lg bg-red-500/20 text-red-300 text-xs font-semibold"
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
}

const ROLES = [
  { slug: "creator",   label: "Creator",          color: "text-rose-400",   bg: "bg-rose-400/10",   icon: "🎬" },
  { slug: "debugger",  label: "Debugger",          color: "text-blue-400",   bg: "bg-blue-400/10",   icon: "🛠️" },
  { slug: "marketing", label: "Marketing",         color: "text-amber-400",  bg: "bg-amber-400/10",  icon: "📣" },
  { slug: "cs",        label: "Customer Service",  color: "text-emerald-400",bg: "bg-emerald-400/10",icon: "💬" },
  { slug: "social",    label: "Social Media",      color: "text-purple-400", bg: "bg-purple-400/10", icon: "📱" },
  { slug: "community", label: "Community",         color: "text-teal-400",   bg: "bg-teal-400/10",   icon: "🌐" },
  { slug: "admin",     label: "Admin",             color: "text-pink-400",   bg: "bg-pink-400/10",   icon: "⚡" },
];

interface TeamMember {
  id: number;
  user_id: string;
  role: string;
  is_active: boolean;
  assigned_at: string;
  notes: string | null;
  username?: string;
  display_name?: string;
  email?: string;
}

interface Approval {
  id: number;
  type: string;
  payload: Record<string, unknown>;
  submitted_by: string;
  status: string;
  created_at: string;
  submitter_username?: string;
}

function RoleBadge({ role }: { role: string }) {
  const r = ROLES.find(x => x.slug === role);
  if (!r) return <span className="text-xs text-gray-500">{role}</span>;
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold ${r.bg} ${r.color}`}>
      {r.icon} {r.label}
    </span>
  );
}

function TeamHubInner() {
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<"members" | "approvals">("members");

  // Assign role form
  const [assignUserId, setAssignUserId] = useState("");
  const [assignRole, setAssignRole] = useState("debugger");
  const [assignNotes, setAssignNotes] = useState("");
  const [assigning, setAssigning] = useState(false);
  const [assignError, setAssignError] = useState<string | null>(null);
  const [assignSuccess, setAssignSuccess] = useState(false);

  const [reviewNote, setReviewNote] = useState<Record<number, string>>({});
  const [reviewing, setReviewing] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [mRes, aRes] = await Promise.all([
        fetch("/api/team/members", { credentials: "include" }),
        fetch("/api/team/approvals?status=pending", { credentials: "include" }),
      ]);
      if (mRes.ok) {
        const body = await mRes.json();
        // Backend wraps rows as { success, members }; tolerate raw arrays too.
        setMembers(Array.isArray(body) ? body : (body?.members ?? []));
      }
      if (aRes.ok) {
        const body = await aRes.json();
        setApprovals(Array.isArray(body) ? body : (body?.approvals ?? []));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const handleAssign = async (e: React.FormEvent) => {
    e.preventDefault();
    setAssigning(true);
    setAssignError(null);
    setAssignSuccess(false);
    try {
      const res = await fetch("/api/team/members", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: assignUserId.trim(), role: assignRole, notes: assignNotes.trim() || undefined }),
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        setAssignError(e.error || `Error ${res.status}`);
      } else {
        setAssignSuccess(true);
        setAssignUserId("");
        setAssignNotes("");
        load();
        setTimeout(() => setAssignSuccess(false), 3000);
      }
    } catch (err) {
      setAssignError(err instanceof Error ? err.message : "Network error");
    } finally {
      setAssigning(false);
    }
  };

  const handleRemove = async (userId: string) => {
    if (!confirm("Remove this team member?")) return;
    await fetch(`/api/team/members/${userId}`, { method: "DELETE", credentials: "include" });
    load();
  };

  const handleReview = async (id: number, status: "approved" | "rejected") => {
    setReviewing(id);
    await fetch(`/api/team/approvals/${id}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, note: reviewNote[id] }),
    });
    setReviewing(null);
    load();
  };

  return (
    <div className="p-4 md:p-6 max-w-4xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-white">Team Hub</h1>
          <p className="text-sm text-pnp-textSecondary mt-0.5">
            Manage volunteer roles · {" "}
            <a href="https://team.pnptv.app" target="_blank" rel="noopener noreferrer"
               className="text-pnp-accent inline-flex items-center gap-1 hover:underline">
              Open Team Hub <ExternalLink className="w-3 h-3" />
            </a>
          </p>
        </div>
        <button onClick={load} className="p-2 rounded-lg bg-pnp-surface border border-pnp-border hover:bg-pnp-surfaceRaised transition-colors" title="Refresh">
          <RefreshCw className={`w-4 h-4 text-pnp-textSecondary ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>

      {/* Stats row */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="bg-pnp-surface border border-pnp-border rounded-xl p-3">
          <p className="text-2xl font-bold text-white">{members.length}</p>
          <p className="text-xs text-pnp-textSecondary mt-0.5">Team members</p>
        </div>
        {["debugger","marketing","cs","social"].map(r => (
          <div key={r} className="bg-pnp-surface border border-pnp-border rounded-xl p-3">
            <p className="text-2xl font-bold text-white">{members.filter(m => m.role === r).length}</p>
            <p className="text-xs text-pnp-textSecondary mt-0.5">{ROLES.find(x=>x.slug===r)?.icon} {ROLES.find(x=>x.slug===r)?.label}</p>
          </div>
        ))}
      </div>

      {/* Tabs */}
      <div className="flex gap-2 border-b border-pnp-border">
        {(["members", "approvals"] as const).map(t => (
          <button key={t} onClick={() => setTab(t)}
            className={`px-4 py-2 text-sm font-medium capitalize transition-colors ${tab === t ? "text-pnp-accent border-b-2 border-pnp-accent" : "text-pnp-textSecondary hover:text-white"}`}>
            {t} {t === "approvals" && approvals.length > 0 && (
              <span className="ml-1 px-1.5 py-0.5 rounded-full text-xs bg-pnp-accent text-white">{approvals.length}</span>
            )}
          </button>
        ))}
      </div>

      {tab === "members" && (
        <div className="space-y-4">
          {/* Assign form */}
          <form onSubmit={handleAssign} className="bg-pnp-surface border border-pnp-border rounded-xl p-4 space-y-3">
            <h2 className="text-sm font-semibold text-white flex items-center gap-2"><UserPlus className="w-4 h-4 text-pnp-accent" /> Assign Role</h2>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <input
                className="col-span-1 h-10 px-3 rounded-lg bg-pnp-background border border-pnp-border text-sm text-white placeholder:text-pnp-textSecondary/50 focus:outline-none focus:ring-2 focus:ring-pnp-accent"
                placeholder="User ID or @username"
                value={assignUserId}
                onChange={e => setAssignUserId(e.target.value)}
                required
              />
              <select
                className="h-10 px-3 rounded-lg bg-pnp-background border border-pnp-border text-sm text-white focus:outline-none focus:ring-2 focus:ring-pnp-accent"
                value={assignRole}
                onChange={e => setAssignRole(e.target.value)}
              >
                {ROLES.map(r => (
                  <option key={r.slug} value={r.slug}>{r.icon} {r.label}</option>
                ))}
              </select>
              <input
                className="h-10 px-3 rounded-lg bg-pnp-background border border-pnp-border text-sm text-white placeholder:text-pnp-textSecondary/50 focus:outline-none focus:ring-2 focus:ring-pnp-accent"
                placeholder="Notes (optional)"
                value={assignNotes}
                onChange={e => setAssignNotes(e.target.value)}
              />
            </div>
            {assignError && <p className="text-xs text-red-400">{assignError}</p>}
            {assignSuccess && <p className="text-xs text-emerald-400 flex items-center gap-1"><CheckCircle className="w-3 h-3" /> Role assigned</p>}
            <button type="submit" disabled={assigning}
              className="h-9 px-5 rounded-lg bg-pnp-accent hover:bg-pnp-accentHover text-white text-sm font-semibold transition-colors disabled:opacity-50">
              {assigning ? "Assigning…" : "Assign Role"}
            </button>
          </form>

          {/* Members table */}
          <div className="bg-pnp-surface border border-pnp-border rounded-xl overflow-hidden">
            {loading ? (
              <div className="p-8 text-center text-pnp-textSecondary text-sm">Loading…</div>
            ) : members.length === 0 ? (
              <div className="p-8 text-center text-pnp-textSecondary text-sm flex flex-col items-center gap-2">
                <Users className="w-8 h-8 opacity-30" />
                No team members yet
              </div>
            ) : (
              <div className="divide-y divide-pnp-border">
                {members.map(m => (
                  <div key={m.id} className="flex items-center gap-3 px-4 py-3">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-white truncate">
                        {m.display_name || m.username || m.user_id}
                      </p>
                      <p className="text-xs text-pnp-textSecondary truncate">
                        {m.email || m.user_id}
                        {m.notes && <span className="ml-2 opacity-60">· {m.notes}</span>}
                      </p>
                    </div>
                    <RoleBadge role={m.role} />
                    <span className={`text-xs ${m.is_active ? "text-emerald-400" : "text-red-400"}`}>
                      {m.is_active ? "Active" : "Inactive"}
                    </span>
                    <button onClick={() => handleRemove(m.user_id)}
                      className="p-1.5 rounded-lg text-pnp-textSecondary hover:text-red-400 hover:bg-red-400/10 transition-colors"
                      title="Remove">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "approvals" && (
        <div className="space-y-3">
          {approvals.length === 0 ? (
            <div className="bg-pnp-surface border border-pnp-border rounded-xl p-8 text-center text-pnp-textSecondary text-sm flex flex-col items-center gap-2">
              <CheckCircle className="w-8 h-8 opacity-30" />
              No pending approvals
            </div>
          ) : approvals.map(a => (
            <div key={a.id} className="bg-pnp-surface border border-pnp-border rounded-xl p-4 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-400/10 text-amber-400">
                    <Clock className="w-3 h-3" /> {a.type}
                  </span>
                  <p className="text-xs text-pnp-textSecondary mt-1">
                    By {a.submitter_username || a.submitted_by} · {new Date(a.created_at).toLocaleDateString()}
                  </p>
                </div>
              </div>
              <pre className="text-xs text-pnp-textSecondary bg-pnp-background rounded-lg p-3 overflow-auto max-h-32 whitespace-pre-wrap">
                {JSON.stringify(a.payload, null, 2)}
              </pre>
              <div className="flex items-center gap-2">
                <input
                  className="flex-1 h-8 px-3 rounded-lg bg-pnp-background border border-pnp-border text-xs text-white placeholder:text-pnp-textSecondary/50 focus:outline-none focus:ring-1 focus:ring-pnp-accent"
                  placeholder="Review note (optional)"
                  value={reviewNote[a.id] || ""}
                  onChange={e => setReviewNote(prev => ({ ...prev, [a.id]: e.target.value }))}
                />
                <button onClick={() => handleReview(a.id, "approved")} disabled={reviewing === a.id}
                  className="h-8 px-3 rounded-lg bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 text-xs font-semibold transition-colors flex items-center gap-1 disabled:opacity-50">
                  <CheckCircle className="w-3 h-3" /> Approve
                </button>
                <button onClick={() => handleReview(a.id, "rejected")} disabled={reviewing === a.id}
                  className="h-8 px-3 rounded-lg bg-red-500/20 text-red-400 hover:bg-red-500/30 text-xs font-semibold transition-colors flex items-center gap-1 disabled:opacity-50">
                  <XCircle className="w-3 h-3" /> Reject
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function TeamHub() {
  return (
    <TeamHubErrorBoundary>
      <TeamHubInner />
    </TeamHubErrorBoundary>
  );
}
