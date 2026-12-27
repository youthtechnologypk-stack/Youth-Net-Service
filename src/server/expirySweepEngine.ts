import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { dispatchOutboundWhatsAppReply, normalizeToPlus92 } from './whatsappBotEngine';
import { resolveRouterRestTarget } from './sessionGeneratorEngine';
import {
  DEFAULT_ISP_BILLING_SETTINGS,
  IspBillingSettingsRecord,
  buildBilingualPaymentSlip,
  isMissingTableOrColumnError,
  loadBillingSettingsFromDb,
  parseExpiryDateWithCutoffMs,
} from '../lib/expiryUtils';
import {
  computeBillingAnchorDay,
  extractYmdString,
  resolvePackageRate,
  resolveSubscriberAnniversaryNextDue,
} from '../lib/anniversaryBilling';
import {
  resolveExactSubscriberProfile,
  upsertOrigPkgComment,
} from '../lib/mikrotikProfileSync';
import { baileysManager } from './baileysManager';
import {
  addOneCalendarMonth,
  resolveInstallationAnchorDay,
  resolveInvoiceDueDateFromInstallation,
} from '../lib/calendarMonth';
import { computeSubscriberPreviousArrears } from '../lib/billingArrears';
import {
  buildScheduledAndCreditPermissionsPatch,
  computeCreditAppliedBilling,
  readSubscriberCreditBalance,
  readSubscriberScheduledPlan,
  readSubscriberScheduledPlanRate,
} from '../lib/planChange';
import {
  fetchUnbilledMaterialChargesMap,
  formatMaterialChargesNoteSegment,
  markMaterialLogsAsBilled,
} from '../lib/materialCharges';
import {
  buildMonthlyPackageInvoiceItem,
  collectUnbilledMaterialsForGroup,
  fetchUnbilledFieldMaterialLogsIndex,
  formatConsolidatedItemsNoteTag,
  groupAccountsByBillingGroup,
  insertInvoiceItemsSafe,
  markFieldMaterialLogsAsBilled,
  sumInvoiceItemAmounts,
  type ConsolidatedInvoiceItemDraft,
} from '../lib/billingGroups';

export {
  DEFAULT_ISP_BILLING_SETTINGS,
  buildBilingualPaymentSlip,
  isMissingTableOrColumnError,
  loadBillingSettingsFromDb,
  parseExpiryDateWithCutoffMs,
};
export type { IspBillingSettingsRecord };

const DEFAULT_SUPABASE_URL = 'https://qstqegwpibztpirncpga.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY = 'sb_publishable_Ce_QIF3wHFISjJtTiYGY-Q_qs6miPTU';

export interface MikrotikApiAdapter {
  getSecrets(): Promise<Array<Record<string, any>>>;
  getProfiles?(): Promise<Array<Record<string, any>>>;
  getActiveSessions(): Promise<Array<Record<string, any>>>;
  patchSecret(secretId: string, body: Record<string, any>): Promise<boolean>;
  kickActiveSession(activeId: string): Promise<boolean>;
}

export interface ExpirySweepOptions {
  supabaseClient?: SupabaseClient;
  mikrotikAdapter?: MikrotikApiAdapter;
  routerHost?: string;
  routerPort?: number;
  useSsl?: boolean;
  authHeader?: string;
  username?: string;
  password?: string;
  triggeredBy?: 'CRON_2PM' | 'ADMIN' | 'AGENT_PAYMENT_SYNC';
  nowMs?: number;
  skipExternalWhatsapp?: boolean;
}

export interface ExpirySweepResult {
  success: boolean;
  scanned: number;
  remindersSent: number;
  enteredGrace: number;
  suspendedTo16Pool: number;
  disabledSecrets: number;
  kickedActiveSessions: number;
  skippedPaid: number;
  restoredPaid?: number;
  errors: string[];
  schemaWarnings: string[];
  durationMs: number;
  timestamp: string;
}

