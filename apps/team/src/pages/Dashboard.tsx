import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  Bot,
  Users,
  MessageCircle,
  CheckSquare,
  TrendingUp,
  Ticket,
  Bug,
  Share2,
  Globe,
  Clapperboard,
  ChevronRight,
  Loader2,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { team } from '../lib/api';
import { getRoleConfig, canAccessApprovals } from '../lib/roles';
import { RoleBadge } from '../components/RoleBadge';
import { Avatar } from '../components/Avatar';
import { TopBar } from '../components/TopBar';
import type { TeamMember } from '../lib/types';

function StatCard({
  label,
  value,
  icon,
  color,
  link,
}: {
  label: string;
  value: string | number;
  icon: ReactNode;
  color: string;
  link?: string;
}) {
  const inner = (
    <div
      className="flex items-center gap-3 p-4 rounded-xl border transition-all hover:border-opacity-60"
      style={{
        backgroundColor: '#111118',
        borderColor: '#2a2a3a',
      }}
    >
      <div
        className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0"
        style={{ backgroundColor: `${color}1a` }}
      >
        <span style={{ color }}>{icon}</span>
      </div>
      <div className="min-w-0">
        <div className="text-xl font-bold" style={{ color: '#f0f0f5' }}>
          {value}
        </div>
        <div className="text-xs truncate" style={{ color: '#8888aa' }}>
          {label}
        </div>
      </div>
    </div>
  );

  if (link) {
    return <Link to={link}>{inner}</Link>;
  }
  return inner;
}

function QuickCard({
  title,
  subtitle,
  icon,
  to,
  accent,
  big,
}: {
  title: string;
  subtitle: string;
  icon: ReactNode;
  to: string;
  accent: string;
  big?: boolean;
}) {
  return (
    <Link to={to}>
      <div
        className={`relative overflow-hidden rounded-2xl border p-5 transition-all hover:border-opacity-60 hover:scale-[1.01] ${big ? 'col-span-2' : ''}`}
        style={{
          backgroundColor: '#111118',
          borderColor: `${accent}44`,
          background: `linear-gradient(135deg, #111118 0%, ${accent}08 100%)`,
        }}
      >
        <div
          className="absolute top-0 right-0 w-24 h-24 rounded-full blur-3xl opacity-20 -translate-y-4 translate-x-4"
          style={{ backgroundColor: accent }}
        />
        <div className="relative">
          <div
            className="w-10 h-10 rounded-xl flex items-center justify-center mb-3"
            style={{ backgroundColor: `${accent}1a` }}
          >
            <span style={{ color: accent, fontSize: '1.2rem' }}>{icon}</span>
          </div>
          <div className="flex items-start justify-between">
            <div>
              <h3 className="font-semibold text-white mb-0.5">{title}</h3>
              <p className="text-xs" style={{ color: '#8888aa' }}>
                {subtitle}
              </p>
            </div>
            <ChevronRight className="w-4 h-4 mt-0.5 flex-shrink-0" style={{ color: '#8888aa' }} />
          </div>
        </div>
      </div>
    </Link>
  );
}

