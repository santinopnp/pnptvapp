import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  Bot, Users, MessageCircle, CheckSquare, TrendingUp,
  Ticket, Bug, Share2, Globe, Clapperboard, ChevronRight, Loader2,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { team } from '../lib/api';
import { getRoleConfig, canAccessApprovals } from '../lib/roles';
import { RoleBadge } from '../components/RoleBadge';
import { Avatar } from '../components/Avatar';
import { TopBar } from '../components/TopBar';
import type { TeamMember } from '../lib/types';

function StatCard({ label, value, icon, color, link }: {
  label: string; value: string | number; icon: ReactNode; color: string; link?: string;
}) {
  const inner = (
    <div
      className="flex flex-col gap-2 p-4 rounded-2xl transition-all hover:scale-[1.02]"
      style={{
        background: `linear-gradient(135deg, rgba(255,255,255,0.04) 0%, ${color}0d 100%)`,
        border: `1px solid ${color}22`,
        boxShadow: `0 0 0 1px ${color}0a inset`,
      }}
    >
      <div
        className="w-8 h-8 rounded-xl flex items-center justify-center"
        style={{ background: `${color}1a` }}
      >
        <span style={{ color }}>{icon}</span>
      </div>
      <div>
        <div className="text-2xl font-bold tracking-tight" style={{ color: '#f0f0f8' }}>{value}</div>
        <div className="text-xs font-medium mt-0.5 truncate" style={{ color: '#66668a' }}>{label}</div>
      </div>
    </div>
  );
  return link ? <Link to={link}>{inner}</Link> : inner;
}

function ActionCard({ title, subtitle, icon, to, accent, wide }: {
  title: string; subtitle: string; icon: ReactNode; to: string; accent: string; wide?: boolean;
}) {
  return (
    <Link to={to} className={wide ? 'col-span-2' : ''}>
      <div
        className="relative overflow-hidden rounded-2xl p-4 flex items-center gap-3 transition-all hover:scale-[1.02]"
        style={{
          background: `linear-gradient(135deg, rgba(255,255,255,0.04) 0%, ${accent}0d 100%)`,
          border: `1px solid ${accent}22`,
        }}
      >
        {/* bg glow */}
        <div
          className="absolute -top-6 -right-6 w-20 h-20 rounded-full blur-2xl opacity-25 pointer-events-none"
          style={{ background: accent }}
        />
        <div
          className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0"
          style={{ background: `${accent}1a`, border: `1px solid ${accent}25` }}
        >
          <span style={{ color: accent }}>{icon}</span>
        </div>
        <div className="flex-1 min-w-0 relative">
          <div className="font-semibold text-sm text-white truncate">{title}</div>
          <div className="text-xs mt-0.5 truncate" style={{ color: '#66668a' }}>{subtitle}</div>
        </div>
        <ChevronRight className="w-4 h-4 flex-shrink-0 relative" style={{ color: '#44446a' }} />
      </div>
    </Link>
  );
}

