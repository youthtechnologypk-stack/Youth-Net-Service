import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Users,
  UserPlus,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Power,
  Phone,
  Clock,
  Sparkles,
  AlertTriangle,
  Database,
  Copy,
  Check,
  X,
  Wrench,
  CreditCard,
  Briefcase,
  Crown,
  Search,
} from 'lucide-react';
import {
  TenantStaffRole,
  TenantUserRecord,
  TENANT_USERS_MIGRATION_SQL,
  generateStrongClientPassword,
  isSuperAdminUser,
} from '../lib/tenantContext';
import {
  IssuedLoginCredentials,
  apiCreateTenantStaffUser,
  apiListTenantUsers,
  apiResetTenantStaffPassword,
  apiUpdateTenantStaffUser,
} from '../lib/tenantUsersClient';
import { useTenant } from '../context/TenantContext';
import { getStoredUser } from '../lib/auth';
import { emitGlobalToast } from '../lib/whatsappRouting';
import { WhatsAppCredentialsModal } from './WhatsAppCredentialsModal';

const ROLE_META: Record<
  TenantStaffRole,
  {
    label: string;
    shortBadge: string;
    description: string;
    capabilities: string[];
    badgeClass: string;
    icon: React.FC<{ className?: string }>;
  }
> = {
  OWNER: {
    label: 'ISP Owner',
    shortBadge: 'OWNER',
    description: 'Full unrestricted control over this ISP workspace, billing, routers, and staff.',
    capabilities: [
      'Full Carrier Settings, Routers & OLT',
      'Create & Manage All Staff & Owners',
      'Complete Billing, Expenses & Reports',
    ],
    badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
    icon: Crown,
  },
  MANAGER: {
    label: 'Operations Manager',
    shortBadge: 'MANAGER',
    description: 'Supervises daily operations, billing recovery, OLT/complaints, and field staff.',
    capabilities: [
      'Manage Billing Agents & Field Techs',
      'Billing, Grace Periods & Daily Cash',
      'OLT Monitoring, Complaints & Inventory',
    ],
    badgeClass: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/40',
    icon: Briefcase,
  },
  BILLING_AGENT: {
    label: 'Billing Agent',
    shortBadge: 'BILLING AGENT',
    description: 'Dedicated recovery & billing role for collecting fees and sending receipts.',
    capabilities: [
      'Collect Subscriber Fees & Mark Paid',
      'Send WhatsApp Payment Receipts',
      'Restricted from OLT, MikroTik & Settings',
    ],
    badgeClass: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/40',
    icon: CreditCard,
  },
  FIELD_TECH: {
    label: 'Field Technician',
    shortBadge: 'FIELD TECH',
    description: 'Technical field operations role for fiber faults, optical power, and tickets.',
    capabilities: [
      'View VSOL OLT Optical Power (dBm)',
      'Resolve Subscriber Complaints & Tickets',
      'Log FTTH Materials & View Fiber GIS Map',
    ],
    badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
    icon: Wrench,
  },
};

