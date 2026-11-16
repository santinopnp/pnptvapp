import { NavLink, useMatch } from 'react-router-dom';
import { LayoutDashboard, Bot, MessageSquare, Mail, CheckSquare } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { getRoleConfig, canAccessApprovals } from '../lib/roles';

interface NavItem {
  to: string;
  icon: React.ReactNode;
  label: string;
  matchPattern?: string;
}

export function BottomNav() {
  const { user } = useAuth();
  if (!user) return null;

  const roleConfig = getRoleConfig(user.role);

  const items: NavItem[] = [
    {
      to: '/dashboard',
      icon: <LayoutDashboard className="w-5 h-5" />,
      label: 'Home',
    },
    {
      to: '/agent',
      icon: <Bot className="w-5 h-5" />,
      label: 'Agent',
    },
    {
      to: `/groups/${roleConfig.slug}`,
      icon: <MessageSquare className="w-5 h-5" />,
      label: 'Chat',
      matchPattern: '/groups',
    },
    {
      to: '/dms',
      icon: <Mail className="w-5 h-5" />,
      label: 'DMs',
      matchPattern: '/dms',
    },
  ];

  if (canAccessApprovals(user.role)) {
    items.push({
      to: '/approvals',
      icon: <CheckSquare className="w-5 h-5" />,
      label: 'Approvals',
    });
  }

  return (
    <nav
      aria-label="Main navigation"
      className="fixed bottom-0 inset-x-0 z-50 flex items-center border-t"
      style={{
        backgroundColor: 'rgba(10,10,15,0.97)',
        backdropFilter: 'blur(16px)',
        borderColor: '#2a2a3a',
        paddingBottom: 'env(safe-area-inset-bottom, 0px)',
      }}
    >
      {items.map((item) => (
        <BottomNavItem key={item.to} item={item} accentColor={roleConfig.color} />
      ))}
    </nav>
  );
}

function BottomNavItem({
  item,
  accentColor,
}: {
  item: NavItem;
  accentColor: string;
}) {
  const matchPattern = item.matchPattern ?? item.to;
  const isActive = !!useMatch({ path: matchPattern, end: false });

  return (
    <NavLink
      to={item.to}
      aria-label={item.label}
      aria-current={isActive ? 'page' : undefined}
      className="flex flex-col items-center justify-center gap-0.5 flex-1 min-h-[56px] py-2 transition-opacity"
      style={{ WebkitTapHighlightColor: 'transparent' }}
    >
      <span
        style={{ color: isActive ? accentColor : '#8888aa' }}
        className="transition-colors duration-150"
      >
        {item.icon}
      </span>
      <span
        className="text-[10px] font-medium leading-none transition-colors duration-150"
        style={{ color: isActive ? accentColor : '#8888aa' }}
      >
        {item.label}
      </span>
    </NavLink>
  );
}
