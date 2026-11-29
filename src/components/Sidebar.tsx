import React from 'react';
import {
  Activity,
  CreditCard,
  Radio,
  Layers,
  AlertTriangle,
  Users,
  Settings,
  Smartphone,
  Database,
  PlusCircle,
  Megaphone,
  Shield,
  CheckCircle2,
  HardDrive,
  Wifi,
  X,
  LogOut,
  Network,
  ShieldAlert,
  Gauge,
  Wallet,
  MapPin,
  Package,
  Building2,
  MessageSquare,
  Wrench,
  Receipt,
} from 'lucide-react';
import { ActiveTab } from './Header';
import { SystemRole, UserAccount } from '../types/auth';
import { useISP } from '../context/ISPContext';
import { useCurrency } from '../context/CurrencyContext';
import { isOriginalAdminSession } from '../lib/auth';
import { ThemeToggle } from './ThemeToggle';
import { StaffPermissions, resolveStaffPermissions } from '../lib/staffPermissions';
import { useTenant } from '../context/TenantContext';
import { isSuperAdminUser } from '../lib/tenantContext';

export interface SidebarProps {
  isOpen: boolean;
  onClose: () => void;
  activeTab: ActiveTab;
  setActiveTab: (tab: ActiveTab) => void;
  onOpenProvisionModal: () => void;
  onOpenOutageModal: () => void;
  onOpenTicketModal: () => void;
  currentRole: SystemRole;
  onSwitchRole?: (role: SystemRole) => void;
  currentUser?: UserAccount | null;
  onLogout?: () => void;
  canAccessGisMap?: boolean;
  staffPermissions?: StaffPermissions;
}

