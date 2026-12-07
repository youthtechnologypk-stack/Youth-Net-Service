import { supabase } from '../services/supabaseClient';

export const PACKAGE_TARIFFS_STORAGE_KEY = 'youthnet_profile_pricing';
export const PACKAGE_TARIFFS_UPDATED_EVENT = 'youthnet:package-tariffs-updated';

/**
 * Default PKR monthly tariffs pre-populated for standard Youth Net MikroTik PPPoE profiles.
 * Admins can edit/add/remove any profile rate in System Settings or MikroTik Studio,
 * and changes persist durably in Supabase `system_settings` (`config.package_tariffs`).
 */
export const DEFAULT_PACKAGE_TARIFFS: Record<string, number> = {
  '2 MB': 1000,
  '3 MB': 1200,
  '4 MB': 1500,
  '4 MB - Local': 1500,
  '4 MB - TW': 1800,
  '5 MB': 1600,
  '6 MB': 1800,
  '6 MB - Local': 1800,
  '6 MB - TW': 2000,
  '8 MB': 2000,
  '8 MB - Local': 2000,
  '8 MB - TW': 2200,
  '10 MB': 2200,
  '10 MB - Local': 2200,
  '10 MB - TW': 2500,
  '12 MB': 2500,
  '12 MB - Local': 2500,
  '15 MB': 3000,
  '15 MB - Local': 3000,
  '20 MB': 3500,
  '20 MB - Local': 3500,
  '30 MB': 4500,
  '50 MB': 6000,
  '100 MB': 9000,
};

export function sanitizePackageTariffs(
  raw?: Record<string, any> | null,
  includeDefaults: boolean = false
): Record<string, number> {
  const result: Record<string, number> = includeDefaults ? { ...DEFAULT_PACKAGE_TARIFFS } : {};
  if (!raw || typeof raw !== 'object') return result;

  for (const [k, v] of Object.entries(raw)) {
    const cleanKey = String(k || '').trim();
    const num = Math.round(Number(v));
    if (cleanKey && Number.isFinite(num) && num > 0 && num <= 1_000_000) {
      result[cleanKey] = num;
    }
  }
  return result;
}

export function getCachedPackageTariffs(): Record<string, number> {
  const merged: Record<string, number> = { ...DEFAULT_PACKAGE_TARIFFS };
  if (typeof window === 'undefined') return merged;

  try {
    const rawSettings = window.localStorage.getItem('youthnet_global_system_settings');
    if (rawSettings) {
      const parsedSettings = JSON.parse(rawSettings);
      const fromSettings = parsedSettings?.packageTariffs || parsedSettings?.package_tariffs;
      if (fromSettings && typeof fromSettings === 'object') {
        Object.assign(merged, sanitizePackageTariffs(fromSettings, false));
      }
    }
  } catch {
    // ignore corrupt cache
  }

  try {
    const raw = window.localStorage.getItem(PACKAGE_TARIFFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      Object.assign(merged, sanitizePackageTariffs(parsed, false));
    }
  } catch {
    // ignore corrupt cache
  }

  return merged;
}

export function mirrorPackageTariffsLocally(tariffs: Record<string, number>): void {
  if (typeof window === 'undefined') return;
  try {
    const clean = sanitizePackageTariffs(tariffs, false);
    window.localStorage.setItem(PACKAGE_TARIFFS_STORAGE_KEY, JSON.stringify(clean));
    window.dispatchEvent(
      new CustomEvent<Record<string, number>>(PACKAGE_TARIFFS_UPDATED_EVENT, { detail: clean })
    );
  } catch {
    // ignore storage errors
  }
}

export interface PackageTariffRow {
  profile_name: string;
  monthly_rate: number;
  volume_quota_gb?: number | null;
  updated_at?: string | null;
}

/**
 * Extracts numeric monthly rate from a `package_tariffs` table row,
 * supporting the canonical `monthly_rate` column and legacy fallbacks.
 */
