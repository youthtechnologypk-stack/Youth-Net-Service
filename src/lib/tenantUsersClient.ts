/**
 * Frontend API client for Two-Tier SaaS User & Credential Management (`tenant_users`).
 * All password hashing, credential verification, and tenant isolation checks execute
 * strictly on the Node/Express backend (never storing plain-text passwords in Supabase).
 */
import {
  DEFAULT_TENANT_ID,
  TenantRecord,
  TenantStaffRole,
  TenantUserRecord,
  getActiveTenantId,
  getStoredSaasJwt,
} from './tenantState';
import { getStoredUser } from './auth';

export interface IssuedLoginCredentials {
  companyName: string;
  tenantId: string;
  fullName: string;
  username: string;
  password: string;
  role: TenantStaffRole;
  phone?: string;
}

function buildTenantApiHeaders(targetTenantId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-tenant-id': targetTenantId || getActiveTenantId() || DEFAULT_TENANT_ID,
  };
  const jwt = getStoredSaasJwt();
  if (jwt) {
    headers['Authorization'] = `Bearer ${jwt}`;
  }
  const user = getStoredUser();
  if (user?.id) headers['x-portal-user-id'] = String(user.id);
  if (user?.username) headers['x-portal-username'] = String(user.username);
  return headers;
}

async function parseJsonSafe(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { success: false, error: `Server returned HTTP ${res.status}` };
  }
}

