import {
  lookupPackageTariffPrice,
  DEFAULT_PACKAGE_TARIFFS,
  extractPriceFromPackageLabel,
  getCachedPackageTariffs,
  loadConfiguredPackageTariffsFromSupabase,
} from './packageTariffs';
import { getActiveTenantId } from './tenantContext';
import { fetchLiveMikrotikProfilesAndSecrets } from './billingAndNetwork';
import { safeMikrotikFetch } from '../services/mikrotikRestClient';
import type { RouterAuthInfo } from '../services/apiClient';

/**
 * Single-Source-of-Truth helpers for adopting exact MikroTik RouterOS PPPoE profiles
 * (e.g. "8 MB - Local", "6 MB - Local", "10 MB - TW") and preserving ORIG_PKG:<profile>
 * inside MikroTik secret comments without ever guessing or hardcoding package names.
 */

export function isExpiryOrBlockedProfile(
  profileName?: string | null,
  expiryProfileName?: string | null
): boolean {
  const clean = String(profileName || '').trim().toLowerCase();
  if (!clean) return true;
  const expiryLow = String(expiryProfileName || '').trim().toLowerCase();
  if (expiryLow && clean === expiryLow) return true;
  return (
    clean === 'expire' ||
    clean === 'expired' ||
    clean === 'expired-16-pool' ||
    clean === 'walled-garden' ||
    clean === 'walled_garden' ||
    clean.includes('expire') ||
    clean.includes('16-pool') ||
    clean.includes('16.16') ||
    clean.includes('walled')
  );
}

/**
 * Extracts `ORIG_PKG:<exact_profile>` from a MikroTik `/ppp/secret` comment string,
 * preserving spaces, hyphens, and casing (e.g. `ORIG_PKG:8 MB - Local` -> `8 MB - Local`).
 */
export function extractOrigPkgFromComment(
  comment?: string | null,
  expiryProfileName?: string | null
): string | null {
  const raw = String(comment || '').trim();
  if (!raw) return null;
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const obj = JSON.parse(raw);
      const cand = String(obj?.origPkg || obj?.plan || '').trim();
      if (cand && !isExpiryOrBlockedProfile(cand, expiryProfileName)) {
        return cand;
      }
    } catch {
      // fall through
    }
  }
  const match = raw.match(/ORIG_PKG:\s*([^|\r\n;]+)/i);
  if (!match || !match[1]) return null;
  const extracted = match[1].trim();
  if (!extracted || isExpiryOrBlockedProfile(extracted, expiryProfileName)) {
    return null;
  }
  return extracted;
}

/**
 * Extracts `EXPIRY:YYYY-MM-DD` (or JSON `expires` / `expiryDate`) from a MikroTik secret comment.
 */
export function extractExpiryFromComment(comment?: string | null): string | null {
  const raw = String(comment || '').trim();
  if (!raw) return null;
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const obj = JSON.parse(raw);
      const val = String(obj?.expires || obj?.expiryDate || '').trim();
      if (/^\d{4}-\d{2}-\d{2}/.test(val)) return val.slice(0, 10);
    } catch {
      // fall through
    }
  }
  const match = raw.match(/EXPIRY:\s*(\d{4}-\d{2}-\d{2})/i);
  return match?.[1] ? match[1] : null;
}

/**
 * Writes or updates `ORIG_PKG:<exact_profile>` inside a MikroTik `/ppp/secret` comment,
 * preserving any existing customer notes before or after it.
 */
export function upsertOrigPkgComment(
  existingComment: string | undefined | null,
  exactProfile: string
): string {
  const cleanProfile = String(exactProfile || '').trim();
  const base = String(existingComment || '').trim();
  if (!cleanProfile) return base;

  if (base.startsWith('{') && base.endsWith('}')) {
    try {
      const obj = JSON.parse(base);
      if (obj && typeof obj === 'object') {
        obj.plan = cleanProfile;
        return JSON.stringify(obj);
      }
    } catch {
      // fall through
    }
  }

  const tag = `ORIG_PKG:${cleanProfile}`;
  if (/ORIG_PKG:\s*[^|\r\n;]+/i.test(base)) {
    return base.replace(/ORIG_PKG:\s*[^|\r\n;]+/i, tag).trim();
  }
  return base ? `${base} | ${tag}` : tag;
}

