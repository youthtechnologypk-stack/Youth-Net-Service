import {
  supabase,
  SupabaseInvoice,
  computeNetBillingAmounts,
  resolveSubscriberDiscountAmount,
} from '../services/supabaseClient';
import { safeMikrotikFetch } from '../services/mikrotikRestClient';
import { RouterAuthInfo, getActiveRouterAuth, resolveRestHostAndPort } from '../services/apiClient';
import {
  MAX_AUTO_DUE_DATE_FUTURE_DAYS,
  addCalendarMonthsYmd,
  buildCycleDateString,
  computeBillingAnchorDay,
  computeNextCycleDueDate,
  exceedsMaxAutoFutureDays,
  extractYmdString,
  getMaxAllowedAutoDueDateYmd,
  resolvePackageRate,
  resolveSubscriberBillingCycle,
} from './anniversaryBilling';
import { isMissingTableOrColumnError } from './expiryUtils';
import {
  extractOrigPkgFromComment,
  isExpiryOrBlockedProfile,
  resolveExactSubscriberProfile,
  upsertOrigPkgAndExpiryComment,
  upsertOrigPkgComment,
} from './mikrotikProfileSync';
import {
  checkAndDeductResellerWallet,
  refundResellerWallet,
  resolveActiveResellerIdForSubscriber,
} from './resellerEngine';
import { getStoredUser, getStoredToken } from './auth';
import { hasExplicitAdminGracePermission } from './staffPermissions';
import { buildPortalAuthHeaders, triggerAutoWhatsAppNotification } from './whatsappRouting';
import { normalizePaymentTransactionMode } from './ledgerCanonical';
import { getCachedGlobalSystemSettings } from './systemSettings';
import { getTodayPktDateKey, isValidYmdDate, pktYmdToIsoTimestamp } from './dateFilter';
import { computeSubscriberPreviousArrears } from './billingArrears';
import {
  addCalendarMonths,
  addOneCalendarMonth,
  computeCalendarMonthRenewalExpiry,
  computeExactCalendarMonthRechargeExpiry,
  computeInvoiceAnchoredCalendarMonthExpiry,
  getDaysInCalendarMonth,
  resolveInstallationAnchorDay,
  resolveInvoiceDueDateFromInstallation,
  subtractOneCalendarMonth,
} from './calendarMonth';
import {
  buildScheduledAndCreditPermissionsPatch,
  computeCreditAppliedBilling,
  readSubscriberCreditBalance,
  readSubscriberScheduledPlan,
  readSubscriberScheduledPlanRate,
} from './planChange';
import {
  extractMaterialChargesFromInvoice,
  fetchUnbilledMaterialChargesForSubscriber,
  fetchUnbilledMaterialChargesMap,
  formatMaterialChargesNoteSegment,
  markMaterialLogsAsBilled,
  resolvePackagePriceFromInvoice,
} from './materialCharges';
import {
  buildMonthlyPackageInvoiceItem,
  collectUnbilledMaterialsForGroup,
  extractPackageUsernamesFromInvoiceItems,
  fetchInvoiceItemsForInvoice,
  fetchUnbilledFieldMaterialLogsIndex,
  formatConsolidatedItemsNoteTag,
  groupAccountsByBillingGroup,
  insertInvoiceItemsSafe,
  markFieldMaterialLogsAsBilled,
  sumInvoiceItemAmounts,
  type ConsolidatedInvoiceItemDraft,
  type WhatsAppConsolidatedLineItem,
} from './billingGroups';

export const PARENT_FLEET_ROUTER = 'SADDAR FLEET ROUTER';

export interface NetworkAreaNode {
  id?: string;
  parent_router: string;
  area_name: string;
  prefix_code: string;
  created_at?: string;
}

export const DEFAULT_NETWORK_AREAS: NetworkAreaNode[] = [
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Baza Mohallah', prefix_code: 'bz' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Digi Mohallah', prefix_code: 'dgi' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Hatha Al Faisal', prefix_code: 'hf' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Hatha Al Farooq', prefix_code: 'fh' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Lalkurti Basti', prefix_code: 'lal' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Bangali Mohallah', prefix_code: 'bm' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Dhaka Road', prefix_code: 'dh' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Tall', prefix_code: 'tl' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Bakar Mohallah', prefix_code: 'bk' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Lahore Road', prefix_code: 'lhr' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Mochi Bazar', prefix_code: 'mb' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Qazi Mohallah', prefix_code: 'qz' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'New Officer Colony', prefix_code: 'noc' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Biri Gali', prefix_code: 'gb' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Delhi Road', prefix_code: 'dl' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Sagar Road', prefix_code: 'sgr' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Sarwar Road', prefix_code: 'sw' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Hata Al Hussain', prefix_code: 'hh' },
  { parent_router: PARENT_FLEET_ROUTER, area_name: 'Shuttar Mohallah', prefix_code: 'st' },
];

export const PREFIX_TO_AREA_MAP: Record<string, string> = {
  bz: 'Baza Mohallah',
  dgi: 'Digi Mohallah',
  gb: 'Biri Gali',
  tl: 'Tall',
  bm: 'Bangali Mohallah',
  lhr: 'Lahore Road',
  dl: 'Delhi Road',
  sgr: 'Sagar Road',
  sw: 'Sarwar Road',
  st: 'Shuttar Mohallah',
  fh: 'Hatha Al Farooq',
  lal: 'Lalkurti Basti',
  hh: 'Hata Al Hussain',
  dh: 'Dhaka Road',
  hf: 'Hatha Al Faisal',
  bk: 'Bakar Mohallah',
  mb: 'Mochi Bazar',
  qz: 'Qazi Mohallah',
  noc: 'New Officer Colony',
};

/**
 * Automatically resolves matching area name from PPPoE username starting prefix
 */
export function resolveAreaFromUsername(
  username: string,
  areasList: NetworkAreaNode[] = DEFAULT_NETWORK_AREAS
): string | null {
  const clean = (username || '').trim().toLowerCase();
  if (!clean) return null;

  // Sort prefixes longest-first so 'dgi' matches before 'd', 'sgr' before 's', etc.
  const combined: Array<{ prefix: string; area: string }> = [
    ...areasList
      .filter((a) => a.prefix_code && a.area_name)
      .map((a) => ({ prefix: a.prefix_code.toLowerCase(), area: a.area_name })),
    ...Object.entries(PREFIX_TO_AREA_MAP).map(([prefix, area]) => ({ prefix, area })),
  ];

  combined.sort((a, b) => b.prefix.length - a.prefix.length);

  for (const item of combined) {
    if (clean.startsWith(item.prefix)) {
      return item.area;
    }
  }

  return null;
}

export const NETWORK_AREAS_UPDATED_EVENT = 'youthnet_network_areas_updated';

export function emitNetworkAreasUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(NETWORK_AREAS_UPDATED_EVENT));
  }
}

/**
 * Fetches child areas from Supabase `network_areas` under `SADDAR FLEET ROUTER`,
 * ordered by area_name ASC, falling back to default nodes if table is empty.
 */
export async function fetchNetworkAreas(): Promise<NetworkAreaNode[]> {
  try {
    const { data, error } = await supabase
      .from('network_areas')
      .select('*')
      .order('area_name', { ascending: true });

    if (!error && Array.isArray(data) && data.length > 0) {
      return data as NetworkAreaNode[];
    }
  } catch (err) {
    console.warn('Could not load network_areas:', err);
  }
  return DEFAULT_NETWORK_AREAS;
}

/**
 * Inserts a new child area node into Supabase `network_areas` under SADDAR FLEET ROUTER
 */
export async function createChildNetworkArea(
  areaName: string,
  prefixCode?: string,
  parentRouter: string = PARENT_FLEET_ROUTER
): Promise<{ success: boolean; data?: NetworkAreaNode; error?: string }> {
  const cleanName = areaName.trim();
  if (!cleanName) {
    return { success: false, error: 'Area name cannot be empty.' };
  }
  const cleanParent = (parentRouter || PARENT_FLEET_ROUTER).trim() || PARENT_FLEET_ROUTER;
  const cleanPrefix = (prefixCode || '').trim().toLowerCase();

  try {
    const { data, error } = await supabase
      .from('network_areas')
      .insert([
        {
          parent_router: cleanParent,
          area_name: cleanName,
          prefix_code: cleanPrefix,
        },
      ])
      .select()
      .single();

    if (error) {
      return { success: false, error: error.message };
    }
    emitNetworkAreasUpdated();
    return { success: true, data: data as NetworkAreaNode };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to insert area.' };
  }
}

/**
 * Updates an existing network area by id and cascades renamed area_name onto portal_users.
 */
export async function updateNetworkArea(
  id: string,
  oldAreaName: string,
  updates: {
    parent_router?: string;
    area_name: string;
    prefix_code?: string;
  }
): Promise<{ success: boolean; data?: NetworkAreaNode; error?: string }> {
  const cleanNewName = updates.area_name.trim();
  if (!cleanNewName) {
    return { success: false, error: 'Area / Mohallah name is required.' };
  }
  const cleanParent = (updates.parent_router || PARENT_FLEET_ROUTER).trim() || PARENT_FLEET_ROUTER;
  const cleanPrefix = (updates.prefix_code || '').trim().toLowerCase();

  try {
    const { data, error } = await supabase
      .from('network_areas')
      .update({
        parent_router: cleanParent,
        area_name: cleanNewName,
        prefix_code: cleanPrefix,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single();

    if (error) {
      return { success: false, error: error.message };
    }

    if (oldAreaName && oldAreaName.trim() !== cleanNewName) {
      await supabase
        .from('portal_users')
        .update({ area: cleanNewName })
        .eq('area', oldAreaName.trim());
    }

    emitNetworkAreasUpdated();
    return { success: true, data: data as NetworkAreaNode };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to update area.' };
  }
}

async function safeUpdatePortalUserFields(
  userId: string,
  fullFields: Record<string, any>,
  safeExistingFields: Record<string, any>,
  minimalFields: Record<string, any>
): Promise<void> {
  const working: Record<string, any> = {};
  for (const [k, v] of Object.entries(fullFields)) {
    if (v !== undefined) working[k] = v;
  }

  let lastError: any = null;
  for (let attempt = 0; attempt < 15; attempt++) {
    if (Object.keys(working).length === 0) return;
    const { error } = await supabase
      .from('portal_users')
      .update(working as any)
      .eq('id', userId);
    if (!error) return;
    lastError = error;

    const missingCol = extractMissingInvoiceCol(error);
    if (missingCol && missingCol in working) {
      delete working[missingCol];
      continue;
    }
    if (!isMissingTableOrColumnError(error)) {
      throw new Error(error.message);
    }
    break;
  }

  if (lastError && isMissingTableOrColumnError(lastError)) {
    if (Object.keys(safeExistingFields).length > 0) {
      const safeWorking = { ...safeExistingFields };
      for (let attempt = 0; attempt < 10; attempt++) {
        if (Object.keys(safeWorking).length === 0) break;
        const res2 = await supabase
          .from('portal_users')
          .update(safeWorking as any)
          .eq('id', userId);
        if (!res2.error) return;
        const missingCol2 = extractMissingInvoiceCol(res2.error);
        if (missingCol2 && missingCol2 in safeWorking) {
          delete safeWorking[missingCol2];
          continue;
        }
        break;
      }
    }
    if (Object.keys(minimalFields).length > 0) {
      const minWithNext = {
        ...minimalFields,
        ...(fullFields.next_billing_date !== undefined
          ? { next_billing_date: fullFields.next_billing_date }
          : {}),
      };
      const resMin = await supabase
        .from('portal_users')
        .update(minWithNext as any)
        .eq('id', userId);
      if (resMin.error) {
        await supabase.from('portal_users').update(minimalFields as any).eq('id', userId);
      }
    }
  } else if (lastError) {
    throw new Error(lastError.message);
  }
}

/**
 * Updates a subscriber's PPPoE secret profile (and optionally disabled / comment flags) on MikroTik RouterOS v7
 * via /api/mikrotik/ppp/secret/{id} (with /ppp/secret/set fallback).
 */
export async function syncMikrotikSecretProfile(
  subscriberUsername: string,
  targetProfile: string,
  options?: {
    disabled?: 'true' | 'false';
    comment?: string;
    preloadedSecret?: Record<string, any> | null;
  },
  activeRouter?: RouterAuthInfo
): Promise<{
  ok: boolean;
  previousProfile?: string | null;
  secretId?: string | null;
  secretComment?: string | null;
}> {
  const cleanUser = (subscriberUsername || '').trim();
  if (!cleanUser || !targetProfile) return { ok: false };

  try {
    let secretId: string | null = options?.preloadedSecret
      ? String(options.preloadedSecret['.id'] || options.preloadedSecret.id || '').trim() || null
      : null;
    let previousProfile: string | null = options?.preloadedSecret?.profile || null;
    let secretComment: string | null = options?.preloadedSecret?.comment || null;

    if (!secretId) {
      try {
        const res = await safeMikrotikFetch(
          `/api/mikrotik/ppp/secret?name=${encodeURIComponent(cleanUser)}`,
          {},
          activeRouter
        );
        if (res.ok) {
          const list = await res.json();
          if (Array.isArray(list)) {
            const match = list.find(
              (s: any) => (s?.name || '').toLowerCase() === cleanUser.toLowerCase()
            );
            if (match) {
              secretId = match['.id'] || match.id || null;
              previousProfile = match.profile || null;
              secretComment = match.comment || null;
            }
          }
        }
      } catch {}
    }

    const patchFields: Record<string, any> = {
      profile: targetProfile,
    };
    if (options?.disabled !== undefined) {
      patchFields.disabled = options.disabled;
    }
    if (options?.comment !== undefined) {
      patchFields.comment = options.comment;
    }

    const reqHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-subscriber-username': cleanUser,
    };

    if (secretId) {
      const patchRes = await safeMikrotikFetch(
        `/api/mikrotik/ppp/secret/${encodeURIComponent(secretId)}`,
        {
          method: 'PATCH',
          headers: reqHeaders,
          body: JSON.stringify(patchFields),
        },
        activeRouter
      );
      if (patchRes.ok) {
        return { ok: true, previousProfile, secretId, secretComment };
      }
      if (patchRes.status === 402 || patchRes.status === 403) {
        const errBody = await patchRes.json().catch(() => ({} as any));
        return {
          ok: false,
          previousProfile,
          secretId,
          secretComment,
          error: errBody?.error || 'Blocked by Prepaid Wallet Payment Gate.',
        } as any;
      }
    }

    const setPayload: Record<string, any> = {
      ...patchFields,
      ...(secretId ? { '.id': secretId, numbers: secretId } : { name: cleanUser, numbers: cleanUser }),
    };

    const setRes = await safeMikrotikFetch(
      '/api/mikrotik/ppp/secret/set',
      {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(setPayload),
      },
      activeRouter
    );

    if (!setRes.ok && (setRes.status === 402 || setRes.status === 403)) {
      const errBody = await setRes.json().catch(() => ({} as any));
      return {
        ok: false,
        previousProfile,
        secretId,
        secretComment,
        error: errBody?.error || 'Blocked by Prepaid Wallet Payment Gate.',
      } as any;
    }

    return { ok: setRes.ok, previousProfile, secretId, secretComment };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'MikroTik update failed' } as any;
  }
}

/**
 * Kicks any active PPPoE session for a subscriber (e.g. trapped on 16.16.16.x)
 * so their CPE immediately redials within ~5 seconds on the restored profile.
 */
export async function kickMikrotikActiveSessionForUser(
  subscriberUsername: string,
  activeRouter?: RouterAuthInfo,
  preloadedActive?: Array<Record<string, any>>
): Promise<number> {
  const cleanUser = (subscriberUsername || '').trim().toLowerCase();
  if (!cleanUser) return 0;

  let kicked = 0;
  try {
    let list = preloadedActive;
    if (!Array.isArray(list)) {
      const activeRes = await safeMikrotikFetch('/api/mikrotik/ppp/active', {}, activeRouter);
      if (!activeRes.ok) return 0;
      const json = await activeRes.json();
      if (!Array.isArray(json)) return 0;
      list = json;
    }

    const matching = list.filter(
      (s: any) => String(s?.name || s?.user || '').trim().toLowerCase() === cleanUser
    );

    for (const sess of matching) {
      const activeId = String(sess?.['.id'] || sess?.id || '').trim();
      if (!activeId) continue;

      const delRes = await safeMikrotikFetch(
        `/api/mikrotik/ppp/active/${encodeURIComponent(activeId)}`,
        { method: 'DELETE' },
        activeRouter
      );
      if (delRes.ok) {
        kicked++;
      } else {
        const remRes = await safeMikrotikFetch(
          '/api/mikrotik/ppp/active/remove',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ '.id': activeId, numbers: activeId }),
          },
          activeRouter
        );
        if (remRes.ok) kicked++;
      }
    }
  } catch {}
  return kicked;
}

/**
 * Adopts live PPPoE profiles (/ppp/profile) & secret profiles (/ppp/secret) directly
 * from MikroTik RouterOS (Single Source of Truth) into Supabase portal_users
 * (`original_package_profile`, `package_name`, `package_profile_name`) whenever the
 * secret's active profile is NOT Expire / EXPIRED-16-POOL (or from ORIG_PKG comment).
 */
export async function syncProfilesFromMikrotikToSupabase(
  activeRouter?: RouterAuthInfo,
  expiryProfileName: string = 'EXPIRED-16-POOL'
): Promise<{
  success: boolean;
  profiles: string[];
  totalSecrets: number;
  syncedCount: number;
  adoptedFromCommentCount: number;
  alreadySyncedCount: number;
  error?: string;
}> {
  try {
    const [profRes, secRes, usersRes] = await Promise.all([
      safeMikrotikFetch('/api/mikrotik/ppp/profile', {}, activeRouter),
      safeMikrotikFetch('/api/mikrotik/ppp/secret', {}, activeRouter),
      supabase.from('portal_users').select('*').eq('role', 'CLIENT'),
    ]);

    if (!secRes.ok && !profRes.ok) {
      return {
        success: false,
        profiles: [],
        totalSecrets: 0,
        syncedCount: 0,
        adoptedFromCommentCount: 0,
        alreadySyncedCount: 0,
        error: `RouterOS returned HTTP ${secRes.status || profRes.status}. Check router connectivity.`,
      };
    }

    const rawProfiles = profRes.ok ? await profRes.json().catch(() => []) : [];
    const profiles: string[] = Array.isArray(rawProfiles)
      ? Array.from(
          new Set(
            rawProfiles.map((p: any) => String(p?.name || '').trim()).filter(Boolean)
          )
        )
      : [];

    const rawSecrets = secRes.ok ? await secRes.json().catch(() => []) : [];
    const secrets = Array.isArray(rawSecrets) ? rawSecrets : [];
    const secretByUser = new Map<string, Record<string, any>>();
    for (const s of secrets) {
      const key = String(s?.name || '').trim().toLowerCase();
      if (key) secretByUser.set(key, s);
    }

    const dbUsers = (usersRes.data || []) as Array<Record<string, any>>;
    let syncedCount = 0;
    let adoptedFromCommentCount = 0;
    let alreadySyncedCount = 0;

    for (const u of dbUsers) {
      const uname = String(u.username || '').trim().toLowerCase();
      if (!uname) continue;
      const secret = secretByUser.get(uname);
      if (!secret) continue;

      const liveProf = String(secret.profile || '').trim();
      const isLiveExpired = isExpiryOrBlockedProfile(liveProf, expiryProfileName);

      if (!isLiveExpired && liveProf) {
        const currentOrig = String(u.original_package_profile || '').trim();
        const currentPkgProf = String(u.package_profile_name || '').trim();
        const currentPkgName = String((u as any).package_name || '').trim();

        if (
          currentOrig === liveProf &&
          currentPkgProf === liveProf &&
          (!currentPkgName || currentPkgName === liveProf)
        ) {
          alreadySyncedCount++;
          continue;
        }

        await safeUpdatePortalUserFields(
          String(u.id),
          {
            original_package_profile: liveProf,
            package_name: liveProf,
            package_profile_name: liveProf,
          },
          {
            original_package_profile: liveProf,
            package_profile_name: liveProf,
          },
          { package_profile_name: liveProf }
        ).catch(() => {});
        syncedCount++;
      } else {
        // Secret currently on Expire / EXPIRED-16-POOL -> adopt ORIG_PKG:<exact_profile> from comment if missing
        const fromComment = extractOrigPkgFromComment(secret.comment, expiryProfileName);
        if (fromComment) {
          const currentOrig = String(u.original_package_profile || '').trim();
          if (
            !currentOrig ||
            isExpiryOrBlockedProfile(currentOrig, expiryProfileName) ||
            currentOrig !== fromComment
          ) {
            await safeUpdatePortalUserFields(
              String(u.id),
              {
                original_package_profile: fromComment,
                package_name: fromComment,
                package_profile_name: fromComment,
              },
              {
                original_package_profile: fromComment,
                package_profile_name: fromComment,
              },
              { package_profile_name: fromComment }
            ).catch(() => {});
            adoptedFromCommentCount++;
          } else {
            alreadySyncedCount++;
          }
        }
      }
    }

    return {
      success: true,
      profiles,
      totalSecrets: secrets.length,
      syncedCount,
      adoptedFromCommentCount,
      alreadySyncedCount,
    };
  } catch (err: any) {
    return {
      success: false,
      profiles: [],
      totalSecrets: 0,
      syncedCount: 0,
      adoptedFromCommentCount: 0,
      alreadySyncedCount: 0,
      error: err?.message || 'Failed to sync profiles from MikroTik',
    };
  }
}

