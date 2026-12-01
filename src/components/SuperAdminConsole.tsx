import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Building2,
  Users,
  DollarSign,
  AlertTriangle,
  Plus,
  RefreshCw,
  Search,
  ExternalLink,
  CalendarPlus,
  Ban,
  CheckCircle2,
  Edit3,
  Copy,
  Check,
  Database,
  ShieldCheck,
  X,
  KeyRound,
  Phone,
  Globe,
  Sparkles,
} from 'lucide-react';
import {
  DEFAULT_TENANT_ID,
  MULTI_TENANT_MIGRATION_SQL,
  SAAS_PLANS,
  SaasPlanKey,
  TenantRecord,
  TenantWithStats,
  fetchAllTenantsWithStats,
  generateStrongClientPassword,
  isUnlimitedPlan,
  renewTenantSubscription,
  sanitizeTenantSlug,
  toggleTenantSubscriptionStatus,
  updateTenantPlanAndBranding,
} from '../lib/tenantContext';
import {
  IssuedLoginCredentials,
  apiOnboardIspTenantWithOwner,
  apiResetTenantOwnerPassword,
} from '../lib/tenantUsersClient';
import { WhatsAppCredentialsModal } from './WhatsAppCredentialsModal';
import { useTenant } from '../context/TenantContext';
import { emitGlobalToast } from '../lib/whatsappRouting';

interface SuperAdminConsoleProps {
  onImpersonatedWorkspace?: (tenant: TenantRecord) => void;
}

