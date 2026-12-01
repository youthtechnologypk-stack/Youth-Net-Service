import React, { useState, useEffect, useMemo } from 'react';
import {
  Network,
  Activity,
  Server,
  CreditCard,
  AlertTriangle,
  Smartphone,
  Code2,
  Play,
  RotateCw,
  Radio,
  PlusCircle,
  Megaphone,
  Shield,
  ShieldCheck,
  ShieldAlert,
  Users,
  Layers,
  Settings,
  Menu,
  X,
  LogOut,
  User,
  Gauge,
  Wallet,
  MapPin,
  Package,
  Building2,
  MessageSquare,
  Wrench,
  Upload,
  Receipt,
} from 'lucide-react';
import { useISP } from '../context/ISPContext';
import { SystemRole, UserAccount } from '../types/auth';
import { Invoice } from '../types/isp';
import { GlobalSearchBar } from './GlobalSearchBar';
import { PWAInstallPrompt } from './PWAInstallPrompt';
import { ThemeToggle } from './ThemeToggle';
import { getStoredUser } from '../lib/auth';
import { StaffPermissions, resolveStaffPermissions } from '../lib/staffPermissions';
import { supabase, SupabasePortalUser } from '../services/supabaseClient';
import { getResellerTier, isResellerUser, resolveResellerScope } from '../lib/resellerEngine';
import { useTenant } from '../context/TenantContext';
import { isSuperAdminUser } from '../lib/tenantContext';

export type ActiveTab =
  | 'saas_tenants'
  | 'noc'
  | 'capacity'
  | 'operations'
  | 'dealers'
  | 'mikrotik'
  | 'olt'
  | 'fiber_gis'
  | 'field_materials'
  | 'billing'
  | 'daily_cash_report'
  | 'profit_expenses'
  | 'inventory'
  | 'complaints'
  | 'mobile'
  | 'users'
  | 'permissions'
  | 'architecture'
  | 'settings'
  | 'logs'
  | 'whatsapp_gateway'
  | 'agent_portal'
  | 'client_portal';

interface HeaderProps {
  activeTab: ActiveTab;
  setActiveTab: (tab: ActiveTab) => void;
  onOpenProvisionModal: () => void;
  onOpenBulkCsvModal?: () => void;
  onOpenMikrotikAutoImportModal?: () => void;
  onOpenOutageModal: () => void;
  onOpenTicketModal: () => void;
  onOpenAddRouterModal?: () => void;
  onOpenPaymentModal?: (invoice: Invoice) => void;
  onOpenReceiptModal?: (invoice: Invoice) => void;
  currentRole?: SystemRole;
  onSwitchRole?: (role: SystemRole) => void;
  currentUser?: UserAccount | null;
  onLogout?: () => void;
  isSidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  canAccessGisMap?: boolean;
  staffPermissions?: StaffPermissions;
  offlineModeStatus?: {
    isOfflineOrBlocked: boolean;
    isAutoSyncing: boolean;
    queuedCount: number;
    onRetrySync?: () => void;
  };
}

