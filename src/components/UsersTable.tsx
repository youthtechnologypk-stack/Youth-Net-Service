import React, { useState, useEffect, useCallback } from 'react';
import {
  Users,
  Search,
  CheckCircle2,
  XCircle,
  Copy,
  Check,
  Send,
  Lock,
  Unlock,
  RefreshCw,
  Trash2,
  Edit,
  Eye,
  Smartphone,
  UserCheck,
  Shield,
  ShieldCheck,
  Wallet,
  MapPin,
  Database,
  Download,
  FileSpreadsheet,
  Wifi,
  WifiOff,
  RotateCcw,
  ArrowUpDown,
  AtSign,
  User,
  CloudUpload,
  ExternalLink,
  Loader2,
  X,
  Wrench,
} from 'lucide-react';
import {
  apiGetGoogleDriveBackupHistory,
  apiGetGoogleDriveBackupStatus,
  apiTriggerGoogleDriveBackup,
  DriveBackupLogEntry,
  DriveBackupRecord,
  isSafeExternalHttpsUrl,
} from '../lib/googleDriveBackupClient';
import { GoogleDriveBackupVault } from './GoogleDriveBackupVault';
import { supabase, SupabaseInvoice } from '../services/supabaseClient';
import { useISP } from '../context/ISPContext';
import { isExpiryOrBlockedProfile } from '../lib/mikrotikProfileSync';
import {
  exportSubscribersToCsv,
  exportSubscribersToExcel,
  formatInstallDateLabel,
  sortPortalUsers,
  type UserSortField,
  type UserSortDirection,
} from '../lib/bulkSubscriberCsv';
import {
  computeFieldMaterialRowCharge,
  fetchUnbilledFieldMaterialLogsIndex,
  getUnbilledFieldMaterialsForUser,
  type FieldMaterialBillingRow,
} from '../lib/billingGroups';
import { getCachedPackageTariffs } from '../lib/packageTariffs';
import { buildStandardWhatsAppCredentialText, getPortalUrlForRole } from '../services/authUtils';
import {
  GIS_PERMISSION_OPTIONS,
  GisMapPermission,
  isStaffRoleEligibleForGisControl,
  resolveUserGisAccess,
  updatePortalUserGisPermission,
} from '../lib/gisAccessControl';
import {
  STAFF_PERMISSIONS_MIGRATION_SQL,
  countEnabledPermissions,
  resolveStaffPermissions,
} from '../lib/staffPermissions';
import { getStoredUser } from '../lib/auth';
import { UserAccount } from '../types/auth';
import {
  doesRecordMatchAdminOwnerFilter,
  doesSubscriberMatchScope,
  getResellerTier,
  isFieldAgentRole,
  isFieldAgentVisibleToUser,
  isVisibleToCurrentUser,
  resolveAdminDealerFilterIds,
  resolveResellerScope,
} from '../lib/resellerEngine';

export type TabType = 'ALL' | 'CLIENT' | 'AGENT' | 'MANAGER' | 'ADMIN' | 'DEALER' | 'SUB_DEALER';

export interface PortalUserRow {
  id: string;
  username: string;
  pppoe_username?: string;
  full_name?: string;
  fullName?: string;
  displayName?: string;
  phone?: string;
  role: string;
  area?: string;
  assignedArea?: string;
  department?: string;
  account_status?: string;
  billing_status?: string;
  is_suspended?: boolean;
  isActive?: boolean;
  installation_date?: string | null;
  installed_at?: string | null;
  created_at?: string;
  createdAt?: string;
  password?: string;
  email?: string;
  package_profile?: string;
  assigned_package_profile?: string;
  original_package_profile?: string;
  package_name?: string;
  package_profile_name?: string;
  mikrotik_profile?: string;
  profile?: string;
  package_speed?: string;
  monthly_fee?: number;
  package_volume_gb?: number;
  cnic?: string;
  address?: string;
  cash_in_hand?: number;
  advance_balance?: number;
  base_salary?: number;
  can_access_gis_map?: boolean | null;
  gis_map_permission?: GisMapPermission | string | null;
  permissions?: Record<string, any> | null;
  tier_level?: string | null;
  parent_dealer_id?: string | null;
  dealer_id?: string | null;
  sub_dealer_id?: string | null;
  created_by_id?: string | null;
  wallet_balance?: number | null;
  credit_limit?: number | null;
}

export interface UsersTableProps {
  currentUser?: UserAccount | null;
  onSelectSubscriber?: (username: string) => void;
  onSelectAgent?: (agentIdOrUsername: string) => void;
  onEditUser?: (user: PortalUserRow) => void;
  onResetPassword?: (user: PortalUserRow) => void;
  onToggleStatus?: (user: PortalUserRow) => void;
  onDeleteUser?: (user: PortalUserRow) => void;
  onWhatsAppDispatch?: (user: PortalUserRow) => void;
  onRefresh?: () => void;
  refreshTrigger?: number;
}