export const TeamLoginsPanel: React.FC = () => {
  const { tenant, activeTenantId } = useTenant();
  const currentUser = useMemo(() => getStoredUser(), []);
  const isOwnerOrSuper = useMemo(() => {
    if (!currentUser) return false;
    return (
      isSuperAdminUser(currentUser) ||
      currentUser.role === 'SUPER_ADMIN' ||
      currentUser.role === 'ADMIN' ||
      currentUser.tenant_role === 'OWNER'
    );
  }, [currentUser]);

  const [users, setUsers] = useState<TenantUserRecord[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [tableMissing, setTableMissing] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [roleFilter, setRoleFilter] = useState<'ALL' | TenantStaffRole>('ALL');
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [copiedSql, setCopiedSql] = useState<boolean>(false);

  // Add Staff Modal State
  const [isAddOpen, setIsAddOpen] = useState<boolean>(false);
  const [newFullName, setNewFullName] = useState<string>('');
  const [newUsername, setNewUsername] = useState<string>('');
  const [usernameTouched, setUsernameTouched] = useState<boolean>(false);
  const [newPassword, setNewPassword] = useState<string>(() => generateStrongClientPassword(12));
  const [newPhone, setNewPhone] = useState<string>('+92 ');
  const [newRole, setNewRole] = useState<TenantStaffRole>('FIELD_TECH');
  const [isCreating, setIsCreating] = useState<boolean>(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Reset Password Modal State
  const [resetTarget, setResetTarget] = useState<TenantUserRecord | null>(null);
  const [resetPasswordInput, setResetPasswordInput] = useState<string>('');
  const [isResetting, setIsResetting] = useState<boolean>(false);

  // Issued Credentials Modal (WhatsApp Copy)
  const [issuedCredentials, setIssuedCredentials] = useState<IssuedLoginCredentials | null>(null);
  const [issuedModalTitle, setIssuedModalTitle] = useState<string>('Copy WhatsApp Login Credentials');

  const loadTeamUsers = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await apiListTenantUsers(activeTenantId);
      setUsers(res.users);
      setTableMissing(Boolean(res.tableMissing));
      if (!res.ok && res.error) {
        setErrorMsg(res.error);
      }
    } finally {
      setIsLoading(false);
    }
  }, [activeTenantId]);

  useEffect(() => {
    void loadTeamUsers();
  }, [loadTeamUsers]);

  const filteredUsers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return users.filter((u) => {
      if (roleFilter !== 'ALL' && u.role !== roleFilter) return false;
      if (!q) return true;
      return (
        u.full_name.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q) ||
        String(u.phone || '').toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q)
      );
    });
  }, [users, searchQuery, roleFilter]);

  const resetAddForm = () => {
    setNewFullName('');
    setNewUsername('');
    setUsernameTouched(false);
    setNewPassword(generateStrongClientPassword(12));
    setNewPhone('+92 ');
    setNewRole('FIELD_TECH');
    setCreateError(null);
  };

  const handleFullNameChange = (val: string) => {
    setNewFullName(val);
    if (!usernameTouched) {
      const handle = val
        .trim()
        .toLowerCase()
        .split(/\s+/)[0]
        ?.replace(/[^a-z0-9._-]/g, '');
      setNewUsername(handle ? `${handle}@${activeTenantId}` : '');
    }
  };

  const handleCreateStaff = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsCreating(true);
    setCreateError(null);
    try {
      const res = await apiCreateTenantStaffUser({
        full_name: newFullName.trim(),
        username: newUsername.trim().toLowerCase(),
        password: newPassword.trim(),
        phone: newPhone.trim(),
        role: newRole,
        tenant_id: activeTenantId,
      });
      if (!res.ok) {
        setCreateError(res.error || 'Failed to create staff account.');
        if (res.tableMissing) setTableMissing(true);
        return;
      }
      setIsAddOpen(false);
      resetAddForm();
      emitGlobalToast(`Staff login "${res.user?.username}" created with hashed password.`, 'success');
      if (res.credentials) {
        setIssuedModalTitle('Staff Account Created — Copy WhatsApp Credentials');
        setIssuedCredentials(res.credentials);
      }
      await loadTeamUsers();
    } finally {
      setIsCreating(false);
    }
  };

  const handleToggleActive = async (u: TenantUserRecord) => {
    setBusyUserId(u.id);
    try {
      const nextActive = !u.is_active;
      const res = await apiUpdateTenantStaffUser(u.id, { is_active: nextActive }, activeTenantId);
      if (!res.ok) {
        emitGlobalToast(res.error || 'Failed to update staff status.', 'error');
        return;
      }
      setUsers((prev) => prev.map((row) => (row.id === u.id ? { ...row, is_active: nextActive } : row)));
      emitGlobalToast(
        `${u.full_name} (@${u.username}) is now ${nextActive ? 'ACTIVE' : 'DISABLED'}.`,
        nextActive ? 'success' : 'warning'
      );
    } finally {
      setBusyUserId(null);
    }
  };

  const handleChangeRole = async (u: TenantUserRecord, nextRole: TenantStaffRole) => {
    if (u.role === nextRole) return;
    setBusyUserId(u.id);
    try {
      const res = await apiUpdateTenantStaffUser(u.id, { role: nextRole }, activeTenantId);
      if (!res.ok) {
        emitGlobalToast(res.error || 'Failed to update staff role.', 'error');
        return;
      }
      setUsers((prev) => prev.map((row) => (row.id === u.id ? { ...row, role: nextRole } : row)));
      emitGlobalToast(`Updated ${u.full_name}'s role to ${ROLE_META[nextRole].label}.`, 'success');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleOpenResetModal = (u: TenantUserRecord) => {
    setResetTarget(u);
    setResetPasswordInput(generateStrongClientPassword(12));
  };

  const handleConfirmResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    setIsResetting(true);
    try {
      const res = await apiResetTenantStaffPassword(
        resetTarget.id,
        resetPasswordInput.trim() || undefined,
        activeTenantId
      );
      if (!res.ok) {
        emitGlobalToast(res.error || 'Failed to reset staff password.', 'error');
        return;
      }
      setResetTarget(null);
      emitGlobalToast(`Password reset & securely hashed for ${resetTarget.username}.`, 'success');
      if (res.credentials) {
        setIssuedModalTitle('Password Reset — Copy WhatsApp Login Credentials');
        setIssuedCredentials(res.credentials);
      }
    } finally {
      setIsResetting(false);
    }
  };

  const handleCopySql = async () => {
    try {
      await navigator.clipboard.writeText(TENANT_USERS_MIGRATION_SQL);
      setCopiedSql(true);
      setTimeout(() => setCopiedSql(false), 2500);
    } catch {
      // ignore
    }
  };

  const allowedRoleChoices: TenantStaffRole[] = isOwnerOrSuper
    ? ['MANAGER', 'BILLING_AGENT', 'FIELD_TECH', 'OWNER']
    : ['MANAGER', 'BILLING_AGENT', 'FIELD_TECH'];

  return (
    <div className="space-y-5 text-xs">
      {/* Top Action Header */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="p-2 rounded-xl bg-gradient-to-tr from-emerald-600 to-cyan-600 text-white shadow-md">
              <Users className="w-5 h-5" />
            </div>
            <h3 className="text-base font-black text-white">
              Team &amp; Staff Logins — {tenant.company_name}
            </h3>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-cyan-950 text-cyan-300 border border-cyan-800">
              @{activeTenantId}
            </span>
          </div>
          <p className="text-xs text-slate-400">
            Create role-restricted logins for Managers, Billing Agents, and Field Technicians. All passwords are salted &amp; hashed on the server (`scrypt`) and strictly isolated to your ISP.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadTeamUsers()}
            disabled={isLoading}
            className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            onClick={() => {
              resetAddForm();
              setIsAddOpen(true);
            }}
            className="px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 text-white font-bold flex items-center gap-1.5 shadow-md shadow-emerald-600/20 transition cursor-pointer"
          >
            <UserPlus className="w-4 h-4" />
            <span>+ Add Staff Account</span>
          </button>
        </div>
      </div>

      {/* Missing Table Warning */}
      {tableMissing && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-950/40 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-amber-200 font-bold">
              <Database className="w-4 h-4 text-amber-400 shrink-0" />
              <span>
                Supabase table `public.tenant_users` needs to be created once before adding hashed team logins:
              </span>
            </div>
            <button
              type="button"
              onClick={() => void handleCopySql()}
              className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold flex items-center gap-1.5 cursor-pointer"
            >
              {copiedSql ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedSql ? 'Copied SQL!' : 'Copy tenant_users SQL'}</span>
            </button>
          </div>
          <pre className="max-h-44 overflow-auto rounded-lg bg-slate-950 border border-slate-800 p-3 text-[11px] font-mono text-cyan-200">
            {TENANT_USERS_MIGRATION_SQL}
          </pre>
        </div>
      )}

      {errorMsg && (
        <div className="p-3 rounded-xl bg-rose-950/60 border border-rose-700/60 text-rose-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Role Access Matrix Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {(['OWNER', 'MANAGER', 'BILLING_AGENT', 'FIELD_TECH'] as TenantStaffRole[]).map((roleKey) => {
          const meta = ROLE_META[roleKey];
          const Icon = meta.icon;
          const count = users.filter((u) => u.role === roleKey).length;
          return (
            <div
              key={roleKey}
              className="bg-slate-900 border border-slate-800 rounded-xl p-3.5 space-y-2"
            >
              <div className="flex items-center justify-between">
                <span
                  className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[10px] font-mono font-bold border ${meta.badgeClass}`}
                >
                  <Icon className="w-3 h-3" />
                  {meta.shortBadge}
                </span>
                <span className="font-mono font-black text-white text-sm">{count}</span>
              </div>
              <ul className="space-y-1 text-[11px] text-slate-400">
                {meta.capabilities.map((cap) => (
                  <li key={cap} className="flex items-start gap-1.5">
                    <ShieldCheck className="w-3 h-3 text-emerald-500 shrink-0 mt-0.5" />
                    <span>{cap}</span>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>

      {/* Staff Accounts Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl shadow-lg overflow-hidden">
        <div className="p-4 border-b border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search staff name, username, phone, or role..."
              className="w-full pl-9 pr-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-cyan-500"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(['ALL', 'OWNER', 'MANAGER', 'BILLING_AGENT', 'FIELD_TECH'] as const).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setRoleFilter(r)}
                className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold transition cursor-pointer ${
                  roleFilter === r
                    ? 'bg-cyan-600 text-white'
                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                }`}
              >
                {r === 'ALL' ? 'All Roles' : ROLE_META[r].shortBadge}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-950/80 border-b border-slate-800 text-[10px] font-mono uppercase text-slate-400">
                <th className="px-4 py-3">Staff Member</th>
                <th className="px-4 py-3">Login ID (`username`)</th>
                <th className="px-4 py-3">Role &amp; Access</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Last Login</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {filteredUsers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-slate-400">
                    {isLoading
                      ? 'Loading staff accounts...'
                      : 'No staff accounts found for this ISP tenant yet. Click "+ Add Staff Account" to create one.'}
                  </td>
                </tr>
              ) : (
                filteredUsers.map((u) => {
                  const meta = ROLE_META[u.role] || ROLE_META.FIELD_TECH;
                  const isBusy = busyUserId === u.id;
                  const isProtectedOwner = u.role === 'OWNER' && !isOwnerOrSuper;
                  const isSelf = currentUser?.id === u.id;

                  return (
                    <tr key={u.id} className="hover:bg-slate-800/40 transition">
                      <td className="px-4 py-3">
                        <div className="font-bold text-white flex items-center gap-1.5">
                          <span>{u.full_name}</span>
                          {isSelf && (
                            <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-cyan-950 text-cyan-300 border border-cyan-800">
                              YOU
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] font-mono text-slate-400 flex items-center gap-1 mt-0.5">
                          <Phone className="w-3 h-3 text-emerald-500" />
                          <span>{u.phone || 'No phone'}</span>
                        </div>
                      </td>

                      <td className="px-4 py-3">
                        <span className="px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 font-mono text-cyan-300 font-semibold">
                          {u.username}
                        </span>
                      </td>

                      <td className="px-4 py-3">
                        {isProtectedOwner ? (
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-mono font-bold border ${meta.badgeClass}`}
                          >
                            {meta.shortBadge}
                          </span>
                        ) : (
                          <select
                            value={u.role}
                            disabled={isBusy}
                            onChange={(e) =>
                              void handleChangeRole(u, e.target.value as TenantStaffRole)
                            }
                            className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1 text-[11px] font-mono font-bold text-white focus:outline-none focus:border-cyan-500 cursor-pointer"
                          >
                            {allowedRoleChoices.map((rc) => (
                              <option key={rc} value={rc}>
                                {ROLE_META[rc].label} ({rc})
                              </option>
                            ))}
                          </select>
                        )}
                      </td>

                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono font-bold border ${
                            u.is_active
                              ? 'bg-emerald-950/70 text-emerald-300 border-emerald-700/60'
                              : 'bg-rose-950/70 text-rose-300 border-rose-700/60'
                          }`}
                        >
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${
                              u.is_active ? 'bg-emerald-400' : 'bg-rose-400'
                            }`}
                          />
                          {u.is_active ? 'ACTIVE' : 'DISABLED'}
                        </span>
                      </td>

                      <td className="px-4 py-3 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3 h-3 text-slate-500" />
                          {u.last_login_at
                            ? new Date(u.last_login_at).toLocaleString()
                            : 'Never signed in'}
                        </span>
                      </td>

                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy || isProtectedOwner}
                            onClick={() => handleOpenResetModal(u)}
                            className="px-2.5 py-1.5 rounded-lg bg-amber-600/15 hover:bg-amber-600/25 border border-amber-500/40 text-amber-300 font-bold flex items-center gap-1 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                            title="Reset & re-hash password"
                          >
                            <KeyRound className="w-3 h-3" />
                            <span>Reset Password</span>
                          </button>

                          <button
                            type="button"
                            disabled={isBusy || isProtectedOwner || isSelf}
                            onClick={() => void handleToggleActive(u)}
                            className={`px-2.5 py-1.5 rounded-lg border font-bold flex items-center gap-1 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                              u.is_active
                                ? 'bg-rose-600/15 hover:bg-rose-600/25 border-rose-500/40 text-rose-300'
                                : 'bg-emerald-600/15 hover:bg-emerald-600/25 border-emerald-500/40 text-emerald-300'
                            }`}
                            title={u.is_active ? 'Disable account login' : 'Re-enable account login'}
                          >
                            <Power className="w-3 h-3" />
                            <span>{u.is_active ? 'Disable' : 'Enable'}</span>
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

      {/* + ADD STAFF ACCOUNT MODAL */}
      {isAddOpen && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto">
          <div className="w-full max-w-lg bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden my-auto">
            <div className="px-5 py-4 bg-gradient-to-r from-emerald-950 via-slate-900 to-cyan-950 border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <UserPlus className="w-5 h-5 text-emerald-400" />
                <div>
                  <h3 className="text-sm font-black text-white">Add Staff Login Account</h3>
                  <p className="text-[11px] text-slate-400">
                    Scoped strictly to {tenant.company_name} (@{activeTenantId})
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsAddOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateStaff} className="p-5 space-y-4">
              {createError && (
                <div className="p-3 rounded-xl bg-rose-950/70 border border-rose-700 text-rose-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{createError}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-300 mb-1">Full Name *</label>
                  <input
                    type="text"
                    required
                    value={newFullName}
                    onChange={(e) => handleFullNameChange(e.target.value)}
                    placeholder="e.g. Ali Raza"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-300 mb-1">
                    Phone / WhatsApp
                  </label>
                  <input
                    type="text"
                    value={newPhone}
                    onChange={(e) => setNewPhone(e.target.value)}
                    placeholder="+92 300 1234567"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 font-mono text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-300 mb-1">
                  Username / Login ID *
                </label>
                <input
                  type="text"
                  required
                  value={newUsername}
                  onChange={(e) => {
                    setUsernameTouched(true);
                    setNewUsername(e.target.value.toLowerCase().replace(/\s+/g, ''));
                  }}
                  placeholder={`e.g. ali@${activeTenantId}`}
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 font-mono text-cyan-300 focus:outline-none focus:border-cyan-500"
                />
                <p className="text-[10px] text-slate-400 mt-1">
                  Recommended format: <code className="text-cyan-300">name@{activeTenantId}</code> so logins stay globally unique across all ISPs.
                </p>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="font-semibold text-slate-300">Initial Password *</label>
                  <button
                    type="button"
                    onClick={() => setNewPassword(generateStrongClientPassword(12))}
                    className="text-[11px] font-bold text-cyan-400 hover:text-cyan-300 flex items-center gap-1 cursor-pointer"
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>Auto-Generate Strong Password</span>
                  </button>
                </div>
                <input
                  type="text"
                  required
                  minLength={8}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Min 8 characters"
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 font-mono text-emerald-300 focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-300 mb-1.5">
                  Staff Role &amp; Portal Permissions *
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {allowedRoleChoices.map((rk) => {
                    const meta = ROLE_META[rk];
                    const Icon = meta.icon;
                    const selected = newRole === rk;
                    return (
                      <button
                        key={rk}
                        type="button"
                        onClick={() => setNewRole(rk)}
                        className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                          selected
                            ? 'bg-cyan-600/15 border-cyan-500 ring-1 ring-cyan-500'
                            : 'bg-slate-950 border-slate-800 hover:border-slate-700'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 font-bold text-white">
                          <Icon className="w-3.5 h-3.5 text-cyan-400" />
                          <span>{meta.label}</span>
                        </div>
                        <p className="text-[10px] text-slate-400 mt-1 leading-snug">
                          {meta.description}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsAddOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-800 text-slate-300 font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isCreating}
                  className="px-5 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 disabled:opacity-50 text-white font-bold cursor-pointer"
                >
                  {isCreating ? 'Hashing & Creating...' : 'Create Staff Login'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* RESET STAFF PASSWORD MODAL */}
      {resetTarget && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3">
          <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden">
            <div className="px-5 py-4 bg-slate-950 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-black text-white">
                  Reset Password — {resetTarget.full_name}
                </h3>
                <p className="text-[11px] font-mono text-cyan-400">{resetTarget.username}</p>
              </div>
              <button
                type="button"
                onClick={() => setResetTarget(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleConfirmResetPassword} className="p-5 space-y-4">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="font-semibold text-slate-300">New Password *</label>
                  <button
                    type="button"
                    onClick={() => setResetPasswordInput(generateStrongClientPassword(12))}
                    className="text-[11px] font-bold text-cyan-400 hover:text-cyan-300 flex items-center gap-1 cursor-pointer"
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>Auto-Generate Strong</span>
                  </button>
                </div>
                <input
                  type="text"
                  required
                  minLength={8}
                  value={resetPasswordInput}
                  onChange={(e) => setResetPasswordInput(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 font-mono text-emerald-300 focus:outline-none focus:border-cyan-500"
                />
                <p className="text-[10px] text-slate-400 mt-1">
                  The new password will be hashed on the server and shown once in the WhatsApp Credentials modal.
                </p>
              </div>
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setResetTarget(null)}
                  className="px-4 py-2 rounded-xl bg-slate-800 text-slate-300 font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isResetting}
                  className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white font-bold cursor-pointer"
                >
                  {isResetting ? 'Updating Hash...' : 'Reset & Copy Credentials'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ONE-TIME WHATSAPP CREDENTIALS MODAL */}
      <WhatsAppCredentialsModal
        credentials={issuedCredentials}
        title={issuedModalTitle}
        onClose={() => setIssuedCredentials(null)}
      />
    </div>
  );
};