export const Sidebar: React.FC<SidebarProps> = ({
  isOpen,
  onClose,
  activeTab,
  setActiveTab,
  onOpenProvisionModal,
  onOpenOutageModal,
  onOpenTicketModal,
  currentRole,
  onSwitchRole,
  currentUser,
  onLogout,
  canAccessGisMap,
  staffPermissions,
}) => {
  const perms = staffPermissions || resolveStaffPermissions(currentUser, currentRole);
  const effectiveCanAccessGisMap =
    canAccessGisMap !== undefined ? canAccessGisMap : perms.gis_map !== 'none';
  const { complaints, customers, onus, activeSessions, outages } = useISP();
  const { currencySymbol } = useCurrency();
  const { tenant } = useTenant();
  const canSeeSuperAdminConsole = isSuperAdminUser(currentUser) || currentRole === 'SUPER_ADMIN';

  // Strict Production Role Guard: Internal NOC Sidebar is never rendered for Client accounts
  if (currentRole === 'CLIENT' || currentUser?.role === 'CLIENT') {
    return null;
  }

  const activeOutages = outages.filter((o) => o.status === 'investigating' || o.status === 'active');
  const criticalTickets = complaints.filter(
    (c) => (c.priority === 'critical' || c.priority === 'high') && c.status !== 'resolved'
  );

  // Full item dictionary
  const allMenuItems = [
    ...(canSeeSuperAdminConsole
      ? [
          {
            id: 'saas_tenants' as ActiveTab,
            label: 'SaaS Tenants (Super Admin)',
            subtitle: 'ISP Onboarding, Quotas & Billing',
            icon: Building2,
            badge: 'SaaS',
            badgeColor: 'bg-indigo-950 text-indigo-300 border-indigo-800',
            roles: ['SUPER_ADMIN', 'ADMIN'],
          },
        ]
      : []),
    {
      id: 'noc' as ActiveTab,
      label: 'Dashboard / Overview',
      subtitle: 'Core NOC Fleet Metrics',
      icon: Activity,
      badge: `${(activeSessions || []).length} Online`,
      badgeColor: 'bg-emerald-950 text-emerald-300 border-emerald-800',
      roles: ['ADMIN', 'MANAGER'],
    },
    {
      id: 'capacity' as ActiveTab,
      label: 'Capacity & Pools',
      subtitle: '1:6 Contention & CIR Planner',
      icon: Gauge,
      badge: '1:6 CIR',
      badgeColor: 'bg-cyan-950 text-cyan-300 border-cyan-800',
      roles: ['ADMIN', 'MANAGER'],
    },
    {
      id: 'operations' as ActiveTab,
      label: 'Operations & Dispatch',
      subtitle: 'SLA Escalations & Field Hub',
      icon: Network,
      badge: `${activeOutages.length} Outages`,
      badgeColor: activeOutages.length > 0 ? 'bg-rose-950 text-rose-300 border-rose-800 animate-pulse' : 'bg-slate-800 text-slate-300',
      roles: ['ADMIN', 'MANAGER'],
    },
    {
      id: 'dealers' as ActiveTab,
      label: 'Dealers & Sub-Dealers',
      subtitle: 'Reseller Wallets & Tariffs',
      icon: Building2,
      badge: 'Resellers',
      badgeColor: 'bg-cyan-950 text-cyan-300 border-cyan-800',
      roles: ['ADMIN', 'DEALER'],
    },
    {
      id: 'whatsapp_gateway' as ActiveTab,
      label: 'WhatsApp & Branding',
      subtitle: 'Multi-Session QR & Auto-Send',
      icon: MessageSquare,
      badge: 'Auto WA',
      badgeColor: 'bg-emerald-950 text-emerald-300 border-emerald-800',
      roles: ['ADMIN', 'DEALER', 'SUB_DEALER'],
    },
    {
      id: 'billing' as ActiveTab,
      label: 'Billing & Invoices',
      subtitle: 'MRR Recovery & Agent Cash',
      icon: CreditCard,
      badge: `${currencySymbol} Recv`,
      badgeColor: 'bg-indigo-950 text-indigo-300 border-indigo-800',
      roles: ['ADMIN', 'MANAGER', 'DEALER', 'SUB_DEALER', 'AGENT'],
    },
    {
      id: 'daily_cash_report' as ActiveTab,
      label: 'Daily Cash & Expense Report',
      subtitle: 'Daily Collections vs. Expenses',
      icon: Receipt,
      badge: 'Daily Sheet',
      badgeColor: 'bg-cyan-950 text-cyan-300 border-cyan-800',
      roles: ['ADMIN', 'MANAGER'],
    },
    {
      id: 'profit_expenses' as ActiveTab,
      label: 'Profit & Expenses',
      subtitle: 'Net P&L, Upstream & Salaries',
      icon: Wallet,
      badge: 'P&L Ledger',
      badgeColor: 'bg-emerald-950 text-emerald-300 border-emerald-800',
      roles: ['ADMIN', 'MANAGER'],
    },
    {
      id: 'inventory' as ActiveTab,
      label: 'Inventory & Hardware',
      subtitle: 'Stock, Sales & Vendor Ledger',
      icon: Package,
      badge: 'ERP Stock',
      badgeColor: 'bg-amber-950 text-amber-300 border-amber-800',
      roles: ['ADMIN', 'MANAGER'],
    },
    {
      id: 'mikrotik' as ActiveTab,
      label: 'MikroTik Management',
      subtitle: 'PPPoE, Bandwidth & Queues',
      icon: Radio,
      badge: 'v7 Live',
      badgeColor: 'bg-cyan-950 text-cyan-300 border-cyan-800',
      roles: ['ADMIN', 'MANAGER', 'AGENT'],
    },
    {
      id: 'olt' as ActiveTab,
      label: 'VSOL OLT Monitoring',
      subtitle: 'Optical Rx/Tx dBm & ONUs',
      icon: Layers,
      badge: `${onus.length} ONUs`,
      badgeColor: 'bg-emerald-950 text-emerald-300 border-emerald-800',
      roles: ['ADMIN', 'MANAGER', 'AGENT'],
    },
    {
      id: 'fiber_gis' as ActiveTab,
      label: 'Fiber GIS & Area Map',
      subtitle: 'OLT, FOSC Joints & FDB Ports',
      icon: MapPin,
      badge: 'FTTH GIS',
      badgeColor: 'bg-sky-950 text-sky-300 border-sky-800',
      roles: ['ADMIN', 'MANAGER', 'AGENT', 'DEALER'],
    },
    {
      id: 'field_materials' as ActiveTab,
      label: 'Field Material & Pole Log',
      subtitle: 'FTTH Splitters, Wire & Poles',
      icon: Wrench,
      badge: 'FTTH Log',
      badgeColor: 'bg-emerald-950 text-emerald-300 border-emerald-800',
      roles: ['ADMIN', 'MANAGER', 'AGENT'],
    },
    {
      id: 'complaints' as ActiveTab,
      label: 'Complaints & Ticketing',
      subtitle: 'Field SLA Dispatch & Cut',
      icon: AlertTriangle,
      badge: criticalTickets.length > 0 ? `${criticalTickets.length} SLA` : `${complaints.length}`,
      badgeColor:
        criticalTickets.length > 0
          ? 'bg-rose-950 text-rose-300 border-rose-800 animate-pulse'
          : 'bg-slate-800 text-slate-300 border-slate-700',
      roles: ['ADMIN', 'MANAGER', 'DEALER', 'SUB_DEALER', 'AGENT'],
    },
    {
      id: 'agent_portal' as ActiveTab,
      label: 'Field Recovery Portal',
      subtitle: 'Assigned Tickets & Cash',
      icon: Smartphone,
      badge: 'Field App',
      badgeColor: 'bg-emerald-950 text-emerald-300 border-emerald-800',
      roles: ['AGENT'],
    },
    {
      id: 'client_portal' as ActiveTab,
      label: 'Subscriber Self-Service',
      subtitle: 'Speed, Invoices & Tickets',
      icon: Activity,
      badge: 'Portal',
      badgeColor: 'bg-purple-950 text-purple-300 border-purple-800',
      roles: ['CLIENT'],
    },
    {
      id: 'users' as ActiveTab,
      label:
        currentRole === 'DEALER' || currentRole === 'SUB_DEALER'
          ? 'My Subscribers'
          : currentRole === 'AGENT'
          ? 'Subscriber Directory'
          : 'User & Access Management',
      subtitle:
        currentRole === 'DEALER' || currentRole === 'SUB_DEALER'
          ? 'Scoped PPPoE Directory'
          : currentRole === 'AGENT'
          ? 'Accounts & Fee Lookup'
          : 'Clients, Agents & Managers',
      icon: Users,
      badge: currentRole === 'AGENT' ? 'Directory' : 'Portal Passwords',
      badgeColor: 'bg-cyan-950 text-cyan-300 border-cyan-800',
      roles: ['ADMIN', 'DEALER', 'SUB_DEALER', 'AGENT'],
    },
    {
      id: 'permissions' as ActiveTab,
      label: 'Feature Matrix & RBAC',
      subtitle: 'Manager, Agent & Client Gates',
      icon: Shield,
      badge: 'Granular Matrix',
      badgeColor: 'bg-indigo-950 text-indigo-300 border-indigo-800',
      roles: ['ADMIN'],
    },
    {
      id: 'logs' as ActiveTab,
      label: 'Activity & Audit Logs',
      subtitle: 'System Trail & Security Events',
      icon: ShieldAlert,
      badge: 'Audit Trail',
      badgeColor: 'bg-amber-950 text-amber-300 border-amber-800',
      roles: ['ADMIN', 'MANAGER'],
    },
    {
      id: 'mobile' as ActiveTab,
      label: 'Mobile App Simulator',
      subtitle: 'Field Agent & Client Portal',
      icon: Smartphone,
      badge: 'PWA',
      badgeColor: 'bg-cyan-950 text-cyan-300 border-cyan-800',
      roles: ['ADMIN', 'AGENT'],
    },
    {
      id: 'architecture' as ActiveTab,
      label: 'Database & Architecture',
      subtitle: 'PostgreSQL Schema & Audit',
      icon: Database,
      badge: 'SQL',
      badgeColor: 'bg-slate-800 text-slate-400 border-slate-700',
      roles: ['ADMIN'],
    },
    {
      id: 'settings' as ActiveTab,
      label: currentRole === 'MANAGER' ? 'Team & Logins' : 'Settings',
      subtitle: currentRole === 'MANAGER' ? 'Staff Accounts & Roles' : 'Carrier, Team & SNMP',
      icon: Settings,
      badge: currentRole === 'MANAGER' ? 'Staff' : null,
      badgeColor: 'bg-indigo-950 text-indigo-300 border-indigo-800',
      roles: ['ADMIN', 'MANAGER'],
    },
  ];

  // Filter menu strictly by role + tenant_role + granular RBAC feature switches
  const effectiveMenuRole = currentRole === 'SUPER_ADMIN' ? 'ADMIN' : currentRole;
  const tenantRoleUpper = String(currentUser?.tenant_role || '').trim().toUpperCase();
  const menuItems = allMenuItems.filter((item) => {
    if (!item.roles.includes(effectiveMenuRole) && !item.roles.includes(currentRole)) return false;
    if (item.id === 'fiber_gis' && !effectiveCanAccessGisMap) return false;
    if (item.id === 'mikrotik' && !perms.mikrotik_panel) return false;
    if (item.id === 'olt' && !perms.olt_panel) return false;
    if (item.id === 'profit_expenses' && !perms.expenses_ledger) return false;
    if (currentRole === 'AGENT') {
      if (item.id === 'billing' && tenantRoleUpper !== 'BILLING_AGENT') return false;
      if (item.id === 'users' && tenantRoleUpper !== 'BILLING_AGENT') return false;
      if (item.id === 'complaints' && tenantRoleUpper !== 'FIELD_TECH') return false;
      if (item.id === 'field_materials' && tenantRoleUpper === 'BILLING_AGENT') return false;
    }
    return true;
  });

  const handleSelectTab = (tab: ActiveTab) => {
    setActiveTab(tab);
    onClose();
  };

  return (
    <>
      {/* 1. Backdrop Overlay (Visible when open) */}
      <div
        onClick={onClose}
        className={`fixed inset-0 bg-slate-950/75 backdrop-blur-sm z-40 transition-opacity duration-300 ${
          isOpen ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
        }`}
        aria-hidden={!isOpen}
      />

      {/* 2. Off-Canvas Collapsible Drawer Sidebar (Hidden by default, slides in from left) */}
      <aside
        className={`fixed top-0 bottom-0 left-0 w-72 max-w-[85vw] bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 text-slate-900 dark:text-white z-50 flex flex-col h-full shadow-2xl transition-transform duration-300 ease-in-out select-none ${
          isOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
        aria-label="Main Navigation Drawer"
      >
        {/* Top Header with Dynamic White-Label Branding & Close Button */}
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex items-center justify-between">
          <div className="flex items-center gap-2.5 min-w-0">
            {tenant.logo_url ? (
              <img
                src={tenant.logo_url}
                alt={tenant.company_name}
                className="w-8 h-8 rounded-xl object-cover border border-slate-200 dark:border-slate-700 bg-white shrink-0"
              />
            ) : (
              <div className="w-8 h-8 rounded-xl bg-gradient-to-tr from-cyan-600 via-blue-600 to-indigo-600 flex items-center justify-center text-white shadow-md shadow-cyan-500/25 shrink-0">
                <Wifi className="w-4 h-4" />
              </div>
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h1 className="font-black text-sm text-slate-900 dark:text-white tracking-tight uppercase truncate">
                  {tenant.company_name}
                </h1>
              </div>
              <p className="text-[10px] text-slate-500 dark:text-slate-400 font-mono uppercase tracking-wider truncate">
                @{tenant.id} &bull; {tenant.plan_name}
              </p>
            </div>
          </div>

          {/* Close Button */}
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
            title="Close Menu (Esc)"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Live Network Health Status Strip */}
        <div className="px-4 py-2 bg-slate-50/80 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800/80">
          <div className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-[10px] font-mono">
            <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
              <span className="font-bold">SYSTEM ONLINE</span>
            </span>
            <span className="text-slate-500 dark:text-slate-400">{(customers || []).length} Subscribers</span>
          </div>

          {(activeOutages || []).length > 0 && perms.outage_broadcast && (
            <div
              onClick={() => {
                onOpenOutageModal();
                onClose();
              }}
              className="mt-2 p-2 rounded-lg bg-rose-950/80 border border-rose-800 text-rose-300 text-[10px] font-mono flex items-center justify-between cursor-pointer hover:bg-rose-900 transition animate-pulse"
            >
              <span className="flex items-center gap-1.5 font-bold">
                <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                <span>{activeOutages.length} Outage Active</span>
              </span>
              <span>View &rarr;</span>
            </div>
          )}
        </div>

        {/* Quick Actions Strip */}
        <div className={`px-3 pt-3 pb-2 border-b border-slate-200 dark:border-slate-800/80 grid ${perms.provision_pppoe ? 'grid-cols-2' : 'grid-cols-1'} gap-1.5 text-[11px] font-mono`}>
          {perms.provision_pppoe && (
            <button
              onClick={() => {
                onOpenProvisionModal();
                onClose();
              }}
              className="px-2 py-1.5 bg-sky-600 hover:bg-sky-500 text-white font-bold rounded-lg transition flex items-center justify-center gap-1 shadow-sm cursor-pointer"
              title="Fast Provision PPPoE Secret & Customer"
            >
              <PlusCircle className="w-3 h-3" />
              <span>+ PPPoE</span>
            </button>
          )}

          <button
            onClick={() => {
              onOpenTicketModal();
              onClose();
            }}
            className="px-2 py-1.5 bg-slate-800 hover:bg-slate-700 text-white font-bold rounded-lg border border-slate-700 transition flex items-center justify-center gap-1 cursor-pointer"
            title="Open New SLA Ticket"
          >
            <AlertTriangle className="w-3 h-3 text-amber-400" />
            <span>+ Ticket</span>
          </button>
        </div>

        {/* Main Navigation Menu List */}
        <nav className="flex-1 overflow-y-auto p-3 space-y-1 scrollbar-thin scrollbar-thumb-slate-800">
          <div className="text-[10px] text-slate-600 dark:text-slate-400 font-mono font-bold uppercase tracking-wider px-2 py-1">
            Carrier Modules
          </div>

          {menuItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;

            return (
              <button
                key={item.id}
                onClick={() => handleSelectTab(item.id)}
                className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-left transition cursor-pointer group ${
                  isActive
                    ? 'bg-sky-600 text-white border border-sky-600 shadow-sm font-bold dark:bg-sky-500/20 dark:border-sky-400/60 dark:text-sky-300 dark:shadow-[0_0_15px_rgba(56,189,248,0.18)]'
                    : 'text-slate-800 dark:text-slate-200 hover:text-slate-950 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800/70 border border-transparent'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className={`p-1.5 rounded-lg transition shrink-0 ${
                      isActive
                        ? 'bg-white/20 text-white dark:bg-sky-500/30 dark:text-sky-300 dark:border dark:border-sky-400/40 font-bold'
                        : 'bg-slate-100 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 group-hover:text-sky-600 dark:group-hover:text-sky-300 group-hover:bg-sky-50 dark:group-hover:bg-slate-800'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                  </div>
                  <div className="truncate">
                    <span
                      className={`block text-xs font-bold truncate ${
                        isActive ? 'text-white dark:text-sky-300' : 'text-slate-900 dark:text-slate-200'
                      }`}
                    >
                      {item.label}
                    </span>
                    <span
                      className={`block text-[10px] font-mono truncate ${
                        isActive ? 'text-sky-100 dark:text-slate-300' : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      {item.subtitle}
                    </span>
                  </div>
                </div>

                {item.badge && (
                  <span
                    className={`text-[9px] px-1.5 py-0.5 rounded font-mono font-bold border shrink-0 ml-1.5 ${
                      isActive
                        ? 'bg-sky-700/80 text-white border-sky-400/50 dark:bg-sky-500/25 dark:text-sky-200 dark:border-sky-400/50'
                        : item.badgeColor
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Bottom User / Role Card */}
        <div className="p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/80 text-xs font-mono space-y-2.5">
          {/* Appearance Toggle */}
          <div className="flex items-center justify-between px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-300 font-sans">
              Theme Mode
            </span>
            <ThemeToggle showLabel />
          </div>

          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-indigo-100 dark:bg-indigo-600/30 border border-indigo-200 dark:border-indigo-500/40 flex items-center justify-center text-indigo-700 dark:text-indigo-300 font-bold text-xs">
                <Shield className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
              </div>
              <div className="truncate max-w-[120px]">
                <span className="text-[11px] font-bold text-slate-900 dark:text-slate-200 block leading-tight truncate font-sans">
                  {currentUser?.fullName || (
                    currentRole === 'ADMIN'
                      ? 'NOC Administrator'
                      : currentRole === 'MANAGER'
                      ? 'Operations Manager'
                      : currentRole === 'AGENT'
                      ? 'Field Recovery Agent'
                      : 'Subscriber Portal'
                  )}
                </span>
                <span className="text-[9px] text-cyan-600 dark:text-cyan-400 font-mono block">
                  [{currentRole}]
                </span>
              </div>
            </div>

            {onSwitchRole && isOriginalAdminSession() && (
              <select
                value={currentRole}
                onChange={(e) => onSwitchRole(e.target.value as SystemRole)}
                className="bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-300 text-[10px] rounded px-1.5 py-1 focus:outline-none cursor-pointer"
                title="Switch RBAC Test Role (NOC Staff Only)"
              >
                <option value="ADMIN">ADMIN</option>
                <option value="MANAGER">MANAGER</option>
                <option value="AGENT">AGENT</option>
              </select>
            )}
          </div>

          {onLogout && (
            <button
              onClick={() => {
                onLogout();
                onClose();
              }}
              className="w-full py-1.5 px-3 rounded-lg bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/60 dark:hover:bg-rose-900/80 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs flex items-center justify-center gap-1.5 transition cursor-pointer font-bold font-sans"
            >
              <LogOut className="w-3.5 h-3.5 text-rose-500 dark:text-rose-400" />
              <span>Sign Out of NOC</span>
            </button>
          )}
        </div>
      </aside>
    </>
  );
};