/**
 * Computes exact +1 calendar month (or custom months/days) prepaid recharge expiry:
 * - Active subscriber whose current_expiry >= today: extends +1 calendar month from current_expiry (preserving billing_day if set)
 * - Expired subscriber or new activation: extends +1 calendar month from referenceDate (payment/activation date)
 */
export function computeCalendarMonthRechargeExpiry(
  currentExpiryRaw?: string | null,
  refDate: Date | string = new Date(),
  anchorDay?: number | null,
  months = 1
): { expiryYmd: string; expiryIso: string; baseYmd: string } {
  return computeCalendarMonthRenewalExpiry({
    currentExpiryRaw,
    referenceDate: refDate,
    anchorDay,
    months,
  });
}

/**
 * Legacy helper name retained for compatibility: now computes exact +1 calendar month
 * whenever rechargeDays is omitted, 30, or 31 (or explicit custom days if e.g. 15 days).
 */
export function compute31DayRechargeExpiry(
  currentExpiryRaw?: string | null,
  refDate: Date = new Date(),
  rechargeDays?: number | null,
  anchorDay?: number | null
): { expiryYmd: string; expiryIso: string; baseYmd: string } {
  const numericDays = rechargeDays !== undefined && rechargeDays !== null ? Math.round(Number(rechargeDays)) : null;
  if (!numericDays || numericDays === 31 || numericDays === 30) {
    return computeCalendarMonthRenewalExpiry({
      currentExpiryRaw,
      referenceDate: refDate,
      anchorDay,
      months: 1,
    });
  }
  const todayYmd = getTodayPktDateKey();
  const refYmd =
    extractYmdString(refDate instanceof Date ? refDate.toISOString() : String(refDate)) || todayYmd;
  const currentYmd = extractYmdString(currentExpiryRaw || undefined);
  const baseYmd = currentYmd && currentYmd >= refYmd ? currentYmd : refYmd;

  const [y, m, d] = baseYmd.split('-').map((n) => Number(n));
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + Math.max(1, numericDays));

  const expiryYmd = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate()
  ).padStart(2, '0')}`;
  const expiryIso = `${expiryYmd}T14:00:00+05:00`;
  return { expiryYmd, expiryIso, baseYmd };
}

/**
 * Computes late-payment-safe +1 calendar month recharge expiry anchored to the invoice's `due_date`:
 * e.g., Due 25 Nov, Paid 30 Nov -> Next Expiry = 25 Dec (preserving exact billing day).
 * If the invoice was multi-month overdue such that due_date + 1 month is still in the past,
 * falls back to +1 calendar month from payment/reference date so service activates immediately.
 */
export function computeAnchoredDueDateRechargeExpiry(
  invoiceDueDateRaw?: string | null,
  rechargeDays?: number | null,
  fallbackRefDate: Date | string = new Date(),
  currentExpiryRaw?: string | null,
  anchorDay?: number | null
): { expiryYmd: string; expiryIso: string; anchoredDueYmd: string | null } {
  const numericDays = rechargeDays !== undefined && rechargeDays !== null ? Math.round(Number(rechargeDays)) : null;
  if (!numericDays || numericDays === 31 || numericDays === 30) {
    return computeInvoiceAnchoredCalendarMonthExpiry({
      invoiceDueDateRaw,
      currentExpiryRaw,
      referenceDate: fallbackRefDate,
      anchorDay,
      months: 1,
    });
  }
  const days = Math.max(1, numericDays);
  const dueYmd = extractYmdString(invoiceDueDateRaw || undefined);
  if (dueYmd) {
    const [y, m, d] = dueYmd.split('-').map((n) => Number(n));
    const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
    dt.setUTCDate(dt.getUTCDate() + days);
    const expiryYmd = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
      dt.getUTCDate()
    ).padStart(2, '0')}`;
    return {
      expiryYmd,
      expiryIso: `${expiryYmd}T14:00:00+05:00`,
      anchoredDueYmd: dueYmd,
    };
  }
  const fallback = compute31DayRechargeExpiry(
    currentExpiryRaw,
    fallbackRefDate instanceof Date ? fallbackRefDate : new Date(),
    days,
    anchorDay
  );
  return {
    expiryYmd: fallback.expiryYmd,
    expiryIso: fallback.expiryIso,
    anchoredDueYmd: null,
  };
}

/**
 * Fetches the configured MikroTik Expiry Pool PPPoE profile name from `isp_billing_settings`,
 * falling back to `'EXPIRED-16-POOL'` if unset.
 */
export async function fetchConfiguredExpiryProfileName(
  fallback = 'EXPIRED-16-POOL'
): Promise<string> {
  try {
    const { data, error } = await supabase
      .from('isp_billing_settings')
      .select('expiry_ppp_profile')
      .limit(1)
      .maybeSingle();
    if (!error && data && typeof (data as any).expiry_ppp_profile === 'string') {
      const val = String((data as any).expiry_ppp_profile).trim();
      if (val) return val;
    }
  } catch {
    // ignore missing table/column
  }
  return fallback;
}

/**
 * Instant Monthly Prepaid Recharge & MikroTik Restore Hook (DB + MikroTik Atomic Sync):
 * Executed ONLY when an invoice is marked PAID or an Admin/Dealer executes a Manual Recharge:
 * 1. Computes exact +1 calendar month from `current_expiry` (if active/future) or payment/activation date
 * 2. Switches MikroTik `/ppp/secret/{id}` from Expiry Pool back to exact Active Monthly Package Profile (`disabled='false'`)
 * 3. Kicks any stale / Expiry-Pool active PPPoE session so CPE reconnects immediately on active speed pool
 * 4. Updates Supabase (`account_status='ACTIVE'`, `billing_status='ACTIVE'`, `is_suspended=false`, `expiry_date`, `next_billing_date`)
 * 5. Inserts 'RESTORED_ON_PAYMENT' into `expiry_audit_logs`
 * 6. Dispatches Paid Receipt & Monthly Recharge Confirmation via Baileys WhatsApp Gateway
 */
export async function restoreSubscriberOnInvoicePaid(
  subscriberUsername: string,
  options?: {
    triggeredBy?: 'ADMIN' | 'AGENT_PAYMENT_SYNC' | 'CRON_2PM';
    notes?: string;
    expiryProfileName?: string;
    selectedProfile?: string;
    rechargeDays?: number;
    rechargeMonths?: number;
    paymentDate?: string | Date | null;
    /** Anchors +1 calendar month recharge strictly to the invoice's due_date (preserving billing cycle on late payments). */
    invoiceDueDate?: string | null;
    /** Explicit calendar YYYY-MM-DD expiry chosen via the Manual Activate / Recharge custom date picker. */
    customExpiryDate?: string | null;
    activeRouter?: RouterAuthInfo;
    preloadedSecrets?: Array<Record<string, any>>;
    preloadedProfiles?: string[];
    preloadedActive?: Array<Record<string, any>>;
    performedBy?: string;
    skipWalletDeduction?: boolean;
    amountPaid?: number;
    baseAmount?: number;
    materialCharges?: number;
    totalAmount?: number;
    invoiceNo?: string;
    invoiceId?: string | null;
    consolidatedItems?: WhatsAppConsolidatedLineItem[] | null;
    paymentMethod?: string;
    skipAutoWhatsapp?: boolean;
  }
): Promise<{
  success: boolean;
  restoredProfile: string;
  kickedSessions: number;
  newExpiryIso: string;
  previousExpiryDate?: string | null;
  previousStatus?: string | null;
  anchoredFromDueDate?: string | null;
  validitySummary?: string;
  insufficientWalletFunds?: boolean;
  walletChargedAmount?: number;
  error?: string;
}> {
  const cleanUser = (subscriberUsername || '').trim().toLowerCase();
  const nowIso = new Date().toISOString();
  const triggeredBy = options?.triggeredBy || 'AGENT_PAYMENT_SYNC';
  const rawDaysParam =
    options?.rechargeDays !== undefined && options?.rechargeDays !== null
      ? Math.round(Number(options.rechargeDays))
      : null;
  const isCustomNonMonthlyDays = Boolean(rawDaysParam && rawDaysParam !== 31 && rawDaysParam !== 30);
  const rechargeMonths = Math.max(1, Math.round(Number(options?.rechargeMonths ?? 1)));
  const rechargeRefDate = options?.paymentDate || new Date();

  if (!cleanUser) {
    const fallback = isCustomNonMonthlyDays
      ? compute31DayRechargeExpiry(null, new Date(), rawDaysParam)
      : computeCalendarMonthRechargeExpiry(null, rechargeRefDate, undefined, rechargeMonths);
    return {
      success: false,
      restoredProfile: 'default',
      kickedSessions: 0,
      newExpiryIso: fallback.expiryYmd,
      anchoredFromDueDate: null,
    };
  }

  let restoredProfile = 'default';
  let previousProfile: string | null = null;
  let subscriberId: string | null = null;
  let anchorDay = new Date().getDate();
  const initialRecharge = isCustomNonMonthlyDays
    ? compute31DayRechargeExpiry(null, new Date(), rawDaysParam)
    : computeCalendarMonthRechargeExpiry(null, rechargeRefDate, undefined, rechargeMonths);
  let rechargedExpiryYmd = initialRecharge.expiryYmd;
  let anchoredFromDueDate: string | null = null;
  let validitySummary = `Valid till ${rechargedExpiryYmd}`;

  try {
    // 1. Read subscriber record from Supabase + live MikroTik secret/profiles in parallel
    let liveSecret: Record<string, any> | null =
      options?.preloadedSecrets?.find(
        (s) => String(s?.name || '').trim().toLowerCase() === cleanUser
      ) || null;
    let mikrotikProfiles: string[] = options?.preloadedProfiles || [];

    const [userRes, secretRes, profRes] = await Promise.all([
      supabase
        .from('portal_users')
        .select('*')
        .ilike('username', cleanUser)
        .limit(1)
        .maybeSingle(),
      liveSecret
        ? Promise.resolve(null)
        : safeMikrotikFetch(
            `/api/mikrotik/ppp/secret?name=${encodeURIComponent(cleanUser)}`,
            {},
            options?.activeRouter
          ).catch(() => null),
      mikrotikProfiles.length > 0
        ? Promise.resolve(null)
        : safeMikrotikFetch('/api/mikrotik/ppp/profile', {}, options?.activeRouter).catch(() => null),
    ]);

    const userRecord = userRes.data;
    const capturedPrevExpiryDate = extractYmdString(
      userRecord?.expiry_date || (userRecord as any)?.next_billing_date || undefined
    );
    const capturedPrevStatus = userRecord
      ? String(
          (userRecord as any)?.account_status ||
            ((userRecord as any)?.is_suspended ||
            (userRecord as any)?.billing_status === 'SUSPENDED_EXPIRED'
              ? 'EXPIRED'
              : 'ACTIVE')
        )
          .trim()
          .toUpperCase()
      : null;

    if (!liveSecret && secretRes && secretRes.ok) {
      const list = await secretRes.json().catch(() => []);
      if (Array.isArray(list)) {
        liveSecret =
          list.find((s: any) => String(s?.name || '').trim().toLowerCase() === cleanUser) || null;
      }
    }
    if (mikrotikProfiles.length === 0 && profRes && profRes.ok) {
      const profJson = await profRes.json().catch(() => []);
      if (Array.isArray(profJson)) {
        mikrotikProfiles = Array.from(
          new Set(profJson.map((p: any) => String(p?.name || '').trim()).filter(Boolean))
        );
      }
    }

    subscriberId = userRecord?.id || null;

    // Determine exact new expiry date (+1 Exact Calendar Month rule, NEVER snapping to 1st of month):
    // Priority 1: Explicit Custom Expiry Date from Manual Activate / Recharge date picker
    // Priority 2: Standard Exact +1 Calendar Month rule:
    //             - Active subscriber with current_expiry >= payment/recharge date -> current_expiry + N months
    //             - Expired or unset -> payment/recharge date (Asia/Karachi PKT) + N months
    const explicitCustomYmd = extractYmdString(options?.customExpiryDate || undefined);
    const currentExpiryRaw =
      userRecord?.expiry_date || (userRecord as any)?.next_billing_date || null;
    const installAnchorDay = resolveInstallationAnchorDay({
      installationDate: (userRecord as any)?.installation_date,
      billingAnchorDay: (userRecord as any)?.billing_anchor_day,
      createdAt: (userRecord as any)?.created_at,
      expiryDate: currentExpiryRaw || options?.invoiceDueDate,
      fallbackDate: rechargeRefDate,
    });

    const strictInvoiceDueYmd = extractYmdString(options?.invoiceDueDate || undefined);
    let finalExpiryIso: string;
    if (explicitCustomYmd) {
      const exactCustom = computeExactCalendarMonthRechargeExpiry({
        currentExpiryRaw,
        referenceDate: rechargeRefDate,
        customExpiryDate: explicitCustomYmd,
        installationDate: (userRecord as any)?.installation_date || null,
        anchorDay: installAnchorDay,
        months: rechargeMonths,
      });
      rechargedExpiryYmd = exactCustom.expiryYmd;
      finalExpiryIso = exactCustom.expiryIso;
      anchorDay = exactCustom.billingDay;
      anchoredFromDueDate = null;
      validitySummary = `Custom Expiry -> Valid till ${rechargedExpiryYmd}`;
    } else if (isCustomNonMonthlyDays) {
      const computedDays = compute31DayRechargeExpiry(
        currentExpiryRaw,
        rechargeRefDate instanceof Date ? rechargeRefDate : new Date(),
        rawDaysParam
      );
      rechargedExpiryYmd = computedDays.expiryYmd;
      finalExpiryIso = computedDays.expiryIso;
      anchorDay = (userRecord as any)?.installation_date
        ? installAnchorDay
        : Number(rechargedExpiryYmd.slice(8, 10)) || installAnchorDay;
      anchoredFromDueDate = null;
      validitySummary = `Recharged +${rawDaysParam}d -> Valid till ${rechargedExpiryYmd}`;
    } else if (strictInvoiceDueYmd) {
      // Strict Rule: RESTORED_ON_PAYMENT / mark-paid always anchors to invoice.due_date + N calendar months (NEVER payment_date + 1 month)
      const dueAnchorDay = Number(strictInvoiceDueYmd.slice(8, 10)) || installAnchorDay;
      rechargedExpiryYmd = addCalendarMonths(strictInvoiceDueYmd, rechargeMonths, dueAnchorDay);
      finalExpiryIso = `${rechargedExpiryYmd}T14:00:00+05:00`;
      anchorDay = dueAnchorDay;
      anchoredFromDueDate = strictInvoiceDueYmd;
      validitySummary = `Invoice due date ${strictInvoiceDueYmd} +${rechargeMonths} Calendar Month${rechargeMonths === 1 ? '' : 's'} -> Valid till ${rechargedExpiryYmd}`;
    } else {
      const computed = computeExactCalendarMonthRechargeExpiry({
        invoiceDueDateRaw: null,
        currentExpiryRaw,
        referenceDate: rechargeRefDate,
        installationDate: (userRecord as any)?.installation_date || null,
        anchorDay: installAnchorDay,
        months: rechargeMonths,
      });
      rechargedExpiryYmd = computed.expiryYmd;
      finalExpiryIso = computed.expiryIso;
      anchorDay = computed.billingDay;
      anchoredFromDueDate =
        computed.anchorSource === 'invoice_due_date' || computed.anchorSource === 'current_expiry'
          ? computed.baseYmd
          : null;
      validitySummary =
        computed.anchorSource === 'current_expiry'
          ? `Active expiry ${computed.baseYmd} +${rechargeMonths} Calendar Month${rechargeMonths === 1 ? '' : 's'} -> Valid till ${rechargedExpiryYmd}`
          : `Recharged +${rechargeMonths} Calendar Month${rechargeMonths === 1 ? '' : 's'} from ${computed.baseYmd} -> Valid till ${rechargedExpiryYmd}`;
    }

    // Resolve exact Active Monthly Package Profile:
    // scheduled_plan (when renewing) -> explicit non-expiry override -> ORIG_PKG comment -> live non-expiry secret -> Supabase original_package_profile -> live profiles
    const scheduledPlan = readSubscriberScheduledPlan(userRecord as any);
    const scheduledPlanRate = readSubscriberScheduledPlanRate(userRecord as any);
    const explicitProfile = String(options?.selectedProfile || '').trim();
    const origCommentPkg = extractOrigPkgFromComment(
      liveSecret?.comment,
      options?.expiryProfileName
    );
    if (scheduledPlan && !isExpiryOrBlockedProfile(scheduledPlan, options?.expiryProfileName)) {
      restoredProfile =
        resolveExactSubscriberProfile({
          liveSecret: { ...liveSecret, profile: scheduledPlan },
          subscriber: userRecord as any,
          mikrotikProfiles,
          expiryProfileName: options?.expiryProfileName,
        }) || scheduledPlan;
    } else if (explicitProfile && !isExpiryOrBlockedProfile(explicitProfile, options?.expiryProfileName)) {
      restoredProfile =
        resolveExactSubscriberProfile({
          liveSecret: { ...liveSecret, profile: explicitProfile },
          subscriber: userRecord as any,
          mikrotikProfiles,
          expiryProfileName: options?.expiryProfileName,
        }) || explicitProfile;
    } else if (origCommentPkg) {
      restoredProfile =
        resolveExactSubscriberProfile({
          liveSecret: { ...liveSecret, profile: origCommentPkg },
          subscriber: userRecord as any,
          mikrotikProfiles,
          expiryProfileName: options?.expiryProfileName,
        }) || origCommentPkg;
    } else {
      restoredProfile = resolveExactSubscriberProfile({
        liveSecret,
        subscriber: userRecord as any,
        mikrotikProfiles,
        expiryProfileName: options?.expiryProfileName,
      });
    }

    // 1b. Strict Prepaid Reseller Wallet Payment Gate on Renewal / Restore
    let walletChargedAmount = 0;
    const ownerResellerId = resolveActiveResellerIdForSubscriber(userRecord as any, getStoredUser());
    if (
      ownerResellerId &&
      !options?.skipWalletDeduction &&
      !isExpiryOrBlockedProfile(restoredProfile, options?.expiryProfileName)
    ) {
      const walletRes = await checkAndDeductResellerWallet({
        resellerId: ownerResellerId,
        profileName: restoredProfile,
        subscriberUsername: cleanUser,
        txType: 'RENEWAL_DEDUCTION',
        performedBy: options?.performedBy || triggeredBy,
        notes:
          options?.notes ||
          `${
            isCustomNonMonthlyDays ? `${rawDaysParam}-day` : `${rechargeMonths}-month`
          } recharge / restore for @${cleanUser} (${restoredProfile})`,
      });
      if (!walletRes.ok) {
        return {
          success: false,
          restoredProfile,
          kickedSessions: 0,
          newExpiryIso: rechargedExpiryYmd,
          insufficientWalletFunds: Boolean(walletRes.insufficientFunds || walletRes.tariffMissing),
          error: walletRes.error || 'Insufficient Wallet Balance',
        };
      }
      walletChargedAmount = walletRes.chargedAmount;
    }

    // 2. Switch MikroTik secret from Expiry Pool back to Active Monthly Package Profile & disabled='false'
    //    Preserve ORIG_PKG:<restoredProfile> AND EXPIRY:YYYY-MM-DD in comment. Auto-refund reseller wallet if RouterOS fails.
    const isNonExpiryTarget = !isExpiryOrBlockedProfile(restoredProfile, options?.expiryProfileName);
    const updatedComment = upsertOrigPkgAndExpiryComment(liveSecret?.comment, {
      profileName: isNonExpiryTarget ? restoredProfile : undefined,
      expiryYmd: rechargedExpiryYmd,
    });

    const syncRes: any = await syncMikrotikSecretProfile(
      cleanUser,
      restoredProfile,
      { disabled: 'false', comment: updatedComment, preloadedSecret: liveSecret },
      options?.activeRouter
    );

    if (!syncRes.ok && ownerResellerId && walletChargedAmount > 0) {
      await refundResellerWallet({
        resellerId: ownerResellerId,
        amount: walletChargedAmount,
        subscriberUsername: cleanUser,
        profileName: restoredProfile,
        reason: syncRes.error || 'MikroTik /ppp/secret profile restore failed',
        performedBy: options?.performedBy || triggeredBy,
      });
      return {
        success: false,
        restoredProfile,
        kickedSessions: 0,
        newExpiryIso: rechargedExpiryYmd,
        walletChargedAmount: 0,
        error: `MikroTik restore failed (${syncRes.error || 'Router unreachable'}). Rs. ${walletChargedAmount.toLocaleString()} was automatically refunded to your wallet.`,
      };
    }

    previousProfile =
      syncRes.previousProfile ||
      ((userRecord as any)?.billing_status === 'SUSPENDED_EXPIRED' ||
      (userRecord as any)?.billing_status === 'PENDING_RECHARGE'
        ? options?.expiryProfileName || 'EXPIRED-16-POOL'
        : null);

    // 3. Update Supabase (+1 calendar month prepaid expiry, ACTIVE status, clear grace/suspension, persist active profile & real billing day, apply & clear scheduled_plan)
    if (userRecord?.id) {
      const resolvedAppliedRate = scheduledPlan
        ? scheduledPlanRate && scheduledPlanRate > 0
          ? scheduledPlanRate
          : resolvePackageRate(restoredProfile)
        : undefined;
      const clearedPerms = scheduledPlan
        ? buildScheduledAndCreditPermissionsPatch((userRecord as any).permissions, {
            scheduledPlan: null,
            scheduledPlanRate: null,
          })
        : undefined;

      await safeUpdatePortalUserFields(
        userRecord.id,
        {
          account_status: 'ACTIVE',
          billing_status: 'ACTIVE',
          is_suspended: false,
          shifted_to_next_month: false,
          grace_until: null,
          grace_ends_at: null,
          last_restored_at: nowIso,
          expiry_date: finalExpiryIso,
          billing_anchor_day: anchorDay,
          billing_day: anchorDay,
          next_billing_date: rechargedExpiryYmd,
          original_package_profile: restoredProfile,
          package_name: restoredProfile,
          package_profile_name: restoredProfile,
          package_speed: restoredProfile,
          ...(scheduledPlan
            ? {
                scheduled_plan: null,
                ...(resolvedAppliedRate ? { package_rate: resolvedAppliedRate, monthly_fee: resolvedAppliedRate, commercial_rate: resolvedAppliedRate } : {}),
                ...(clearedPerms ? { permissions: clearedPerms } : {}),
              }
            : {}),
        },
        {
          account_status: 'ACTIVE',
          billing_status: 'ACTIVE',
          grace_ends_at: null,
          last_restored_at: nowIso,
          expiry_date: finalExpiryIso,
          billing_anchor_day: anchorDay,
          next_billing_date: rechargedExpiryYmd,
          original_package_profile: restoredProfile,
          package_profile_name: restoredProfile,
          ...(clearedPerms ? { permissions: clearedPerms } : {}),
        },
        {
          account_status: 'ACTIVE',
          expiry_date: rechargedExpiryYmd,
        }
      ).catch(() => {});
    }

    // 4. Kick any stale or Expiry-Pool active PPPoE session so CPE reconnects immediately on active speed pool
    const kickedSessions = await kickMikrotikActiveSessionForUser(
      cleanUser,
      options?.activeRouter,
      options?.preloadedActive
    );

    // 5. Write permanent audit log entry (includes [INV_NO:...|PREV_EXP:...|PREV_STATUS:...] snapshot)
    try {
      const snapshotTag = `[INV_NO:${options?.invoiceNo || ''}|PREV_EXP:${
        capturedPrevExpiryDate || 'NONE'
      }|PREV_STATUS:${capturedPrevStatus || 'ACTIVE'}]`;
      await supabase.from('expiry_audit_logs').insert([
        {
          subscriber_id: subscriberId,
          username: cleanUser,
          action_type: 'RESTORED_ON_PAYMENT',
          previous_profile: previousProfile,
          applied_profile: restoredProfile,
          triggered_by: triggeredBy,
          notes: `${
            options?.notes ||
            `Atomic ${
              isCustomNonMonthlyDays
                ? `${rawDaysParam}-day`
                : `+${rechargeMonths} calendar month`
            } prepaid recharge: valid until ${rechargedExpiryYmd}, profile=${restoredProfile}, kicked=${kickedSessions}`
          } ${snapshotTag}`,
          created_at: nowIso,
        },
      ]);
    } catch {}

    // 5b. Restore & audit EVERY sibling account covered by the invoice's `invoice_items` or `billing_group_id`
    let resolvedConsolidatedItems: WhatsAppConsolidatedLineItem[] = Array.isArray(options?.consolidatedItems)
      ? options.consolidatedItems
      : [];
    let resolvedInvoiceId: string | null = options?.invoiceId ? String(options.invoiceId) : null;
    let resolvedBillingGroupId: string | null = String((userRecord as any)?.billing_group_id || '').trim() || null;
    let fetchedInvRow: Record<string, any> | null = null;

    if (options?.invoiceNo || resolvedInvoiceId) {
      try {
        const invQuery = resolvedInvoiceId
          ? supabase
              .from('invoices')
              .select('id, billing_group_id, amount, base_amount, discount_amount, material_charges, notes')
              .eq('id', resolvedInvoiceId)
              .limit(1)
              .maybeSingle()
          : supabase
              .from('invoices')
              .select('id, billing_group_id, amount, base_amount, discount_amount, material_charges, notes')
              .eq('invoice_no', options!.invoiceNo!)
              .limit(1)
              .maybeSingle();
        const { data: invRow } = await invQuery;
        if (invRow) {
          fetchedInvRow = invRow as Record<string, any>;
          if (!resolvedInvoiceId && fetchedInvRow.id) resolvedInvoiceId = String(fetchedInvRow.id);
          if (!resolvedBillingGroupId && fetchedInvRow.billing_group_id) {
            resolvedBillingGroupId = String(fetchedInvRow.billing_group_id).trim() || null;
          }
        }
      } catch {}
    }

    if (resolvedConsolidatedItems.length === 0 && resolvedInvoiceId) {
      resolvedConsolidatedItems = await fetchInvoiceItemsForInvoice(supabase, resolvedInvoiceId).catch(() => []);
    }

    const groupUsernames = new Set<string>(
      extractPackageUsernamesFromInvoiceItems(resolvedConsolidatedItems, cleanUser)
    );
    if (resolvedBillingGroupId) {
      try {
        const { data: siblingRows } = await supabase
          .from('portal_users')
          .select('username')
          .eq('billing_group_id', resolvedBillingGroupId);
        for (const s of siblingRows || []) {
          const u = String((s as any)?.username || '').trim().toLowerCase();
          if (u) groupUsernames.add(u);
        }
      } catch {}
    }

    for (const memberUsername of groupUsernames) {
      if (!memberUsername || memberUsername === cleanUser) continue;
      try {
        const { data: memberRow } = await supabase
          .from('portal_users')
          .select('*')
          .ilike('username', memberUsername)
          .limit(1)
          .maybeSingle();
        const mPrevExp = extractYmdString((memberRow as any)?.expiry_date || (memberRow as any)?.next_billing_date);
        const mPrevStatus = memberRow
          ? String((memberRow as any)?.account_status || 'ACTIVE').trim().toUpperCase()
          : 'ACTIVE';
        const mLiveSecret =
          options?.preloadedSecrets?.find(
            (s) => String(s?.name || '').trim().toLowerCase() === memberUsername
          ) || null;
        const mProfile = resolveExactSubscriberProfile({
          liveSecret: mLiveSecret,
          subscriber: memberRow as any,
          mikrotikProfiles,
          expiryProfileName: options?.expiryProfileName,
        });
        const mComment = upsertOrigPkgAndExpiryComment(mLiveSecret?.comment, {
          profileName: !isExpiryOrBlockedProfile(mProfile, options?.expiryProfileName) ? mProfile : undefined,
          expiryYmd: rechargedExpiryYmd,
        });
        await syncMikrotikSecretProfile(
          memberUsername,
          mProfile,
          { disabled: 'false', comment: mComment, preloadedSecret: mLiveSecret },
          options?.activeRouter
        ).catch(() => {});
        const mKicked = await kickMikrotikActiveSessionForUser(
          memberUsername,
          options?.activeRouter,
          options?.preloadedActive
        ).catch(() => 0);

        if (memberRow?.id) {
          await safeUpdatePortalUserFields(
            String(memberRow.id),
            {
              account_status: 'ACTIVE',
              billing_status: 'ACTIVE',
              is_suspended: false,
              shifted_to_next_month: false,
              grace_until: null,
              grace_ends_at: null,
              last_restored_at: nowIso,
              expiry_date: finalExpiryIso,
              billing_anchor_day: anchorDay,
              billing_day: anchorDay,
              next_billing_date: rechargedExpiryYmd,
              original_package_profile: mProfile,
              package_name: mProfile,
              package_profile_name: mProfile,
              package_speed: mProfile,
            },
            {
              account_status: 'ACTIVE',
              billing_status: 'ACTIVE',
              grace_ends_at: null,
              last_restored_at: nowIso,
              expiry_date: finalExpiryIso,
              billing_anchor_day: anchorDay,
              next_billing_date: rechargedExpiryYmd,
              original_package_profile: mProfile,
              package_profile_name: mProfile,
            },
            {
              account_status: 'ACTIVE',
              expiry_date: rechargedExpiryYmd,
            }
          ).catch(() => {});
        }

        const mSnap = `[INV_NO:${options?.invoiceNo || ''}|PREV_EXP:${mPrevExp || 'NONE'}|PREV_STATUS:${mPrevStatus}]`;
        await supabase.from('expiry_audit_logs').insert([
          {
            subscriber_id: memberRow?.id || null,
            username: memberUsername,
            action_type: 'RESTORED_ON_PAYMENT',
            previous_profile: mLiveSecret?.profile || options?.expiryProfileName || null,
            applied_profile: mProfile,
            triggered_by: triggeredBy,
            notes: `Consolidated group payment restore for #${options?.invoiceNo || 'GROUP'}: valid until ${rechargedExpiryYmd}, profile=${mProfile}, kicked=${mKicked} ${mSnap}`,
            created_at: nowIso,
          },
        ]);
      } catch {}
    }

    // 6. Zero-click background WhatsApp Paid Receipt & Monthly Recharge Confirmation (ONE message per group)
    if (!options?.skipAutoWhatsapp && typeof window !== 'undefined') {
      const subData = userRes?.data as any;
      let waMaterialCharges = Math.max(0, Math.round(Number(options?.materialCharges ?? 0)));
      let waTotalAmount = Math.max(0, Math.round(Number(options?.totalAmount ?? options?.amountPaid ?? 0)));
      let waBaseAmount = Math.max(0, Math.round(Number(options?.baseAmount ?? 0)));
      if (fetchedInvRow) {
        const parsedMat = extractMaterialChargesFromInvoice(fetchedInvRow as any);
        if (waMaterialCharges === 0 && parsedMat > 0) waMaterialCharges = Math.round(parsedMat);
        if (waTotalAmount === 0 && Number(fetchedInvRow.amount) > 0) {
          waTotalAmount = Math.round(Number(fetchedInvRow.amount));
        }
        if (waBaseAmount === 0) {
          waBaseAmount = resolvePackagePriceFromInvoice(fetchedInvRow as any, waTotalAmount, waMaterialCharges);
        }
      }
      const paidVal = options?.amountPaid ?? (waTotalAmount > 0 ? waTotalAmount : Number(subData?.monthly_fee || 0));
      void triggerAutoWhatsAppNotification({
        eventType: 'PAYMENT_RESTORED',
        subscriberUsername: cleanUser,
        subscriber: subData || { username: cleanUser },
        messageVars: {
          subscriberName: subData?.full_name || cleanUser,
          username: cleanUser,
          phone: subData?.phone || undefined,
          packageName: restoredProfile,
          amountPaid: paidVal,
          totalAmount: waTotalAmount > 0 ? waTotalAmount : paidVal,
          baseAmount: waBaseAmount > 0 ? waBaseAmount : undefined,
          materialCharges: waMaterialCharges > 0 ? waMaterialCharges : undefined,
          remainingBalance: 0,
          invoiceNo: options?.invoiceNo,
          paymentMethod: options?.paymentMethod || 'Verified Payment',
          expiryDate: rechargedExpiryYmd,
          anchoredDueDate: anchoredFromDueDate || undefined,
          consolidatedItems: resolvedConsolidatedItems.length > 0 ? resolvedConsolidatedItems : undefined,
        },
      });
    }

    return {
      success: true,
      restoredProfile,
      kickedSessions,
      newExpiryIso: rechargedExpiryYmd,
      previousExpiryDate: capturedPrevExpiryDate,
      previousStatus: capturedPrevStatus,
      anchoredFromDueDate,
      validitySummary,
      walletChargedAmount,
    };
  } catch (err) {
    console.warn('restoreSubscriberOnInvoicePaid notice:', err);
    return {
      success: false,
      restoredProfile,
      kickedSessions: 0,
      newExpiryIso: rechargedExpiryYmd,
      anchoredFromDueDate,
      validitySummary,
    };
  }
}

