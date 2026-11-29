import { SystemRole, UserAccount } from '../types/auth';
import { storageService } from '../services/storageService';
import { unscopedSupabase } from '../services/supabaseClient';
import { normalizeGisMapPermission } from './gisAccessControl';
import { resolveStaffPermissions } from './staffPermissions';
import {
  DEFAULT_TENANT_ID,
  clearTenantSessionState,
  fetchTenantById,
  isSuperAdminUser,
  sanitizeTenantSlug,
  setActiveTenantProfile,
  setImpersonatedTenant,
  setStoredSaasJwt,
} from './tenantContext';
import {
  clearAllTenantCachedData,
  getStoredActiveTenantId,
  getStoredSaasJwt,
  TenantRecord,
} from './tenantState';
import { getConfiguredWhatsAppGatewayUrl } from './whatsappRouting';
import {
  USERS_STORAGE_KEY,
  AUTH_STORAGE_KEY,
  authenticateAgainstRepository,
  saveUnifiedPortalUser,
  getStandardPortalUsers,
  UnifiedPortalUser,
} from './userRepository';

export { USERS_STORAGE_KEY, saveUnifiedPortalUser, getStandardPortalUsers };
export type { UnifiedPortalUser };

export interface AuthSessionData {
  token: string;
  user: UserAccount;
  username?: string;
  role?: SystemRole;
  fullName?: string;
}

export type AuthErrorCode =
  | 'INVALID_CREDENTIALS'
  | 'ACCOUNT_DISABLED'
  | 'SUBSCRIPTION_EXPIRED'
  | 'AMBIGUOUS_TENANT_USER'
  | 'SERVER_ERROR';

export interface LoginResult {
  success: boolean;
  user?: UserAccount;
  token?: string;
  tenant?: TenantRecord | null;
  error?: string;
  errorCode?: AuthErrorCode;
}

/**
 * Default Landing Route by Role & Tenant Staff Role
 * - SUPER_ADMIN -> /admin/noc (Main Dashboard with Super Admin Console switch enabled)
 * - OWNER (ADMIN) -> /admin/noc
 * - MANAGER -> /manager/dashboard
 * - BILLING_AGENT -> /billing (Subscriber Directory, Fee Collection & WhatsApp Receipts)
 * - FIELD_TECH -> /olt (Live OLT Optical Signal dBm, LOS Alerts & Field Complaints)
 * - AGENT -> /agent/portal
 * - CLIENT -> /client/portal
 */
export function getLandingRouteForRole(role: SystemRole, user?: Pick<UserAccount, 'tenant_role'> | null): string {
  const tenantRole = String(user?.tenant_role || '').trim().toUpperCase();
  if (role === 'AGENT') {
    if (tenantRole === 'BILLING_AGENT') return '/billing';
    if (tenantRole === 'FIELD_TECH') return '/olt';
    return '/agent/portal';
  }
  switch (role) {
    case 'SUPER_ADMIN':
      return '/admin/noc';
    case 'ADMIN':
      return '/admin/noc';
    case 'MANAGER':
      return '/manager/dashboard';
    case 'DEALER':
      return '/dealers';
    case 'SUB_DEALER':
      return '/billing';
    case 'CLIENT':
      return '/client/portal';
    default:
      return '/login';
  }
}