export function extractTariffRowRate(row: Record<string, any>): number | null {
  const raw = row?.monthly_rate ?? row?.monthly_price ?? row?.price_pkr;
  const num = Math.round(Number(raw));
  if (Number.isFinite(num) && num > 0 && num <= 1_000_000) {
    return num;
  }
  return null;
}

/**
 * Loads authoritative Package Tariffs from Supabase:
 * 1. Starts with `DEFAULT_PACKAGE_TARIFFS` (fallback only for profiles never saved yet)
 * 2. Merges legacy `system_settings` / `app_settings` if present
 * 3. Merges ALL rows from `public.package_tariffs` (`profile_name`, `monthly_rate`, `volume_quota_gb`, `updated_at`)
 *    ON TOP so saved database rates always take highest priority.
 */
export async function loadPackageTariffsFromSupabase(): Promise<Record<string, number>> {
  const merged: Record<string, number> = { ...DEFAULT_PACKAGE_TARIFFS };
  let loadedAnyRemote = false;

  // 1. Legacy fallback stores: `system_settings` (`id = 'global'`) and `app_settings`
  try {
    const { data, error } = await supabase
      .from('system_settings')
      .select('config')
      .eq('id', 'global')
      .maybeSingle();
    if (!error && data?.config && typeof data.config === 'object') {
      const cfg = data.config as Record<string, any>;
      const remoteMap = cfg.package_tariffs || cfg.packageTariffs;
      if (remoteMap && typeof remoteMap === 'object') {
        Object.assign(merged, sanitizePackageTariffs(remoteMap, false));
        loadedAnyRemote = true;
      }
    }
  } catch {
    // ignore optional fallback
  }

  if (!loadedAnyRemote) {
    try {
      const { data, error } = await supabase
        .from('app_settings')
        .select('value')
        .eq('key', 'package_tariffs')
        .maybeSingle();
      if (!error && data?.value) {
        const parsed = typeof data.value === 'string' ? JSON.parse(data.value) : data.value;
        if (parsed && typeof parsed === 'object') {
          Object.assign(merged, sanitizePackageTariffs(parsed, false));
          loadedAnyRemote = true;
        }
      }
    } catch {
      // ignore optional fallback
    }
  }

  // 2. Authoritative Primary Table: `package_tariffs` (`profile_name`, `monthly_rate`, `volume_quota_gb`, `updated_at`)
  try {
    const { data, error } = await supabase
      .from('package_tariffs')
      .select('*');
    if (!error && Array.isArray(data)) {
      for (const row of data as Array<Record<string, any>>) {
        const name = String(row.profile_name || '').trim();
        const rate = extractTariffRowRate(row);
        if (name && rate !== null) {
          merged[name] = rate;
          loadedAnyRemote = true;
        }
      }
    }
  } catch {
    // if table query fails transiently, keep cached/default fallback
  }

  if (!loadedAnyRemote) {
    Object.assign(merged, getCachedPackageTariffs());
  }

  mirrorPackageTariffsLocally(merged);
  return merged;
}

/**
 * Loads ONLY explicitly saved Package Tariffs from Supabase (`system_settings`, `app_settings`,
 * and `package_tariffs`) WITHOUT seeding `DEFAULT_PACKAGE_TARIFFS` keys.
 * Used by package dropdowns so unconfigured dummy speed tiers never pollute live package lists.
 */
export async function loadConfiguredPackageTariffsFromSupabase(): Promise<Record<string, number>> {
  const configured: Record<string, number> = {};

  try {
    const { data, error } = await supabase
      .from('system_settings')
      .select('config')
      .eq('id', 'global')
      .maybeSingle();
    if (!error && data?.config && typeof data.config === 'object') {
      const cfg = data.config as Record<string, any>;
      const remoteMap = cfg.package_tariffs || cfg.packageTariffs;
      if (remoteMap && typeof remoteMap === 'object') {
        Object.assign(configured, sanitizePackageTariffs(remoteMap, false));
      }
    }
  } catch {
    // ignore optional table error
  }

  try {
    const { data, error } = await supabase
      .from('app_settings')
      .select('value')
      .eq('key', 'package_tariffs')
      .maybeSingle();
    if (!error && data?.value) {
      const parsed = typeof data.value === 'string' ? JSON.parse(data.value) : data.value;
      if (parsed && typeof parsed === 'object') {
        Object.assign(configured, sanitizePackageTariffs(parsed, false));
      }
    }
  } catch {
    // ignore optional table error
  }

  try {
    const { data, error } = await supabase.from('package_tariffs').select('*');
    if (!error && Array.isArray(data)) {
      for (const row of data as Array<Record<string, any>>) {
        const name = String(row.profile_name || '').trim();
        const rate = extractTariffRowRate(row);
        if (name && rate !== null) {
          configured[name] = rate;
        }
      }
    }
  } catch {
    // ignore optional table error
  }

  return configured;
}