export async function apiOnboardIspTenantWithOwner(payload: {
  id: string;
  company_name: string;
  owner_name: string;
  tagline?: string;
  logo_url?: string;
  helpline_phone?: string;
  plan_name: string;
  max_subscribers: number;
  monthly_saas_fee: number;
  expiry_date?: string;
  owner_username: string;
  owner_password: string;
}): Promise<{
  ok: boolean;
  tenant?: TenantRecord;
  owner?: TenantUserRecord;
  credentials?: IssuedLoginCredentials;
  tableMissing?: boolean;
  error?: string;
}> {
  try {
    const res = await fetch('/api/super-admin/tenants/onboard', {
      method: 'POST',
      headers: buildTenantApiHeaders(),
      body: JSON.stringify(payload),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok || !data.success) {
      return {
        ok: false,
        tableMissing: Boolean(data.tableMissing),
        error: data.error || `Failed to onboard tenant (HTTP ${res.status}).`,
      };
    }
    return {
      ok: true,
      tenant: data.tenant,
      owner: data.owner,
      credentials: data.credentials,
    };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Network error while onboarding ISP tenant.' };
  }
}

export async function apiResetTenantOwnerPassword(
  tenantId: string,
  options?: { new_password?: string; owner_username?: string }
): Promise<{
  ok: boolean;
  owner?: TenantUserRecord;
  credentials?: IssuedLoginCredentials;
  tableMissing?: boolean;
  error?: string;
}> {
  try {
    const res = await fetch(
      `/api/super-admin/tenants/${encodeURIComponent(tenantId)}/reset-owner-password`,
      {
        method: 'POST',
        headers: buildTenantApiHeaders(tenantId),
        body: JSON.stringify(options || {}),
      }
    );
    const data = await parseJsonSafe(res);
    if (!res.ok || !data.success) {
      return {
        ok: false,
        tableMissing: Boolean(data.tableMissing),
        error: data.error || `Failed to reset owner password (HTTP ${res.status}).`,
      };
    }
    return {
      ok: true,
      owner: data.owner,
      credentials: data.credentials,
    };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Network error resetting owner password.' };
  }
}

export async function apiListTenantUsers(tenantId?: string): Promise<{
  ok: boolean;
  users: TenantUserRecord[];
  tenantId: string;
  tableMissing?: boolean;
  error?: string;
}> {
  const effectiveTenant = tenantId || getActiveTenantId() || DEFAULT_TENANT_ID;
  try {
    const res = await fetch(`/api/tenant-users?tenantId=${encodeURIComponent(effectiveTenant)}`, {
      method: 'GET',
      headers: buildTenantApiHeaders(effectiveTenant),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok || !data.success) {
      return {
        ok: false,
        users: [],
        tenantId: effectiveTenant,
        tableMissing: Boolean(data.tableMissing),
        error: data.error || `Failed to load team accounts (HTTP ${res.status}).`,
      };
    }
    return {
      ok: true,
      users: Array.isArray(data.users) ? data.users : [],
      tenantId: data.tenantId || effectiveTenant,
      tableMissing: Boolean(data.tableMissing),
    };
  } catch (err: any) {
    return {
      ok: false,
      users: [],
      tenantId: effectiveTenant,
      error: err?.message || 'Network error loading team accounts.',
    };
  }
}

export async function apiCreateTenantStaffUser(payload: {
  full_name: string;
  username: string;
  password: string;
  phone?: string;
  role: TenantStaffRole;
  tenant_id?: string;
}): Promise<{
  ok: boolean;
  user?: TenantUserRecord;
  credentials?: IssuedLoginCredentials;
  tableMissing?: boolean;
  error?: string;
}> {
  const targetTenant = payload.tenant_id || getActiveTenantId() || DEFAULT_TENANT_ID;
  try {
    const res = await fetch('/api/tenant-users', {
      method: 'POST',
      headers: buildTenantApiHeaders(targetTenant),
      body: JSON.stringify({ ...payload, tenant_id: targetTenant }),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok || !data.success) {
      return {
        ok: false,
        tableMissing: Boolean(data.tableMissing),
        error: data.error || `Failed to create staff account (HTTP ${res.status}).`,
      };
    }
    return {
      ok: true,
      user: data.user,
      credentials: data.credentials,
    };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Network error creating staff account.' };
  }
}

export async function apiUpdateTenantStaffUser(
  userId: string,
  patch: Partial<Pick<TenantUserRecord, 'full_name' | 'phone' | 'role' | 'is_active'>>,
  tenantId?: string
): Promise<{
  ok: boolean;
  user?: TenantUserRecord;
  error?: string;
}> {
  const targetTenant = tenantId || getActiveTenantId() || DEFAULT_TENANT_ID;
  try {
    const res = await fetch(`/api/tenant-users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      headers: buildTenantApiHeaders(targetTenant),
      body: JSON.stringify(patch),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok || !data.success) {
      return {
        ok: false,
        error: data.error || `Failed to update staff account (HTTP ${res.status}).`,
      };
    }
    return { ok: true, user: data.user };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Network error updating staff account.' };
  }
}

export async function apiResetTenantStaffPassword(
  userId: string,
  newPassword?: string,
  tenantId?: string
): Promise<{
  ok: boolean;
  user?: TenantUserRecord;
  credentials?: IssuedLoginCredentials;
  error?: string;
}> {
  const targetTenant = tenantId || getActiveTenantId() || DEFAULT_TENANT_ID;
  try {
    const res = await fetch(`/api/tenant-users/${encodeURIComponent(userId)}/reset-password`, {
      method: 'POST',
      headers: buildTenantApiHeaders(targetTenant),
      body: JSON.stringify(newPassword ? { new_password: newPassword } : {}),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok || !data.success) {
      return {
        ok: false,
        error: data.error || `Failed to reset staff password (HTTP ${res.status}).`,
      };
    }
    return {
      ok: true,
      user: data.user,
      credentials: data.credentials,
    };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Network error resetting staff password.' };
  }
}

export function buildTenantPortalLoginUrl(tenantId: string): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://portal.isp.local';
  return `${origin}/login?tenant=${encodeURIComponent(tenantId)}`;
}

export function buildWhatsAppCredentialsMessage(creds: IssuedLoginCredentials): string {
  const loginUrl = buildTenantPortalLoginUrl(creds.tenantId);
  const roleLabel =
    creds.role === 'OWNER'
      ? 'ISP Owner (Full Admin Access)'
      : creds.role === 'MANAGER'
      ? 'Operations Manager'
      : creds.role === 'BILLING_AGENT'
      ? 'Billing & Recovery Agent'
      : 'Field Technician (OLT & Complaints)';

  return [
    `*${creds.companyName} — Portal Login Credentials*`,
    '',
    `Assalam-o-Alaikum *${creds.fullName}*,`,
    `Your portal login account has been provisioned and secured.`,
    '',
    `• *Portal Login URL:* ${loginUrl}`,
    `• *Company:* ${creds.companyName}`,
    `• *Role:* ${roleLabel}`,
    `• *Username / Login ID:* \`${creds.username}\``,
    `• *Password:* \`${creds.password}\``,
    '',
    `Please keep these credentials confidential.`,
  ].join('\n');
}
