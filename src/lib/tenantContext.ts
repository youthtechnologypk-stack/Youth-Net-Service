import { unscopedSupabase } from '../services/supabaseClient';
import { UserAccount } from '../types/auth';
import {
  DEFAULT_TENANT_ID,
  DEFAULT_TENANT_PROFILE,
  SAAS_PLANS,
  SaasPlanKey,
  TenantRecord,
  getActiveTenantId,
  getActiveTenantProfile,
  getStoredSaasJwt,
  isUnlimitedPlan,
  sanitizeLogoUrl,
  sanitizeTenantSlug,
  setActiveTenantProfile,
} from './tenantState';
import { addCalendarMonths, addOneCalendarMonth } from './calendarMonth';

export * from './tenantState';

export const TENANT_USERS_MIGRATION_SQL = `-- Two-Tier SaaS Staff & Owner Credentials Table (Hashed Passwords Only)
CREATE TABLE IF NOT EXISTS public.tenant_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('OWNER', 'MANAGER', 'BILLING_AGENT', 'FIELD_TECH')),
  phone TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_users_username_lower ON public.tenant_users (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_tenant_users_tenant_id ON public.tenant_users (tenant_id);
CREATE INDEX IF NOT EXISTS idx_tenant_users_tenant_role ON public.tenant_users (tenant_id, role);
ALTER TABLE public.tenant_users ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "allow_backend_tenant_users" ON public.tenant_users;
CREATE POLICY "allow_backend_tenant_users" ON public.tenant_users FOR ALL TO anon, authenticated, service_role USING (true) WITH CHECK (true);
GRANT ALL ON public.tenant_users TO anon, authenticated, service_role;
NOTIFY pgrst, 'reload schema';`;

export const MULTI_TENANT_MIGRATION_SQL = `-- Multi-Tenant Commercial ISP SaaS Migration
CREATE TABLE IF NOT EXISTS public.tenants (
  id TEXT PRIMARY KEY,
  company_name TEXT NOT NULL,
  owner_name TEXT,
  tagline TEXT DEFAULT 'Carrier-Grade ISP Operations & MikroTik Automation',
  logo_url TEXT,
  helpline_phone TEXT DEFAULT '+92 51 111-968-846',
  plan_name TEXT NOT NULL DEFAULT 'STARTER',
  max_subscribers INTEGER NOT NULL DEFAULT 250,
  monthly_saas_fee NUMERIC NOT NULL DEFAULT 0,
  subscription_status TEXT NOT NULL DEFAULT 'ACTIVE',
  expiry_date TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.tenants (
  id, company_name, owner_name, tagline, helpline_phone,
  plan_name, max_subscribers, monthly_saas_fee, subscription_status, expiry_date
) VALUES (
  'youth-net', 'Youth Net Service', 'Master Platform Owner',
  'Carrier-Grade ISP Operations & MikroTik Automation', '+92 51 111-968-846',
  'ENTERPRISE', 999999, 0, 'ACTIVE', NOW() + INTERVAL '10 years'
) ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "allow_all_tenants" ON public.tenants;
CREATE POLICY "allow_all_tenants" ON public.tenants FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
GRANT ALL ON public.tenants TO anon, authenticated, service_role;

${TENANT_USERS_MIGRATION_SQL}

DO $$
DECLARE
  tbl TEXT;
  target_tables TEXT[] := ARRAY[
    'portal_users','invoices','package_tariffs','olt_devices','daily_expenses','isp_expenses',
    'field_material_logs','client_session_logs','subscriber_session_logs','system_settings',
    'mikrotik_routers','tickets','payment_transactions','recovery_ledger',
    'agent_cash_transactions','agent_commissions','inventory_items','vendors',
    'whatsapp_logs','app_settings','payment_accounts','expiry_audit_logs',
    'gis_olts','gis_nodes','gis_cables','fiber_nodes','fiber_routes','network_areas'
  ];
BEGIN
  FOREACH tbl IN ARRAY target_tables LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=tbl) THEN
      EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT ''youth-net''', tbl);
      EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (tenant_id)', 'idx_' || tbl || '_tenant_id', tbl);
    END IF;
  END LOOP;
END $$;
NOTIFY pgrst, 'reload schema';`;

