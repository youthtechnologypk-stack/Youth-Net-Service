/**
 * Lightweight zero-dependency Multi-Tenant SaaS state store & sanitizers.
 * Shared safely by supabaseClient.ts, auth.ts, whatsappRouting.ts, and TenantContext.tsx
 * without creating circular import chains.
 */

export const DEFAULT_TENANT_ID = 'youth-net';
export const TENANT_CHANGED_EVENT = 'saas:tenant-context-changed';

export const ACTIVE_TENANT_ID_STORAGE_KEY = 'saas_active_tenant_id_v1';
export const ACTIVE_TENANT_PROFILE_STORAGE_KEY = 'saas_active_tenant_profile_v1';
export const IMPERSONATED_TENANT_STORAGE_KEY = 'saas_impersonated_tenant_v1';
export const SAAS_JWT_STORAGE_KEY = 'saas_signed_tenant_jwt_v1';

export type SaasPlanKey = 'STARTER' | 'GROWTH' | 'ENTERPRISE';
export type TenantSubscriptionStatus = 'ACTIVE' | 'SUSPENDED';

export interface TenantRecord {
  id: string;
  company_name: string;
  owner_name?: string | null;
  tagline?: string | null;
  logo_url?: string | null;
  helpline_phone?: string | null;
  plan_name: SaasPlanKey | string;
  max_subscribers: number;
  monthly_saas_fee: number;
  subscription_status: TenantSubscriptionStatus | string;
  expiry_date?: string | null;
  created_at?: string;
  updated_at?: string;
}

export const SAAS_PLANS: Record<
  SaasPlanKey,
  {
    key: SaasPlanKey;
    label: string;
    maxSubscribers: number;
    defaultMonthlyFee: number;
    isUnlimited: boolean;
  }
> = {
  STARTER: {
    key: 'STARTER',
    label: 'STARTER (250 Subscribers)',
    maxSubscribers: 250,
    defaultMonthlyFee: 5000,
    isUnlimited: false,
  },
  GROWTH: {
    key: 'GROWTH',
    label: 'GROWTH (750 Subscribers)',
    maxSubscribers: 750,
    defaultMonthlyFee: 12000,
    isUnlimited: false,
  },
  ENTERPRISE: {
    key: 'ENTERPRISE',
    label: 'ENTERPRISE (Unlimited)',
    maxSubscribers: 999999,
    defaultMonthlyFee: 25000,
    isUnlimited: true,
  },
};

export const DEFAULT_TENANT_PROFILE: TenantRecord = {
  id: DEFAULT_TENANT_ID,
  company_name: 'Youth Net Service',
  owner_name: 'Master Platform Owner',
  tagline: 'Carrier-Grade ISP Operations & MikroTik Automation',
  logo_url: null,
  helpline_phone: '+92 51 111-968-846',
  plan_name: 'ENTERPRISE',
  max_subscribers: 999999,
  monthly_saas_fee: 0,
  subscription_status: 'ACTIVE',
  expiry_date: '2036-12-31T23:59:59.000Z',
};

const TENANT_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,48}$/;

/**
 * Validates and normalizes a tenant slug (lowercase alphanumeric + hyphens, 2-49 chars).
 * Returns null if invalid.
 */
export function sanitizeTenantSlug(raw?: string | null): string | null {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 49);

  if (!cleaned || !TENANT_SLUG_REGEX.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Strictly validates an untrusted tenant logo URL to prevent javascript:/data: XSS injection.
 * Allows only https://, http://, or safe relative / paths.
 */
export function sanitizeLogoUrl(raw?: string | null): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function isUnlimitedPlan(tenant?: Pick<TenantRecord, 'plan_name' | 'max_subscribers'> | null): boolean {
  if (!tenant) return true;
  const plan = String(tenant.plan_name || '').toUpperCase();
  if (plan === 'ENTERPRISE' || plan.includes('UNLIMITED')) return true;
  return Number(tenant.max_subscribers || 0) >= 999999;
}

export function getImpersonatedTenant(): TenantRecord | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(IMPERSONATED_TENANT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as TenantRecord;
    const validId = sanitizeTenantSlug(parsed?.id);
    if (!validId) return null;
    return {
      ...DEFAULT_TENANT_PROFILE,
      ...parsed,
      id: validId,
      logo_url: sanitizeLogoUrl(parsed.logo_url),
    };
  } catch {
    return null;
  }
}

export function setImpersonatedTenant(tenant: TenantRecord | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!tenant) {
      window.sessionStorage.removeItem(IMPERSONATED_TENANT_STORAGE_KEY);
    } else {
      const validId = sanitizeTenantSlug(tenant.id) || DEFAULT_TENANT_ID;
      window.sessionStorage.setItem(
        IMPERSONATED_TENANT_STORAGE_KEY,
        JSON.stringify({
          ...tenant,
          id: validId,
          logo_url: sanitizeLogoUrl(tenant.logo_url),
        })
      );
    }
    window.dispatchEvent(new Event(TENANT_CHANGED_EVENT));
  } catch {
    // ignore storage errors
  }
}