/**
 * Directly upserts a single MikroTik PPPoE profile's monthly rate into Supabase `package_tariffs`
 * (`onConflict: 'profile_name'`). Returns explicit `{ ok: false, error }` if Supabase rejects the write.
 */
export async function upsertSinglePackageTariffToSupabase(params: {
  profileName: string;
  monthlyRate: number;
  volumeQuotaGb?: number | null;
}): Promise<{
  ok: boolean;
  error?: string;
  tariff?: PackageTariffRow;
  tariffs?: Record<string, number>;
}> {
  const cleanName = String(params.profileName || '').trim();
  const cleanRate = Math.round(Number(params.monthlyRate));
  if (!cleanName) {
    return { ok: false, error: 'Profile name is required.' };
  }
  if (!Number.isFinite(cleanRate) || cleanRate <= 0 || cleanRate > 1_000_000) {
    return { ok: false, error: 'Monthly rate must be a positive PKR amount.' };
  }

  const nowIso = new Date().toISOString();
  const payload: Record<string, any> = {
    profile_name: cleanName,
    monthly_rate: cleanRate,
    updated_at: nowIso,
  };
  if (
    params.volumeQuotaGb !== undefined &&
    params.volumeQuotaGb !== null &&
    Number.isFinite(Number(params.volumeQuotaGb))
  ) {
    payload.volume_quota_gb = Math.max(0, Math.round(Number(params.volumeQuotaGb)));
  }

  const { error: upsertErr } = await supabase
    .from('package_tariffs')
    .upsert(payload, { onConflict: 'profile_name' });

  if (upsertErr) {
    return {
      ok: false,
      error: upsertErr.message || 'Failed to save profile rate to Supabase package_tariffs.',
    };
  }

  // Merge into local cache & notify all open views/modals immediately
  const nextTariffs: Record<string, number> = {
    ...getCachedPackageTariffs(),
    [cleanName]: cleanRate,
  };
  mirrorPackageTariffsLocally(nextTariffs);

  // Best-effort mirror to system_settings (`config.package_tariffs`) & app_settings
  void (async () => {
    try {
      const { data } = await supabase
        .from('system_settings')
        .select('config')
        .eq('id', 'global')
        .maybeSingle();
      const existingConfig =
        data?.config && typeof data.config === 'object'
          ? { ...(data.config as Record<string, any>) }
          : {};
      const mergedConfigTariffs = {
        ...sanitizePackageTariffs(existingConfig.package_tariffs || existingConfig.packageTariffs, false),
        [cleanName]: cleanRate,
      };
      await Promise.allSettled([
        Promise.resolve(
          supabase.from('system_settings').upsert(
            {
              id: 'global',
              config: {
                ...existingConfig,
                packageTariffs: mergedConfigTariffs,
                package_tariffs: mergedConfigTariffs,
              },
              updated_at: nowIso,
            },
            { onConflict: 'id' }
          )
        ),
        Promise.resolve(
          supabase.from('app_settings').upsert(
            {
              key: 'package_tariffs',
              value: JSON.stringify(mergedConfigTariffs),
              updated_at: nowIso,
            },
            { onConflict: 'key' }
          )
        ),
      ]);
    } catch {
      // ignore non-critical mirror errors
    }
  })();

  return {
    ok: true,
    tariff: {
      profile_name: cleanName,
      monthly_rate: cleanRate,
      volume_quota_gb: payload.volume_quota_gb ?? null,
      updated_at: nowIso,
    },
    tariffs: nextTariffs,
  };
}