export interface TenantWithStats extends TenantRecord {
  subscriber_count: number;
  active_subscriber_count: number;
  staff_count: number;
  days_until_expiry: number | null;
  is_expired: boolean;
  is_expiring_soon: boolean;
}

export interface TenantSubscriptionCheck {
  isLocked: boolean;
  reason: 'SUSPENDED' | 'EXPIRED' | null;
  message: string | null;
  daysRemaining: number | null;
}

export interface SubscriberLimitCheckResult {
  allowed: boolean;
  currentCount: number;
  maxSubscribers: number;
  isUnlimited: boolean;
  remainingSlots: number;
  error?: string;
}

/**
 * Determines whether the user is a Platform Super Admin.
 * Grants access to users with role === 'SUPER_ADMIN' as well as the legacy master 'admin' account on 'youth-net'.
 */
export function isSuperAdminUser(
  user?: Pick<UserAccount, 'role' | 'username' | 'tenant_id'> | null
): boolean {
  if (!user) return false;
  const roleUpper = String(user.role || '').trim().toUpperCase();
  if (roleUpper === 'SUPER_ADMIN') return true;
  const uname = String(user.username || '').trim().toLowerCase();
  const tenantId = sanitizeTenantSlug(user.tenant_id) || DEFAULT_TENANT_ID;
  if (
    roleUpper === 'ADMIN' &&
    tenantId === DEFAULT_TENANT_ID &&
    (uname === 'admin' || uname === 'admin@youthnet.pk' || uname === 'superadmin')
  ) {
    return true;
  }
  return false;
}

export function computeDaysUntilExpiry(expiryDate?: string | null): number | null {
  if (!expiryDate) return null;
  const ms = Date.parse(expiryDate);
  if (!Number.isFinite(ms)) return null;
  const diffDays = Math.ceil((ms - Date.now()) / 86_400_000);
  return diffDays;
}

/**
 * Evaluates the SaaS Subscription Gate for the currently logged-in user and tenant.
 * Super Admins are never locked out.
 */
export function evaluateTenantSubscriptionGate(
  tenant?: TenantRecord | null,
  user?: Pick<UserAccount, 'role' | 'username' | 'tenant_id'> | null
): TenantSubscriptionCheck {
  if (!tenant) {
    return { isLocked: false, reason: null, message: null, daysRemaining: null };
  }
  if (isSuperAdminUser(user)) {
    return {
      isLocked: false,
      reason: null,
      message: null,
      daysRemaining: computeDaysUntilExpiry(tenant.expiry_date),
    };
  }

  const statusUpper = String(tenant.subscription_status || 'ACTIVE').trim().toUpperCase();
  const daysRemaining = computeDaysUntilExpiry(tenant.expiry_date);

  if (statusUpper === 'SUSPENDED') {
    return {
      isLocked: true,
      reason: 'SUSPENDED',
      message: 'SaaS Subscription Expired / Suspended — Contact Platform Administrator to Renew',
      daysRemaining,
    };
  }

  if (tenant.expiry_date) {
    const expiryMs = Date.parse(tenant.expiry_date);
    if (Number.isFinite(expiryMs) && expiryMs < Date.now()) {
      return {
        isLocked: true,
        reason: 'EXPIRED',
        message: 'SaaS Subscription Expired / Suspended — Contact Platform Administrator to Renew',
        daysRemaining,
      };
    }
  }

  return {
    isLocked: false,
    reason: null,
    message: null,
    daysRemaining,
  };
}