export function getStoredActiveTenantId(): string {
  if (typeof window === 'undefined') return DEFAULT_TENANT_ID;
  const impersonated = getImpersonatedTenant();
  if (impersonated?.id) return impersonated.id;

  try {
    const stored = window.localStorage.getItem(ACTIVE_TENANT_ID_STORAGE_KEY);
    const valid = sanitizeTenantSlug(stored);
    if (valid) return valid;

    // Fallback to logged-in user session tenant_id if present
    const authRaw = window.localStorage.getItem('youthnet_auth_session');
    if (authRaw) {
      const parsed = JSON.parse(authRaw);
      const userTenant = sanitizeTenantSlug(parsed?.user?.tenant_id || parsed?.tenant_id);
      if (userTenant) return userTenant;
    }
  } catch {
    // ignore
  }
  return DEFAULT_TENANT_ID;
}

export function setStoredActiveTenantId(tenantId?: string | null): string {
  const valid = sanitizeTenantSlug(tenantId) || DEFAULT_TENANT_ID;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(ACTIVE_TENANT_ID_STORAGE_KEY, valid);
    } catch {
      // ignore
    }
  }
  return valid;
}

export function getActiveTenantId(): string {
  return getStoredActiveTenantId();
}

export function getActiveTenantProfile(): TenantRecord {
  if (typeof window === 'undefined') return DEFAULT_TENANT_PROFILE;
  const impersonated = getImpersonatedTenant();
  if (impersonated) return impersonated;

  try {
    const raw = window.localStorage.getItem(ACTIVE_TENANT_PROFILE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<TenantRecord>;
      const validId = sanitizeTenantSlug(parsed.id) || DEFAULT_TENANT_ID;
      return {
        ...DEFAULT_TENANT_PROFILE,
        ...parsed,
        id: validId,
        company_name: String(parsed.company_name || DEFAULT_TENANT_PROFILE.company_name).trim(),
        tagline:
          String(parsed.tagline || DEFAULT_TENANT_PROFILE.tagline || '').trim() ||
          DEFAULT_TENANT_PROFILE.tagline,
        helpline_phone:
          String(parsed.helpline_phone || DEFAULT_TENANT_PROFILE.helpline_phone || '').trim() ||
          DEFAULT_TENANT_PROFILE.helpline_phone,
        logo_url: sanitizeLogoUrl(parsed.logo_url),
      };
    }
  } catch {
    // ignore
  }
  return DEFAULT_TENANT_PROFILE;
}

export function setActiveTenantProfile(profile: TenantRecord | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!profile) {
      window.localStorage.removeItem(ACTIVE_TENANT_PROFILE_STORAGE_KEY);
      window.localStorage.removeItem(ACTIVE_TENANT_ID_STORAGE_KEY);
    } else {
      const validId = sanitizeTenantSlug(profile.id) || DEFAULT_TENANT_ID;
      const normalized: TenantRecord = {
        ...DEFAULT_TENANT_PROFILE,
        ...profile,
        id: validId,
        company_name: String(profile.company_name || DEFAULT_TENANT_PROFILE.company_name).trim(),
        logo_url: sanitizeLogoUrl(profile.logo_url),
      };
      window.localStorage.setItem(ACTIVE_TENANT_ID_STORAGE_KEY, validId);
      window.localStorage.setItem(ACTIVE_TENANT_PROFILE_STORAGE_KEY, JSON.stringify(normalized));
    }
    window.dispatchEvent(new Event(TENANT_CHANGED_EVENT));
  } catch {
    // ignore
  }
}

export function getStoredSaasJwt(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const token = window.localStorage.getItem(SAAS_JWT_STORAGE_KEY);
    return token && token.trim() ? token.trim() : null;
  } catch {
    return null;
  }
}

export function setStoredSaasJwt(token: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!token) {
      window.localStorage.removeItem(SAAS_JWT_STORAGE_KEY);
    } else {
      window.localStorage.setItem(SAAS_JWT_STORAGE_KEY, token.trim());
    }
  } catch {
    // ignore
  }
}

export function clearTenantSessionState(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(IMPERSONATED_TENANT_STORAGE_KEY);
    window.localStorage.removeItem(SAAS_JWT_STORAGE_KEY);
    window.localStorage.removeItem(ACTIVE_TENANT_ID_STORAGE_KEY);
    window.localStorage.removeItem(ACTIVE_TENANT_PROFILE_STORAGE_KEY);
    window.dispatchEvent(new Event(TENANT_CHANGED_EVENT));
  } catch {
    // ignore
  }
}

// Per-table schema fallback tracker: if an unmigrated Supabase table lacks `tenant_id` (42703),
// remember it for this session so queries gracefully retry without crashing legacy deployments.
const tablesWithoutTenantColumn = new Set<string>();

export function hasTableMissingTenantColumn(table: string): boolean {
  return tablesWithoutTenantColumn.has(String(table || '').toLowerCase());
}

export function markTableMissingTenantColumn(table: string): void {
  tablesWithoutTenantColumn.add(String(table || '').toLowerCase());
}

export function resetTableTenantColumnCache(): void {
  tablesWithoutTenantColumn.clear();
}

export function isMissingTenantIdColumnError(err: any): boolean {
  const msg = String(err?.message || err?.details || err?.hint || '').toLowerCase();
  const code = String(err?.code || '').toUpperCase();
  if (code === '42703' && msg.includes('tenant_id')) return true;
  if (code === 'PGRST204' && msg.includes('tenant_id')) return true;
  return (
    msg.includes('tenant_id') &&
    (msg.includes('does not exist') || msg.includes('could not find') || msg.includes('schema cache'))
  );
}