/**
 * Writes or updates `EXPIRY:YYYY-MM-DD` (and JSON `expires`) inside a MikroTik `/ppp/secret` comment,
 * preserving existing customer notes and `ORIG_PKG:` metadata.
 */
export function upsertExpiryComment(
  existingComment: string | undefined | null,
  expiryYmd?: string | null
): string {
  const cleanExp = String(expiryYmd || '').trim().slice(0, 10);
  const base = String(existingComment || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanExp)) return base;

  if (base.startsWith('{') && base.endsWith('}')) {
    try {
      const obj = JSON.parse(base);
      if (obj && typeof obj === 'object') {
        obj.expires = cleanExp;
        return JSON.stringify(obj);
      }
    } catch {
      // fall through
    }
  }

  const tag = `EXPIRY:${cleanExp}`;
  if (/EXPIRY:\s*\d{4}-\d{2}-\d{2}/i.test(base)) {
    return base.replace(/EXPIRY:\s*\d{4}-\d{2}-\d{2}/i, tag).trim();
  }
  return base ? `${base} | ${tag}` : tag;
}

/**
 * Atomically updates both `ORIG_PKG:<exact_profile>` and `EXPIRY:YYYY-MM-DD` inside a MikroTik
 * `/ppp/secret` comment so MikroTik RouterOS mirrors Supabase expiry and active package state.
 */
export function upsertOrigPkgAndExpiryComment(
  existingComment: string | undefined | null,
  params: { profileName?: string | null; expiryYmd?: string | null }
): string | undefined {
  let next = String(existingComment || '').trim();
  const cleanProfile = String(params.profileName || '').trim();
  const cleanExp = String(params.expiryYmd || '').trim().slice(0, 10);
  if (cleanProfile) {
    next = upsertOrigPkgComment(next, cleanProfile);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(cleanExp)) {
    next = upsertExpiryComment(next, cleanExp);
  }
  return next || undefined;
}

/**
 * Matches a candidate profile string against live RouterOS `/ppp/profile` names so exact
 * RouterOS casing & spacing (e.g. "8 MB - Local") is preserved when available.
 */
export function matchExactMikrotikProfileName(
  candidate?: string | null,
  mikrotikProfiles: string[] = [],
  expiryProfileName?: string | null
): string | null {
  const clean = String(candidate || '').trim();
  if (!clean) return null;
  if (
    clean.toLowerCase() === 'fiber broadband' ||
    clean.toLowerCase() === 'standard' ||
    isExpiryOrBlockedProfile(clean, expiryProfileName)
  ) {
    return null;
  }

  const validRouterProfiles = mikrotikProfiles
    .map((p) => String(p || '').trim())
    .filter((p) => p && !isExpiryOrBlockedProfile(p, expiryProfileName));

  if (validRouterProfiles.length === 0) {
    return clean;
  }

  // 1. Exact match
  const exact = validRouterProfiles.find((p) => p === clean);
  if (exact) return exact;

  // 2. Case-insensitive exact match
  const cleanLower = clean.toLowerCase();
  const ci = validRouterProfiles.find((p) => p.toLowerCase() === cleanLower);
  if (ci) return ci;

  // 3. Normalized alphanumeric match (e.g. "8mb" / "8mb-local" -> "8 MB - Local")
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const cleanNorm = norm(clean);
  if (cleanNorm) {
    const normMatch = validRouterProfiles.find((p) => norm(p) === cleanNorm);
    if (normMatch) return normMatch;
  }

  // 4. Speed-digit match only when candidate looks like a generic speed label (e.g. "8Mbps" or "8 MB")
  const digits = clean.match(/\d+/)?.[0];
  if (digits) {
    const digitMatches = validRouterProfiles.filter((p) => {
      const m = p.match(/\d+/)?.[0];
      return m === digits;
    });
    if (digitMatches.length === 1) {
      return digitMatches[0];
    }
    if (digitMatches.length > 1) {
      // Prefer "- Local" or exact prefix match if multiple profiles share speed digits
      const localMatch = digitMatches.find((p) => p.toLowerCase().includes('local'));
      if (localMatch) return localMatch;
      return digitMatches[0];
    }
  }

  // Preserve original string rather than discarding an unknown valid profile
  return clean;
}

