import type { TeamRole } from './types';

export const ROLE_CONFIG: Record<
  TeamRole,
  { label: string; icon: string; color: string; bg: string; border: string; slug: string }
> = {
  creator: {
    label: 'Creator',
    icon: '🎬',
    color: '#e11d48',
    bg: 'rgba(225,29,72,0.12)',
    border: 'rgba(225,29,72,0.3)',
    slug: 'creators',
  },
  debugger: {
    label: 'Debugger',
    icon: '🛠️',
    color: '#3b82f6',
    bg: 'rgba(59,130,246,0.12)',
    border: 'rgba(59,130,246,0.3)',
    slug: 'debuggers',
  },
  marketing: {
    label: 'Marketing',
    icon: '📣',
    color: '#d97706',
    bg: 'rgba(217,119,6,0.12)',
    border: 'rgba(217,119,6,0.3)',
    slug: 'marketing',
  },
  cs: {
    label: 'Support',
    icon: '💬',
    color: '#059669',
    bg: 'rgba(5,150,105,0.12)',
    border: 'rgba(5,150,105,0.3)',
    slug: 'support',
  },
  social: {
    label: 'Social',
    icon: '📱',
    color: '#9333ea',
    bg: 'rgba(147,51,234,0.12)',
    border: 'rgba(147,51,234,0.3)',
    slug: 'social',
  },
  community: {
    label: 'Community',
    icon: '🌐',
    color: '#0d9488',
    bg: 'rgba(13,148,136,0.12)',
    border: 'rgba(13,148,136,0.3)',
    slug: 'community',
  },
  admin: {
    label: 'Admin',
    icon: '⚡',
    color: '#D4007A',
    bg: 'rgba(212,0,122,0.12)',
    border: 'rgba(212,0,122,0.3)',
    slug: 'admin',
  },
};

export const ALL_ROLES: TeamRole[] = [
  'admin',
  'creator',
  'debugger',
  'marketing',
  'cs',
  'social',
  'community',
];

export function getRoleConfig(role: TeamRole) {
  return ROLE_CONFIG[role];
}

export function canAccessApprovals(role: TeamRole): boolean {
  return ['admin', 'marketing', 'social'].includes(role);
}