export function normalizeTenantRow(row: any): TenantRecord {
  const validId = sanitizeTenantSlug(row?.id) || DEFAULT_TENANT_ID;
  const planUpper = String(row?.plan_name || 'STARTER').trim().toUpperCase();
  const defaultMax =
    planUpper === 'ENTERPRISE'
      ? 999999
      : planUpper === 'GROWTH'
      ? 750
      : 250;

  return {
    id: validId,
    company_name: String(row?.company_name || DEFAULT_TENANT_PROFILE.company_name).trim(),
    owner_name: row?.owner_name ? String(row.owner_name).trim() : null,
    tagline:
      String(row?.tagline || DEFAULT_TENANT_PROFILE.tagline || '').trim() ||
      DEFAULT_TENANT_PROFILE.tagline,
    logo_url: sanitizeLogoUrl(row?.logo_url),
    helpline_phone:
      String(row?.helpline_phone || DEFAULT_TENANT_PROFILE.helpline_phone || '').trim() ||
      DEFAULT_TENANT_PROFILE.helpline_phone,
    plan_name: planUpper,
    max_subscribers: Number(row?.max_subscribers) > 0 ? Number(row.max_subscribers) : defaultMax,
    monthly_saas_fee: Number(row?.monthly_saas_fee) || 0,
    subscription_status:
      String(row?.subscription_status || 'ACTIVE').trim().toUpperCase() === 'SUSPENDED'
        ? 'SUSPENDED'
        : 'ACTIVE',
    expiry_date: row?.expiry_date || null,
    created_at: row?.created_at || undefined,
    updated_at: row?.updated_at || undefined,
  };
}

/**
 * Fetches a single tenant profile from Supabase `tenants` table.
 * Gracefully falls back to DEFAULT_TENANT_PROFILE if the table hasn't been created yet.
 */
export async function fetchTenantById(
  tenantId?: string | null
): Promise<{ tenant: TenantRecord; tableMissing: boolean }> {
  const validId = sanitizeTenantSlug(tenantId) || DEFAULT_TENANT_ID;
  try {
    const { data, error } = await unscopedSupabase
      .from('tenants')
      .select('*')
      .eq('id', validId)
      .maybeSingle();

    if (error) {
      const msg = String(error.message || '').toLowerCase();
      const missing =
        msg.includes('does not exist') ||
        msg.includes('could not find the table') ||
        error.code === '42P01' ||
        error.code === 'PGRST205';
      return {
        tenant:
          validId === DEFAULT_TENANT_ID
            ? DEFAULT_TENANT_PROFILE
            : { ...DEFAULT_TENANT_PROFILE, id: validId },
        tableMissing: missing,
      };
    }

    if (data) {
      return { tenant: normalizeTenantRow(data), tableMissing: false };
    }

    return {
      tenant:
        validId === DEFAULT_TENANT_ID
          ? DEFAULT_TENANT_PROFILE
          : { ...DEFAULT_TENANT_PROFILE, id: validId },
      tableMissing: false,
    };
  } catch {
    return { tenant: DEFAULT_TENANT_PROFILE, tableMissing: false };
  }
}

/**
 * Fetches all tenants + cross-tenant subscriber counts for the Super Admin SaaS Console.
 */