function SkeletonCard() {
  return (
    <div
      className="rounded-2xl animate-pulse"
      style={{ height: '100px', background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.06)' }}
    />
  );
}

export function Dashboard() {
  const { user: initialUser } = useAuth();
  const [user, setUser] = useState<TeamMember | null>(initialUser);
  const [loading, setLoading] = useState(!initialUser?.stats);

  useEffect(() => {
    if (!initialUser?.stats) {
      team.me().then(d => { setUser(d); setLoading(false); }).catch(() => setLoading(false));
    } else {
      setUser(initialUser);
    }
  }, [initialUser]);

  if (!user) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ backgroundColor: '#06060c' }}>
        <Loader2 className="w-7 h-7 animate-spin" style={{ color: '#D4007A' }} />
      </div>
    );
  }

  const roleConfig = getRoleConfig(user.role);
  const stats = user.stats ?? {};

  function getStats() {
    switch (user!.role) {
      case 'admin': return [
        { label: 'Pending Approvals', value: stats.pending_approvals ?? '—', icon: <CheckSquare className="w-4 h-4" />, color: '#D4007A', link: '/approvals' },
        { label: 'Total Users',       value: stats.total_users ?? '—',       icon: <Users className="w-4 h-4" />,       color: '#9333ea' },
        { label: 'Revenue Today',     value: stats.revenue_today != null ? `$${stats.revenue_today}` : '—', icon: <TrendingUp className="w-4 h-4" />, color: '#059669' },
      ];
      case 'cs': return [
        { label: 'Open Tickets',    value: stats.open_tickets ?? '—',    icon: <Ticket className="w-4 h-4" />,      color: '#059669' },
        { label: 'Resolved Today',  value: stats.resolved_today ?? '—',  icon: <CheckSquare className="w-4 h-4" />, color: '#059669' },
        { label: 'Avg Response',    value: stats.avg_response_min != null ? `${stats.avg_response_min}m` : '—', icon: <MessageCircle className="w-4 h-4" />, color: '#059669' },
      ];
      case 'debugger': return [
        { label: 'Open Issues',       value: stats.open_issues ?? '—',      icon: <Bug className="w-4 h-4" />,       color: '#3b82f6' },
        { label: 'Deploys Today',     value: stats.deployments_today ?? '—', icon: <TrendingUp className="w-4 h-4" />, color: '#3b82f6' },
        { label: 'Error Rate',        value: stats.error_rate != null ? `${stats.error_rate}%` : '—', icon: <Bug className="w-4 h-4" />, color: '#e11d48' },
      ];
      case 'marketing': return [
        { label: 'Pending Campaigns', value: stats.pending_campaigns ?? '—', icon: <CheckSquare className="w-4 h-4" />, color: '#d97706', link: '/approvals' },
        { label: 'Scheduled Posts',   value: stats.scheduled_posts ?? '—',   icon: <TrendingUp className="w-4 h-4" />,  color: '#d97706' },
      ];
      case 'social': return [
        { label: 'Scheduled Social', value: stats.scheduled_social ?? '—', icon: <Share2 className="w-4 h-4" />,     color: '#9333ea', link: '/approvals' },
        { label: 'Posts This Week',  value: stats.posts_this_week ?? '—',  icon: <TrendingUp className="w-4 h-4" />, color: '#9333ea' },
      ];
      case 'creator': return [
        { label: 'Videos Pending',     value: stats.videos_pending ?? '—',      icon: <Clapperboard className="w-4 h-4" />, color: '#e11d48' },
        { label: 'Revenue This Month', value: stats.revenue_this_month != null ? `$${stats.revenue_this_month}` : '—', icon: <TrendingUp className="w-4 h-4" />, color: '#e11d48' },
      ];
      case 'community': return [
        { label: 'New Members Today', value: stats.new_members_today ?? '—', icon: <Users className="w-4 h-4" />,  color: '#0d9488' },
        { label: 'Active Now',        value: stats.active_now ?? '—',        icon: <Globe className="w-4 h-4" />,  color: '#0d9488' },
      ];
      default: return [];
    }
  }

  const statCards = getStats();
  const firstName = user.display_name.split(' ')[0];

  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';

  return (
    <div className="min-h-screen" style={{ backgroundColor: '#06060c' }}>
      <TopBar />

      {/* Hero */}
      <div className="relative overflow-hidden" style={{ background: '#06060c' }}>
        {/* Role-coloured aurora */}
        <div className="absolute inset-0 pointer-events-none" style={{
          background: `radial-gradient(ellipse 80% 100% at 100% 0%, ${roleConfig.color}18 0%, transparent 60%),
                       radial-gradient(ellipse 60% 80% at 0% 100%, ${roleConfig.color}0d 0%, transparent 60%)`,
        }} />

        <div className="relative max-w-2xl mx-auto px-4 pt-6 pb-8">
          <div className="flex items-center gap-4">
            <div className="relative flex-shrink-0">
              <Avatar src={user.avatar_url} name={user.display_name} size="xl" />
              {/* online dot */}
              <span
                className="absolute bottom-0.5 right-0.5 w-3 h-3 rounded-full border-2"
                style={{ background: '#22c55e', borderColor: '#06060c' }}
              />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-medium mb-1" style={{ color: `${roleConfig.color}bb` }}>
                {greeting}
              </p>
              <h1 className="text-xl font-bold text-white truncate">{firstName}</h1>
              <div className="mt-1.5">
                <RoleBadge role={user.role} size="sm" />
              </div>
            </div>
          </div>
        </div>
      </div>

      <main className="max-w-2xl mx-auto px-4 pb-8 space-y-6">

        {/* Stats */}
        {statCards.length > 0 && (
          <section>
            <h2 className="text-xs font-semibold uppercase tracking-widest mb-3" style={{ color: '#44446a' }}>
              Your metrics
            </h2>
            <div className="grid grid-cols-3 gap-3">
              {loading
                ? Array.from({ length: 3 }).map((_, i) => <SkeletonCard key={i} />)
                : statCards.map(s => <StatCard key={s.label} {...s} />)
              }
            </div>
          </section>
        )}

        {/* Quick actions */}
        <section>
          <h2 className="text-xs font-semibold uppercase tracking-widest mb-3" style={{ color: '#44446a' }}>
            Quick actions
          </h2>
          <div className="grid grid-cols-2 gap-3">
            <ActionCard
              title="AI Agent"
              subtitle={`${roleConfig.label}-tuned assistant`}
              icon={<Bot className="w-5 h-5" />}
              to="/agent"
              accent={roleConfig.color}
              wide
            />
            <ActionCard
              title={`#${roleConfig.slug}`}
              subtitle="Your team channel"
              icon={<span className="text-base">{roleConfig.icon}</span>}
              to={`/groups/${roleConfig.slug}`}
              accent={roleConfig.color}
            />
            <ActionCard
              title="DM Santino"
              subtitle="Message the founder"
              icon={<span className="text-base">⚡</span>}
              to="/dms/8599671840"
              accent="#D4007A"
            />

            {canAccessApprovals(user.role) && (
              <ActionCard
                title="Approvals"
                subtitle="Review pending items"
                icon={<CheckSquare className="w-5 h-5" />}
                to="/approvals"
                accent="#D4007A"
                wide
              />
            )}

            {user.role === 'admin' && (
              <ActionCard
                title="All DMs"
                subtitle="Message any team member"
                icon={<MessageCircle className="w-5 h-5" />}
                to="/dms"
                accent="#9333ea"
              />
            )}
          </div>
        </section>

      </main>
    </div>
  );
}