/**
 * Fetches live PPPoE profiles (/ppp/profile) & secrets (/ppp/secret) directly from the connected MikroTik RouterOS.
 */
export async function fetchLiveMikrotikProfilesAndSecrets(
  activeRouter?: RouterAuthInfo
): Promise<{
  ok: boolean;
  profiles: Array<{ name: string; rateLimit?: string }>;
  secrets: Array<Record<string, any>>;
}> {
  try {
    const [profRes, secRes] = await Promise.all([
      safeMikrotikFetch('/api/mikrotik/ppp/profile', {}, activeRouter).catch(() => null),
      safeMikrotikFetch('/api/mikrotik/ppp/secret', {}, activeRouter).catch(() => null),
    ]);

    const rawProfiles = profRes && profRes.ok ? await profRes.json().catch(() => []) : [];
    const profilesMap = new Map<string, { name: string; rateLimit?: string }>();
    if (Array.isArray(rawProfiles)) {
      for (const p of rawProfiles) {
        const name = String(p?.name || '').trim();
        if (!name) continue;
        const low = name.toLowerCase();
        if (!profilesMap.has(low)) {
          const rl = String(p?.['rate-limit'] || p?.rateLimit || '').trim();
          profilesMap.set(low, { name, rateLimit: rl || undefined });
        }
      }
    }

    const rawSecrets = secRes && secRes.ok ? await secRes.json().catch(() => []) : [];
    const secrets = Array.isArray(rawSecrets) ? rawSecrets : [];

    return {
      ok: Boolean((profRes && profRes.ok) || (secRes && secRes.ok)),
      profiles: Array.from(profilesMap.values()),
      secrets,
    };
  } catch {
    return { ok: false, profiles: [], secrets: [] };
  }
}

/**
 * Extracts a missing column name from PostgREST (PGRST204) or PostgreSQL (42703) error messages.
 */
function extractMissingInvoiceCol(error: any): string | null {
  const msg = String(error?.message || error?.details || error?.hint || '');
  const match =
    msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
    msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+of\s+relation/i) ||
    msg.match(/column\s+[a-zA-Z0-9_]+\.["']?([a-zA-Z0-9_]+)["']?\s+does not exist/i) ||
    msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+does not exist/i);
  return match?.[1] || null;
}

const CORE_INVOICE_COLS = new Set([
  'invoice_no',
  'subscriber_username',
  'amount',
  'status',
  'due_date',
]);

const OPTIONAL_INVOICE_COLS = new Set([
  'billing_month',
  'notes',
  'package_profile',
  'package_name',
  'shifted_to_next_month',
  'sub_dealer_id',
  'dealer_id',
  'created_by_id',
  'subscriber_id',
  'tenant_id',
  'base_amount',
  'material_charges',
  'billing_group_id',
  'discount_amount',
  'net_amount',
  'auto_generated',
  'payment_date',
  'paid_at',
  'paid_amount',
  'payment_method',
  'cycle_day',
  'billing_cycle_day',
  'assigned_agent',
  'assigned_agent_id',
  'assigned_agent_name',
  'next_due_date',
  'previous_expiry_date',
  'previous_status',
]);

/**
 * Updates an invoice row in Supabase, automatically stripping any missing optional columns
 * (such as `billing_month`, `notes`, `package_profile`, `payment_date`, etc.) if the live
 * PostgreSQL `invoices` table schema cache has not applied all migrations yet.
 */
export async function safeUpdateInvoiceInSupabase(
  matcher: { id?: string; invoiceNo?: string },
  payload: Record<string, any>
): Promise<{ error: any; strippedColumns?: string[] }> {
  const applyMatcher = (q: any) => {
    if (matcher.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(matcher.id)) {
      return q.eq('id', matcher.id);
    }
    if (matcher.invoiceNo) {
      return q.eq('invoice_no', matcher.invoiceNo);
    }
    if (matcher.id) {
      return q.eq('id', matcher.id);
    }
    return q;
  };

  const working: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) working[k] = v;
  }
  const strippedColumns: string[] = [];
  let lastError: any = null;

  for (let attempt = 0; attempt < 20; attempt++) {
    if (Object.keys(working).length === 0) {
      return { error: null, strippedColumns };
    }
    const { error } = await applyMatcher(supabase.from('invoices').update(working as any));
    if (!error) return { error: null, strippedColumns };
    lastError = error;

    const missingCol = extractMissingInvoiceCol(error);
    const isSchemaErr = isMissingTableOrColumnError(error) || Boolean(missingCol);
    if (!isSchemaErr) {
      return { error, strippedColumns };
    }

    if (missingCol && missingCol in working && (OPTIONAL_INVOICE_COLS.has(missingCol) || !CORE_INVOICE_COLS.has(missingCol))) {
      strippedColumns.push(missingCol);
      delete working[missingCol];
      continue;
    }

    let removedAny = false;
    for (const col of OPTIONAL_INVOICE_COLS) {
      if (col in working) {
        strippedColumns.push(col);
        delete working[col];
        removedAny = true;
      }
    }
    if (!removedAny) {
      return { error, strippedColumns };
    }
  }

  return { error: lastError, strippedColumns };
}

/**
 * Inserts an invoice row into Supabase, automatically stripping any missing optional columns
 * (`billing_month`, `notes`, `package_profile`, `base_amount`, `discount_amount`, `net_amount`, etc.)
 * if the live PostgreSQL `invoices` schema cache lacks them.
 */
export async function safeInsertInvoiceInSupabase(
  payload: Record<string, any>
): Promise<{ data: any; error: any }> {
  const working: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) working[k] = v;
  }

  let lastResult: { data: any; error: any } = { data: null, error: null };

  for (let attempt = 0; attempt < 20; attempt++) {
    const { data, error } = await supabase
      .from('invoices')
      .insert([working as any])
      .select()
      .maybeSingle();

    if (!error) return { data, error: null };
    lastResult = { data, error };

    const missingCol = extractMissingInvoiceCol(error);
    const isSchemaErr = isMissingTableOrColumnError(error) || Boolean(missingCol);
    if (!isSchemaErr) {
      break;
    }

    if (missingCol && missingCol in working && (OPTIONAL_INVOICE_COLS.has(missingCol) || !CORE_INVOICE_COLS.has(missingCol))) {
      if (missingCol === 'sub_dealer_id' && working.sub_dealer_id && 'dealer_id' in working) {
        working.dealer_id = working.sub_dealer_id;
      }
      delete working[missingCol];
      continue;
    }

    let strippedAny = false;
    for (const col of OPTIONAL_INVOICE_COLS) {
      if (col in working) {
        delete working[col];
        strippedAny = true;
      }
    }
    if (strippedAny) continue;

    break;
  }

  return lastResult;
}

/**
 * Saves the selected MikroTik package profile onto the subscriber in Supabase (`original_package_profile`,
 * `package_name`, `package_profile_name`) and, when the invoice is PAID (changed to Paid or already Paid),
 * immediately sets the subscriber's MikroTik `/ppp/secret` profile to that exact profile and kicks any active
 * `16.16.16.0/24` session so their internet runs on that exact package right away.
 */
