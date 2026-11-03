import React, { useState, useEffect, useCallback } from "react";
import type { ModelEarnings, CreatorPayoutRecord, CreatorEarningsTrend } from "@/lib/api";
import {
  getCreatorPayoutHistory,
  getCreatorEarnings,
} from "@/lib/api";
import type { CreatorStrings } from "@/lib/i18n/creator";

interface EarningsTabProps {
  earnings: ModelEarnings | null;
  t: CreatorStrings;
}

function statusBadge(status: string, t: CreatorStrings) {
  if (status === 'sent' || status === 'completed') {
    return <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-teal-500/20 text-teal-400">{t.payoutStatusSent}</span>;
  }
  if (status === 'failed') {
    return <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-red-500/20 text-red-400">{t.payoutStatusFailed}</span>;
  }
  return <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-amber-500/20 text-amber-400">{t.payoutStatusProcessing}</span>;
}

export function EarningsTab({ earnings, t }: EarningsTabProps) {
  const [period, setPeriod] = useState<3 | 6 | 12>(6);

  const [payouts, setPayouts] = useState<CreatorPayoutRecord[]>([]);
  const [payoutsLoading, setPayoutsLoading] = useState(true);

  const [trends, setTrends] = useState<CreatorEarningsTrend[]>(() => earnings?.trends || []);
  const [trendsLoading, setTrendsLoading] = useState(false);

  const fetchPayouts = useCallback(() => {
    setPayoutsLoading(true);
    return getCreatorPayoutHistory()
      .then(res => { if (res.success) setPayouts(res.payouts.slice(0, 5)); })
      .catch(() => {})
      .finally(() => setPayoutsLoading(false));
  }, []);

  useEffect(() => {
    fetchPayouts();
  }, [fetchPayouts]);

  // Re-fetch trends from server whenever the period selector changes
  useEffect(() => {
    setTrendsLoading(true);
    getCreatorEarnings({ months: period })
      .then(res => { if (res.success) setTrends(res.trends); })
      .catch(() => {})
      .finally(() => setTrendsLoading(false));
  }, [period]);

  return (
    <div className="space-y-4">
      {earnings ? (
        <div className="grid grid-cols-2 gap-3">
          <div className="glass-card-sm p-4 text-center">
            <p className="text-xl font-bold" style={{ color: "#5ED1C4" }}>
              ${(earnings.summary.total_creator || 0).toFixed(2)}
            </p>
            <p className="text-xs mt-1" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>{t.yourEarnings70}</p>
          </div>
          <div className="glass-card-sm p-4 text-center">
            <p className="text-xl font-bold text-white">
              ${(earnings.summary.total_gross || 0).toFixed(2)}
            </p>
            <p className="text-xs mt-1" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>{t.grossRevenue}</p>
          </div>
        </div>
      ) : (
        <div className="glass-card-sm p-8 text-center">
          <p className="text-white/60 text-sm">{t.noEarningsYet}</p>
        </div>
      )}

      <div className="glass-card-sm p-4">
        <p className="text-sm font-semibold text-white mb-3">{t.monthlyTrends}</p>

        <div className="flex gap-2 mb-3">
          {([3, 6, 12] as const).map(p => (
            <button
              key={p}
              onClick={() => setPeriod(p)}
              className={`px-3 py-1 rounded-lg text-xs font-medium transition-colors ${
                period === p
                  ? 'bg-[#D4007A] text-white'
                  : 'bg-white/5 text-pnp-textSecondary hover:bg-white/10'
              }`}
            >
              {p}m
            </button>
          ))}
        </div>

        {trendsLoading ? (
          <div className="space-y-2">
            {[0, 1, 2].map(i => <div key={i} className="h-4 rounded-full bg-white/5 animate-pulse" />)}
          </div>
        ) : trends.length === 0 ? (
          <p className="text-xs text-white/40">{t.earningsNoTrendsPeriod(period)}</p>
        ) : (
          <div className="space-y-2">
            {trends.map((trend, i) => {
              const maxAmount = Math.max(...trends.map(x => x.amount), 1);
              const pct = (trend.amount / maxAmount) * 100;
              return (
                <div key={i} className="flex items-center gap-3">
                  <span className="text-xs w-16 flex-shrink-0" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>
                    {new Date(trend.month).toLocaleDateString("en-US", { month: "short", year: "2-digit" })}
                  </span>
                  <div className="flex-1 h-4 rounded-full overflow-hidden" style={{ background: "rgba(255,255,255,0.05)" }}>
                    <div
                      className="h-full rounded-full"
                      style={{ width: `${pct}%`, background: "linear-gradient(to right, #D4007A, #E69138)" }}
                    />
                  </div>
                  <span className="text-xs font-medium text-white w-16 text-right">${trend.amount.toFixed(2)}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="glass-card-sm p-4 space-y-3">
        <p className="text-sm font-semibold text-white">{t.recentPayoutsTitle}</p>
        {payoutsLoading ? (
          <div className="space-y-2">
            {[0, 1, 2].map(i => <div key={i} className="h-10 rounded-lg bg-white/5 animate-pulse" />)}
          </div>
        ) : payouts.length === 0 ? (
          <p className="text-xs text-white/40">{t.recentPayoutsEmpty}</p>
        ) : (
          <div className="space-y-2">
            {payouts.map(p => (
              <div key={p.id} className="flex items-center justify-between py-2 border-b border-white/5 last:border-0">
                <div className="flex items-center gap-2">
                  {statusBadge(p.status, t)}
                  <div>
                    <p className="text-xs font-medium text-white">${Number(p.amount_usd).toFixed(2)}</p>
                    <p className="text-xs" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>{t.recentPayoutsUsdtTrc20}</p>
                  </div>
                </div>
                <span className="text-xs" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>
                  {p.requested_at
                    ? new Date(p.requested_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })
                    : '—'}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