/**
 * Resolves the authoritative exact MikroTik PPPoE profile for a subscriber in strict priority:
 * 1. Live MikroTik secret's active non-expiry profile
 * 2. `ORIG_PKG:<exact_profile>` tag stored in the live MikroTik secret's `comment`
 * 3. `original_package_profile`, `package_name`, `package_profile_name`, or `package_speed` in Supabase
 * 4. Optional fallback to a valid live MikroTik profile (never hardcoding "20Mbps")
 */
export function resolveExactSubscriberProfile(params: {
  liveSecret?: Record<string, any> | null;
  subscriber?: {
    assigned_package_profile?: string | null;
    original_package_profile?: string | null;
    package_name?: string | null;
    package_profile_name?: string | null;
    package_speed?: string | null;
  } | null;
  mikrotikProfiles?: string[];
  expiryProfileName?: string | null;
}): string {
  const { liveSecret, subscriber, mikrotikProfiles = [], expiryProfileName } = params;

  // 1. Live non-expiry MikroTik secret profile (Single Source of Truth)
  const secretProfile = String(liveSecret?.profile || '').trim();
  if (secretProfile && !isExpiryOrBlockedProfile(secretProfile, expiryProfileName)) {
    return (
      matchExactMikrotikProfileName(secretProfile, mikrotikProfiles, expiryProfileName) ||
      secretProfile
    );
  }

  // 2. ORIG_PKG:<exact_profile> inside MikroTik secret comment
  const origFromComment = extractOrigPkgFromComment(liveSecret?.comment, expiryProfileName);
  if (origFromComment) {
    return (
      matchExactMikrotikProfileName(origFromComment, mikrotikProfiles, expiryProfileName) ||
      origFromComment
    );
  }

  // 3. Supabase subscriber backup/package fields
  const dbCandidates = [
    subscriber?.assigned_package_profile,
    subscriber?.original_package_profile,
    subscriber?.package_name,
    subscriber?.package_profile_name,
    subscriber?.package_speed,
  ];
  for (const cand of dbCandidates) {
    const matched = matchExactMikrotikProfileName(cand, mikrotikProfiles, expiryProfileName);
    if (matched) return matched;
  }

  // 4. Last-resort safe fallback from real MikroTik profiles (prefer 'default' or first real profile)
  const validProfiles = mikrotikProfiles
    .map((p) => String(p || '').trim())
    .filter((p) => p && !isExpiryOrBlockedProfile(p, expiryProfileName));
  if (validProfiles.length > 0) {
    const defaultProf = validProfiles.find((p) => p.toLowerCase() === 'default');
    if (defaultProf) return defaultProf;
    const nonBuiltin = validProfiles.find((p) => !p.toLowerCase().startsWith('default'));
    return nonBuiltin || validProfiles[0];
  }

  return 'default';
}

export interface LiveMikrotikPlanOption {
  profileName: string;
  rateLimit?: string;
  pricePkr: number;
  tariffSource: 'profilePriceMap' | 'package' | 'subscriber' | 'rate_fallback';
  isAssignedFallback?: boolean;
}

const DUMMY_PLAN_NAMES = new Set([
  '20 mbps home starter',
  '50 mbps turbo gamer',
  '100 mbps ultra stream',
  '300 mbps enterprise lease',
  'walled garden restricted (512kbps)',
  'standard-broadband',
  'fiber broadband',
  'standard',
  '50m_turbo_profile',
  '100m_gigafiber_profile',
  '25m_starter_profile',
  '200m_ultra_corporate',
  '20m_home_profile',
  '100m_ultra_profile',
  '300m_enterprise_profile',
  'walled_garden_pool',
  '5m_home',
  '10m_standard',
  '20m_ultra',
  '50m_gaming',
  '100m_enterprise',
]);

const DUMMY_PACKAGE_IDS = new Set(['pkg-1', 'pkg-2', 'pkg-3', 'pkg-4', 'pkg-wg']);