export async function syncSubscriberPackageAndRestoreIfPaid(params: {
  username: string;
  selectedProfile: string;
  isPaid: boolean;
  invoiceNo?: string;
  amountPaid?: number;
  paymentMethod?: string;
  paymentDate?: string | Date | null;
  invoiceDueDate?: string | null;
  customExpiryDate?: string | null;
  skipAutoWhatsapp?: boolean;
  triggeredBy?: 'ADMIN' | 'AGENT_PAYMENT_SYNC' | 'CRON_2PM';
  activeRouter?: RouterAuthInfo;
  preloadedSecrets?: Array<Record<string, any>>;
  preloadedActive?: Array<Record<string, any>>;
}): Promise<{
  subscriberUpdated: boolean;
  mikrotikUpdated: boolean;
  kickedSessions: number;
  appliedProfile: string;
  newExpiryIso?: string;
  previousExpiryDate?: string | null;
  previousStatus?: string | null;
  insufficientWalletFunds?: boolean;
  error?: string;
}> {
  const cleanUser = String(params.username || '').trim().toLowerCase();
  const cleanProfile = String(params.selectedProfile || '').trim();
  const nowIso = new Date().toISOString();

  if (!cleanUser || !cleanProfile) {
    return {
      subscriberUpdated: false,
      mikrotikUpdated: false,
      kickedSessions: 0,
      appliedProfile: cleanProfile,
    };
  }

  let subscriberUpdated = false;
  let mikrotikUpdated = false;
  let kickedSessions = 0;
  let subscriberId: string | null = null;
  let newExpiryIso: string | undefined;
  let previousExpiryDate: string | null = null;
  let previousStatus: string | null = null;

  try {
    const { data: userRow } = await supabase
      .from('portal_users')
      .select(
        'id, full_name, phone, monthly_fee, installation_date, created_at, expiry_date, next_billing_date, billing_cycle_mode, billing_anchor_day, billing_status, account_status, dealer_id, sub_dealer_id, is_suspended'
      )
      .ilike('username', cleanUser)
      .limit(1)
      .maybeSingle();

    previousExpiryDate = extractYmdString(
      (userRow as any)?.expiry_date || (userRow as any)?.next_billing_date || undefined
    );
    previousStatus = userRow
      ? String(
          (userRow as any)?.account_status ||
            ((userRow as any)?.is_suspended ||
            (userRow as any)?.billing_status === 'SUSPENDED_EXPIRED'
              ? 'EXPIRED'
              : 'ACTIVE')
        )
          .trim()
          .toUpperCase()
      : null;

    const isNonExpiry = !isExpiryOrBlockedProfile(cleanProfile);
    const ownerResellerId = resolveActiveResellerIdForSubscriber(userRow as any, getStoredUser());
    let walletChargedAmount = 0;

    if (params.isPaid && ownerResellerId && isNonExpiry) {
      const walletCheck = await checkAndDeductResellerWallet({
        resellerId: ownerResellerId,
        profileName: cleanProfile,
        subscriberUsername: cleanUser,
        txType: 'RENEWAL_DEDUCTION',
        notes: `Invoice ${params.invoiceNo || ''} marked PAID — ${cleanProfile}`.trim(),
      });
      if (!walletCheck.ok) {
        return {
          subscriberUpdated: false,
          mikrotikUpdated: false,
          kickedSessions: 0,
          appliedProfile: cleanProfile,
          insufficientWalletFunds: Boolean(walletCheck.insufficientFunds || walletCheck.tariffMissing),
          error: walletCheck.error || 'Insufficient Wallet Balance',
        };
      }
      walletChargedAmount = walletCheck.chargedAmount;
    }

    const liveSecret =
      params.preloadedSecrets?.find(
        (s) => String(s?.name || '').trim().toLowerCase() === cleanUser
      ) || null;

    if (params.isPaid) {
      // Compute exact +1 calendar month recharge validity preserving installation_date anchor day
      const installAnchorDay = resolveInstallationAnchorDay({
        installationDate: (userRow as any)?.installation_date,
        billingAnchorDay: (userRow as any)?.billing_anchor_day,
        createdAt: (userRow as any)?.created_at,
        expiryDate: (userRow as any)?.expiry_date || (userRow as any)?.next_billing_date,
        fallbackDate: params.paymentDate || new Date(),
      });
      const recharged = computeExactCalendarMonthRechargeExpiry({
        invoiceDueDateRaw: params.invoiceDueDate || null,
        currentExpiryRaw:
          (userRow as any)?.expiry_date || (userRow as any)?.next_billing_date || null,
        referenceDate: params.paymentDate || new Date(),
        customExpiryDate: params.customExpiryDate,
        installationDate: (userRow as any)?.installation_date || null,
        anchorDay: installAnchorDay,
        months: 1,
      });
      newExpiryIso = recharged.expiryYmd;

      const updatedComment = upsertOrigPkgAndExpiryComment(liveSecret?.comment, {
        profileName: isNonExpiry ? cleanProfile : undefined,
        expiryYmd: recharged.expiryYmd,
      });

      const mkRes: any = await syncMikrotikSecretProfile(
        cleanUser,
        cleanProfile,
        {
          disabled: 'false',
          comment: updatedComment,
          preloadedSecret: liveSecret,
        },
        params.activeRouter
      );
      mikrotikUpdated = mkRes.ok;

      if (!mkRes.ok && ownerResellerId && walletChargedAmount > 0) {
        await refundResellerWallet({
          resellerId: ownerResellerId,
          amount: walletChargedAmount,
          subscriberUsername: cleanUser,
          profileName: cleanProfile,
          reason: mkRes.error || 'MikroTik /ppp/secret profile update failed',
          performedBy: params.triggeredBy || 'ADMIN',
        });
        return {
          subscriberUpdated: false,
          mikrotikUpdated: false,
          kickedSessions: 0,
          appliedProfile: cleanProfile,
          error: `MikroTik update failed (${mkRes.error || 'Router unreachable'}). Rs. ${walletChargedAmount.toLocaleString()} was automatically refunded to wallet.`,
        };
      }

      if (userRow?.id) {
        subscriberId = String(userRow.id);
        await safeUpdatePortalUserFields(
          subscriberId,
          {
            original_package_profile: isNonExpiry ? cleanProfile : undefined,
            package_name: cleanProfile,
            package_profile_name: cleanProfile,
            package_speed: cleanProfile,
            is_suspended: false,
            shifted_to_next_month: false,
            billing_status: 'ACTIVE',
            account_status: 'ACTIVE',
            grace_until: null,
            grace_ends_at: null,
            last_restored_at: nowIso,
            expiry_date: recharged.expiryIso,
            next_billing_date: recharged.expiryYmd,
            billing_anchor_day: recharged.billingDay,
            billing_day: recharged.billingDay,
          },
          {
            original_package_profile: isNonExpiry ? cleanProfile : undefined,
            package_profile_name: cleanProfile,
            billing_status: 'ACTIVE',
            account_status: 'ACTIVE',
            grace_ends_at: null,
            last_restored_at: nowIso,
            expiry_date: recharged.expiryIso,
            billing_anchor_day: recharged.billingDay,
            next_billing_date: recharged.expiryYmd,
          },
          {
            package_profile_name: cleanProfile,
            account_status: 'ACTIVE',
            expiry_date: recharged.expiryYmd,
          }
        );
        subscriberUpdated = true;
      }

      kickedSessions = await kickMikrotikActiveSessionForUser(
        cleanUser,
        params.activeRouter,
        params.preloadedActive
      );

      try {
        const snapshotTag = `[INV_NO:${params.invoiceNo || ''}|PREV_EXP:${
          previousExpiryDate || 'NONE'
        }|PREV_STATUS:${previousStatus || 'ACTIVE'}]`;
        await supabase.from('expiry_audit_logs').insert([
          {
            subscriber_id: subscriberId,
            username: cleanUser,
            action_type: 'RESTORED_ON_PAYMENT',
            previous_profile: mkRes.previousProfile || null,
            applied_profile: cleanProfile,
            triggered_by: params.triggeredBy || 'ADMIN',
            notes: `Invoice ${params.invoiceNo ? `#${params.invoiceNo} ` : ''}saved as PAID -> +1M expiry (${recharged.expiryYmd}), MikroTik set to "${cleanProfile}" (kicked ${kickedSessions} session(s)). ${snapshotTag}`,
            created_at: nowIso,
          },
        ]);
      } catch {}

      if (!params.skipAutoWhatsapp && typeof window !== 'undefined') {
        void triggerAutoWhatsAppNotification({
          eventType: 'PAYMENT_RESTORED',
          subscriberUsername: cleanUser,
          subscriber: (userRow as any) || { username: cleanUser },
          messageVars: {
            subscriberName: (userRow as any)?.full_name || cleanUser,
            username: cleanUser,
            phone: (userRow as any)?.phone || undefined,
            packageName: cleanProfile,
            amountPaid: params.amountPaid ?? Number((userRow as any)?.monthly_fee || 0),
            remainingBalance: 0,
            invoiceNo: params.invoiceNo,
            paymentMethod: params.paymentMethod || 'Verified Payment',
            expiryDate: recharged.expiryYmd,
            anchoredDueDate:
              recharged.anchorSource === 'invoice_due_date' ? recharged.baseYmd : undefined,
          },
        });
      }
    } else if (userRow?.id && isNonExpiry) {
      subscriberId = String(userRow.id);
      await safeUpdatePortalUserFields(
        subscriberId,
        {
          original_package_profile: cleanProfile,
          package_name: cleanProfile,
          package_profile_name: cleanProfile,
        },
        {
          original_package_profile: cleanProfile,
          package_profile_name: cleanProfile,
        },
        {
          package_profile_name: cleanProfile,
        }
      );
      subscriberUpdated = true;
    }
  } catch (err) {
    console.warn('syncSubscriberPackageAndRestoreIfPaid notice:', err);
  }

  return {
    subscriberUpdated,
    mikrotikUpdated,
    kickedSessions,
    appliedProfile: cleanProfile,
    newExpiryIso,
    previousExpiryDate,
    previousStatus,
  };
}

/**
 * Automatic Subscriber Validity, Status & Ledger Rollback when a PAID (or extended/PARTIAL) invoice
 * is deleted or reverted back to DUE / OVERDUE / UNPAID:
 * 1. Voids linked `payment_transactions` (and `billing_ledger` if present) so Total Received,
 *    Daily Cash Report, and Profit Ledger roll back accurately.
 * 2. Restores `portal_users.expiry_date` back to `invoice.previous_expiry_date` (or backup snapshot
 *    in `expiry_audit_logs`, or subtracts 1 exact calendar month on legacy PAID invoices).
 * 3. Re-evaluates active vs. expired status against today's PKT date (and `previous_status`)
 *    and syncs MikroTik PPPoE secret profile / active session if expired.
 */