export async function fetchAllTenantsWithStats(): Promise<{
  tenants: TenantWithStats[];
  totalSubscribersAcrossAllTenants: number;
  tableMissing: boolean;
  error?: string;
}> {
  try {
    const [tenantsRes, usersRes] = await Promise.all([
      unscopedSupabase.from('tenants').select('*').order('created_at', { ascending: false }),
      unscopedSupabase.from('portal_users').select('id, role, account_status, tenant_id'),
    ]);

    if (tenantsRes.error) {
      const msg = String(tenantsRes.error.message || '').toLowerCase();
      const tableMissing =
        msg.includes('does not exist') ||
        msg.includes('could not find the table') ||
        tenantsRes.error.code === '42P01' ||
        tenantsRes.error.code === 'PGRST205';

      // Still compute default tenant counts if portal_users is available
      const allUsers = Array.isArray(usersRes.data) ? usersRes.data : [];
      const defaultClients = allUsers.filter(
        (u: any) => String(u.role || '').toUpperCase() === 'CLIENT'
      );
      const defaultActive = defaultClients.filter(
        (u: any) => String(u.account_status || 'ACTIVE').toUpperCase() === 'ACTIVE'
      );
      const defaultStaff = allUsers.filter(
        (u: any) => String(u.role || '').toUpperCase() !== 'CLIENT'
      );

      const fallbackTenant: TenantWithStats = {
        ...DEFAULT_TENANT_PROFILE,
        subscriber_count: defaultClients.length,
        active_subscriber_count: defaultActive.length,
        staff_count: defaultStaff.length,
        days_until_expiry: computeDaysUntilExpiry(DEFAULT_TENANT_PROFILE.expiry_date),
        is_expired: false,
        is_expiring_soon: false,
      };

      return {
        tenants: [fallbackTenant],
        totalSubscribersAcrossAllTenants: defaultClients.length,
        tableMissing,
        error: tableMissing ? undefined : tenantsRes.error.message,
      };
    }

    // Fallback query without tenant_id if portal_users doesn't have tenant_id yet
    let allUsers: any[] = [];
    if (!usersRes.error && Array.isArray(usersRes.data)) {
      allUsers = usersRes.data;
    } else {
      const { data: legacyUsers } = await unscopedSupabase
        .from('portal_users')
        .select('id, role, account_status');
      if (Array.isArray(legacyUsers)) {
        allUsers = legacyUsers.map((u: any) => ({ ...u, tenant_id: DEFAULT_TENANT_ID }));
      }
    }

    const subCountMap = new Map<string, { total: number; active: number; staff: number }>();
    let grandTotalClients = 0;

    for (const u of allUsers) {
      const tId = sanitizeTenantSlug(u.tenant_id) || DEFAULT_TENANT_ID;
      const bucket = subCountMap.get(tId) || { total: 0, active: 0, staff: 0 };
      const roleUpper = String(u.role || '').toUpperCase();
      if (roleUpper === 'CLIENT') {
        bucket.total += 1;
        grandTotalClients += 1;
        if (String(u.account_status || 'ACTIVE').toUpperCase() === 'ACTIVE') {
          bucket.active += 1;
        }
      } else {
        bucket.staff += 1;
      }
      subCountMap.set(tId, bucket);
    }

    const rawTenants = Array.isArray(tenantsRes.data) ? tenantsRes.data : [];
    const normalizedList: TenantWithStats[] = rawTenants.map((raw) => {
      const norm = normalizeTenantRow(raw);
      const counts = subCountMap.get(norm.id) || { total: 0, active: 0, staff: 0 };
      const daysUntil = computeDaysUntilExpiry(norm.expiry_date);
      const isExpired = daysUntil !== null && daysUntil < 0;
      const isExpiringSoon = daysUntil !== null && daysUntil >= 0 && daysUntil <= 7;
      return {
        ...norm,
        subscriber_count: counts.total,
        active_subscriber_count: counts.active,
        staff_count: counts.staff,
        days_until_expiry: daysUntil,
        is_expired: isExpired,
        is_expiring_soon: isExpiringSoon,
      };
    });

    return {
      tenants: normalizedList,
      totalSubscribersAcrossAllTenants: grandTotalClients,
      tableMissing: false,
    };
  } catch (err: any) {
    return {
      tenants: [],
      totalSubscribersAcrossAllTenants: 0,
      tableMissing: false,
      error: err?.message || 'Failed to load SaaS tenants.',
    };
  }
}

export interface OnboardTenantInput {
  id: string;
  company_name: string;
  owner_name: string;
  tagline?: string;
  logo_url?: string;
  helpline_phone: string;
  plan_name: SaasPlanKey;
  max_subscribers?: number;
  monthly_saas_fee?: number;
  expiry_date?: string;
  admin_username: string;
  admin_password: string;
  admin_full_name?: string;
}

/**
 * Atomically creates a new ISP Tenant in `tenants` AND provisions its initial Master Admin
 * account in `portal_users` linked to `tenant_id`.
 */