export function isDummyPackageNameOrId(name?: string | null, id?: string | null): boolean {
  const cleanName = String(name || '').trim().toLowerCase();
  const cleanId = String(id || '').trim().toLowerCase();
  if (cleanId && DUMMY_PACKAGE_IDS.has(cleanId)) return true;
  if (cleanName && DUMMY_PLAN_NAMES.has(cleanName)) return true;
  return false;
}

export function isInternalSystemMikrotikProfile(
  profileName?: string | null,
  expiryProfileName?: string | null
): boolean {
  const clean = String(profileName || '').trim().toLowerCase();
  if (!clean) return true;
  if (clean === 'default' || clean === 'default-encryption') return true;
  return isExpiryOrBlockedProfile(profileName, expiryProfileName);
}

/**
 * Resolves configured monthly PKR tariff for a MikroTik PPPoE profile name
 * from profilePriceMap, non-dummy packages table, subscriber monthly_fee, or speed fallback.
 */
export function resolvePkrTariffForProfile(
  profileName?: string | null,
  options?: {
    profilePriceMap?: Record<string, number>;
    packages?: Array<{
      id?: string;
      name?: string;
      mikrotikProfile?: string;
      priceMonthly?: number;
    }>;
    portalClients?: Array<{
      original_package_profile?: string | null;
      package_name?: string | null;
      package_profile_name?: string | null;
      package_speed?: string | null;
      monthly_fee?: number | null;
    }>;
  }
): {
  pricePkr: number;
  tariffSource: 'profilePriceMap' | 'package' | 'subscriber' | 'rate_fallback';
} {
  const clean = String(profileName || '').trim();
  const cleanLow = clean.toLowerCase();
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const cleanNorm = norm(clean);

  const matchInTariffMap = (map: Record<string, number>): number | null => {
    if (!clean) return null;
    if (map[clean] && Number(map[clean]) > 0) {
      return Math.round(Number(map[clean]));
    }
    const ci = Object.entries(map).find(
      ([k, v]) => k.trim().toLowerCase() === cleanLow && Number(v) > 0
    );
    if (ci) return Math.round(Number(ci[1]));
    if (cleanNorm) {
      const nm = Object.entries(map).find(
        ([k, v]) => norm(k) === cleanNorm && Number(v) > 0
      );
      if (nm) return Math.round(Number(nm[1]));
    }
    return null;
  };

  // 1. Explicit profilePriceMap from Package & Tariff Config (Supabase system_settings / package_tariffs)
  const priceMap = options?.profilePriceMap || {};
  const directHit = matchInTariffMap(priceMap);
  if (directHit && directHit > 0) {
    return { pricePkr: directHit, tariffSource: 'profilePriceMap' };
  }

  // 1b. Cached Supabase configured tariffs (excluding untouched defaults)
  const cachedAll = getCachedPackageTariffs();
  const cachedCustom: Record<string, number> = {};
  for (const [k, v] of Object.entries(cachedAll)) {
    if (
      !Object.prototype.hasOwnProperty.call(DEFAULT_PACKAGE_TARIFFS, k) ||
      DEFAULT_PACKAGE_TARIFFS[k] !== v
    ) {
      cachedCustom[k] = v;
    }
  }
  const cachedCustomHit = matchInTariffMap(cachedCustom);
  if (cachedCustomHit && cachedCustomHit > 0) {
    return { pricePkr: cachedCustomHit, tariffSource: 'profilePriceMap' };
  }

  // 1c. Price embedded directly in profile string (e.g. "12 MB -4+8 (Rs. 3,000)")
  const embeddedPrice = extractPriceFromPackageLabel(clean);
  if (embeddedPrice && embeddedPrice > 0) {
    return { pricePkr: embeddedPrice, tariffSource: 'profilePriceMap' };
  }

  // 2. Non-dummy configured packages (ignoring $25/$45/$75/$190 dummy USD seed items)
  const validPackages = (options?.packages || []).filter(
    (p) =>
      !isDummyPackageNameOrId(p?.name, p?.id) &&
      !isDummyPackageNameOrId(p?.mikrotikProfile, p?.id) &&
      Number(p?.priceMonthly) >= 100
  );
  const pkgMatch = validPackages.find(
    (p) =>
      String(p.mikrotikProfile || '').trim().toLowerCase() === cleanLow ||
      String(p.name || '').trim().toLowerCase() === cleanLow
  );
  if (pkgMatch && Number(pkgMatch.priceMonthly) > 0) {
    return { pricePkr: Number(pkgMatch.priceMonthly), tariffSource: 'package' };
  }

  // 3. Existing subscriber fees on this exact profile
  const matchingFees = (options?.portalClients || [])
    .filter((c) => {
      const fee = Number(c?.monthly_fee);
      if (!fee || fee <= 0) return false;
      const cands = [
        c.original_package_profile,
        c.package_name,
        c.package_profile_name,
        c.package_speed,
      ];
      return cands.some((v) => String(v || '').trim().toLowerCase() === cleanLow);
    })
    .map((c) => Number(c.monthly_fee));

  if (matchingFees.length > 0) {
    // Pick most common fee on that profile
    const freq = new Map<number, number>();
    for (const f of matchingFees) freq.set(f, (freq.get(f) || 0) + 1);
    let bestFee = matchingFees[0];
    let bestCount = 0;
    for (const [f, cnt] of freq.entries()) {
      if (cnt > bestCount) {
        bestCount = cnt;
        bestFee = f;
      }
    }
    return { pricePkr: bestFee, tariffSource: 'subscriber' };
  }

  // 4. Configured / Default Package Tariff table & speed-tier fallback
  const tariffLookup = lookupPackageTariffPrice(clean, priceMap);
  return {
    pricePkr: tariffLookup.pricePkr,
    tariffSource: tariffLookup.source === 'configured' ? 'profilePriceMap' : 'rate_fallback',
  };
}