export async function rollbackSubscriberValidityOnInvoiceRevertOrDelete(params: {
  invoice: Partial<SupabaseInvoice> & Record<string, any>;
  mode: 'delete' | 'revert';
  deleteLinkedPayments?: boolean;
  activeRouter?: RouterAuthInfo;
  expiryProfileName?: string;
}): Promise<{
  rolledBack: boolean;
  restoredExpiryYmd: string | null;
  restoredStatus: string | null;
  deletedPaymentsCount: number;
  mikrotikSynced: boolean;
}> {
  const inv = params.invoice || {};
  const invoiceId = String(inv.id || '').trim();
  const invNo = String(inv.invoice_no || '').trim();
  const cleanUser = String(inv.subscriber_username || '').trim().toLowerCase();
  const invStatusUpper = String(inv.status || '').trim().toUpperCase();
  const explicitPrevYmd = extractYmdString(inv.previous_expiry_date || undefined);
  const explicitPrevStatus = inv.previous_status
    ? String(inv.previous_status).trim().toUpperCase()
    : null;

  const isPaidOrPartial = invStatusUpper === 'PAID' || invStatusUpper === 'PARTIAL';
  const shouldVoidPayments =
    params.mode === 'revert'
      ? isPaidOrPartial
      : params.deleteLinkedPayments !== false && (isPaidOrPartial || Boolean(params.deleteLinkedPayments));

  let deletedPaymentsCount = 0;
  if (invoiceId && shouldVoidPayments) {
    try {
      const { data: linkedTxs } = await supabase
        .from('payment_transactions')
        .select('id, collected_by_id, amount_paid')
        .eq('invoice_id', invoiceId);

      if (Array.isArray(linkedTxs) && linkedTxs.length > 0) {
        const agentDeductions = new Map<string, number>();
        for (const tx of linkedTxs) {
          const cid = String((tx as any)?.collected_by_id || '').trim();
          const amt = Number((tx as any)?.amount_paid || 0);
          if (cid && amt > 0) {
            agentDeductions.set(cid, (agentDeductions.get(cid) || 0) + amt);
          }
        }
        const { data: delRows } = await supabase
          .from('payment_transactions')
          .delete()
          .eq('invoice_id', invoiceId)
          .select('id');
        deletedPaymentsCount = Array.isArray(delRows) ? delRows.length : linkedTxs.length;

        for (const [collectorId, totalAmt] of agentDeductions.entries()) {
          try {
            const { data: collectorRow } = await supabase
              .from('portal_users')
              .select('id, role, cash_in_hand')
              .eq('id', collectorId)
              .maybeSingle();
            if (collectorRow && String((collectorRow as any).role || '').toUpperCase() === 'AGENT') {
              const curCash = Number((collectorRow as any).cash_in_hand) || 0;
              await supabase
                .from('portal_users')
                .update({ cash_in_hand: Math.max(0, curCash - totalAmt) })
                .eq('id', collectorRow.id);
            }
          } catch {}
        }
      }
    } catch {}

    try {
      await supabase.from('billing_ledger').delete().eq('invoice_id', invoiceId);
    } catch {}
  }

  // Only roll back subscriber expiry/status if invoice was PAID or carried an explicit pre-recharge snapshot
  const hadRechargeApplied = invStatusUpper === 'PAID' || Boolean(explicitPrevYmd);
  if (!hadRechargeApplied || !cleanUser) {
    return {
      rolledBack: false,
      restoredExpiryYmd: null,
      restoredStatus: null,
      deletedPaymentsCount,
      mikrotikSynced: false,
    };
  }

  let snapshotPrevExpiry: string | null = explicitPrevYmd;
  let snapshotPrevStatus: string | null = explicitPrevStatus;

  if (!snapshotPrevExpiry && invNo) {
    try {
      const { data: auditRows } = await supabase
        .from('expiry_audit_logs')
        .select('notes')
        .ilike('username', cleanUser)
        .ilike('notes', `%INV_NO:${invNo}|%`)
        .order('created_at', { ascending: false })
        .limit(3);
      for (const row of auditRows || []) {
        const noteStr = String((row as any)?.notes || '');
        const match = noteStr.match(/\[INV_NO:[^|]*\|PREV_EXP:([^|\]]+)\|PREV_STATUS:([^\]]+)\]/i);
        if (match) {
          const parsedExp = extractYmdString(match[1] === 'NONE' ? undefined : match[1]);
          if (parsedExp) snapshotPrevExpiry = parsedExp;
          if (!snapshotPrevStatus && match[2]) {
            snapshotPrevStatus = String(match[2]).trim().toUpperCase();
          }
          break;
        }
      }
    } catch {}
  }

  const { data: userRow } = await supabase
    .from('portal_users')
    .select('*')
    .ilike('username', cleanUser)
    .limit(1)
    .maybeSingle();

  const currentSubExpiry = extractYmdString(
    (userRow as any)?.expiry_date || (userRow as any)?.next_billing_date || undefined
  );
  const anchorOverride = resolveInstallationAnchorDay({
    installationDate: (userRow as any)?.installation_date,
    billingAnchorDay: (userRow as any)?.billing_anchor_day || inv.cycle_day,
    createdAt: (userRow as any)?.created_at,
    expiryDate: currentSubExpiry || inv.due_date,
  });

  const restoredExpiryYmd =
    snapshotPrevExpiry ||
    subtractOneCalendarMonth(
      currentSubExpiry || extractYmdString(inv.due_date || undefined) || getTodayPktDateKey(),
      anchorOverride
    );

  const todayPkt = getTodayPktDateKey();
  const isDateExpired = restoredExpiryYmd < todayPkt;
  const prevUpper = String(snapshotPrevStatus || '').trim().toUpperCase();
  const shouldBeExpiredOrSuspended =
    isDateExpired ||
    prevUpper === 'EXPIRED' ||
    prevUpper === 'SUSPENDED' ||
    prevUpper === 'SUSPENDED_EXPIRED';

  const restoredAccountStatus: 'ACTIVE' | 'EXPIRED' | 'SUSPENDED' =
    prevUpper === 'SUSPENDED'
      ? 'SUSPENDED'
      : shouldBeExpiredOrSuspended
      ? 'EXPIRED'
      : 'ACTIVE';
  const restoredBillingStatus = shouldBeExpiredOrSuspended ? 'SUSPENDED_EXPIRED' : 'ACTIVE';
  const restoredDay = (userRow as any)?.installation_date
    ? anchorOverride
    : Number(restoredExpiryYmd.slice(8, 10)) || anchorOverride;
  const restoredExpiryIso = `${restoredExpiryYmd}T14:00:00+05:00`;

  if (userRow?.id) {
    await safeUpdatePortalUserFields(
      String(userRow.id),
      {
        expiry_date: restoredExpiryIso,
        next_billing_date: restoredExpiryYmd,
        billing_anchor_day: restoredDay,
        billing_day: restoredDay,
        account_status: restoredAccountStatus,
        billing_status: restoredBillingStatus,
        is_suspended: shouldBeExpiredOrSuspended,
        shifted_to_next_month: false,
      },
      {
        expiry_date: restoredExpiryIso,
        next_billing_date: restoredExpiryYmd,
        billing_anchor_day: restoredDay,
        account_status: restoredAccountStatus,
        billing_status: restoredBillingStatus,
      },
      {
        expiry_date: restoredExpiryYmd,
        account_status: restoredAccountStatus,
      }
    ).catch(() => {});
  }

  let mikrotikSynced = false;
  try {
    const secRes = await safeMikrotikFetch(
      `/api/mikrotik/ppp/secret?name=${encodeURIComponent(cleanUser)}`,
      {},
      params.activeRouter
    ).catch(() => null);
    const secList = secRes && secRes.ok ? await secRes.json().catch(() => []) : [];
    const liveSecret = Array.isArray(secList)
      ? secList.find((s: any) => String(s?.name || '').trim().toLowerCase() === cleanUser) || null
      : null;

    if (liveSecret) {
      const expiryPool =
        params.expiryProfileName ||
        (await fetchConfiguredExpiryProfileName().catch(() => 'EXPIRED-16-POOL')) ||
        'EXPIRED-16-POOL';
      const origPkg =
        extractOrigPkgFromComment(liveSecret.comment, expiryPool) ||
        (userRow as any)?.original_package_profile ||
        (userRow as any)?.package_profile_name ||
        (userRow as any)?.package_speed ||
        (!isExpiryOrBlockedProfile(liveSecret.profile, expiryPool) ? liveSecret.profile : '') ||
        '';
      const updatedComment = upsertOrigPkgAndExpiryComment(liveSecret.comment, {
        profileName: origPkg || undefined,
        expiryYmd: restoredExpiryYmd,
      });

      if (shouldBeExpiredOrSuspended) {
        const mkRes = await syncMikrotikSecretProfile(
          cleanUser,
          expiryPool,
          {
            disabled: restoredAccountStatus === 'SUSPENDED' ? 'true' : 'false',
            comment: updatedComment,
            preloadedSecret: liveSecret,
          },
          params.activeRouter
        );
        mikrotikSynced = Boolean(mkRes.ok);
        await kickMikrotikActiveSessionForUser(cleanUser, params.activeRouter).catch(() => {});
      } else if (origPkg) {
        const mkRes = await syncMikrotikSecretProfile(
          cleanUser,
          origPkg,
          {
            disabled: 'false',
            comment: updatedComment,
            preloadedSecret: liveSecret,
          },
          params.activeRouter
        );
        mikrotikSynced = Boolean(mkRes.ok);
      }
    }
  } catch {}

  await safeInsertExpiryAuditLog({
    subscriber_id: userRow?.id ? String(userRow.id) : null,
    username: cleanUser,
    action_type:
      params.mode === 'delete' ? 'ROLLBACK_ON_INVOICE_DELETE' : 'ROLLBACK_ON_INVOICE_REVERT',
    applied_profile: restoredAccountStatus,
    triggered_by: 'ADMIN',
    notes: `Invoice ${invNo ? `#${invNo} ` : ''}${
      params.mode === 'delete' ? 'deleted' : 'reverted to DUE'
    } -> rolled back expiry to ${restoredExpiryYmd} (${restoredAccountStatus}), voided ${deletedPaymentsCount} receipt(s).`,
  });

  return {
    rolledBack: true,
    restoredExpiryYmd,
    restoredStatus: restoredAccountStatus,
    deletedPaymentsCount,
    mikrotikSynced,
  };
}

export interface BulkActivateSubscriberInput {
  id?: string | null;
  username: string;
  original_package_profile?: string | null;
  package_name?: string | null;
  package_profile_name?: string | null;
  package_speed?: string | null;
  isSyntheticRecord?: boolean;
}

/**
 * Bulk Activate / Restore selected subscribers:
 * Reads ORIG_PKG:<exact_profile> from live MikroTik secret comment (or Supabase original_package_profile),
 * restores MikroTik /ppp/secret profile + kicks active 16.16.16.x sessions, sets is_suspended = false in Supabase,
 * and logs each restoration in expiry_audit_logs.
 */
export async function bulkActivateSubscribers(params: {
  subscribers: BulkActivateSubscriberInput[];
  activeRouter?: RouterAuthInfo;
  expiryProfileName?: string;
  triggeredBy?: 'ADMIN' | 'AGENT_PAYMENT_SYNC' | 'CRON_2PM';
  notesPrefix?: string;
  onProgress?: (current: number, total: number, username: string) => void;
}): Promise<{
  restoredCount: number;
  failedCount: number;
  kickedSessions: number;
  results: Array<{ username: string; profile: string; ok: boolean; kicked: number; error?: string }>;
}> {
  const { subscribers, activeRouter, expiryProfileName, triggeredBy = 'ADMIN', onProgress } = params;
  const total = subscribers.length;
  if (total === 0) {
    return { restoredCount: 0, failedCount: 0, kickedSessions: 0, results: [] };
  }

  // Prefetch live MikroTik profiles, secrets, and active sessions once
  const [profRes, secRes, actRes] = await Promise.all([
    safeMikrotikFetch('/api/mikrotik/ppp/profile', {}, activeRouter).catch(() => null),
    safeMikrotikFetch('/api/mikrotik/ppp/secret', {}, activeRouter).catch(() => null),
    safeMikrotikFetch('/api/mikrotik/ppp/active', {}, activeRouter).catch(() => null),
  ]);

  const rawProfiles = profRes && profRes.ok ? await profRes.json().catch(() => []) : [];
  const mikrotikProfiles: string[] = Array.isArray(rawProfiles)
    ? Array.from(new Set(rawProfiles.map((p: any) => String(p?.name || '').trim()).filter(Boolean)))
    : [];

  const rawSecrets = secRes && secRes.ok ? await secRes.json().catch(() => []) : [];
  const secretsList = Array.isArray(rawSecrets) ? rawSecrets : [];
  const secretByUser = new Map<string, Record<string, any>>();
  for (const s of secretsList) {
    const key = String(s?.name || '').trim().toLowerCase();
    if (key) secretByUser.set(key, s);
  }

  const rawActive = actRes && actRes.ok ? await actRes.json().catch(() => []) : [];
  const activeList = Array.isArray(rawActive) ? rawActive : [];

  let restoredCount = 0;
  let failedCount = 0;
  let totalKicked = 0;
  const results: Array<{ username: string; profile: string; ok: boolean; kicked: number; error?: string }> = [];
  const nowIso = new Date().toISOString();

  for (let i = 0; i < total; i++) {
    const sub = subscribers[i];
    const uname = String(sub.username || '').trim().toLowerCase();
    onProgress?.(i + 1, total, uname);
    if (!uname) continue;

    try {
      const liveSecret = secretByUser.get(uname) || null;
      const origCommentPkg = extractOrigPkgFromComment(liveSecret?.comment, expiryProfileName);
      const targetProfile = origCommentPkg
        ? resolveExactSubscriberProfile({
            liveSecret: { ...liveSecret, profile: origCommentPkg },
            subscriber: sub,
            mikrotikProfiles,
            expiryProfileName,
          }) || origCommentPkg
        : resolveExactSubscriberProfile({
            liveSecret,
            subscriber: sub,
            mikrotikProfiles,
            expiryProfileName,
          });

      // 0. Enforce Strict Prepaid Reseller Wallet Payment Gate if subscriber is owned by a Dealer / Sub-Dealer
      let ownerResellerId: string | null = resolveActiveResellerIdForSubscriber(sub as any, null);
      if (!ownerResellerId) {
        const { data: ownerRow } = await supabase
          .from('portal_users')
          .select('sub_dealer_id, dealer_id, monthly_fee')
          .ilike('username', uname)
          .limit(1)
          .maybeSingle();
        ownerResellerId = resolveActiveResellerIdForSubscriber(ownerRow as any, getStoredUser());
      }
      let chargedAmount = 0;
      if (ownerResellerId && !isExpiryOrBlockedProfile(targetProfile, expiryProfileName)) {
        const walletRes = await checkAndDeductResellerWallet({
          resellerId: ownerResellerId,
          profileName: targetProfile,
          subscriberUsername: uname,
          txType: 'RENEWAL_DEDUCTION',
          performedBy: triggeredBy,
          notes: `Bulk activate renewal for @${uname} (${targetProfile})`,
        });
        if (!walletRes.ok) {
          failedCount++;
          results.push({
            username: uname,
            profile: targetProfile,
            ok: false,
            kicked: 0,
            error: walletRes.error || 'Insufficient Wallet Balance',
          });
          continue;
        }
        chargedAmount = walletRes.chargedAmount;
      }

      // 1. Update MikroTik secret & kick active 16.16.16.x session (auto-refund if MikroTik fails)
      const mkSync: any = await syncMikrotikSecretProfile(
        uname,
        targetProfile,
        { disabled: 'false', preloadedSecret: liveSecret },
        activeRouter
      );
      if (!mkSync.ok && ownerResellerId && chargedAmount > 0) {
        await refundResellerWallet({
          resellerId: ownerResellerId,
          amount: chargedAmount,
          subscriberUsername: uname,
          profileName: targetProfile,
          reason: mkSync.error || 'MikroTik bulk activate failed',
          performedBy: triggeredBy,
        });
        failedCount++;
        results.push({
          username: uname,
          profile: targetProfile,
          ok: false,
          kicked: 0,
          error: `MikroTik update failed (${mkSync.error || 'Router error'}) — Rs. ${chargedAmount.toLocaleString()} refunded.`,
        });
        continue;
      }
      const kicked = await kickMikrotikActiveSessionForUser(uname, activeRouter, activeList);
      totalKicked += kicked;

      // 2. Find or update Supabase portal_users row (is_suspended = false, ACTIVE)
      let realId: string | null =
        !sub.isSyntheticRecord &&
        sub.id &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(sub.id))
          ? String(sub.id)
          : null;

      if (!realId) {
        const { data: found } = await supabase
          .from('portal_users')
          .select('id')
          .ilike('username', uname)
          .limit(1)
          .maybeSingle();
        if (found?.id) realId = String(found.id);
      }

      if (realId) {
        await safeUpdatePortalUserFields(
          realId,
          {
            is_suspended: false,
            billing_status: 'ACTIVE',
            account_status: 'ACTIVE',
            grace_until: null,
            grace_ends_at: null,
            last_restored_at: nowIso,
            original_package_profile: targetProfile,
            package_name: targetProfile,
            package_profile_name: targetProfile,
          },
          {
            billing_status: 'ACTIVE',
            account_status: 'ACTIVE',
            grace_ends_at: null,
            last_restored_at: nowIso,
            original_package_profile: targetProfile,
            package_profile_name: targetProfile,
          },
          {
            account_status: 'ACTIVE',
            package_profile_name: targetProfile,
          }
        );
      }

      // 3. Permanent Audit Log entry
      await supabase.from('expiry_audit_logs').insert([
        {
          subscriber_id: realId,
          username: uname,
          action_type: 'RESTORED_ON_PAYMENT',
          previous_profile: mkSync.previousProfile || expiryProfileName || 'EXPIRED-16-POOL',
          applied_profile: targetProfile,
          triggered_by: triggeredBy,
          notes: `${params.notesPrefix || '[BULK_ACTIVATE]'} Restored exact MikroTik profile "${targetProfile}" (${
            origCommentPkg ? 'from ORIG_PKG comment' : 'from DB/MikroTik'
          }), kicked ${kicked} active session(s).`,
          created_at: nowIso,
        },
      ]);

      restoredCount++;
      results.push({ username: uname, profile: targetProfile, ok: true, kicked });
    } catch (err: any) {
      failedCount++;
      results.push({
        username: uname,
        profile: '',
        ok: false,
        kicked: 0,
        error: err?.message || 'Restore failed',
      });
    }
  }

  return { restoredCount, failedCount, kickedSessions: totalKicked, results };
}

export interface BulkReceiveInvoiceItem {
  invoice: SupabaseInvoice;
  amountToCollect: number;
}

/**
 * Bulk Amount Receiving Engine:
 * Marks selected unpaid invoices as PAID in Supabase, logs each entry in payment_transactions
 * (plus optional billing_ledger), credits the selected receiving agent's cash_in_hand &
 * agent_cash_transactions, and automatically activates/restores the exact adopted MikroTik
 * profile for every subscriber whose remaining unpaid due balance reaches 0.
 */
export async function bulkReceivePayments(params: {
  items: BulkReceiveInvoiceItem[];
  allInvoices: SupabaseInvoice[];
  portalClients: Array<Record<string, any>>;
  paymentMethod: string;
  paymentDateYmd?: string;
  agentId?: string | null;
  agentName?: string | null;
  collectedByName?: string | null;
  referenceNote?: string;
  activeRouter?: RouterAuthInfo;
  expiryProfileName?: string;
  onProgress?: (current: number, total: number, label: string) => void;
}): Promise<{
  settledInvoicesCount: number;
  totalCollected: number;
  restoredSubscribersCount: number;
  kickedSessions: number;
  errors: string[];
}> {
  const {
    items,
    allInvoices,
    portalClients,
    paymentMethod,
    paymentDateYmd,
    agentId,
    agentName,
    collectedByName,
    referenceNote,
    activeRouter,
    expiryProfileName,
    onProgress,
  } = params;

  const validItems = items.filter((it) => it.amountToCollect > 0);
  if (validItems.length === 0) {
    return {
      settledInvoicesCount: 0,
      totalCollected: 0,
      restoredSubscribersCount: 0,
      kickedSessions: 0,
      errors: [],
    };
  }

  const cleanPaymentYmd = isValidYmdDate(paymentDateYmd)
    ? String(paymentDateYmd).trim()
    : getTodayPktDateKey();
  const paymentIso = pktYmdToIsoTimestamp(cleanPaymentYmd);
  const nowIso = new Date().toISOString();
  const todayYmd = cleanPaymentYmd;
  const errors: string[] = [];

  // Track open balances per subscriber across all invoices so we only auto-restore once balance hits 0
  const openBalanceByUser = new Map<string, number>();
  for (const inv of allInvoices) {
    const uname = String(inv.subscriber_username || '').trim().toLowerCase();
    if (!uname) continue;
    if (String(inv.status || '').toUpperCase() === 'PAID') continue;
    const rem = Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0));
    if (rem > 0) {
      openBalanceByUser.set(uname, (openBalanceByUser.get(uname) || 0) + rem);
    }
  }

  // Prefetch live MikroTik profiles, secrets, and active sessions once
  const [profRes, secRes, actRes] = await Promise.all([
    safeMikrotikFetch('/api/mikrotik/ppp/profile', {}, activeRouter).catch(() => null),
    safeMikrotikFetch('/api/mikrotik/ppp/secret', {}, activeRouter).catch(() => null),
    safeMikrotikFetch('/api/mikrotik/ppp/active', {}, activeRouter).catch(() => null),
  ]);
  const rawProfiles = profRes && profRes.ok ? await profRes.json().catch(() => []) : [];
  const preloadedProfiles: string[] = Array.isArray(rawProfiles)
    ? Array.from(new Set(rawProfiles.map((p: any) => String(p?.name || '').trim()).filter(Boolean)))
    : [];
  const rawSecrets = secRes && secRes.ok ? await secRes.json().catch(() => []) : [];
  const preloadedSecrets: Array<Record<string, any>> = Array.isArray(rawSecrets) ? rawSecrets : [];
  const rawActive = actRes && actRes.ok ? await actRes.json().catch(() => []) : [];
  const preloadedActive: Array<Record<string, any>> = Array.isArray(rawActive) ? rawActive : [];

  let settledInvoicesCount = 0;
  let totalCollected = 0;
  const affectedUsers = new Set<string>();
  const latestPaymentByUser = new Map<
    string,
    { amount: number; invoiceNo?: string; dueDate?: string | null }
  >();

  for (let i = 0; i < validItems.length; i++) {
    const { invoice, amountToCollect } = validItems[i];
    const uname = String(invoice.subscriber_username || '').trim().toLowerCase();
    onProgress?.(i + 1, validItems.length, `@${uname} (${invoice.invoice_no})`);

    try {
      const totalAmount = Number(invoice.amount) || amountToCollect;
      const clientMatch = portalClients.find(
        (c) => String(c.username || '').trim().toLowerCase() === uname
      );
      const prevSnapshotExpiry = extractYmdString(
        clientMatch?.expiry_date || (clientMatch as any)?.next_billing_date || undefined
      );
      const prevSnapshotStatus = clientMatch
        ? String(
            clientMatch.account_status ||
              (clientMatch.is_suspended || clientMatch.billing_status === 'SUSPENDED_EXPIRED'
                ? 'EXPIRED'
                : 'ACTIVE')
          )
            .trim()
            .toUpperCase()
        : null;
      const installAnchorDay = resolveInstallationAnchorDay({
        installationDate: clientMatch?.installation_date,
        billingAnchorDay: clientMatch?.billing_anchor_day || invoice.cycle_day,
        createdAt: clientMatch?.created_at,
        expiryDate: clientMatch?.expiry_date || (clientMatch as any)?.next_billing_date || invoice.due_date,
        fallbackDate: cleanPaymentYmd,
      });
      const expectedExact = computeExactCalendarMonthRechargeExpiry({
        invoiceDueDateRaw: invoice.due_date || null,
        currentExpiryRaw:
          clientMatch?.expiry_date || (clientMatch as any)?.next_billing_date || null,
        referenceDate: cleanPaymentYmd,
        installationDate: clientMatch?.installation_date || null,
        anchorDay: installAnchorDay,
        months: 1,
      });
      const anchorDay = expectedExact.billingDay;

      const { error: invErr } = await safeUpdateInvoiceInSupabase(
        { id: invoice.id, invoiceNo: invoice.invoice_no },
        {
          status: 'PAID',
          paid_amount: totalAmount,
          payment_date: cleanPaymentYmd,
          paid_at: paymentIso,
          due_date: expectedExact.expiryYmd,
          next_due_date: expectedExact.expiryYmd,
          ...(prevSnapshotExpiry ? { previous_expiry_date: prevSnapshotExpiry } : {}),
          ...(prevSnapshotStatus ? { previous_status: prevSnapshotStatus } : {}),
          cycle_day: anchorDay,
          shifted_to_next_month: false,
        }
      );

      if (invErr) throw new Error(invErr.message);

      const collectorId = agentId || invoice.assigned_agent_id || null;
      const collectorLabel =
        agentName || collectedByName || invoice.assigned_agent_name || 'NOC Bulk Desk';
      const noteText = `Bulk collection #${invoice.invoice_no} (${paymentMethod})${
        referenceNote ? ` — ${referenceNote}` : ''
      }`;

      await supabase.from('payment_transactions').insert([
        {
          invoice_id: invoice.id,
          subscriber_username: uname,
          collected_by_id: collectorId,
          collected_by_name: collectorLabel,
          amount_paid: amountToCollect,
          payment_mode: normalizePaymentTransactionMode(paymentMethod),
          payment_date: paymentIso,
          notes: noteText,
        },
      ]);

      // Best-effort billing_ledger insert for deployments using unified ledger
      try {
        await supabase.from('billing_ledger').insert([
          {
            invoice_id: invoice.id,
            subscriber_username: uname,
            agent_id: collectorId,
            agent_name: collectorLabel,
            amount: amountToCollect,
            credit: amountToCollect,
            payment_method: paymentMethod,
            notes: noteText,
            created_at: nowIso,
          },
        ]);
      } catch {}

      settledInvoicesCount++;
      totalCollected += amountToCollect;
      if (uname) {
        const remaining = Math.max(0, (openBalanceByUser.get(uname) || 0) - amountToCollect);
        openBalanceByUser.set(uname, remaining);
        affectedUsers.add(uname);
        const prevPay = latestPaymentByUser.get(uname);
        const latestDue =
          invoice.due_date && (!prevPay?.dueDate || invoice.due_date > prevPay.dueDate)
            ? invoice.due_date
            : prevPay?.dueDate || invoice.due_date || null;
        latestPaymentByUser.set(uname, {
          amount: (prevPay?.amount || 0) + amountToCollect,
          invoiceNo: invoice.invoice_no,
          dueDate: latestDue,
        });
      }
    } catch (err: any) {
      errors.push(`Invoice #${invoice.invoice_no}: ${err?.message || 'Update failed'}`);
    }
  }

  // Credit receiving Field Agent's cash_in_hand & agent_cash_transactions once for totalCollected
  if (agentId && totalCollected > 0) {
    try {
      const { data: agentRow } = await supabase
        .from('portal_users')
        .select('id, cash_in_hand, full_name, username')
        .eq('id', agentId)
        .maybeSingle();

      if (agentRow) {
        const updatedCash = (Number(agentRow.cash_in_hand) || 0) + totalCollected;
        await supabase
          .from('portal_users')
          .update({ cash_in_hand: updatedCash })
          .eq('id', agentRow.id);

        try {
          await supabase.from('agent_cash_transactions').insert([
            {
              agent_id: agentRow.id,
              agent_name: agentRow.full_name || agentName || '',
              agent_username: agentRow.username || '',
              amount: totalCollected,
              transaction_type: 'CASH_COLLECTED',
              received_by: collectedByName || 'Admin NOC',
              notes: `Bulk payment collection (${settledInvoicesCount} invoice${
                settledInvoicesCount === 1 ? '' : 's'
              }, ${paymentMethod})${referenceNote ? ` — ${referenceNote}` : ''}`,
              created_at: nowIso,
            },
          ]);
        } catch {}
      }
    } catch (err: any) {
      errors.push(`Agent cash credit notice: ${err?.message || 'Error'}`);
    }
  }

  // Automatically recharge +1 calendar month, restore active MikroTik profile, kick stale session & dispatch Baileys receipt
  let restoredSubscribersCount = 0;
  let kickedSessions = 0;
  for (const uname of affectedUsers) {
    const remainingDue = openBalanceByUser.get(uname) ?? 0;
    if (remainingDue > 0) continue;
    const payMeta = latestPaymentByUser.get(uname);

    const restoreRes = await restoreSubscriberOnInvoicePaid(uname, {
      triggeredBy: agentId ? 'AGENT_PAYMENT_SYNC' : 'ADMIN',
      notes: `Auto-recharged +1 calendar month on Bulk Receive (${paymentMethod})`,
      expiryProfileName,
      activeRouter,
      preloadedSecrets,
      preloadedProfiles,
      preloadedActive,
      amountPaid: payMeta?.amount,
      invoiceNo: payMeta?.invoiceNo,
      invoiceDueDate: payMeta?.dueDate || null,
      paymentDate: cleanPaymentYmd,
      paymentMethod,
    });
    if (restoreRes.success) {
      restoredSubscribersCount++;
      kickedSessions += restoreRes.kickedSessions;
    }
  }

  return {
    settledInvoicesCount,
    totalCollected,
    restoredSubscribersCount,
    kickedSessions,
    errors,
  };
}

/**
 * Computes +1 calendar month YYYY-MM-DD anchored to anchorDay (clamping Feb 28/29 & Apr 30).
 */
export function addCalendarMonthDateString(
  baseDate: Date | string = new Date(),
  anchorDay?: number
): string {
  return addOneCalendarMonth(baseDate, anchorDay);
}

/**
 * Legacy helper name preserved for compatibility; computes +1 true calendar month.
 */
export function add31DaysDateString(baseDate: Date = new Date(), anchorDay?: number): string {
  return addOneCalendarMonth(baseDate, anchorDay);
}

/**
 * Runs the backend Expiry & Grace Period Enforcement Sweep (/api/billing/run-expiry-check),
 * pushing any unpaid subscribers past their `grace_until` / `grace_ends_at` deadline
 * into MikroTik's `EXPIRED-16-POOL`, kicking their active session, and writing audit logs.
 */
let lastAutoExpiryCheckAt = 0;
let inflightAutoSweep: Promise<any> | null = null;

export async function triggerAutoExpirySweep(
  activeRouter?: RouterAuthInfo,
  options?: { force?: boolean; triggeredBy?: 'ADMIN' | 'CRON_2PM' }
): Promise<{
  success: boolean;
  ran: boolean;
  suspendedTo16Pool: number;
  disabledSecrets: number;
  enteredGrace: number;
  kickedActiveSessions: number;
  durationMs?: number;
  errors?: string[];
  schemaWarnings?: string[];
}> {
  const now = Date.now();
  if (!options?.force && now - lastAutoExpiryCheckAt < 60_000) {
    return {
      success: true,
      ran: false,
      suspendedTo16Pool: 0,
      disabledSecrets: 0,
      enteredGrace: 0,
      kickedActiveSessions: 0,
    };
  }
  if (inflightAutoSweep) {
    return inflightAutoSweep;
  }

  lastAutoExpiryCheckAt = now;
  const run = async () => {
    try {
      const auth = getActiveRouterAuth(activeRouter);
      const resolved = resolveRestHostAndPort(activeRouter);
      const res = await fetch('/api/billing/run-expiry-check', {
        method: 'POST',
        credentials: 'omit',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: auth.authHeader,
          'x-router-host': resolved.host,
          'x-router-ip': resolved.host,
          'x-router-port': String(resolved.port),
          'x-router-ssl': resolved.useSsl ? 'true' : 'false',
          'x-router-id': activeRouter?.id || '',
        },
        body: JSON.stringify({
          routerHost: resolved.host,
          routerPort: resolved.port,
          useSsl: resolved.useSsl,
          triggeredBy: options?.triggeredBy || 'ADMIN',
        }),
      });
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (!contentType.includes('application/json')) {
        return {
          success: false,
          ran: true,
          suspendedTo16Pool: 0,
          disabledSecrets: 0,
          enteredGrace: 0,
          kickedActiveSessions: 0,
          errors: ['Backend /api/billing/run-expiry-check did not return JSON.'],
        };
      }
      const data = await res.json();
      return {
        ...data,
        success: Boolean(res.ok && data.success),
        ran: true,
        suspendedTo16Pool: Number(data.suspendedTo16Pool) || 0,
        disabledSecrets: Number(data.disabledSecrets) || 0,
        enteredGrace: Number(data.enteredGrace) || 0,
        kickedActiveSessions: Number(data.kickedActiveSessions) || 0,
      };
    } catch (err: any) {
      return {
        success: false,
        ran: true,
        suspendedTo16Pool: 0,
        disabledSecrets: 0,
        enteredGrace: 0,
        kickedActiveSessions: 0,
        errors: [err?.message || 'Unable to execute /api/billing/run-expiry-check'],
      };
    } finally {
      inflightAutoSweep = null;
    }
  };

  inflightAutoSweep = run();
  return inflightAutoSweep;
}

/**
 * Legacy helper name retained for BillingView load hook: delegates directly to the unified
 * Grace + MikroTik EXPIRED-16-POOL auto-expiry sweep engine.
 */
export async function enforce31DayAutoExpiry(
  _invoices: SupabaseInvoice[],
  activeRouter?: RouterAuthInfo
): Promise<number> {
  const res = await triggerAutoExpirySweep(activeRouter);
  return (res.suspendedTo16Pool || 0) + (res.disabledSecrets || 0);
}

const prevInterfaceByteCounters: Record<string, { rxBytes: number; txBytes: number; ts: number }> = {};

/**
 * Lightweight, read-only interface traffic fetch using authenticated safeMikrotikFetch
 * Calls POST /api/mikrotik/interface/monitor-traffic with { interface, once: '' } (and fallback 'yes'),
 * plus byte-counter delta fallback from /api/mikrotik/interface.
 */