export const SuperAdminConsole: React.FC<SuperAdminConsoleProps> = ({
  onImpersonatedWorkspace,
}) => {
  const { impersonateTenant, activeTenantId, isImpersonating, refreshTenant } = useTenant();

  const [tenants, setTenants] = useState<TenantWithStats[]>([]);
  const [totalSubsAll, setTotalSubsAll] = useState<number>(0);
  const [tableMissing, setTableMissing] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'SUSPENDED' | 'EXPIRING'>('ALL');
  const [busyTenantId, setBusyTenantId] = useState<string | null>(null);

  // SQL helper toggle
  const [showSqlDrawer, setShowSqlDrawer] = useState<boolean>(false);
  const [copiedSql, setCopiedSql] = useState<boolean>(false);

  // Onboard New ISP Tenant Modal state
  const [isOnboardOpen, setIsOnboardOpen] = useState<boolean>(false);
  const [onboardSubmitting, setOnboardSubmitting] = useState<boolean>(false);
  const [onboardError, setOnboardError] = useState<string | null>(null);
  const [newCompanyName, setNewCompanyName] = useState<string>('');
  const [newSlug, setNewSlug] = useState<string>('');
  const [slugTouched, setSlugTouched] = useState<boolean>(false);
  const [newOwnerName, setNewOwnerName] = useState<string>('');
  const [newHelpline, setNewHelpline] = useState<string>('+92 ');
  const [newTagline, setNewTagline] = useState<string>(
    'Carrier-Grade ISP Operations & MikroTik Automation'
  );
  const [newLogoUrl, setNewLogoUrl] = useState<string>('');
  const [newPlan, setNewPlan] = useState<SaasPlanKey>('STARTER');
  const [newMaxSubs, setNewMaxSubs] = useState<number>(SAAS_PLANS.STARTER.maxSubscribers);
  const [newMonthlyFee, setNewMonthlyFee] = useState<number>(SAAS_PLANS.STARTER.defaultMonthlyFee);
  const [newExpiryDate, setNewExpiryDate] = useState<string>(() => {
    const d = new Date();
    d.setMonth(d.getMonth() + 1);
    return d.toISOString().slice(0, 10);
  });
  const [newAdminUsername, setNewAdminUsername] = useState<string>('');
  const [ownerUsernameTouched, setOwnerUsernameTouched] = useState<boolean>(false);
  const [newAdminPassword, setNewAdminPassword] = useState<string>(() =>
    generateStrongClientPassword(12)
  );
  const [newAdminFullName, setNewAdminFullName] = useState<string>('');

  // Reset Owner Password Modal & WhatsApp Credentials Modal state
  const [resetOwnerTenant, setResetOwnerTenant] = useState<TenantWithStats | null>(null);
  const [resetOwnerPasswordVal, setResetOwnerPasswordVal] = useState<string>('');
  const [resetOwnerUsernameVal, setResetOwnerUsernameVal] = useState<string>('');
  const [isResettingOwner, setIsResettingOwner] = useState<boolean>(false);
  const [resetOwnerError, setResetOwnerError] = useState<string | null>(null);
  const [issuedCredentials, setIssuedCredentials] = useState<IssuedLoginCredentials | null>(null);
  const [issuedCredsTitle, setIssuedCredsTitle] = useState<string>('Copy WhatsApp Login Credentials');

  // Edit Plan & Branding Modal state
  const [editingTenant, setEditingTenant] = useState<TenantWithStats | null>(null);
  const [editSaving, setEditSaving] = useState<boolean>(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [editCompanyName, setEditCompanyName] = useState<string>('');
  const [editOwnerName, setEditOwnerName] = useState<string>('');
  const [editTagline, setEditTagline] = useState<string>('');
  const [editLogoUrl, setEditLogoUrl] = useState<string>('');
  const [editHelpline, setEditHelpline] = useState<string>('');
  const [editPlan, setEditPlan] = useState<SaasPlanKey>('STARTER');
  const [editMaxSubs, setEditMaxSubs] = useState<number>(250);
  const [editMonthlyFee, setEditMonthlyFee] = useState<number>(5000);
  const [editExpiryDate, setEditExpiryDate] = useState<string>('');

  const loadTenants = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const res = await fetchAllTenantsWithStats();
      setTenants(res.tenants);
      setTotalSubsAll(res.totalSubscribersAcrossAllTenants);
      setTableMissing(res.tableMissing);
      if (res.error) setLoadError(res.error);
    } catch (err: any) {
      setLoadError(err?.message || 'Failed to load SaaS tenants.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTenants();
  }, [loadTenants]);

  const kpis = useMemo(() => {
    const activeIsps = tenants.filter(
      (t) => String(t.subscription_status || '').toUpperCase() === 'ACTIVE' && !t.is_expired
    );
    const monthlyMrr = activeIsps.reduce((sum, t) => sum + (Number(t.monthly_saas_fee) || 0), 0);
    const expiringSoon = tenants.filter((t) => t.is_expiring_soon || t.is_expired);
    return {
      totalActiveIsps: activeIsps.length,
      totalIsps: tenants.length,
      totalSubscribers: totalSubsAll,
      monthlyMrr,
      expiringSoonCount: expiringSoon.length,
    };
  }, [tenants, totalSubsAll]);

  const filteredTenants = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tenants.filter((t) => {
      if (statusFilter === 'ACTIVE' && (t.subscription_status !== 'ACTIVE' || t.is_expired)) {
        return false;
      }
      if (statusFilter === 'SUSPENDED' && t.subscription_status !== 'SUSPENDED') {
        return false;
      }
      if (statusFilter === 'EXPIRING' && !t.is_expiring_soon && !t.is_expired) {
        return false;
      }
      if (!q) return true;
      return (
        t.company_name.toLowerCase().includes(q) ||
        t.id.toLowerCase().includes(q) ||
        String(t.owner_name || '').toLowerCase().includes(q) ||
        String(t.helpline_phone || '').toLowerCase().includes(q) ||
        String(t.plan_name || '').toLowerCase().includes(q)
      );
    });
  }, [tenants, searchQuery, statusFilter]);

  const handlePlanSelection = (planKey: SaasPlanKey, mode: 'onboard' | 'edit') => {
    const spec = SAAS_PLANS[planKey];
    if (mode === 'onboard') {
      setNewPlan(planKey);
      setNewMaxSubs(spec.maxSubscribers);
      setNewMonthlyFee(spec.defaultMonthlyFee);
    } else {
      setEditPlan(planKey);
      setEditMaxSubs(spec.maxSubscribers);
      setEditMonthlyFee(spec.defaultMonthlyFee);
    }
  };

  const resetOnboardForm = () => {
    setNewCompanyName('');
    setNewSlug('');
    setSlugTouched(false);
    setOwnerUsernameTouched(false);
    setNewOwnerName('');
    setNewHelpline('+92 ');
    setNewTagline('Carrier-Grade ISP Operations & MikroTik Automation');
    setNewLogoUrl('');
    setNewPlan('STARTER');
    setNewMaxSubs(SAAS_PLANS.STARTER.maxSubscribers);
    setNewMonthlyFee(SAAS_PLANS.STARTER.defaultMonthlyFee);
    const d = new Date();
    d.setMonth(d.getMonth() + 1);
    setNewExpiryDate(d.toISOString().slice(0, 10));
    setNewAdminUsername('');
    setNewAdminPassword(generateStrongClientPassword(12));
    setNewAdminFullName('');
    setOnboardError(null);
  };

  const suggestOwnerLoginId = (ownerNameVal: string, slugVal: string) => {
    const cleanSlug = sanitizeTenantSlug(slugVal) || '';
    if (!cleanSlug) return '';
    const firstPart = ownerNameVal
      .trim()
      .toLowerCase()
      .split(/\s+/)[0]
      ?.replace(/[^a-z0-9._-]/g, '');
    return `${firstPart || 'owner'}@${cleanSlug}`;
  };

  const handleCompanyNameChange = (val: string) => {
    setNewCompanyName(val);
    if (!slugTouched) {
      const autoSlug = sanitizeTenantSlug(val) || '';
      setNewSlug(autoSlug);
      if (autoSlug && !ownerUsernameTouched) {
        setNewAdminUsername(suggestOwnerLoginId(newOwnerName, autoSlug));
      }
    }
  };

  const handleOwnerNameChange = (val: string) => {
    setNewOwnerName(val);
    if (!ownerUsernameTouched && newSlug) {
      setNewAdminUsername(suggestOwnerLoginId(val, newSlug));
    }
  };

  const handleCreateTenant = async (e: React.FormEvent) => {
    e.preventDefault();
    setOnboardSubmitting(true);
    setOnboardError(null);
    try {
      const res = await apiOnboardIspTenantWithOwner({
        id: newSlug,
        company_name: newCompanyName,
        owner_name: newOwnerName || newAdminFullName || `${newCompanyName} Owner`,
        tagline: newTagline,
        logo_url: newLogoUrl,
        helpline_phone: newHelpline,
        plan_name: newPlan,
        max_subscribers: newMaxSubs,
        monthly_saas_fee: newMonthlyFee,
        expiry_date: newExpiryDate,
        owner_username: newAdminUsername.trim().toLowerCase(),
        owner_password: newAdminPassword.trim(),
      });
      if (!res.ok) {
        setOnboardError(res.error || 'Failed to onboard new ISP tenant.');
        if (res.tableMissing) setShowSqlDrawer(true);
        return;
      }
      emitGlobalToast(
        `ISP Tenant "${res.tenant?.company_name}" (@${res.tenant?.id}) onboarded with hashed Owner credentials!`,
        'success'
      );
      setIsOnboardOpen(false);
      resetOnboardForm();
      if (res.credentials) {
        setIssuedCredsTitle('ISP Onboarded — Copy WhatsApp Owner Credentials');
        setIssuedCredentials(res.credentials);
      }
      await loadTenants();
    } finally {
      setOnboardSubmitting(false);
    }
  };

  const handleOpenResetOwnerPassword = (t: TenantWithStats) => {
    setResetOwnerTenant(t);
    setResetOwnerError(null);
    setResetOwnerPasswordVal(generateStrongClientPassword(12));
    setResetOwnerUsernameVal(suggestOwnerLoginId(t.owner_name || 'owner', t.id));
  };

  const handleConfirmResetOwnerPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetOwnerTenant) return;
    setIsResettingOwner(true);
    setResetOwnerError(null);
    try {
      const res = await apiResetTenantOwnerPassword(resetOwnerTenant.id, {
        new_password: resetOwnerPasswordVal.trim() || undefined,
        owner_username: resetOwnerUsernameVal.trim().toLowerCase() || undefined,
      });
      if (!res.ok) {
        setResetOwnerError(res.error || 'Failed to reset Owner password.');
        if (res.tableMissing) setShowSqlDrawer(true);
        return;
      }
      emitGlobalToast(
        `Owner password reset & securely hashed for ${resetOwnerTenant.company_name}.`,
        'success'
      );
      setResetOwnerTenant(null);
      if (res.credentials) {
        setIssuedCredsTitle('Owner Password Reset — Copy WhatsApp Credentials');
        setIssuedCredentials(res.credentials);
      }
    } finally {
      setIsResettingOwner(false);
    }
  };

  const handleRenew = async (t: TenantWithStats) => {
    setBusyTenantId(t.id);
    try {
      const res = await renewTenantSubscription(t.id, 1);
      if (!res.ok) {
        emitGlobalToast(res.error || 'Failed to renew tenant subscription.', 'error');
        return;
      }
      emitGlobalToast(
        `Renewed ${t.company_name} (+1 Month). Status set to ACTIVE.`,
        'success'
      );
      await loadTenants();
      if (activeTenantId === t.id) await refreshTenant(t.id);
    } finally {
      setBusyTenantId(null);
    }
  };

  const handleToggleSuspend = async (t: TenantWithStats) => {
    const nextStatus = t.subscription_status === 'SUSPENDED' ? 'ACTIVE' : 'SUSPENDED';
    setBusyTenantId(t.id);
    try {
      const res = await toggleTenantSubscriptionStatus(t.id, nextStatus);
      if (!res.ok) {
        emitGlobalToast(res.error || 'Failed to update tenant status.', 'error');
        return;
      }
      emitGlobalToast(
        `${t.company_name} is now ${nextStatus}.`,
        nextStatus === 'ACTIVE' ? 'success' : 'warning'
      );
      await loadTenants();
      if (activeTenantId === t.id) await refreshTenant(t.id);
    } finally {
      setBusyTenantId(null);
    }
  };

  const handleOpenEdit = (t: TenantWithStats) => {
    setEditingTenant(t);
    setEditError(null);
    setEditCompanyName(t.company_name);
    setEditOwnerName(t.owner_name || '');
    setEditTagline(t.tagline || '');
    setEditLogoUrl(t.logo_url || '');
    setEditHelpline(t.helpline_phone || '');
    const planUpper = String(t.plan_name || 'STARTER').toUpperCase();
    setEditPlan(
      planUpper === 'ENTERPRISE' || planUpper === 'GROWTH' ? (planUpper as SaasPlanKey) : 'STARTER'
    );
    setEditMaxSubs(Number(t.max_subscribers) || 250);
    setEditMonthlyFee(Number(t.monthly_saas_fee) || 0);
    setEditExpiryDate(t.expiry_date ? t.expiry_date.slice(0, 10) : '');
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingTenant) return;
    setEditSaving(true);
    setEditError(null);
    try {
      const res = await updateTenantPlanAndBranding(editingTenant.id, {
        company_name: editCompanyName,
        owner_name: editOwnerName,
        tagline: editTagline,
        logo_url: editLogoUrl,
        helpline_phone: editHelpline,
        plan_name: editPlan,
        max_subscribers: editMaxSubs,
        monthly_saas_fee: editMonthlyFee,
        expiry_date: editExpiryDate || null,
      });
      if (!res.ok) {
        setEditError(res.error || 'Failed to save tenant updates.');
        return;
      }
      emitGlobalToast(`Updated plan limits & white-label branding for ${editCompanyName}.`, 'success');
      setEditingTenant(null);
      await loadTenants();
      if (activeTenantId === editingTenant.id) await refreshTenant(editingTenant.id);
    } finally {
      setEditSaving(false);
    }
  };

  const handleImpersonate = (t: TenantWithStats) => {
    impersonateTenant(t);
    emitGlobalToast(`Switched into ${t.company_name} (@${t.id}) ISP workspace.`, 'success');
    onImpersonatedWorkspace?.(t);
  };

  const handleCopySql = () => {
    navigator.clipboard?.writeText(MULTI_TENANT_MIGRATION_SQL);
    setCopiedSql(true);
    setTimeout(() => setCopiedSql(false), 2000);
  };

  return (
    <div className="space-y-6">
      {/* Header Strip */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-[#F8FAFC] dark:bg-slate-900/90 border border-[#D5DEE8] dark:border-slate-800 rounded-2xl p-5 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
        <div className="space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="p-2 rounded-xl bg-[#3B66F5] dark:bg-gradient-to-tr dark:from-indigo-600 dark:to-cyan-600 text-white">
              <Building2 className="w-5 h-5" />
            </div>
            <h1 className="text-lg sm:text-xl font-black text-[#1E293B] dark:text-white tracking-tight">
              SaaS Tenants Master Console
            </h1>
            <span className="px-2.5 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-[#E0E7FF] dark:bg-indigo-950 text-[#3730A3] dark:text-indigo-300 border border-[#C7D2FE] dark:border-indigo-800">
              SUPER ADMIN ONLY
            </span>
          </div>
          <p className="text-xs text-[#64748B] dark:text-slate-400">
            Onboard commercial ISP tenants, enforce subscriber quotas, manage SaaS renewals, and switch into any ISP workspace.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowSqlDrawer((prev) => !prev)}
            className="px-3 py-2 rounded-xl bg-[#F8FAFC] hover:bg-[#E2E8F0] dark:bg-slate-800 dark:hover:bg-slate-700 border border-[#CBD5E1] dark:border-slate-700 text-[#334155] dark:text-slate-200 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer"
          >
            <Database className="w-3.5 h-3.5 text-[#3730A3] dark:text-cyan-500" />
            <span>SQL Schema</span>
          </button>

          <button
            type="button"
            onClick={() => void loadTenants()}
            disabled={isLoading}
            className="px-3 py-2 rounded-xl bg-[#F8FAFC] hover:bg-[#E2E8F0] dark:bg-slate-800 dark:hover:bg-slate-700 border border-[#CBD5E1] dark:border-slate-700 text-[#334155] dark:text-slate-200 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            onClick={() => {
              resetOnboardForm();
              setIsOnboardOpen(true);
            }}
            className="px-4 py-2 rounded-xl bg-[#3B66F5] hover:bg-[#2F58E0] dark:bg-gradient-to-r dark:from-cyan-600 dark:to-indigo-600 dark:hover:from-cyan-500 dark:hover:to-indigo-500 text-white text-xs font-semibold flex items-center gap-1.5 dark:shadow-md dark:shadow-cyan-600/20 transition cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Onboard New ISP Tenant</span>
          </button>
        </div>
      </div>

      {/* Schema Missing Warning / SQL Migration Drawer */}
      {(tableMissing || showSqlDrawer) && (
        <div className="rounded-2xl border border-amber-500/40 bg-amber-950/30 dark:bg-amber-950/40 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-amber-800 dark:text-amber-300 text-xs font-bold">
              <Database className="w-4 h-4 shrink-0" />
              <span>
                {tableMissing
                  ? 'Supabase `tenants` table is not created yet — run this idempotent SQL migration in Supabase SQL Editor to enable full multi-tenant isolation:'
                  : 'Multi-Tenant Commercial SaaS PostgreSQL Migration Script'}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleCopySql}
                className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                {copiedSql ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedSql ? 'Copied SQL!' : 'Copy Migration SQL'}</span>
              </button>
              {!tableMissing && (
                <button
                  type="button"
                  onClick={() => setShowSqlDrawer(false)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
          <pre className="max-h-56 overflow-auto rounded-xl bg-slate-950 border border-slate-800 p-3 text-[11px] font-mono text-cyan-200 leading-relaxed">
            {MULTI_TENANT_MIGRATION_SQL}
          </pre>
        </div>
      )}

      {loadError && (
        <div className="p-3 rounded-xl bg-rose-950/60 border border-rose-700/60 text-rose-200 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
          <span>{loadError}</span>
        </div>
      )}

      {/* 4 SaaS KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              Total Active ISPs
            </span>
            <div className="p-2 rounded-xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
              <Building2 className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-black text-slate-900 dark:text-white tabular-nums">
              {kpis.totalActiveIsps}
            </span>
            <span className="text-xs text-slate-500 font-mono">/ {kpis.totalIsps} total</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              Total SaaS Subscribers
            </span>
            <div className="p-2 rounded-xl bg-cyan-500/15 text-cyan-600 dark:text-cyan-400">
              <Users className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-black text-slate-900 dark:text-white tabular-nums">
              {kpis.totalSubscribers.toLocaleString()}
            </span>
            <span className="text-xs text-slate-500 font-mono">across all ISPs</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              Monthly SaaS Revenue
            </span>
            <div className="p-2 rounded-xl bg-indigo-500/15 text-indigo-600 dark:text-indigo-400">
              <DollarSign className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline gap-1.5">
            <span className="text-2xl font-black text-emerald-600 dark:text-emerald-400 tabular-nums">
              Rs. {kpis.monthlyMrr.toLocaleString()}
            </span>
            <span className="text-xs text-slate-500 font-mono">/mo</span>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              Expiring Soon / Overdue
            </span>
            <div className="p-2 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400">
              <AlertTriangle className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span
              className={`text-2xl font-black tabular-nums ${
                kpis.expiringSoonCount > 0
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-slate-900 dark:text-white'
              }`}
            >
              {kpis.expiringSoonCount}
            </span>
            <span className="text-xs text-slate-500 font-mono">&le; 7 days or expired</span>
          </div>
        </div>
      </div>

      {/* Filter Toolbar & Tenants Table */}
      <div className="bg-[#F8FAFC] dark:bg-slate-900 border border-[#D5DEE8] dark:border-slate-800 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04)] overflow-hidden">
        <div className="p-4 border-b border-[#D5DEE8] dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-[#64748B] absolute left-3 top-2.5 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search ISP name, slug, owner, phone, or plan..."
              className="w-full pl-9 pr-3 py-2 rounded-xl bg-[#F1F5F9] dark:bg-slate-950 border border-[#CBD5E1] dark:border-slate-800 text-xs text-[#1E293B] dark:text-white focus:outline-none focus:border-[#3B66F5]"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {(['ALL', 'ACTIVE', 'EXPIRING', 'SUSPENDED'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1.5 rounded-lg font-semibold border transition cursor-pointer ${
                  statusFilter === st
                    ? 'bg-[#3B66F5] dark:bg-cyan-600 text-white border-[#3B66F5] dark:border-cyan-600'
                    : 'bg-[#F8FAFC] dark:bg-slate-800 text-[#334155] dark:text-slate-300 border-[#CBD5E1] dark:border-slate-700 hover:bg-[#E2E8F0] dark:hover:bg-slate-700'
                }`}
              >
                {st === 'ALL'
                  ? 'All ISPs'
                  : st === 'ACTIVE'
                  ? 'Active'
                  : st === 'EXPIRING'
                  ? 'Expiring / Expired'
                  : 'Suspended'}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 dark:bg-slate-950/70 border-b border-slate-200 dark:border-slate-800 text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400">
                <th className="px-4 py-3">ISP Tenant &amp; Branding</th>
                <th className="px-4 py-3">Owner &amp; Helpline</th>
                <th className="px-4 py-3">Plan &amp; Subscriber Quota</th>
                <th className="px-4 py-3">SaaS Fee</th>
                <th className="px-4 py-3">Status &amp; Expiry</th>
                <th className="px-4 py-3 text-right">Quick Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800/80">
              {filteredTenants.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-slate-500">
                    {isLoading ? 'Loading ISP tenants...' : 'No ISP tenants match your filter.'}
                  </td>
                </tr>
              ) : (
                filteredTenants.map((t) => {
                  const unlimited = isUnlimitedPlan(t);
                  const usagePct = unlimited
                    ? 0
                    : Math.min(100, Math.round((t.subscriber_count / Math.max(1, t.max_subscribers)) * 100));
                  const isCurrentWorkspace = activeTenantId === t.id && isImpersonating;
                  const isBusy = busyTenantId === t.id;
                  const formattedExp = t.expiry_date
                    ? new Date(t.expiry_date).toLocaleDateString(undefined, {
                        year: 'numeric',
                        month: 'short',
                        day: 'numeric',
                      })
                    : 'No Expiry';

                  return (
                    <tr
                      key={t.id}
                      className={`hover:bg-slate-50/80 dark:hover:bg-slate-800/30 transition ${
                        isCurrentWorkspace ? 'bg-indigo-50/60 dark:bg-indigo-950/20' : ''
                      }`}
                    >
                      <td className="px-4 py-3.5">
                        <div className="flex items-center gap-3">
                          {t.logo_url ? (
                            <img
                              src={t.logo_url}
                              alt={t.company_name}
                              className="w-9 h-9 rounded-xl object-cover border border-slate-200 dark:border-slate-700 bg-white shrink-0"
                            />
                          ) : (
                            <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-cyan-600 to-indigo-600 text-white font-black flex items-center justify-center text-sm shrink-0">
                              {t.company_name.slice(0, 2).toUpperCase()}
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-bold text-slate-900 dark:text-white truncate">
                                {t.company_name}
                              </span>
                              {t.id === DEFAULT_TENANT_ID && (
                                <span className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold bg-cyan-100 dark:bg-cyan-950 text-cyan-700 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-800">
                                  MASTER
                                </span>
                              )}
                              {isCurrentWorkspace && (
                                <span className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold bg-indigo-600 text-white">
                                  ACTIVE VIEW
                                </span>
                              )}
                            </div>
                            <span className="text-[11px] font-mono text-slate-500">
                              @{t.id} &bull; {t.staff_count} staff
                            </span>
                          </div>
                        </div>
                      </td>

                      <td className="px-4 py-3.5">
                        <div className="font-semibold text-slate-800 dark:text-slate-200">
                          {t.owner_name || '—'}
                        </div>
                        <div className="text-[11px] font-mono text-slate-500 flex items-center gap-1">
                          <Phone className="w-3 h-3 text-emerald-500" />
                          <span>{t.helpline_phone || 'Not set'}</span>
                        </div>
                      </td>

                      <td className="px-4 py-3.5 min-w-[190px]">
                        <div className="flex items-center justify-between text-[11px] font-mono mb-1">
                          <span className="font-bold text-cyan-700 dark:text-cyan-300">
                            {t.plan_name}
                          </span>
                          <span className="text-slate-600 dark:text-slate-300 font-bold">
                            {t.subscriber_count.toLocaleString()} /{' '}
                            {unlimited ? 'Unlimited' : t.max_subscribers.toLocaleString()}
                          </span>
                        </div>
                        <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all ${
                              unlimited
                                ? 'bg-indigo-500 w-1/3'
                                : usagePct >= 95
                                ? 'bg-rose-500'
                                : usagePct >= 80
                                ? 'bg-amber-500'
                                : 'bg-emerald-500'
                            }`}
                            style={unlimited ? undefined : { width: `${usagePct}%` }}
                          />
                        </div>
                      </td>

                      <td className="px-4 py-3.5 font-mono font-bold text-slate-900 dark:text-white whitespace-nowrap">
                        Rs. {Number(t.monthly_saas_fee || 0).toLocaleString()}
                        <span className="text-[10px] text-slate-500 font-normal">/mo</span>
                      </td>

                      <td className="px-4 py-3.5 whitespace-nowrap">
                        <div className="flex flex-col gap-1">
                          <span
                            className={`inline-flex items-center gap-1 w-fit px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold border ${
                              t.subscription_status === 'SUSPENDED'
                                ? 'bg-[#FEE2E2] dark:bg-rose-950 text-[#991B1B] dark:text-rose-300 border-[#FECACA] dark:border-rose-800'
                                : t.is_expired
                                ? 'bg-[#FEE2E2] dark:bg-rose-950 text-[#991B1B] dark:text-rose-300 border-[#FECACA] dark:border-rose-800'
                                : t.is_expiring_soon
                                ? 'bg-[#FEF3C7] dark:bg-amber-950 text-[#92400E] dark:text-amber-300 border-[#FDE68A] dark:border-amber-800'
                                : 'bg-[#DCFCE7] dark:bg-emerald-950 text-[#166534] dark:text-emerald-300 border-[#BBF7D0] dark:border-emerald-800'
                            }`}
                          >
                            {t.subscription_status === 'SUSPENDED'
                              ? 'SUSPENDED'
                              : t.is_expired
                              ? 'EXPIRED'
                              : t.is_expiring_soon
                              ? `EXPIRES IN ${t.days_until_expiry}d`
                              : 'ACTIVE'}
                          </span>
                          <span className="text-[10px] font-mono text-[#64748B]">
                            Exp: {formattedExp}
                          </span>
                        </div>
                      </td>

                      <td className="px-4 py-3.5">
                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleImpersonate(t)}
                            disabled={isBusy}
                            className="px-2.5 py-1.5 rounded-lg bg-[#3B66F5] hover:bg-[#2F58E0] dark:bg-indigo-600 dark:hover:bg-indigo-500 text-white text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer"
                            title={`Switch into ${t.company_name} workspace`}
                          >
                            <ExternalLink className="w-3 h-3" />
                            <span>Switch Into ISP</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleRenew(t)}
                            disabled={isBusy}
                            className="px-2.5 py-1.5 rounded-lg bg-[#ECFDF5] hover:bg-[#D1FAE5] text-[#065F46] border border-[#A7F3D0] dark:bg-emerald-600/15 dark:hover:bg-emerald-600/25 dark:text-emerald-300 dark:border-emerald-500/40 text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer"
                            title="Extend expiry by +1 Month and set status ACTIVE"
                          >
                            <CalendarPlus className="w-3 h-3" />
                            <span>Renew +1M</span>
                          </button>

                          {t.id !== DEFAULT_TENANT_ID && (
                            <button
                              type="button"
                              onClick={() => void handleToggleSuspend(t)}
                              disabled={isBusy}
                              className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold flex items-center gap-1 border transition cursor-pointer ${
                                t.subscription_status === 'SUSPENDED'
                                  ? 'bg-[#E0E7FF] hover:bg-[#C7D2FE] text-[#3730A3] border-[#C7D2FE] dark:bg-cyan-600/15 dark:hover:bg-cyan-600/25 dark:text-cyan-300 dark:border-cyan-500/40'
                                  : 'bg-[#FEF2F2] hover:bg-[#FEE2E2] text-[#991B1B] border-[#FECACA] dark:bg-rose-600/15 dark:hover:bg-rose-600/25 dark:text-rose-300 dark:border-rose-500/40'
                              }`}
                            >
                              {t.subscription_status === 'SUSPENDED' ? (
                                <>
                                  <CheckCircle2 className="w-3 h-3" />
                                  <span>Activate</span>
                                </>
                              ) : (
                                <>
                                  <Ban className="w-3 h-3" />
                                  <span>Suspend</span>
                                </>
                              )}
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => handleOpenResetOwnerPassword(t)}
                            disabled={isBusy}
                            className="px-2.5 py-1.5 rounded-lg bg-[#FEF3C7] hover:bg-[#FDE68A] text-[#92400E] border border-[#FDE68A] dark:bg-amber-600/15 dark:hover:bg-amber-600/25 dark:text-amber-300 dark:border-amber-500/40 text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer"
                            title="Reset ISP Owner Password & Copy WhatsApp Login Credentials"
                          >
                            <KeyRound className="w-3 h-3" />
                            <span>Reset Owner Password</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => handleOpenEdit(t)}
                            disabled={isBusy}
                            className="px-2.5 py-1.5 rounded-lg bg-[#F8FAFC] hover:bg-[#E2E8F0] dark:bg-slate-800 dark:hover:bg-slate-700 text-[#334155] dark:text-slate-200 border border-[#CBD5E1] dark:border-slate-700 text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer"
                            title="Edit Plan Limits & Branding"
                          >
                            <Edit3 className="w-3 h-3" />
                            <span>Edit Limits</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ONBOARD NEW ISP TENANT MODAL */}
      {isOnboardOpen && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto">
          <div className="w-full max-w-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden my-auto">
            <div className="px-5 py-4 bg-gradient-to-r from-cyan-950 via-slate-900 to-indigo-950 border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Sparkles className="w-5 h-5 text-cyan-400" />
                <div>
                  <h2 className="text-sm font-black text-white">Onboard New ISP Tenant</h2>
                  <p className="text-[11px] text-slate-400">
                    Creates isolated tenant branding, subscription limits, and initial ISP Master Admin login
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsOnboardOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateTenant} className="p-5 space-y-5 max-h-[82vh] overflow-y-auto text-xs">
              {onboardError && (
                <div className="p-3 rounded-xl bg-rose-950/70 border border-rose-700 text-rose-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{onboardError}</span>
                </div>
              )}

              {/* Section 1: ISP Identity & White-Label Branding */}
              <div className="space-y-3">
                <div className="text-[11px] font-mono font-bold uppercase text-cyan-600 dark:text-cyan-400 flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5" />
                  <span>1. ISP Company &amp; White-Label Branding</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      ISP Company Name *
                    </label>
                    <input
                      type="text"
                      required
                      value={newCompanyName}
                      onChange={(e) => handleCompanyNameChange(e.target.value)}
                      placeholder="e.g. Fast Fiber Broadband"
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Tenant Slug (`id`) *
                    </label>
                    <input
                      type="text"
                      required
                      value={newSlug}
                      onChange={(e) => {
                        setSlugTouched(true);
                        setNewSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''));
                      }}
                      placeholder="e.g. fast-fiber"
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      ISP Owner Name *
                    </label>
                    <input
                      type="text"
                      required
                      value={newOwnerName}
                      onChange={(e) => handleOwnerNameChange(e.target.value)}
                      placeholder="e.g. Ali Raza"
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Support Helpline / WhatsApp *
                    </label>
                    <input
                      type="text"
                      required
                      value={newHelpline}
                      onChange={(e) => setNewHelpline(e.target.value)}
                      placeholder="+92 300 1234567"
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Portal Tagline
                    </label>
                    <input
                      type="text"
                      value={newTagline}
                      onChange={(e) => setNewTagline(e.target.value)}
                      placeholder="Ultra-Fast FTTH Broadband Network"
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Logo URL (Optional https://)
                    </label>
                    <input
                      type="url"
                      value={newLogoUrl}
                      onChange={(e) => setNewLogoUrl(e.target.value)}
                      placeholder="https://cdn.example.com/logo.png"
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>
              </div>

              {/* Section 2: SaaS Commercial Plan */}
              <div className="space-y-3 pt-3 border-t border-slate-200 dark:border-slate-800">
                <div className="text-[11px] font-mono font-bold uppercase text-indigo-600 dark:text-indigo-400 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>2. Commercial SaaS Plan &amp; Quotas</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {(['STARTER', 'GROWTH', 'ENTERPRISE'] as SaasPlanKey[]).map((pk) => {
                    const spec = SAAS_PLANS[pk];
                    const selected = newPlan === pk;
                    return (
                      <button
                        key={pk}
                        type="button"
                        onClick={() => handlePlanSelection(pk, 'onboard')}
                        className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                          selected
                            ? 'bg-indigo-600/15 border-indigo-500 text-indigo-700 dark:text-indigo-200 ring-1 ring-indigo-500'
                            : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:border-slate-400'
                        }`}
                      >
                        <div className="font-black text-xs">{pk}</div>
                        <div className="text-[11px] font-mono opacity-80">
                          {spec.isUnlimited ? 'Unlimited Subs' : `Up to ${spec.maxSubscribers} Subs`}
                        </div>
                        <div className="text-[11px] font-mono font-bold text-emerald-600 dark:text-emerald-400 mt-1">
                          Rs. {spec.defaultMonthlyFee.toLocaleString()}/mo
                        </div>
                      </button>
                    );
                  })}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Max Subscribers Limit
                    </label>
                    <input
                      type="number"
                      min={1}
                      required
                      value={newMaxSubs}
                      onChange={(e) => setNewMaxSubs(Number(e.target.value))}
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Monthly SaaS Fee (Rs.)
                    </label>
                    <input
                      type="number"
                      min={0}
                      required
                      value={newMonthlyFee}
                      onChange={(e) => setNewMonthlyFee(Number(e.target.value))}
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Subscription Expiry Date
                    </label>
                    <input
                      type="date"
                      required
                      value={newExpiryDate}
                      onChange={(e) => setNewExpiryDate(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>
              </div>

              {/* Section 3: Initial ISP Owner Account (`tenant_users`, hashed password) */}
              <div className="space-y-3 pt-3 border-t border-slate-200 dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[11px] font-mono font-bold uppercase text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
                    <KeyRound className="w-3.5 h-3.5" />
                    <span>3. ISP Owner Credentials (Hashed via scrypt in `tenant_users`)</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setNewAdminPassword(generateStrongClientPassword(12))}
                    className="px-2.5 py-1 rounded-lg bg-emerald-600/15 hover:bg-emerald-600/25 border border-emerald-500/40 text-emerald-700 dark:text-emerald-300 text-[11px] font-bold flex items-center gap-1 cursor-pointer transition"
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>Auto-Generate Strong Password</span>
                  </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Owner Username / Login ID *
                    </label>
                    <input
                      type="text"
                      required
                      value={newAdminUsername}
                      onChange={(e) => {
                        setOwnerUsernameTouched(true);
                        setNewAdminUsername(e.target.value.toLowerCase().replace(/\s+/g, ''));
                      }}
                      placeholder="e.g. ali@almadina"
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Initial Password *
                    </label>
                    <input
                      type="text"
                      required
                      minLength={8}
                      value={newAdminPassword}
                      onChange={(e) => setNewAdminPassword(e.target.value)}
                      placeholder="Min 8 characters"
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-emerald-700 dark:text-emerald-300 focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  After creating the tenant, a <strong>Copy WhatsApp Login Credentials</strong> modal will open immediately for 1-click delivery.
                </p>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsOnboardOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={onboardSubmitting}
                  className="px-5 py-2 rounded-xl bg-gradient-to-r from-cyan-600 to-indigo-600 hover:from-cyan-500 hover:to-indigo-500 disabled:opacity-50 text-white font-bold flex items-center gap-2 cursor-pointer"
                >
                  {onboardSubmitting ? 'Creating ISP Workspace...' : 'Create ISP Tenant & Admin'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* EDIT PLAN LIMITS & BRANDING MODAL */}
      {editingTenant && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto">
          <div className="w-full max-w-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden my-auto">
            <div className="px-5 py-4 bg-slate-950 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-black text-white">
                  Edit Plan Limits &amp; Branding — {editingTenant.company_name}
                </h2>
                <p className="text-[11px] font-mono text-slate-400">Tenant ID: @{editingTenant.id}</p>
              </div>
              <button
                type="button"
                onClick={() => setEditingTenant(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveEdit} className="p-5 space-y-4 text-xs max-h-[80vh] overflow-y-auto">
              {editError && (
                <div className="p-3 rounded-xl bg-rose-950/70 border border-rose-700 text-rose-200">
                  {editError}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Company Name
                  </label>
                  <input
                    type="text"
                    required
                    value={editCompanyName}
                    onChange={(e) => setEditCompanyName(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Owner Name
                  </label>
                  <input
                    type="text"
                    value={editOwnerName}
                    onChange={(e) => setEditOwnerName(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Helpline Phone
                  </label>
                  <input
                    type="text"
                    value={editHelpline}
                    onChange={(e) => setEditHelpline(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Logo URL (https://)
                  </label>
                  <input
                    type="url"
                    value={editLogoUrl}
                    onChange={(e) => setEditLogoUrl(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    White-Label Tagline
                  </label>
                  <input
                    type="text"
                    value={editTagline}
                    onChange={(e) => setEditTagline(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                {(['STARTER', 'GROWTH', 'ENTERPRISE'] as SaasPlanKey[]).map((pk) => (
                  <button
                    key={pk}
                    type="button"
                    onClick={() => handlePlanSelection(pk, 'edit')}
                    className={`py-2 px-3 rounded-xl border font-bold text-center cursor-pointer transition ${
                      editPlan === pk
                        ? 'bg-indigo-600 text-white border-indigo-500'
                        : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    {pk}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Max Subscribers
                  </label>
                  <input
                    type="number"
                    min={1}
                    required
                    value={editMaxSubs}
                    onChange={(e) => setEditMaxSubs(Number(e.target.value))}
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Monthly SaaS Fee (Rs.)
                  </label>
                  <input
                    type="number"
                    min={0}
                    required
                    value={editMonthlyFee}
                    onChange={(e) => setEditMonthlyFee(Number(e.target.value))}
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Expiry Date
                  </label>
                  <input
                    type="date"
                    value={editExpiryDate}
                    onChange={(e) => setEditExpiryDate(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setEditingTenant(null)}
                  className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={editSaving}
                  className="px-5 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white font-bold cursor-pointer"
                >
                  {editSaving ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* RESET ISP OWNER PASSWORD MODAL */}
      {resetOwnerTenant && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden">
            <div className="px-5 py-4 bg-slate-950 border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-amber-400" />
                <div>
                  <h2 className="text-sm font-black text-white">
                    Reset Owner Password — {resetOwnerTenant.company_name}
                  </h2>
                  <p className="text-[11px] font-mono text-slate-400">
                    Tenant: @{resetOwnerTenant.id}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setResetOwnerTenant(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmResetOwnerPassword} className="p-5 space-y-4 text-xs">
              {resetOwnerError && (
                <div className="p-3 rounded-xl bg-rose-950/70 border border-rose-700 text-rose-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{resetOwnerError}</span>
                </div>
              )}

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="font-semibold text-slate-700 dark:text-slate-300">
                    New Owner Password *
                  </label>
                  <button
                    type="button"
                    onClick={() => setResetOwnerPasswordVal(generateStrongClientPassword(12))}
                    className="text-[11px] font-bold text-cyan-600 dark:text-cyan-400 hover:underline flex items-center gap-1 cursor-pointer"
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>Auto-Generate Strong</span>
                  </button>
                </div>
                <input
                  type="text"
                  required
                  minLength={8}
                  value={resetOwnerPasswordVal}
                  onChange={(e) => setResetOwnerPasswordVal(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-emerald-700 dark:text-emerald-300 focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Fallback Owner Login ID (if provisioning first time)
                </label>
                <input
                  type="text"
                  value={resetOwnerUsernameVal}
                  onChange={(e) =>
                    setResetOwnerUsernameVal(e.target.value.toLowerCase().replace(/\s+/g, ''))
                  }
                  placeholder={`owner@${resetOwnerTenant.id}`}
                  className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 font-mono text-slate-900 dark:text-white focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setResetOwnerTenant(null)}
                  className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isResettingOwner}
                  className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white font-bold cursor-pointer"
                >
                  {isResettingOwner ? 'Hashing Password...' : 'Reset & Copy Credentials'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ONE-TIME COPY WHATSAPP LOGIN CREDENTIALS MODAL */}
      <WhatsAppCredentialsModal
        credentials={issuedCredentials}
        title={issuedCredsTitle}
        onClose={() => setIssuedCredentials(null)}
      />
    </div>
  );
};