export function Dashboard() {
  const { user: initialUser } = useAuth();
  const [user, setUser] = useState<TeamMember | null>(initialUser);
  const [loading, setLoading] = useState(!initialUser?.stats);

  useEffect(() => {
    if (!initialUser?.stats) {
      team.me().then((data) => {
        setUser(data);
        setLoading(false);
      }).catch(() => setLoading(false));
    } else {
      setUser(initialUser);
    }
  }, [initialUser]);

  // P1-3: show loading spinner instead of blank frame while user is null
  if (!user) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ backgroundColor: '#0a0a0f' }}>
        <Loader2 className="w-8 h-8 animate-spin" style={{ color: '#D4007A' }} />
      </div>
    );
  }

  const roleConfig = getRoleConfig(user.role);
  const stats = user.stats ?? {};

  function getStats() {
    switch (user!.role) {
      case 'admin':
        return [
          {
            label: 'Pending Approvals',
            value: stats.pending_approvals ?? '—',
            icon: <CheckSquare className="w-5 h-5" />,
            color: '#D4007A',
            link: '/approvals',
          },
          {
            label: 'Total Users',
            value: stats.total_users ?? '—',
            icon: <Users className="w-5 h-5" />,
            color: '#9333ea',
          },
          {
            label: 'Revenue Today',
            value: stats.revenue_today != null ? `$${stats.revenue_today}` : '—',
            icon: <TrendingUp className="w-5 h-5" />,
            color: '#059669',
          },
        ];
      case 'cs':
        return [
          {
            label: 'Open Tickets',
            value: stats.open_tickets ?? '—',
            icon: <Ticket className="w-5 h-5" />,
            color: '#059669',
          },
          {
            label: 'Resolved Today',
            value: stats.resolved_today ?? '—',
            icon: <CheckSquare className="w-5 h-5" />,
            color: '#059669',
          },
          {
            label: 'Avg Response',
            value: stats.avg_response_min != null ? `${stats.avg_response_min}m` : '—',
            icon: <MessageCircle className="w-5 h-5" />,
            color: '#059669',
          },
        ];
      case 'debugger':
        return [
          {
            label: 'Open Issues',
            value: stats.open_issues ?? '—',
            icon: <Bug className="w-5 h-5" />,
            color: '#3b82f6',
          },
          {
            label: 'Deployments Today',
            value: stats.deployments_today ?? '—',
            icon: <TrendingUp className="w-5 h-5" />,
            color: '#3b82f6',
          },
          {
            label: 'Error Rate',
            value: stats.error_rate != null ? `${stats.error_rate}%` : '—',
            icon: <Bug className="w-5 h-5" />,
            color: '#e11d48',
          },
        ];
      case 'marketing':
        return [
          {
            label: 'Pending Campaigns',
            value: stats.pending_campaigns ?? '—',
            icon: <CheckSquare className="w-5 h-5" />,
            color: '#d97706',
            link: '/approvals',
          },
          {
            label: 'Scheduled Posts',
            value: stats.scheduled_posts ?? '—',
            icon: <TrendingUp className="w-5 h-5" />,
            color: '#d97706',
          },
        ];
      case 'social':
        return [
          {
            label: 'Scheduled Social',
            value: stats.scheduled_social ?? '—',
            icon: <Share2 className="w-5 h-5" />,
            color: '#9333ea',
            link: '/approvals',
          },
          {
            label: 'Posts This Week',
            value: stats.posts_this_week ?? '—',
            icon: <TrendingUp className="w-5 h-5" />,
            color: '#9333ea',
          },
        ];
      case 'creator':
        return [
          {
            label: 'Videos Pending',
            value: stats.videos_pending ?? '—',
            icon: <Clapperboard className="w-5 h-5" />,
            color: '#e11d48',
          },
          {
            label: 'Revenue This Month',
            value: stats.revenue_this_month != null ? `$${stats.revenue_this_month}` : '—',
            icon: <TrendingUp className="w-5 h-5" />,
            color: '#e11d48',
          },
        ];
      case 'community':
        return [
          {
            label: 'New Members Today',
            value: stats.new_members_today ?? '—',
            icon: <Users className="w-5 h-5" />,
            color: '#0d9488',
          },
          {
            label: 'Active Now',
            value: stats.active_now ?? '—',
            icon: <Globe className="w-5 h-5" />,
            color: '#0d9488',
          },
        ];
      default:
        return [];
    }
  }

  const statCards = getStats() ?? [];

  return (
    <div className="min-h-screen" style={{ backgroundColor: '#0a0a0f' }}>
      <TopBar />

      <main className="max-w-2xl mx-auto px-4 py-6">
        {/* Welcome */}
        <div className="flex items-center gap-4 mb-6">
          <Avatar src={user.avatar_url} name={user.display_name} size="lg" />
          <div>
            <h2 className="text-xl font-bold" style={{ color: '#f0f0f5' }}>
              {user.display_name}
            </h2>
            <div className="flex items-center gap-2 mt-1">
              <RoleBadge role={user.role} size="sm" />
              {user.email && (
                <span className="text-xs" style={{ color: '#8888aa' }}>
                  {user.email}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Stats — P1-4: skeleton cards, P2-21: '…' while loading vs '—' for absent */}
        {loading ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-6">
            {Array.from({ length: 3 }).map((_, i) => (
              <div
                key={i}
                className="rounded-xl border animate-pulse"
                style={{
                  height: '72px',
                  backgroundColor: '#1a1a24',
                  borderColor: '#2a2a3a',
                }}
              />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-6">
            {statCards.map((s) => (
              <StatCard key={s.label} {...s} />
            ))}
          </div>
        )}

        {/* Quick links */}
        <div className="grid grid-cols-2 gap-3 mb-3">
          <QuickCard
            title="My AI Agent"
            subtitle={`Your ${roleConfig.label}-tuned assistant`}
            icon={<Bot />}
            to="/agent"
            accent={roleConfig.color}
            big
          />
          <QuickCard
            title={`#${roleConfig.slug}`}
            subtitle="Group channel"
            icon={roleConfig.icon}
            to={`/groups/${roleConfig.slug}`}
            accent={roleConfig.color}
          />
          <QuickCard
            title="DM Santino"
            subtitle="Message the founder"
            icon="⚡"
            to="/dms/8599671840"
            accent="#D4007A"
          />
        </div>

        {/* Admin only: approvals + all groups */}
        {canAccessApprovals(user.role) && (
          <div className="grid grid-cols-2 gap-3 mb-3">
            <QuickCard
              title="Approvals"
              subtitle="Review pending items"
              icon={<CheckSquare />}
              to="/approvals"
              accent="#D4007A"
            />
            {user.role === 'admin' && (
              <QuickCard
                title="All DMs"
                subtitle="Message any team member"
                icon={<MessageCircle />}
                to="/dms"
                accent="#9333ea"
              />
            )}
          </div>
        )}
      </main>
    </div>
  );
}