export async function fetchMikrotikInterfaceTrafficOnce(
  interfaceName: string,
  activeRouter?: RouterAuthInfo
): Promise<{ rxMbps: number; txMbps: number; ok: boolean }> {
  if (!interfaceName) return { rxMbps: 0, txMbps: 0, ok: false };

  const parseMonitorPayload = (data: any): { rxMbps: number; txMbps: number; ok: boolean } | null => {
    const target = Array.isArray(data) ? data[0] : data;
    if (
      target &&
      (target['rx-bits-per-second'] !== undefined ||
        target['tx-bits-per-second'] !== undefined ||
        target['rx-bps'] !== undefined ||
        target['tx-bps'] !== undefined)
    ) {
      const rxBps = Number(target['rx-bits-per-second'] ?? target['rx-bps'] ?? 0);
      const txBps = Number(target['tx-bits-per-second'] ?? target['tx-bps'] ?? 0);
      return {
        rxMbps: Math.round((rxBps / 1_000_000) * 100) / 100,
        txMbps: Math.round((txBps / 1_000_000) * 100) / 100,
        ok: true,
      };
    }
    return null;
  };

  // 1. Standard RouterOS v7 REST POST /interface/monitor-traffic with { interface, once: '' }
  try {
    const postRes = await safeMikrotikFetch(
      '/api/mikrotik/interface/monitor-traffic',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interface: interfaceName, once: '' }),
      },
      activeRouter
    );
    if (postRes.ok) {
      const data = await postRes.json();
      const parsed = parseMonitorPayload(data);
      if (parsed) return parsed;
    }
  } catch {}

  // 2. Fallback POST with { interface, once: 'yes' } for older RouterOS v7 builds
  try {
    const postRes = await safeMikrotikFetch(
      '/api/mikrotik/interface/monitor-traffic',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interface: interfaceName, once: 'yes' }),
      },
      activeRouter
    );
    if (postRes.ok) {
      const data = await postRes.json();
      const parsed = parseMonitorPayload(data);
      if (parsed) return parsed;
    }
  } catch {}

  // 3. Fallback: compute real instantaneous Mbps from /api/mikrotik/interface byte counter deltas
  try {
    const ifaceRes = await safeMikrotikFetch(
      `/api/mikrotik/interface?name=${encodeURIComponent(interfaceName)}`,
      { method: 'GET' },
      activeRouter
    );
    if (ifaceRes.ok) {
      const list = await ifaceRes.json();
      const match = Array.isArray(list)
        ? list.find((i: any) => (i?.name || '').toLowerCase() === interfaceName.toLowerCase()) || list[0]
        : list;
      if (match && (match['rx-byte'] !== undefined || match['tx-byte'] !== undefined)) {
        const rxBytes = Number(match['rx-byte'] || 0);
        const txBytes = Number(match['tx-byte'] || 0);
        const now = Date.now();
        const prev = prevInterfaceByteCounters[interfaceName];
        prevInterfaceByteCounters[interfaceName] = { rxBytes, txBytes, ts: now };
        if (prev && now > prev.ts && rxBytes >= prev.rxBytes && txBytes >= prev.txBytes) {
          const dtSec = (now - prev.ts) / 1000;
          const rxMbps = Math.round((((rxBytes - prev.rxBytes) * 8) / (dtSec * 1_000_000)) * 100) / 100;
          const txMbps = Math.round((((txBytes - prev.txBytes) * 8) / (dtSec * 1_000_000)) * 100) / 100;
          return { rxMbps, txMbps, ok: true };
        }
      }
    }
  } catch {}

  return { rxMbps: 0, txMbps: 0, ok: false };
}

/**
 * Inserts into expiry_audit_logs safely, falling back if check constraints haven't migrated
 * new action types (`GRACE_REMOVED`, `SHIFTED_NEXT_MONTH`) yet.
 */
export async function safeInsertExpiryAuditLog(entry: {
  subscriber_id?: string | null;
  username: string;
  action_type: string;
  previous_profile?: string | null;
  applied_profile?: string | null;
  triggered_by?: 'CRON_2PM' | 'ADMIN' | 'AGENT_PAYMENT_SYNC';
  notes?: string | null;
  created_at?: string;
}): Promise<void> {
  try {
    const row = {
      subscriber_id: entry.subscriber_id || null,
      username: String(entry.username || '').trim().toLowerCase(),
      action_type: entry.action_type,
      previous_profile: entry.previous_profile || null,
      applied_profile: entry.applied_profile || null,
      triggered_by: entry.triggered_by || 'ADMIN',
      notes: entry.notes || null,
      created_at: entry.created_at || new Date().toISOString(),
    };
    const { error } = await supabase.from('expiry_audit_logs').insert([row]);
    if (error) {
      const code = String(error.code || '');
      const msg = String(error.message || '').toLowerCase();
      if (code === '23514' || msg.includes('check constraint')) {
        const fallbackType =
          entry.action_type === 'SHIFTED_NEXT_MONTH' ? 'RESTORED_ON_PAYMENT' : 'GRACE_EXTENDED';
        await supabase.from('expiry_audit_logs').insert([
          {
            ...row,
            action_type: fallbackType,
            notes: `[${entry.action_type}] ${row.notes || ''}`.trim(),
          },
        ]);
      }
    }
  } catch {}
}

/**
 * Updates (extends or shortens) a subscriber's grace_until / grace_ends_at timestamp,
 * clears suspension if active, restores MikroTik secret if currently isolated, and writes audit log.
 */
export async function updateSubscriberGracePeriod(params: {
  subscriberId?: string | null;
  username: string;
  graceUntilIso: string;
  note?: string;
  activeRouter?: RouterAuthInfo;
  expiryProfileName?: string;
  preloadedSecrets?: Array<Record<string, any>>;
  preloadedProfiles?: string[];
  preloadedActive?: Array<Record<string, any>>;
}): Promise<{
  success: boolean;
  graceUntilIso: string;
  restoredProfile: string;
  kickedSessions: number;
}> {
  const activeActor = getStoredUser();
  if (activeActor && !hasExplicitAdminGracePermission(activeActor as any)) {
    throw new Error(
      'Blocked: Dealers and Sub-Dealers cannot use Extra Grace to bypass prepaid wallet payment unless explicitly permitted by Admin.'
    );
  }

  const uname = String(params.username || '').trim().toLowerCase();
  const nowIso = new Date().toISOString();
  const expiryProf = params.expiryProfileName || 'EXPIRED-16-POOL';

  const { data: userRow } = await supabase
    .from('portal_users')
    .select('*')
    .ilike('username', uname)
    .limit(1)
    .maybeSingle();

  let subscriberId: string | null = userRow?.id ? String(userRow.id) : null;
  const liveSecret =
    params.preloadedSecrets?.find(
      (s) => String(s?.name || '').trim().toLowerCase() === uname
    ) || null;
  const origCommentPkg = extractOrigPkgFromComment(liveSecret?.comment, expiryProf);
  const restoredProfile = origCommentPkg
    ? resolveExactSubscriberProfile({
        liveSecret: { ...liveSecret, profile: origCommentPkg },
        subscriber: (userRow as any) || { username: uname },
        mikrotikProfiles: params.preloadedProfiles || [],
        expiryProfileName: expiryProf,
      }) || origCommentPkg
    : resolveExactSubscriberProfile({
        liveSecret,
        subscriber: (userRow as any) || { username: uname },
        mikrotikProfiles: params.preloadedProfiles || [],
        expiryProfileName: expiryProf,
      });

  if (subscriberId) {
    await safeUpdatePortalUserFields(
      subscriberId,
      {
        is_suspended: false,
        grace_until: params.graceUntilIso,
        grace_ends_at: params.graceUntilIso,
        billing_status: 'GRACE_PERIOD',
        account_status: 'ACTIVE',
        original_package_profile: restoredProfile,
      },
      {
        grace_ends_at: params.graceUntilIso,
        billing_status: 'GRACE_PERIOD',
        account_status: 'ACTIVE',
        original_package_profile: restoredProfile,
      },
      {
        account_status: 'ACTIVE',
      }
    );
  } else {
    const { data: inserted } = await supabase
      .from('portal_users')
      .insert([
        {
          username: uname,
          password: `Yn@${Math.floor(1000 + Math.random() * 9000)}`,
          role: 'CLIENT',
          full_name: uname,
          phone: '',
          area: 'Saddar Node',
          account_status: 'ACTIVE',
          billing_status: 'GRACE_PERIOD',
          grace_ends_at: params.graceUntilIso,
          original_package_profile: restoredProfile,
          package_profile_name: restoredProfile,
          package_speed: restoredProfile,
        },
      ])
      .select('id')
      .maybeSingle();
    if (inserted?.id) subscriberId = String(inserted.id);
  }

  let kickedSessions = 0;
  const liveProfileStr = String(liveSecret?.profile || '').trim();
  const isIsolatedInMk = Boolean(
    liveSecret &&
      (isExpiryOrBlockedProfile(liveProfileStr, expiryProf) ||
        liveSecret.disabled === 'true' ||
        liveSecret.disabled === true)
  );
  if (isIsolatedInMk || userRow?.is_suspended === true || userRow?.billing_status === 'SUSPENDED_EXPIRED') {
    await syncMikrotikSecretProfile(
      uname,
      restoredProfile,
      { disabled: 'false', preloadedSecret: liveSecret },
      params.activeRouter
    );
    kickedSessions = await kickMikrotikActiveSessionForUser(
      uname,
      params.activeRouter,
      params.preloadedActive
    );
  }

  const noteStr = params.note?.trim()
    ? `[EXTRA_GRACE] Updated grace deadline to ${params.graceUntilIso} — Note: ${params.note.trim()}`
    : `[EXTRA_GRACE] Updated grace deadline to ${params.graceUntilIso}`;

  await safeInsertExpiryAuditLog({
    subscriber_id: subscriberId,
    username: uname,
    action_type: 'GRACE_EXTENDED',
    previous_profile: liveProfileStr || restoredProfile,
    applied_profile: restoredProfile,
    triggered_by: 'ADMIN',
    notes: noteStr,
    created_at: nowIso,
  });

  return {
    success: true,
    graceUntilIso: params.graceUntilIso,
    restoredProfile,
    kickedSessions,
  };
}

/**
 * Removes / Cancels a subscriber's grace period (`grace_until = null`, `grace_ends_at = null`).
 * - If unpaid past-due invoices exist AND subscriber is NOT shifted to next month -> immediately applies expiry rule.
 * - If paid (`unpaidTotal <= 0`) or shifted -> returns subscriber cleanly to ACTIVE and restores MikroTik if needed.
 */
export async function removeSubscriberGracePeriod(params: {
  username: string;
  subscriberId?: string | null;
  allInvoices?: SupabaseInvoice[];
  expiryProfileName?: string;
  suspensionMode?: string;
  activeRouter?: RouterAuthInfo;
  preloadedSecrets?: Array<Record<string, any>>;
  preloadedProfiles?: string[];
  preloadedActive?: Array<Record<string, any>>;
}): Promise<{
  outcome: 'SUSPENDED' | 'RESTORED_ACTIVE';
  unpaidTotal: number;
  kickedSessions: number;
  appliedProfile: string;
}> {
  const uname = String(params.username || '').trim().toLowerCase();
  const nowIso = new Date().toISOString();
  const todayYmd = nowIso.slice(0, 10);
  const expiryProf = params.expiryProfileName || 'EXPIRED-16-POOL';
  const isDisableMode = String(params.suspensionMode || '').toUpperCase() === 'DISABLE_SECRET';

  const [{ data: userRow }, invRes] = await Promise.all([
    supabase
      .from('portal_users')
      .select('*')
      .ilike('username', uname)
      .limit(1)
      .maybeSingle(),
    params.allInvoices
      ? Promise.resolve({ data: params.allInvoices })
      : supabase.from('invoices').select('*').ilike('subscriber_username', uname),
  ]);

  const subscriberId: string | null = userRow?.id
    ? String(userRow.id)
    : params.subscriberId &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(params.subscriberId))
    ? String(params.subscriberId)
    : null;

  const matchingInvoices = ((invRes?.data || []) as SupabaseInvoice[]).filter((inv) => {
    const invUname = String(inv.subscriber_username || '').trim().toLowerCase();
    return invUname === uname || (subscriberId && inv.subscriber_id === subscriberId);
  });

  let unpaidTotal = 0;
  let hasPastDueUnpaid = false;
  let allShifted = true;
  for (const inv of matchingInvoices) {
    const st = String(inv.status || '').toUpperCase();
    if (st === 'PAID' || st === 'CANCELLED') continue;
    const bal = Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0));
    if (bal <= 0) continue;
    unpaidTotal += bal;
    if (inv.shifted_to_next_month !== true) allShifted = false;
    const dueYmd = extractYmdString(inv.due_date);
    if (!dueYmd || dueYmd <= todayYmd) hasPastDueUnpaid = true;
  }

  const subNextYmd = extractYmdString((userRow as any)?.next_billing_date);
  const isShiftedExempt = Boolean(
    ((userRow as any)?.shifted_to_next_month === true && (!subNextYmd || todayYmd < subNextYmd)) ||
      (allShifted && unpaidTotal > 0 && !hasPastDueUnpaid)
  );

  const liveSecret =
    params.preloadedSecrets?.find(
      (s) => String(s?.name || '').trim().toLowerCase() === uname
    ) || null;
  const origCommentPkg = extractOrigPkgFromComment(liveSecret?.comment, expiryProf);
  const backupProfile = origCommentPkg
    ? resolveExactSubscriberProfile({
        liveSecret: { ...liveSecret, profile: origCommentPkg },
        subscriber: (userRow as any) || { username: uname },
        mikrotikProfiles: params.preloadedProfiles || [],
        expiryProfileName: expiryProf,
      }) || origCommentPkg
    : resolveExactSubscriberProfile({
        liveSecret,
        subscriber: (userRow as any) || { username: uname },
        mikrotikProfiles: params.preloadedProfiles || [],
        expiryProfileName: expiryProf,
      });

  if (unpaidTotal > 0 && hasPastDueUnpaid && !isShiftedExempt) {
    const origPkgComment = upsertOrigPkgComment(liveSecret?.comment, backupProfile);
    await syncMikrotikSecretProfile(
      uname,
      isDisableMode ? backupProfile : expiryProf,
      {
        disabled: isDisableMode ? 'true' : 'false',
        comment: origPkgComment,
        preloadedSecret: liveSecret,
      },
      params.activeRouter
    );
    const kickedSessions = await kickMikrotikActiveSessionForUser(
      uname,
      params.activeRouter,
      params.preloadedActive
    );

    if (subscriberId) {
      await safeUpdatePortalUserFields(
        subscriberId,
        {
          is_suspended: true,
          billing_status: 'SUSPENDED_EXPIRED',
          account_status: 'EXPIRED',
          grace_until: null,
          grace_ends_at: null,
          suspended_at: nowIso,
          original_package_profile: backupProfile,
        },
        {
          billing_status: 'SUSPENDED_EXPIRED',
          account_status: 'EXPIRED',
          grace_ends_at: null,
          suspended_at: nowIso,
          original_package_profile: backupProfile,
        },
        {
          account_status: 'EXPIRED',
        }
      );
    }

    const appliedProfile = isDisableMode ? 'DISABLED' : expiryProf;
    await safeInsertExpiryAuditLog({
      subscriber_id: subscriberId,
      username: uname,
      action_type: 'GRACE_REMOVED',
      previous_profile: backupProfile,
      applied_profile: appliedProfile,
      triggered_by: 'ADMIN',
      notes: `Grace removed by admin with unpaid balance (Rs. ${Math.round(unpaidTotal).toLocaleString()}) -> immediately suspended (${appliedProfile}), kicked ${kickedSessions} session(s).`,
      created_at: nowIso,
    });

    return {
      outcome: 'SUSPENDED',
      unpaidTotal,
      kickedSessions,
      appliedProfile,
    };
  }

  // Paid or not past-due or shifted -> clear grace & return cleanly to ACTIVE
  if (subscriberId) {
    await safeUpdatePortalUserFields(
      subscriberId,
      {
        is_suspended: false,
        billing_status: 'ACTIVE',
        account_status: 'ACTIVE',
        grace_until: null,
        grace_ends_at: null,
      },
      {
        billing_status: 'ACTIVE',
        account_status: 'ACTIVE',
        grace_ends_at: null,
      },
      {
        account_status: 'ACTIVE',
      }
    );
  }

  let kickedSessions = 0;
  if (
    liveSecret &&
    (isExpiryOrBlockedProfile(liveSecret.profile, expiryProf) ||
      liveSecret.disabled === 'true' ||
      liveSecret.disabled === true)
  ) {
    await syncMikrotikSecretProfile(
      uname,
      backupProfile,
      { disabled: 'false', preloadedSecret: liveSecret },
      params.activeRouter
    );
    kickedSessions = await kickMikrotikActiveSessionForUser(
      uname,
      params.activeRouter,
      params.preloadedActive
    );
  }

  await safeInsertExpiryAuditLog({
    subscriber_id: subscriberId,
    username: uname,
    action_type: 'GRACE_REMOVED',
    previous_profile: liveSecret?.profile || backupProfile,
    applied_profile: backupProfile,
    triggered_by: 'ADMIN',
    notes: `Grace removed by admin -> returned to ACTIVE (${backupProfile}).`,
    created_at: nowIso,
  });

  return {
    outcome: 'RESTORED_ACTIVE',
    unpaidTotal,
    kickedSessions,
    appliedProfile: backupProfile,
  };
}

/**
 * Shifts a subscriber's current unpaid bill & billing cycle to +1 calendar month:
 * - Advances unpaid invoice(s)' `due_date` by +1 calendar month (past today if multi-month overdue),
 *   sets `shifted_to_next_month = true`, and resets `OVERDUE` back to `DUE`.
 * - Advances subscriber's `next_billing_date` (+ `expiry_date`) by +1 calendar month,
 *   sets `shifted_to_next_month = true`, clears `is_suspended = false` and `grace_until = null`.
 * - If currently in `EXPIRED-16-POOL` / `Expire` / disabled, restores their adopted MikroTik PPPoE profile
 *   and kicks any `16.16.16.0/24` session.
 */
export function computeGuardedShiftNextMonthDate(
  baseRaw: string | null | undefined,
  anchorDay?: number | null,
  todayYmd: string = new Date().toISOString().slice(0, 10),
  maxFutureDays: number = MAX_AUTO_DUE_DATE_FUTURE_DAYS
): {
  allowed: boolean;
  candidateDate: string;
  maxAllowedDate: string;
  currentDate: string;
} {
  const currentDate = extractYmdString(baseRaw) || todayYmd;
  const maxAllowedDate = getMaxAllowedAutoDueDateYmd(todayYmd, maxFutureDays);
  const resolvedAnchor = anchorDay ?? undefined;
  let candidate = addCalendarMonthsYmd(currentDate, 1, resolvedAnchor);
  let safety = 0;
  while (candidate <= todayYmd && safety < 24) {
    candidate = addCalendarMonthsYmd(candidate, 1, resolvedAnchor);
    safety++;
  }
  const allowed = !exceedsMaxAutoFutureDays(candidate, todayYmd, maxFutureDays);
  return {
    allowed,
    candidateDate: candidate,
    maxAllowedDate,
    currentDate,
  };
}

