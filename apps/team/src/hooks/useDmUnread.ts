import { useState, useEffect, useRef } from 'react';
import { dms } from '../lib/api';

/**
 * Polls /api/webapp/dm/threads every 30 seconds and returns the
 * total number of unread messages across all DM threads.
 */
export function useDmUnread(): { totalUnread: number } {
  const [totalUnread, setTotalUnread] = useState(0);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  async function fetchUnread() {
    try {
      const threads = await dms.getThreads();
      const total = threads.reduce((sum, t) => sum + (t.unread_count ?? 0), 0);
      setTotalUnread(total);
    } catch {
      // Silently ignore — badge simply stays at current value
    }
  }

  useEffect(() => {
    fetchUnread();
    intervalRef.current = setInterval(fetchUnread, 30_000);
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, []);

  return { totalUnread };
}