export const Header: React.FC<HeaderProps> = ({
  activeTab,
  setActiveTab,
  onOpenProvisionModal,
  onOpenBulkCsvModal,
  onOpenMikrotikAutoImportModal,
  onOpenOutageModal,
  onOpenTicketModal,
  onOpenAddRouterModal,
  onOpenPaymentModal,
  onOpenReceiptModal,
  currentRole,
  onSwitchRole,
  currentUser,
  onLogout,
  isSidebarOpen,
  onToggleSidebar,
  canAccessGisMap,
  staffPermissions,
  offlineModeStatus,
}) => {
  const perms = staffPermissions || resolveStaffPermissions(currentUser, currentRole);
  const effectiveCanAccessGisMap =
    canAccessGisMap !== undefined ? canAccessGisMap : perms.gis_map !== 'none';
  const {
    routers,
    selectedRouterId,
    setSelectedRouterId,
    runMonthlyBillingCron,
    runOverdueScanCron,
    isTrafficStreaming,
    setIsTrafficStreaming,
    lastCronMessage,
    activeSessions,
    complaints,
  } = useISP();

  const pendingSlaCount = complaints.filter(
    (c) => (c.priority === 'critical' || c.priority === 'high') && c.status !== 'resolved'
  ).length;

  const { tenant } = useTenant();
  const brandName = tenant.company_name || 'Youth Net Service';
  const brandTagline = tenant.tagline || 'Carrier-Grade ISP Operations & MikroTik Automation';

  const currentRouter = routers.find((r) => r.id === selectedRouterId) || routers[0];
  const activeUser = currentUser || getStoredUser();
  const effectiveRole = currentUser?.role || activeUser?.role || currentRole || 'ADMIN';
  const canSeeSuperAdminConsole = isSuperAdminUser(activeUser) || effectiveRole === 'SUPER_ADMIN';
  const isAdminTier = effectiveRole === 'ADMIN' || effectiveRole === 'SUPER_ADMIN';
  const isClient =
    currentUser?.role === 'CLIENT' ||
    activeUser?.role === 'CLIENT' ||
    currentRole === 'CLIENT' ||
    effectiveRole === 'CLIENT';
  const isAgent =
    currentUser?.role === 'AGENT' ||
    activeUser?.role === 'AGENT' ||
    currentRole === 'AGENT' ||
    effectiveRole === 'AGENT';
  const isResellerSession =
    isResellerUser(activeUser) ||
    currentRole === 'DEALER' ||
    currentRole === 'SUB_DEALER' ||
    effectiveRole === 'DEALER' ||
    effectiveRole === 'SUB_DEALER';
  const resellerTier =
    getResellerTier(activeUser) ||
    (currentRole === 'DEALER' || effectiveRole === 'DEALER' ? 'DEALER' : 'SUB_DEALER');

  const [resellerPortalRows, setResellerPortalRows] = useState<SupabasePortalUser[]>([]);
  const [isHeaderScopeReady, setIsHeaderScopeReady] = useState<boolean>(!isResellerSession);

  useEffect(() => {
    if (!isResellerSession) {
      setIsHeaderScopeReady(true);
      return;
    }

    let cancelled = false;
    setIsHeaderScopeReady(false);

    const loadScope = async () => {
      try {
        const { data } = await supabase.from('portal_users').select('*');
        if (!cancelled && Array.isArray(data)) {
          setResellerPortalRows(data as SupabasePortalUser[]);
        }
      } catch {
        // fail closed with empty list
      } finally {
        if (!cancelled) setIsHeaderScopeReady(true);
      }
    };

    void loadScope();

    const ch = supabase
      .channel('header_reseller_online_scope')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'portal_users' }, () => {
        void loadScope();
      })
      .subscribe();

    return () => {
      cancelled = true;
      supabase.removeChannel(ch);
    };
  }, [isResellerSession, activeUser?.id]);

  const scopedOnlineUsersCount = useMemo(() => {
    if (!isResellerSession) return (activeSessions || []).length;
    if (!isHeaderScopeReady) return 0;
    const scope = resolveResellerScope(activeUser, resellerPortalRows);
    const allowedSet = scope.allowedSubscriberUsernames;
    if (!allowedSet) return 0;
    return (activeSessions || []).filter((s) => {
      const uname = String(s?.username || '').trim().toLowerCase();
      return Boolean(uname && allowedSet.has(uname));
    }).length;
  }, [isResellerSession, isHeaderScopeReady, activeUser, resellerPortalRows, activeSessions]);

  const getTabClassName = (tab: ActiveTab, themeColor: 'cyan' | 'indigo' = 'cyan') => {
    const isActive = activeTab === tab;
    if (isActive) {
      if (themeColor === 'indigo') {
        return 'bg-[#3B66F5] text-white border border-[#3B66F5] dark:bg-indigo-500/20 dark:text-indigo-300 dark:border-indigo-400/60 dark:shadow-[0_0_15px_rgba(99,102,241,0.18)] shadow-none font-semibold';
      }
      return 'bg-[#3B66F5] text-white border border-[#3B66F5] dark:bg-sky-500/20 dark:text-sky-300 dark:border-sky-400/60 dark:shadow-[0_0_15px_rgba(56,189,248,0.18)] shadow-none font-semibold';
    }
    return 'text-[#475569] dark:text-slate-200 hover:text-[#1E293B] dark:hover:text-white hover:bg-[#E2E8F0]/75 dark:hover:bg-slate-800/70 border border-transparent';
  };

  // ==========================================================================
  // ISOLATED CLIENT PORTAL HEADER (Zero Internal Telemetry & No Admin Tools)
  // Only shows: Company Logo ("Youth Net"), Client Account Name badge, "Install App", and "Logout"
  // ==========================================================================
  if (isClient) {
    return (
      <header className="bg-[#F8FAFC]/95 dark:bg-slate-950 border-b border-[#D5DEE8] dark:border-slate-800 text-[#1E293B] dark:text-slate-100 sticky top-0 z-40 backdrop-blur-md shadow-[0_1px_2px_rgba(15,23,42,0.04)] dark:shadow-lg select-none transition-colors duration-200">
        <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2.5 flex flex-wrap items-center justify-between gap-2.5 min-w-0">
          {/* Company Logo (White-Label Tenant) */}
          <div className="flex items-center gap-2.5 min-w-0">
            {tenant.logo_url ? (
              <img
                src={tenant.logo_url}
                alt={brandName}
                className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl object-cover border border-slate-200 dark:border-slate-700 bg-white shadow-sm shrink-0"
              />
            ) : (
              <div className="flex items-center justify-center w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-gradient-to-tr from-cyan-600 to-emerald-600 text-white shadow-lg shadow-cyan-500/20 shrink-0">
                <Network className="w-4 h-4 sm:w-5 sm:h-5 animate-pulse" />
              </div>
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="font-black tracking-wider text-sm sm:text-base leading-tight text-slate-900 dark:text-slate-100 uppercase truncate">
                  {brandName}
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-cyan-50 dark:bg-cyan-950 text-cyan-700 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-800 font-mono font-bold shrink-0">
                  Subscriber Portal
                </span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 font-sans truncate">
                Self-Service Dashboard &amp; Billing Management
              </p>
            </div>
          </div>

          {/* Right Section: Theme Toggle, Client Account Name Badge, Logout */}
          <div className="flex flex-wrap items-center gap-2 sm:gap-3 min-w-0">
            <ThemeToggle />

            <div className="flex items-center gap-1.5 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 px-2.5 py-1.5 rounded-xl font-mono text-xs min-w-0 max-w-full">
              <User className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 shrink-0" />
              <span className="text-slate-500 dark:text-slate-400 text-[10px] hidden sm:inline">Subscriber:</span>
              <span className="text-slate-900 dark:text-white font-bold font-sans truncate">
                {activeUser?.fullName || activeUser?.username || 'Client'}
              </span>
            </div>

            {onLogout && (
              <button
                type="button"
                onClick={onLogout}
                className="flex items-center gap-1.5 bg-[#F8FAFC] dark:bg-slate-900 hover:bg-[#E2E8F0] dark:hover:bg-rose-950/80 text-[#334155] dark:text-slate-300 hover:text-[#1E293B] dark:hover:text-rose-200 border border-[#CBD5E1] dark:border-slate-800 dark:hover:border-rose-800/80 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer shrink-0"
                title="Sign Out of Session"
              >
                <LogOut className="w-3.5 h-3.5 text-[#991B1B] dark:text-rose-400" />
                <span>Logout</span>
              </button>
            )}
          </div>
        </div>
      </header>
    );
  }

  // ==========================================================================
  // ISOLATED FIELD AGENT HEADER (Strict Mobile / Recovery Portal Header)
  // No router selector, no telemetry controls, no backend admin crons
  // ==========================================================================
  if (isAgent) {
    const agentTenantRole = String(activeUser?.tenant_role || '').trim().toUpperCase();
    const isBillingAgent = agentTenantRole === 'BILLING_AGENT';
    const isFieldTech = agentTenantRole === 'FIELD_TECH';
    const agentBadgeLabel = isBillingAgent
      ? 'Billing Agent'
      : isFieldTech
      ? 'Field Technician'
      : 'Field Agent Portal';
    const agentSubtitle = isBillingAgent
      ? 'Fee Collection, Billing Ledger & WhatsApp Receipts'
      : isFieldTech
      ? 'VSOL OLT Optical Signal, Complaints & FTTH Field Logs'
      : 'Cash Recovery, Invoice Collection & Support Dispatch';

    return (
      <header className="bg-[#F8FAFC]/95 dark:bg-slate-950 border-b border-[#D5DEE8] dark:border-slate-800 text-[#1E293B] dark:text-slate-100 sticky top-0 z-40 backdrop-blur-md shadow-[0_1px_2px_rgba(15,23,42,0.04)] dark:shadow-lg select-none transition-colors duration-200">
        <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2.5 flex flex-wrap items-center justify-between gap-2.5 min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            {tenant.logo_url ? (
              <img
                src={tenant.logo_url}
                alt={brandName}
                className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl object-cover border border-slate-200 dark:border-slate-700 bg-white shadow-sm shrink-0"
              />
            ) : (
              <div className="flex items-center justify-center w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-gradient-to-tr from-emerald-600 to-cyan-600 text-white shadow-lg shadow-emerald-500/20 shrink-0">
                <Network className="w-4 h-4 sm:w-5 sm:h-5" />
              </div>
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="font-black tracking-wider text-sm sm:text-base leading-tight text-slate-900 dark:text-slate-100 uppercase truncate">
                  {brandName}
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 font-mono font-bold shrink-0">
                  {agentBadgeLabel}
                </span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 font-sans truncate">
                {agentSubtitle}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:gap-3 min-w-0">
            {offlineModeStatus &&
              (offlineModeStatus.isAutoSyncing ? (
                <span
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-cyan-500/15 border border-cyan-500/50 text-cyan-700 dark:text-cyan-300 text-[11px] font-mono font-bold animate-pulse shrink-0"
                  role="status"
                  aria-live="polite"
                >
                  🔄 Auto-Syncing to DB...
                </span>
              ) : offlineModeStatus.isOfflineOrBlocked || offlineModeStatus.queuedCount > 0 ? (
                <button
                  type="button"
                  onClick={() => offlineModeStatus.onRetrySync?.()}
                  title="Tap to test internet connection and sync queued offline GPS & payment entries"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/50 text-amber-800 dark:text-amber-300 text-[11px] font-mono font-bold cursor-pointer transition shrink-0"
                  role="status"
                  aria-live="polite"
                >
                  📴 Offline Mode ({offlineModeStatus.queuedCount} items queued)
                </button>
              ) : null)}

            <PWAInstallPrompt role="AGENT" variant="button" />

            <ThemeToggle />

            <div className="flex items-center gap-1.5 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 px-2.5 py-1.5 rounded-xl font-mono text-xs min-w-0 max-w-full">
              <User className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span className="text-slate-500 dark:text-slate-400 text-[10px] hidden sm:inline">
                {isFieldTech ? 'Tech:' : 'Agent:'}
              </span>
              <span className="text-slate-900 dark:text-white font-bold font-sans truncate">
                {activeUser?.fullName || activeUser?.username || 'Field Agent'}
              </span>
            </div>

            {onLogout && (
              <button
                type="button"
                onClick={onLogout}
                className="flex items-center gap-1.5 bg-[#F8FAFC] dark:bg-slate-900 hover:bg-[#E2E8F0] dark:hover:bg-rose-950/80 text-[#334155] dark:text-slate-300 hover:text-[#1E293B] dark:hover:text-rose-200 border border-[#CBD5E1] dark:border-slate-800 dark:hover:border-rose-800/80 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition cursor-pointer shrink-0"
                title="Sign Out of Session"
              >
                <LogOut className="w-3.5 h-3.5 text-[#991B1B] dark:text-rose-400" />
                <span>Logout</span>
              </button>
            )}
          </div>
        </div>

        {/* Role-Restricted Quick Tabs for BILLING_AGENT & FIELD_TECH */}
        {(isBillingAgent || isFieldTech) && (
          <div className="border-t border-slate-200/70 dark:border-slate-800/70 bg-slate-50/70 dark:bg-slate-900/50">
            <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-1.5 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
              <button
                type="button"
                onClick={() => setActiveTab('agent_portal')}
                className={`shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  activeTab === 'agent_portal'
                    ? 'bg-emerald-600 text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                }`}
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>{isFieldTech ? 'Field Dispatch' : 'Field Recovery'}</span>
              </button>

              {isBillingAgent && (
                <>
                  <button
                    type="button"
                    onClick={() => setActiveTab('billing')}
                    className={`shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                      activeTab === 'billing'
                        ? 'bg-indigo-600 text-white shadow-sm'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                    }`}
                  >
                    <CreditCard className="w-3.5 h-3.5" />
                    <span>Fee Collection &amp; WhatsApp Receipts</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('users')}
                    className={`shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                      activeTab === 'users'
                        ? 'bg-cyan-600 text-white shadow-sm'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Users className="w-3.5 h-3.5" />
                    <span>Subscriber Directory</span>
                  </button>
                </>
              )}

              {isFieldTech && perms.olt_panel && (
                <button
                  type="button"
                  onClick={() => setActiveTab('olt')}
                  className={`shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                    activeTab === 'olt'
                      ? 'bg-cyan-600 text-white shadow-sm'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                  }`}
                >
                  <Layers className="w-3.5 h-3.5" />
                  <span>VSOL OLT Optical Power</span>
                </button>
              )}

              {isFieldTech && (
                <>
                  <button
                    type="button"
                    onClick={() => setActiveTab('complaints')}
                    className={`shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                      activeTab === 'complaints'
                        ? 'bg-amber-600 text-white shadow-sm'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                    }`}
                  >
                    <AlertTriangle className="w-3.5 h-3.5" />
                    <span>Complaints</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('field_materials')}
                    className={`shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                      activeTab === 'field_materials'
                        ? 'bg-emerald-600 text-white shadow-sm'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Wrench className="w-3.5 h-3.5" />
                    <span>Field Material Log</span>
                  </button>
                  {effectiveCanAccessGisMap && (
                    <button
                      type="button"
                      onClick={() => setActiveTab('fiber_gis')}
                      className={`shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                        activeTab === 'fiber_gis'
                          ? 'bg-sky-600 text-white shadow-sm'
                          : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                      }`}
                    >
                      <MapPin className="w-3.5 h-3.5" />
                      <span>Fiber GIS Map</span>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </header>
    );
  }

  return (
    <header className="bg-[#F8FAFC]/95 dark:bg-slate-950 border-b border-[#D5DEE8] dark:border-slate-800 text-[#1E293B] dark:text-slate-100 sticky top-0 z-40 backdrop-blur-md shadow-[0_1px_2px_rgba(15,23,42,0.04)] dark:shadow-md transition-colors duration-200 max-w-full overflow-x-hidden">
      {/* Top Banner / Router Status */}
      <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 pt-[max(0.5rem,env(safe-area-inset-top))] pb-2 flex flex-wrap items-center justify-between gap-2 sm:gap-3 border-b border-[#D5DEE8]/80 dark:border-slate-800/60 min-w-0">
        {/* Row 1 on Mobile: Menu + YOUTH NET Brand */}
        <div className="flex items-center gap-2 sm:gap-3 w-full md:w-auto min-w-0">
          {onToggleSidebar && (
            <button
              onClick={onToggleSidebar}
              className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl border text-xs font-mono font-semibold transition cursor-pointer shrink-0 ${
                isSidebarOpen
                  ? 'bg-[#E0E7FF] dark:bg-cyan-950 text-[#3730A3] dark:text-cyan-300 border-[#C7D2FE] dark:border-cyan-700 ring-1 ring-[#3B66F5]/30 dark:ring-cyan-500/50'
                  : 'bg-[#F8FAFC] hover:bg-[#E2E8F0] dark:bg-slate-900 dark:hover:bg-slate-800 text-[#334155] hover:text-[#1E293B] dark:text-slate-200 dark:hover:text-white border-[#CBD5E1] dark:border-slate-700'
              }`}
              title={isSidebarOpen ? 'Close Menu (Esc)' : 'Open Navigation Menu'}
              aria-label="Toggle navigation menu"
              aria-expanded={isSidebarOpen}
            >
              {isSidebarOpen ? (
                <X className="w-4 h-4 text-[#3730A3] dark:text-cyan-400" />
              ) : (
                <Menu className="w-4 h-4 text-[#475569] dark:text-cyan-400" />
              )}
              <span className="font-semibold">Menu</span>
            </button>
          )}

          {tenant.logo_url ? (
            <img
              src={tenant.logo_url}
              alt={brandName}
              className="w-8 h-8 sm:w-9 sm:h-9 rounded-lg object-cover border border-[#D5DEE8] dark:border-slate-700 bg-[#F8FAFC] shrink-0"
            />
          ) : (
            <div className="flex items-center justify-center w-8 h-8 sm:w-9 sm:h-9 rounded-lg bg-[#3B66F5] dark:bg-gradient-to-tr dark:from-cyan-600 dark:to-blue-600 text-white dark:shadow-lg dark:shadow-cyan-500/20 shrink-0">
              <Network className="w-4 h-4 sm:w-5 sm:h-5" />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
              <span className="font-black tracking-wider text-sm sm:text-base leading-tight text-[#1E293B] dark:text-slate-100 uppercase truncate">
                {brandName}
              </span>
              <span className="text-[10px] sm:text-xs px-1.5 sm:px-2 py-0.5 rounded-full bg-[#E0E7FF] dark:bg-cyan-950 text-[#3730A3] dark:text-cyan-400 border border-[#C7D2FE] dark:border-cyan-700/50 font-mono shrink-0 leading-tight">
                v7.16
              </span>
            </div>
            <p className="hidden sm:block text-[11px] sm:text-xs text-[#64748B] dark:text-slate-400 truncate leading-tight">
              {brandTagline}
            </p>
          </div>
        </div>

        {/* Global Search Bar (Name, IP, Invoice # across app) */}
        <div className="order-last md:order-none w-full md:w-auto flex-1 max-w-lg mx-auto md:mx-4 min-w-0">
          <GlobalSearchBar
            currentUser={activeUser}
            onNavigateTab={setActiveTab}
            onOpenPaymentModal={onOpenPaymentModal}
            onOpenReceiptModal={onOpenReceiptModal}
            className="w-full"
          />
        </div>

        {/* Live Router Selector Row (Master ISP Only) OR Clean Reseller Portal Badge */}
        <div className="w-full md:w-auto flex flex-col md:flex-row md:items-center flex-wrap gap-2 sm:gap-3 text-xs font-mono min-w-0 max-w-full">
          {isResellerSession ? (
            <div className="w-full md:w-auto max-w-full flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center gap-2 bg-slate-100 dark:bg-slate-900 border border-cyan-500/30 px-3 py-1.5 rounded-lg text-slate-800 dark:text-slate-100">
                <Building2 className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 shrink-0" />
                <span className="font-bold">
                  Reseller Portal &bull; @{activeUser?.username || 'reseller'}
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-cyan-50 dark:bg-cyan-950 text-cyan-700 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-800">
                  {resellerTier === 'DEALER' ? 'DEALER' : 'SUB-DEALER'}
                </span>
              </div>

              <div className="inline-flex items-center gap-1.5 bg-emerald-50 dark:bg-emerald-950/70 border border-emerald-200 dark:border-emerald-700/50 px-2.5 py-1.5 rounded-lg text-emerald-700 dark:text-emerald-300">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                <span>
                  Online Users: <strong className="font-bold">{scopedOnlineUsersCount}</strong>
                </span>
              </div>
            </div>
          ) : (
            <>
              {/* Dedicated Router Selector Row on Mobile */}
              <div className="w-full md:w-auto max-w-full flex items-center gap-2 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 px-2.5 py-1.5 rounded-lg min-w-0">
                <Server className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 shrink-0" />
                <select
                  value={selectedRouterId}
                  onChange={(e) => setSelectedRouterId(e.target.value)}
                  className="w-full md:w-auto min-w-0 flex-1 max-w-full truncate bg-transparent text-slate-800 dark:text-slate-200 text-xs focus:outline-none cursor-pointer"
                >
                  {(!routers || routers.length === 0) ? (
                    <option value="" disabled className="bg-white dark:bg-slate-900 text-slate-400">
                      No Routers Connected
                    </option>
                  ) : (
                    routers.map((r) => (
                      <option key={r.id} value={r.id} className="bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100">
                        {r.name} ({r.ipAddress})
                      </option>
                    ))
                  )}
                </select>
                {currentRouter && (
                  <span
                    className={`inline-block w-2 h-2 rounded-full shrink-0 ${
                      currentRouter.status === 'online' ? 'bg-emerald-500 animate-ping' : 'bg-rose-500'
                    }`}
                    title={currentRouter.status === 'online' ? 'Router Online' : 'Router Offline'}
                  />
                )}
                {onOpenAddRouterModal && (
                  <button
                    onClick={onOpenAddRouterModal}
                    className="p-1 rounded bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-cyan-600 dark:text-cyan-400 hover:text-cyan-700 dark:hover:text-cyan-300 border border-slate-300 dark:border-slate-700 transition shrink-0"
                    title="Add New MikroTik Router"
                  >
                    <PlusCircle className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {currentRouter ? (
                <>
                  <span className={`hidden xl:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-mono font-semibold ${
                    currentRouter.status === 'online'
                      ? 'bg-[#DCFCE7] dark:bg-emerald-950/90 text-[#166534] dark:text-emerald-300 border border-[#BBF7D0] dark:border-emerald-500/30'
                      : 'bg-[#FEE2E2] dark:bg-rose-950/90 text-[#991B1B] dark:text-rose-300 border border-[#FECACA] dark:border-rose-500/30'
                  }`}>
                    <span className={`w-1.5 h-1.5 rounded-full ${currentRouter.status === 'online' ? 'bg-emerald-600 dark:bg-emerald-500 animate-pulse' : 'bg-rose-600 dark:bg-rose-500'}`} />
                    {currentRouter.status === 'online' ? 'Router Online' : 'Router Offline'}
                  </span>

                  <div className="hidden lg:flex items-center gap-3 bg-slate-100 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 px-3 py-1.5 rounded-md text-slate-700 dark:text-slate-300">
                    <span>
                      CPU: <strong className="text-cyan-600 dark:text-cyan-300">{currentRouter.cpuLoad ?? 0}%</strong>
                    </span>
                    <span className="text-slate-300 dark:text-slate-600">|</span>
                    <span>
                      WAN: <strong className="text-emerald-600 dark:text-emerald-400">{(((currentRouter.currentWanRxMbps || 0)) / 1000).toFixed(2)} Gbps</strong>
                    </span>
                    <span className="text-slate-300 dark:text-slate-600">|</span>
                    <span>
                      Sessions: <strong className="text-indigo-600 dark:text-indigo-300">{(activeSessions || []).length} active</strong>
                    </span>
                  </div>
                </>
              ) : (
                <span className="hidden xl:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-mono bg-slate-100 dark:bg-slate-900 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-800">
                  <span className="w-1.5 h-1.5 rounded-full bg-slate-400 dark:bg-slate-500" />
                  No Routers Connected
                </span>
              )}
            </>
          )}

          {/* Wrapped Session, + Provision & Logout Actions Row (Fits cleanly inside 360px) */}
          <div className="w-full md:w-auto flex flex-wrap items-center gap-1.5 sm:gap-2 min-w-0 max-w-full">
            <ThemeToggle />

            <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 px-2 py-1.5 rounded-md shrink-0">
              <Shield className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 shrink-0" />
              <span className="text-slate-500 dark:text-slate-400 text-[10px]">Session:</span>
              <span className={`text-[10px] px-1.5 py-0.5 rounded font-mono font-bold ${
                currentRole === 'ADMIN'
                  ? 'bg-rose-50 dark:bg-rose-950 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800'
                  : currentRole === 'MANAGER'
                  ? 'bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800'
                  : currentRole === 'DEALER'
                  ? 'bg-cyan-50 dark:bg-cyan-950 text-cyan-700 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-800'
                  : 'bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
              }`}>
                {currentRole || 'ADMIN'}
              </span>
              {currentUser?.username && (
                <span className="text-[10px] text-slate-600 dark:text-slate-300 font-mono hidden sm:inline">
                  ({currentUser.username})
                </span>
              )}
            </div>

            {perms.provision_pppoe && (
              <>
                <button
                  onClick={() => onOpenProvisionModal()}
                  className="flex items-center gap-1 bg-[#3B66F5] hover:bg-[#2F58E0] dark:bg-sky-600 dark:hover:bg-sky-500 text-white font-semibold px-2.5 py-1.5 rounded-lg text-xs transition shrink-0 cursor-pointer"
                  title="Provision PPPoE Customer"
                >
                  <PlusCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>+ Provision</span>
                  <span className="hidden sm:inline">PPPoE</span>
                </button>

                {onOpenBulkCsvModal && (
                  <button
                    onClick={() => onOpenBulkCsvModal()}
                    className="flex items-center gap-1 bg-[#F8FAFC] hover:bg-[#E2E8F0] text-[#334155] border border-[#CBD5E1] dark:bg-cyan-600/15 dark:hover:bg-cyan-600/25 dark:text-cyan-300 dark:border-cyan-500/40 font-semibold px-2.5 py-1.5 rounded-lg text-xs transition shrink-0 cursor-pointer"
                    title="Bulk CSV Import with MikroTik Smart Auto-Link"
                  >
                    <Upload className="w-3.5 h-3.5 shrink-0 text-[#475569] dark:text-cyan-300" />
                    <span className="hidden sm:inline">Bulk CSV Import</span>
                    <span className="sm:hidden">CSV</span>
                  </button>
                )}

                {onOpenMikrotikAutoImportModal && !isResellerSession && (
                  <button
                    onClick={() => onOpenMikrotikAutoImportModal()}
                    className="flex items-center gap-1 bg-[#ECFDF5] hover:bg-[#D1FAE5] text-[#065F46] border border-[#A7F3D0] dark:bg-emerald-600/15 dark:hover:bg-emerald-600/25 dark:text-emerald-300 dark:border-emerald-500/40 font-semibold px-2.5 py-1.5 rounded-lg text-xs transition shrink-0 cursor-pointer"
                    title="Sync & Auto-Create Missing Portal Accounts from Live MikroTik PPPoE Secrets"
                  >
                    <RotateCw className="w-3.5 h-3.5 shrink-0 text-[#065F46] dark:text-emerald-300" />
                    <span className="hidden xl:inline">Sync &amp; Auto-Create from MikroTik</span>
                    <span className="xl:hidden">Sync MikroTik</span>
                  </button>
                )}
              </>
            )}

            {perms.outage_broadcast && (
              <button
                onClick={() => onOpenOutageModal()}
                className="hidden sm:flex items-center gap-1.5 bg-[#FEF2F2] hover:bg-[#FEE2E2] text-[#991B1B] border border-[#FECACA] dark:bg-rose-600/90 dark:hover:bg-rose-500 dark:text-white dark:border-transparent font-semibold px-2.5 py-1.5 rounded-lg text-xs transition shrink-0 cursor-pointer"
                title="Broadcast Emergency Outage Alert"
              >
                <Megaphone className="w-3.5 h-3.5 text-[#991B1B] dark:text-white" />
                <span>Outage Broadcast</span>
              </button>
            )}

            {/* Reseller Live Wallet Balance Strip */}
            {(currentRole === 'DEALER' || currentRole === 'SUB_DEALER') && currentUser && (
              <div
                className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#BBF7D0] dark:border-emerald-500/30 bg-[#DCFCE7] dark:bg-emerald-500/10 text-[#166534] dark:text-emerald-300 text-xs font-mono tabular-nums shrink-0"
                title={`Credit Limit: Rs. ${Number(currentUser.credit_limit || 0).toLocaleString()}`}
              >
                <Wallet className="w-3.5 h-3.5 shrink-0" />
                <span>Wallet: Rs. {Number(currentUser.wallet_balance || 0).toLocaleString()}</span>
              </div>
            )}

            {/* PWA Install Button (Admin only) */}
            {isAdminTier && <PWAInstallPrompt role={currentRole || 'ADMIN'} variant="button" />}

            {onLogout && (
              <button
                onClick={onLogout}
                className="flex items-center gap-1 bg-[#F8FAFC] hover:bg-[#E2E8F0] text-[#334155] hover:text-[#1E293B] border border-[#CBD5E1] dark:bg-slate-800 dark:hover:bg-rose-900/60 dark:hover:text-rose-200 dark:text-slate-300 dark:border-slate-700 font-semibold px-2.5 py-1.5 rounded-lg text-xs transition cursor-pointer shrink-0"
                title="Sign Out of Session"
              >
                <LogOut className="w-3.5 h-3.5 text-[#991B1B] dark:text-rose-400 shrink-0" />
                <span>Logout</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Main Navigation Tabs Filtered by Role */}
      <div className="max-w-7xl mx-auto px-0 sm:px-6 lg:px-8">
        <nav className="flex items-center overflow-x-auto gap-2 px-3 sm:px-0 py-2 snap-x snap-mandatory no-scrollbar">
          {/* SUPER ADMIN SaaS TENANTS CONSOLE TAB (Visible ONLY to SUPER_ADMIN / Platform Master) */}
          {canSeeSuperAdminConsole && (
            <button
              onClick={() => setActiveTab('saas_tenants')}
              className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('saas_tenants', 'indigo')}`}
            >
              <Building2 className={`w-4 h-4 shrink-0 ${activeTab === 'saas_tenants' ? 'text-white dark:text-indigo-300' : 'text-indigo-600 dark:text-indigo-400'}`} />
              <span>SaaS Tenants (Super Admin)</span>
              <span className={`text-[10px] px-1.5 py-0.5 rounded font-mono font-semibold ${
                activeTab === 'saas_tenants'
                  ? 'bg-white/20 text-white dark:bg-indigo-500/30 dark:text-indigo-200'
                  : 'bg-[#E0E7FF] dark:bg-indigo-900/60 text-[#3730A3] dark:text-indigo-300 border border-[#C7D2FE] dark:border-transparent'
              }`}>
                SaaS
              </span>
            </button>
          )}

          {/* ADMIN & SUPER_ADMIN TABS */}
          {isAdminTier && (
            <>
              <button
                onClick={() => setActiveTab('noc')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('noc')}`}
              >
                <Activity className="w-4 h-4 shrink-0" />
                <span>NOC Command Center</span>
              </button>

              <button
                onClick={() => setActiveTab('billing')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('billing')}`}
              >
                <CreditCard className="w-4 h-4 shrink-0" />
                <span>Billing &amp; MRR</span>
              </button>

              <button
                onClick={() => setActiveTab('users')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('users')}`}
              >
                <Shield className={`w-4 h-4 shrink-0 ${activeTab === 'users' ? 'text-white dark:text-sky-300' : 'text-cyan-600 dark:text-cyan-400'}`} />
                <span>User &amp; Access Management</span>
              </button>

              <button
                onClick={() => setActiveTab('capacity')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('capacity')}`}
              >
                <Gauge className={`w-4 h-4 shrink-0 ${activeTab === 'capacity' ? 'text-white dark:text-sky-300' : 'text-cyan-600 dark:text-cyan-400'}`} />
                <span>Capacity &amp; Pools</span>
              </button>

              <button
                onClick={() => setActiveTab('operations')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('operations')}`}
              >
                <Network className="w-4 h-4 shrink-0" />
                <span>Operations &amp; Dispatch</span>
              </button>

              <button
                onClick={() => setActiveTab('mikrotik')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('mikrotik')}`}
              >
                <Radio className="w-4 h-4 shrink-0" />
                <span>MikroTik RouterOS v7</span>
                <span className={`text-[10px] px-1.5 py-0.5 rounded font-mono font-semibold ${
                  activeTab === 'mikrotik'
                    ? 'bg-white/20 text-white dark:bg-sky-500/30 dark:text-sky-200'
                    : 'bg-[#E0E7FF] dark:bg-cyan-900/60 text-[#3730A3] dark:text-cyan-300 border border-[#C7D2FE] dark:border-transparent'
                }`}>
                  Live
                </span>
              </button>

              <button
                onClick={() => setActiveTab('olt')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('olt')}`}
              >
                <Layers className={`w-4 h-4 shrink-0 ${activeTab === 'olt' ? 'text-white dark:text-sky-300' : 'text-indigo-600 dark:text-cyan-400'}`} />
                <span>VSOL OLT</span>
                <span className={`text-[10px] px-1.5 py-0.5 rounded font-mono font-semibold ${
                  activeTab === 'olt'
                    ? 'bg-white/20 text-white dark:bg-emerald-500/30 dark:text-emerald-200'
                    : 'bg-[#DCFCE7] dark:bg-emerald-900/60 text-[#166534] dark:text-emerald-300 border border-[#BBF7D0] dark:border-transparent'
                }`}>
                  GPON
                </span>
              </button>

              <button
                onClick={() => setActiveTab('fiber_gis')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('fiber_gis')}`}
              >
                <MapPin className={`w-4 h-4 shrink-0 ${activeTab === 'fiber_gis' ? 'text-white dark:text-sky-300' : 'text-sky-500 dark:text-sky-400'}`} />
                <span>Fiber GIS &amp; Map</span>
              </button>

              <button
                onClick={() => setActiveTab('field_materials')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('field_materials')}`}
              >
                <Wrench className={`w-4 h-4 shrink-0 ${activeTab === 'field_materials' ? 'text-white dark:text-sky-300' : 'text-emerald-500 dark:text-emerald-400'}`} />
                <span>Field Material Log</span>
              </button>

              <button
                onClick={() => setActiveTab('dealers')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('dealers')}`}
              >
                <Building2 className={`w-4 h-4 shrink-0 ${activeTab === 'dealers' ? 'text-white dark:text-sky-300' : 'text-cyan-500 dark:text-cyan-400'}`} />
                <span>Dealers &amp; Sub-Dealers</span>
              </button>

              <button
                onClick={() => setActiveTab('whatsapp_gateway')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('whatsapp_gateway')}`}
              >
                <MessageSquare className={`w-4 h-4 shrink-0 ${activeTab === 'whatsapp_gateway' ? 'text-white dark:text-emerald-300' : 'text-emerald-500 dark:text-emerald-400'}`} />
                <span>WhatsApp &amp; Branding</span>
              </button>

              <button
                onClick={() => setActiveTab('daily_cash_report')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('daily_cash_report')}`}
              >
                <Receipt className={`w-4 h-4 shrink-0 ${activeTab === 'daily_cash_report' ? 'text-white dark:text-sky-300' : 'text-cyan-500 dark:text-cyan-400'}`} />
                <span>Daily Cash Report</span>
              </button>

              <button
                onClick={() => setActiveTab('profit_expenses')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('profit_expenses')}`}
              >
                <Wallet className={`w-4 h-4 shrink-0 ${activeTab === 'profit_expenses' ? 'text-white dark:text-sky-300' : 'text-emerald-500 dark:text-emerald-400'}`} />
                <span>Profit &amp; Expenses</span>
              </button>

              <button
                onClick={() => setActiveTab('inventory')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('inventory')}`}
              >
                <Package className={`w-4 h-4 shrink-0 ${activeTab === 'inventory' ? 'text-white dark:text-sky-300' : 'text-amber-500 dark:text-amber-400'}`} />
                <span>Inventory &amp; Hardware</span>
              </button>

              <button
                onClick={() => setActiveTab('complaints')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('complaints')}`}
              >
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>Complaints &amp; SLA</span>
                {pendingSlaCount > 0 && (
                  <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-rose-100 dark:bg-rose-900/80 text-rose-800 dark:text-rose-300 border border-rose-300 dark:border-rose-700/50 font-mono font-bold">
                    {pendingSlaCount}
                  </span>
                )}
              </button>

              <button
                onClick={() => setActiveTab('permissions')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('permissions')}`}
              >
                <ShieldCheck className={`w-4 h-4 shrink-0 ${activeTab === 'permissions' ? 'text-white dark:text-sky-300' : 'text-emerald-600 dark:text-emerald-400'}`} />
                <span>Feature Matrix</span>
              </button>

              <button
                onClick={() => setActiveTab('logs')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('logs')}`}
              >
                <ShieldAlert className={`w-4 h-4 shrink-0 ${activeTab === 'logs' ? 'text-white dark:text-sky-300' : 'text-amber-600 dark:text-amber-400'}`} />
                <span>Activity Logs</span>
              </button>

              <button
                onClick={() => setActiveTab('mobile')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('mobile')}`}
              >
                <Smartphone className="w-4 h-4 shrink-0" />
                <span>Mobile Apps</span>
              </button>

              <button
                onClick={() => setActiveTab('architecture')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('architecture')}`}
              >
                <Code2 className="w-4 h-4 shrink-0" />
                <span>Architecture</span>
              </button>

              <button
                onClick={() => setActiveTab('settings')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('settings')}`}
              >
                <Settings className={`w-4 h-4 shrink-0 ${activeTab === 'settings' ? 'text-white dark:text-sky-300' : 'text-cyan-600 dark:text-cyan-400'}`} />
                <span>Settings</span>
              </button>
            </>
          )}

          {/* MANAGER TABS */}
          {currentRole === 'MANAGER' && (
            <>
              <button
                onClick={() => setActiveTab('operations')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('operations', 'indigo')}`}
              >
                <Activity className="w-4 h-4 shrink-0" />
                <span>Operations &amp; Dispatch</span>
              </button>

              <button
                onClick={() => setActiveTab('noc')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('noc', 'indigo')}`}
              >
                <Network className="w-4 h-4 shrink-0" />
                <span>NOC Overview</span>
              </button>

              <button
                onClick={() => setActiveTab('billing')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('billing', 'indigo')}`}
              >
                <CreditCard className="w-4 h-4 shrink-0" />
                <span>Agent Cash &amp; Billing</span>
              </button>

              <button
                onClick={() => setActiveTab('capacity')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('capacity', 'indigo')}`}
              >
                <Gauge className="w-4 h-4 shrink-0" />
                <span>Capacity &amp; Pools</span>
              </button>

              <button
                onClick={() => setActiveTab('complaints')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('complaints', 'indigo')}`}
              >
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>Complaints &amp; SLA</span>
                {pendingSlaCount > 0 && (
                  <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-rose-100 dark:bg-rose-900/80 text-rose-800 dark:text-rose-300 border border-rose-300 dark:border-rose-700/50 font-mono font-bold">
                    {pendingSlaCount}
                  </span>
                )}
              </button>

              {perms.mikrotik_panel && (
                <button
                  onClick={() => setActiveTab('mikrotik')}
                  className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('mikrotik', 'indigo')}`}
                >
                  <Radio className="w-4 h-4 shrink-0" />
                  <span>MikroTik RouterOS v7</span>
                </button>
              )}

              {perms.olt_panel && (
                <button
                  onClick={() => setActiveTab('olt')}
                  className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('olt', 'indigo')}`}
                >
                  <Layers className={`w-4 h-4 shrink-0 ${activeTab === 'olt' ? 'text-white dark:text-indigo-300' : 'text-cyan-600 dark:text-cyan-400'}`} />
                  <span>VSOL OLT</span>
                </button>
              )}

              {effectiveCanAccessGisMap && (
                <button
                  onClick={() => setActiveTab('fiber_gis')}
                  className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('fiber_gis', 'indigo')}`}
                >
                  <MapPin className={`w-4 h-4 shrink-0 ${activeTab === 'fiber_gis' ? 'text-white dark:text-indigo-300' : 'text-sky-500 dark:text-sky-400'}`} />
                  <span>Fiber GIS &amp; Map</span>
                </button>
              )}

              <button
                onClick={() => setActiveTab('field_materials')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('field_materials', 'indigo')}`}
              >
                <Wrench className={`w-4 h-4 shrink-0 ${activeTab === 'field_materials' ? 'text-white dark:text-indigo-300' : 'text-emerald-500 dark:text-emerald-400'}`} />
                <span>Field Material Log</span>
              </button>

              <button
                onClick={() => setActiveTab('daily_cash_report')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('daily_cash_report', 'indigo')}`}
              >
                <Receipt className={`w-4 h-4 shrink-0 ${activeTab === 'daily_cash_report' ? 'text-white dark:text-indigo-300' : 'text-cyan-500 dark:text-cyan-400'}`} />
                <span>Daily Cash Report</span>
              </button>

              {perms.expenses_ledger && (
                <button
                  onClick={() => setActiveTab('profit_expenses')}
                  className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('profit_expenses', 'indigo')}`}
                >
                  <Wallet className={`w-4 h-4 shrink-0 ${activeTab === 'profit_expenses' ? 'text-white dark:text-indigo-300' : 'text-emerald-500 dark:text-emerald-400'}`} />
                  <span>Profit &amp; Expenses</span>
                </button>
              )}

              <button
                onClick={() => setActiveTab('inventory')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('inventory', 'indigo')}`}
              >
                <Package className={`w-4 h-4 shrink-0 ${activeTab === 'inventory' ? 'text-white dark:text-indigo-300' : 'text-amber-500 dark:text-amber-400'}`} />
                <span>Inventory &amp; Hardware</span>
              </button>

              <button
                onClick={() => setActiveTab('settings')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('settings', 'indigo')}`}
              >
                <Users className={`w-4 h-4 shrink-0 ${activeTab === 'settings' ? 'text-white dark:text-indigo-300' : 'text-cyan-500 dark:text-cyan-400'}`} />
                <span>Team &amp; Logins</span>
              </button>
            </>
          )}

          {/* DEALER & SUB-DEALER RESELLER TABS */}
          {(currentRole === 'DEALER' || currentRole === 'SUB_DEALER') && (
            <>
              {currentRole === 'DEALER' && (
                <button
                  onClick={() => setActiveTab('dealers')}
                  className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('dealers')}`}
                >
                  <Building2 className="w-4 h-4 shrink-0" />
                  <span>Dealers &amp; Sub-Dealers</span>
                </button>
              )}

              <button
                onClick={() => setActiveTab('billing')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('billing')}`}
              >
                <CreditCard className="w-4 h-4 shrink-0" />
                <span>Billing &amp; Renewals</span>
              </button>

              <button
                onClick={() => setActiveTab('users')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('users')}`}
              >
                <Users className="w-4 h-4 shrink-0" />
                <span>My Subscribers</span>
              </button>

              <button
                onClick={() => setActiveTab('complaints')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('complaints')}`}
              >
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>Complaints &amp; SLA</span>
              </button>

              <button
                onClick={() => setActiveTab('whatsapp_gateway')}
                className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('whatsapp_gateway')}`}
              >
                <MessageSquare className={`w-4 h-4 shrink-0 ${activeTab === 'whatsapp_gateway' ? 'text-white dark:text-emerald-300' : 'text-emerald-500 dark:text-emerald-400'}`} />
                <span>WhatsApp &amp; Branding</span>
              </button>

              {effectiveCanAccessGisMap && (
                <button
                  onClick={() => setActiveTab('fiber_gis')}
                  className={`shrink-0 whitespace-nowrap snap-start flex items-center gap-2 px-3 py-2 text-xs sm:text-sm font-medium rounded-xl transition cursor-pointer ${getTabClassName('fiber_gis')}`}
                >
                  <MapPin className="w-4 h-4 shrink-0" />
                  <span>Fiber GIS &amp; Map</span>
                </button>
              )}
            </>
          )}
        </nav>
      </div>

      {/* CRON Status Strip if triggered */}
      {lastCronMessage && (
        <div className="bg-sky-50 dark:bg-slate-900 border-t border-sky-200 dark:border-cyan-900/40 px-4 py-1 text-center text-xs text-sky-700 dark:text-cyan-300 flex items-center justify-center gap-2 animate-fade-in">
          <RotateCw className="w-3 h-3 text-sky-600 dark:text-cyan-400 animate-spin" />
          <span>{lastCronMessage}</span>
        </div>
      )}
    </header>
  );
};