export async function onboardNewIspTenant(
  input: OnboardTenantInput
): Promise<{ ok: boolean; tenant?: TenantRecord; error?: string }> {
  const cleanSlug = sanitizeTenantSlug(input.id);
  if (!cleanSlug) {
    return {
      ok: false,
      error: 'Tenant Slug must be 2-49 lowercase letters, numbers, or hyphens (e.g. fast-fiber).',
    };
  }

  const companyName = String(input.company_name || '').trim();
  if (!companyName || companyName.length < 2) {
    return { ok: false, error: 'Company Name is required.' };
  }

  const adminUsername = String(input.admin_username || '').trim().toLowerCase();
  const adminPassword = String(input.admin_password || '').trim();
  if (!adminUsername || adminUsername.length < 3 || /\s/.test(adminUsername)) {
    return { ok: false, error: 'Admin username must be at least 3 characters without spaces.' };
  }
  if (!adminPassword || adminPassword.length < 6) {
    return { ok: false, error: 'Admin password must be at least 6 characters.' };
  }

  if (input.logo_url && input.logo_url.trim() && !sanitizeLogoUrl(input.logo_url)) {
    return {
      ok: false,
      error: 'Logo URL must start with https://, http://, or a relative / path.',
    };
  }

  const planSpec = SAAS_PLANS[input.plan_name] || SAAS_PLANS.STARTER;
  const maxSubs =
    Number(input.max_subscribers) > 0
      ? Math.round(Number(input.max_subscribers))
      : planSpec.maxSubscribers;
  const monthlyFee =
    input.monthly_saas_fee !== undefined && Number.isFinite(Number(input.monthly_saas_fee))
      ? Math.max(0, Number(input.monthly_saas_fee))
      : planSpec.defaultMonthlyFee;

  const defaultExpiryYmd = addOneCalendarMonth(new Date());
  const expiryIso = input.expiry_date
    ? new Date(input.expiry_date).toISOString()
    : `${defaultExpiryYmd}T14:00:00+05:00`;

  const nowIso = new Date().toISOString();

  // Check duplicate slug
  const { data: existingTenant } = await unscopedSupabase
    .from('tenants')
    .select('id')
    .eq('id', cleanSlug)
    .maybeSingle();

  if (existingTenant) {
    return { ok: false, error: `Tenant slug "${cleanSlug}" already exists.` };
  }

  // Check duplicate admin username
  const { data: existingAdmin } = await unscopedSupabase
    .from('portal_users')
    .select('id, username')
    .ilike('username', adminUsername)
    .maybeSingle();

  if (existingAdmin) {
    return {
      ok: false,
      error: `Username "${adminUsername}" is already taken. Choose a unique ISP admin username (e.g. admin_${cleanSlug.replace(/-/g, '_')}).`,
    };
  }

  const tenantPayload = {
    id: cleanSlug,
    company_name: companyName,
    owner_name: String(input.owner_name || '').trim() || companyName,
    tagline:
      String(input.tagline || '').trim() || 'Carrier-Grade ISP Operations & MikroTik Automation',
    logo_url: sanitizeLogoUrl(input.logo_url),
    helpline_phone: String(input.helpline_phone || '').trim() || '+92 300 0000000',
    plan_name: planSpec.key,
    max_subscribers: maxSubs,
    monthly_saas_fee: monthlyFee,
    subscription_status: 'ACTIVE',
    expiry_date: expiryIso,
    created_at: nowIso,
    updated_at: nowIso,
  };

  const { data: insertedTenant, error: tenantErr } = await unscopedSupabase
    .from('tenants')
    .insert([tenantPayload])
    .select('*')
    .single();

  if (tenantErr) {
    return {
      ok: false,
      error: tenantErr.message || 'Failed to create tenant record in Supabase.',
    };
  }

  // Provision initial ISP Master Admin account linked to tenant_id
  const adminPayload: Record<string, any> = {
    tenant_id: cleanSlug,
    username: adminUsername,
    password: adminPassword,
    role: 'ADMIN',
    full_name: String(input.admin_full_name || input.owner_name || `${companyName} Admin`).trim(),
    phone: tenantPayload.helpline_phone,
    area: 'Central NOC Core',
    account_status: 'ACTIVE',
    company_name: companyName,
    can_access_gis_map: true,
    gis_map_permission: 'edit',
    created_at: nowIso,
  };

  const { error: adminErr } = await unscopedSupabase.from('portal_users').insert([adminPayload]);

  if (adminErr) {
    // Attempt minimal insert if optional columns aren't present on portal_users
    const minimalAdminPayload = {
      tenant_id: cleanSlug,
      username: adminUsername,
      password: adminPassword,
      role: 'ADMIN',
      full_name: adminPayload.full_name,
      phone: adminPayload.phone,
      area: 'Central NOC Core',
    };
    const { error: fallbackErr } = await unscopedSupabase
      .from('portal_users')
      .insert([minimalAdminPayload]);

    if (fallbackErr) {
      // Roll back tenant row to avoid orphan tenant with no admin login
      await unscopedSupabase.from('tenants').delete().eq('id', cleanSlug);
      return {
        ok: false,
        error: `Tenant created, but failed to create ISP Admin user: ${fallbackErr.message}. Run the Multi-Tenant SQL Migration first so portal_users has the tenant_id column.`,
      };
    }
  }

  return {
    ok: true,
    tenant: normalizeTenantRow(insertedTenant || tenantPayload),
  };
}