/**
 * Persists a full map of Package Tariffs durably into Supabase `package_tariffs`
 * (`profile_name`, `monthly_rate`, `updated_at`), and mirrors into `system_settings` and `app_settings`.
 */
export async function savePackageTariffsToSupabase(
  tariffs: Record<string, number>
): Promise<{ ok: boolean; tariffs: Record<string, number>; error?: string }> {
  const cleanTariffs = sanitizePackageTariffs(tariffs, false);
  const nowIso = new Date().toISOString();

  // 1. Primary write: Supabase `package_tariffs` table (`onConflict: 'profile_name'`)
  const rows = Object.entries(cleanTariffs).map(([profile_name, monthly_rate]) => ({
    profile_name,
    monthly_rate,
    updated_at: nowIso,
  }));

  let tableErr: { message?: string } | null = null;
  if (rows.length > 0) {
    const { error } = await supabase
      .from('package_tariffs')
      .upsert(rows, { onConflict: 'profile_name' });
    if (error) tableErr = error;
  }

  // 2. Mirror into `system_settings` (`config.package_tariffs`) & `app_settings`
  let existingConfig: Record<string, any> = {};
  try {
    const { data } = await supabase
      .from('system_settings')
      .select('config')
      .eq('id', 'global')
      .maybeSingle();
    if (data?.config && typeof data.config === 'object') {
      existingConfig = { ...(data.config as Record<string, any>) };
    }
  } catch {
    // ignore
  }

  const nextConfig = {
    ...existingConfig,
    packageTariffs: cleanTariffs,
    package_tariffs: cleanTariffs,
  };

  const [sysRes] = await Promise.all([
    supabase.from('system_settings').upsert(
      {
        id: 'global',
        config: nextConfig,
        updated_at: nowIso,
      },
      { onConflict: 'id' }
    ),
    supabase.from('app_settings').upsert(
      {
        key: 'package_tariffs',
        value: JSON.stringify(cleanTariffs),
        updated_at: nowIso,
      },
      { onConflict: 'key' }
    ),
  ]);

  if (tableErr) {
    return {
      ok: false,
      tariffs: cleanTariffs,
      error: tableErr.message || 'Failed to save package tariffs to Supabase package_tariffs table.',
    };
  }

  mirrorPackageTariffsLocally(cleanTariffs);

  if (sysRes?.error) {
    // Primary package_tariffs table succeeded; still report success since DB table is updated
    console.warn('system_settings mirror warning (package_tariffs saved):', sysRes.error.message);
  }

  return { ok: true, tariffs: cleanTariffs };
}

/**
 * Smart lookup for a MikroTik PPPoE profile's monthly PKR price:
 * 1. Exact key match in active tariff map
 * 2. Case-insensitive exact match
 * 3. Normalized alphanumeric match (e.g. "4mb-tw" -> "4 MB - TW")
 * 4. Exact / normalized match in DEFAULT_PACKAGE_TARIFFS
 * 5. Speed-digit fallback (e.g. "4 MB" -> 1500, "8 MB" -> 2000)
 */