export async function shiftBillToNextMonth(params: {
  username: string;
  subscriberId?: string | null;
  targetInvoice?: SupabaseInvoice | null;
  allInvoices?: SupabaseInvoice[];
  activeRouter?: RouterAuthInfo;
  expiryProfileName?: string;
  preloadedSecrets?: Array<Record<string, any>>;
  preloadedProfiles?: string[];
  preloadedActive?: Array<Record<string, any>>;
  allowExplicitOverride?: boolean;
}): Promise<{
  success: boolean;
  nextDueDate: string;
  updatedInvoicesCount: number;
  restoredMikrotik: boolean;
  kickedSessions: number;
  appliedProfile: string;
}> {
  const activeActor = getStoredUser();
  if (activeActor && !hasExplicitAdminGracePermission(activeActor as any)) {
    throw new Error(
      'Blocked: Dealers and Sub-Dealers cannot use Shift Bill to Next Month to bypass prepaid wallet payment unless explicitly permitted by Admin.'
    );
  }

  const uname = String(params.username || '').trim().toLowerCase();
  const nowIso = new Date().toISOString();
  const todayYmd = getTodayPktDateKey();
  const expiryProf = params.expiryProfileName || 'EXPIRED-16-POOL';
  const maxAllowedYmd = getMaxAllowedAutoDueDateYmd(todayYmd, MAX_AUTO_DUE_DATE_FUTURE_DAYS);

  const [{ data: userRow }, invRes] = await Promise.all([
    supabase
      .from('portal_users')
      .select('*')
      .ilike('username', uname)
      .limit(1)
      .maybeSingle(),
    params.targetInvoice
      ? Promise.resolve({ data: [params.targetInvoice] })
      : params.allInvoices
      ? Promise.resolve({ data: params.allInvoices })
      : supabase.from('invoices').select('*').ilike('subscriber_username', uname),
  ]);

  const subscriberId: string | null = userRow?.id
    ? String(userRow.id)
    : params.subscriberId &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(params.subscriberId))
    ? String(params.subscriberId)
    : null;

  const anchorDayOverride = userRow
    ? computeBillingAnchorDay(userRow)
    : resolveInstallationAnchorDay({
        billingAnchorDay: params.targetInvoice?.cycle_day,
        expiryDate: params.targetInvoice?.due_date || todayYmd,
        fallbackDate: todayYmd,
      });

  const invoicesToShift = params.targetInvoice
    ? [params.targetInvoice]
    : ((invRes?.data || []) as SupabaseInvoice[]).filter((inv) => {
        const invUname = String(inv.subscriber_username || '').trim().toLowerCase();
        const matchesUser = invUname === uname || (subscriberId && inv.subscriber_id === subscriberId);
        if (!matchesUser) return false;
        const st = String(inv.status || '').toUpperCase();
        const bal = Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0));
        return st !== 'PAID' && st !== 'CANCELLED' && bal > 0;
      });

  // Pre-validate every target invoice against the 35-day future guard BEFORE mutating any record
  const plannedShifts: Array<{ inv: SupabaseInvoice; nextInvDate: string }> = [];
  for (const inv of invoicesToShift) {
    const check = computeGuardedShiftNextMonthDate(
      inv.due_date || todayYmd,
      anchorDayOverride,
      todayYmd,
      MAX_AUTO_DUE_DATE_FUTURE_DAYS
    );
    if (!check.allowed && !params.allowExplicitOverride) {
      throw new Error(
        `Shift blocked: Invoice #${inv.invoice_no} due date (${check.currentDate}) cannot be shifted to ${check.candidateDate} (more than ${MAX_AUTO_DUE_DATE_FUTURE_DAYS} days past today; max ${check.maxAllowedDate}). Use Edit Invoice to override explicitly.`
      );
    }
    plannedShifts.push({ inv, nextInvDate: check.candidateDate });
  }

  // Fallback validation if invoked without invoices (subscriber-only shift)
  const fallbackCheck = computeGuardedShiftNextMonthDate(
    params.targetInvoice?.due_date || userRow?.expiry_date || (userRow as any)?.next_billing_date || todayYmd,
    anchorDayOverride,
    todayYmd,
    MAX_AUTO_DUE_DATE_FUTURE_DAYS
  );
  if (plannedShifts.length === 0 && !fallbackCheck.allowed && !params.allowExplicitOverride) {
    throw new Error(
      `Shift blocked: Subscriber @${uname} next due date (${fallbackCheck.currentDate}) cannot be shifted to ${fallbackCheck.candidateDate} (more than ${MAX_AUTO_DUE_DATE_FUTURE_DAYS} days past today; max ${fallbackCheck.maxAllowedDate}). Use Edit Invoice to override explicitly.`
    );
  }

  let updatedInvoicesCount = 0;
  let shiftedInvDueDate = fallbackCheck.candidateDate;

  for (const { inv, nextInvDate } of plannedShifts) {
    shiftedInvDueDate = nextInvDate;
    const upperSt = String(inv.status || '').toUpperCase();
    const nextStatus = upperSt === 'PARTIAL' ? 'PARTIAL' : 'DUE';

    const { error } = await safeUpdateInvoiceInSupabase(
      { id: inv.id, invoiceNo: inv.invoice_no },
      {
        due_date: nextInvDate,
        status: nextStatus,
        shifted_to_next_month: true,
      }
    );
    if (!error) updatedInvoicesCount++;
  }

  const subCheck = computeGuardedShiftNextMonthDate(
    userRow?.expiry_date || (userRow as any)?.next_billing_date || params.targetInvoice?.due_date || todayYmd,
    anchorDayOverride,
    todayYmd,
    MAX_AUTO_DUE_DATE_FUTURE_DAYS
  );
  const candidateSubDate =
    subCheck.allowed || params.allowExplicitOverride ? subCheck.candidateDate : shiftedInvDueDate;
  let finalNextDate =
    shiftedInvDueDate > candidateSubDate ? shiftedInvDueDate : candidateSubDate;
  if (!params.allowExplicitOverride && finalNextDate > maxAllowedYmd) {
    finalNextDate = shiftedInvDueDate <= maxAllowedYmd ? shiftedInvDueDate : maxAllowedYmd;
  }
  const finalExpiryIso = `${finalNextDate}T14:00:00+05:00`;

  const liveSecret =
    params.preloadedSecrets?.find(
      (s) => String(s?.name || '').trim().toLowerCase() === uname
    ) || null;
  const origCommentPkg = extractOrigPkgFromComment(liveSecret?.comment, expiryProf);
  const restoredProfile = origCommentPkg
    ? resolveExactSubscriberProfile({
        liveSecret: { ...liveSecret, profile: origCommentPkg },
        subscriber: (userRow as any) || { username: uname },
        mikrotikProfiles: params.preloadedProfiles || [],
        expiryProfileName: expiryProf,
      }) || origCommentPkg
    : resolveExactSubscriberProfile({
        liveSecret,
        subscriber: (userRow as any) || { username: uname },
        mikrotikProfiles: params.preloadedProfiles || [],
        expiryProfileName: expiryProf,
      });

  if (subscriberId) {
    await safeUpdatePortalUserFields(
      subscriberId,
      {
        shifted_to_next_month: true,
        is_suspended: false,
        grace_until: null,
        grace_ends_at: null,
        billing_status: 'ACTIVE',
        account_status: 'ACTIVE',
        billing_anchor_day: anchorDayOverride ?? (Number(finalNextDate.slice(8, 10)) || 1),
        next_billing_date: finalNextDate,
        expiry_date: finalExpiryIso,
        last_restored_at: nowIso,
        original_package_profile: restoredProfile,
      },
      {
        billing_status: 'ACTIVE',
        account_status: 'ACTIVE',
        grace_ends_at: null,
        expiry_date: finalExpiryIso,
        last_restored_at: nowIso,
        original_package_profile: restoredProfile,
      },
      {
        account_status: 'ACTIVE',
        expiry_date: finalNextDate,
      }
    );
  }

  let restoredMikrotik = false;
  let kickedSessions = 0;
  const wasSuspended = Boolean(
    userRow?.is_suspended === true ||
      String(userRow?.billing_status || '').toUpperCase() === 'SUSPENDED_EXPIRED' ||
      ['EXPIRED', 'SUSPENDED'].includes(String(userRow?.account_status || '').toUpperCase()) ||
      (liveSecret &&
        (isExpiryOrBlockedProfile(liveSecret.profile, expiryProf) ||
          liveSecret.disabled === 'true' ||
          liveSecret.disabled === true))
  );

  if (wasSuspended) {
    const syncRes = await syncMikrotikSecretProfile(
      uname,
      restoredProfile,
      { disabled: 'false', preloadedSecret: liveSecret },
      params.activeRouter
    );
    restoredMikrotik = syncRes.ok;
    kickedSessions = await kickMikrotikActiveSessionForUser(
      uname,
      params.activeRouter,
      params.preloadedActive
    );
  }

  await safeInsertExpiryAuditLog({
    subscriber_id: subscriberId,
    username: uname,
    action_type: 'SHIFTED_NEXT_MONTH',
    previous_profile: liveSecret?.profile || restoredProfile,
    applied_profile: restoredProfile,
    triggered_by: 'ADMIN',
    notes: `Shifted bill & cycle to next month (${finalNextDate}) · ${updatedInvoicesCount} invoice(s) updated · Exempt from expiry pool${
      wasSuspended ? ` · Restored MikroTik "${restoredProfile}" (kicked ${kickedSessions})` : ''
    }.`,
    created_at: nowIso,
  });

  return {
    success: true,
    nextDueDate: finalNextDate,
    updatedInvoicesCount,
    restoredMikrotik,
    kickedSessions,
    appliedProfile: restoredProfile,
  };
}

export interface GenerateNextMonthBillResult {
  ok: boolean;
  alreadyExists?: boolean;
  existingInvoiceNo?: string;
  invoice?: SupabaseInvoice | null;
  invoiceNo: string;
  billingMonthLabel: string;
  newDueDate: string;
  amount: number;
  packageName: string;
  previousUnpaidBalance: number;
  whatsappAttempted: boolean;
  whatsappSent: boolean;
  whatsappPhone?: string;
  whatsappError?: string;
  error?: string;
}

export function formatBillingMonthLabel(ymd: string): string {
  const clean = extractYmdString(ymd);
  if (!clean) {
    return new Date().toLocaleString('en-US', { month: 'short', year: 'numeric' });
  }
  const [y, m] = clean.split('-').map(Number);
  const dt = new Date(Date.UTC(y || new Date().getUTCFullYear(), Math.max(0, (m || 1) - 1), 15));
  return dt.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/**
 * Generates and inserts the next billing month's DUE invoice into PostgreSQL/Supabase
 * when clicking `Shift +1M` on any invoice row (whether PAID or DUE):
 * 1. Calculates `new_due_date = current_invoice.due_date + 1 calendar month` (aligned to cycle day)
 *    and `billing_month` (e.g., "Dec 2026").
 * 2. Prevents accidental double-clicks by verifying no open DUE invoice already exists for that
 *    subscriber in the target next billing month.
 * 3. Inserts a brand-new `DUE` invoice with package_name, monthly amount, new_due_date,
 *    and preserved assigned_agent.
 * 4. Automatically dispatches the Monthly Invoice Generated WhatsApp message via Baileys Gateway
 *    in the background (including any previous unpaid balance note if prior invoice is still DUE).
 */
export async function generateNextMonthBillOnShift(params: {
  sourceInvoice: SupabaseInvoice;
  subscriber?: Record<string, any> | null;
  allInvoices?: SupabaseInvoice[];
  paymentAccounts?: any[];
}): Promise<GenerateNextMonthBillResult> {
  const inv = params.sourceInvoice;
  const uname = String(inv.subscriber_username || '').trim().toLowerCase();
  if (!uname) {
    return {
      ok: false,
      invoiceNo: '',
      billingMonthLabel: '',
      newDueDate: '',
      amount: 0,
      packageName: '',
      previousUnpaidBalance: 0,
      whatsappAttempted: false,
      whatsappSent: false,
      error: 'Missing subscriber username on source invoice.',
    };
  }

  const nowIso = new Date().toISOString();
  const todayYmd = nowIso.slice(0, 10);

  // Fetch fresh subscriber row + all existing invoices for this subscriber to prevent race/double-click duplicates
  const [userRes, freshInvRes] = await Promise.all([
    params.subscriber?.id && params.subscriber?.phone
      ? Promise.resolve({ data: params.subscriber })
      : supabase
          .from('portal_users')
          .select('*')
          .ilike('username', uname)
          .limit(1)
          .maybeSingle(),
    supabase.from('invoices').select('*').ilike('subscriber_username', uname),
  ]);

  const subscriber: Record<string, any> | null =
    (userRes?.data as Record<string, any> | null) || params.subscriber || null;

  const baseDueYmd = extractYmdString(inv.due_date) || todayYmd;
  const globalSettings = getCachedGlobalSystemSettings();
  const cycleCalc = computeNextCycleDueDate(baseDueYmd, subscriber as any, globalSettings);
  const anchorDay = cycleCalc.cycleDay;
  const newDueDate = cycleCalc.nextDueDate;
  const targetYearMonth = newDueDate.slice(0, 7); // YYYY-MM
  const billingMonthLabel = formatBillingMonthLabel(newDueDate);

  // Combine live DB invoices + in-memory list for bulletproof duplicate check & prior balance sum
  const combinedInvoicesMap = new Map<string, SupabaseInvoice>();
  for (const row of [...(params.allInvoices || []), ...((freshInvRes?.data || []) as SupabaseInvoice[])]) {
    if (!row) continue;
    const rowUname = String(row.subscriber_username || '').trim().toLowerCase();
    if (rowUname !== uname) continue;
    const key = String(row.id || row.invoice_no || Math.random());
    combinedInvoicesMap.set(key, row);
  }
  const userInvoices = Array.from(combinedInvoicesMap.values());

  // Check if a DUE / unpaid monthly invoice already exists for this subscriber in the target next billing month
  const existingNextMonth = userInvoices.find((row) => {
    const invNoUpper = String(row.invoice_no || '').trim().toUpperCase();
    if (invNoUpper.startsWith('INV-MAT-')) return false;
    const st = String(row.status || '').toUpperCase();
    const bal = Math.max(0, (Number(row.amount) || 0) - (Number(row.paid_amount) || 0));
    if (st === 'PAID' || st === 'CANCELLED' || bal <= 0) return false;
    const rowDueYm = extractYmdString(row.due_date)?.slice(0, 7);
    const rowMonthLabel = String((row as any).billing_month || '').trim().toLowerCase();
    return rowDueYm === targetYearMonth || (rowMonthLabel !== '' && rowMonthLabel === billingMonthLabel.toLowerCase());
  });

  if (existingNextMonth) {
    return {
      ok: false,
      alreadyExists: true,
      existingInvoiceNo: existingNextMonth.invoice_no,
      invoiceNo: existingNextMonth.invoice_no,
      billingMonthLabel,
      newDueDate,
      amount: Number(existingNextMonth.amount || 0),
      packageName: String(existingNextMonth.package_profile || existingNextMonth.package_name || ''),
      previousUnpaidBalance: 0,
      whatsappAttempted: false,
      whatsappSent: false,
      error: "Next month's invoice already exists for this subscriber.",
    };
  }

  // Compute prior unpaid balance (e.g., if the source invoice or earlier bills are still DUE)
  const { previousArrears: previousUnpaidBalance } = computeSubscriberPreviousArrears({
    subscriberUsername: uname,
    invoices: userInvoices,
    targetDueDateYmd: newDueDate,
  });

  const scheduledPlan = readSubscriberScheduledPlan(subscriber);
  const scheduledPlanRate = readSubscriberScheduledPlanRate(subscriber);
  const packageName =
    scheduledPlan ||
    String(
      subscriber?.original_package_profile ||
        subscriber?.package_profile_name ||
        subscriber?.package_name ||
        subscriber?.package_speed ||
        inv.package_profile ||
        inv.package_name ||
        'Fiber Broadband'
    ).trim() ||
    'Fiber Broadband';

  const baseMonthlyAmount = scheduledPlan
    ? scheduledPlanRate && scheduledPlanRate > 0
      ? scheduledPlanRate
      : resolvePackageRate(scheduledPlan)
    : Number((subscriber as any)?.package_rate) > 0
      ? Math.round(Number((subscriber as any).package_rate))
      : Number(subscriber?.monthly_fee) > 0
        ? Math.round(Number(subscriber?.monthly_fee))
        : Number(inv.amount) > 0
          ? Math.round(Number(inv.amount))
          : resolvePackageRate(packageName);

  const groupId = String((subscriber as any)?.billing_group_id || (inv as any)?.billing_group_id || '').trim() || null;
  let groupMembers: Array<Record<string, any>> = subscriber ? [subscriber as Record<string, any>] : [];
  if (groupId) {
    try {
      const { data: siblingRows } = await supabase
        .from('portal_users')
        .select('*')
        .eq('billing_group_id', groupId);
      if (Array.isArray(siblingRows) && siblingRows.length > 0) {
        groupMembers = siblingRows.filter(
          (r: any) => String(r.account_status || 'ACTIVE').toUpperCase() !== 'DELETED'
        );
      }
    } catch {}
  }

  const [unbilledMaterials, fieldLogsIndex, invMapForGroup] = await Promise.all([
    fetchUnbilledMaterialChargesForSubscriber(supabase, uname),
    fetchUnbilledFieldMaterialLogsIndex(supabase),
    groupMembers.length > 1 ? fetchUnbilledMaterialChargesMap(supabase) : Promise.resolve(new Map()),
  ]);

  const pkgItems: ConsolidatedInvoiceItemDraft[] = [];
  let totalDiscount = 0;
  for (const m of groupMembers) {
    const mSched = readSubscriberScheduledPlan(m as any);
    const mSchedRate = readSubscriberScheduledPlanRate(m as any);
    const mPkg =
      mSched ||
      String(
        m.original_package_profile ||
          m.package_profile_name ||
          m.package_name ||
          m.package_speed ||
          packageName
      ).trim() ||
      packageName;
    const mRate = mSched
      ? mSchedRate && mSchedRate > 0
        ? mSchedRate
        : resolvePackageRate(mSched)
      : Number(m.package_rate) > 0
        ? Math.round(Number(m.package_rate))
        : Number(m.monthly_fee) > 0
          ? Math.round(Number(m.monthly_fee))
          : m.username?.toLowerCase() === uname
            ? baseMonthlyAmount
            : resolvePackageRate(mPkg);
    pkgItems.push(buildMonthlyPackageInvoiceItem({ account: m, packagePrice: mRate, packageName: mPkg }));
    totalDiscount += resolveSubscriberDiscountAmount(m as any);
  }
  if (pkgItems.length === 0) {
    pkgItems.push(
      buildMonthlyPackageInvoiceItem({
        account: (subscriber as any) || { username: uname },
        packagePrice: baseMonthlyAmount,
        packageName,
      })
    );
    totalDiscount = resolveSubscriberDiscountAmount(subscriber as any);
  }

  const mergedInvMap = new Map<string, any>(invMapForGroup);
  if (!mergedInvMap.has(uname) && unbilledMaterials.items.length > 0) {
    mergedInvMap.set(uname, unbilledMaterials);
  }
  const groupMaterials = collectUnbilledMaterialsForGroup({
    members: groupMembers.length > 0 ? groupMembers : [{ username: uname }],
    fieldLogsIndex,
    inventoryLogsByUsername: mergedInvMap,
  });
  const allLineItems: ConsolidatedInvoiceItemDraft[] = [...pkgItems, ...groupMaterials.lineItems];
  const materialCharges = Math.round(groupMaterials.totalMaterialAmount);
  const grossItemsTotal = sumInvoiceItemAmounts(allLineItems);
  const effectiveBaseAmount = sumInvoiceItemAmounts(pkgItems);
  const netWithMaterials = Math.max(0, grossItemsTotal - totalDiscount);
  const availableCredit = readSubscriberCreditBalance(subscriber);
  const { creditApplied, finalPayable: monthlyAmount, remainingCredit } =
    computeCreditAppliedBilling({
      netBillAmount: netWithMaterials,
      creditBalance: availableCredit,
    });

  const subscriberId: string | null =
    subscriber?.id &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(subscriber.id))
      ? String(subscriber.id)
      : inv.subscriber_id || null;

  const assignedAgentId =
    inv.assigned_agent_id || (subscriber as any)?.assigned_agent_id || null;
  const assignedAgentName =
    inv.assigned_agent_name || (subscriber as any)?.assigned_agent_name || null;

  const compactYm = targetYearMonth.replace('-', '');
  const invoiceNo = `INV-${compactYm}-${Math.floor(1000 + Math.random() * 9000)}`;

  const extraNotes: string[] = [];
  if (scheduledPlan) extraNotes.push(`Scheduled plan applied: ${scheduledPlan}.`);
  if (materialCharges > 0) {
    extraNotes.push(formatMaterialChargesNoteSegment(materialCharges, groupMaterials.summaryLabel));
  }
  if (groupMembers.length > 1 || groupId) {
    extraNotes.push(formatConsolidatedItemsNoteTag(allLineItems));
  }
  if (creditApplied > 0) extraNotes.push(`Credit Balance Applied: -Rs. ${creditApplied.toLocaleString()}.`);
  if (previousUnpaidBalance > 0) {
    extraNotes.push(`Previous unpaid balance: Rs. ${Math.round(previousUnpaidBalance).toLocaleString()}.`);
  }
  const notesText = `Next-month bill (${billingMonthLabel}) generated via Shift +1M from #${inv.invoice_no}.${
    extraNotes.length > 0 ? ' ' + extraNotes.join(' ') : ''
  }`;

  const { data: insertedRow, error: insertError } = await safeInsertInvoiceInSupabase({
    invoice_no: invoiceNo,
    subscriber_id: subscriberId,
    subscriber_username: uname,
    ...(groupId ? { billing_group_id: groupId } : {}),
    assigned_agent_id: assignedAgentId,
    assigned_agent_name: assignedAgentName,
    amount: monthlyAmount,
    base_amount: effectiveBaseAmount,
    material_charges: materialCharges,
    discount_amount: totalDiscount + creditApplied,
    net_amount: monthlyAmount,
    paid_amount: 0,
    status: monthlyAmount === 0 && creditApplied > 0 ? 'PAID' : 'DUE',
    ...(monthlyAmount === 0 && creditApplied > 0
      ? { payment_date: todayYmd, paid_at: nowIso }
      : {}),
    due_date: newDueDate,
    billing_month: billingMonthLabel,
    cycle_day: anchorDay,
    package_profile: packageName,
    package_name: packageName,
    dealer_id: subscriber?.dealer_id || inv.dealer_id || null,
    sub_dealer_id: subscriber?.sub_dealer_id || inv.sub_dealer_id || null,
    notes: notesText,
    created_at: nowIso,
  });

  if (insertError) {
    return {
      ok: false,
      invoiceNo,
      billingMonthLabel,
      newDueDate,
      amount: monthlyAmount,
      packageName,
      previousUnpaidBalance,
      whatsappAttempted: false,
      whatsappSent: false,
      error: insertError.message || 'Failed to insert next month invoice into Supabase.',
    };
  }

  if ((insertedRow as any)?.id && allLineItems.length > 0) {
    await insertInvoiceItemsSafe(supabase, String((insertedRow as any).id), allLineItems).catch(() => {});
  }
  if (groupMaterials.fieldMaterialIds.length > 0) {
    await markFieldMaterialLogsAsBilled(supabase, groupMaterials.fieldMaterialIds, {
      invoiceId: (insertedRow as any)?.id || null,
      invoiceNo,
    }).catch(() => {});
  }
  if (groupMaterials.inventoryLogIds.length > 0) {
    await markMaterialLogsAsBilled(supabase, groupMaterials.inventoryLogIds, {
      invoiceId: (insertedRow as any)?.id || null,
      invoiceNo,
    }).catch(() => {});
  }

  const persistedInvoiceTotal = Math.round(Number((insertedRow as any)?.amount ?? monthlyAmount));

  if (creditApplied > 0 && subscriberId) {
    const nextPerms = buildScheduledAndCreditPermissionsPatch(subscriber?.permissions, {
      creditBalance: remainingCredit,
    });
    await safeUpdatePortalUserFields(
      subscriberId,
      {
        credit_balance: remainingCredit,
        permissions: nextPerms,
      },
      { permissions: nextPerms },
      { permissions: nextPerms }
    ).catch(() => {});
  }

  void safeInsertExpiryAuditLog({
    subscriber_id: subscriberId,
    username: uname,
    action_type: 'SHIFTED_NEXT_MONTH',
    previous_profile: packageName,
    applied_profile: packageName,
    triggered_by: 'ADMIN',
    notes: `Generated next-month DUE invoice #${invoiceNo} (${billingMonthLabel}, Due: ${newDueDate}, Rs. ${persistedInvoiceTotal.toLocaleString()}${materialCharges > 0 ? ` incl. Material Rs. ${materialCharges.toLocaleString()}` : ''}) via Shift +1M from #${inv.invoice_no}.`,
    created_at: nowIso,
  }).catch(() => {});

  let whatsappAttempted = false;
  let whatsappSent = false;
  let whatsappPhone: string | undefined;
  let whatsappError: string | undefined;

  const subPhone = String(subscriber?.phone || '').trim();
  if (subPhone && typeof window !== 'undefined') {
    whatsappAttempted = true;
    try {
      const waRes = await triggerAutoWhatsAppNotification({
        eventType: 'INVOICE_GENERATED',
        subscriberUsername: uname,
        subscriber: (subscriber as any) || { username: uname, phone: subPhone },
        messageVars: {
          subscriberName: subscriber?.full_name || uname,
          username: uname,
          phone: subPhone,
          packageName,
          invoiceNo,
          baseAmount: effectiveBaseAmount,
          materialCharges: materialCharges > 0 ? materialCharges : undefined,
          discountAmount: totalDiscount + creditApplied > 0 ? totalDiscount + creditApplied : undefined,
          amountDue: persistedInvoiceTotal,
          totalAmount: persistedInvoiceTotal,
          dueDate: newDueDate,
          expiryDate: newDueDate,
          previousUnpaidBalance: previousUnpaidBalance > 0 ? previousUnpaidBalance : undefined,
          paymentAccounts: params.paymentAccounts,
          consolidatedItems: allLineItems.map((i) => ({
            itemType: i.item_type,
            accountLabel: i.account_label || null,
            username: i.subscriber_username || null,
            description: i.description,
            amount: i.amount,
          })),
        },
      });
      whatsappPhone = waRes.formattedPhone;
      if (waRes.ok && waRes.status === 'SENT') {
        whatsappSent = true;
      } else {
        whatsappError = waRes.error || waRes.skippedReason;
      }
    } catch (waErr: any) {
      whatsappError = waErr?.message || 'WhatsApp background dispatch failed';
    }
  }

  return {
    ok: true,
    invoice: (insertedRow as SupabaseInvoice | null) || null,
    invoiceNo,
    billingMonthLabel,
    newDueDate,
    amount: monthlyAmount,
    packageName,
    previousUnpaidBalance,
    whatsappAttempted,
    whatsappSent,
    whatsappPhone,
    whatsappError,
  };
}