export async function renewTenantSubscription(
  tenantId: string,
  months = 1
): Promise<{ ok: boolean; tenant?: TenantRecord; error?: string }> {
  const validId = sanitizeTenantSlug(tenantId);
  if (!validId) return { ok: false, error: 'Invalid tenant ID.' };

  const { tenant: current } = await fetchTenantById(validId);
  const baseIso =
    current.expiry_date && Date.parse(current.expiry_date) > Date.now()
      ? current.expiry_date
      : new Date().toISOString();
  const nextExpiryYmd = addCalendarMonths(baseIso, Math.max(1, months));
  const nextExpiryIso = `${nextExpiryYmd}T14:00:00+05:00`;

  const { data, error } = await unscopedSupabase
    .from('tenants')
    .update({
      expiry_date: nextExpiryIso,
      subscription_status: 'ACTIVE',
      updated_at: new Date().toISOString(),
    })
    .eq('id', validId)
    .select('*')
    .single();

  if (error) return { ok: false, error: error.message };
  const updated = normalizeTenantRow(data);
  if (getActiveTenantId() === validId) {
    setActiveTenantProfile(updated);
  }
  return { ok: true, tenant: updated };
}

export async function toggleTenantSubscriptionStatus(
  tenantId: string,
  nextStatus: 'ACTIVE' | 'SUSPENDED'
): Promise<{ ok: boolean; tenant?: TenantRecord; error?: string }> {
  const validId = sanitizeTenantSlug(tenantId);
  if (!validId) return { ok: false, error: 'Invalid tenant ID.' };
  if (validId === DEFAULT_TENANT_ID && nextStatus === 'SUSPENDED') {
    return { ok: false, error: 'The primary master platform tenant cannot be suspended.' };
  }

  const { data, error } = await unscopedSupabase
    .from('tenants')
    .update({
      subscription_status: nextStatus,
      updated_at: new Date().toISOString(),
    })
    .eq('id', validId)
    .select('*')
    .single();

  if (error) return { ok: false, error: error.message };
  const updated = normalizeTenantRow(data);
  if (getActiveTenantId() === validId) {
    setActiveTenantProfile(updated);
  }
  return { ok: true, tenant: updated };
}

export async function updateTenantPlanAndBranding(
  tenantId: string,
  updates: {
    company_name?: string;
    owner_name?: string | null;
    tagline?: string | null;
    logo_url?: string | null;
    helpline_phone?: string | null;
    plan_name?: SaasPlanKey | string;
    max_subscribers?: number;
    monthly_saas_fee?: number;
    expiry_date?: string | null;
    subscription_status?: 'ACTIVE' | 'SUSPENDED';
  }
): Promise<{ ok: boolean; tenant?: TenantRecord; error?: string }> {
  const validId = sanitizeTenantSlug(tenantId);
  if (!validId) return { ok: false, error: 'Invalid tenant ID.' };

  if (updates.logo_url && updates.logo_url.trim() && !sanitizeLogoUrl(updates.logo_url)) {
    return {
      ok: false,
      error: 'Logo URL must start with https://, http://, or a relative / path.',
    };
  }

  const payload: Record<string, any> = {
    updated_at: new Date().toISOString(),
  };

  if (updates.company_name !== undefined) payload.company_name = updates.company_name.trim();
  if (updates.owner_name !== undefined) payload.owner_name = updates.owner_name?.trim() || null;
  if (updates.tagline !== undefined) payload.tagline = updates.tagline?.trim() || null;
  if (updates.logo_url !== undefined) payload.logo_url = sanitizeLogoUrl(updates.logo_url);
  if (updates.helpline_phone !== undefined)
    payload.helpline_phone = updates.helpline_phone?.trim() || null;
  if (updates.plan_name !== undefined) payload.plan_name = String(updates.plan_name).toUpperCase();
  if (updates.max_subscribers !== undefined)
    payload.max_subscribers = Math.max(1, Math.round(Number(updates.max_subscribers)));
  if (updates.monthly_saas_fee !== undefined)
    payload.monthly_saas_fee = Math.max(0, Number(updates.monthly_saas_fee));
  if (updates.expiry_date !== undefined)
    payload.expiry_date = updates.expiry_date ? new Date(updates.expiry_date).toISOString() : null;
  if (updates.subscription_status !== undefined)
    payload.subscription_status = updates.subscription_status;

  const { data, error } = await unscopedSupabase
    .from('tenants')
    .update(payload)
    .eq('id', validId)
    .select('*')
    .single();

  if (error) return { ok: false, error: error.message };
  const updated = normalizeTenantRow(data);
  if (getActiveTenantId() === validId) {
    setActiveTenantProfile(updated);
  }
  return { ok: true, tenant: updated };
}