export function lookupPackageTariffPrice(
  profileName?: string | null,
  tariffMap?: Record<string, number> | null
): {
  pricePkr: number;
  matchedKey: string | null;
  source: 'configured' | 'default_tariff' | 'speed_fallback';
} {
  const clean = String(profileName || '').trim();
  const cleanLow = clean.toLowerCase();
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const cleanNorm = norm(clean);

  const tryMap = (map: Record<string, number>): { key: string; price: number } | null => {
    if (!clean) return null;
    if (map[clean] && Number(map[clean]) > 0) {
      return { key: clean, price: Math.round(Number(map[clean])) };
    }
    const ci = Object.entries(map).find(
      ([k, v]) => k.trim().toLowerCase() === cleanLow && Number(v) > 0
    );
    if (ci) return { key: ci[0], price: Math.round(Number(ci[1])) };
    if (cleanNorm) {
      const nm = Object.entries(map).find(
        ([k, v]) => norm(k) === cleanNorm && Number(v) > 0
      );
      if (nm) return { key: nm[0], price: Math.round(Number(nm[1])) };
    }
    return null;
  };

  if (tariffMap && Object.keys(tariffMap).length > 0) {
    const hit = tryMap(tariffMap);
    if (hit) {
      return { pricePkr: hit.price, matchedKey: hit.key, source: 'configured' };
    }
  }

  const cachedHit = tryMap(getCachedPackageTariffs());
  if (cachedHit) {
    return {
      pricePkr: cachedHit.price,
      matchedKey: cachedHit.key,
      source: Object.prototype.hasOwnProperty.call(DEFAULT_PACKAGE_TARIFFS, cachedHit.key)
        ? 'default_tariff'
        : 'configured',
    };
  }

  const defaultHit = tryMap(DEFAULT_PACKAGE_TARIFFS);
  if (defaultHit) {
    return { pricePkr: defaultHit.price, matchedKey: defaultHit.key, source: 'default_tariff' };
  }

  // Speed-tier fallback
  const speedMatch = clean.match(/(\d+)\s*(?:m|mb|mbps)?/i);
  const mbps = speedMatch ? parseInt(speedMatch[1], 10) : 0;
  const isTw = /\btw\b/i.test(clean);
  let fallback = 2000;
  if (mbps >= 100) fallback = 9000;
  else if (mbps >= 50) fallback = 6000;
  else if (mbps >= 30) fallback = 4500;
  else if (mbps >= 20) fallback = 3500;
  else if (mbps >= 15) fallback = 3000;
  else if (mbps >= 12) fallback = 2500;
  else if (mbps >= 10) fallback = isTw ? 2500 : 2200;
  else if (mbps >= 8) fallback = isTw ? 2200 : 2000;
  else if (mbps >= 6) fallback = isTw ? 2000 : 1800;
  else if (mbps >= 5) fallback = 1600;
  else if (mbps >= 4) fallback = isTw ? 1800 : 1500;
  else if (mbps >= 3) fallback = 1200;
  else if (mbps >= 1) fallback = 1000;

  return { pricePkr: fallback, matchedKey: null, source: 'speed_fallback' };
}

/**
 * Extracts a numeric PKR price from an option label or profile string such as:
 *   "12 MB -4+8 (Rs. 3,000)"
 *   "12 MB -4+8 (Rs. 3,000/mo)"
 *   "4 MB - Local · Rs. 1,500/mo"
 *   "8 MB (PKR 2500)"
 */
export function extractPriceFromPackageLabel(labelOrProfile?: string | null): number | null {
  const raw = String(labelOrProfile || '').trim();
  if (!raw) return null;

  // Match explicit currency prefix first: "(Rs. 3,000/mo)", "Rs. 2500", "Rs 3,000", "PKR 2,200"
  const currencyMatch = raw.match(
    /(?:rs\.?|pkr)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i
  );
  if (currencyMatch?.[1]) {
    const parsed = Math.round(Number(currencyMatch[1].replace(/,/g, '')));
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1_000_000) {
      return parsed;
    }
  }

  // Fallback for trailing "/mo" pattern like "(3,000/mo)"
  const perMonthMatch = raw.match(/\(\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*\/\s*mo\s*\)/i);
  if (perMonthMatch?.[1]) {
    const parsed = Math.round(Number(perMonthMatch[1].replace(/,/g, '')));
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1_000_000) {
      return parsed;
    }
  }

  return null;
}

/**
 * Formats a package dropdown label consistently:
 * e.g. "4 MB - Local — Rs. 1,500/mo (4M/4M)" or "4 MB - Local — Rs. 1,500/mo"
 */