export interface FiveDayPreExpiryBillingResult {
  success: boolean;
  scanned: number;
  invoicesGenerated: number;
  whatsappSent: number;
  skippedExisting: number;
  failed: number;
  totalBilled: number;
  source: 'backend' | 'client_supabase';
  errors?: string[];
}

export interface AutoBillingCronStatus {
  cronActive: boolean;
  daysBeforeExpiry: number;
  intervalHours: number;
  timezone: string;
  isRunning: boolean;
  lastRunAt: string | null;
  lastTrigger: string | null;
  lastScanned: number;
  lastInvoicesGenerated: number;
  lastWhatsappSent: number;
  lastSkippedExisting: number;
  lastTotalBilled: number;
  nextScheduledRunAt: string | null;
}

export async function fetchAutoBillingCronStatus(): Promise<AutoBillingCronStatus | null> {
  try {
    const authHeaders = buildPortalAuthHeaders();
    const res = await fetch('/api/billing/auto-cycle-status', {
      method: 'GET',
      headers: authHeaders,
    });
    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.includes('application/json')) {
      const json = await res.json();
      if (json && typeof json === 'object' && json.success !== false) {
        return {
          cronActive: json.cronActive !== false,
          daysBeforeExpiry: Number(json.daysBeforeExpiry ?? 3),
          intervalHours: Number(json.intervalHours ?? 6),
          timezone: String(json.timezone || 'Asia/Karachi'),
          isRunning: Boolean(json.isRunning),
          lastRunAt: json.lastRunAt || null,
          lastTrigger: json.lastTrigger || null,
          lastScanned: Number(json.lastScanned || 0),
          lastInvoicesGenerated: Number(json.lastInvoicesGenerated || 0),
          lastWhatsappSent: Number(json.lastWhatsappSent || 0),
          lastSkippedExisting: Number(json.lastSkippedExisting || 0),
          lastTotalBilled: Number(json.lastTotalBilled || 0),
          nextScheduledRunAt: json.nextScheduledRunAt || null,
        };
      }
    }
  } catch {
    // Ignore on static hosts without Express backend
  }
  return null;
}

function getKarachiTodayYmdClient(now = new Date()): string {
  try {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Karachi',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) return formatted;
  } catch {
    // fallback below
  }
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(
    now.getUTCDate()
  ).padStart(2, '0')}`;
}

function resolveCandidateExpiryYmdClient(sub: Record<string, any>, todayYmd: string): string | null {
  const direct = extractYmdString(sub.expiry_date || sub.next_billing_date);
  const hasInstallDate = Boolean(extractYmdString(sub.installation_date));
  const rawDay = Number(sub.billing_day ?? sub.billing_anchor_day);

  if (direct) {
    if (hasInstallDate) {
      return resolveInvoiceDueDateFromInstallation({
        installationDate: sub.installation_date,
        billingAnchorDay: Number.isFinite(rawDay) && rawDay >= 1 ? rawDay : undefined,
        createdAt: sub.created_at,
        expiryDate: direct,
        targetYearMonth: direct.slice(0, 7),
        referenceDate: todayYmd,
      });
    }
    return direct;
  }

  if (hasInstallDate || (Number.isFinite(rawDay) && rawDay >= 1 && rawDay <= 31)) {
    const anchorDay = resolveInstallationAnchorDay({
      installationDate: sub.installation_date,
      billingAnchorDay: Number.isFinite(rawDay) && rawDay >= 1 ? rawDay : undefined,
      createdAt: sub.created_at,
      fallbackDate: todayYmd,
    });
    const candidateThis = resolveInvoiceDueDateFromInstallation({
      installationDate: sub.installation_date,
      billingAnchorDay: anchorDay,
      createdAt: sub.created_at,
      targetYearMonth: todayYmd.slice(0, 7),
      referenceDate: todayYmd,
    });
    const td = Number(todayYmd.split('-')[2]) || 1;
    const candidateDay = Number(candidateThis.slice(8, 10)) || anchorDay;
    if (candidateDay >= td - 2) {
      return candidateThis;
    }
    return addOneCalendarMonth(candidateThis, anchorDay);
  }
  return null;
}

/**
 * Triggers the 3-Day Pre-Expiry Auto-Billing & Automated WhatsApp Delivery workflow:
 * Scans active subscribers whose `expiry_date` / `next_billing_date` / `billing_day` is within
 * 3 days (`daysUntilExpiry <= 3`) and who do not already have an invoice for that billing cycle,
 * calculates `netPayable = Math.max(0, baseRate - discountAmount)`, inserts a DUE invoice,
 * and delivers the invoice via Baileys WhatsApp Gateway.
 *
 * Calls the authenticated backend `/api/billing/run-auto-cycle` first, falling back seamlessly
 * to direct Supabase + Baileys client execution on static deployments.
 */
export async function runFiveDayPreExpiryAutoBillingClient(options?: {
  daysBeforeExpiry?: number;
  dealerId?: string | null;
  subDealerId?: string | null;
}): Promise<FiveDayPreExpiryBillingResult> {
  const daysBeforeExpiry = Math.max(1, Math.min(15, Number(options?.daysBeforeExpiry ?? 3)));

  // 1. Prefer authenticated backend engine when available
  try {
    const authHeaders = buildPortalAuthHeaders();
    const res = await fetch('/api/billing/run-auto-cycle', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ daysBeforeExpiry }),
    });
    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.includes('application/json')) {
      const json = await res.json();
      if (json && typeof json === 'object' && json.success !== false) {
        return {
          success: true,
          scanned: Number(json.scanned || 0),
          invoicesGenerated: Number(json.invoicesGenerated || 0),
          whatsappSent: Number(json.whatsappSent ?? json.sent ?? 0),
          skippedExisting: Number(json.skippedExisting ?? json.skipped ?? 0),
          failed: Number(json.failed || 0),
          totalBilled: Number(json.totalBilled || 0),
          source: 'backend',
          errors: Array.isArray(json.errors) ? json.errors : undefined,
        };
      }
    }
  } catch {
    // Fallback to direct Supabase + Baileys client execution below
  }

  // 2. Direct Supabase + Baileys client-side execution (for static deployments / Netlify)
  const now = new Date();
  const nowIso = now.toISOString();
  const todayYmd = getKarachiTodayYmdClient(now);
  const [ty, tm, td] = todayYmd.split('-').map(Number);
  const todayUtcMs = Date.UTC(ty, (tm || 1) - 1, td || 1);

  let clientQuery = supabase.from('portal_users').select('*').eq('role', 'CLIENT');
  if (options?.subDealerId) {
    clientQuery = clientQuery.eq('sub_dealer_id', options.subDealerId);
  } else if (options?.dealerId) {
    clientQuery = clientQuery.eq('dealer_id', options.dealerId);
  }

  const [{ data: clients }, { data: existingInvoices }, unbilledMaterialsMap, fieldLogsIndex] = await Promise.all([
    clientQuery,
    supabase
      .from('invoices')
      .select('id, invoice_no, subscriber_username, billing_group_id, amount, paid_amount, status, due_date, created_at'),
    fetchUnbilledMaterialChargesMap(supabase),
    fetchUnbilledFieldMaterialLogsIndex(supabase),
  ]);

  const activeClients = ((clients || []) as Array<Record<string, any>>).filter((c) => {
    const acc = String(c.account_status || 'ACTIVE').toUpperCase();
    const bil = String(c.billing_status || 'ACTIVE').toUpperCase();
    if (c.is_suspended === true || c.is_active === false) return false;
    if (['EXPIRED', 'SUSPENDED', 'DISABLED', 'DELETED', 'PENDING_RECHARGE'].includes(acc)) return false;
    if (['SUSPENDED_EXPIRED', 'SUSPENDED', 'DISABLED', 'PENDING_RECHARGE'].includes(bil)) return false;
    return true;
  });

  const openInvoicesByUser = new Map<string, Array<Record<string, any>>>();
  const existingCycleKey = new Set<string>();
  const existingGroupCycleKey = new Set<string>();
  const existingDueDatesByUser = new Map<string, number[]>();

  for (const inv of (existingInvoices || []) as Array<Record<string, any>>) {
    const uname = String(inv.subscriber_username || '').trim().toLowerCase();
    const grpId = String(inv.billing_group_id || '').trim();
    if (!uname && !grpId) continue;
    const invNoUpper = String(inv.invoice_no || '').trim().toUpperCase();
    if (invNoUpper.startsWith('INV-MAT-')) continue;

    const st = String(inv.status || '').toUpperCase();
    if (st === 'CANCELLED') continue;
    const balance = Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0));
    if (uname && st !== 'PAID' && balance > 0) {
      const list = openInvoicesByUser.get(uname) || [];
      list.push(inv);
      openInvoicesByUser.set(uname, list);
    }
    const dueYmd = extractYmdString(inv.due_date);
    if (dueYmd) {
      const ym = dueYmd.slice(0, 7);
      if (uname) existingCycleKey.add(`${uname}::${ym}`);
      if (grpId) existingGroupCycleKey.add(`${grpId}::${ym}`);
      const [dy, dm, dd] = dueYmd.split('-').map(Number);
      const dueMs = Date.UTC(dy, (dm || 1) - 1, dd || 1);
      if (uname) {
        const list = existingDueDatesByUser.get(uname) || [];
        list.push(dueMs);
        existingDueDatesByUser.set(uname, list);
      }
    }
  }

  const groupedAccounts = groupAccountsByBillingGroup(activeClients);
  let invoicesGenerated = 0;
  let whatsappSent = 0;
  let skippedExisting = 0;
  let failed = 0;
  let totalBilled = 0;
  const errors: string[] = [];

  for (const group of groupedAccounts) {
    const members = group.members;
    const sub = members[0];
    if (!sub) continue;
    const uname = String(sub.username || '').trim().toLowerCase();
    if (!uname) continue;

    const expiryYmd = resolveCandidateExpiryYmdClient(sub, todayYmd);
    if (!expiryYmd) continue;

    const [ey, em, ed] = expiryYmd.split('-').map(Number);
    const expUtcMs = Date.UTC(ey, (em || 1) - 1, ed || 1);
    const daysUntilExpiry = Math.round((expUtcMs - todayUtcMs) / 86_400_000);

    if (daysUntilExpiry > daysBeforeExpiry || daysUntilExpiry < -30) continue;

    const anchorDay = computeBillingAnchorDay(sub as any);
    const alignedDueYmd = resolveInvoiceDueDateFromInstallation({
      installationDate: sub.installation_date,
      billingAnchorDay: anchorDay,
      createdAt: sub.created_at,
      expiryDate: expiryYmd,
      targetYearMonth: expiryYmd.slice(0, 7),
      referenceDate: todayYmd,
    });

    const [ay, am, ad] = alignedDueYmd.split('-').map(Number);
    const alignedDueMs = Date.UTC(ay, (am || 1) - 1, ad || 1);
    const targetYm = alignedDueYmd.slice(0, 7);

    const alreadyExists =
      (group.billingGroupId && existingGroupCycleKey.has(`${group.billingGroupId}::${targetYm}`)) ||
      members.some((m) => {
        const mUname = String(m.username || '').trim().toLowerCase();
        if (!mUname) return false;
        if (existingCycleKey.has(`${mUname}::${targetYm}`)) return true;
        if (existingCycleKey.has(`${mUname}::${expiryYmd.slice(0, 7)}`)) return true;
        const existingDates = existingDueDatesByUser.get(mUname) || [];
        return existingDates.some(
          (ms) => Math.abs(ms - alignedDueMs) <= 10 * 86_400_000 || Math.abs(ms - expUtcMs) <= 10 * 86_400_000
        );
      });

    if (alreadyExists) {
      skippedExisting++;
      continue;
    }

    const pkgItems: ConsolidatedInvoiceItemDraft[] = [];
    let totalDiscount = 0;
    let primaryPkgName = 'Fiber Broadband';

    for (let idx = 0; idx < members.length; idx++) {
      const m = members[idx];
      const mSched = readSubscriberScheduledPlan(m as any);
      const mSchedRate = readSubscriberScheduledPlanRate(m as any);
      const mPkg =
        mSched ||
        String(
          m.original_package_profile ||
            m.package_profile_name ||
            m.package_name ||
            m.package_speed ||
            'Fiber Broadband'
        ).trim() ||
        'Fiber Broadband';
      if (idx === 0) primaryPkgName = mPkg;

      const mRate = mSched
        ? mSchedRate && mSchedRate > 0
          ? mSchedRate
          : resolvePackageRate(mSched)
        : Number(m.package_rate) > 0
          ? Number(m.package_rate)
          : Number(m.commercial_rate) > 0
            ? Number(m.commercial_rate)
            : Number(m.monthly_fee) > 0
              ? Number(m.monthly_fee)
              : resolvePackageRate(mPkg);
      if (mRate <= 0) continue;

      pkgItems.push(buildMonthlyPackageInvoiceItem({ account: m, packagePrice: Math.round(mRate), packageName: mPkg }));
      totalDiscount += resolveSubscriberDiscountAmount(m as any);
    }

    if (pkgItems.length === 0) continue;

    const groupMaterials = collectUnbilledMaterialsForGroup({
      members,
      fieldLogsIndex,
      inventoryLogsByUsername: unbilledMaterialsMap,
    });
    const allLineItems: ConsolidatedInvoiceItemDraft[] = [...pkgItems, ...groupMaterials.lineItems];
    const baseAmount = sumInvoiceItemAmounts(pkgItems);
    const materialCharges = Math.round(groupMaterials.totalMaterialAmount);
    const grossItemsTotal = sumInvoiceItemAmounts(allLineItems);
    const { discountAmount, netAmount: netBeforeCredit } = computeNetBillingAmounts(
      grossItemsTotal,
      totalDiscount
    );
    if (netBeforeCredit <= 0) continue;

    const availableCredit = readSubscriberCreditBalance(sub as any);
    const { creditApplied, finalPayable, remainingCredit } = computeCreditAppliedBilling({
      netBillAmount: netBeforeCredit,
      creditBalance: availableCredit,
    });

    const compactYm = alignedDueYmd.slice(0, 7).replace('-', '');
    const invoiceNo = `INV-${compactYm}-${Math.floor(1000 + Math.random() * 9000)}`;

    const { previousArrears } = computeSubscriberPreviousArrears({
      subscriberUsername: uname,
      invoices: openInvoicesByUser.get(uname) || [],
      excludeInvoiceNo: invoiceNo,
      targetDueDateYmd: alignedDueYmd,
    });

    const noteParts: string[] = [];
    if (materialCharges > 0) {
      noteParts.push(formatMaterialChargesNoteSegment(materialCharges, groupMaterials.summaryLabel));
    }
    if (members.length > 1 || group.billingGroupId) {
      noteParts.push(formatConsolidatedItemsNoteTag(allLineItems));
    }
    if (creditApplied > 0) noteParts.push(`Credit Applied: -Rs. ${creditApplied.toLocaleString()}.`);
    if (previousArrears > 0) noteParts.push(`Previous unpaid balance: Rs. ${previousArrears.toLocaleString()}.`);
    const autoNotes =
      noteParts.length > 0 ? `Auto-generated pre-expiry cycle bill. ${noteParts.join(' ')}` : undefined;

    const { data: insertedAutoInv, error } = await safeInsertInvoiceInSupabase({
      invoice_no: invoiceNo,
      subscriber_username: uname,
      ...(group.billingGroupId ? { billing_group_id: group.billingGroupId } : {}),
      assigned_agent_id: null,
      assigned_agent_name: null,
      amount: finalPayable,
      base_amount: baseAmount,
      material_charges: materialCharges,
      discount_amount: discountAmount + creditApplied,
      net_amount: finalPayable,
      auto_generated: true,
      paid_amount: 0,
      status: finalPayable === 0 && creditApplied > 0 ? 'PAID' : 'DUE',
      ...(finalPayable === 0 && creditApplied > 0
        ? { payment_date: todayYmd, paid_at: nowIso }
        : {}),
      due_date: alignedDueYmd,
      cycle_day: anchorDay,
      package_profile: primaryPkgName,
      package_name: primaryPkgName,
      dealer_id: sub.dealer_id || null,
      sub_dealer_id: sub.sub_dealer_id || null,
      notes: autoNotes,
      created_at: nowIso,
    });

    if (!error && (insertedAutoInv as any)?.id && allLineItems.length > 0) {
      await insertInvoiceItemsSafe(supabase, String((insertedAutoInv as any).id), allLineItems).catch(() => {});
    }
    if (!error && groupMaterials.fieldMaterialIds.length > 0) {
      await markFieldMaterialLogsAsBilled(supabase, groupMaterials.fieldMaterialIds, {
        invoiceId: (insertedAutoInv as any)?.id || null,
        invoiceNo,
      }).catch(() => {});
    }
    if (!error && groupMaterials.inventoryLogIds.length > 0) {
      await markMaterialLogsAsBilled(supabase, groupMaterials.inventoryLogIds, {
        invoiceId: (insertedAutoInv as any)?.id || null,
        invoiceNo,
      }).catch(() => {});
    }

    if (!error && creditApplied > 0 && sub.id) {
      const nextPerms = buildScheduledAndCreditPermissionsPatch((sub as any).permissions, {
        creditBalance: remainingCredit,
      });
      await safeUpdatePortalUserFields(
        sub.id,
        {
          credit_balance: remainingCredit,
          permissions: nextPerms,
        },
        { permissions: nextPerms },
        { permissions: nextPerms }
      ).catch(() => {});
    }

    if (error) {
      failed++;
      errors.push(`@${uname}: ${error.message || 'Insert failed'}`);
      continue;
    }

    const persistedAutoTotal = Math.round(Number((insertedAutoInv as any)?.amount ?? finalPayable));
    invoicesGenerated++;
    totalBilled += persistedAutoTotal;
    if (group.billingGroupId) existingGroupCycleKey.add(`${group.billingGroupId}::${targetYm}`);
    for (const m of members) {
      const mUname = String(m.username || '').trim().toLowerCase();
      if (!mUname) continue;
      existingCycleKey.add(`${mUname}::${targetYm}`);
      const list = existingDueDatesByUser.get(mUname) || [];
      list.push(alignedDueMs);
      existingDueDatesByUser.set(mUname, list);
    }

    if (sub.phone) {
      try {
        const waRes = await triggerAutoWhatsAppNotification({
          eventType: 'INVOICE_GENERATED',
          subscriberUsername: uname,
          subscriber: sub as any,
          messageVars: {
            subscriberName: sub.full_name || uname,
            username: uname,
            phone: sub.phone,
            packageName: primaryPkgName,
            invoiceNo,
            amountDue: persistedAutoTotal,
            totalAmount: persistedAutoTotal,
            baseAmount,
            materialCharges: materialCharges > 0 ? materialCharges : undefined,
            discountAmount,
            previousUnpaidBalance: previousArrears,
            dueDate: alignedDueYmd,
            expiryDate: expiryYmd,
            consolidatedItems: allLineItems.map((i) => ({
              itemType: i.item_type,
              accountLabel: i.account_label || null,
              username: i.subscriber_username || null,
              description: i.description,
              amount: i.amount,
            })),
          },
        });
        if (waRes?.ok) {
          whatsappSent++;
        } else {
          failed++;
        }
      } catch {
        failed++;
      }
    }
  }

  return {
    success: true,
    scanned: activeClients.length,
    invoicesGenerated,
    whatsappSent,
    skippedExisting,
    failed,
    totalBilled,
    source: 'client_supabase',
    errors: errors.length > 0 ? errors : undefined,
  };
}

export const runAutoBillingCycleClient = runFiveDayPreExpiryAutoBillingClient;