/**
 * Enforces SaaS plan subscriber creation limits (`max_subscribers`) for an ISP tenant.
 * Checks actual `portal_users` count where `role = 'CLIENT'` for `tenant_id`.
 */
export async function checkTenantSubscriberLimit(
  additionalCount = 1,
  options?: { tenantId?: string | null; bypassForSuperAdmin?: boolean; user?: UserAccount | null }
): Promise<SubscriberLimitCheckResult> {
  const activeTenantId = sanitizeTenantSlug(options?.tenantId) || getActiveTenantId();
  const cachedProfile = getActiveTenantProfile();
  const { tenant } =
    cachedProfile.id === activeTenantId
      ? { tenant: cachedProfile }
      : await fetchTenantById(activeTenantId);

  const unlimited = isUnlimitedPlan(tenant);
  const maxSubs = Number(tenant.max_subscribers || 999999);

  if (unlimited) {
    return {
      allowed: true,
      currentCount: 0,
      maxSubscribers: maxSubs,
      isUnlimited: true,
      remainingSlots: 999999,
    };
  }

  let currentCount = 0;
  try {
    let query = unscopedSupabase
      .from('portal_users')
      .select('id', { count: 'exact', head: true })
      .eq('role', 'CLIENT');

    if (activeTenantId === DEFAULT_TENANT_ID) {
      query = query.or(`tenant_id.eq.${DEFAULT_TENANT_ID},tenant_id.is.null`);
    } else {
      query = query.eq('tenant_id', activeTenantId);
    }

    const { count, error } = await query;
    if (!error && typeof count === 'number') {
      currentCount = count;
    } else if (error) {
      // Fallback if tenant_id column isn't migrated yet
      const { count: fallbackCount } = await unscopedSupabase
        .from('portal_users')
        .select('id', { count: 'exact', head: true })
        .eq('role', 'CLIENT');
      if (typeof fallbackCount === 'number') {
        currentCount = fallbackCount;
      }
    }
  } catch {
    currentCount = 0;
  }

  const remainingSlots = Math.max(0, maxSubs - currentCount);
  const needed = Math.max(1, Math.round(additionalCount));

  if (currentCount + needed > maxSubs && !options?.bypassForSuperAdmin) {
    return {
      allowed: false,
      currentCount,
      maxSubscribers: maxSubs,
      isUnlimited: false,
      remainingSlots,
      error: `SaaS Subscriber Limit Reached (${currentCount} / ${maxSubs} on ${tenant.plan_name} plan). You tried to add ${needed} subscriber(s) with ${remainingSlots} slot(s) remaining. Contact Platform Super Admin to upgrade your ISP plan.`,
    };
  }

  return {
    allowed: true,
    currentCount,
    maxSubscribers: maxSubs,
    isUnlimited: false,
    remainingSlots,
  };
}

/**
 * Returns HTTP headers attaching active `x-tenant-id` and signed SaaS JWT (when present)
 * for every backend API call to `baileys-server.js`.
 */
export function getTenantAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'x-tenant-id': getActiveTenantId(),
  };
  const jwt = getStoredSaasJwt();
  if (jwt) {
    headers['Authorization'] = `Bearer ${jwt}`;
  }
  return headers;
}