/**
 * Builds dropdown options for Package Plan strictly from live MikroTik `/ppp/profile`
 * (filtering out default, default-encryption, Expire, EXPIRED-16-POOL unless assigned to the invoice),
 * NEVER inserting hardcoded dummy USD plans.
 */
export function buildLiveMikrotikPlanOptions(params: {
  mikrotikProfiles: Array<{
    name: string;
    rateLimit?: string;
    pricePkr?: number;
    commercialRate?: number;
  } | string>;
  secrets?: Array<Record<string, any>>;
  portalClients?: Array<{
    original_package_profile?: string | null;
    package_name?: string | null;
    package_profile_name?: string | null;
    package_speed?: string | null;
    monthly_fee?: number | null;
  }>;
  expiryProfileName?: string | null;
  assignedProfileName?: string | null;
  profilePriceMap?: Record<string, number>;
  configuredTariffs?: Record<string, number>;
  packages?: Array<{
    id?: string;
    name?: string;
    mikrotikProfile?: string;
    priceMonthly?: number;
    uploadSpeedMbps?: number;
    downloadSpeedMbps?: number;
    rateLimit?: string;
  }>;
}): LiveMikrotikPlanOption[] {
  const {
    mikrotikProfiles,
    secrets = [],
    portalClients = [],
    expiryProfileName,
    assignedProfileName,
    profilePriceMap,
    configuredTariffs,
    packages,
  } = params;

  const cleanAssigned = String(assignedProfileName || '').trim();
  const cleanAssignedLow = cleanAssigned.toLowerCase();
  const seen = new Set<string>();
  const options: LiveMikrotikPlanOption[] = [];

  const mergedTariffLookup = {
    ...(profilePriceMap || {}),
    ...(configuredTariffs || {}),
  };

  const pushProfile = (
    rawName: string,
    rateLimit?: string,
    isAssignedFallback = false,
    explicitPrice?: number
  ) => {
    const trimmed = String(rawName || '').trim();
    if (!trimmed) return;
    if (isDummyPackageNameOrId(trimmed)) return;
    const low = trimmed.toLowerCase();
    const isAssigned = Boolean(cleanAssignedLow && low === cleanAssignedLow);
    if (!isAssigned && isInternalSystemMikrotikProfile(trimmed, expiryProfileName)) {
      return;
    }
    if (seen.has(low)) return;
    seen.add(low);

    const tariff =
      explicitPrice && Number(explicitPrice) > 0
        ? { pricePkr: Math.round(Number(explicitPrice)), tariffSource: 'profilePriceMap' as const }
        : resolvePkrTariffForProfile(trimmed, {
            profilePriceMap: mergedTariffLookup,
            packages,
            portalClients,
          });

    options.push({
      profileName: trimmed,
      rateLimit: rateLimit ? String(rateLimit).trim() : undefined,
      pricePkr: tariff.pricePkr,
      tariffSource: tariff.tariffSource,
      isAssignedFallback,
    });
  };

  // 1. Live MikroTik /ppp/profile list (primary source of truth)
  for (const item of mikrotikProfiles) {
    if (typeof item === 'string') {
      pushProfile(item);
    } else if (item && item.name) {
      pushProfile(item.name, item.rateLimit, false, item.pricePkr ?? item.commercialRate);
    }
  }

  // 2. If live RouterOS /ppp/profile returned nothing, adopt ONLY real non-dummy profiles
  // from active secrets, Supabase subscribers, non-dummy packages, or explicitly saved DB tariffs.
  // NEVER fall back to static DEFAULT_PACKAGE_TARIFFS keys.
  if (options.length === 0) {
    for (const sec of secrets) {
      if (sec?.profile) pushProfile(String(sec.profile));
      const fromComment = extractOrigPkgFromComment(sec?.comment, expiryProfileName);
      if (fromComment) pushProfile(fromComment);
    }
    for (const client of portalClients) {
      const cand =
        (client as any).assigned_package_profile ||
        client.original_package_profile ||
        client.package_name ||
        client.package_profile_name;
      if (cand) pushProfile(cand);
    }
    for (const pkg of packages || []) {
      if (isDummyPackageNameOrId(pkg?.name, pkg?.id) || isDummyPackageNameOrId(pkg?.mikrotikProfile, pkg?.id)) {
        continue;
      }
      const profName = String(pkg?.mikrotikProfile || pkg?.name || '').trim();
      const rateLimit =
        pkg?.rateLimit ||
        (pkg?.uploadSpeedMbps && pkg?.downloadSpeedMbps
          ? `${pkg.uploadSpeedMbps}M/${pkg.downloadSpeedMbps}M`
          : undefined);
      if (profName) {
        pushProfile(profName, rateLimit, false, pkg?.priceMonthly);
      }
    }
    if (configuredTariffs) {
      for (const [profKey, priceVal] of Object.entries(configuredTariffs)) {
        if (Number(priceVal) > 0) {
          pushProfile(profKey, undefined, false, Number(priceVal));
        }
      }
    }
    if (profilePriceMap) {
      for (const [profKey, priceVal] of Object.entries(profilePriceMap)) {
        const isUntouchedDefault =
          Object.prototype.hasOwnProperty.call(DEFAULT_PACKAGE_TARIFFS, profKey) &&
          DEFAULT_PACKAGE_TARIFFS[profKey] === Number(priceVal);
        if (!isUntouchedDefault && Number(priceVal) > 0) {
          pushProfile(profKey, undefined, false, Number(priceVal));
        }
      }
    }
  }

  // 3. Ensure an already-assigned profile (even if EXPIRED-16-POOL or legacy) is selectable & tagged
  if (cleanAssigned && !isDummyPackageNameOrId(cleanAssigned) && !seen.has(cleanAssignedLow)) {
    const isSystem = isInternalSystemMikrotikProfile(cleanAssigned, expiryProfileName);
    pushProfile(cleanAssigned, undefined, isSystem);
  }

  return options;
}

