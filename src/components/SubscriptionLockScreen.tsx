import React from 'react';
import { ShieldAlert, PhoneCall, CalendarClock, LogOut, RefreshCw, Building2 } from 'lucide-react';
import { TenantRecord, TenantSubscriptionCheck } from '../lib/tenantContext';
import { UserAccount } from '../types/auth';

interface SubscriptionLockScreenProps {
  tenant: TenantRecord;
  gate: TenantSubscriptionCheck;
  currentUser: UserAccount;
  onRefresh: () => void;
  onLogout: () => void;
  isRefreshing?: boolean;
}

export const SubscriptionLockScreen: React.FC<SubscriptionLockScreenProps> = ({
  tenant,
  gate,
  currentUser,
  onRefresh,
  onLogout,
  isRefreshing = false,
}) => {
  const formattedExpiry = tenant.expiry_date
    ? new Date(tenant.expiry_date).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      })
    : 'Expired';

  const statusBadge =
    gate.reason === 'SUSPENDED' ? 'ACCOUNT SUSPENDED' : 'SUBSCRIPTION EXPIRED';

  return (
    <div className="min-h-screen w-full bg-slate-950 text-slate-100 flex items-center justify-center p-4 sm:p-6 relative overflow-hidden">
      <div className="absolute -top-24 -left-24 w-96 h-96 bg-rose-600/15 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute -bottom-24 -right-24 w-96 h-96 bg-amber-600/10 rounded-full blur-3xl pointer-events-none" />

      <div className="w-full max-w-lg bg-slate-900/95 border border-rose-500/30 rounded-2xl shadow-2xl p-6 sm:p-8 space-y-6 relative z-10">
        <div className="flex flex-col items-center text-center space-y-3">
          <div className="w-16 h-16 rounded-2xl bg-rose-500/15 border border-rose-500/40 flex items-center justify-center text-rose-400 shadow-lg shadow-rose-950/50">
            <ShieldAlert className="w-8 h-8" />
          </div>

          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-rose-950 border border-rose-700/70 text-rose-300 text-[11px] font-mono font-bold tracking-wider">
            {statusBadge}
          </span>

          <h1 className="text-lg sm:text-xl font-black text-white leading-snug">
            SaaS Subscription Expired / Suspended — Contact Platform Administrator to Renew
          </h1>

          <p className="text-xs sm:text-sm text-slate-400 leading-relaxed">
            Access to the <strong className="text-slate-200">{tenant.company_name}</strong> workspace
            is temporarily locked until your commercial ISP SaaS plan is renewed or reactivated by
            the platform administrator.
          </p>
        </div>

        <div className="rounded-xl bg-slate-950/90 border border-slate-800 p-4 space-y-2.5 text-xs font-mono">
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400 flex items-center gap-1.5">
              <Building2 className="w-3.5 h-3.5 text-cyan-400" />
              ISP Workspace:
            </span>
            <span className="text-white font-bold">
              {tenant.company_name} <span className="text-slate-500">(@{tenant.id})</span>
            </span>
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400 flex items-center gap-1.5">
              <CalendarClock className="w-3.5 h-3.5 text-amber-400" />
              Plan &amp; Expiry:
            </span>
            <span className="text-rose-300 font-bold">
              {tenant.plan_name} &bull; {formattedExpiry}
            </span>
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400 flex items-center gap-1.5">
              <PhoneCall className="w-3.5 h-3.5 text-emerald-400" />
              Platform Helpline:
            </span>
            <span className="text-emerald-300 font-bold">
              {tenant.helpline_phone || '+92 51 111-968-846'}
            </span>
          </div>

          <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between text-[11px] text-slate-500">
            <span>Signed in as: @{currentUser.username}</span>
            <span>Role: {currentUser.role}</span>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row items-center gap-3">
          <button
            type="button"
            onClick={onRefresh}
            disabled={isRefreshing}
            className="w-full sm:flex-1 py-2.5 px-4 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-60 text-white text-xs font-bold flex items-center justify-center gap-2 transition cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span>{isRefreshing ? 'Checking Status...' : 'Re-check Subscription'}</span>
          </button>

          <button
            type="button"
            onClick={onLogout}
            className="w-full sm:w-auto py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-rose-900/70 border border-slate-700 hover:border-rose-700 text-slate-200 hover:text-rose-100 text-xs font-bold flex items-center justify-center gap-2 transition cursor-pointer"
          >
            <LogOut className="w-4 h-4 text-rose-400" />
            <span>Sign Out</span>
          </button>
        </div>
      </div>
    </div>
  );
};