export function formatPackagePlanOptionLabel(
  profileName: string,
  pricePkr: number,
  rateLimit?: string | null,
  isSystemAssigned?: boolean
): string {
  const cleanName = String(profileName || '').trim();
  const safePrice = Math.round(Number(pricePkr) || 0);
  const cleanRate = rateLimit && String(rateLimit).trim() ? String(rateLimit).trim() : '';
  const pricePart = safePrice > 0 ? ` — Rs. ${safePrice.toLocaleString()}/mo` : '';
  const ratePart = cleanRate ? ` (${cleanRate})` : '';
  const systemTag = isSystemAssigned ? ' [System Profile]' : '';
  return `${cleanName}${pricePart}${ratePart}${systemTag}`;
}

/**
 * Authoritative Monthly Fee auto-matcher whenever a Package Plan / PPPoE Profile changes:
 * 1. Exact / case-insensitive / normalized match in configured Supabase `system_settings` / `package_tariffs` map.
 * 2. Numeric price extracted from the selected option label or profile name (e.g. "(Rs. 3,000)").
 * 3. Matched option's resolved price or explicit fallback tariff resolver.
 * 4. Standard default tariff table & speed-tier fallback.
 */
export function resolveMatchedMonthlyFeeForPackage(params: {
  profileName?: string | null;
  optionLabel?: string | null;
  tariffMap?: Record<string, number> | null;
  matchedOptionPrice?: number | null;
  fallbackPrice?: number | null;
}): {
  pricePkr: number;
  source: 'configured_tariff' | 'label_price' | 'option_price' | 'fallback';
} {
  const cleanProfile = String(params.profileName || '').trim();
  const cleanLow = cleanProfile.toLowerCase();
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const cleanNorm = norm(cleanProfile);

  // Build merged configured tariff map (cached Supabase system_settings/package_tariffs + passed tariffMap)
  // Excluding untouched defaults only when checking "explicitly configured" vs default, while honoring passed overrides
  const findInMap = (map?: Record<string, number> | null): number | null => {
    if (!map || !cleanProfile) return null;
    if (map[cleanProfile] && Number(map[cleanProfile]) > 0) {
      return Math.round(Number(map[cleanProfile]));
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

  // 1a. Explicit tariffMap from state / Supabase system_settings / package_tariffs
  const directConfigured = findInMap(params.tariffMap);
  if (directConfigured && directConfigured > 0) {
    return { pricePkr: directConfigured, source: 'configured_tariff' };
  }

  // 1b. Cached Supabase tariffs (excluding default-only fallbacks until label extraction runs)
  const cachedAll = getCachedPackageTariffs();
  const cachedConfiguredOnly: Record<string, number> = {};
  for (const [k, v] of Object.entries(cachedAll)) {
    if (
      !Object.prototype.hasOwnProperty.call(DEFAULT_PACKAGE_TARIFFS, k) ||
      DEFAULT_PACKAGE_TARIFFS[k] !== v
    ) {
      cachedConfiguredOnly[k] = v;
    }
  }
  const cachedConfiguredHit = findInMap(cachedConfiguredOnly);
  if (cachedConfiguredHit && cachedConfiguredHit > 0) {
    return { pricePkr: cachedConfiguredHit, source: 'configured_tariff' };
  }

  // 2. Price embedded in selected option label (e.g. "12 MB -4+8 (Rs. 3,000/mo)") or profile name itself
  const labelPrice =
    extractPriceFromPackageLabel(params.optionLabel) ??
    extractPriceFromPackageLabel(cleanProfile);
  if (labelPrice && labelPrice > 0) {
    return { pricePkr: labelPrice, source: 'label_price' };
  }

  // 3. Pre-resolved option price or caller fallback
  if (params.matchedOptionPrice && Number(params.matchedOptionPrice) > 0) {
    return { pricePkr: Math.round(Number(params.matchedOptionPrice)), source: 'option_price' };
  }
  if (params.fallbackPrice && Number(params.fallbackPrice) > 0) {
    return { pricePkr: Math.round(Number(params.fallbackPrice)), source: 'fallback' };
  }

  // 4. Default tariff & speed-tier fallback
  const lookup = lookupPackageTariffPrice(cleanProfile, params.tariffMap);
  return { pricePkr: lookup.pricePkr, source: 'fallback' };
}