export function getTabFromPath(path: string): string | null {
  const clean = path.toLowerCase().replace(/^\//, '').split('?')[0].split('#')[0].trim();
  if (clean === 'agent/portal' || clean === 'agent') return 'agent_portal';
  if (clean === 'client/portal' || clean === 'client') return 'client_portal';
  if (clean === 'admin/noc' || clean === 'admin' || clean === 'dashboard/admin' || clean === 'noc' || clean === '') return 'noc';
  if (clean === 'capacity' || clean === 'capacity-pools' || clean === 'admin/capacity') return 'capacity';
  if (clean === 'manager/dashboard' || clean === 'manager' || clean === 'dashboard/operations' || clean === 'operations') return 'operations';
  if (clean === 'dealers' || clean === 'resellers' || clean === 'dealers-subdealers') return 'dealers';
  if (clean === 'billing') return 'billing';
  if (clean === 'daily-cash-report' || clean === 'daily_cash_report' || clean === 'daily-cash') return 'daily_cash_report';
  if (clean === 'profit-expenses' || clean === 'profit_expenses') return 'profit_expenses';
  if (clean === 'inventory' || clean === 'hardware-inventory') return 'inventory';
  if (clean === 'complaints') return 'complaints';
  if (clean === 'mikrotik') return 'mikrotik';
  if (clean === 'olt') return 'olt';
  if (clean === 'users') return 'users';
  if (clean === 'permissions') return 'permissions';
  if (clean === 'settings') return 'settings';
  if (clean === 'architecture') return 'architecture';
  if (clean === 'logs' || clean === 'activity' || clean === 'audit') return 'logs';
  if (clean === 'fiber-gis' || clean === 'fiber_gis' || clean === 'gis' || clean === 'map') return 'fiber_gis';
  if (clean === 'field-materials' || clean === 'field_materials' || clean === 'materials' || clean === 'pole-log') return 'field_materials';
  if (clean === 'whatsapp-gateway' || clean === 'whatsapp_gateway' || clean === 'whatsapp') return 'whatsapp_gateway';
  if (clean === 'saas-tenants' || clean === 'saas_tenants' || clean === 'super-admin' || clean === 'tenants') return 'saas_tenants';
  if (clean === 'mobile') return 'mobile';
  if (clean === 'login') return 'login';
  return null;
}

export function getPathFromTab(tab: string): string {
  switch (tab) {
    case 'saas_tenants':
      return '/saas-tenants';
    case 'agent_portal':
      return '/agent/portal';
    case 'client_portal':
      return '/client/portal';
    case 'noc':
      return '/admin/noc';
    case 'operations':
      return '/manager/dashboard';
    case 'dealers':
      return '/dealers';
    case 'daily_cash_report':
      return '/daily-cash-report';
    case 'profit_expenses':
      return '/profit-expenses';
    case 'logs':
      return '/logs';
    case 'fiber_gis':
      return '/fiber-gis';
    case 'field_materials':
      return '/field-materials';
    case 'whatsapp_gateway':
      return '/whatsapp-gateway';
    default:
      return `/${tab}`;
  }
}


/**
 * Checks if a given role is permitted to access a specific feature/tab
 */
export function isRouteAllowedForRole(
  role: SystemRole,
  routeOrTab: string,
  user?: UserAccount | null
): boolean {
  const clean = routeOrTab.toLowerCase().replace(/^\//, '');

  // Strict Super Admin Gate for SaaS Tenants Console
  if (clean === 'saas_tenants' || clean === 'saas-tenants' || clean === 'super-admin') {
    if (role === 'SUPER_ADMIN') return true;
    return isSuperAdminUser(user);
  }

  if (role === 'SUPER_ADMIN' || role === 'ADMIN') {
    return true; // Complete unrestricted access within active tenant workspace
  }

  const perms = resolveStaffPermissions(user, role);

  // Granular RBAC checks for feature-gated modules
  if (clean === 'mikrotik' || clean.includes('mikrotik')) {
    return perms.mikrotik_panel;
  }
  if (clean === 'olt' || clean === '/olt') {
    return perms.olt_panel;
  }
  if (clean === 'fiber_gis' || clean === 'fiber-gis' || clean === 'gis' || clean === 'map') {
    return perms.gis_map !== 'none';
  }
  if (clean === 'profit_expenses' || clean === 'profit-expenses') {
    return perms.expenses_ledger;
  }

  if (clean === 'dealers' || clean === 'resellers') {
    return (
      role === 'DEALER' ||
      String(user?.tier_level || '').toUpperCase() === 'DEALER'
    );
  }

  if (role === 'DEALER' || String(user?.tier_level || '').toUpperCase() === 'DEALER') {
    const dealerAllowed = ['dealers', 'billing', 'users', 'complaints', 'subscribers', 'whatsapp_gateway', 'whatsapp'];
    return dealerAllowed.some((a) => clean === a || clean.includes(a));
  }

  if (role === 'SUB_DEALER' || String(user?.tier_level || '').toUpperCase() === 'SUB_DEALER') {
    const subDealerAllowed = ['billing', 'users', 'complaints', 'subscribers', 'whatsapp_gateway', 'whatsapp'];
    return subDealerAllowed.some((a) => clean === a || clean.includes(a));
  }

  if (role === 'MANAGER') {
    const managerAllowed = [
      'noc',
      'capacity',
      'operations',
      'dashboard/operations',
      'complaints',
      'subscribers',
      'billing',
      'daily_cash_report',
      'daily-cash-report',
      'inventory',
      'field_materials',
      'field-materials',
      'logs',
      'settings',
    ];
    const managerForbidden = ['architecture', 'users', 'permissions', 'dealers'];
    if (managerForbidden.some((f) => clean.includes(f))) return false;
    return managerAllowed.some((a) => clean.includes(a));
  }

  if (role === 'AGENT') {
    const tenantRole = String(user?.tenant_role || '').trim().toUpperCase();
    if (tenantRole === 'BILLING_AGENT') {
      const billingAllowed = [
        'agent',
        'agent/portal',
        'agent_portal',
        'billing',
        'users',
        'subscribers',
        'whatsapp_gateway',
        'whatsapp',
        'mobile',
        'collections',
      ];
      const billingDenied = ['olt', 'mikrotik', 'fiber_gis', 'fiber-gis', 'gis', 'settings', 'profit_expenses', 'complaints', 'field_materials'];
      if (billingDenied.some((d) => clean === d || clean.includes(d))) return false;
      return billingAllowed.some((a) => clean === a || clean.includes(a));
    }
    if (tenantRole === 'FIELD_TECH') {
      const techAllowed = [
        'agent',
        'agent/portal',
        'agent_portal',
        'olt',
        'complaints',
        'field_materials',
        'field-materials',
        'fiber_gis',
        'fiber-gis',
        'gis',
        'mobile',
        'tickets',
        'ont_checker',
      ];
      const techDenied = ['billing', 'settings', 'profit_expenses', 'daily_cash_report', 'mikrotik'];
      if (techDenied.some((d) => clean === d || clean.includes(d))) return false;
      return techAllowed.some((a) => clean === a || clean.includes(a));
    }
    const agentAllowed = ['agent', 'agent/portal', 'agent_portal', 'field_materials', 'field-materials', 'mobile', 'tickets', 'collections', 'ont_checker'];
    return agentAllowed.some((a) => clean === a || clean.includes(a));
  }

  if (role === 'CLIENT') {
    const clientAllowed = ['client', 'client/portal', 'client_portal', 'my_connection', 'my_invoices', 'my_support'];
    return clientAllowed.some((a) => clean === a || clean.includes(a));
  }

  return false;
}

const DEFAULT_ADMIN_USER: UserAccount = {
  id: 'usr-admin-01',
  username: 'admin',
  fullName: 'NOC Master Administrator',
  displayName: 'NOC Master Administrator',
  phone: '+92 300 1234567',
  role: 'ADMIN',
  area: 'Central NOC Core',
  assignedArea: 'Central NOC Core',
  cashInHand: 0,
  balance: 0,
  isActive: true,
  createdAt: new Date().toISOString(),
};

/**
 * Get current authenticated user from storage (Strict RBAC - returns null if not logged in)
 */
export function getStoredUser(): UserAccount | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw =
      localStorage.getItem(AUTH_STORAGE_KEY) || sessionStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed: any = JSON.parse(raw);
    const u = parsed.user || (parsed.username && parsed.role ? parsed : null);
    if (u) {
      return {
        id: u.id || `usr-${u.username}`,
        username: u.username,
        fullName: u.fullName || u.displayName || u.username,
        displayName: u.displayName || u.fullName || u.username,
        phone: u.phone || '+92 300 0000000',
        role: u.role,
        tenant_role: u.tenant_role || parsed.tenant_role || null,
        tenant_id: sanitizeTenantSlug(u.tenant_id || parsed.tenant_id) || DEFAULT_TENANT_ID,
        area: u.area || u.assignedArea || 'Central Zone',
        assignedArea: u.area || u.assignedArea || 'Central Zone',
        cashInHand: Number(u.cashInHand ?? u.balance ?? 0),
        balance: Number(u.cashInHand ?? u.balance ?? 0),
        email: u.email || `${u.username}@youthnet.pk`,
        isActive: u.isActive !== false,
        linkedAgentId: u.linkedAgentId,
        linkedCustomerId: u.linkedCustomerId,
        can_access_gis_map:
          typeof u.can_access_gis_map === 'boolean' ? u.can_access_gis_map : undefined,
        gis_map_permission: u.gis_map_permission
          ? normalizeGisMapPermission(u.gis_map_permission, u.can_access_gis_map, u.role)
          : undefined,
        permissions:
          u.permissions && typeof u.permissions === 'object' ? u.permissions : undefined,
        tier_level: u.tier_level ?? (u.role === 'DEALER' || u.role === 'SUB_DEALER' ? u.role : null),
        parent_dealer_id: u.parent_dealer_id ?? null,
        dealer_id: u.dealer_id ?? null,
        wallet_balance: Number(u.wallet_balance ?? 0),
        credit_limit: Number(u.credit_limit ?? 0),
        bandwidth_pool_cap_mbps: Number(u.bandwidth_pool_cap_mbps ?? u.assigned_pool_mbps ?? 0),
        max_active_users: Number(u.max_active_users ?? 0),
        can_create_subdealers: Boolean(u.can_create_subdealers),
        company_name: u.company_name ?? null,
        whatsapp_status: u.whatsapp_status ?? null,
        whatsapp_phone: u.whatsapp_phone ?? null,
        whatsapp_auto_send: typeof u.whatsapp_auto_send === 'boolean' ? u.whatsapp_auto_send : true,
        whatsapp_support_phone: u.whatsapp_support_phone ?? null,
        allow_subdealer_whatsapp: Boolean(u.allow_subdealer_whatsapp),
        createdAt: u.createdAt || new Date().toISOString(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Get active auth token (prefers in-memory signed Bearer JWT; never persists raw JWTs to web storage)
 */
export function getStoredToken(): string | null {
  const memJwt = getStoredSaasJwt();
  if (memJwt) return memJwt;
  if (typeof window === 'undefined') return null;
  try {
    const raw =
      localStorage.getItem(AUTH_STORAGE_KEY) || sessionStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed: any = JSON.parse(raw);
    return parsed.token || null;
  } catch {
    return null;
  }
}

/**
 * Save auth session metadata (localStorage when rememberMe=true, sessionStorage when false).
 * Signed Bearer JWTs are stored strictly in JS memory (never written to localStorage/sessionStorage).
 */
export function saveAuthSession(
  token: string,
  user: UserAccount,
  isRoleSimulation = false,
  rememberMe = true
): void {
  if (typeof window === 'undefined') return;
  try {
    const resolvedTenantId = sanitizeTenantSlug(user.tenant_id) || DEFAULT_TENANT_ID;
    const normalizedUser: UserAccount = {
      ...user,
      tenant_id: resolvedTenantId,
    };

    // Keep signed JWTs strictly in JS memory; store only a non-secret session marker in browser storage
    const isSignedJwt = typeof token === 'string' && token.split('.').length === 3;
    if (isSignedJwt) {
      setStoredSaasJwt(token);
    }
    const storedSessionMarker = isSignedJwt
      ? `saas_session_${Date.now()}_${normalizedUser.id}`
      : token;

    const payload = JSON.stringify({
      token: storedSessionMarker,
      user: normalizedUser,
      username: normalizedUser.username,
      role: normalizedUser.role,
      tenant_role: normalizedUser.tenant_role || null,
      tenant_id: resolvedTenantId,
      fullName: normalizedUser.fullName || normalizedUser.displayName,
      remembered: rememberMe,
    });

    if (rememberMe) {
      localStorage.setItem(AUTH_STORAGE_KEY, payload);
      sessionStorage.removeItem(AUTH_STORAGE_KEY);
    } else {
      sessionStorage.setItem(AUTH_STORAGE_KEY, payload);
      localStorage.removeItem(AUTH_STORAGE_KEY);
    }

    if (!isRoleSimulation) {
      sessionStorage.setItem('auth_original_role', normalizedUser.role);
    }
  } catch {}
}

/**
 * Check if the active logged-in session was genuinely authenticated as ADMIN or SUPER_ADMIN
 */
export function isOriginalAdminSession(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const role = sessionStorage.getItem('auth_original_role');
    if (!role) {
      const user = getStoredUser();
      if (user?.role === 'ADMIN' || user?.role === 'SUPER_ADMIN') {
        sessionStorage.setItem('auth_original_role', user.role);
        return true;
      }
    }
    return role === 'ADMIN' || role === 'SUPER_ADMIN' || !role;
  } catch {
    return true;
  }
}

/**
 * Clear auth session, signed JWT, tenant state, and all cached subscriber/ISP data completely.
 */
export function clearAuthSession(): void {
  if (typeof window === 'undefined') return;
  localStorage.removeItem(AUTH_STORAGE_KEY);
  sessionStorage.removeItem(AUTH_STORAGE_KEY);
  sessionStorage.removeItem('auth_original_role');
  setImpersonatedTenant(null);
  clearTenantSessionState();
  clearAllTenantCachedData();
  try {
    window.dispatchEvent(new Event('youthnet_auth_changed'));
    window.dispatchEvent(new Event('storage'));
  } catch {}
}

/**
 * Multi-Tenant SaaS Login Authentication Handler
 * Authenticates via tenant-aware POST /api/auth/login (splitting username@company-code),
 * with legacy Supabase portal_users & offline fallbacks when backend API is unreachable.
 */
export async function apiLogin(
  username: string,
  password: string,
  options?: { rememberMe?: boolean }
): Promise<LoginResult> {
  const rememberMe = options?.rememberMe !== false;
  const enteredUser = (username || '').trim().toLowerCase();
  const enteredPass = (password || '').trim();

  if (!enteredUser || !enteredPass) {
    return {
      success: false,
      errorCode: 'INVALID_CREDENTIALS',
      error: 'Please enter both Login ID and password.',
    };
  }

  const LEGACY_ADMIN_PASSWORDS = ['admin123', 'P@ssword', 'admin@123'];
  const isAdminIdentifier =
    enteredUser === 'admin' ||
    enteredUser === 'superadmin' ||
    enteredUser === 'admin@youthnet.pk';

  if (isAdminIdentifier && LEGACY_ADMIN_PASSWORDS.includes(enteredPass)) {
    storageService.logAuditEvent({
      actor: enteredUser,
      actorRole: 'SYSTEM',
      actionType: 'AUTH_FAILED',
      actionTitle: 'Rejected Deprecated Admin Password Attempt',
      severity: 'WARNING',
      details: `Deprecated admin password rejected for "${username}".`,
    });
    return {
      success: false,
      errorCode: 'INVALID_CREDENTIALS',
      error: 'Invalid credentials. Please verify your Login ID and password.',
    };
  }

  // 0. Primary Multi-Tenant SaaS Backend Authentication (POST /api/auth/login)
  try {
    const authRes = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: enteredUser, password: enteredPass }),
    });
    const authData = await authRes.json().catch(() => null);

    if (authRes.ok && authData?.success && authData?.user) {
      const apiUser = authData.user;
      const effectiveRole = (String(apiUser.role || 'CLIENT').toUpperCase() || 'CLIENT') as SystemRole;
      const resolvedTenantId =
        sanitizeTenantSlug(apiUser.tenant_id || authData.tenant?.id) || DEFAULT_TENANT_ID;
      const tenantRole = apiUser.tenant_role || null;

      // If switching from another ISP tenant on the same browser, purge previous tenant caches first
      const previousTenantId = getStoredActiveTenantId();
      if (previousTenantId && previousTenantId !== resolvedTenantId) {
        clearAllTenantCachedData();
      }

      const resolvedPerms = resolveStaffPermissions(
        {
          id: apiUser.id,
          username: apiUser.username,
          role: effectiveRole,
          tenant_role: tenantRole,
          permissions: apiUser.permissions,
          can_access_gis_map: apiUser.can_access_gis_map,
          gis_map_permission: apiUser.gis_map_permission,
        },
        effectiveRole
      );

      const userAccount: UserAccount = {
        id: apiUser.id,
        username: apiUser.username,
        fullName: apiUser.fullName || apiUser.full_name || apiUser.username,
        displayName: apiUser.displayName || apiUser.fullName || apiUser.username,
        phone: apiUser.phone || '+92 300 0000000',
        role: effectiveRole,
        tenant_role: tenantRole,
        tenant_id: resolvedTenantId,
        area: apiUser.area || 'Central NOC Core',
        assignedArea: apiUser.area || 'Central NOC Core',
        cashInHand: Number(apiUser.cashInHand ?? apiUser.cash_in_hand ?? 0),
        balance: Number(apiUser.cashInHand ?? apiUser.cash_in_hand ?? 0),
        email:
          apiUser.email ||
          (String(apiUser.username || '').includes('@')
            ? apiUser.username
            : `${apiUser.username}@${resolvedTenantId}.isp`),
        isActive: apiUser.isActive !== false,
        can_access_gis_map: resolvedPerms.gis_map !== 'none',
        gis_map_permission: resolvedPerms.gis_map,
        permissions: resolvedPerms,
        tier_level: apiUser.tier_level || null,
        parent_dealer_id: apiUser.parent_dealer_id || null,
        dealer_id: apiUser.dealer_id || null,
        wallet_balance: Number(apiUser.wallet_balance ?? 0),
        credit_limit: Number(apiUser.credit_limit ?? 0),
        bandwidth_pool_cap_mbps: Number(apiUser.bandwidth_pool_cap_mbps ?? 0),
        max_active_users: Number(apiUser.max_active_users ?? 0),
        can_create_subdealers: Boolean(apiUser.can_create_subdealers),
        company_name: authData.tenant?.company_name || apiUser.company_name || null,
        createdAt: apiUser.createdAt || new Date().toISOString(),
      };

      setImpersonatedTenant(null);
      let activeTenant: TenantRecord | null = authData.tenant || null;
      if (activeTenant) {
        setActiveTenantProfile(activeTenant);
      } else {
        const { tenant: loadedTenant } = await fetchTenantById(resolvedTenantId);
        activeTenant = loadedTenant;
        setActiveTenantProfile(loadedTenant);
      }

      if (typeof authData.token === 'string' && authData.token.includes('.')) {
        setStoredSaasJwt(authData.token);
      }

      saveAuthSession(authData.token || `saas_session_${Date.now()}_${apiUser.id}`, userAccount, false, rememberMe);

      storageService.logAuditEvent({
        actor: userAccount.username,
        actorRole: effectiveRole,
        actionType: 'AUTH_LOGIN',
        actionTitle: tenantRole
          ? `Tenant Staff Authenticated (${tenantRole})`
          : 'User Authenticated via Multi-Tenant SaaS Gateway',
        target: getLandingRouteForRole(effectiveRole, userAccount),
        severity: 'SUCCESS',
        details: `Account @${userAccount.username} (${tenantRole || effectiveRole}) signed in to tenant "${resolvedTenantId}".`,
      });

      return { success: true, user: userAccount, token: authData.token, tenant: activeTenant };
    }

    if (authRes.status === 403 && authData?.error) {
      return {
        success: false,
        errorCode: (authData.errorCode as AuthErrorCode) || (authData.subscriptionLocked ? 'SUBSCRIPTION_EXPIRED' : 'ACCOUNT_DISABLED'),
        tenant: authData.tenant || null,
        error: authData.error,
      };
    }

    if (
      authRes.status === 401 &&
      authData?.error &&
      (authData.authSource === 'tenant_users' || authData.errorCode === 'AMBIGUOUS_TENANT_USER')
    ) {
      return {
        success: false,
        errorCode: (authData.errorCode as AuthErrorCode) || 'INVALID_CREDENTIALS',
        error: authData.error,
      };
    }
  } catch {
    // Backend API unreachable (e.g. static preview) — fall through to Supabase portal_users check
  }

  // 1. Direct Authentication against Supabase PostgreSQL portal_users table (unscoped so ALL tenants can log in)
  try {
    let { data: user } = await unscopedSupabase
      .from('portal_users')
      .select('*')
      .ilike('username', enteredUser)
      .eq('password', enteredPass)
      .maybeSingle();

    // Check if short username (e.g. "hassnain") matches email in Supabase ("hassnain@youthnet.pk")
    if (!user && !enteredUser.includes('@')) {
      const { data: userEmailMatch } = await unscopedSupabase
        .from('portal_users')
        .select('*')
        .ilike('username', `${enteredUser}@youthnet.pk`)
        .eq('password', enteredPass)
        .maybeSingle();
      if (userEmailMatch) {
        user = userEmailMatch;
      }
    }

    // Auto-migrate legacy Supabase portal_users admin row when signing in with Web@9595
    if (!user && isAdminIdentifier && enteredPass === 'Web@9595') {
      const { data: legacyAdmin } = await unscopedSupabase
        .from('portal_users')
        .select('*')
        .ilike('username', 'admin')
        .maybeSingle();
      if (legacyAdmin && LEGACY_ADMIN_PASSWORDS.includes((legacyAdmin.password || '').trim())) {
        await unscopedSupabase
          .from('portal_users')
          .update({ password: 'Web@9595' })
          .eq('id', legacyAdmin.id);
        user = { ...legacyAdmin, password: 'Web@9595' };
      }
    }

    if (user) {
      const resolvedRoleUpper = String(user.role || 'CLIENT').toUpperCase();
      const resolvedTierUpper = String(user.tier_level || '').toUpperCase();
      const effectiveRole: SystemRole =
        resolvedRoleUpper === 'SUPER_ADMIN'
          ? 'SUPER_ADMIN'
          : resolvedRoleUpper === 'DEALER' || resolvedTierUpper === 'DEALER'
          ? 'DEALER'
          : resolvedRoleUpper === 'SUB_DEALER' || resolvedTierUpper === 'SUB_DEALER'
          ? 'SUB_DEALER'
          : (resolvedRoleUpper as SystemRole);

      const resolvedTenantId = sanitizeTenantSlug(user.tenant_id) || DEFAULT_TENANT_ID;

      const userAccount: UserAccount = {
        id: user.id,
        username: user.username,
        fullName: user.full_name || user.username,
        displayName: user.full_name || user.username,
        phone: user.phone || '+92 300 0000000',
        role: effectiveRole,
        tenant_id: resolvedTenantId,
        area: user.area || 'Central NOC Core',
        assignedArea: user.area || 'Central NOC Core',
        cashInHand: Number(user.cash_in_hand || 0),
        balance: Number(user.cash_in_hand || 0),
        email: user.username.includes('@') ? user.username : `${user.username}@youthnet.pk`,
        isActive: user.account_status !== 'SUSPENDED',
        can_access_gis_map:
          effectiveRole === 'ADMIN' || effectiveRole === 'SUPER_ADMIN'
            ? true
            : effectiveRole === 'CLIENT'
            ? false
            : typeof user.can_access_gis_map === 'boolean'
            ? user.can_access_gis_map
            : normalizeGisMapPermission(user.gis_map_permission, user.can_access_gis_map, effectiveRole) !== 'none',
        gis_map_permission: normalizeGisMapPermission(
          user.gis_map_permission,
          user.can_access_gis_map,
          effectiveRole
        ),
        permissions:
          user.permissions && typeof user.permissions === 'object'
            ? user.permissions
            : resolveStaffPermissions(
                {
                  id: user.id,
                  username: user.username,
                  role: effectiveRole,
                  can_access_gis_map: user.can_access_gis_map,
                  gis_map_permission: user.gis_map_permission,
                },
                effectiveRole
              ),
        tier_level:
          resolvedTierUpper === 'DEALER' || resolvedTierUpper === 'SUB_DEALER' || resolvedTierUpper === 'MASTER'
            ? resolvedTierUpper
            : effectiveRole === 'DEALER' || effectiveRole === 'SUB_DEALER'
            ? effectiveRole
            : null,
        parent_dealer_id: user.parent_dealer_id || null,
        dealer_id: user.dealer_id || null,
        wallet_balance: Number(user.wallet_balance ?? 0),
        credit_limit: Number(user.credit_limit ?? 0),
        bandwidth_pool_cap_mbps: Number(user.bandwidth_pool_cap_mbps ?? user.assigned_pool_mbps ?? 0),
        max_active_users: Number(user.max_active_users ?? 0),
        can_create_subdealers: Boolean(user.can_create_subdealers),
        company_name: user.company_name || null,
        createdAt: user.created_at || new Date().toISOString(),
      };

      // Resolve and hydrate the tenant's white-label branding & subscription status immediately
      const prevTenantId = getStoredActiveTenantId();
      if (prevTenantId && prevTenantId !== resolvedTenantId) {
        clearAllTenantCachedData();
      }
      setImpersonatedTenant(null);
      const { tenant: loadedTenant } = await fetchTenantById(resolvedTenantId);
      setActiveTenantProfile(loadedTenant);

      const token = `supabase_token_${Date.now()}_${user.id}`;
      saveAuthSession(token, userAccount, false, rememberMe);

      // Non-blocking signed SaaS tenant JWT exchange with backend gateway (when configured)
      try {
        const gatewayBase = getConfiguredWhatsAppGatewayUrl();
        if (gatewayBase) {
          void fetch(`${gatewayBase.replace(/\/+$/, '')}/api/auth/tenant-token`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-tenant-id': resolvedTenantId,
            },
            body: JSON.stringify({ username: user.username, password: enteredPass }),
          })
            .then((r) => (r.ok ? r.json() : null))
            .then((data) => {
              if (data?.success && typeof data.token === 'string' && data.token.includes('.')) {
                setStoredSaasJwt(data.token);
              }
            })
            .catch(() => {});
        }
      } catch {}

      // Reconcile into local cache for offline availability
      try {
        saveUnifiedPortalUser({
          username: user.username,
          password: enteredPass,
          role: effectiveRole,
          fullName: user.full_name || user.username,
          phone: user.phone,
          area: user.area,
          email: user.username.includes('@') ? user.username : `${user.username}@youthnet.pk`,
        });
      } catch {}

      storageService.logAuditEvent({
        actor: user.username,
        actorRole: effectiveRole,
        actionType: 'AUTH_LOGIN',
        actionTitle: 'User Authenticated via Supabase PostgreSQL',
        target: getLandingRouteForRole(effectiveRole, userAccount),
        severity: 'SUCCESS',
        details: `Account @${user.username} (${effectiveRole}) signed in to tenant "${resolvedTenantId}".`,
      });

      return { success: true, user: userAccount, token, tenant: loadedTenant };
    }
  } catch (sbErr) {
    console.warn('Supabase authentication check failed, trying local repository:', sbErr);
  }

  // 2. Authenticate against live local repository (USERS_STORAGE_KEY = 'youthnet_portal_users')
  // Also checks MikroTik secrets array if subscriber
  const repoResult = authenticateAgainstRepository(enteredUser, enteredPass);
  if (repoResult.success && repoResult.user) {
    saveAuthSession(repoResult.token || `session_${Date.now()}`, repoResult.user, false, rememberMe);
    storageService.logAuditEvent({
      actor: repoResult.user.username,
      actorRole: repoResult.user.role,
      actionType: 'AUTH_LOGIN',
      actionTitle: 'User Authenticated Session',
      target: getLandingRouteForRole(repoResult.user.role, repoResult.user),
      severity: 'SUCCESS',
      details: `Account @${repoResult.user.username} signed in successfully.`,
    });
    return { success: true, user: repoResult.user, token: repoResult.token };
  }

  // Log failed authentication attempt
  storageService.logAuditEvent({
    actor: enteredUser,
    actorRole: 'SYSTEM',
    actionType: 'AUTH_FAILED',
    actionTitle: 'Failed Authentication Attempt',
    severity: 'WARNING',
    details: `Failed sign-in attempt for username "${username}".`,
  });

  return {
    success: false,
    errorCode: 'INVALID_CREDENTIALS',
    error: 'Invalid credentials. Please verify your Login ID and password.',
  };
}

/**
 * API Logout call
 */
export async function apiLogout(): Promise<void> {
  try {
    const user = getStoredUser();
    if (user) {
      storageService.logAuditEvent({
        actor: user.username,
        actorRole: user.role,
        actionType: 'AUTH_LOGOUT',
        actionTitle: 'User Session Terminated',
        severity: 'INFO',
        details: `User @${user.username} logged out from active portal session.`,
      });
    }

    const token = getStoredToken();
    if (token) {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
    }
  } catch {
    // ignore network errors on logout
  } finally {
    clearAuthSession();
  }
}