/**
 * Fetches live PPPoE Profiles / Packages from backend `/api/profiles`, live MikroTik `/ppp/profile`,
 * and explicitly configured Supabase tariffs — never returning dummy/mock package plans.
 */
export async function fetchLivePackageOptions(params?: {
  router?: RouterAuthInfo;
  assignedProfileName?: string | null;
  profilePriceMap?: Record<string, number>;
  dynamicPppProfiles?: Array<{ name: string; rateLimit?: string; 'rate-limit'?: string }>;
  packages?: Array<{
    id?: string;
    name?: string;
    mikrotikProfile?: string;
    priceMonthly?: number;
    uploadSpeedMbps?: number;
    downloadSpeedMbps?: number;
    rateLimit?: string;
  }>;
}): Promise<{
  options: LiveMikrotikPlanOption[];
  rawProfiles: Array<{ name: string; rateLimit?: string; pricePkr?: number }>;
  configuredTariffs: Record<string, number>;
  source: 'mikrotik' | 'database' | 'empty';
}> {
  const router = params?.router;
  const tenantId = getActiveTenantId();
  const routerQs = router?.id ? `?routerId=${encodeURIComponent(router.id)}` : '';

  const [apiProfilesRes, mkRes, configuredTariffs] = await Promise.all([
    fetch(`/api/profiles${routerQs}`, {
      headers: {
        'x-tenant-id': tenantId,
      },
    })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    router
      ? fetchLiveMikrotikProfilesAndSecrets(router).catch(() => ({ profiles: [], secrets: [] }))
      : safeMikrotikFetch('/api/mikrotik/ppp/profile', {}, router)
          .then(async (r) => {
            const data = r.ok ? await r.json().catch(() => []) : [];
            const arr = Array.isArray(data) ? data : Array.isArray(data?.profiles) ? data.profiles : [];
            return {
              profiles: arr.map((p: any) => ({
                name: String(p?.name || '').trim(),
                rateLimit: String(p?.['rate-limit'] || p?.rateLimit || '').trim() || undefined,
              })),
              secrets: [],
            };
          })
          .catch(() => ({ profiles: [], secrets: [] })),
    loadConfiguredPackageTariffsFromSupabase().catch(() => ({} as Record<string, number>)),
  ]);

  const combinedProfileMap = new Map<
    string,
    { name: string; rateLimit?: string; pricePkr?: number }
  >();

  const pushRaw = (name?: string, rateLimit?: string, pricePkr?: number) => {
    const clean = String(name || '').trim();
    if (!clean || isDummyPackageNameOrId(clean)) return;
    const key = clean.toLowerCase();
    const existing = combinedProfileMap.get(key);
    if (existing) {
      if (!existing.rateLimit && rateLimit) existing.rateLimit = rateLimit;
      if ((!existing.pricePkr || existing.pricePkr <= 0) && pricePkr && pricePkr > 0) {
        existing.pricePkr = pricePkr;
      }
    } else {
      combinedProfileMap.set(key, {
        name: clean,
        rateLimit: rateLimit || undefined,
        pricePkr: pricePkr && pricePkr > 0 ? pricePkr : undefined,
      });
    }
  };

  if (Array.isArray(mkRes?.profiles)) {
    for (const p of mkRes.profiles) {
      pushRaw(p?.name, p?.rateLimit);
    }
  }

  if (Array.isArray(apiProfilesRes?.profiles)) {
    for (const p of apiProfilesRes.profiles) {
      pushRaw(
        p?.profile_name || p?.name,
        p?.rate_limit || p?.rateLimit,
        Number(p?.commercial_rate ?? p?.pricePkr ?? 0)
      );
    }
  }

  if (combinedProfileMap.size === 0 && Array.isArray(params?.dynamicPppProfiles)) {
    for (const p of params.dynamicPppProfiles) {
      pushRaw(p?.name, p?.rateLimit || p?.['rate-limit']);
    }
  }

  const rawProfiles = Array.from(combinedProfileMap.values());
  const options = buildLiveMikrotikPlanOptions({
    mikrotikProfiles: rawProfiles,
    secrets: mkRes?.secrets || [],
    assignedProfileName: params?.assignedProfileName,
    profilePriceMap: params?.profilePriceMap,
    configuredTariffs,
    packages: params?.packages,
  });

  const source: 'mikrotik' | 'database' | 'empty' =
    (mkRes?.profiles?.length || 0) > 0 || apiProfilesRes?.source === 'mikrotik'
      ? 'mikrotik'
      : options.length > 0
      ? 'database'
      : 'empty';

  return {
    options,
    rawProfiles,
    configuredTariffs,
    source,
  };
}

