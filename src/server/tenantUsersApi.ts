import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { signJwtToken, verifyJwtToken } from './authMiddleware.ts';
import type { SystemRole, TenantStaffRole } from '../types/auth.ts';
import { addOneCalendarMonth } from '../lib/calendarMonth.ts';

const DEFAULT_TENANT_ID = 'youth-net';
const TENANT_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,48}$/;
const USERNAME_REGEX = /^[a-z0-9][a-z0-9._@-]{2,79}$/;
const VALID_TENANT_ROLES: ReadonlySet<TenantStaffRole> = new Set([
  'OWNER',
  'MANAGER',
  'BILLING_AGENT',
  'FIELD_TECH',
]);

const SAFE_TENANT_USER_SELECT =
  'id, tenant_id, full_name, username, role, phone, is_active, last_login_at, created_at';

// ============================================================================
// CRYPTOGRAPHIC PASSWORD HASHING (Node crypto.scrypt + constant-time compare)
// ============================================================================

export function hashTenantPassword(plainPassword: string): string {
  const clean = String(plainPassword || '');
  if (clean.length < 6) {
    throw new Error('Password must be at least 6 characters.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(clean, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

export function verifyTenantPassword(plainPassword: string, storedHash: string): boolean {
  try {
    const raw = String(storedHash || '');
    if (!raw.startsWith('scrypt$')) return false;
    const parts = raw.split('$');
    if (parts.length !== 3) return false;
    const [, salt, hashHex] = parts;
    if (!salt || !hashHex) return false;
    const expected = Buffer.from(hashHex, 'hex');
    const derived = crypto.scryptSync(String(plainPassword || ''), salt, expected.length, {
      N: 16384,
      r: 8,
      p: 1,
    });
    if (expected.length !== derived.length) return false;
    return crypto.timingSafeEqual(expected, derived);
  } catch {
    return false;
  }
}

export function generateServerStrongPassword(length = 12): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '@#$%&*!';
  const all = upper + lower + digits + symbols;
  const safeLen = Math.max(10, Math.min(24, length));

  const pick = (charset: string) => charset[crypto.randomInt(0, charset.length)];
  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while (chars.length < safeLen) {
    chars.push(pick(all));
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

// ============================================================================
// SANITIZERS & ROLE MAPPING
// ============================================================================

export function sanitizeSlug(raw?: string | null): string | null {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 49);
  return cleaned && TENANT_SLUG_REGEX.test(cleaned) ? cleaned : null;
}

export function sanitizeUsername(raw?: string | null): string | null {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase();
  return USERNAME_REGEX.test(cleaned) ? cleaned : null;
}

export function sanitizeSafeLogoUrl(raw?: string | null): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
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

export function mapTenantRoleToSystemRole(tenantRole: TenantStaffRole): SystemRole {
  switch (tenantRole) {
    case 'OWNER':
      return 'ADMIN';
    case 'MANAGER':
      return 'MANAGER';
    case 'BILLING_AGENT':
    case 'FIELD_TECH':
    default:
      return 'AGENT';
  }
}

function isMissingTenantUsersTable(err: any): boolean {
  const msg = String(err?.message || err?.details || err?.hint || '').toLowerCase();
  const code = String(err?.code || '').toUpperCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    (msg.includes('tenant_users') &&
      (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('could not find')))
  );
}

function isSuperAdminAccount(row: {
  role?: string | null;
  username?: string | null;
  tenant_id?: string | null;
}): boolean {
  const roleUpper = String(row.role || '').trim().toUpperCase();
  if (roleUpper === 'SUPER_ADMIN') return true;
  const uname = String(row.username || '').trim().toLowerCase();
  const tid = sanitizeSlug(row.tenant_id) || DEFAULT_TENANT_ID;
  return (
    roleUpper === 'ADMIN' &&
    tid === DEFAULT_TENANT_ID &&
    (uname === 'admin' || uname === 'admin@youthnet.pk' || uname === 'superadmin')
  );
}

interface AuthenticatedActor {
  userId: string;
  username: string;
  tenantId: string;
  systemRole: SystemRole;
  tenantRole: TenantStaffRole | 'SUPER_ADMIN' | null;
  isSuperAdmin: boolean;
  canManageTeam: boolean;
  isOwnerLevel: boolean;
}

async function resolveAuthenticatedActor(
  req: Request,
  sb: SupabaseClient
): Promise<{ ok: true; actor: AuthenticatedActor } | { ok: false; status: number; error: string }> {
  const authHeader = String(req.headers['authorization'] || '').trim();
  const bearerToken = /^Bearer\s+/i.test(authHeader)
    ? authHeader.replace(/^Bearer\s+/i, '').trim()
    : '';

  let callerId = '';
  let callerUsername = '';
  let verifiedJwt: ReturnType<typeof verifyJwtToken> = null;

  if (bearerToken) {
    verifiedJwt = verifyJwtToken(bearerToken);
    if (verifiedJwt) {
      callerId = String(verifiedJwt.userId || '').trim();
      callerUsername = String(verifiedJwt.username || '').trim().toLowerCase();
    }
  }

  // Compatibility fallback for already-signed-in legacy portal sessions:
  // NEVER trust client role headers — always look up the active user record directly in Supabase.
  if (!callerId && !callerUsername) {
    callerId = String(req.headers['x-portal-user-id'] || '').trim();
    callerUsername = String(req.headers['x-portal-username'] || '').trim().toLowerCase();
  }

  if (!callerId && !callerUsername) {
    return {
      ok: false,
      status: 401,
      error: 'Authentication required. Please sign in to continue.',
    };
  }

  // 1. Check tenant_users table first (Two-Tier SaaS staff/owner accounts)
  try {
    let tuRow: any = null;
    if (callerId && /^[0-9a-f-]{36}$/i.test(callerId)) {
      const { data } = await sb
        .from('tenant_users')
        .select(SAFE_TENANT_USER_SELECT)
        .eq('id', callerId)
        .maybeSingle();
      tuRow = data;
    }
    if (!tuRow && callerUsername) {
      const { data } = await sb
        .from('tenant_users')
        .select(SAFE_TENANT_USER_SELECT)
        .ilike('username', callerUsername)
        .maybeSingle();
      tuRow = data;
    }

    if (tuRow) {
      if (tuRow.is_active === false) {
        return {
          ok: false,
          status: 403,
          error: 'Your staff account has been disabled by your ISP administrator.',
        };
      }
      const role = String(tuRow.role || 'FIELD_TECH').toUpperCase() as TenantStaffRole;
      const tid = sanitizeSlug(tuRow.tenant_id) || DEFAULT_TENANT_ID;
      return {
        ok: true,
        actor: {
          userId: String(tuRow.id),
          username: String(tuRow.username),
          tenantId: tid,
          systemRole: mapTenantRoleToSystemRole(role),
          tenantRole: role,
          isSuperAdmin: false,
          canManageTeam: role === 'OWNER' || role === 'MANAGER',
          isOwnerLevel: role === 'OWNER',
        },
      };
    }
  } catch {
    // tenant_users table may not exist yet; fall through to portal_users
  }

  // 2. Check portal_users table (Super Admin / Master Admin / legacy tenant admins & managers)
  try {
    let puRow: any = null;
    if (callerId) {
      const { data } = await sb
        .from('portal_users')
        .select('id, username, role, tenant_id, account_status')
        .eq('id', callerId)
        .maybeSingle();
      puRow = data;
    }
    if (!puRow && callerUsername) {
      const { data } = await sb
        .from('portal_users')
        .select('id, username, role, tenant_id, account_status')
        .ilike('username', callerUsername)
        .maybeSingle();
      puRow = data;
    }

    if (puRow) {
      if (String(puRow.account_status || 'ACTIVE').toUpperCase() === 'SUSPENDED') {
        return {
          ok: false,
          status: 403,
          error: 'Account is suspended.',
        };
      }
      const roleUpper = String(puRow.role || 'CLIENT').toUpperCase() as SystemRole;
      const tid = sanitizeSlug(puRow.tenant_id) || DEFAULT_TENANT_ID;
      const superAdmin = isSuperAdminAccount(puRow);
      const isOwnerLevel = superAdmin || roleUpper === 'ADMIN';
      const canManageTeam = isOwnerLevel || roleUpper === 'MANAGER';
      return {
        ok: true,
        actor: {
          userId: String(puRow.id),
          username: String(puRow.username),
          tenantId: tid,
          systemRole: roleUpper,
          tenantRole: superAdmin
            ? 'SUPER_ADMIN'
            : roleUpper === 'ADMIN'
            ? 'OWNER'
            : roleUpper === 'MANAGER'
            ? 'MANAGER'
            : null,
          isSuperAdmin: superAdmin,
          canManageTeam,
          isOwnerLevel,
        },
      };
    }
  } catch {
    // ignore
  }

  // 3. Verified signed JWT fallback (e.g. local fallback admin when portal_users lookup unavailable)
  if (verifiedJwt) {
    const roleUpper = String(verifiedJwt.role || 'CLIENT').toUpperCase() as SystemRole;
    const tid = sanitizeSlug(verifiedJwt.tenantId || verifiedJwt.tenant_id) || DEFAULT_TENANT_ID;
    const superAdmin = isSuperAdminAccount({
      role: roleUpper,
      username: verifiedJwt.username,
      tenant_id: tid,
    });
    const tRole = String(verifiedJwt.tenantRole || '').toUpperCase();
    const isOwnerLevel = superAdmin || roleUpper === 'ADMIN' || tRole === 'OWNER';
    const canManageTeam = isOwnerLevel || roleUpper === 'MANAGER' || tRole === 'MANAGER';
    return {
      ok: true,
      actor: {
        userId: String(verifiedJwt.userId),
        username: String(verifiedJwt.username),
        tenantId: tid,
        systemRole: roleUpper,
        tenantRole: superAdmin
          ? 'SUPER_ADMIN'
          : VALID_TENANT_ROLES.has(tRole as TenantStaffRole)
          ? (tRole as TenantStaffRole)
          : roleUpper === 'ADMIN'
          ? 'OWNER'
          : null,
        isSuperAdmin: superAdmin,
        canManageTeam,
        isOwnerLevel,
      },
    };
  }

  return {
    ok: false,
    status: 401,
    error: 'Invalid or expired session. Please sign in again.',
  };
}

function resolveEffectiveTenantScope(req: Request, actor: AuthenticatedActor): string {
  // Non-super-admins are STRICTLY locked to their own tenant_id regardless of headers/query params
  if (!actor.isSuperAdmin) {
    return actor.tenantId;
  }
  const requested = sanitizeSlug(
    String(req.query?.tenantId || req.headers['x-tenant-id'] || req.body?.tenant_id || '')
  );
  return requested || actor.tenantId;
}

// ============================================================================
// ROUTE REGISTRATION
// ============================================================================

export interface ParsedLoginIdentifier {
  fullIdentifier: string;
  localUsername: string;
  tenantSlug: string | null;
  hasAtSymbol: boolean;
}

/**
 * Parses an incoming login identifier (`ali@almadina`, `ahsan@youth-net`, `superadmin`, etc.)
 * while rejecting SQL/ILIKE wildcards (`%`, `_` prefix attacks, `*`, `\`, whitespace).
 */
export function parseTenantLoginIdentifier(raw: string): ParsedLoginIdentifier | null {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 100) return null;
  // Block ILIKE wildcards, backslashes, quotes, and whitespace
  if (/[%*\\\s'"`;]/.test(cleaned)) return null;

  const atIdx = cleaned.lastIndexOf('@');
  if (atIdx > 0 && atIdx < cleaned.length - 1) {
    const localUsername = cleaned.slice(0, atIdx).trim();
    const rawSlug = cleaned.slice(atIdx + 1).trim();
    if (!localUsername || !rawSlug) return null;
    return {
      fullIdentifier: cleaned,
      localUsername,
      tenantSlug: sanitizeSlug(rawSlug),
      hasAtSymbol: true,
    };
  }

  return {
    fullIdentifier: cleaned,
    localUsername: cleaned,
    tenantSlug: null,
    hasAtSymbol: false,
  };
}

export function evaluateTenantStatus(tenantRow?: Record<string, any> | null): {
  allowed: boolean;
  reason: 'SUSPENDED' | 'EXPIRED' | null;
} {
  if (!tenantRow) return { allowed: true, reason: null };
  const statusUpper = String(
    tenantRow.status || tenantRow.subscription_status || 'ACTIVE'
  )
    .trim()
    .toUpperCase();

  // Explicitly allow ACTIVE or TRIAL unless expiry_date has passed
  if (statusUpper === 'SUSPENDED' || statusUpper === 'CANCELLED' || statusUpper === 'EXPIRED') {
    return { allowed: false, reason: statusUpper === 'EXPIRED' ? 'EXPIRED' : 'SUSPENDED' };
  }
  if (statusUpper !== 'ACTIVE' && statusUpper !== 'TRIAL') {
    return { allowed: false, reason: 'SUSPENDED' };
  }

  if (tenantRow.expiry_date) {
    const expMs = Date.parse(String(tenantRow.expiry_date));
    if (Number.isFinite(expMs) && expMs < Date.now()) {
      return { allowed: false, reason: 'EXPIRED' };
    }
  }

  return { allowed: true, reason: null };
}

export function formatTenantBranding(
  tenantRow?: Record<string, any> | null,
  fallbackTenantId = DEFAULT_TENANT_ID
) {
  const id = sanitizeSlug(tenantRow?.id) || sanitizeSlug(fallbackTenantId) || DEFAULT_TENANT_ID;
  const slug = sanitizeSlug(tenantRow?.slug) || id;
  const planTier = String(tenantRow?.plan_tier || tenantRow?.plan_name || 'ENTERPRISE').toUpperCase();
  return {
    id,
    slug,
    company_name: String(tenantRow?.company_name || 'Youth Net Service').trim(),
    owner_name: tenantRow?.owner_name || null,
    logo_url: sanitizeSafeLogoUrl(tenantRow?.logo_url),
    tagline:
      String(
        tenantRow?.tagline || 'Carrier-Grade ISP Operations & MikroTik Automation'
      ).trim(),
    helpline_phone: String(tenantRow?.helpline_phone || '+92 51 111-968-846').trim(),
    plan_tier: planTier,
    plan_name: String(tenantRow?.plan_name || planTier).toUpperCase(),
    max_subscribers: Number(tenantRow?.max_subscribers ?? 999999),
    monthly_saas_fee: Number(tenantRow?.monthly_saas_fee ?? 0),
    subscription_status: String(
      tenantRow?.subscription_status || tenantRow?.status || 'ACTIVE'
    ).toUpperCase(),
    expiry_date: tenantRow?.expiry_date || null,
  };
}

async function lookupTenantBySlugOrId(
  sb: SupabaseClient,
  tenantSlug: string
): Promise<Record<string, any> | null> {
  try {
    const { data: byId } = await sb
      .from('tenants')
      .select('*')
      .eq('id', tenantSlug)
      .maybeSingle();
    if (byId) return byId;
  } catch {
    // ignore
  }

  // Fallback for schemas that also maintain a separate `slug` column
  try {
    const { data: bySlug, error } = await sb
      .from('tenants')
      .select('*')
      .eq('slug', tenantSlug)
      .maybeSingle();
    if (!error && bySlug) return bySlug;
  } catch {
    // ignore if `slug` column does not exist
  }

  return null;
}

export interface TenantUsersApiOptions {
  getLocalUserByUsername?: (username: string) => Promise<any>;
  hashLegacyPassword?: (plain: string) => string;
}

export function registerTenantUsersApi(
  app: Express,
  sb: SupabaseClient,
  options: TenantUsersApiOptions = {}
): void {
  const LEGACY_ADMIN_PASSWORDS = ['admin123', 'P@ssword', 'admin@123'];

  // 1. Multi-Tenant SaaS Login Gateway (`POST /api/auth/login` + alias `POST /api/tenant-auth/login`)
  const handleMultiTenantLogin = async (req: Request, res: Response) => {
    try {
      const rawUsername = String(req.body?.username || '').trim();
      const enteredPass = String(req.body?.password || '').trim();
      if (!rawUsername || !enteredPass) {
        return res.status(400).json({
          success: false,
          errorCode: 'INVALID_CREDENTIALS',
          error: 'Please enter both Login ID and password.',
        });
      }

      const parsedId = parseTenantLoginIdentifier(rawUsername);
      if (!parsedId) {
        return res.status(400).json({
          success: false,
          errorCode: 'INVALID_CREDENTIALS',
          error: 'Invalid Login ID format. Use your assigned ID (username@company-code).',
        });
      }

      const { fullIdentifier, localUsername, tenantSlug, hasAtSymbol } = parsedId;

      // Reject deprecated weak admin passwords immediately
      const isDeprecatedAdmin =
        (fullIdentifier === 'admin' ||
          fullIdentifier === 'superadmin' ||
          fullIdentifier === 'admin@youthnet.pk') &&
        LEGACY_ADMIN_PASSWORDS.includes(enteredPass);
      if (isDeprecatedAdmin) {
        return res.status(401).json({
          success: false,
          errorCode: 'INVALID_CREDENTIALS',
          error: 'Invalid credentials. Please verify your Login ID and password.',
        });
      }

      // Helper to issue signed JWT + tenant branding for a verified `tenant_users` row
      const completeTenantUserLogin = async (
        tuRow: Record<string, any>,
        preloadedTenant?: Record<string, any> | null
      ) => {
        if (!verifyTenantPassword(enteredPass, String(tuRow.password_hash || ''))) {
          return res.status(401).json({
            success: false,
            authSource: 'tenant_users',
            errorCode: 'INVALID_CREDENTIALS',
            error: 'Invalid credentials. Please verify your Login ID and password.',
          });
        }

        if (tuRow.is_active === false) {
          return res.status(403).json({
            success: false,
            authSource: 'tenant_users',
            errorCode: 'ACCOUNT_DISABLED',
            error: 'Account disabled by ISP Admin. Please contact your ISP Owner or Manager.',
          });
        }

        const resolvedTenantId = sanitizeSlug(tuRow.tenant_id) || DEFAULT_TENANT_ID;
        const tenantRow =
          preloadedTenant || (await lookupTenantBySlugOrId(sb, resolvedTenantId));
        const tenantBranding = formatTenantBranding(tenantRow, resolvedTenantId);

        const subCheck = evaluateTenantStatus(tenantRow);
        if (!subCheck.allowed) {
          return res.status(403).json({
            success: false,
            authSource: 'tenant_users',
            errorCode: 'SUBSCRIPTION_EXPIRED',
            subscriptionLocked: true,
            tenant: tenantBranding,
            error: 'ISP Subscription Expired — Contact Platform Support.',
          });
        }

        const tenantRole = (
          VALID_TENANT_ROLES.has(String(tuRow.role || '').toUpperCase() as TenantStaffRole)
            ? String(tuRow.role).toUpperCase()
            : 'FIELD_TECH'
        ) as TenantStaffRole;

        const nowIso = new Date().toISOString();
        await sb
          .from('tenant_users')
          .update({ last_login_at: nowIso })
          .eq('id', tuRow.id)
          .then(() => {}, () => {});

        const systemRole = mapTenantRoleToSystemRole(tenantRole);
        const fullName = String(tuRow.full_name || tuRow.username);
        const token = signJwtToken(
          {
            userId: String(tuRow.id),
            username: String(tuRow.username),
            fullName,
            email: String(tuRow.username).includes('@')
              ? String(tuRow.username)
              : `${tuRow.username}@${tenantBranding.slug}.isp`,
            role: systemRole,
            tenant_id: tenantBranding.id,
            tenantId: tenantBranding.id,
            tenantSlug: tenantBranding.slug,
            tenantRole,
          },
          24 * 60 * 60
        );

        return res.json({
          success: true,
          source: 'tenant_users',
          token,
          tenant: tenantBranding,
          user: {
            id: String(tuRow.id),
            username: String(tuRow.username),
            fullName,
            displayName: fullName,
            phone: String(tuRow.phone || '+92 300 0000000'),
            role: systemRole,
            tenant_id: tenantBranding.id,
            tenant_role: tenantRole,
            isActive: true,
            lastLoginAt: nowIso,
            createdAt: tuRow.created_at || nowIso,
          },
        });
      };

      // Helper to issue signed JWT + tenant branding for a verified `portal_users` row
      const completePortalUserLogin = async (puRow: Record<string, any>) => {
        if (String(puRow.account_status || 'ACTIVE').toUpperCase() === 'SUSPENDED') {
          return res.status(403).json({
            success: false,
            errorCode: 'ACCOUNT_DISABLED',
            error: 'Account disabled by ISP Admin. Please contact your ISP Owner or Manager.',
          });
        }

        const resolvedTenantId = sanitizeSlug(puRow.tenant_id) || DEFAULT_TENANT_ID;
        const superAdmin = isSuperAdminAccount(puRow);
        const rawRoleUpper = String(puRow.role || 'CLIENT').toUpperCase();
        const rawTierUpper = String(puRow.tier_level || '').toUpperCase();
        const effectiveRole: SystemRole = superAdmin
          ? 'SUPER_ADMIN'
          : rawRoleUpper === 'DEALER' || rawTierUpper === 'DEALER'
          ? 'DEALER'
          : rawRoleUpper === 'SUB_DEALER' || rawTierUpper === 'SUB_DEALER'
          ? 'SUB_DEALER'
          : (rawRoleUpper as SystemRole);

        const tenantRow = await lookupTenantBySlugOrId(sb, resolvedTenantId);
        const tenantBranding = formatTenantBranding(tenantRow, resolvedTenantId);

        if (!superAdmin) {
          const subCheck = evaluateTenantStatus(tenantRow);
          if (!subCheck.allowed) {
            return res.status(403).json({
              success: false,
              errorCode: 'SUBSCRIPTION_EXPIRED',
              subscriptionLocked: true,
              tenant: tenantBranding,
              error: 'ISP Subscription Expired — Contact Platform Support.',
            });
          }
        }

        const fullName = String(puRow.full_name || puRow.username);
        const resolvedTenantRole: TenantStaffRole | 'SUPER_ADMIN' | undefined = superAdmin
          ? 'SUPER_ADMIN'
          : effectiveRole === 'ADMIN'
          ? 'OWNER'
          : effectiveRole === 'MANAGER'
          ? 'MANAGER'
          : undefined;

        const token = signJwtToken(
          {
            userId: String(puRow.id),
            username: String(puRow.username),
            fullName,
            email: String(puRow.username).includes('@')
              ? String(puRow.username)
              : `${puRow.username}@${tenantBranding.slug}.isp`,
            role: effectiveRole,
            tenant_id: tenantBranding.id,
            tenantId: tenantBranding.id,
            tenantSlug: tenantBranding.slug,
            tenantRole: resolvedTenantRole,
          },
          24 * 60 * 60
        );

        const { password: _removed, ...safePortalRow } = puRow;
        return res.json({
          success: true,
          source: 'portal_users',
          token,
          tenant: tenantBranding,
          portalUser: safePortalRow,
          user: {
            id: String(puRow.id),
            username: String(puRow.username),
            fullName,
            displayName: fullName,
            phone: String(puRow.phone || '+92 300 0000000'),
            role: effectiveRole,
            tenant_id: tenantBranding.id,
            tenant_role: superAdmin
              ? null
              : effectiveRole === 'ADMIN'
              ? 'OWNER'
              : effectiveRole === 'MANAGER'
              ? 'MANAGER'
              : null,
            isActive: true,
            createdAt: puRow.created_at || new Date().toISOString(),
          },
        });
      };

      // ======================================================================
      // PATH A: Identifier contains `@` (e.g. `ali@almadina` or `ahsan@youth-net`)
      // ======================================================================
      if (hasAtSymbol && tenantSlug) {
        const matchedTenant = await lookupTenantBySlugOrId(sb, tenantSlug);
        if (matchedTenant) {
          // Check `tenant_users` strictly scoped to `tenant_id = matchedTenant.id`
          // Supports both localUsername (`ali`) and full username (`ali@almadina`) stored in `tenant_users.username`
          const { data: scopedRows, error: scopedErr } = await sb
            .from('tenant_users')
            .select(
              'id, tenant_id, full_name, username, password_hash, role, phone, is_active, last_login_at, created_at'
            )
            .eq('tenant_id', matchedTenant.id);

          if (!scopedErr && Array.isArray(scopedRows)) {
            const matchedStaff = scopedRows.find((row: any) => {
              const u = String(row.username || '').trim().toLowerCase();
              return u === localUsername || u === fullIdentifier;
            });
            if (matchedStaff) {
              return completeTenantUserLogin(matchedStaff, matchedTenant);
            }
          }

          // Also check `portal_users` scoped to that tenant (for legacy owners/subscribers using `user@tenant-slug`)
          const { data: scopedPortalRows } = await sb
            .from('portal_users')
            .select('*')
            .eq('tenant_id', matchedTenant.id);
          if (Array.isArray(scopedPortalRows)) {
            const matchedPortal = scopedPortalRows.find((row: any) => {
              const u = String(row.username || '').trim().toLowerCase();
              return (
                (u === localUsername || u === fullIdentifier) &&
                String(row.password || '') === enteredPass
              );
            });
            if (matchedPortal) {
              return completePortalUserLogin(matchedPortal);
            }
          }
        }

        // Exact full-identifier match in `tenant_users` (for custom domain usernames)
        const { data: exactTu, error: exactTuErr } = await sb
          .from('tenant_users')
          .select(
            'id, tenant_id, full_name, username, password_hash, role, phone, is_active, last_login_at, created_at'
          )
          .ilike('username', fullIdentifier)
          .maybeSingle();
        if (!exactTuErr && exactTu) {
          return completeTenantUserLogin(exactTu);
        }
      }

      // ======================================================================
      // PATH B: Bare username without `@` (e.g. `superadmin`, `admin`, `ali`)
      // ======================================================================
      if (!hasAtSymbol) {
        // B1. First check SUPER_ADMIN in `portal_users` (supports `superadmin` or `admin`)
        try {
          const { data: superRow } = await sb
            .from('portal_users')
            .select('*')
            .ilike('username', fullIdentifier)
            .eq('password', enteredPass)
            .maybeSingle();

          if (superRow && isSuperAdminAccount(superRow)) {
            return completePortalUserLogin(superRow);
          }

          // Allow `superadmin` alias to authenticate against the platform's master `SUPER_ADMIN` / `admin` row
          if (fullIdentifier === 'superadmin') {
            const { data: masterCandidates } = await sb
              .from('portal_users')
              .select('*')
              .or('role.eq.SUPER_ADMIN,username.ilike.admin');
            if (Array.isArray(masterCandidates)) {
              const matchedMaster = masterCandidates.find(
                (row: any) =>
                  isSuperAdminAccount(row) && String(row.password || '') === enteredPass
              );
              if (matchedMaster) {
                return completePortalUserLogin(matchedMaster);
              }
            }
          }
        } catch {
          // continue to tenant_users check
        }

        // B2. Fall back to matching a UNIQUE username in `tenant_users`
        try {
          const { data: tuMatches, error: tuMatchErr } = await sb
            .from('tenant_users')
            .select(
              'id, tenant_id, full_name, username, password_hash, role, phone, is_active, last_login_at, created_at'
            )
            .ilike('username', fullIdentifier);

          if (!tuMatchErr && Array.isArray(tuMatches) && tuMatches.length > 0) {
            if (tuMatches.length > 1) {
              return res.status(401).json({
                success: false,
                authSource: 'tenant_users',
                errorCode: 'AMBIGUOUS_TENANT_USER',
                error:
                  'Multiple ISPs use this username. Please sign in with your full ID (username@company-code).',
              });
            }
            return completeTenantUserLogin(tuMatches[0]);
          }
        } catch {
          // tenant_users table may not exist yet; fall through
        }
      }

      // ======================================================================
      // PATH C: Legacy `portal_users` fallback (Super Admin, Dealers, Agents, Subscribers)
      // ======================================================================
      let { data: puRow } = await sb
        .from('portal_users')
        .select('*')
        .ilike('username', fullIdentifier)
        .eq('password', enteredPass)
        .maybeSingle();

      if (!puRow && !hasAtSymbol) {
        const { data: emailMatch } = await sb
          .from('portal_users')
          .select('*')
          .ilike('username', `${fullIdentifier}@youthnet.pk`)
          .eq('password', enteredPass)
          .maybeSingle();
        if (emailMatch) puRow = emailMatch;
      }

      if (puRow) {
        return completePortalUserLogin(puRow);
      }

      // ======================================================================
      // PATH D: Optional local server DB fallback (e.g. offline/local PG admin)
      // ======================================================================
      if (options.getLocalUserByUsername) {
        const lookupName = fullIdentifier === 'superadmin' ? 'admin' : fullIdentifier;
        const localUser = await options.getLocalUserByUsername(lookupName).catch(() => null);
        if (localUser) {
          if (localUser.is_active === false) {
            return res.status(403).json({
              success: false,
              errorCode: 'ACCOUNT_DISABLED',
              error: 'Account disabled by ISP Admin. Please contact your ISP Owner or Manager.',
            });
          }

          const candidateHash = options.hashLegacyPassword
            ? options.hashLegacyPassword(enteredPass)
            : '';
          const isMatched =
            (candidateHash && localUser.password_hash === candidateHash) ||
            verifyTenantPassword(enteredPass, String(localUser.password_hash || '')) ||
            (localUser.password && String(localUser.password) === enteredPass);

          if (isMatched) {
            const isMaster =
              String(localUser.role || '').toUpperCase() === 'SUPER_ADMIN' ||
              String(localUser.username || '').toLowerCase() === 'admin';
            const role: SystemRole = isMaster
              ? 'SUPER_ADMIN'
              : (String(localUser.role || 'CLIENT').toUpperCase() as SystemRole);
            const tenantRow = await lookupTenantBySlugOrId(sb, DEFAULT_TENANT_ID);
            const tenantBranding = formatTenantBranding(tenantRow, DEFAULT_TENANT_ID);
            const fullName = String(localUser.full_name || localUser.username);
            const token = signJwtToken(
              {
                userId: String(localUser.id),
                username: String(localUser.username),
                fullName,
                email: `${localUser.username}@${tenantBranding.slug}.isp`,
                role,
                tenant_id: tenantBranding.id,
                tenantId: tenantBranding.id,
                tenantSlug: tenantBranding.slug,
                tenantRole: isMaster ? 'SUPER_ADMIN' : undefined,
              },
              24 * 60 * 60
            );
            return res.json({
              success: true,
              source: 'local_db',
              token,
              tenant: tenantBranding,
              user: {
                id: String(localUser.id),
                username: String(localUser.username),
                fullName,
                displayName: fullName,
                phone: String(localUser.phone || '+92 300 0000000'),
                role,
                tenant_id: tenantBranding.id,
                tenant_role: null,
                isActive: true,
                createdAt: new Date().toISOString(),
              },
            });
          }
        }
      }

      return res.status(401).json({
        success: false,
        errorCode: 'INVALID_CREDENTIALS',
        error: 'Invalid credentials. Please verify your Login ID and password.',
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        errorCode: 'SERVER_ERROR',
        error: err?.message || 'Login verification failed.',
      });
    }
  };

  app.post('/api/auth/login', handleMultiTenantLogin);
  app.post('/api/tenant-auth/login', handleMultiTenantLogin);

  // 2. Super Admin: Onboard New ISP Tenant + Hashed Owner Account in `tenant_users`
  app.post('/api/super-admin/tenants/onboard', async (req: Request, res: Response) => {
    try {
      const auth = await resolveAuthenticatedActor(req, sb);
      if (!auth.ok) {
        return res.status(auth.status).json({ success: false, error: auth.error });
      }
      if (!auth.actor.isSuperAdmin) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Only Super Admin can onboard new ISP tenants.',
        });
      }

      const body = req.body || {};
      const slug = sanitizeSlug(body.id || body.slug || body.company_name);
      if (!slug) {
        return res.status(400).json({
          success: false,
          error: 'Invalid Tenant Slug. Use 2–49 lowercase letters, numbers, and hyphens.',
        });
      }
      const companyName = String(body.company_name || '').trim().slice(0, 120);
      if (!companyName) {
        return res.status(400).json({ success: false, error: 'Company Name is required.' });
      }
      const ownerUsername = sanitizeUsername(body.owner_username || body.admin_username);
      if (!ownerUsername) {
        return res.status(400).json({
          success: false,
          error:
            'Valid Owner Username / Login ID is required (3–80 chars: letters, numbers, ., _, -, or @).',
        });
      }

      const rawPassword = String(body.owner_password || body.admin_password || '').trim();
      const plainPassword = rawPassword || generateServerStrongPassword(12);
      if (plainPassword.length < 8) {
        return res.status(400).json({
          success: false,
          error: 'Initial Owner Password must be at least 8 characters.',
        });
      }

      const ownerFullName =
        String(body.owner_name || body.admin_full_name || '').trim().slice(0, 120) ||
        `${companyName} Owner`;
      const helplinePhone = String(body.helpline_phone || '+92 ').trim().slice(0, 40);
      const tagline =
        String(body.tagline || '').trim().slice(0, 160) ||
        'Carrier-Grade ISP Operations & MikroTik Automation';
      const logoUrl = sanitizeSafeLogoUrl(body.logo_url);
      const planName = String(body.plan_name || 'STARTER').trim().toUpperCase().slice(0, 40);
      const maxSubscribers = Math.max(1, Math.min(999999, Number(body.max_subscribers || 250)));
      const monthlySaasFee = Math.max(0, Number(body.monthly_saas_fee || 0));

      const defaultExpiryYmd = addOneCalendarMonth(new Date());
      const expiryIso = body.expiry_date
        ? new Date(
            String(body.expiry_date).length === 10
              ? `${body.expiry_date}T23:59:59.000Z`
              : String(body.expiry_date)
          ).toISOString()
        : `${defaultExpiryYmd}T14:00:00+05:00`;

      // Check username uniqueness in tenant_users before creating tenant
      const { data: existingTu, error: existingTuErr } = await sb
        .from('tenant_users')
        .select('id, username')
        .ilike('username', ownerUsername)
        .maybeSingle();

      if (existingTuErr && isMissingTenantUsersTable(existingTuErr)) {
        return res.status(400).json({
          success: false,
          tableMissing: true,
          error:
            'Supabase table `public.tenant_users` does not exist yet. Run the SQL Schema migration in Supabase SQL Editor first.',
        });
      }
      if (existingTu) {
        return res.status(409).json({
          success: false,
          error: `Owner login ID "${ownerUsername}" is already in use. Choose a unique login ID (e.g. owner@${slug}).`,
        });
      }

      const { data: existingTenant } = await sb
        .from('tenants')
        .select('id')
        .eq('id', slug)
        .maybeSingle();
      if (existingTenant) {
        return res.status(409).json({
          success: false,
          error: `Tenant slug "${slug}" already exists.`,
        });
      }

      const nowIso = new Date().toISOString();
      const { data: createdTenant, error: tenantErr } = await sb
        .from('tenants')
        .insert([
          {
            id: slug,
            company_name: companyName,
            owner_name: ownerFullName,
            tagline,
            logo_url: logoUrl,
            helpline_phone: helplinePhone,
            plan_name: planName,
            max_subscribers: maxSubscribers,
            monthly_saas_fee: monthlySaasFee,
            subscription_status: 'ACTIVE',
            expiry_date: expiryIso,
            created_at: nowIso,
            updated_at: nowIso,
          },
        ])
        .select('*')
        .single();

      if (tenantErr || !createdTenant) {
        return res.status(400).json({
          success: false,
          error: tenantErr?.message || 'Failed to create ISP tenant record.',
        });
      }

      // Hash Owner password securely on the backend (scrypt salted hash — never plain text)
      const passwordHash = hashTenantPassword(plainPassword);
      const { data: createdOwner, error: ownerErr } = await sb
        .from('tenant_users')
        .insert([
          {
            tenant_id: slug,
            full_name: ownerFullName,
            username: ownerUsername,
            password_hash: passwordHash,
            role: 'OWNER',
            phone: helplinePhone,
            is_active: true,
            created_at: nowIso,
          },
        ])
        .select(SAFE_TENANT_USER_SELECT)
        .single();

      if (ownerErr || !createdOwner) {
        // Roll back created tenant to avoid orphaned tenant without owner
        await sb.from('tenants').delete().eq('id', slug).then(() => {}, () => {});
        return res.status(400).json({
          success: false,
          error: ownerErr?.message || 'Failed to create hashed Owner credentials in tenant_users.',
        });
      }

      return res.status(201).json({
        success: true,
        tenant: createdTenant,
        owner: createdOwner,
        credentials: {
          companyName,
          tenantId: slug,
          fullName: ownerFullName,
          username: ownerUsername,
          password: plainPassword, // One-time return for immediate WhatsApp handoff
          role: 'OWNER' as TenantStaffRole,
          phone: helplinePhone,
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Unexpected error while onboarding ISP tenant.',
      });
    }
  });

  // 3. Super Admin: Reset ISP Owner Password (auto-generates strong password if omitted)
  app.post(
    '/api/super-admin/tenants/:tenantId/reset-owner-password',
    async (req: Request, res: Response) => {
      try {
        const auth = await resolveAuthenticatedActor(req, sb);
        if (!auth.ok) {
          return res.status(auth.status).json({ success: false, error: auth.error });
        }
        if (!auth.actor.isSuperAdmin) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: Only Super Admin can reset an ISP Owner password.',
          });
        }

        const targetTenantId = sanitizeSlug(req.params.tenantId);
        if (!targetTenantId) {
          return res.status(400).json({ success: false, error: 'Invalid tenantId parameter.' });
        }

        const { data: tenantRow, error: tenantErr } = await sb
          .from('tenants')
          .select('*')
          .eq('id', targetTenantId)
          .maybeSingle();

        if (tenantErr || !tenantRow) {
          return res.status(404).json({
            success: false,
            error: `ISP tenant "@${targetTenantId}" not found.`,
          });
        }

        const requestedPass = String(req.body?.new_password || '').trim();
        const nextPassword = requestedPass || generateServerStrongPassword(12);
        if (nextPassword.length < 8) {
          return res.status(400).json({
            success: false,
            error: 'New password must be at least 8 characters.',
          });
        }

        const newHash = hashTenantPassword(nextPassword);

        // Find existing OWNER row in tenant_users for this tenant
        const { data: existingOwners, error: findErr } = await sb
          .from('tenant_users')
          .select(SAFE_TENANT_USER_SELECT)
          .eq('tenant_id', targetTenantId)
          .eq('role', 'OWNER')
          .order('created_at', { ascending: true })
          .limit(1);

        if (findErr && isMissingTenantUsersTable(findErr)) {
          return res.status(400).json({
            success: false,
            tableMissing: true,
            error:
              'Supabase table `public.tenant_users` does not exist yet. Run the SQL Schema migration first.',
          });
        }

        let ownerRow = Array.isArray(existingOwners) ? existingOwners[0] : null;

        if (ownerRow) {
          const { data: updated, error: updErr } = await sb
            .from('tenant_users')
            .update({ password_hash: newHash, is_active: true })
            .eq('id', ownerRow.id)
            .eq('tenant_id', targetTenantId)
            .select(SAFE_TENANT_USER_SELECT)
            .single();

          if (updErr || !updated) {
            return res.status(400).json({
              success: false,
              error: updErr?.message || 'Failed to update Owner password hash.',
            });
          }
          ownerRow = updated;
        } else {
          // Tenant existed prior to tenant_users migration — provision its OWNER row cleanly
          const fallbackUsername =
            sanitizeUsername(req.body?.owner_username) ||
            sanitizeUsername(`owner@${targetTenantId}`) ||
            `owner_${targetTenantId.replace(/-/g, '_')}`;
          const { data: inserted, error: insErr } = await sb
            .from('tenant_users')
            .insert([
              {
                tenant_id: targetTenantId,
                full_name: String(tenantRow.owner_name || `${tenantRow.company_name} Owner`).trim(),
                username: fallbackUsername,
                password_hash: newHash,
                role: 'OWNER',
                phone: tenantRow.helpline_phone || null,
                is_active: true,
                created_at: new Date().toISOString(),
              },
            ])
            .select(SAFE_TENANT_USER_SELECT)
            .single();

          if (insErr || !inserted) {
            return res.status(400).json({
              success: false,
              error:
                insErr?.message ||
                'Failed to provision OWNER credential record in tenant_users.',
            });
          }
          ownerRow = inserted;
        }

        return res.json({
          success: true,
          owner: ownerRow,
          credentials: {
            companyName: String(tenantRow.company_name || targetTenantId),
            tenantId: targetTenantId,
            fullName: String(ownerRow.full_name || tenantRow.owner_name || 'ISP Owner'),
            username: String(ownerRow.username),
            password: nextPassword,
            role: 'OWNER' as TenantStaffRole,
            phone: String(ownerRow.phone || tenantRow.helpline_phone || ''),
          },
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          error: err?.message || 'Failed to reset ISP Owner password.',
        });
      }
    }
  );

  // 4. Tenant-Scoped: List Staff & Owner Accounts (`tenant_users`)
  app.get('/api/tenant-users', async (req: Request, res: Response) => {
    try {
      const auth = await resolveAuthenticatedActor(req, sb);
      if (!auth.ok) {
        return res.status(auth.status).json({ success: false, error: auth.error });
      }
      if (!auth.actor.canManageTeam) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Only ISP Owner or Manager can access Team & Logins.',
        });
      }

      const scopedTenantId = resolveEffectiveTenantScope(req, auth.actor);
      const { data, error } = await sb
        .from('tenant_users')
        .select(SAFE_TENANT_USER_SELECT)
        .eq('tenant_id', scopedTenantId)
        .order('created_at', { ascending: true });

      if (error) {
        if (isMissingTenantUsersTable(error)) {
          return res.json({
            success: true,
            users: [],
            tenantId: scopedTenantId,
            tableMissing: true,
          });
        }
        return res.status(400).json({ success: false, error: error.message });
      }

      return res.json({
        success: true,
        tenantId: scopedTenantId,
        users: data || [],
        tableMissing: false,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to load team accounts.',
      });
    }
  });

  // 5. Tenant-Scoped: Create Staff Account (`MANAGER`, `BILLING_AGENT`, `FIELD_TECH`, or `OWNER` by Owner/SuperAdmin)
  app.post('/api/tenant-users', async (req: Request, res: Response) => {
    try {
      const auth = await resolveAuthenticatedActor(req, sb);
      if (!auth.ok) {
        return res.status(auth.status).json({ success: false, error: auth.error });
      }
      if (!auth.actor.canManageTeam) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Only ISP Owner or Manager can create staff accounts.',
        });
      }

      const scopedTenantId = resolveEffectiveTenantScope(req, auth.actor);
      const body = req.body || {};

      const fullName = String(body.full_name || '').trim().slice(0, 120);
      if (!fullName) {
        return res.status(400).json({ success: false, error: 'Full Name is required.' });
      }

      const username = sanitizeUsername(body.username);
      if (!username) {
        return res.status(400).json({
          success: false,
          error:
            'Username must be 3–80 characters using lowercase letters, numbers, dots, underscores, hyphens, or @ (e.g. ali@almadina).',
        });
      }

      const rawRole = String(body.role || 'FIELD_TECH').trim().toUpperCase() as TenantStaffRole;
      if (!VALID_TENANT_ROLES.has(rawRole)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid role. Allowed roles: OWNER, MANAGER, BILLING_AGENT, FIELD_TECH.',
        });
      }

      // Prevent MANAGER from escalating privilege to OWNER
      if (rawRole === 'OWNER' && !auth.actor.isOwnerLevel) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Only an ISP Owner or Super Admin can create OWNER accounts.',
        });
      }

      const rawPassword = String(body.password || '').trim();
      const plainPassword = rawPassword || generateServerStrongPassword(12);
      if (plainPassword.length < 8) {
        return res.status(400).json({
          success: false,
          error: 'Password must be at least 8 characters.',
        });
      }

      const phone = String(body.phone || '').trim().slice(0, 40) || null;

      // Ensure unique login ID
      const { data: existing, error: checkErr } = await sb
        .from('tenant_users')
        .select('id')
        .ilike('username', username)
        .maybeSingle();

      if (checkErr && isMissingTenantUsersTable(checkErr)) {
        return res.status(400).json({
          success: false,
          tableMissing: true,
          error: 'Table `public.tenant_users` does not exist yet. Run the SQL migration first.',
        });
      }
      if (existing) {
        return res.status(409).json({
          success: false,
          error: `Username "${username}" is already registered. Try "${username.split('@')[0]}@${scopedTenantId}".`,
        });
      }

      const passwordHash = hashTenantPassword(plainPassword);
      const { data: created, error: insertErr } = await sb
        .from('tenant_users')
        .insert([
          {
            tenant_id: scopedTenantId,
            full_name: fullName,
            username,
            password_hash: passwordHash,
            role: rawRole,
            phone,
            is_active: true,
            created_at: new Date().toISOString(),
          },
        ])
        .select(SAFE_TENANT_USER_SELECT)
        .single();

      if (insertErr || !created) {
        return res.status(400).json({
          success: false,
          error: insertErr?.message || 'Failed to create staff account.',
        });
      }

      const { data: tenantRow } = await sb
        .from('tenants')
        .select('company_name')
        .eq('id', scopedTenantId)
        .maybeSingle()
        .then((r) => r, () => ({ data: null }));

      return res.status(201).json({
        success: true,
        user: created,
        credentials: {
          companyName: String(tenantRow?.company_name || scopedTenantId),
          tenantId: scopedTenantId,
          fullName: created.full_name,
          username: created.username,
          password: plainPassword,
          role: created.role as TenantStaffRole,
          phone: created.phone || '',
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Unexpected error creating staff user.',
      });
    }
  });

  // 6. Tenant-Scoped: Update Staff Role / Profile / Active Toggle
  app.patch('/api/tenant-users/:id', async (req: Request, res: Response) => {
    try {
      const auth = await resolveAuthenticatedActor(req, sb);
      if (!auth.ok) {
        return res.status(auth.status).json({ success: false, error: auth.error });
      }
      if (!auth.actor.canManageTeam) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Only ISP Owner or Manager can update team accounts.',
        });
      }

      const targetId = String(req.params.id || '').trim();
      if (!targetId) {
        return res.status(400).json({ success: false, error: 'Missing user ID.' });
      }

      const scopedTenantId = resolveEffectiveTenantScope(req, auth.actor);

      // Strictly scope lookup by BOTH id AND tenant_id (prevents cross-tenant IDOR)
      const { data: existing, error: fetchErr } = await sb
        .from('tenant_users')
        .select(SAFE_TENANT_USER_SELECT)
        .eq('id', targetId)
        .eq('tenant_id', scopedTenantId)
        .maybeSingle();

      if (fetchErr || !existing) {
        return res.status(404).json({
          success: false,
          error: 'Staff account not found in your ISP organization.',
        });
      }

      // Prevent MANAGER from modifying an OWNER account
      if (String(existing.role).toUpperCase() === 'OWNER' && !auth.actor.isOwnerLevel) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Managers cannot modify or disable an ISP Owner account.',
        });
      }

      const body = req.body || {};
      const patch: Record<string, any> = {};

      if (typeof body.full_name === 'string' && body.full_name.trim()) {
        patch.full_name = body.full_name.trim().slice(0, 120);
      }
      if (typeof body.phone === 'string') {
        patch.phone = body.phone.trim().slice(0, 40) || null;
      }
      if (typeof body.is_active === 'boolean') {
        if (body.is_active === false && String(existing.id) === String(auth.actor.userId)) {
          return res.status(400).json({
            success: false,
            error: 'You cannot disable your own active login account.',
          });
        }
        patch.is_active = body.is_active;
      }
      if (typeof body.role === 'string' && body.role.trim()) {
        const nextRole = body.role.trim().toUpperCase() as TenantStaffRole;
        if (!VALID_TENANT_ROLES.has(nextRole)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid role. Allowed roles: OWNER, MANAGER, BILLING_AGENT, FIELD_TECH.',
          });
        }
        if (nextRole === 'OWNER' && !auth.actor.isOwnerLevel) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: Only ISP Owner or Super Admin can assign OWNER role.',
          });
        }
        patch.role = nextRole;
      }

      if (Object.keys(patch).length === 0) {
        return res.json({ success: true, user: existing });
      }

      const { data: updated, error: updErr } = await sb
        .from('tenant_users')
        .update(patch)
        .eq('id', targetId)
        .eq('tenant_id', scopedTenantId)
        .select(SAFE_TENANT_USER_SELECT)
        .single();

      if (updErr || !updated) {
        return res.status(400).json({
          success: false,
          error: updErr?.message || 'Failed to update staff account.',
        });
      }

      return res.json({ success: true, user: updated });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to update staff account.',
      });
    }
  });

  // 7. Tenant-Scoped: Reset Staff Password (hashes with scrypt on server)
  app.post('/api/tenant-users/:id/reset-password', async (req: Request, res: Response) => {
    try {
      const auth = await resolveAuthenticatedActor(req, sb);
      if (!auth.ok) {
        return res.status(auth.status).json({ success: false, error: auth.error });
      }
      if (!auth.actor.canManageTeam) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Only ISP Owner or Manager can reset staff passwords.',
        });
      }

      const targetId = String(req.params.id || '').trim();
      const scopedTenantId = resolveEffectiveTenantScope(req, auth.actor);

      // Strictly enforce tenant_id isolation
      const { data: existing, error: fetchErr } = await sb
        .from('tenant_users')
        .select(SAFE_TENANT_USER_SELECT)
        .eq('id', targetId)
        .eq('tenant_id', scopedTenantId)
        .maybeSingle();

      if (fetchErr || !existing) {
        return res.status(404).json({
          success: false,
          error: 'Staff account not found in your ISP organization.',
        });
      }

      if (String(existing.role).toUpperCase() === 'OWNER' && !auth.actor.isOwnerLevel) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Managers cannot reset an ISP Owner password.',
        });
      }

      const requestedPass = String(req.body?.new_password || '').trim();
      const plainPassword = requestedPass || generateServerStrongPassword(12);
      if (plainPassword.length < 8) {
        return res.status(400).json({
          success: false,
          error: 'New password must be at least 8 characters.',
        });
      }

      const newHash = hashTenantPassword(plainPassword);
      const { data: updated, error: updErr } = await sb
        .from('tenant_users')
        .update({ password_hash: newHash })
        .eq('id', targetId)
        .eq('tenant_id', scopedTenantId)
        .select(SAFE_TENANT_USER_SELECT)
        .single();

      if (updErr || !updated) {
        return res.status(400).json({
          success: false,
          error: updErr?.message || 'Failed to update staff password hash.',
        });
      }

      const { data: tenantRow } = await sb
        .from('tenants')
        .select('company_name')
        .eq('id', scopedTenantId)
        .maybeSingle()
        .then((r) => r, () => ({ data: null }));

      return res.json({
        success: true,
        user: updated,
        credentials: {
          companyName: String(tenantRow?.company_name || scopedTenantId),
          tenantId: scopedTenantId,
          fullName: updated.full_name,
          username: updated.username,
          password: plainPassword,
          role: updated.role as TenantStaffRole,
          phone: updated.phone || '',
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to reset staff password.',
      });
    }
  });
}