export function getServerSupabase(): SupabaseClient {
  const rawUrl = String(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const mdMatch = rawUrl.match(/\((https?:\/\/[^\s)]+)\)/i);
  const candidate = (mdMatch ? mdMatch[1] : rawUrl.replace(/^[\s"'`[\]<>()]+|[\s"'`[\]<>()]+$/g, '')).trim();
  const url = /^https?:\/\/.+/i.test(candidate) ? candidate.replace(/\/+$/, '') : DEFAULT_SUPABASE_URL;
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    DEFAULT_SUPABASE_ANON_KEY;

  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function createMikrotikRestAdapter(options: ExpirySweepOptions): MikrotikApiAdapter {
  const target = resolveRouterRestTarget(options);
  const baseUrl = `${target.protocol}://${target.host}:${target.port}/rest`;

  const doFetch = async (path: string, init: RequestInit = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    try {
      const res = await fetch(`${baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: target.authHeader,
          Connection: 'close',
          ...(init.headers || {}),
        },
      });
      return res;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async getSecrets() {
      const res = await doFetch('/ppp/secret?.proplist=.id,name,profile,disabled,comment');
      if (res.ok) {
        const json = await res.json();
        return Array.isArray(json) ? json : [];
      }
      const fallback = await doFetch('/ppp/secret');
      if (!fallback.ok) return [];
      const json = await fallback.json();
      return Array.isArray(json) ? json : [];
    },
    async getProfiles() {
      const res = await doFetch('/ppp/profile?.proplist=.id,name,rate-limit');
      if (res.ok) {
        const json = await res.json();
        return Array.isArray(json) ? json : [];
      }
      const fallback = await doFetch('/ppp/profile');
      if (!fallback.ok) return [];
      const json = await fallback.json();
      return Array.isArray(json) ? json : [];
    },
    async getActiveSessions() {
      const res = await doFetch('/ppp/active?.proplist=.id,name,address');
      if (res.ok) {
        const json = await res.json();
        return Array.isArray(json) ? json : [];
      }
      const fallback = await doFetch('/ppp/active');
      if (!fallback.ok) return [];
      const json = await fallback.json();
      return Array.isArray(json) ? json : [];
    },
    async patchSecret(secretId: string, body: Record<string, any>) {
      const res = await doFetch(`/ppp/secret/${encodeURIComponent(secretId)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      if (res.ok) return true;
      const setRes = await doFetch('/ppp/secret/set', {
        method: 'POST',
        body: JSON.stringify({ '.id': secretId, numbers: secretId, ...body }),
      });
      return setRes.ok;
    },
    async kickActiveSession(activeId: string) {
      const res = await doFetch(`/ppp/active/${encodeURIComponent(activeId)}`, {
        method: 'DELETE',
      });
      if (res.ok) return true;
      const remRes = await doFetch('/ppp/active/remove', {
        method: 'POST',
        body: JSON.stringify({ '.id': activeId, numbers: activeId }),
      });
      return remRes.ok;
    },
  };
}

async function safeUpdateSubscriber(
  supabase: SupabaseClient,
  subscriberId: string,
  fullPatch: Record<string, any>,
  existingMigrationPatch: Record<string, any>,
  corePatch: Record<string, any>,
  schemaWarnings: Set<string>
): Promise<void> {
  const { error } = await supabase
    .from('portal_users')
    .update(fullPatch)
    .eq('id', subscriberId);

  if (error) {
    if (isMissingTableOrColumnError(error)) {
      schemaWarnings.add(
        'portal_users missing one or more expiry automation columns (run SQL migration 20261114_expiry_grace_automation.sql).'
      );
      if (Object.keys(existingMigrationPatch).length > 0) {
        const res2 = await supabase
          .from('portal_users')
          .update(existingMigrationPatch)
          .eq('id', subscriberId);
        if (!res2.error) return;
      }
      if (Object.keys(corePatch).length > 0) {
        await supabase.from('portal_users').update(corePatch).eq('id', subscriberId);
      }
    } else {
      throw new Error(`Subscriber update error: ${error.message}`);
    }
  }
}

async function safeInsertAuditLog(
  supabase: SupabaseClient,
  entry: {
    subscriber_id?: string | null;
    username: string;
    action_type: string;
    previous_profile?: string | null;
    applied_profile?: string | null;
    triggered_by: string;
    notes?: string | null;
    created_at?: string;
  },
  schemaWarnings: Set<string>
): Promise<void> {
  const { error } = await supabase.from('expiry_audit_logs').insert([
    {
      ...entry,
      created_at: entry.created_at || new Date().toISOString(),
    },
  ]);
  if (error && isMissingTableOrColumnError(error)) {
    schemaWarnings.add('Table expiry_audit_logs not found in Supabase (run SQL migration).');
  }
}

async function safeInsertWhatsappReminderLog(
  supabase: SupabaseClient,
  entry: {
    subscriber_id?: string | null;
    username: string;
    phone?: string | null;
    message_body: string;
    amount_due: number;
    expiry_date?: string | null;
    status: 'QUEUED' | 'SENT' | 'FAILED';
    created_at?: string;
  },
  schemaWarnings: Set<string>
): Promise<void> {
  const { error } = await supabase.from('whatsapp_reminder_logs').insert([
    {
      ...entry,
      created_at: entry.created_at || new Date().toISOString(),
    },
  ]);
  if (error && isMissingTableOrColumnError(error)) {
    schemaWarnings.add('Table whatsapp_reminder_logs not found in Supabase (run SQL migration).');
  }
}

async function ensurePortalClientForSuspension(
  supabase: SupabaseClient,
  uname: string,
  backupProfile: string,
  amountDue: number,
  rawExpiry: string | null,
  schemaWarnings: Set<string>
): Promise<string | null> {
  const { data: existing } = await supabase
    .from('portal_users')
    .select('id')
    .ilike('username', uname)
    .limit(1)
    .maybeSingle();

  if (existing?.id) return String(existing.id);

  const basePayload = {
    username: uname,
    password: `Yn@${Math.floor(1000 + Math.random() * 9000)}`,
    role: 'CLIENT',
    full_name: uname,
    phone: '',
    area: 'Saddar Node',
    account_status: 'ACTIVE',
    billing_status: 'ACTIVE',
    package_speed: backupProfile,
    package_profile_name: backupProfile,
    original_package_profile: backupProfile,
    monthly_fee: amountDue,
    expiry_date: rawExpiry ? `${String(rawExpiry).slice(0, 10)}T14:00:00+05:00` : null,
  };

  const { data: inserted, error } = await supabase
    .from('portal_users')
    .insert([basePayload])
    .select('id')
    .maybeSingle();

  if (error) {
    if (isMissingTableOrColumnError(error)) {
      schemaWarnings.add('portal_users missing expiry columns during invoice-user sync.');
      const { data: minimal } = await supabase
        .from('portal_users')
        .insert([
          {
            username: uname,
            password: basePayload.password,
            role: 'CLIENT',
            full_name: uname,
            phone: '',
            area: 'Saddar Node',
            account_status: 'ACTIVE',
          },
        ])
        .select('id')
        .maybeSingle();
      return minimal?.id ? String(minimal.id) : null;
    }
    return null;
  }

  return inserted?.id ? String(inserted.id) : null;
}

/**
 * Full-Stack Automated Expiry, 2:00 PM PKT Cut-Off, Grace / Extra Grace Period & 16.16.16.0/24 Sweep Engine.
 */
export async function runExpirySweep(
  options: ExpirySweepOptions = {}
): Promise<ExpirySweepResult> {
  const startedAt = Date.now();
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const triggeredBy = options.triggeredBy || 'CRON_2PM';
  const supabase = options.supabaseClient || getServerSupabase();
  const mk = options.mikrotikAdapter || createMikrotikRestAdapter(options);

  const errors: string[] = [];
  const schemaWarningsSet = new Set<string>();

  let remindersSent = 0;
  let enteredGrace = 0;
  let suspendedTo16Pool = 0;
  let disabledSecrets = 0;
  let kickedActiveSessions = 0;
  let skippedPaid = 0;
  let restoredPaid = 0;
  const todayYmd = new Date(nowMs).toISOString().slice(0, 10);

  // 1. Load persistent settings, subscribers, and invoices from Supabase
  const [{ settings, waConfig, tableExists }, clientsRes, invoicesRes] = await Promise.all([
    loadBillingSettingsFromDb(supabase),
    supabase.from('portal_users').select('*').eq('role', 'CLIENT'),
    supabase.from('invoices').select('*').neq('status', 'PAID'),
  ]);

  if (!tableExists) {
    schemaWarningsSet.add('Table isp_billing_settings not found in Supabase (using defaults/fallback config).');
  }

  if (clientsRes.error) {
    return {
      success: false,
      scanned: 0,
      remindersSent: 0,
      enteredGrace: 0,
      suspendedTo16Pool: 0,
      disabledSecrets: 0,
      kickedActiveSessions: 0,
      skippedPaid: 0,
      restoredPaid: 0,
      errors: [`Supabase query failed: ${clientsRes.error.message}`],
      schemaWarnings: Array.from(schemaWarningsSet),
      durationMs: Date.now() - startedAt,
      timestamp: nowIso,
    };
  }

  const dbSubscribers = (clientsRes.data || []) as Array<Record<string, any>>;
  const openInvoices = (invoicesRes.data || []) as Array<Record<string, any>>;

  const usernameBySubId = new Map<string, string>();
  for (const s of dbSubscribers) {
    const u = String(s?.username || '').trim().toLowerCase();
    if (s?.id && u) usernameBySubId.set(String(s.id), u);
  }

  // Index open unpaid dues per lowercase username (matching subscriber_id or subscriber_username)
  const unpaidByUser = new Map<
    string,
    { totalDue: number; earliestDueDate: string | null; allShiftedNextMonth: boolean }
  >();
  for (const inv of openInvoices) {
    const matchedFromId = inv?.subscriber_id ? usernameBySubId.get(String(inv.subscriber_id)) : undefined;
    const uname = matchedFromId || String(inv?.subscriber_username || '').trim().toLowerCase();
    if (!uname) continue;
    const st = String(inv?.status || '').toUpperCase();
    if (st === 'PAID' || st === 'CANCELLED') continue;
    const bal = Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0));
    if (bal <= 0) continue;
    const prev = unpaidByUser.get(uname) || {
      totalDue: 0,
      earliestDueDate: null,
      allShiftedNextMonth: true,
    };
    prev.totalDue += bal;
    if (inv.shifted_to_next_month !== true) {
      prev.allShiftedNextMonth = false;
    }
    if (inv.due_date && (!prev.earliestDueDate || String(inv.due_date) < prev.earliestDueDate)) {
      prev.earliestDueDate = String(inv.due_date);
    }
    unpaidByUser.set(uname, prev);
  }

  // Merge portal_users (CLIENT) + invoice-only subscribers with unpaid dues
  const candidatesByUser = new Map<string, { sub: Record<string, any>; isSynthetic: boolean }>();
  for (const sub of dbSubscribers) {
    const uname = String(sub.username || '').trim().toLowerCase();
    if (!uname) continue;
    candidatesByUser.set(uname, { sub, isSynthetic: false });
  }
  for (const [uname, unpaid] of unpaidByUser.entries()) {
    if (candidatesByUser.has(uname) || unpaid.totalDue <= 0) continue;
    candidatesByUser.set(uname, {
      isSynthetic: true,
      sub: {
        id: null,
        username: uname,
        full_name: uname,
        role: 'CLIENT',
        account_status: 'ACTIVE',
        billing_status: 'ACTIVE',
        is_suspended: false,
        shifted_to_next_month: unpaid.allShiftedNextMonth,
        monthly_fee: unpaid.totalDue,
        expiry_date: unpaid.earliestDueDate,
        next_billing_date: unpaid.earliestDueDate,
      },
    });
  }

  // Lazy-fetch MikroTik secrets, profiles & active sessions once
  let cachedMikrotik: {
    secretsCache: Map<string, Record<string, any>>;
    activeCache: Map<string, Array<Record<string, any>>>;
    profileNames: string[];
  } | null = null;

  const ensureMikrotikCaches = async () => {
    if (cachedMikrotik) return cachedMikrotik;
    const [secretsList, activeList, profilesList] = await Promise.all([
      mk.getSecrets().catch(() => []),
      mk.getActiveSessions().catch(() => []),
      mk.getProfiles ? mk.getProfiles().catch(() => []) : Promise.resolve([]),
    ]);
    const secretsCache = new Map<string, Record<string, any>>();
    for (const s of secretsList) {
      const key = String(s?.name || '').trim().toLowerCase();
      if (key) secretsCache.set(key, s);
    }
    const activeCache = new Map<string, Array<Record<string, any>>>();
    for (const a of activeList) {
      const key = String(a?.name || '').trim().toLowerCase();
      if (!key) continue;
      const arr = activeCache.get(key) || [];
      arr.push(a);
      activeCache.set(key, arr);
    }
    const profileNames = Array.from(
      new Set(
        (profilesList || [])
          .map((p: any) => String(p?.name || '').trim())
          .filter(Boolean)
      )
    );
    cachedMikrotik = { secretsCache, activeCache, profileNames };
    return cachedMikrotik;
  };

  // Pre-warm MikroTik cache once so paid users stuck in EXPIRED-16-POOL are detected & restored
  const mkCaches = await ensureMikrotikCaches().catch(() => null);

  // Enforce minimum 3-day (72h) post-due-date grace period before auto-suspension
  const graceHours = Math.max(72, Number(settings.grace_hours) || 72);
  const threeDaysMs = 3 * 86_400_000;
  const supportWhatsapp = waConfig?.support_whatsapp || '+923234193599';
  const isDisableMode =
    String(settings.suspension_mode || '').toUpperCase() === 'DISABLE_SECRET';
  const expiryProfileLower = String(settings.expiry_ppp_profile || 'EXPIRED-16-POOL')
    .trim()
    .toLowerCase();

  const isExpiredMkProfileName = (prof?: string | null) => {
    const p = String(prof || '').trim().toLowerCase();
    return Boolean(
      p &&
        (p === expiryProfileLower ||
          p === 'expire' ||
          p === 'expired' ||
          p.includes('expired') ||
          p.includes('16-pool') ||
          p.includes('walled'))
    );
  };

  for (const [uname, entry] of candidatesByUser.entries()) {
    const { sub, isSynthetic } = entry;
    const unpaidInfo = unpaidByUser.get(uname);
    const dueAmount = unpaidInfo?.totalDue || 0;

    const billingStatus = String(sub.billing_status || '').toUpperCase();
    const accountStatus = String(sub.account_status || 'ACTIVE').toUpperCase();
    const isDbSuspended =
      sub.is_suspended === true ||
      billingStatus === 'SUSPENDED_EXPIRED' ||
      accountStatus === 'EXPIRED' ||
      accountStatus === 'SUSPENDED';

    const liveSecForCheck = mkCaches?.secretsCache.get(uname);
    const liveActiveForCheck = mkCaches?.activeCache.get(uname) || [];
    const isMkSuspended = Boolean(
      (liveSecForCheck &&
        (isExpiredMkProfileName(liveSecForCheck.profile) ||
          liveSecForCheck.disabled === 'true' ||
          liveSecForCheck.disabled === true)) ||
        liveActiveForCheck.some((a) => String(a?.address || '').startsWith('16.16.16.'))
    );

    // -----------------------------------------------------------------------
    // STAGE 0: Auto-Restore Paid Subscribers (dueAmount <= 0 yet still suspended)
    // NEVER auto-restore newly created PENDING_RECHARGE accounts or accounts
    // whose expiry_date is not in the future (they must remain on Expiry Pool
    // until an invoice is marked PAID or a Manual Recharge extends +1 calendar month).
    // -----------------------------------------------------------------------
    const isPendingInitialRecharge =
      billingStatus === 'PENDING_RECHARGE' || accountStatus === 'PENDING_RECHARGE';
    const rawSubExpiryMs = sub.expiry_date
      ? parseExpiryDateWithCutoffMs(sub.expiry_date, settings.cutoff_time_pkt)
      : null;
    const hasValidFutureValidity = rawSubExpiryMs !== null && rawSubExpiryMs > nowMs;

    if (isPendingInitialRecharge && dueAmount <= 0) {
      skippedPaid++;
      continue;
    }

    if (dueAmount <= 0 && (isDbSuspended || isMkSuspended) && hasValidFutureValidity) {
      try {
        const restoreProfile = resolveExactSubscriberProfile({
          liveSecret: liveSecForCheck,
          subscriber: sub as any,
          mikrotikProfiles: mkCaches?.profileNames || [],
          expiryProfileName: settings.expiry_ppp_profile,
        });
        const secretId = String(liveSecForCheck?.['.id'] || liveSecForCheck?.id || '').trim();
        if (secretId && isMkSuspended) {
          await mk.patchSecret(secretId, {
            profile: restoreProfile,
            disabled: 'false',
          });
        }
        for (const sess of liveActiveForCheck) {
          const activeId = String(sess?.['.id'] || sess?.id || '').trim();
          if (activeId) {
            const kicked = await mk.kickActiveSession(activeId);
            if (kicked) kickedActiveSessions++;
          }
        }
        if (!isSynthetic && sub.id) {
          await safeUpdateSubscriber(
            supabase,
            String(sub.id),
            {
              is_suspended: false,
              billing_status: 'ACTIVE',
              account_status: 'ACTIVE',
              grace_until: null,
              grace_ends_at: null,
              last_restored_at: nowIso,
              original_package_profile: restoreProfile,
              package_name: restoreProfile,
              package_profile_name: restoreProfile,
            },
            {
              billing_status: 'ACTIVE',
              account_status: 'ACTIVE',
              grace_ends_at: null,
              last_restored_at: nowIso,
              original_package_profile: restoreProfile,
              package_profile_name: restoreProfile,
            },
            {
              account_status: 'ACTIVE',
              package_profile_name: restoreProfile,
            },
            schemaWarningsSet
          );
          await safeInsertAuditLog(
            supabase,
            {
              subscriber_id: String(sub.id),
              username: uname,
              action_type: 'RESTORED_ON_PAYMENT',
              previous_profile: liveSecForCheck?.profile || settings.expiry_ppp_profile,
              applied_profile: restoreProfile,
              triggered_by: triggeredBy,
              notes: `Auto-restored zero-due paid subscriber during expiry sweep -> "${restoreProfile}".`,
              created_at: nowIso,
            },
            schemaWarningsSet
          );
        }
        restoredPaid++;
      } catch (err: any) {
        errors.push(`Auto-restore error for paid user @${uname}: ${err?.message || 'Unknown error'}`);
      }
      skippedPaid++;
      continue;
    }

    const { nextBillingDate } = resolveSubscriberAnniversaryNextDue(sub, [], new Date(nowMs));
    const subNextDue = sub.next_billing_date ? String(sub.next_billing_date).slice(0, 10) : null;

    // -----------------------------------------------------------------------
    // STAGE 0B: Exempt "Shifted to Next Month" or future next_billing_date subscribers
    // -----------------------------------------------------------------------
    const isShiftedNextMonth = Boolean(
      (sub.shifted_to_next_month === true && (!subNextDue || todayYmd < subNextDue)) ||
        (unpaidInfo?.allShiftedNextMonth && (!unpaidInfo.earliestDueDate || todayYmd < unpaidInfo.earliestDueDate))
    );
    const hasFutureNextBillingOnly = Boolean(
      subNextDue &&
        todayYmd < subNextDue &&
        (!unpaidInfo?.earliestDueDate || unpaidInfo.earliestDueDate > todayYmd)
    );
    if (isShiftedNextMonth || hasFutureNextBillingOnly) {
      skippedPaid++;
      continue;
    }

    const rawExpiry =
      unpaidInfo?.earliestDueDate && (!subNextDue || unpaidInfo.earliestDueDate < subNextDue)
        ? unpaidInfo.earliestDueDate
        : subNextDue || sub.expiry_date || nextBillingDate || null;
    const expiryMs = parseExpiryDateWithCutoffMs(rawExpiry, settings.cutoff_time_pkt);

    const explicitGraceStr = (sub as any).grace_until || sub.grace_ends_at || null;
    const explicitGraceMs = explicitGraceStr ? Date.parse(String(explicitGraceStr)) : NaN;
    const hasExplicitFutureGrace = !Number.isNaN(explicitGraceMs) && explicitGraceMs > nowMs;

    if (!expiryMs && Number.isNaN(explicitGraceMs)) {
      skippedPaid++;
      continue;
    }

    const amountDue = dueAmount > 0 ? dueAmount : Number(sub.monthly_fee) || 2500;

    // -----------------------------------------------------------------------
    // STAGE 1: 3-Day Advance Reminder (now < expiry && expiry <= now + 3 days)
    // -----------------------------------------------------------------------
    if (expiryMs && nowMs < expiryMs && expiryMs <= nowMs + threeDaysMs && !hasExplicitFutureGrace) {
      if (billingStatus === 'SUSPENDED_EXPIRED' || billingStatus === 'GRACE_PERIOD') {
        continue;
      }
      if (!isSynthetic && sub.id) {
        const cycleKey = new Date(expiryMs).toISOString().slice(0, 7);
        if (sub.last_reminder_cycle === cycleKey || billingStatus === 'REMINDER_SENT') {
          continue;
        }

        const packageLabel = String(
          sub.package_speed || sub.package_profile_name || sub.original_package_profile || 'Fiber Broadband'
        );
        const expiryDateLabel = new Date(expiryMs).toISOString().slice(0, 10);
        const slipText = buildBilingualPaymentSlip({
          fullName: String(sub.full_name || sub.username),
          username: uname,
          packageLabel,
          amountDue,
          expiryDateLabel,
          settings,
          supportWhatsapp,
        });

        let sendStatus: 'QUEUED' | 'SENT' | 'FAILED' = 'QUEUED';
        if (!options.skipExternalWhatsapp && sub.phone) {
          // 1. Try Multi-Tenant Baileys Gateway first (hierarchical Sub-Dealer -> Dealer -> Master Admin routing)
          try {
            const daysRemaining = Math.max(0, Math.ceil((expiryMs - nowMs) / 86_400_000));
            const baileysRes = await baileysManager.sendAutomatedMessage({
              supabase,
              subscriber: sub as any,
              subscriberUsername: uname,
              eventType: 'PRE_EXPIRY_3D',
              messageVars: {
                subscriberName: String(sub.full_name || sub.username),
                username: uname,
                phone: sub.phone,
                packageName: packageLabel,
                amountDue,
                previousUnpaidBalance: 0,
                dueDate: expiryDateLabel,
                expiryDate: expiryDateLabel,
                daysRemaining,
              },
            });
            if (baileysRes.status === 'SENT') {
              sendStatus = 'SENT';
            }
          } catch {
            // Fall through to legacy webhook if configured
          }

          // 2. Legacy webhook fallback if Baileys session is not connected yet
          if (sendStatus !== 'SENT' && waConfig) {
            try {
              const normalizedPhone = normalizeToPlus92(sub.phone);
              const provider = waConfig.phone_number_id ? 'meta' : 'ultramsg';
              const sent = await dispatchOutboundWhatsAppReply(
                provider,
                normalizedPhone,
                slipText,
                waConfig
              );
              if (sent) sendStatus = 'SENT';
            } catch {
              sendStatus = 'FAILED';
            }
          }
        }

        await safeInsertWhatsappReminderLog(
          supabase,
          {
            subscriber_id: sub.id,
            username: uname,
            phone: sub.phone || null,
            message_body: slipText,
            amount_due: amountDue,
            expiry_date: new Date(expiryMs).toISOString(),
            status: sendStatus,
            created_at: nowIso,
          },
          schemaWarningsSet
        );

        await safeUpdateSubscriber(
          supabase,
          sub.id,
          {
            billing_status: 'REMINDER_SENT',
            last_reminder_cycle: cycleKey,
          },
          {
            billing_status: 'REMINDER_SENT',
            last_reminder_cycle: cycleKey,
          },
          {},
          schemaWarningsSet
        );

        await safeInsertAuditLog(
          supabase,
          {
            subscriber_id: sub.id,
            username: uname,
            action_type: 'REMINDER_3D',
            previous_profile: sub.original_package_profile || sub.package_profile_name || null,
            applied_profile: sub.package_profile_name || null,
            triggered_by: triggeredBy,
            notes: `3-Day advance payment slip (${sendStatus}) for cycle ${cycleKey}, due ${expiryDateLabel}`,
            created_at: nowIso,
          },
          schemaWarningsSet
        );

        remindersSent++;
      }
      continue;
    }

    // -----------------------------------------------------------------------
    // STAGE 2: Post-Due-Date 3-Day Grace Window (today > due_date, now < due_date + 3 days)
    // -----------------------------------------------------------------------
    const graceEndsMs = !Number.isNaN(explicitGraceMs)
      ? explicitGraceMs
      : (expiryMs ?? nowMs) + graceHours * 3_600_000;

    if ((expiryMs && nowMs >= expiryMs && nowMs < graceEndsMs) || hasExplicitFutureGrace) {
      if (billingStatus === 'GRACE_PERIOD' || billingStatus === 'SUSPENDED_EXPIRED') {
        continue;
      }
      if (dueAmount <= 0) {
        skippedPaid++;
        continue;
      }

      const graceEndsIso = new Date(graceEndsMs).toISOString();
      const dueDateYmd = expiryMs ? new Date(expiryMs).toISOString().slice(0, 10) : todayYmd;
      const graceDateYmd = graceEndsIso.slice(0, 10);
      const packageLabel = String(
        sub.package_speed || sub.package_profile_name || sub.original_package_profile || 'Fiber Broadband'
      );

      if (!isSynthetic && sub.id) {
        await safeUpdateSubscriber(
          supabase,
          sub.id,
          {
            billing_status: 'GRACE_PERIOD',
            is_suspended: false,
            grace_until: graceEndsIso,
            grace_ends_at: graceEndsIso,
          },
          {
            billing_status: 'GRACE_PERIOD',
            grace_ends_at: graceEndsIso,
          },
          {},
          schemaWarningsSet
        );

        await safeInsertAuditLog(
          supabase,
          {
            subscriber_id: sub.id,
            username: uname,
            action_type: 'ENTERED_GRACE',
            previous_profile: sub.package_profile_name || sub.package_speed || null,
            applied_profile: sub.package_profile_name || sub.package_speed || null,
            triggered_by: triggeredBy,
            notes: `Entered 3-day (${graceHours}h) post-due grace period (due ${dueDateYmd}); PPPoE stays active until ${graceDateYmd}.`,
            created_at: nowIso,
          },
          schemaWarningsSet
        );
      }

      // Immediately dispatch automated 3-day Grace Period Warning via Baileys WhatsApp
      if (!options.skipExternalWhatsapp && sub.phone) {
        baileysManager
          .sendAutomatedMessage({
            supabase,
            subscriber: sub as any,
            subscriberUsername: uname,
            eventType: 'GRACE_PERIOD_3D',
            messageVars: {
              subscriberName: String(sub.full_name || sub.username),
              username: uname,
              phone: sub.phone,
              packageName: packageLabel,
              amountDue,
              previousUnpaidBalance: 0,
              dueDate: dueDateYmd,
              graceDate: graceDateYmd,
              expiryDate: graceDateYmd,
            },
          })
          .catch(() => {});
      }

      enteredGrace++;
      continue;
    }

    // -----------------------------------------------------------------------
    // STAGE 3: Post-Grace Auto-Expiry Suspension (now >= graceEndsMs AND due_amount > 0)
    // -----------------------------------------------------------------------
    if (nowMs >= graceEndsMs) {
      if (dueAmount <= 0) {
        skippedPaid++;
        continue;
      }

      try {
        const { secretsCache, activeCache, profileNames } = await ensureMikrotikCaches();
        const liveSecret = secretsCache.get(uname);
        const secretId = String(liveSecret?.['.id'] || liveSecret?.id || '').trim();
        const liveProfile = String(liveSecret?.profile || '').trim();
        const isLiveDisabled = liveSecret?.disabled === 'true' || liveSecret?.disabled === true;
        const activeSessionsForUser = activeCache.get(uname) || [];
        const hasNon16Session = activeSessionsForUser.some(
          (sess) => !String(sess?.address || '').startsWith('16.16.16.')
        );

        const isDbMarkedSuspended =
          Boolean((sub as any).is_suspended === true) ||
          (billingStatus === 'SUSPENDED_EXPIRED' && accountStatus === 'EXPIRED');
        const isMkAlreadyIsolated = !liveSecret
          ? true
          : isDisableMode
          ? isLiveDisabled
          : liveProfile.toLowerCase() === expiryProfileLower && !hasNon16Session;

        if (isDbMarkedSuspended && isMkAlreadyIsolated) {
          continue;
        }

        // Adopt exact live MikroTik profile (never guess/hardcode "20Mbps")
        const backupProfile = resolveExactSubscriberProfile({
          liveSecret,
          subscriber: sub as any,
          mikrotikProfiles: profileNames,
          expiryProfileName: settings.expiry_ppp_profile,
        });
        const origPkgComment = upsertOrigPkgComment(liveSecret?.comment, backupProfile);

        // Ensure subscriber row exists in portal_users and back up exact original_package_profile BEFORE altering MikroTik
        let subscriberId: string | null = sub.id ? String(sub.id) : null;
        if (!subscriberId) {
          subscriberId = await ensurePortalClientForSuspension(
            supabase,
            uname,
            backupProfile,
            amountDue,
            rawExpiry,
            schemaWarningsSet
          );
        } else {
          await safeUpdateSubscriber(
            supabase,
            subscriberId,
            {
              original_package_profile: backupProfile,
              package_name: backupProfile,
              package_profile_name: backupProfile,
            },
            {
              original_package_profile: backupProfile,
              package_profile_name: backupProfile,
            },
            { package_profile_name: backupProfile },
            schemaWarningsSet
          );
        }

        if (secretId) {
          const patchPayload = isDisableMode
            ? { disabled: 'true', comment: origPkgComment }
            : {
                profile: settings.expiry_ppp_profile,
                disabled: 'false',
                comment: origPkgComment,
              };
          const patched = await mk.patchSecret(secretId, patchPayload);
          if (!patched) {
            errors.push(`MikroTik secret patch failed for @${uname}`);
          }
        } else {
          errors.push(`No MikroTik /ppp/secret found for @${uname}`);
        }

        // Kick active PPPoE session so CPE drops & redials into 16.16.16.0/24 immediately
        for (const sess of activeSessionsForUser) {
          const activeId = String(sess?.['.id'] || sess?.id || '').trim();
          if (activeId) {
            const kicked = await mk.kickActiveSession(activeId);
            if (kicked) kickedActiveSessions++;
          }
        }

        if (subscriberId) {
          await safeUpdateSubscriber(
            supabase,
            subscriberId,
            {
              is_suspended: true,
              billing_status: 'SUSPENDED_EXPIRED',
              account_status: 'EXPIRED',
              suspended_at: nowIso,
              grace_until: null,
              grace_ends_at: null,
              original_package_profile: backupProfile,
            },
            {
              billing_status: 'SUSPENDED_EXPIRED',
              account_status: 'EXPIRED',
              suspended_at: nowIso,
              grace_ends_at: null,
              original_package_profile: backupProfile,
            },
            {
              account_status: 'EXPIRED',
              package_profile_name: backupProfile,
            },
            schemaWarningsSet
          );
        }

        await safeInsertAuditLog(
          supabase,
          {
            subscriber_id: subscriberId,
            username: uname,
            action_type: isDisableMode ? 'DISABLED_SECRET' : 'SUSPENDED_16_POOL',
            previous_profile: backupProfile,
            applied_profile: isDisableMode ? 'DISABLED' : settings.expiry_ppp_profile,
            triggered_by: triggeredBy,
            notes: `Auto-expiry after grace deadline (Due: Rs. ${Math.round(amountDue).toLocaleString()}). ${
              isDisableMode
                ? 'PPPoE Secret Disabled'
                : `Shifted MikroTik secret to ${settings.expiry_ppp_profile} (16.16.16.0/24)`
            }. Active sessions kicked: ${activeSessionsForUser.length}.`,
            created_at: nowIso,
          },
          schemaWarningsSet
        );

        // Fire zero-click automated suspension WhatsApp alert via hierarchical Baileys sender
        if (!options.skipExternalWhatsapp && sub.phone) {
          baileysManager
            .sendAutomatedMessage({
              supabase,
              subscriber: sub as any,
              subscriberUsername: uname,
              eventType: 'AUTO_SUSPENSION',
              messageVars: {
                subscriberName: String(sub.full_name || sub.username),
                username: uname,
                phone: sub.phone,
                packageName: backupProfile,
                amountDue,
                previousUnpaidBalance: 0,
              },
            })
            .catch(() => {});
        }

        if (isDisableMode) disabledSecrets++;
        else suspendedTo16Pool++;
      } catch (err: any) {
        errors.push(`Suspension error for @${uname}: ${err?.message || 'Unknown error'}`);
      }
    } else {
      skippedPaid++;
    }
  }

  return {
    success: true,
    scanned: candidatesByUser.size,
    remindersSent,
    enteredGrace,
    suspendedTo16Pool,
    disabledSecrets,
    kickedActiveSessions,
    skippedPaid,
    restoredPaid,
    errors,
    schemaWarnings: Array.from(schemaWarningsSet),
    durationMs: Date.now() - startedAt,
    timestamp: nowIso,
  };
}

export interface AutoBillingCycleResult {
  success: boolean;
  scanned: number;
  invoicesGenerated: number;
  sent: number;
  whatsappSent: number;
  skipped: number;
  skippedExisting: number;
  failed: number;
  totalBilled: number;
  daysBeforeExpiry: number;
  timezone: string;
  trigger: 'startup' | 'scheduled' | 'manual';
  errors: string[];
  timestamp: string;
}

export type FiveDayPreExpiryAutoBillingResult = AutoBillingCycleResult;

export interface AutoBillingCronStatus {
  cronActive: boolean;
  daysBeforeExpiry: number;
  intervalHours: number;
  timezone: string;
  lastRunAt: string | null;
  lastTrigger: 'startup' | 'scheduled' | 'manual' | null;
  lastScanned: number;
  lastInvoicesGenerated: number;
  lastWhatsappSent: number;
  lastSkippedExisting: number;
  lastFailed: number;
  lastTotalBilled: number;
  nextScheduledRunAt: string | null;
}

const AUTO_BILLING_INTERVAL_MS = 6 * 60 * 60 * 1000; // Every 6 hours
const AUTO_BILLING_STARTUP_DELAY_MS = 15_000; // 15 seconds after server startup
const AUTO_BILLING_PKT_TIMEZONE = 'Asia/Karachi';

let autoBillingCronBootTimer: ReturnType<typeof setTimeout> | null = null;
let autoBillingCronInterval: ReturnType<typeof setInterval> | null = null;
let autoBillingInProgress = false;

const autoBillingStatusState: AutoBillingCronStatus = {
  cronActive: false,
  daysBeforeExpiry: 3,
  intervalHours: 6,
  timezone: AUTO_BILLING_PKT_TIMEZONE,
  lastRunAt: null,
  lastTrigger: null,
  lastScanned: 0,
  lastInvoicesGenerated: 0,
  lastWhatsappSent: 0,
  lastSkippedExisting: 0,
  lastFailed: 0,
  lastTotalBilled: 0,
  nextScheduledRunAt: null,
};

export function getAutoBillingCycleStatus(): AutoBillingCronStatus {
  return { ...autoBillingStatusState };
}

function getPktTodayYmd(nowMs: number): string {
  const d = new Date(nowMs);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: AUTO_BILLING_PKT_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(d);
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    if (map.year && map.month && map.day) {
      return `${map.year}-${map.month}-${map.day}`;
    }
  } catch {
    // fallback below
  }
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
    d.getUTCDate()
  ).padStart(2, '0')}`;
}

function ymdToUtcMs(ymd: string): number | null {
  const clean = String(ymd || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return null;
  const [y, m, d] = clean.split('-').map(Number);
  if (!y || !m || !d) return null;
  return Date.UTC(y, m - 1, d);
}

function resolveUpcomingDueYmdForSubscriber(
  sub: Record<string, any>,
  todayYmd: string,
  todayUtcMs: number
): string | null {
  const directExpiry = extractYmdString(sub.expiry_date || sub.next_billing_date);
  const hasInstallDate = Boolean(extractYmdString(sub.installation_date));
  const rawBillingDay = Number(sub.billing_day ?? sub.billing_anchor_day ?? 0);

  if (directExpiry) {
    if (hasInstallDate) {
      return resolveInvoiceDueDateFromInstallation({
        installationDate: sub.installation_date,
        billingAnchorDay: rawBillingDay || undefined,
        createdAt: sub.created_at,
        expiryDate: directExpiry,
        targetYearMonth: directExpiry.slice(0, 7),
        referenceDate: todayYmd,
      });
    }
    return directExpiry;
  }

  if (!hasInstallDate && (!Number.isFinite(rawBillingDay) || rawBillingDay < 1 || rawBillingDay > 31)) {
    return null;
  }

  const anchorDay = resolveInstallationAnchorDay({
    installationDate: sub.installation_date,
    billingAnchorDay: rawBillingDay || undefined,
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
  const candidateThisMs = ymdToUtcMs(candidateThis);
  if (candidateThisMs !== null && candidateThisMs >= todayUtcMs - 3 * 86_400_000) {
    return candidateThis;
  }

  return addOneCalendarMonth(candidateThis, anchorDay);
}

async function safeInsertDueInvoiceServer(
  supabase: SupabaseClient,
  payload: Record<string, any>
): Promise<{ data: any; error: any }> {
  const working: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) working[k] = v;
  }
  const coreCols = new Set([
    'invoice_no',
    'subscriber_username',
    'amount',
    'status',
    'due_date',
  ]);
  const optionalCols = new Set([
    'tenant_id',
    'subscriber_id',
    'package_profile',
    'package_name',
    'billing_month',
    'notes',
    'cycle_day',
    'billing_cycle_day',
    'base_amount',
    'material_charges',
    'billing_group_id',
    'discount_amount',
    'net_amount',
    'auto_generated',
    'shifted_to_next_month',
    'payment_date',
    'paid_at',
    'sub_dealer_id',
    'dealer_id',
    'created_by_id',
  ]);
  let lastResult: { data: any; error: any } = { data: null, error: null };

  for (let attempt = 0; attempt < 20; attempt++) {
    const { data, error } = await supabase
      .from('invoices')
      .insert([working])
      .select()
      .maybeSingle();
    if (!error) return { data, error: null };
    lastResult = { data, error };

    const msg = String(error.message || error.details || error.hint || '');
    const match =
      msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
      msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+(?:of relation|does not exist)/i);
    const missingCol = match?.[1] || null;
    if (missingCol && missingCol in working && (optionalCols.has(missingCol) || !coreCols.has(missingCol))) {
      delete working[missingCol];
      continue;
    }
    if (isMissingTableOrColumnError(error)) {
      let stripped = false;
      for (const col of optionalCols) {
        if (col in working) {
          delete working[col];
          stripped = true;
        }
      }
      if (stripped) continue;
    }
    break;
  }
  return lastResult;
}

/**
 * Automated 3-Day Pre-Expiry Auto-Billing & Discounted WhatsApp Delivery Engine (`runAutoBillingCycle`):
 * - Uses Asia/Karachi (PKT) date boundaries.
 * - Iterates active/billable subscribers (`role = 'CLIENT'`, excluding permanently suspended/disabled accounts).
 * - Triggers whenever `daysUntilExpiry <= 3` (configurable via `daysBeforeExpiry`, default 3).
 * - Deduplicates against existing invoices in the same `YYYY-MM` cycle OR within ±10 days of `due_date`
 *   OR any existing open unpaid monthly invoice.
 * - Computes exact discounted payable:
 *     baseRate = subscriber.commercial_rate || subscriber.monthly_fee || packageRate
 *     discount = subscriber.discount_amount (default 0)
 *     finalPayable = Math.max(0, baseRate - discount)
 * - Inserts `DUE` invoice with `amount = finalPayable`, `base_amount`, `discount_amount`, `net_amount`,
 *   `due_date = subscriber.expiry_date`, and `auto_generated = true`.
 * - Auto-delivers WhatsApp reminder with exact discounted payable amount.
 */
export async function runAutoBillingCycle(options?: {
  supabaseClient?: SupabaseClient | null;
  allowedSubscriberUsernames?: Set<string> | null;
  tenantId?: string | null;
  daysBeforeExpiry?: number;
  nowMs?: number;
  skipWhatsapp?: boolean;
  trigger?: 'startup' | 'scheduled' | 'manual';
}): Promise<AutoBillingCycleResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const todayYmd = getPktTodayYmd(nowMs);
  const todayUtcMs = ymdToUtcMs(todayYmd) ?? Date.now();
  const daysBeforeExpiry = Math.max(1, Math.min(15, Number(options?.daysBeforeExpiry ?? 3)));
  const trigger = options?.trigger || 'manual';

  const supabase = options?.supabaseClient || getServerSupabase();
  if (!supabase) {
    return {
      success: false,
      scanned: 0,
      invoicesGenerated: 0,
      sent: 0,
      whatsappSent: 0,
      skipped: 0,
      skippedExisting: 0,
      failed: 0,
      totalBilled: 0,
      daysBeforeExpiry,
      timezone: AUTO_BILLING_PKT_TIMEZONE,
      trigger,
      errors: ['Supabase client not initialized.'],
      timestamp: nowIso,
    };
  }

  if (autoBillingInProgress && trigger !== 'manual') {
    return {
      success: true,
      scanned: 0,
      invoicesGenerated: 0,
      sent: 0,
      whatsappSent: 0,
      skipped: 0,
      skippedExisting: 0,
      failed: 0,
      totalBilled: 0,
      daysBeforeExpiry,
      timezone: AUTO_BILLING_PKT_TIMEZONE,
      trigger,
      errors: [],
      timestamp: nowIso,
    };
  }

  autoBillingInProgress = true;
  try {
    const [{ data: clients, error: clientErr }, { data: existingInvoices, error: invErr }] =
      await Promise.all([
        supabase.from('portal_users').select('*').eq('role', 'CLIENT'),
        supabase
          .from('invoices')
          .select('id, invoice_no, subscriber_username, billing_group_id, amount, paid_amount, status, due_date, created_at, tenant_id'),
      ]);

    if (clientErr) {
      return {
        success: false,
        scanned: 0,
        invoicesGenerated: 0,
        sent: 0,
        whatsappSent: 0,
        skipped: 0,
        skippedExisting: 0,
        failed: 0,
        totalBilled: 0,
        daysBeforeExpiry,
        timezone: AUTO_BILLING_PKT_TIMEZONE,
        trigger,
        errors: [clientErr.message],
        timestamp: nowIso,
      };
    }

    const errors: string[] = [];
    if (invErr) errors.push(`Invoices query warning: ${invErr.message}`);

    const existingMonthsByUser = new Set<string>();
    const existingMonthsByGroup = new Set<string>();
    const existingDueMsByUser = new Map<string, number[]>();
    const openInvoicesByUser = new Map<string, Array<Record<string, any>>>();

    for (const inv of (existingInvoices || []) as Array<Record<string, any>>) {
      const uname = String(inv.subscriber_username || '').trim().toLowerCase();
      const grpId = String(inv.billing_group_id || '').trim();
      if (!uname && !grpId) continue;
      const invNoUpper = String(inv.invoice_no || '').trim().toUpperCase();
      if (invNoUpper.startsWith('INV-MAT-')) continue;

      const st = String(inv.status || '').toUpperCase();
      const bal = Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0));
      if (uname && st !== 'PAID' && st !== 'CANCELLED' && bal > 0) {
        const list = openInvoicesByUser.get(uname) || [];
        list.push(inv);
        openInvoicesByUser.set(uname, list);
      }

      const dueYmd = extractYmdString(inv.due_date);
      if (dueYmd) {
        const ym = dueYmd.slice(0, 7);
        if (uname) existingMonthsByUser.add(`${uname}::${ym}`);
        if (grpId) existingMonthsByGroup.add(`${grpId}::${ym}`);
        const ms = ymdToUtcMs(dueYmd);
        if (ms !== null && uname) {
          const arr = existingDueMsByUser.get(uname) || [];
          arr.push(ms);
          existingDueMsByUser.set(uname, arr);
        }
      }
    }

    const cleanTenantFilter = options?.tenantId ? String(options.tenantId).trim().toLowerCase() : null;

    const activeClients = ((clients || []) as Array<Record<string, any>>).filter((sub) => {
      const acc = String(sub.account_status || 'ACTIVE').toUpperCase();
      const bil = String(sub.billing_status || 'ACTIVE').toUpperCase();
      if (sub.is_suspended === true || sub.disabled === true || sub.is_active === false) return false;
      if (['SUSPENDED', 'DISABLED', 'DELETED', 'PENDING_RECHARGE'].includes(acc)) return false;
      if (['SUSPENDED_EXPIRED', 'PENDING_RECHARGE'].includes(bil)) return false;

      if (cleanTenantFilter) {
        const rowTenant = String(sub.tenant_id || 'youth-net').trim().toLowerCase();
        if (rowTenant !== cleanTenantFilter) return false;
      }

      const uname = String(sub.username || '').trim().toLowerCase();
      if (!uname) return false;
      if (options?.allowedSubscriberUsernames && !options.allowedSubscriberUsernames.has(uname)) {
        return false;
      }
      return true;
    });

    const [unbilledMaterialsMap, fieldLogsIndex] = await Promise.all([
      fetchUnbilledMaterialChargesMap(supabase),
      fetchUnbilledFieldMaterialLogsIndex(supabase),
    ]);
    const groupedAccounts = groupAccountsByBillingGroup(activeClients);
    let invoicesGenerated = 0;
    let whatsappSent = 0;
    let skippedExisting = 0;
    let failed = 0;
    let totalBilled = 0;

    for (const group of groupedAccounts) {
      const members = group.members;
      const primarySub = members[0];
      if (!primarySub) continue;
      const uname = String(primarySub.username || '').trim().toLowerCase();
      const expiryYmd = resolveUpcomingDueYmdForSubscriber(primarySub, todayYmd, todayUtcMs);
      if (!expiryYmd) continue;

      const expUtcMs = ymdToUtcMs(expiryYmd);
      if (expUtcMs === null) continue;
      const daysUntilExpiry = Math.round((expUtcMs - todayUtcMs) / 86_400_000);

      if (daysUntilExpiry > daysBeforeExpiry || daysUntilExpiry < -3) continue;

      const ym = expiryYmd.slice(0, 7);
      const alreadyExists =
        (group.billingGroupId && existingMonthsByGroup.has(`${group.billingGroupId}::${ym}`)) ||
        members.some((m) => {
          const mUname = String(m.username || '').trim().toLowerCase();
          if (!mUname) return false;
          if (existingMonthsByUser.has(`${mUname}::${ym}`)) return true;
          const existingDates = existingDueMsByUser.get(mUname) || [];
          return existingDates.some((ms) => Math.abs(ms - expUtcMs) <= 10 * 86_400_000);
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

        pkgItems.push(
          buildMonthlyPackageInvoiceItem({
            account: m,
            packagePrice: Math.round(mRate),
            packageName: mPkg,
          })
        );
        const rawDisc = Number(m.discount_amount ?? m.permissions?.monthly_discount ?? 0);
        if (Number.isFinite(rawDisc) && rawDisc > 0) totalDiscount += rawDisc;
      }

      if (pkgItems.length === 0) continue;

      const groupMaterials = collectUnbilledMaterialsForGroup({
        members,
        fieldLogsIndex,
        inventoryLogsByUsername: unbilledMaterialsMap,
      });
      const allLineItems: ConsolidatedInvoiceItemDraft[] = [...pkgItems, ...groupMaterials.lineItems];
      const baseRate = sumInvoiceItemAmounts(pkgItems);
      const materialCharges = Math.round(groupMaterials.totalMaterialAmount);
      const grossItemsTotal = sumInvoiceItemAmounts(allLineItems);
      const netBeforeCredit = Math.max(0, grossItemsTotal - totalDiscount);

      const availableCredit = readSubscriberCreditBalance(primarySub as any);
      const { creditApplied, finalPayable, remainingCredit } = computeCreditAppliedBilling({
        netBillAmount: netBeforeCredit,
        creditBalance: availableCredit,
      });

      const compactYm = ym.replace('-', '');
      const invoiceNo = `INV-${compactYm}-${Math.floor(1000 + Math.random() * 9000)}`;
      const anchorDay = computeBillingAnchorDay(primarySub as any);
      const invoiceDueYmd = resolveInvoiceDueDateFromInstallation({
        installationDate: primarySub.installation_date,
        billingAnchorDay: anchorDay,
        createdAt: primarySub.created_at,
        expiryDate: expiryYmd,
        targetYearMonth: ym,
        referenceDate: todayYmd,
      });
      const subTenantId = String(primarySub.tenant_id || cleanTenantFilter || 'youth-net').trim().toLowerCase();

      const { previousArrears } = computeSubscriberPreviousArrears({
        subscriberUsername: uname,
        invoices: openInvoicesByUser.get(uname) || [],
        excludeInvoiceNo: invoiceNo,
        targetDueDateYmd: invoiceDueYmd,
      });

      const noteParts: string[] = [];
      if (materialCharges > 0) {
        noteParts.push(formatMaterialChargesNoteSegment(materialCharges, groupMaterials.summaryLabel));
      }
      if (members.length > 1 || group.billingGroupId) {
        noteParts.push(formatConsolidatedItemsNoteTag(allLineItems));
      }
      if (creditApplied > 0) {
        noteParts.push(`Credit Balance Applied: -Rs. ${creditApplied.toLocaleString()}.`);
      }
      if (previousArrears > 0) {
        noteParts.push(`Previous unpaid balance: Rs. ${previousArrears.toLocaleString()}.`);
      }
      const autoNotes =
        noteParts.length > 0
          ? `Auto-generated pre-expiry cycle bill. ${noteParts.join(' ')}`
          : undefined;

      const { data: insertedAutoInv, error: insertErr } = await safeInsertDueInvoiceServer(supabase, {
        tenant_id: subTenantId,
        invoice_no: invoiceNo,
        subscriber_username: uname,
        ...(group.billingGroupId ? { billing_group_id: group.billingGroupId } : {}),
        assigned_agent_id: null,
        assigned_agent_name: null,
        amount: finalPayable,
        base_amount: baseRate,
        material_charges: materialCharges,
        discount_amount: totalDiscount + creditApplied,
        net_amount: finalPayable,
        auto_generated: true,
        paid_amount: 0,
        status: finalPayable === 0 && creditApplied > 0 ? 'PAID' : 'DUE',
        ...(finalPayable === 0 && creditApplied > 0
          ? { payment_date: todayYmd, paid_at: nowIso }
          : {}),
        due_date: invoiceDueYmd,
        cycle_day: anchorDay,
        package_profile: primaryPkgName,
        package_name: primaryPkgName,
        dealer_id: primarySub.dealer_id || null,
        sub_dealer_id: primarySub.sub_dealer_id || null,
        notes: autoNotes,
        created_at: nowIso,
      });

      if (insertErr) {
        failed++;
        errors.push(`Invoice insert failed for @${uname}: ${insertErr.message || 'Unknown error'}`);
        continue;
      }

      if (insertedAutoInv?.id && allLineItems.length > 0) {
        await insertInvoiceItemsSafe(supabase, String(insertedAutoInv.id), allLineItems).catch(() => {});
      }
      if (groupMaterials.fieldMaterialIds.length > 0) {
        await markFieldMaterialLogsAsBilled(supabase, groupMaterials.fieldMaterialIds, {
          invoiceId: insertedAutoInv?.id || null,
          invoiceNo,
        }).catch(() => {});
      }
      if (groupMaterials.inventoryLogIds.length > 0) {
        await markMaterialLogsAsBilled(supabase, groupMaterials.inventoryLogIds, {
          invoiceId: insertedAutoInv?.id || null,
          invoiceNo,
        }).catch(() => {});
      }

      if (creditApplied > 0 && primarySub.id) {
        const nextPerms = buildScheduledAndCreditPermissionsPatch((primarySub as any).permissions, {
          creditBalance: remainingCredit,
        });
        const creditPatch: Record<string, any> = {
          credit_balance: remainingCredit,
          permissions: nextPerms,
        };
        for (let attempt = 0; attempt < 4; attempt++) {
          const { error: credErr } = await supabase
            .from('portal_users')
            .update(creditPatch)
            .eq('id', primarySub.id);
          if (!credErr) break;
          const msg = String(credErr.message || '');
          const colM =
            msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
            msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+/i);
          if (colM?.[1] && colM[1] in creditPatch) {
            delete creditPatch[colM[1]];
            continue;
          }
          break;
        }
      }

      const persistedInvoiceTotal = Math.round(Number(insertedAutoInv?.amount ?? finalPayable));
      invoicesGenerated++;
      totalBilled += persistedInvoiceTotal;
      if (group.billingGroupId) existingMonthsByGroup.add(`${group.billingGroupId}::${ym}`);
      for (const m of members) {
        const mUname = String(m.username || '').trim().toLowerCase();
        if (!mUname) continue;
        existingMonthsByUser.add(`${mUname}::${ym}`);
        const arr = existingDueMsByUser.get(mUname) || [];
        arr.push(expUtcMs);
        existingDueMsByUser.set(mUname, arr);
      }

      if (!options?.skipWhatsapp && primarySub.phone) {
        try {
          const waRes = await baileysManager.sendAutomatedMessage({
            supabase,
            subscriber: primarySub as any,
            subscriberUsername: uname,
            eventType: 'INVOICE_GENERATED',
            messageVars: {
              subscriberName: String(primarySub.full_name || primarySub.username || uname),
              username: uname,
              phone: String(primarySub.phone),
              packageName: primaryPkgName,
              invoiceNo,
              baseAmount: baseRate,
              materialCharges: materialCharges > 0 ? materialCharges : undefined,
              discountAmount: totalDiscount,
              amountDue: persistedInvoiceTotal,
              totalAmount: persistedInvoiceTotal,
              previousUnpaidBalance: previousArrears,
              dueDate: invoiceDueYmd,
              expiryDate: expiryYmd,
              daysRemaining: Math.max(0, daysUntilExpiry),
              consolidatedItems: allLineItems.map((i) => ({
                itemType: i.item_type,
                accountLabel: i.account_label || null,
                username: i.subscriber_username || null,
                description: i.description,
                amount: i.amount,
              })),
            },
          });
          if (waRes.status === 'SENT') {
            whatsappSent++;
          } else if (waRes.status === 'FAILED') {
            failed++;
          }
        } catch (waErr: any) {
          failed++;
          errors.push(`WhatsApp dispatch error for @${uname}: ${waErr?.message || 'Failed'}`);
        }
      }
    }

    autoBillingStatusState.lastRunAt = nowIso;
    autoBillingStatusState.lastTrigger = trigger;
    autoBillingStatusState.lastScanned = activeClients.length;
    autoBillingStatusState.lastInvoicesGenerated = invoicesGenerated;
    autoBillingStatusState.lastWhatsappSent = whatsappSent;
    autoBillingStatusState.lastSkippedExisting = skippedExisting;
    autoBillingStatusState.lastFailed = failed;
    autoBillingStatusState.lastTotalBilled = totalBilled;
    autoBillingStatusState.daysBeforeExpiry = daysBeforeExpiry;
    if (autoBillingStatusState.cronActive) {
      autoBillingStatusState.nextScheduledRunAt = new Date(
        Date.now() + AUTO_BILLING_INTERVAL_MS
      ).toISOString();
    }

    return {
      success: true,
      scanned: activeClients.length,
      invoicesGenerated,
      sent: whatsappSent,
      whatsappSent,
      skipped: skippedExisting,
      skippedExisting,
      failed,
      totalBilled,
      daysBeforeExpiry,
      timezone: AUTO_BILLING_PKT_TIMEZONE,
      trigger,
      errors,
      timestamp: nowIso,
    };
  } finally {
    autoBillingInProgress = false;
  }
}

export async function runFiveDayPreExpiryAutoBilling(options?: {
  supabaseClient?: SupabaseClient | null;
  allowedSubscriberUsernames?: Set<string> | null;
  tenantId?: string | null;
  daysBeforeExpiry?: number;
  nowMs?: number;
  skipWhatsapp?: boolean;
  trigger?: 'startup' | 'scheduled' | 'manual';
}): Promise<AutoBillingCycleResult> {
  return runAutoBillingCycle({
    ...options,
    daysBeforeExpiry: options?.daysBeforeExpiry ?? 3,
  });
}

export function startAutoBillingScheduler(supabaseClient: SupabaseClient | null): void {
  if (autoBillingCronInterval || autoBillingCronBootTimer) return;
  autoBillingStatusState.cronActive = true;
  autoBillingStatusState.daysBeforeExpiry = 3;
  autoBillingStatusState.intervalHours = 6;
  autoBillingStatusState.nextScheduledRunAt = new Date(
    Date.now() + AUTO_BILLING_STARTUP_DELAY_MS
  ).toISOString();

  // Run automatically 15 seconds after server startup
  autoBillingCronBootTimer = setTimeout(() => {
    runAutoBillingCycle({
      supabaseClient,
      daysBeforeExpiry: 3,
      trigger: 'startup',
    })
      .then((res) => {
        console.log(
          `[Auto-Billing Cron][Startup] Scanned ${res.scanned} active subscribers | Generated ${res.invoicesGenerated} invoice(s) | WA Sent: ${res.whatsappSent} | Skipped: ${res.skippedExisting}`
        );
      })
      .catch((err) => {
        console.warn('[Auto-Billing Cron][Startup] Warning:', err?.message || err);
      });
  }, AUTO_BILLING_STARTUP_DELAY_MS);
  autoBillingCronBootTimer.unref?.();

  // Run automatically every 6 hours via setInterval (Asia/Karachi timezone)
  autoBillingCronInterval = setInterval(() => {
    runAutoBillingCycle({
      supabaseClient,
      daysBeforeExpiry: 3,
      trigger: 'scheduled',
    })
      .then((res) => {
        console.log(
          `[Auto-Billing Cron][6h] Scanned ${res.scanned} active subscribers | Generated ${res.invoicesGenerated} invoice(s) | WA Sent: ${res.whatsappSent} | Skipped: ${res.skippedExisting}`
        );
      })
      .catch((err) => {
        console.warn('[Auto-Billing Cron][6h] Warning:', err?.message || err);
      });
  }, AUTO_BILLING_INTERVAL_MS);
  autoBillingCronInterval.unref?.();
}