/**
 * Resolves which MikroTik profile should be auto-preselected when opening Edit/Generate Invoice
 * for a subscriber (live secret -> ORIG_PKG comment -> invoice's package -> Supabase original_package_profile).
 */
export function resolvePreselectedInvoiceProfile(params: {
  username?: string | null;
  invoicePackage?: string | null;
  secrets?: Array<Record<string, any>>;
  subscriber?: {
    original_package_profile?: string | null;
    package_name?: string | null;
    package_profile_name?: string | null;
    package_speed?: string | null;
  } | null;
  mikrotikProfiles?: Array<{ name: string; rateLimit?: string } | string>;
  expiryProfileName?: string | null;
}): {
  selectedProfile: string;
  liveSecretProfile: string | null;
  origPkgFromComment: string | null;
} {
  const {
    username,
    invoicePackage,
    secrets = [],
    subscriber,
    mikrotikProfiles = [],
    expiryProfileName,
  } = params;

  const cleanUser = String(username || '').trim().toLowerCase();
  const profileNames = mikrotikProfiles
    .map((p) => (typeof p === 'string' ? p : p?.name || ''))
    .filter(Boolean);

  const liveSecret = cleanUser
    ? secrets.find((s) => String(s?.name || '').trim().toLowerCase() === cleanUser) || null
    : null;

  const liveSecretProfile = liveSecret?.profile ? String(liveSecret.profile).trim() : null;
  const origPkgFromComment = extractOrigPkgFromComment(liveSecret?.comment, expiryProfileName);

  // 1. Live non-expiry MikroTik secret profile
  if (
    liveSecretProfile &&
    !isInternalSystemMikrotikProfile(liveSecretProfile, expiryProfileName) &&
    !isDummyPackageNameOrId(liveSecretProfile)
  ) {
    const matched =
      matchExactMikrotikProfileName(liveSecretProfile, profileNames, expiryProfileName) ||
      liveSecretProfile;
    return { selectedProfile: matched, liveSecretProfile, origPkgFromComment };
  }

  // 2. ORIG_PKG:<exact_profile> inside live secret comment (if currently in EXPIRED-16-POOL)
  if (origPkgFromComment && !isDummyPackageNameOrId(origPkgFromComment)) {
    const matched =
      matchExactMikrotikProfileName(origPkgFromComment, profileNames, expiryProfileName) ||
      origPkgFromComment;
    return { selectedProfile: matched, liveSecretProfile, origPkgFromComment };
  }

  // 3. Stored non-dummy invoice package
  const cleanInvPkg = String(invoicePackage || '').trim();
  if (
    cleanInvPkg &&
    !isDummyPackageNameOrId(cleanInvPkg) &&
    !isInternalSystemMikrotikProfile(cleanInvPkg, expiryProfileName)
  ) {
    const matched =
      matchExactMikrotikProfileName(cleanInvPkg, profileNames, expiryProfileName) || cleanInvPkg;
    return { selectedProfile: matched, liveSecretProfile, origPkgFromComment };
  }

  // 4. Subscriber's assigned_package_profile / original_package_profile / package_name / package_profile_name / package_speed
  const dbCands = [
    (subscriber as any)?.assigned_package_profile,
    subscriber?.original_package_profile,
    subscriber?.package_name,
    subscriber?.package_profile_name,
    subscriber?.package_speed,
  ];
  for (const cand of dbCands) {
    const trimCand = String(cand || '').trim();
    if (!trimCand || isDummyPackageNameOrId(trimCand)) continue;
    if (isInternalSystemMikrotikProfile(trimCand, expiryProfileName)) continue;
    const matched =
      matchExactMikrotikProfileName(trimCand, profileNames, expiryProfileName) || trimCand;
    return { selectedProfile: matched, liveSecretProfile, origPkgFromComment };
  }

  // 5. Fallback to first available non-system MikroTik profile (or stored invoice package if it was an expiry profile)
  const firstValid = profileNames.find(
    (p) => !isInternalSystemMikrotikProfile(p, expiryProfileName) && !isDummyPackageNameOrId(p)
  );
  if (firstValid) {
    return { selectedProfile: firstValid, liveSecretProfile, origPkgFromComment };
  }

  return {
    selectedProfile:
      cleanInvPkg && !isDummyPackageNameOrId(cleanInvPkg)
        ? cleanInvPkg
        : liveSecretProfile && !isDummyPackageNameOrId(liveSecretProfile)
        ? liveSecretProfile
        : '',
    liveSecretProfile,
    origPkgFromComment,
  };
}
