import { type ReactNode } from 'react';
import { BottomNav } from './BottomNav';

/**
 * Wraps all authenticated pages.
 * Adds the bottom navigation bar and ensures page content
 * is padded above it so the fixed nav never obscures content.
 */
interface AppShellProps {
  children: ReactNode;
  /** Pass true for chat pages that manage their own full-height layout */
  fullHeight?: boolean;
}

// BottomNav is 56px tall + env(safe-area-inset-bottom).
// We use a CSS custom property so both the scroll-padded div and
// the fixed nav agree on the same height without duplicating the value.
const NAV_HEIGHT = 56;

export function AppShell({ children, fullHeight = false }: AppShellProps) {
  if (fullHeight) {
    return (
      // 100dvh accounts for iOS Safari's dynamic viewport (address bar in/out)
      <div className="flex flex-col" style={{ height: '100dvh' }}>
        {/* Content fills remaining height minus nav */}
        <div
          className="flex flex-col flex-1 min-h-0"
          style={{ paddingBottom: NAV_HEIGHT }}
        >
          {children}
        </div>
        <BottomNav />
      </div>
    );
  }

  return (
    <div className="min-h-screen" style={{ paddingBottom: NAV_HEIGHT + 8 }}>
      {children}
      <BottomNav />
    </div>
  );
}
