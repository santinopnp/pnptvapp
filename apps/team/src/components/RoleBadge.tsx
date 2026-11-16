import { getRoleConfig } from '../lib/roles';
import type { TeamRole } from '../lib/types';

interface RoleBadgeProps {
  role: TeamRole;
  size?: 'sm' | 'md' | 'lg';
  showIcon?: boolean;
}

export function RoleBadge({ role, size = 'md', showIcon = true }: RoleBadgeProps) {
  const config = getRoleConfig(role);

  const sizes = {
    sm: 'text-xs px-2 py-0.5',
    md: 'text-sm px-2.5 py-1',
    lg: 'text-base px-3 py-1.5',
  };

  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full font-medium ${sizes[size]}`}
      style={{
        color: config.color,
        backgroundColor: config.bg,
        border: `1px solid ${config.border}`,
      }}
    >
      {showIcon && <span>{config.icon}</span>}
      {config.label}
    </span>
  );
}