export const UsersTable: React.FC<UsersTableProps> = ({
  currentUser,
  onSelectSubscriber,
  onSelectAgent,
  onEditUser,
  onResetPassword,
  onToggleStatus,
  onDeleteUser,
  onWhatsAppDispatch,
  onRefresh,
  refreshTrigger = 0,
}) => {
  const effectiveUser = currentUser || getStoredUser();
  const { activeSessions } = useISP();
  // 1. Strict Role Tabs & Directory Multi-Filter State
  const [activeTab, setActiveTab] = useState<TabType>('ALL');
  const [dealerFilter, setDealerFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<
    'ALL' | 'ACTIVE' | 'EXPIRED' | 'ONLINE' | 'OFFLINE' | 'PENDING_MATERIAL'
  >('ALL');
  const [areaFilter, setAreaFilter] = useState<string>('ALL');
  const [fullNameQuery, setFullNameQuery] = useState('');
  const [usernameQuery, setUsernameQuery] = useState('');
  const [sortBy, setSortBy] = useState<UserSortField>('default');
  const [sortDir, setSortDir] = useState<UserSortDirection>('desc');
  const [users, setUsers] = useState<PortalUserRow[]>([]);
  const [invoices, setInvoices] = useState<SupabaseInvoice[]>([]);
  const [fieldMaterialIndex, setFieldMaterialIndex] = useState<{
    byUsername: Map<string, FieldMaterialBillingRow[]>;
    bySubscriberId: Map<string, FieldMaterialBillingRow[]>;
  }>(() => ({ byUsername: new Map(), bySubscriberId: new Map() }));
  const [pendingMaterialModalUser, setPendingMaterialModalUser] = useState<PortalUserRow | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [updatingGisUserId, setUpdatingGisUserId] = useState<string | null>(null);
  const [gisSchemaNotice, setGisSchemaNotice] = useState<string | null>(null);
  const [copiedGisSql, setCopiedGisSql] = useState(false);

  // Google Drive Database Backup State & History Vault
  const [driveBackupRecord, setDriveBackupRecord] = useState<DriveBackupRecord | null>(null);
  const [driveBackupHistory, setDriveBackupHistory] = useState<DriveBackupLogEntry[]>([]);
  const [isLoadingDriveHistory, setIsLoadingDriveHistory] = useState(false);
  const [driveBackupConfigured, setDriveBackupConfigured] = useState(false);
  const [driveBackupSchedule, setDriveBackupSchedule] = useState('Daily at 03:00 AM PKT (Asia/Karachi)');
  const [isBackingUpDrive, setIsBackingUpDrive] = useState(false);
  const [driveToast, setDriveToast] = useState<{
    type: 'success' | 'error';
    title: string;
    message: string;
    fileUrl?: string | null;
    csvUrl?: string | null;
  } | null>(null);

  const loadDriveBackupStatus = useCallback(async () => {
    setIsLoadingDriveHistory(true);
    try {
      const [statusRes, historyRes] = await Promise.all([
        apiGetGoogleDriveBackupStatus(),
        apiGetGoogleDriveBackupHistory(25),
      ]);
      if (statusRes.ok) {
        if (statusRes.backup) setDriveBackupRecord(statusRes.backup);
        if (typeof statusRes.configured === 'boolean') setDriveBackupConfigured(statusRes.configured);
        if (statusRes.schedule) setDriveBackupSchedule(statusRes.schedule);
      }
      if (historyRes.ok) {
        const list = Array.isArray(historyRes.history)
          ? historyRes.history
          : Array.isArray(historyRes.backups)
            ? historyRes.backups
            : [];
        setDriveBackupHistory(list);
        if (typeof historyRes.configured === 'boolean') setDriveBackupConfigured(historyRes.configured);
        if (historyRes.schedule) setDriveBackupSchedule(historyRes.schedule);
        if (!statusRes.backup?.lastBackupAt && list.length > 0) {
          const latest = list[0];
          setDriveBackupRecord({
            tenantId: latest.tenant_id || 'youth-net',
            status: 'success',
            lastBackupAt: latest.created_at,
            lastAttemptAt: latest.created_at,
            lastTrigger: latest.trigger_type,
            fileName: latest.file_name,
            fileUrl: latest.file_url,
            csvUrl: latest.csv_url || null,
            dateStr: latest.created_at.slice(0, 10),
            counts: latest.record_counts,
            error: null,
          });
        }
      }
    } catch {
      // Non-blocking status/history check
    } finally {
      setIsLoadingDriveHistory(false);
    }
  }, []);

  const handleBackupToGoogleDrive = useCallback(async () => {
    if (isBackingUpDrive) return;
    setIsBackingUpDrive(true);
    setDriveToast(null);
    try {
      const res = await apiTriggerGoogleDriveBackup();
      if (res.ok) {
        const backedUpAt = res.backedUpAt || new Date().toISOString();
        setDriveBackupConfigured(true);
        setDriveBackupRecord((prev) => ({
          tenantId: res.tenantId || prev?.tenantId || 'youth-net',
          status: 'success',
          lastBackupAt: backedUpAt,
          lastAttemptAt: backedUpAt,
          lastTrigger: 'manual',
          fileName: res.fileName || prev?.fileName || null,
          fileUrl: res.fileUrl || null,
          csvUrl: res.csvUrl || null,
          dateStr: res.dateStr || null,
          counts: res.counts || null,
          error: null,
        }));
        const newLogEntry: DriveBackupLogEntry = res.backupLog || {
          id: `manual-${Date.now()}`,
          tenant_id: res.tenantId || 'youth-net',
          file_name: res.fileName || 'database-backup.json',
          file_url: res.fileUrl || null,
          csv_url: res.csvUrl || null,
          created_at: backedUpAt,
          trigger_type: 'manual',
          record_counts: res.counts || null,
        };
        setDriveBackupHistory((prev) => [
          newLogEntry,
          ...prev.filter((item) => item.id !== newLogEntry.id),
        ]);
        const subCount = res.counts?.subscribers ?? 0;
        const invCount = res.counts?.invoices ?? 0;
        setDriveToast({
          type: 'success',
          title: 'Google Drive Backup Completed',
          message: `${res.fileName || 'Database snapshot'} saved (${subCount} subscribers, ${invCount} invoices).`,
          fileUrl: res.fileUrl || null,
          csvUrl: res.csvUrl || null,
        });
        void loadDriveBackupStatus();
      } else {
        setDriveToast({
          type: 'error',
          title: 'Google Drive Backup Failed',
          message: res.error || 'Unable to upload database snapshot to Google Drive.',
        });
      }
    } catch (err: any) {
      setDriveToast({
        type: 'error',
        title: 'Google Drive Backup Failed',
        message: err?.message || 'Unexpected network error while triggering backup.',
      });
    } finally {
      setIsBackingUpDrive(false);
    }
  }, [isBackingUpDrive, loadDriveBackupStatus]);

  const formatLastDriveBackupLabel = (iso?: string | null): string => {
    if (!iso) return 'Ready to Sync';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return 'Ready to Sync';
    return `Last Backup: ${d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })}`;
  };

  // 2. Fetch Users strictly from Supabase PostgreSQL portal_users table (No Mock Fallbacks)
  const fetchUsers = useCallback(async () => {
    setIsLoading(true);
    try {
      // Purge stale/prototype arrays from localStorage immediately
      try {
        localStorage.removeItem('portal_users');
        localStorage.removeItem('isp_users');
        localStorage.removeItem('youthnet_portal_users');
        localStorage.removeItem('youthnet_db_portal_users');
        localStorage.removeItem('netpulse_user_accounts_v1');
      } catch {}

      const [usersRes, invoicesRes, matIndex] = await Promise.all([
        supabase
          .from('portal_users')
          .select('*')
          .order('created_at', { ascending: false, nullsFirst: false }),
        supabase
          .from('invoices')
          .select('id, subscriber_username, amount, paid_amount, status'),
        fetchUnbilledFieldMaterialLogsIndex(supabase),
      ]);

      if (!usersRes.error && usersRes.data) {
        // Direct state replacement - Never append or merge with dummy data
        setUsers(usersRes.data as PortalUserRow[]);
      } else if (usersRes.error) {
        console.error('Error fetching portal_users from Supabase:', usersRes.error);
      }

      if (!invoicesRes.error && Array.isArray(invoicesRes.data)) {
        setInvoices(invoicesRes.data as SupabaseInvoice[]);
      }

      setFieldMaterialIndex(matIndex);
    } catch (err) {
      console.error('Failed to load portal_users from Supabase:', err);
    } finally {
      setIsLoading(false);
    }
  }, []);

  // 3. Supabase Realtime Listener (Replace / update by unique ID, never duplicate)
  useEffect(() => {
    fetchUsers();
    if (!resellerScope.isIsolated) {
      void loadDriveBackupStatus();
    }

    const channel = supabase
      .channel('portal_users_realtime_users_table')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'portal_users' },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            setUsers((prev) => {
              const newRow = payload.new as PortalUserRow;
              const exists = prev.some((u) => u.id === newRow?.id || (u?.username || '').toLowerCase() === (newRow?.username || '').toLowerCase());
              if (exists) {
                return prev.map((u) => (u.id === newRow?.id ? newRow : u));
              }
              return [newRow, ...prev];
            });
          } else if (payload.eventType === 'UPDATE') {
            setUsers((prev) => {
              const updatedRow = payload.new as PortalUserRow;
              return prev.map((u) => (u.id === updatedRow?.id ? updatedRow : u));
            });
          } else if (payload.eventType === 'DELETE') {
            setUsers((prev) => {
              const deletedRow = payload.old as { id: string };
              return prev.filter((u) => u.id !== deletedRow?.id);
            });
          }
        }
      )
      .subscribe();

    const matChannel = supabase
      .channel('field_material_logs_users_table_sync')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'field_material_logs' },
        () => {
          void fetchUnbilledFieldMaterialLogsIndex(supabase).then(setFieldMaterialIndex);
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
      supabase.removeChannel(matChannel);
    };
  }, [fetchUsers, refreshTrigger]);

  // 4. Strict Multi-Tier Reseller Scope + Admin Dealer Filter Evaluation
  const resellerScope = resolveResellerScope(effectiveUser, users as any);
  const allResellers = (users || []).filter((u) => getResellerTier(u) !== null);
  const adminDealerSelection = resolveAdminDealerFilterIds(dealerFilter, allResellers as any, true);

  const scopedUsers = (users || []).filter((u) => {
    if (resellerScope.isIsolated) {
      const roleUpper = (u?.role || '').toUpperCase();
      if (roleUpper === 'CLIENT') {
        return isVisibleToCurrentUser(u, effectiveUser, {
          childSubDealerIds: resellerScope.allowedResellerIds,
          allowedSubscriberUsernames: resellerScope.allowedSubscriberUsernames,
        });
      }
      // Resellers also see their OWN created Field Agents (never Master ISP or other resellers' agents)
      if (isFieldAgentRole(roleUpper)) {
        return isFieldAgentVisibleToUser(u, effectiveUser, {
          childSubDealerIds: resellerScope.allowedResellerIds,
        });
      }
      // Dealers may also inspect their own Sub-Dealers in the table; Sub-Dealers only see own subscribers/agents
      if (resellerScope.tier === 'DEALER' && getResellerTier(u) === 'SUB_DEALER') {
        return u.parent_dealer_id === resellerScope.resellerId;
      }
      return false;
    }

    // Admin Filter by Owner (All / Master Direct / Specific Dealer / Sub-Dealer)
    return doesRecordMatchAdminOwnerFilter(u, adminDealerSelection);
  });

  const availableAreas = Array.from(
    new Set(
      scopedUsers
        .map((u) => String(u.area || u.assignedArea || '').trim())
        .filter((a) => a.length > 0)
    )
  ).sort((a, b) => a.localeCompare(b));

  const onlineUsernameSet = React.useMemo(() => {
    const set = new Set<string>();
    for (const s of activeSessions || []) {
      const key = String((s as any)?.username || (s as any)?.name || '')
        .trim()
        .toLowerCase();
      if (key) set.add(key);
    }
    return set;
  }, [activeSessions]);

  const classifyUserStatus = useCallback(
    (u: PortalUserRow) => {
      const unameKey = String(u.pppoe_username || u.username || '')
        .trim()
        .toLowerCase();
      const isOnline = Boolean(unameKey && onlineUsernameSet.has(unameKey));
      const acctStatus = String(u.account_status || '').trim().toUpperCase();
      const billStatus = String(u.billing_status || '').trim().toUpperCase();
      const rawProfile = String(
        u.mikrotik_profile ||
          u.profile ||
          u.package_profile ||
          u.package_name ||
          ''
      ).trim();

      const isExpired =
        acctStatus === 'EXPIRED' ||
        billStatus === 'EXPIRED' ||
        billStatus === 'SUSPENDED_EXPIRED' ||
        billStatus === 'PENDING_RECHARGE' ||
        u.is_suspended === true ||
        isExpiryOrBlockedProfile(rawProfile);

      const isSuspended =
        !isExpired &&
        (acctStatus === 'SUSPENDED' ||
          acctStatus === 'DISABLED' ||
          u.isActive === false);

      const isActive = !isExpired && !isSuspended;

      return { isOnline, isExpired, isSuspended, isActive };
    },
    [onlineUsernameSet]
  );

  const cleanFullNameQuery = (fullNameQuery || '').trim().toLowerCase();
  const cleanUsernameQuery = (usernameQuery || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();

  // Base pool filtered by Role, Area, Full Name, and Username (used for live Status Pill counts)
  const preStatusFilteredUsers = scopedUsers.filter((u) => {
    // Dedicated Full Name filter
    const displayName = (u?.full_name || u?.fullName || u?.displayName || '').toLowerCase();
    const matchesFullName = !cleanFullNameQuery || displayName.includes(cleanFullNameQuery);

    // Dedicated PPPoE Username filter
    const primaryUsername = (u?.username || '').toLowerCase();
    const pppoeUsername = (u?.pppoe_username || '').toLowerCase();
    const matchesUsername =
      !cleanUsernameQuery ||
      primaryUsername.includes(cleanUsernameQuery) ||
      pppoeUsername.includes(cleanUsernameQuery);

    // Strict Role filter (exact match)
    const userRole = (u?.role || '').toUpperCase();
    const userTier = getResellerTier(u);
    const matchesRole =
      activeTab === 'ALL' ||
      userRole === (activeTab || '').toUpperCase() ||
      (activeTab === 'DEALER' && userTier === 'DEALER') ||
      (activeTab === 'SUB_DEALER' && userTier === 'SUB_DEALER');

    // Coverage Area filter
    const matchesArea =
      areaFilter === 'ALL' ||
      String(u.area || u.assignedArea || '').trim().toLowerCase() ===
        areaFilter.trim().toLowerCase();

    return matchesFullName && matchesUsername && matchesRole && matchesArea;
  });

  // Map of unbilled field_material_logs grouped per user (by subscriber_id / portal_user_id / username)
  const pendingMaterialByUserId = React.useMemo(() => {
    const map = new Map<string, { items: FieldMaterialBillingRow[]; total: number }>();
    for (const u of users || []) {
      map.set(u.id, getUnbilledFieldMaterialsForUser(u, fieldMaterialIndex));
    }
    return map;
  }, [users, fieldMaterialIndex]);

  // Live Status Pill Counts (computed before statusFilter so all pills stay accurate)
  const statusCounts = React.useMemo(() => {
    let active = 0;
    let expired = 0;
    let online = 0;
    let offline = 0;
    let pendingMaterial = 0;
    for (const u of preStatusFilteredUsers) {
      const st = classifyUserStatus(u);
      if (st.isActive) active += 1;
      if (st.isExpired) expired += 1;
      if (st.isOnline) online += 1;
      else offline += 1;
      if ((pendingMaterialByUserId.get(u.id)?.total || 0) > 0) pendingMaterial += 1;
    }
    return {
      all: preStatusFilteredUsers.length,
      active,
      expired,
      online,
      offline,
      pendingMaterial,
    };
  }, [preStatusFilteredUsers, classifyUserStatus, pendingMaterialByUserId]);

  const filteredUsers = React.useMemo(() => {
    const matched = preStatusFilteredUsers.filter((u) => {
      if (statusFilter === 'ALL') return true;
      if (statusFilter === 'PENDING_MATERIAL') {
        return (pendingMaterialByUserId.get(u.id)?.total || 0) > 0;
      }
      const st = classifyUserStatus(u);
      if (statusFilter === 'ACTIVE') return st.isActive;
      if (statusFilter === 'EXPIRED') return st.isExpired;
      if (statusFilter === 'ONLINE') return st.isOnline;
      if (statusFilter === 'OFFLINE') return !st.isOnline;
      return true;
    });

    return sortPortalUsers(matched, sortBy, sortDir);
  }, [preStatusFilteredUsers, statusFilter, sortBy, sortDir, classifyUserStatus, pendingMaterialByUserId]);

  const handleColumnSort = (column: Exclude<UserSortField, 'default'>) => {
    if (sortBy === column) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(column);
      setSortDir(column === 'install_date' ? 'desc' : 'asc');
    }
  };

  const hasActiveFilters =
    Boolean(fullNameQuery.trim()) ||
    Boolean(usernameQuery.trim()) ||
    statusFilter !== 'ALL' ||
    areaFilter !== 'ALL' ||
    dealerFilter !== 'ALL' ||
    sortBy !== 'default';

  const handleResetFilters = () => {
    setFullNameQuery('');
    setUsernameQuery('');
    setStatusFilter('ALL');
    setAreaFilter('ALL');
    setDealerFilter('ALL');
    setSortBy('default');
    setSortDir('desc');
  };

  const handleExportAccounts = (format: 'csv' | 'xlsx') => {
    if (filteredUsers.length === 0) {
      setActionNotice('No matching accounts to export under the current filters.');
      setTimeout(() => setActionNotice(null), 3500);
      return;
    }

    const exportInput = {
      users: filteredUsers as any[],
      allPortalUsers: users as any[],
      invoices,
      tariffMap: getCachedPackageTariffs(),
    };

    const result =
      format === 'csv'
        ? exportSubscribersToCsv(exportInput)
        : exportSubscribersToExcel(exportInput);

    setActionNotice(
      `Exported ${result.count} account${result.count === 1 ? '' : 's'} to ${result.filename}.`
    );
    setTimeout(() => setActionNotice(null), 4000);
  };

  // Dynamic Badge Counts based on live scoped data
  const totalCount = scopedUsers.length;
  const clientCount = scopedUsers.filter((u) => (u.role || '').toUpperCase() === 'CLIENT').length;
  const subDealerCount = scopedUsers.filter((u) => getResellerTier(u) === 'SUB_DEALER').length;
  const agentCount = scopedUsers.filter((u) => isFieldAgentRole(u.role)).length;
  const managerCount = scopedUsers.filter((u) => (u.role || '').toUpperCase() === 'MANAGER').length;
  const adminCount = scopedUsers.filter((u) => (u.role || '').toUpperCase() === 'ADMIN').length;

  // Ensure isolated resellers never sit on a hidden staff/admin tab
  useEffect(() => {
    if (!resellerScope.isIsolated) return;
    if (resellerScope.tier === 'SUB_DEALER' && activeTab !== 'CLIENT' && activeTab !== 'AGENT') {
      setActiveTab('CLIENT');
    } else if (
      resellerScope.tier === 'DEALER' &&
      activeTab !== 'CLIENT' &&
      activeTab !== 'AGENT' &&
      activeTab !== 'SUB_DEALER'
    ) {
      setActiveTab('CLIENT');
    }
  }, [resellerScope.isIsolated, resellerScope.tier, activeTab]);

  // Status toggle handler directly updating Supabase
  const handleToggleStatus = async (user: PortalUserRow) => {
    if (onToggleStatus) {
      onToggleStatus(user);
      return;
    }

    const currentStatus = (user.account_status || (user.isActive === false ? 'SUSPENDED' : 'ACTIVE')).toUpperCase();
    const nextStatus = currentStatus === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';

    try {
      const { error } = await supabase
        .from('portal_users')
        .update({
          account_status: nextStatus,
        })
        .eq('id', user.id);

      if (!error) {
        setUsers((prev) =>
          prev.map((u) => (u.id === user.id ? { ...u, account_status: nextStatus, isActive: nextStatus === 'ACTIVE' } : u))
        );
        setActionNotice(`Account @${user.username} is now ${nextStatus}.`);
        setTimeout(() => setActionNotice(null), 3500);
      }
    } catch (err) {
      console.error('Failed to toggle status:', err);
    }
  };

  // Update per-user Fiber GIS & Map access directly in Supabase portal_users
  const handleUpdateGisPermission = async (user: PortalUserRow, nextPermission: GisMapPermission) => {
    setUpdatingGisUserId(user.id);
    try {
      const res = await updatePortalUserGisPermission({
        userId: user.id,
        username: user.username,
        permission: nextPermission,
      });

      if (res.ok) {
        setUsers((prev) =>
          prev.map((u) =>
            u.id === user.id
              ? {
                  ...u,
                  can_access_gis_map: res.can_access_gis_map,
                  gis_map_permission: res.gis_map_permission,
                }
              : u
          )
        );
        const label =
          GIS_PERMISSION_OPTIONS.find((o) => o.value === nextPermission)?.label || nextPermission;
        setActionNotice(`Fiber GIS & Map access for @${user.username} set to "${label}".`);
        setTimeout(() => setActionNotice(null), 4000);
        if (res.schemaMissing) {
          setGisSchemaNotice(
            res.error || 'Run the portal_users GIS permission SQL migration in Supabase.'
          );
        } else {
          setGisSchemaNotice(null);
        }
      } else {
        setActionNotice(res.error || 'Failed to update Fiber GIS permission.');
        setTimeout(() => setActionNotice(null), 5000);
      }
    } finally {
      setUpdatingGisUserId(null);
    }
  };

  // One-click copy credentials
  const handleCopyCredentials = (user: PortalUserRow) => {
    const displayName = user.full_name || user.fullName || user.displayName || user.username;
    const text = buildStandardWhatsAppCredentialText(
      displayName,
      user.username,
      user.password || '•••••••• (Existing)',
      getPortalUrlForRole(user.role as any)
    );
    navigator.clipboard.writeText(text);
    setCopiedId(user.id);
    setTimeout(() => setCopiedId(null), 2500);
  };

  return (
    <div className="space-y-4">
      {/* Action Notification Banner */}
      {actionNotice && (
        <div className="p-3 bg-emerald-950/90 border border-emerald-700 rounded-xl text-emerald-300 text-xs font-mono flex items-center gap-2.5 animate-fadeIn shadow-lg">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{actionNotice}</span>
        </div>
      )}

      {/* Optional SQL Column Migration Banner if portal_users columns are not yet added */}
      {gisSchemaNotice && (
        <div className="p-3 bg-amber-950/80 border border-amber-700/80 rounded-xl text-amber-200 text-xs font-mono flex flex-wrap items-center justify-between gap-2.5 shadow-lg">
          <div className="flex items-center gap-2 min-w-0">
            <Database className="w-4 h-4 text-amber-400 shrink-0" />
            <span>{gisSchemaNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              navigator.clipboard?.writeText(STAFF_PERMISSIONS_MIGRATION_SQL);
              setCopiedGisSql(true);
              setTimeout(() => setCopiedGisSql(false), 3000);
            }}
            className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-[11px] flex items-center gap-1.5 shrink-0 cursor-pointer transition"
          >
            {copiedGisSql ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copiedGisSql ? 'SQL Copied!' : 'Copy ALTER TABLE SQL'}</span>
          </button>
        </div>
      )}

      {/* Role Filter Tabs & Search Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-slate-900 border border-slate-800 p-3 rounded-xl shadow-md">
        {/* Strict Role Filtering Tabs (Hidden for Resellers — show clean subscriber header instead) */}
        {resellerScope.isIsolated ? (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0 scrollbar-none">
            <button
              type="button"
              onClick={() => setActiveTab('CLIENT')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'CLIENT'
                  ? 'bg-cyan-600 text-slate-950 font-bold shadow-md shadow-cyan-950/40'
                  : 'bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800'
              }`}
            >
              <span>My PPPoE Subscribers</span>
              <span
                className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                  activeTab === 'CLIENT'
                    ? 'bg-slate-950 text-cyan-300 font-bold'
                    : 'bg-slate-800 text-slate-400'
                }`}
              >
                {clientCount}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('AGENT')}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition cursor-pointer flex items-center gap-1.5 ${
                activeTab === 'AGENT'
                  ? 'bg-cyan-600 text-slate-950 font-bold shadow-md shadow-cyan-950/40'
                  : 'bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800'
              }`}
            >
              <span>My Field Agents</span>
              <span
                className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                  activeTab === 'AGENT'
                    ? 'bg-slate-950 text-cyan-300 font-bold'
                    : 'bg-slate-800 text-slate-400'
                }`}
              >
                {agentCount}
              </span>
            </button>
            {resellerScope.tier === 'DEALER' && subDealerCount > 0 && (
              <button
                type="button"
                onClick={() => setActiveTab('SUB_DEALER')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition cursor-pointer flex items-center gap-1.5 ${
                  activeTab === 'SUB_DEALER'
                    ? 'bg-cyan-600 text-slate-950 font-bold shadow-md shadow-cyan-950/40'
                    : 'bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800'
                }`}
              >
                <span>My Sub-Dealers</span>
                <span
                  className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                    activeTab === 'SUB_DEALER'
                      ? 'bg-slate-950 text-cyan-300 font-bold'
                      : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {subDealerCount}
                </span>
              </button>
            )}
          </div>
        ) : (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0 scrollbar-none">
            {[
              { id: 'ALL' as TabType, label: 'All Users', count: totalCount },
              { id: 'CLIENT' as TabType, label: 'Clients', count: clientCount },
              { id: 'AGENT' as TabType, label: 'Field Agents', count: agentCount },
              { id: 'MANAGER' as TabType, label: 'Managers', count: managerCount },
              { id: 'ADMIN' as TabType, label: 'Administrators', count: adminCount },
            ].map((tab) => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition cursor-pointer flex items-center gap-1.5 border ${
                  activeTab === tab.id
                    ? 'bg-[#3B66F5] text-white border-[#3B66F5] dark:bg-cyan-600 dark:text-slate-950 dark:border-cyan-500 font-semibold dark:shadow-md dark:shadow-cyan-950/40'
                    : 'bg-[#F8FAFC] hover:bg-[#E2E8F0] text-[#334155] border-[#CBD5E1] dark:bg-slate-950 dark:text-slate-400 dark:hover:text-slate-200 dark:border-slate-800'
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                    activeTab === tab.id
                      ? 'bg-white/20 text-white dark:bg-slate-950 dark:text-cyan-300 font-bold'
                      : 'bg-[#F1F5F9] text-[#475569] border border-[#D5DEE8] dark:bg-slate-800 dark:text-slate-400 dark:border-transparent'
                  }`}
                >
                  {tab.count}
                </span>
              </button>
            ))}
          </div>
        )}

        {/* Owner Filter, Area Filter, Export & Refresh */}
        <div className="flex flex-wrap items-center gap-2">
          {!resellerScope.isIsolated && allResellers.length > 0 && (
            <select
              value={dealerFilter}
              onChange={(e) => setDealerFilter(e.target.value)}
              className="px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-200 text-xs focus:outline-none focus:border-cyan-500"
              title="Filter by Owner (All / Master Direct / Specific Dealer / Sub-Dealer)"
            >
              <option value="ALL">Filter by Owner: All Owners</option>
              <option value="DIRECT_ISP">Master Direct ISP Only</option>
              {allResellers
                .filter((r) => getResellerTier(r) === 'DEALER')
                .map((d) => (
                  <React.Fragment key={d.id}>
                    <option value={d.id}>
                      [Dealer] {d.full_name || d.username} (@{d.username})
                    </option>
                    {allResellers
                      .filter((s) => s.parent_dealer_id === d.id)
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          &nbsp;&nbsp;↳ [Sub-Dealer] {s.full_name || s.username} (@{s.username})
                        </option>
                      ))}
                  </React.Fragment>
                ))}
              {allResellers
                .filter((r) => getResellerTier(r) === 'SUB_DEALER' && !r.parent_dealer_id)
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    [Sub-Dealer] {s.full_name || s.username} (@{s.username})
                  </option>
                ))}
            </select>
          )}

          {availableAreas.length > 0 && (
            <select
              value={areaFilter}
              onChange={(e) => setAreaFilter(e.target.value)}
              className="px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-slate-200 text-xs focus:outline-none focus:border-cyan-500 max-w-[175px]"
              title="Filter by Coverage Area"
            >
              <option value="ALL">Area: All Sectors</option>
              {availableAreas.map((area) => (
                <option key={area} value={area}>
                  {area}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={() => handleExportAccounts('csv')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-[#F8FAFC] hover:bg-[#E2E8F0] text-[#334155] border border-[#CBD5E1] dark:bg-cyan-950/60 dark:hover:bg-cyan-900/75 dark:border-cyan-700/70 dark:text-cyan-300 rounded-lg font-semibold text-xs transition cursor-pointer whitespace-nowrap"
            title="Export filtered accounts to CSV (includes Net Arrears, Password & Package)"
          >
            <Download className="w-3.5 h-3.5 text-[#475569] dark:text-cyan-400" />
            <span>Export CSV</span>
          </button>

          <button
            type="button"
            onClick={() => handleExportAccounts('xlsx')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-[#ECFDF5] hover:bg-[#D1FAE5] text-[#065F46] border border-[#A7F3D0] dark:bg-emerald-950/60 dark:hover:bg-emerald-900/75 dark:border-emerald-700/70 dark:text-emerald-300 rounded-lg font-semibold text-xs transition cursor-pointer whitespace-nowrap"
            title="Export filtered accounts to Excel (.xlsx)"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-[#065F46] dark:text-emerald-400" />
            <span>Export Excel</span>
          </button>

          {!resellerScope.isIsolated && (
            <button
              type="button"
              onClick={() => void handleBackupToGoogleDrive()}
              disabled={isBackingUpDrive}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-[#EEF2FF] hover:bg-[#E0E7FF] text-[#3730A3] border border-[#C7D2FE] dark:bg-indigo-950/60 dark:hover:bg-indigo-900/75 dark:border-indigo-700/70 dark:text-indigo-300 rounded-lg font-semibold text-xs transition cursor-pointer whitespace-nowrap disabled:opacity-60"
              title="Export full Supabase database snapshot + subscribers CSV to Google Drive (auto-runs daily at 03:00 AM PKT)"
            >
              {isBackingUpDrive ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#3730A3] dark:text-indigo-300" />
              ) : (
                <CloudUpload className="w-3.5 h-3.5 text-[#3730A3] dark:text-indigo-400" />
              )}
              <span>{isBackingUpDrive ? 'Backing up...' : 'Backup to Google Drive'}</span>
            </button>
          )}

          {!resellerScope.isIsolated && (
            <span
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-mono bg-[#F1F5F9] text-[#475569] border border-[#CBD5E1] dark:bg-slate-950 dark:text-slate-400 dark:border-slate-800 whitespace-nowrap"
              title="Automated daily backup runs at 03:00 AM PKT (Asia/Karachi)"
            >
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  driveBackupRecord?.lastBackupAt
                    ? 'bg-emerald-500'
                    : 'bg-indigo-400 dark:bg-indigo-500'
                }`}
              />
              <span>{formatLastDriveBackupLabel(driveBackupRecord?.lastBackupAt)}</span>
              {isSafeExternalHttpsUrl(driveBackupRecord?.fileUrl) && (
                <a
                  href={driveBackupRecord!.fileUrl!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center text-[#3730A3] hover:underline dark:text-indigo-300 ml-0.5"
                  title="Open latest backup file in Google Drive"
                >
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </span>
          )}

          <button
            onClick={() => {
              fetchUsers();
              if (onRefresh) onRefresh();
            }}
            disabled={isLoading}
            className="p-1.5 bg-[#F8FAFC] hover:bg-[#E2E8F0] text-[#334155] border border-[#CBD5E1] dark:bg-slate-950 dark:hover:bg-slate-800 dark:border-slate-700 rounded-lg dark:text-slate-400 dark:hover:text-white transition cursor-pointer disabled:opacity-60"
            title="Refresh from Supabase"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin text-[#3B66F5] dark:text-cyan-400' : ''}`} />
          </button>
        </div>
      </div>

      {/* Dedicated Full Name, Username, Status Pills & Sort Toolbar */}
      <div className="bg-slate-900 border border-slate-800 p-3 rounded-xl shadow-md space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 items-center">
          {/* Dedicated Search by Full Name */}
          <div className="relative lg:col-span-4">
            <User className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              placeholder="Search Full Name..."
              value={fullNameQuery}
              onChange={(e) => setFullNameQuery(e.target.value)}
              aria-label="Search by Full Name"
              className="w-full pl-8 pr-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-slate-100 text-xs focus:outline-none focus:border-cyan-500"
            />
          </div>

          {/* Dedicated Search by PPPoE Username */}
          <div className="relative lg:col-span-4">
            <AtSign className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-cyan-400" />
            <input
              type="text"
              placeholder="Search Username @..."
              value={usernameQuery}
              onChange={(e) => setUsernameQuery(e.target.value)}
              aria-label="Search by PPPoE Username"
              className="w-full pl-8 pr-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-cyan-200 text-xs font-mono focus:outline-none focus:border-cyan-500"
            />
          </div>

          {/* Sort Dropdown (synced with clickable column headers) */}
          <div className="relative lg:col-span-2">
            <ArrowUpDown className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <select
              value={sortBy === 'default' ? 'default' : `${sortBy}:${sortDir}`}
              onChange={(e) => {
                const val = e.target.value;
                if (val === 'default') {
                  setSortBy('default');
                  setSortDir('desc');
                } else {
                  const [col, dir] = val.split(':') as [Exclude<UserSortField, 'default'>, UserSortDirection];
                  setSortBy(col);
                  setSortDir(dir === 'asc' ? 'asc' : 'desc');
                }
              }}
              aria-label="Sort accounts"
              className="w-full pl-8 pr-2.5 py-2 bg-slate-950 border border-slate-700 rounded-lg text-slate-200 text-xs focus:outline-none focus:border-cyan-500"
            >
              <option value="default">Sort: Newest First</option>
              <option value="full_name:asc">Full Name (A–Z)</option>
              <option value="full_name:desc">Full Name (Z–A)</option>
              <option value="username:asc">Username (A–Z)</option>
              <option value="username:desc">Username (Z–A)</option>
              <option value="install_date:desc">Install Date (Newest)</option>
              <option value="install_date:asc">Install Date (Oldest)</option>
            </select>
          </div>

          {/* Reset Filters Button */}
          <div className="lg:col-span-2 flex justify-end">
            <button
              type="button"
              onClick={handleResetFilters}
              disabled={!hasActiveFilters}
              className={`w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border transition whitespace-nowrap ${
                hasActiveFilters
                  ? 'bg-[#FEF2F2] hover:bg-[#FEE2E2] border-[#FECACA] text-[#991B1B] dark:bg-rose-950/60 dark:hover:bg-rose-900/70 dark:border-rose-700/80 dark:text-rose-200 cursor-pointer'
                  : 'bg-[#F1F5F9] border-[#E2E8F0] text-[#94A3B8] dark:bg-slate-950 dark:border-slate-800 dark:text-slate-500 cursor-not-allowed'
              }`}
              title="Reset Full Name, Username, Status, Area, Owner & Sort filters"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset Filters</span>
            </button>
          </div>
        </div>

        {/* Status Filter Pills with Live Counts */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#D5DEE8] dark:border-slate-800/80">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                {
                  id: 'ALL' as const,
                  label: 'All',
                  count: statusCounts.all,
                  activeClass: 'bg-[#3B66F5] text-white border-[#3B66F5] dark:bg-cyan-600 dark:text-slate-950 dark:border-cyan-400 font-semibold',
                  idleClass: 'bg-[#F8FAFC] hover:bg-[#E2E8F0] text-[#334155] border-[#CBD5E1] dark:bg-slate-950 dark:text-slate-300 dark:border-slate-800 dark:hover:border-slate-700',
                  badgeActive: 'bg-white/20 text-white dark:bg-slate-950 dark:text-cyan-300',
                  badgeIdle: 'bg-[#F1F5F9] text-[#475569] dark:bg-slate-800 dark:text-slate-300',
                },
                {
                  id: 'ACTIVE' as const,
                  label: 'ACTIVE',
                  count: statusCounts.active,
                  activeClass: 'bg-emerald-700 text-white border-emerald-700 dark:bg-emerald-600 dark:text-slate-950 dark:border-emerald-400 font-semibold',
                  idleClass: 'bg-[#DCFCE7] hover:bg-[#BBF7D0] text-[#166534] border-[#BBF7D0] dark:bg-slate-950 dark:text-emerald-300 dark:border-emerald-900/70 dark:hover:border-emerald-700',
                  badgeActive: 'bg-white/20 text-white dark:bg-slate-950 dark:text-emerald-300',
                  badgeIdle: 'bg-[#F8FAFC]/80 text-[#166534] dark:bg-emerald-950 dark:text-emerald-300',
                },
                {
                  id: 'EXPIRED' as const,
                  label: 'EXPIRED (Expiry Pool)',
                  count: statusCounts.expired,
                  activeClass: 'bg-amber-700 text-white border-amber-700 dark:bg-amber-500 dark:text-slate-950 dark:border-amber-300 font-semibold',
                  idleClass: 'bg-[#FEF3C7] hover:bg-[#FDE68A] text-[#92400E] border-[#FDE68A] dark:bg-slate-950 dark:text-amber-300 dark:border-amber-900/70 dark:hover:border-amber-700',
                  badgeActive: 'bg-white/20 text-white dark:bg-slate-950 dark:text-amber-300',
                  badgeIdle: 'bg-[#F8FAFC]/80 text-[#92400E] dark:bg-amber-950 dark:text-amber-300',
                },
                {
                  id: 'ONLINE' as const,
                  label: 'ONLINE',
                  count: statusCounts.online,
                  icon: Wifi,
                  activeClass: 'bg-[#3B66F5] text-white border-[#3B66F5] dark:bg-sky-500 dark:text-slate-950 dark:border-sky-300 font-semibold',
                  idleClass: 'bg-[#E0E7FF] hover:bg-[#C7D2FE] text-[#3730A3] border-[#C7D2FE] dark:bg-slate-950 dark:text-sky-300 dark:border-sky-900/70 dark:hover:border-sky-700',
                  badgeActive: 'bg-white/20 text-white dark:bg-slate-950 dark:text-sky-300',
                  badgeIdle: 'bg-[#F8FAFC]/80 text-[#3730A3] dark:bg-sky-950 dark:text-sky-300',
                },
                {
                  id: 'OFFLINE' as const,
                  label: 'OFFLINE',
                  count: statusCounts.offline,
                  icon: WifiOff,
                  activeClass: 'bg-slate-600 text-white border-slate-600 dark:bg-slate-600 dark:text-white dark:border-slate-400 font-semibold',
                  idleClass: 'bg-[#F1F5F9] hover:bg-[#E2E8F0] text-[#475569] border-[#CBD5E1] dark:bg-slate-950 dark:text-slate-400 dark:border-slate-800 dark:hover:border-slate-700',
                  badgeActive: 'bg-white/20 text-white dark:bg-slate-950 dark:text-slate-200',
                  badgeIdle: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-400',
                },
                {
                  id: 'PENDING_MATERIAL' as const,
                  label: 'Pending Material',
                  count: statusCounts.pendingMaterial,
                  icon: Wrench,
                  activeClass: 'bg-amber-600 text-white border-amber-600 dark:bg-amber-500 dark:text-slate-950 dark:border-amber-300 font-semibold',
                  idleClass: 'bg-[#FEF3C7] hover:bg-[#FDE68A] text-[#92400E] border-[#FDE68A] dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/80 dark:hover:border-amber-600',
                  badgeActive: 'bg-white/20 text-white dark:bg-slate-950 dark:text-amber-300',
                  badgeIdle: 'bg-[#F8FAFC]/80 text-[#92400E] dark:bg-amber-950 dark:text-amber-200',
                },
              ]
            ).map((pill) => {
              const isSelected = statusFilter === pill.id;
              const IconComp = pill.icon;
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setStatusFilter(pill.id)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-mono border transition cursor-pointer ${
                    isSelected ? pill.activeClass : pill.idleClass
                  }`}
                >
                  {IconComp && <IconComp className="w-3 h-3" />}
                  <span>{pill.label}</span>
                  <span
                    className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold leading-none ${
                      isSelected ? pill.badgeActive : pill.badgeIdle
                    }`}
                  >
                    {pill.count}
                  </span>
                </button>
              );
            })}
          </div>
          <span className="text-[11px] font-mono text-slate-400">
            Showing <strong className="text-white">{filteredUsers.length}</strong> of{' '}
            <strong className="text-slate-300">{statusCounts.all}</strong> accounts
          </span>
        </div>
      </div>

      {/* Users Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-950 border-b border-slate-800 text-slate-400 font-mono text-[10px] uppercase tracking-wider">
                <th
                  onClick={() => handleColumnSort('full_name')}
                  aria-sort={sortBy === 'full_name' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                  title="Click to sort by Full Name"
                  className="py-3 px-2.5 xl:px-3 cursor-pointer select-none hover:text-cyan-300 transition whitespace-nowrap"
                >
                  <span className="inline-flex items-center gap-1">
                    <span>Full Name</span>
                    {sortBy === 'full_name' && (
                      <span className="text-cyan-400 font-bold">{sortDir === 'asc' ? '↑' : '↓'}</span>
                    )}
                  </span>
                </th>
                <th
                  onClick={() => handleColumnSort('username')}
                  aria-sort={sortBy === 'username' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                  title="Click to sort by Username / Account ID"
                  className="py-3 px-2.5 xl:px-3 cursor-pointer select-none hover:text-cyan-300 transition whitespace-nowrap"
                >
                  <span className="inline-flex items-center gap-1">
                    <span>Username / Account ID</span>
                    {sortBy === 'username' && (
                      <span className="text-cyan-400 font-bold">{sortDir === 'asc' ? '↑' : '↓'}</span>
                    )}
                  </span>
                </th>
                <th className="py-3 px-2.5 xl:px-3">Role Badge</th>
                <th className="py-3 px-2.5 xl:px-3">RBAC &amp; Fiber GIS</th>
                <th className="py-3 px-2.5 xl:px-3 whitespace-nowrap">Phone Number</th>
                <th
                  onClick={() => handleColumnSort('install_date')}
                  aria-sort={sortBy === 'install_date' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                  title="Click to sort by Install Date"
                  className="py-3 px-2.5 xl:px-3 cursor-pointer select-none hover:text-cyan-300 transition whitespace-nowrap"
                >
                  <span className="inline-flex items-center gap-1">
                    <span>Install Date</span>
                    {sortBy === 'install_date' && (
                      <span className="text-cyan-400 font-bold">{sortDir === 'asc' ? '↑' : '↓'}</span>
                    )}
                  </span>
                </th>
                <th className="py-3 px-2.5 xl:px-3">Status</th>
                <th className="py-3 px-2.5 xl:px-3 text-right whitespace-nowrap">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80 font-sans">
              {isLoading && users.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400 font-mono">
                    <div className="flex items-center justify-center gap-2">
                      <div className="w-4 h-4 border-2 border-cyan-500 border-t-transparent rounded-full animate-spin" />
                      <span>Loading records from Supabase PostgreSQL...</span>
                    </div>
                  </td>
                </tr>
              ) : filteredUsers.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-500 font-mono">
                    <div className="space-y-1">
                      <p className="text-slate-400 font-medium">No user records found in Supabase.</p>
                      <p className="text-[11px] text-slate-500">
                        {activeTab !== 'ALL'
                          ? `No records found with role "${activeTab}".`
                          : 'Zero records in portal_users database table.'}
                      </p>
                    </div>
                  </td>
                </tr>
              ) : (
                filteredUsers.map((user) => {
                  const targetName = user.full_name || user.fullName || user.displayName || user.username || 'System User';
                  const userRole = (user.role || '').toUpperCase();
                  const isClient = userRole === 'CLIENT';
                  const isAgent = userRole === 'AGENT';
                  const rowStatus = classifyUserStatus(user);
                  const isSuspended = rowStatus.isSuspended;
                  const isExpired = rowStatus.isExpired;
                  const isOnline = rowStatus.isOnline;

                  return (
                    <tr
                      key={user.id}
                      className={`hover:bg-slate-950/50 transition ${
                        isClient || isAgent ? 'cursor-pointer' : ''
                      }`}
                    >
                      {/* 1. Full Name */}
                      <td
                        className="py-3 px-2.5 xl:px-3"
                        onClick={() => {
                          if (isClient && onSelectSubscriber) {
                            onSelectSubscriber(user.username);
                          } else if (isAgent && onSelectAgent) {
                            onSelectAgent(user.username);
                          }
                        }}
                      >
                        <div className="flex items-center gap-3 group">
                          <div
                            className={`w-8 h-8 rounded-xl flex items-center justify-center font-bold text-xs shrink-0 ${
                              userRole === 'ADMIN'
                                ? 'bg-rose-950 text-rose-300 border border-rose-800'
                                : userRole === 'MANAGER'
                                ? 'bg-indigo-950 text-indigo-300 border border-indigo-800'
                                : userRole === 'AGENT'
                                ? 'bg-cyan-950 text-cyan-300 border border-cyan-800'
                                : 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                            }`}
                          >
                            {targetName.slice(0, 2).toUpperCase()}
                          </div>
                          <div>
                            <span
                              className={`font-bold text-white block ${
                                isClient ? 'group-hover:text-cyan-400 transition' : ''
                              }`}
                            >
                              {targetName}
                            </span>
                            <span className="text-[11px] text-slate-400 font-mono">
                              {user.area || user.assignedArea || user.department || (isClient ? 'Youth Net FTTH Client' : 'Standard Tier')}
                            </span>
                          </div>
                        </div>
                      </td>

                      {/* 2. Username / Account ID */}
                      <td
                        className="py-3 px-2.5 xl:px-3 font-mono text-[11px]"
                        onClick={() => {
                          if (isClient && onSelectSubscriber) {
                            onSelectSubscriber(user.username);
                          }
                        }}
                      >
                        <span className={`text-cyan-400 font-bold block ${isClient ? 'hover:underline' : ''}`}>
                          @{user.username}
                        </span>
                        <span className="text-slate-400 block">{user.email || `${user.username}@youthnet.pk`}</span>
                        {(() => {
                          const pendingMat = pendingMaterialByUserId.get(user.id);
                          if (!pendingMat || pendingMat.total <= 0) return null;
                          return (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setPendingMaterialModalUser(user);
                              }}
                              title={`View ${pendingMat.items.length} unbilled field material log(s)`}
                              className="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-950/90 hover:bg-amber-900 border border-amber-700/80 text-amber-300 text-[10px] font-bold whitespace-nowrap cursor-pointer transition"
                            >
                              <Wrench className="w-2.5 h-2.5 text-amber-400 shrink-0" />
                              <span>+Rs. {pendingMat.total.toLocaleString()} Pending</span>
                            </button>
                          );
                        })()}
                      </td>

                      {/* 3. Role Badge */}
                      <td className="py-3 px-2.5 xl:px-3">
                        <span
                          className={`text-[10px] px-2 py-0.5 rounded-full font-mono font-bold uppercase tracking-wider inline-flex items-center gap-1 whitespace-nowrap ${
                            userRole === 'ADMIN'
                              ? 'bg-rose-950 text-rose-300 border border-rose-800'
                              : userRole === 'MANAGER'
                              ? 'bg-indigo-950 text-indigo-300 border border-indigo-800'
                              : userRole === 'AGENT'
                              ? 'bg-cyan-950 text-cyan-300 border border-cyan-800'
                              : 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                          }`}
                        >
                          {userRole === 'ADMIN' && <ShieldCheck className="w-3 h-3 text-rose-400" />}
                          {userRole === 'MANAGER' && <Shield className="w-3 h-3 text-indigo-400" />}
                          {userRole === 'AGENT' && <UserCheck className="w-3 h-3 text-cyan-400" />}
                          {userRole === 'CLIENT' && <Smartphone className="w-3 h-3 text-emerald-400" />}
                          <span>{userRole || 'CLIENT'}</span>
                        </span>
                      </td>

                      {/* 3b. Fiber GIS & Map Access (Quick 1-Click Toggle + 3-State Selector) */}
                      <td
                        className="py-3 px-2.5 xl:px-3"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {userRole === 'ADMIN' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-sky-950/80 border border-sky-800/80 text-sky-300 font-mono text-[10px] font-bold">
                            <MapPin className="w-3 h-3 text-sky-400" />
                            <span>Always Full Access</span>
                          </span>
                        ) : isStaffRoleEligibleForGisControl(userRole) ? (() => {
                          const resolvedGis = resolveUserGisAccess(user, userRole);
                          const resolvedPerms = resolveStaffPermissions(user, userRole);
                          const enabledFeaturesCount = countEnabledPermissions(resolvedPerms);
                          const isBusy = updatingGisUserId === user.id;
                          return (
                            <div className="space-y-1.5">
                              <div className="flex items-center gap-2">
                                {/* Quick 1-Click Enable / Disable Switch */}
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={resolvedGis.canAccess}
                                  disabled={isBusy}
                                  onClick={() =>
                                    handleUpdateGisPermission(
                                      user,
                                      resolvedGis.canAccess ? 'none' : 'view'
                                    )
                                  }
                                  title={
                                    resolvedGis.canAccess
                                      ? `Click to immediately disable Fiber GIS & Map for @${user.username}`
                                      : `Click to enable Fiber GIS & Map (View & Trace Only) for @${user.username}`
                                  }
                                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition cursor-pointer disabled:opacity-50 ${
                                    resolvedGis.canAccess
                                      ? resolvedGis.canEdit
                                        ? 'bg-emerald-600 border-emerald-400'
                                        : 'bg-sky-600 border-sky-400'
                                      : 'bg-slate-800 border-slate-700'
                                  }`}
                                >
                                  <span
                                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition ${
                                      resolvedGis.canAccess ? 'translate-x-4' : 'translate-x-0.5'
                                    }`}
                                  />
                                </button>

                                {/* Granular 3-State Selector */}
                                <select
                                  value={resolvedGis.permission}
                                  disabled={isBusy}
                                  aria-label={`Fiber GIS & Map access for ${user.username}`}
                                  onChange={(e) =>
                                    handleUpdateGisPermission(
                                      user,
                                      e.target.value as GisMapPermission
                                    )
                                  }
                                  className={`text-[10px] font-mono font-bold rounded-lg px-2 py-1 border focus:outline-none cursor-pointer transition disabled:opacity-50 ${
                                    resolvedGis.permission === 'edit'
                                      ? 'bg-emerald-950/90 border-emerald-700 text-emerald-300'
                                      : resolvedGis.permission === 'view'
                                      ? 'bg-sky-950/90 border-sky-700 text-sky-300'
                                      : 'bg-rose-950/80 border-rose-800 text-rose-300'
                                  }`}
                                >
                                  <option value="none">GIS: Disabled</option>
                                  <option value="view">GIS: View &amp; Trace</option>
                                  <option value="edit">GIS: Full Edit</option>
                                </select>
                              </div>
                              {onEditUser && (
                                <button
                                  type="button"
                                  onClick={() => onEditUser(user)}
                                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-slate-950 hover:bg-cyan-950/70 border border-slate-800 hover:border-cyan-700 text-[10px] font-mono text-cyan-300 transition cursor-pointer"
                                  title="Configure all 12 granular feature switches & presets"
                                >
                                  <Shield className="w-2.5 h-2.5 text-cyan-400" />
                                  <span>{enabledFeaturesCount}/12 Switches</span>
                                  <span className="text-slate-500">&bull; Edit</span>
                                </button>
                              )}
                            </div>
                          );
                        })() : (
                          <span className="text-[10px] font-mono text-slate-600">N/A (Subscriber)</span>
                        )}
                      </td>

                      {/* 4. Phone Number */}
                      <td className="py-3 px-2.5 xl:px-3 font-mono text-[11px] text-slate-300 whitespace-nowrap">
                        {user.phone || '+92 300 0000000'}
                      </td>

                      {/* 4b. Install Date */}
                      <td className="py-3 px-2.5 xl:px-3 font-mono text-[11px] text-slate-300 whitespace-nowrap">
                        {formatInstallDateLabel(user)}
                      </td>

                      {/* 5. Status Badge + Live Online Indicator */}
                      <td className="py-3 px-2.5 xl:px-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              handleToggleStatus(user);
                            }}
                            className={`px-2.5 py-1 rounded-lg font-mono text-[10px] font-bold inline-flex items-center gap-1.5 transition cursor-pointer ${
                              isExpired
                                ? 'bg-amber-950 text-amber-300 border border-amber-700 hover:bg-amber-900'
                                : isSuspended
                                ? 'bg-rose-950 text-rose-300 border border-rose-800 hover:bg-rose-900'
                                : 'bg-emerald-950 text-emerald-300 border border-emerald-800 hover:bg-emerald-900'
                            }`}
                            title="Click to toggle account status"
                          >
                            <span
                              className={`w-1.5 h-1.5 rounded-full ${
                                isExpired
                                  ? 'bg-amber-400'
                                  : isSuspended
                                  ? 'bg-rose-400'
                                  : 'bg-emerald-400 animate-pulse'
                              }`}
                            />
                            <span>
                              {isExpired ? 'EXPIRED' : isSuspended ? 'SUSPENDED' : 'ACTIVE'}
                            </span>
                          </button>

                          {isOnline && (
                            <span
                              className="px-2 py-0.5 rounded-full font-mono text-[9px] font-bold inline-flex items-center gap-1 bg-sky-950 text-sky-300 border border-sky-700/80"
                              title="Live active PPPoE session detected on MikroTik"
                            >
                              <Wifi className="w-2.5 h-2.5 text-sky-400" />
                              <span>ONLINE</span>
                            </span>
                          )}
                        </div>
                      </td>

                      {/* 6. Actions */}
                      <td className="py-3 px-2.5 xl:px-3 text-right whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1">
                          {/* 360 View Profile (for Clients) */}
                          {isClient && onSelectSubscriber && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectSubscriber(user.username);
                              }}
                              className="p-1.5 bg-slate-950 hover:bg-cyan-950 border border-slate-800 hover:border-cyan-800 rounded-lg text-slate-400 hover:text-cyan-300 transition cursor-pointer"
                              title="View Youth Net 360° Subscriber Profile"
                            >
                              <Eye className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {/* Agent Financial 360 & Cash Handover Profile (for Agents) */}
                          {isAgent && onSelectAgent && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectAgent(user.username);
                              }}
                              className="p-1.5 bg-slate-950 hover:bg-emerald-950 border border-slate-800 hover:border-emerald-800 rounded-lg text-slate-400 hover:text-emerald-300 transition cursor-pointer"
                              title="View Agent Financial Profile & Cash Handover"
                            >
                              <Wallet className="w-3.5 h-3.5 text-emerald-400" />
                            </button>
                          )}

                          {/* WhatsApp Credentials Dispatch */}
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              if (onWhatsAppDispatch) {
                                onWhatsAppDispatch(user);
                              } else {
                                handleCopyCredentials(user);
                              }
                            }}
                            className="p-1.5 bg-slate-950 hover:bg-emerald-950 border border-slate-800 hover:border-emerald-800 rounded-lg text-slate-400 hover:text-emerald-300 transition cursor-pointer"
                            title="Dispatch Portal Credentials via WhatsApp"
                          >
                            <Send className="w-3.5 h-3.5" />
                          </button>

                          {/* Copy Credentials */}
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              handleCopyCredentials(user);
                            }}
                            className="p-1.5 bg-slate-950 hover:bg-slate-800 border border-slate-800 rounded-lg text-slate-400 hover:text-white transition cursor-pointer"
                            title="Copy Login Credentials"
                          >
                            {copiedId === user.id ? (
                              <Check className="w-3.5 h-3.5 text-emerald-400" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                          </button>

                          {/* Edit User / Staff Profile */}
                          {onEditUser && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                onEditUser(user);
                              }}
                              className={`p-1.5 bg-slate-950 hover:bg-slate-800 border rounded-lg transition cursor-pointer ${
                                isAgent || userRole === 'MANAGER'
                                  ? 'border-cyan-800/80 text-cyan-400 hover:text-white hover:bg-cyan-950/60 shadow-sm'
                                  : 'border-slate-800 text-slate-400 hover:text-cyan-300'
                              }`}
                              title={
                                isAgent || userRole === 'MANAGER'
                                  ? `Edit Staff Profile: Full Name, Phone, Area, Salary, Role, Status, Password (@${user.username})`
                                  : 'Edit User Profile'
                              }
                            >
                              <Edit className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {/* Reset Password */}
                          {onResetPassword && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                onResetPassword(user);
                              }}
                              className="p-1.5 bg-slate-950 hover:bg-slate-800 border border-slate-800 rounded-lg text-slate-400 hover:text-amber-300 transition cursor-pointer"
                              title="Reset Password"
                            >
                              <Lock className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {/* Delete User */}
                          {onDeleteUser && user.username !== 'admin' && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeleteUser(user);
                              }}
                              className="p-1.5 bg-slate-950 hover:bg-rose-950 border border-slate-800 hover:border-rose-800 rounded-lg text-slate-400 hover:text-rose-400 transition cursor-pointer"
                              title="Delete Account"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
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

      {/* Google Drive Backup History Vault Card */}
      {!resellerScope.isIsolated && (
        <GoogleDriveBackupVault
          history={driveBackupHistory}
          isLoading={isLoadingDriveHistory}
          isBackingUp={isBackingUpDrive}
          configured={driveBackupConfigured}
          scheduleLabel={driveBackupSchedule}
          onRefresh={() => void loadDriveBackupStatus()}
          onTriggerBackup={() => void handleBackupToGoogleDrive()}
        />
      )}

      {/* Google Drive Backup Toast Notification with Direct Drive Link */}
      {driveToast && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed bottom-5 right-5 z-50 max-w-sm w-[calc(100vw-2.5rem)] rounded-xl border p-4 shadow-lg transition-all ${
            driveToast.type === 'success'
              ? 'bg-[#F8FAFC] border-[#BBF7D0] text-[#1E293B] dark:bg-slate-900 dark:border-emerald-700/80 dark:text-slate-100'
              : 'bg-[#F8FAFC] border-[#FECACA] text-[#1E293B] dark:bg-slate-900 dark:border-rose-700/80 dark:text-slate-100'
          }`}
        >
          <div className="flex items-start gap-3">
            <div
              className={`p-1.5 rounded-lg shrink-0 mt-0.5 ${
                driveToast.type === 'success'
                  ? 'bg-[#DCFCE7] text-[#166534] dark:bg-emerald-950 dark:text-emerald-300'
                  : 'bg-[#FEE2E2] text-[#991B1B] dark:bg-rose-950 dark:text-rose-300'
              }`}
            >
              {driveToast.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4" />
              ) : (
                <XCircle className="w-4 h-4" />
              )}
            </div>
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex items-start justify-between gap-2">
                <p className="text-xs font-bold text-[#1E293B] dark:text-white">
                  {driveToast.title}
                </p>
                <button
                  type="button"
                  onClick={() => setDriveToast(null)}
                  className="text-[#64748B] hover:text-[#1E293B] dark:text-slate-400 dark:hover:text-white transition cursor-pointer p-0.5"
                  aria-label="Dismiss backup notification"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <p className="text-[11px] text-[#475569] dark:text-slate-300 leading-relaxed break-words">
                {driveToast.message}
              </p>
              {(isSafeExternalHttpsUrl(driveToast.fileUrl) || isSafeExternalHttpsUrl(driveToast.csvUrl)) && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {isSafeExternalHttpsUrl(driveToast.fileUrl) && (
                    <a
                      href={driveToast.fileUrl!}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#EEF2FF] hover:bg-[#E0E7FF] text-[#3730A3] border border-[#C7D2FE] dark:bg-indigo-600/20 dark:hover:bg-indigo-600/30 dark:text-indigo-300 dark:border-indigo-500/40 text-[11px] font-semibold transition"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>Open in Google Drive</span>
                    </a>
                  )}
                  {isSafeExternalHttpsUrl(driveToast.csvUrl) && (
                    <a
                      href={driveToast.csvUrl!}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#ECFDF5] hover:bg-[#D1FAE5] text-[#065F46] border border-[#A7F3D0] dark:bg-emerald-600/20 dark:hover:bg-emerald-600/30 dark:text-emerald-300 dark:border-emerald-500/40 text-[11px] font-semibold transition"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>Open Subscribers CSV</span>
                    </a>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      {/* Unbilled Material Charges Quick Modal */}
      {pendingMaterialModalUser && (() => {
        const modalMat = pendingMaterialByUserId.get(pendingMaterialModalUser.id) || {
          items: [] as FieldMaterialBillingRow[],
          total: 0,
        };
        const displayName =
          pendingMaterialModalUser.full_name ||
          pendingMaterialModalUser.fullName ||
          pendingMaterialModalUser.displayName ||
          pendingMaterialModalUser.username;
        const isModalClient = (pendingMaterialModalUser.role || '').toUpperCase() === 'CLIENT';
        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
            onClick={() => setPendingMaterialModalUser(null)}
          >
            <div
              className="w-full max-w-lg rounded-2xl bg-slate-900 border border-amber-700/70 shadow-2xl overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-3 px-5 py-4 bg-slate-950 border-b border-slate-800">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Wrench className="w-4 h-4 text-amber-400 shrink-0" />
                    <h3 className="text-sm font-bold text-white truncate">
                      Unbilled Material Charges
                    </h3>
                  </div>
                  <p className="text-[11px] font-mono text-slate-400 mt-0.5 truncate">
                    {displayName} <span className="text-cyan-400">@{pendingMaterialModalUser.username}</span>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPendingMaterialModalUser(null)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition cursor-pointer"
                  aria-label="Close unbilled material charges modal"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="max-h-72 overflow-y-auto">
                {modalMat.items.length === 0 ? (
                  <p className="py-8 text-center text-xs font-mono text-slate-400">
                    No unbilled field material charges found.
                  </p>
                ) : (
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-950/70 border-b border-slate-800 text-slate-400 font-mono text-[10px] uppercase">
                        <th className="py-2.5 px-4 whitespace-nowrap">Date</th>
                        <th className="py-2.5 px-4">Item / Description</th>
                        <th className="py-2.5 px-4 text-right whitespace-nowrap">Amount</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80">
                      {modalMat.items.map((entry, idx) => {
                        const qty = Number(entry.quantity) || 0;
                        const unit = String(entry.unit || '').trim();
                        const itemTitle = String(
                          entry.material_category || entry.item_name || 'Field Material'
                        ).trim();
                        const qtyLabel = qty > 1 ? ` × ${qty}${unit ? ` ${unit}` : ''}` : '';
                        const charge = Math.round(computeFieldMaterialRowCharge(entry));
                        return (
                          <tr key={entry.id || `${idx}-${itemTitle}`} className="hover:bg-slate-950/40">
                            <td className="py-2.5 px-4 font-mono text-[11px] text-slate-300 whitespace-nowrap align-top">
                              {formatInstallDateLabel({ created_at: entry.created_at || null })}
                            </td>
                            <td className="py-2.5 px-4 align-top">
                              <span className="font-semibold text-slate-100 block">
                                {itemTitle}{qtyLabel}
                              </span>
                              {entry.remarks && (
                                <span className="text-[11px] text-slate-400 block mt-0.5">
                                  {entry.remarks}
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-4 font-mono text-[11px] font-bold text-amber-300 text-right whitespace-nowrap align-top">
                              Rs. {charge.toLocaleString()}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 bg-slate-950 border-t border-slate-800">
                <div className="font-mono text-xs">
                  <span className="text-slate-400 mr-2">Total Pending:</span>
                  <span className="font-bold text-amber-300">
                    +Rs. {modalMat.total.toLocaleString()}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {isModalClient && onSelectSubscriber && (
                    <button
                      type="button"
                      onClick={() => {
                        const uname = pendingMaterialModalUser.username;
                        setPendingMaterialModalUser(null);
                        onSelectSubscriber(uname);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold text-xs transition cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>Open 360° Profile</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setPendingMaterialModalUser(null)}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs transition cursor-pointer"
                  >
                    Close
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};

export default UsersTable;
