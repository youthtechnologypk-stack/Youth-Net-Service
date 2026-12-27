import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { verifyJwtToken } from './authMiddleware.ts';
import { unscopedSupabase } from '../services/supabaseClient.ts';
import { resolveStaffPermissions } from '../lib/staffPermissions.ts';
import { getResellerTier, type ResellerScope } from '../lib/resellerEngine.ts';
import { normalizePaymentTransactionMode } from '../lib/ledgerCanonical.ts';
import {
  getTodayPktDateKey,
  isValidYmdDate,
  pktYmdToIsoTimestamp,
  toPktDateKey,
} from '../lib/dateFilter.ts';
import {
  addOneCalendarMonth,
  computeExactCalendarMonthRechargeExpiry,
  normalizeToYmd,
  resolveInstallationAnchorDay,
  resolveInvoiceDueDateFromInstallation,
  subtractOneCalendarMonth,
} from '../lib/calendarMonth.ts';
import {
  extractOrigPkgFromComment,
  isExpiryOrBlockedProfile,
  upsertOrigPkgAndExpiryComment,
} from '../lib/mikrotikProfileSync.ts';
import {
  buildScheduledAndCreditPermissionsPatch,
  readSubscriberScheduledPlan,
  readSubscriberScheduledPlanRate,
} from '../lib/planChange.ts';
import { lookupPackageTariffPrice } from '../lib/packageTariffs.ts';
import {
  extractPackageUsernamesFromInvoiceItems,
  fetchInvoiceItemsForInvoice,
} from '../lib/billingGroups.ts';

let cachedWorkingDb: SupabaseClient | null = null;

function isInvalidApiKeyError(err: any): boolean {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('invalid api key') ||
    msg.includes('jwt expired') ||
    msg.includes('invalid signature') ||
    msg.includes('permission denied')
  );
}

/**
 * Resolves a healthy Supabase client on the server, falling back cleanly to
 * the project's shared `unscopedSupabase` client whenever an env service key is invalid.
 */
export async function getWorkingInvoicesDb(primaryDb: SupabaseClient): Promise<SupabaseClient> {
  if (cachedWorkingDb) return cachedWorkingDb;
  try {
    const { error } = await primaryDb.from('invoices').select('id').limit(1);
    if (!error) {
      cachedWorkingDb = primaryDb;
      return primaryDb;
    }
    const { error: fbErr } = await unscopedSupabase.from('invoices').select('id').limit(1);
    if (!fbErr) {
      cachedWorkingDb = unscopedSupabase;
      return unscopedSupabase;
    }
    if (isInvalidApiKeyError(error)) {
      cachedWorkingDb = unscopedSupabase;
      return unscopedSupabase;
    }
  } catch {
    // Fall through cleanly
  }
  return primaryDb;
}

function extractMissingCol(err: any): string | null {
  const msg = String(err?.message || err?.details || err?.hint || '');
  const m =
    msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
    msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+(?:of relation|does not exist)/i) ||
    msg.match(/column\s+[a-zA-Z0-9_]+\.["']?([a-zA-Z0-9_]+)["']?\s+does not exist/i) ||
    msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+does not exist/i);
  return m?.[1] || null;
}

const SERVER_CORE_INVOICE_COLS = new Set([
  'invoice_no',
  'subscriber_username',
  'amount',
  'status',
  'due_date',
]);

const SERVER_OPTIONAL_INVOICE_COLS = new Set([
  'billing_month',
  'payment_date',
  'paid_at',
  'paid_amount',
  'payment_method',
  'notes',
  'package_profile',
  'package_name',
  'cycle_day',
  'billing_cycle_day',
  'assigned_agent',
  'assigned_agent_id',
  'assigned_agent_name',
  'shifted_to_next_month',
  'base_amount',
  'material_charges',
  'billing_group_id',
  'discount_amount',
  'net_amount',
  'auto_generated',
  'subscriber_id',
  'dealer_id',
  'sub_dealer_id',
  'created_by_id',
  'tenant_id',
  'next_due_date',
  'previous_expiry_date',
  'previous_status',
]);

export async function safeUpdateInvoiceRowAdaptive(
  db: SupabaseClient,
  invoiceId: string,
  payload: Record<string, any>
): Promise<{ data: any; error: any; appliedPayload: Record<string, any> }> {
  const working: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) working[k] = v;
  }
  let lastError: any = null;

  for (let attempt = 0; attempt < 20; attempt++) {
    if (Object.keys(working).length === 0) {
      return { data: null, error: null, appliedPayload: working };
    }
    const { data, error } = await db
      .from('invoices')
      .update(working)
      .eq('id', invoiceId)
      .select('*')
      .maybeSingle();

    if (!error) {
      return { data, error: null, appliedPayload: working };
    }

    lastError = error;
    const col = extractMissingCol(error);
    if (col && col in working && (SERVER_OPTIONAL_INVOICE_COLS.has(col) || !SERVER_CORE_INVOICE_COLS.has(col))) {
      delete working[col];
      continue;
    }
    break;
  }

  return { data: null, error: lastError, appliedPayload: working };
}

export async function safeInsertInvoiceRowAdaptive(
  db: SupabaseClient,
  payload: Record<string, any>
): Promise<{ data: any; error: any; appliedPayload: Record<string, any> }> {
  const working: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) working[k] = v;
  }
  let lastError: any = null;

  for (let attempt = 0; attempt < 20; attempt++) {
    const { data, error } = await db
      .from('invoices')
      .insert([working])
      .select('*')
      .maybeSingle();

    if (!error) {
      return { data, error: null, appliedPayload: working };
    }

    lastError = error;
    const col = extractMissingCol(error);
    if (col && col in working && (SERVER_OPTIONAL_INVOICE_COLS.has(col) || !SERVER_CORE_INVOICE_COLS.has(col))) {
      delete working[col];
      continue;
    }
    break;
  }

  return { data: null, error: lastError, appliedPayload: working };
}

export async function safeInsertPaymentTransactionAdaptive(
  db: SupabaseClient,
  payload: Record<string, any>
): Promise<{ data: any; error: any }> {
  const working: Record<string, any> = {
    ...payload,
    ...(payload.payment_mode !== undefined
      ? { payment_mode: normalizePaymentTransactionMode(payload.payment_mode) }
      : {}),
  };
  const optionalCols = new Set([
    'payment_mode',
    'payment_method',
    'payment_date',
    'collected_by_id',
    'collected_by_name',
    'notes',
    'tenant_id',
  ]);
  let lastError: any = null;

  for (let attempt = 0; attempt < 8; attempt++) {
    const { data, error } = await db
      .from('payment_transactions')
      .insert([working])
      .select('*')
      .maybeSingle();

    if (!error) {
      return { data, error: null };
    }

    lastError = error;
    const col = extractMissingCol(error);
    if (col && col in working && optionalCols.has(col)) {
      if (col === 'payment_mode' && !('payment_method' in working)) {
        working.payment_method = working.payment_mode;
      }
      delete working[col];
      continue;
    }
    break;
  }

  return { data: null, error: lastError };
}

/**
 * Keeps all `payment_transactions` linked to an invoice synchronized whenever the
 * invoice's payment receipt date (`payment_date` / `paid_at`) is edited.
 */
export async function syncLinkedPaymentTransactionsDate(
  db: SupabaseClient,
  invoiceId: string,
  paymentDateIso: string
): Promise<number> {
  if (!invoiceId || !paymentDateIso) return 0;
  try {
    const { data, error } = await db
      .from('payment_transactions')
      .update({ payment_date: paymentDateIso })
      .eq('invoice_id', invoiceId)
      .select('id');
    if (error) return 0;
    return Array.isArray(data) ? data.length : 0;
  } catch {
    return 0;
  }
}

async function resolveInvoiceActorAndScope(
  req: Request,
  db: SupabaseClient
): Promise<{
  ok: boolean;
  statusCode?: number;
  error?: string;
  caller: Record<string, any> | null;
  scope: ResellerScope;
  perms: ReturnType<typeof resolveStaffPermissions>;
}> {
  const emptyScope: ResellerScope = {
    isIsolated: false,
    tier: null,
    resellerId: null,
    allowedResellerIds: null,
    allowedSubscriberUsernames: null,
  };

  let callerId = String(req.headers['x-portal-user-id'] || '').trim();
  let callerUsername = String(req.headers['x-portal-username'] || '').trim().toLowerCase();
  let verifiedJwt: ReturnType<typeof verifyJwtToken> = null;

  const rawAuth = String(req.headers['x-portal-auth-token'] || req.headers['authorization'] || '');
  if (rawAuth.startsWith('Bearer ')) {
    const token = rawAuth.slice(7).trim();
    verifiedJwt = verifyJwtToken(token);
    if (verifiedJwt) {
      if (verifiedJwt.userId) callerId = String(verifiedJwt.userId);
      if (verifiedJwt.username) callerUsername = String(verifiedJwt.username).trim().toLowerCase();
    }
  }

  if (!callerId && !callerUsername) {
    return {
      ok: false,
      statusCode: 401,
      error: 'Authentication required to record or update invoice payments.',
      caller: null,
      scope: emptyScope,
      perms: resolveStaffPermissions(null),
    };
  }

  let caller: Record<string, any> | null = null;
  if (callerId) {
    const { data } = await db.from('portal_users').select('*').eq('id', callerId).maybeSingle();
    if (data) caller = data;
  }
  if (!caller && callerUsername) {
    const { data } = await db
      .from('portal_users')
      .select('*')
      .ilike('username', callerUsername)
      .limit(1)
      .maybeSingle();
    if (data) caller = data;
  }
  if (!caller && verifiedJwt) {
    caller = {
      id: verifiedJwt.userId || callerId || 'verified-jwt',
      username: verifiedJwt.username || callerUsername,
      full_name: verifiedJwt.fullName || verifiedJwt.username || 'Portal Staff',
      role: verifiedJwt.role || 'ADMIN',
      tenant_id: verifiedJwt.tenantId || verifiedJwt.tenant_id || 'youth-net',
    };
  }

  if (!caller || !caller.id) {
    return {
      ok: false,
      statusCode: 401,
      error: 'Invalid or expired portal session.',
      caller: null,
      scope: emptyScope,
      perms: resolveStaffPermissions(null),
    };
  }

  const perms = resolveStaffPermissions(caller as any);
  const tier = getResellerTier(caller as any);
  if (tier === 'DEALER' || tier === 'SUB_DEALER') {
    const allowedIds = new Set<string>([String(caller.id)]);
    if (tier === 'DEALER') {
      const { data: children } = await db
        .from('portal_users')
        .select('id')
        .eq('parent_dealer_id', caller.id);
      for (const ch of children || []) {
        if (ch?.id) allowedIds.add(String(ch.id));
      }
    }
    const { data: subs } = await db
      .from('portal_users')
      .select('username, dealer_id, sub_dealer_id, created_by_id')
      .eq('role', 'CLIENT');
    const allowedUsernames = new Set<string>();
    for (const s of subs || []) {
      const matchesSub = s.sub_dealer_id && allowedIds.has(String(s.sub_dealer_id));
      const matchesDealer = tier === 'DEALER' && s.dealer_id && allowedIds.has(String(s.dealer_id));
      const matchesCreator = s.created_by_id && allowedIds.has(String(s.created_by_id));
      if (matchesSub || matchesDealer || matchesCreator) {
        const u = String(s.username || '').trim().toLowerCase();
        if (u) allowedUsernames.add(u);
      }
    }
    return {
      ok: true,
      caller,
      perms,
      scope: {
        isIsolated: true,
        tier,
        resellerId: String(caller.id),
        allowedResellerIds: allowedIds,
        allowedSubscriberUsernames: allowedUsernames,
      },
    };
  }

  return { ok: true, caller, perms, scope: emptyScope };
}

function isInvoiceInActorScope(scope: ResellerScope, invoice: Record<string, any>): boolean {
  if (!scope.isIsolated) return true;
  const uname = String(invoice.subscriber_username || '').trim().toLowerCase();
  if (uname && scope.allowedSubscriberUsernames?.has(uname)) return true;
  if (scope.allowedResellerIds) {
    if (invoice.sub_dealer_id && scope.allowedResellerIds.has(String(invoice.sub_dealer_id))) {
      return true;
    }
    if (
      scope.tier === 'DEALER' &&
      invoice.dealer_id &&
      scope.allowedResellerIds.has(String(invoice.dealer_id))
    ) {
      return true;
    }
  }
  return false;
}

const inFlightInvoicePayLocks = new Set<string>();
const inFlightTxMutationLocks = new Set<string>();

async function applySubscriberExpiryAndMikrotikSyncServer(
  db: SupabaseClient,
  params: {
    subscriberUsername: string;
    targetExpiryYmd: string;
    explicitPrevStatus?: string | null;
    cycleDayFallback?: number | null;
    mikrotik?: ServerMikrotikRollbackDeps;
    auditActionType: string;
    auditNote: string;
  }
): Promise<{
  updated: boolean;
  restoredExpiryYmd: string;
  restoredStatus: 'ACTIVE' | 'EXPIRED' | 'SUSPENDED';
  mikrotikSynced: boolean;
}> {
  const cleanUser = String(params.subscriberUsername || '').trim().toLowerCase();
  const targetYmd = params.targetExpiryYmd;
  const todayPkt = getTodayPktDateKey();
  const isDateExpired = targetYmd < todayPkt;
  const prevUpper = String(params.explicitPrevStatus || '').trim().toUpperCase();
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

  const { data: userRow } = cleanUser
    ? await db
        .from('portal_users')
        .select('*')
        .ilike('username', cleanUser)
        .limit(1)
        .maybeSingle()
    : { data: null };

  const anchorOverride = resolveInstallationAnchorDay({
    installationDate: (userRow as any)?.installation_date,
    billingAnchorDay: (userRow as any)?.billing_anchor_day || params.cycleDayFallback,
    createdAt: (userRow as any)?.created_at,
    expiryDate: targetYmd,
  });
  const restoredDay = (userRow as any)?.installation_date
    ? anchorOverride
    : Number(targetYmd.slice(8, 10)) || anchorOverride;
  const targetExpiryIso = `${targetYmd}T14:00:00+05:00`;

  if (userRow?.id) {
    const userPatch: Record<string, any> = {
      expiry_date: targetExpiryIso,
      next_billing_date: targetYmd,
      billing_anchor_day: restoredDay,
      billing_day: restoredDay,
      account_status: restoredAccountStatus,
      billing_status: restoredBillingStatus,
      is_suspended: shouldBeExpiredOrSuspended,
      shifted_to_next_month: false,
    };
    for (let attempt = 0; attempt < 12; attempt++) {
      if (Object.keys(userPatch).length === 0) break;
      const { error: uErr } = await db
        .from('portal_users')
        .update(userPatch)
        .eq('id', userRow.id);
      if (!uErr) break;
      const mCol = extractMissingCol(uErr);
      if (mCol && mCol in userPatch) {
        delete userPatch[mCol];
        continue;
      }
      break;
    }
  }

  let mikrotikSynced = false;
  if (
    cleanUser &&
    params.mikrotik?.getAllRouters &&
    params.mikrotik?.getRouterCredentials &&
    params.mikrotik?.updatePppoeSecretInMikrotik
  ) {
    try {
      const routers = (await params.mikrotik.getAllRouters()) || [];
      const primaryRouter = routers[0];
      if (primaryRouter?.id) {
        const creds = await params.mikrotik.getRouterCredentials(primaryRouter.id);
        if (creds && creds.host) {
          let expiryPool = 'EXPIRED-16-POOL';
          try {
            const { data: settingsRow } = await db
              .from('isp_billing_settings')
              .select('expiry_ppp_profile')
              .eq('id', 1)
              .maybeSingle();
            if (settingsRow?.expiry_ppp_profile) {
              expiryPool = String(settingsRow.expiry_ppp_profile).trim();
            }
          } catch {}

          let existingComment = '';
          let existingProfile = '';
          if (params.mikrotik.routerOSPool?.execute) {
            try {
              const found = await Promise.race([
                params.mikrotik.routerOSPool.execute(
                  creds,
                  async (api) => {
                    const secrets: any = await api.write('/ppp/secret/print');
                    if (Array.isArray(secrets)) {
                      return secrets.find(
                        (s: any) => String(s?.name || '').trim().toLowerCase() === cleanUser
                      );
                    }
                    return null;
                  },
                  4000
                ),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
              ]);
              if (found) {
                existingComment = String(found.comment || '');
                existingProfile = String(found.profile || '');
              }
            } catch {}
          }

          const origPkg =
            extractOrigPkgFromComment(existingComment, expiryPool) ||
            (userRow as any)?.original_package_profile ||
            (userRow as any)?.package_profile_name ||
            (userRow as any)?.package_speed ||
            (!isExpiryOrBlockedProfile(existingProfile, expiryPool) ? existingProfile : '') ||
            '';

          const updatedComment = upsertOrigPkgAndExpiryComment(existingComment, {
            profileName: origPkg || undefined,
            expiryYmd: targetYmd,
          });

          if (shouldBeExpiredOrSuspended) {
            const mkRes = await Promise.race([
              params.mikrotik.updatePppoeSecretInMikrotik(creds, cleanUser, {
                profile: expiryPool,
                disabled: restoredAccountStatus === 'SUSPENDED',
                comment: updatedComment,
              }),
              new Promise<{ success: boolean }>((resolve) =>
                setTimeout(() => resolve({ success: false }), 4500)
              ),
            ]);
            mikrotikSynced = Boolean(mkRes?.success);
            if (params.mikrotik.kickPppoeSessionByUsername) {
              await Promise.race([
                params.mikrotik.kickPppoeSessionByUsername(creds, cleanUser),
                new Promise((resolve) => setTimeout(resolve, 3500)),
              ]).catch(() => {});
            }
          } else if (origPkg) {
            const mkRes = await Promise.race([
              params.mikrotik.updatePppoeSecretInMikrotik(creds, cleanUser, {
                profile: origPkg,
                disabled: false,
                comment: updatedComment,
              }),
              new Promise<{ success: boolean }>((resolve) =>
                setTimeout(() => resolve({ success: false }), 4500)
              ),
            ]);
            mikrotikSynced = Boolean(mkRes?.success);
          }
        }
      }
    } catch {}
  }

  if (cleanUser) {
    try {
      const { error: auditErr } = await db.from('expiry_audit_logs').insert([
        {
          subscriber_id: userRow?.id ? String(userRow.id) : null,
          username: cleanUser,
          action_type: params.auditActionType,
          applied_profile: restoredAccountStatus,
          triggered_by: 'ADMIN',
          notes: params.auditNote,
          created_at: new Date().toISOString(),
        },
      ]);
      if (auditErr && String(auditErr.code || '') === '23514') {
        await db.from('expiry_audit_logs').insert([
          {
            subscriber_id: userRow?.id ? String(userRow.id) : null,
            username: cleanUser,
            action_type: 'GRACE_EXTENDED',
            applied_profile: restoredAccountStatus,
            triggered_by: 'ADMIN',
            notes: `[${params.auditActionType}] ${params.auditNote}`,
            created_at: new Date().toISOString(),
          },
        ]);
      }
    } catch {}
  }

  return {
    updated: Boolean(userRow?.id),
    restoredExpiryYmd: targetYmd,
    restoredStatus: restoredAccountStatus,
    mikrotikSynced,
  };
}

async function adjustAgentCashInHand(
  db: SupabaseClient,
  collectorId: string | null | undefined,
  deltaAmount: number
): Promise<void> {
  const cid = String(collectorId || '').trim();
  if (!cid || !Number.isFinite(deltaAmount) || Math.abs(deltaAmount) < 0.001) return;
  try {
    const { data: collectorRow } = await db
      .from('portal_users')
      .select('id, role, cash_in_hand')
      .eq('id', cid)
      .maybeSingle();
    if (collectorRow && String((collectorRow as any).role || '').toUpperCase() === 'AGENT') {
      const curCash = Number((collectorRow as any).cash_in_hand) || 0;
      await db
        .from('portal_users')
        .update({ cash_in_hand: Math.max(0, curCash + deltaAmount) })
        .eq('id', collectorRow.id);
    }
  } catch {}
}

async function safeUpdatePaymentTransactionAdaptive(
  db: SupabaseClient,
  txId: string,
  payload: Record<string, any>
): Promise<{ data: any; error: any; appliedPayload: Record<string, any> }> {
  const working: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) working[k] = v;
  }
  const optionalCols = new Set([
    'payment_mode',
    'payment_method',
    'payment_date',
    'collected_by_id',
    'collected_by_name',
    'notes',
    'previous_amount',
    'edited_by',
    'edited_at',
    'edit_reason',
  ]);
  let lastError: any = null;

  for (let attempt = 0; attempt < 12; attempt++) {
    if (Object.keys(working).length === 0) {
      return { data: null, error: null, appliedPayload: working };
    }
    const { data, error } = await db
      .from('payment_transactions')
      .update(working)
      .eq('id', txId)
      .select('*')
      .maybeSingle();

    if (!error) {
      return { data, error: null, appliedPayload: working };
    }
    lastError = error;
    const col = extractMissingCol(error);
    if (col && col in working && optionalCols.has(col)) {
      if (col === 'payment_mode' && !('payment_method' in working)) {
        working.payment_method = working.payment_mode;
      }
      delete working[col];
      continue;
    }
    break;
  }

  return { data: null, error: lastError, appliedPayload: working };
}

async function resolveSnapshotPrevExpiryForInvoice(
  db: SupabaseClient,
  invoice: Record<string, any>,
  cleanUser: string
): Promise<{ prevExpiry: string | null; prevStatus: string | null }> {
  let snapshotPrevExpiry: string | null = normalizeToYmd(invoice.previous_expiry_date);
  let snapshotPrevStatus: string | null = invoice.previous_status
    ? String(invoice.previous_status).trim().toUpperCase()
    : null;
  const invNo = String(invoice.invoice_no || '').trim();

  if (!snapshotPrevExpiry && invNo && cleanUser) {
    try {
      const { data: auditRows } = await db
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
          const parsedExp = normalizeToYmd(match[1] === 'NONE' ? undefined : match[1]);
          if (parsedExp) snapshotPrevExpiry = parsedExp;
          if (!snapshotPrevStatus && match[2]) {
            snapshotPrevStatus = String(match[2]).trim().toUpperCase();
          }
          break;
        }
      }
    } catch {}
  }

  return { prevExpiry: snapshotPrevExpiry, prevStatus: snapshotPrevStatus };
}

export function registerInvoicesPaymentApi(
  app: Express,
  primaryDb: SupabaseClient,
  mikrotikDeps?: ServerMikrotikRollbackDeps
): void {
  // POST /api/invoices/:id/pay — Mark invoice PAID/PARTIAL with explicit selectable Payment Received Date
  app.post('/api/invoices/:id/pay', async (req: Request, res: Response) => {
    const invoiceId = String(req.params.id || '').trim();
    if (!invoiceId || invoiceId.length > 80) {
      return res.status(400).json({ success: false, error: 'Invalid invoice ID.' });
    }
    if (inFlightInvoicePayLocks.has(invoiceId)) {
      return res.status(409).json({
        success: false,
        error: 'A payment for this invoice is already being processed. Please wait.',
      });
    }
    inFlightInvoicePayLocks.add(invoiceId);

    try {
      const db = await getWorkingInvoicesDb(primaryDb);
      const auth = await resolveInvoiceActorAndScope(req, db);
      if (!auth.ok || !auth.caller) {
        return res.status(auth.statusCode || 401).json({ success: false, error: auth.error });
      }
      if (!auth.perms.collect_fee) {
        return res.status(403).json({
          success: false,
          error: 'Permission Denied: Receive Cash / Collect Fee permission is required.',
        });
      }

      const { data: existing, error: fetchErr } = await db
        .from('invoices')
        .select('*')
        .eq('id', invoiceId)
        .maybeSingle();

      if (fetchErr) {
        return res.status(500).json({ success: false, error: fetchErr.message });
      }
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Invoice not found.' });
      }
      if (!isInvoiceInActorScope(auth.scope, existing)) {
        return res.status(403).json({
          success: false,
          error: 'Access Denied: Invoice is outside your Dealer/Sub-Dealer scope.',
        });
      }

      const totalAmount = Number(existing.amount) || 0;
      const previousPaid = Number(existing.paid_amount) || 0;
      const remainingDue = Math.max(0, totalAmount - previousPaid);
      const existingStatusUpper = String(existing.status || '').trim().toUpperCase();
      const allowExtraPayment =
        req.body?.allow_extra_payment === true || req.body?.allowExtraPayment === true;

      if (existingStatusUpper === 'PAID' && remainingDue <= 0 && !allowExtraPayment) {
        return res.status(409).json({
          success: false,
          error: `Invoice #${existing.invoice_no} is already PAID (Rs. 0 balance remaining). Use Edit Payment to modify it or enable Extra Payment.`,
        });
      }

      const rawAmountPaid =
        req.body?.amount_paid !== undefined ? Number(req.body.amount_paid) : remainingDue;
      if (!Number.isFinite(rawAmountPaid) || rawAmountPaid <= 0) {
        return res.status(400).json({
          success: false,
          error: 'Payment received amount must be greater than 0.',
        });
      }

      if (!allowExtraPayment) {
        try {
          const { data: recentTxs } = await db
            .from('payment_transactions')
            .select('id, amount_paid, created_at')
            .eq('invoice_id', invoiceId)
            .order('created_at', { ascending: false })
            .limit(3);
          const nowMs = Date.now();
          const duplicateTx = (recentTxs || []).find((tx: any) => {
            const txAmt = Number(tx?.amount_paid || 0);
            const createdMs = tx?.created_at ? new Date(tx.created_at).getTime() : 0;
            return (
              Math.abs(txAmt - rawAmountPaid) < 0.01 &&
              createdMs > 0 &&
              nowMs - createdMs >= 0 &&
              nowMs - createdMs <= 15_000
            );
          });
          if (duplicateTx) {
            return res.status(409).json({
              success: false,
              error: `Duplicate payment blocked: Rs. ${rawAmountPaid} for Invoice #${existing.invoice_no} was just recorded moments ago.`,
            });
          }
        } catch {}
      }

      const rawPaymentDate = req.body?.payment_date
        ? String(req.body.payment_date).trim().slice(0, 10)
        : req.body?.paid_at
        ? toPktDateKey(String(req.body.paid_at)) || getTodayPktDateKey()
        : getTodayPktDateKey();

      if (!isValidYmdDate(rawPaymentDate)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid Payment Received Date. Expected YYYY-MM-DD.',
        });
      }

      const paymentDateIso = pktYmdToIsoTimestamp(rawPaymentDate);
      const newPaidTotal = previousPaid + rawAmountPaid;
      const remainingAfter = totalAmount - newPaidTotal;
      const newStatus: 'PAID' | 'PARTIAL' = remainingAfter <= 0 ? 'PAID' : 'PARTIAL';
      const finalPaidAmount = remainingAfter <= 0 && !allowExtraPayment ? totalAmount : newPaidTotal;

      let nextExpiryYmd: string | null = null;
      let nextExpiryIso: string | null = null;
      let nextCycleDay: number | null = null;
      let capturedPrevExpiryYmd: string | null = null;
      let capturedPrevStatus: string | null = null;

      let restoredAccounts: string[] = [];
      let invoiceItemsList: any[] = [];

      if (newStatus === 'PAID') {
        const subUsername = String(existing.subscriber_username || '').trim().toLowerCase();
        const { data: subRow } = subUsername
          ? await db
              .from('portal_users')
              .select('*')
              .ilike('username', subUsername)
              .limit(1)
              .maybeSingle()
          : { data: null };

        const reqPrevExpiry = normalizeToYmd(req.body?.previous_expiry_date);
        const reqPrevStatus = req.body?.previous_status
          ? String(req.body.previous_status).trim().toUpperCase()
          : null;
        capturedPrevExpiryYmd =
          normalizeToYmd(existing.previous_expiry_date) ||
          reqPrevExpiry ||
          normalizeToYmd((subRow as any)?.expiry_date || (subRow as any)?.next_billing_date);
        capturedPrevStatus =
          (existing.previous_status
            ? String(existing.previous_status).trim().toUpperCase()
            : null) ||
          reqPrevStatus ||
          (subRow
            ? String(
                (subRow as any)?.account_status ||
                  ((subRow as any)?.is_suspended ||
                  (subRow as any)?.billing_status === 'SUSPENDED_EXPIRED'
                    ? 'EXPIRED'
                    : 'ACTIVE')
              )
                .trim()
                .toUpperCase()
            : null);

        const reqNextDueRaw = req.body?.next_due_date
          ? String(req.body.next_due_date).trim().slice(0, 10)
          : '';
        const isExplicitCustomExpiry =
          req.body?.is_custom_expiry === true && isValidYmdDate(reqNextDueRaw);
        const invoiceDueYmd = normalizeToYmd(existing.due_date);

        const installAnchorDay = resolveInstallationAnchorDay({
          installationDate: (subRow as any)?.installation_date,
          billingAnchorDay: (subRow as any)?.billing_anchor_day || existing.cycle_day,
          createdAt: (subRow as any)?.created_at,
          expiryDate: invoiceDueYmd || (subRow as any)?.expiry_date || (subRow as any)?.next_billing_date,
          fallbackDate: rawPaymentDate,
        });

        // Strict Expiry Rule: calculate new validity as invoice.due_date + 1 month (NEVER payment_date + 1 month)
        if (isExplicitCustomExpiry) {
          nextExpiryYmd = reqNextDueRaw;
          nextExpiryIso = `${reqNextDueRaw}T14:00:00+05:00`;
          nextCycleDay = Number(reqNextDueRaw.slice(8, 10)) || installAnchorDay;
        } else if (invoiceDueYmd) {
          const dueAnchor = Number(invoiceDueYmd.slice(8, 10)) || installAnchorDay;
          nextExpiryYmd = addOneCalendarMonth(invoiceDueYmd, dueAnchor);
          nextExpiryIso = `${nextExpiryYmd}T14:00:00+05:00`;
          nextCycleDay = dueAnchor;
        } else {
          const computed = computeExactCalendarMonthRechargeExpiry({
            invoiceDueDateRaw: null,
            currentExpiryRaw: (subRow as any)?.expiry_date || (subRow as any)?.next_billing_date || null,
            referenceDate: rawPaymentDate,
            installationDate: (subRow as any)?.installation_date || null,
            anchorDay: installAnchorDay,
            months: 1,
          });
          nextExpiryYmd = computed.expiryYmd;
          nextExpiryIso = computed.expiryIso;
          nextCycleDay = computed.billingDay;
        }

        // Resolve ALL accounts in this invoice's group (`invoice_items` monthly_package -> `billing_group_id` -> primary username)
        invoiceItemsList = await fetchInvoiceItemsForInvoice(db, invoiceId).catch(() => []);
        const memberUsernameSet = new Set<string>(
          extractPackageUsernamesFromInvoiceItems(invoiceItemsList, subUsername)
        );
        const resolvedBillingGroupId = String(
          existing.billing_group_id || (subRow as any)?.billing_group_id || ''
        ).trim();
        if (resolvedBillingGroupId) {
          try {
            const { data: siblings } = await db
              .from('portal_users')
              .select('username')
              .eq('billing_group_id', resolvedBillingGroupId);
            for (const s of siblings || []) {
              const u = String((s as any)?.username || '').trim().toLowerCase();
              if (u) memberUsernameSet.add(u);
            }
          } catch {}
        }
        if (subUsername) memberUsernameSet.add(subUsername);
        restoredAccounts = Array.from(memberUsernameSet).filter(Boolean);

        const shouldSyncExpiry = req.body?.sync_subscriber_expiry === true || restoredAccounts.length > 1;
        for (const memberUname of restoredAccounts) {
          let memberRow: any =
            memberUname === subUsername ? subRow : null;
          if (!memberRow) {
            const { data: fetchedMember } = await db
              .from('portal_users')
              .select('*')
              .ilike('username', memberUname)
              .limit(1)
              .maybeSingle();
            memberRow = fetchedMember || null;
          }

          const mPrevExp =
            memberUname === subUsername
              ? capturedPrevExpiryYmd
              : normalizeToYmd(memberRow?.expiry_date || memberRow?.next_billing_date);
          const mPrevStatus =
            memberUname === subUsername
              ? capturedPrevStatus
              : memberRow
              ? String(memberRow.account_status || 'ACTIVE').trim().toUpperCase()
              : 'ACTIVE';

          if (shouldSyncExpiry && memberRow?.id) {
            const scheduledPlan = readSubscriberScheduledPlan(memberRow);
            const scheduledPlanRate = readSubscriberScheduledPlanRate(memberRow);
            const appliedRate = scheduledPlan
              ? scheduledPlanRate && scheduledPlanRate > 0
                ? scheduledPlanRate
                : lookupPackageTariffPrice(scheduledPlan).pricePkr
              : null;
            const clearedPerms = scheduledPlan
              ? buildScheduledAndCreditPermissionsPatch(memberRow.permissions, {
                  scheduledPlan: null,
                  scheduledPlanRate: null,
                })
              : null;

            const userPatch: Record<string, any> = {
              account_status: 'ACTIVE',
              billing_status: 'ACTIVE',
              is_suspended: false,
              shifted_to_next_month: false,
              grace_until: null,
              grace_ends_at: null,
              last_restored_at: new Date().toISOString(),
              expiry_date: nextExpiryIso,
              next_billing_date: nextExpiryYmd,
              billing_anchor_day: nextCycleDay,
              ...(scheduledPlan
                ? {
                    package_name: scheduledPlan,
                    package_profile_name: scheduledPlan,
                    original_package_profile: scheduledPlan,
                    assigned_package_profile: scheduledPlan,
                    package_speed: scheduledPlan,
                    scheduled_plan: null,
                    ...(appliedRate
                      ? { package_rate: appliedRate, monthly_fee: appliedRate, commercial_rate: appliedRate }
                      : {}),
                    ...(clearedPerms ? { permissions: clearedPerms } : {}),
                  }
                : {}),
            };
            for (let attempt = 0; attempt < 12; attempt++) {
              const { error: uErr } = await db
                .from('portal_users')
                .update(userPatch)
                .eq('id', memberRow.id);
              if (!uErr) break;
              const mCol = extractMissingCol(uErr);
              if (mCol && mCol in userPatch) {
                delete userPatch[mCol];
                if (Object.keys(userPatch).length === 0) break;
                continue;
              }
              break;
            }
          }

          if (shouldSyncExpiry && mikrotikDeps && nextExpiryYmd) {
            await applySubscriberExpiryAndMikrotikSyncServer(db, {
              subscriberUsername: memberUname,
              targetExpiryYmd: nextExpiryYmd,
              explicitPrevStatus: 'ACTIVE',
              cycleDayFallback: nextCycleDay,
              mikrotik: mikrotikDeps,
              auditActionType: 'RESTORED_ON_PAYMENT',
              auditNote: `Payment recorded for #${existing.invoice_no} (due ${invoiceDueYmd || 'N/A'} + 1m -> Valid till ${nextExpiryYmd}) [INV_NO:${existing.invoice_no}|PREV_EXP:${mPrevExp || 'NONE'}|PREV_STATUS:${mPrevStatus || 'ACTIVE'}]`,
            }).catch(() => {});
          } else if (memberUname && existing.invoice_no) {
            try {
              await db.from('expiry_audit_logs').insert([
                {
                  subscriber_id: memberRow?.id || null,
                  username: memberUname,
                  action_type: 'RESTORED_ON_PAYMENT',
                  applied_profile: 'ACTIVE',
                  triggered_by: 'ADMIN',
                  notes: `Payment recorded for #${existing.invoice_no} (due ${invoiceDueYmd || 'N/A'} + 1m -> Valid till ${nextExpiryYmd}) [INV_NO:${existing.invoice_no}|PREV_EXP:${mPrevExp || 'NONE'}|PREV_STATUS:${mPrevStatus || 'ACTIVE'}]`,
                  created_at: new Date().toISOString(),
                },
              ]);
            } catch {}
          }
        }
      }

      const invoicePatch: Record<string, any> = {
        status: newStatus,
        paid_amount: finalPaidAmount,
        payment_date: rawPaymentDate,
        paid_at: paymentDateIso,
        ...(newStatus === 'PAID'
          ? {
              shifted_to_next_month: false,
              ...(nextExpiryYmd ? { due_date: nextExpiryYmd, next_due_date: nextExpiryYmd } : {}),
              ...(capturedPrevExpiryYmd ? { previous_expiry_date: capturedPrevExpiryYmd } : {}),
              ...(capturedPrevStatus ? { previous_status: capturedPrevStatus } : {}),
            }
          : {}),
      };
      if (req.body?.cycle_day !== undefined) {
        const cDay = Number(req.body.cycle_day);
        if (Number.isFinite(cDay) && cDay >= 1 && cDay <= 31) {
          invoicePatch.cycle_day = Math.round(cDay);
        }
      } else if (nextCycleDay !== null) {
        invoicePatch.cycle_day = nextCycleDay;
      }

      const { data: updatedInv, error: updErr, appliedPayload } = await safeUpdateInvoiceRowAdaptive(
        db,
        invoiceId,
        invoicePatch
      );
      if (updErr) {
        return res.status(500).json({ success: false, error: updErr.message });
      }

      const rawPaymentMethod = String(
        req.body?.payment_method || req.body?.payment_mode || 'Cash Handover'
      )
        .trim()
        .slice(0, 80);
      const txPaymentMode = normalizePaymentTransactionMode(rawPaymentMethod);

      const collectedById = req.body?.collected_by_id
        ? String(req.body.collected_by_id).trim()
        : existing.assigned_agent_id || auth.caller.id || null;
      const collectedByName = String(
        req.body?.collected_by_name ||
          auth.caller.full_name ||
          existing.assigned_agent_name ||
          'Billing Desk'
      )
        .trim()
        .slice(0, 120);

      const notesText = req.body?.notes
        ? String(req.body.notes).trim().slice(0, 500)
        : `Payment received on ${rawPaymentDate} for Invoice #${existing.invoice_no} (${rawPaymentMethod})`;

      const txInsert = await safeInsertPaymentTransactionAdaptive(db, {
        invoice_id: existing.id,
        subscriber_username: existing.subscriber_username,
        collected_by_id: collectedById,
        collected_by_name: collectedByName,
        amount_paid: rawAmountPaid,
        payment_mode: txPaymentMode,
        payment_date: paymentDateIso,
        notes: notesText,
        ...(existing.tenant_id ? { tenant_id: existing.tenant_id } : {}),
      });

      return res.json({
        success: true,
        data: {
          invoice: updatedInv || { ...existing, ...appliedPayload },
          paymentTransaction: txInsert.data || null,
          paymentDate: rawPaymentDate,
          paidAt: paymentDateIso,
          ...(nextExpiryYmd ? { nextExpiryDate: nextExpiryYmd, nextExpiryIso } : {}),
          restored_accounts: restoredAccounts,
          invoice_items: invoiceItemsList,
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to record invoice payment.',
      });
    } finally {
      inFlightInvoicePayLocks.delete(invoiceId);
    }
  });

  // PATCH / PUT / POST /api/payment-transactions/:id — Full edit (amount, method, date, collector, notes, optional expiry_date)
  const handleUpdatePaymentTransaction = async (req: Request, res: Response) => {
    const txId = String(req.params.id || '').trim();
    if (!txId || txId.length > 80) {
      return res.status(400).json({ success: false, error: 'Invalid payment transaction ID.' });
    }
    if (inFlightTxMutationLocks.has(txId)) {
      return res.status(409).json({
        success: false,
        error: 'This payment transaction is currently being updated. Please wait.',
      });
    }
    inFlightTxMutationLocks.add(txId);

    try {
      const db = await getWorkingInvoicesDb(primaryDb);
      const auth = await resolveInvoiceActorAndScope(req, db);
      if (!auth.ok || !auth.caller) {
        return res.status(auth.statusCode || 401).json({ success: false, error: auth.error });
      }
      if (!auth.perms.edit_delete_invoice) {
        return res.status(403).json({
          success: false,
          error: 'Permission Denied: Edit & Delete Invoice / Payment permission is required.',
        });
      }

      const { data: existingTx, error: txFetchErr } = await db
        .from('payment_transactions')
        .select('*')
        .eq('id', txId)
        .maybeSingle();

      if (txFetchErr) {
        return res.status(500).json({ success: false, error: txFetchErr.message });
      }
      if (!existingTx) {
        return res.status(404).json({ success: false, error: 'Payment transaction not found.' });
      }

      let linkedInv: Record<string, any> | null = null;
      if (existingTx.invoice_id) {
        const { data } = await db
          .from('invoices')
          .select('*')
          .eq('id', existingTx.invoice_id)
          .maybeSingle();
        linkedInv = data || null;
        if (linkedInv && !isInvoiceInActorScope(auth.scope, linkedInv)) {
          return res.status(403).json({
            success: false,
            error: 'Access Denied: Payment transaction is outside your Dealer/Sub-Dealer scope.',
          });
        }
      } else if (auth.scope.isIsolated) {
        const txUser = String(existingTx.subscriber_username || '').trim().toLowerCase();
        if (!txUser || !auth.scope.allowedSubscriberUsernames?.has(txUser)) {
          return res.status(403).json({
            success: false,
            error: 'Access Denied: Payment transaction is outside your Dealer/Sub-Dealer scope.',
          });
        }
      }

      const txPatch: Record<string, any> = {};
      let nextDateYmd: string | null = null;
      if (req.body?.payment_date !== undefined) {
        const rawDate = String(req.body.payment_date || '').trim().slice(0, 10);
        if (!isValidYmdDate(rawDate)) {
          return res.status(400).json({
            success: false,
            error: 'Valid Payment Received Date (YYYY-MM-DD) is required.',
          });
        }
        nextDateYmd = rawDate;
        txPatch.payment_date = pktYmdToIsoTimestamp(rawDate);
      }

      const oldAmount = Number(existingTx.amount_paid) || 0;
      let nextAmount = oldAmount;
      if (req.body?.amount_paid !== undefined) {
        const parsedAmt = Number(req.body.amount_paid);
        if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
          return res.status(400).json({
            success: false,
            error: 'Payment amount must be greater than 0.',
          });
        }
        nextAmount = parsedAmt;
        txPatch.amount_paid = parsedAmt;
        txPatch.previous_amount = oldAmount;
      }

      const rawMode = req.body?.payment_mode ?? req.body?.payment_method;
      if (rawMode !== undefined) {
        const modeStr = String(rawMode || '').trim().slice(0, 80);
        if (!modeStr) {
          return res.status(400).json({ success: false, error: 'Payment mode cannot be empty.' });
        }
        txPatch.payment_mode = normalizePaymentTransactionMode(modeStr);
      }

      const oldCollectorId = existingTx.collected_by_id ? String(existingTx.collected_by_id).trim() : null;
      let nextCollectorId: string | null = oldCollectorId;
      if (req.body?.collected_by_id !== undefined) {
        nextCollectorId = req.body.collected_by_id ? String(req.body.collected_by_id).trim().slice(0, 80) : null;
        txPatch.collected_by_id = nextCollectorId;
      }
      if (req.body?.collected_by_name !== undefined) {
        const cname = String(req.body.collected_by_name || '').trim().slice(0, 120);
        txPatch.collected_by_name = cname || 'NOC Billing';
      }
      if (req.body?.notes !== undefined) {
        txPatch.notes = String(req.body.notes || '').trim().slice(0, 500);
      }

      let explicitExpiryYmd: string | null = null;
      if (req.body?.expiry_date !== undefined && req.body.expiry_date !== null && String(req.body.expiry_date).trim() !== '') {
        const cleanExp = String(req.body.expiry_date).trim().slice(0, 10);
        if (!isValidYmdDate(cleanExp)) {
          return res.status(400).json({
            success: false,
            error: 'Valid Expiry Date (YYYY-MM-DD) is required.',
          });
        }
        explicitExpiryYmd = cleanExp;
      }

      if (Object.keys(txPatch).length === 0 && !explicitExpiryYmd) {
        return res.status(400).json({
          success: false,
          error: 'No editable payment fields were supplied.',
        });
      }

      if (Object.keys(txPatch).length > 0) {
        txPatch.edited_by = auth.caller.full_name || auth.caller.username || 'ADMIN';
        txPatch.edited_at = new Date().toISOString();
        if (req.body?.edit_reason) {
          txPatch.edit_reason = String(req.body.edit_reason).trim().slice(0, 240);
        }
      }

      let updatedTx: any = existingTx;
      if (Object.keys(txPatch).length > 0) {
        const updRes = await safeUpdatePaymentTransactionAdaptive(db, txId, txPatch);
        if (updRes.error) {
          return res.status(500).json({ success: false, error: updRes.error.message });
        }
        updatedTx = updRes.data || { ...existingTx, ...updRes.appliedPayload };
      }

      // Reconcile collector cash_in_hand if amount or agent changed
      if (oldCollectorId && nextCollectorId && oldCollectorId === nextCollectorId) {
        await adjustAgentCashInHand(db, oldCollectorId, nextAmount - oldAmount);
      } else {
        if (oldCollectorId) await adjustAgentCashInHand(db, oldCollectorId, -oldAmount);
        if (nextCollectorId) await adjustAgentCashInHand(db, nextCollectorId, nextAmount);
      }

      let updatedInvoice: any = linkedInv;
      let expirySyncResult: {
        updated?: boolean;
        restoredExpiryYmd?: string | null;
        restoredStatus?: string | null;
        mikrotikSynced?: boolean;
      } | null = null;

      const subUsername = String(
        existingTx.subscriber_username || linkedInv?.subscriber_username || ''
      )
        .trim()
        .toLowerCase();

      if (linkedInv?.id) {
        const { data: siblingTxs } = await db
          .from('payment_transactions')
          .select('id, amount_paid, payment_date, created_at')
          .eq('invoice_id', linkedInv.id);

        const allTxs = Array.isArray(siblingTxs) ? siblingTxs : [updatedTx];
        const recalculatedPaid = allTxs.reduce(
          (sum, row: any) => sum + (Number(row?.amount_paid) || 0),
          0
        );
        const invAmount = Number(linkedInv.amount) || 0;
        const wasPaid = String(linkedInv.status || '').trim().toUpperCase() === 'PAID';
        const nextInvStatus: 'PAID' | 'PARTIAL' | 'DUE' =
          recalculatedPaid >= invAmount && invAmount > 0
            ? 'PAID'
            : recalculatedPaid > 0
            ? 'PARTIAL'
            : 'DUE';

        const sortedTxs = [...allTxs].sort((a: any, b: any) =>
          String(b?.payment_date || b?.created_at || '').localeCompare(
            String(a?.payment_date || a?.created_at || '')
          )
        );
        const latestTx = sortedTxs[0];
        const latestYmd =
          nextDateYmd ||
          toPktDateKey(latestTx?.payment_date || latestTx?.created_at) ||
          normalizeToYmd(linkedInv.payment_date);
        const latestIso = latestYmd ? pktYmdToIsoTimestamp(latestYmd) : null;

        const invPatch: Record<string, any> = {
          paid_amount: recalculatedPaid,
          status: nextInvStatus,
          ...(latestYmd ? { payment_date: latestYmd, paid_at: latestIso } : {}),
          ...(nextInvStatus !== 'PAID' ? { next_due_date: null, shifted_to_next_month: false } : {}),
        };
        if (wasPaid && nextInvStatus !== 'PAID' && !explicitExpiryYmd && subUsername) {
          const snap = await resolveSnapshotPrevExpiryForInvoice(db, linkedInv, subUsername);
          const { data: subRow } = await db
            .from('portal_users')
            .select('installation_date, created_at, billing_anchor_day, expiry_date, next_billing_date')
            .ilike('username', subUsername)
            .limit(1)
            .maybeSingle();
          const curSubExp = normalizeToYmd(
            (subRow as any)?.expiry_date || (subRow as any)?.next_billing_date
          );
          const anchor = resolveInstallationAnchorDay({
            installationDate: (subRow as any)?.installation_date,
            billingAnchorDay: (subRow as any)?.billing_anchor_day || linkedInv.cycle_day,
            createdAt: (subRow as any)?.created_at,
            expiryDate: curSubExp || linkedInv.due_date,
          });
          const rollbackTargetYmd =
            snap.prevExpiry ||
            subtractOneCalendarMonth(
              curSubExp || normalizeToYmd(linkedInv.due_date) || getTodayPktDateKey(),
              anchor
            );
          expirySyncResult = await applySubscriberExpiryAndMikrotikSyncServer(db, {
            subscriberUsername: subUsername,
            targetExpiryYmd: rollbackTargetYmd,
            explicitPrevStatus: snap.prevStatus,
            cycleDayFallback: linkedInv.cycle_day,
            mikrotik: mikrotikDeps,
            auditActionType: 'ROLLBACK_ON_PAYMENT_EDIT',
            auditNote: `Payment transaction edited on Invoice #${linkedInv.invoice_no} (recalculated to ${nextInvStatus}, Rs. ${recalculatedPaid}/${invAmount}) -> expiry adjusted to ${rollbackTargetYmd}.`,
          });
          invPatch.previous_expiry_date = null;
          invPatch.previous_status = null;
          invPatch.due_date = rollbackTargetYmd;
        }

        const { data: updInvData, appliedPayload } = await safeUpdateInvoiceRowAdaptive(
          db,
          linkedInv.id,
          invPatch
        );
        updatedInvoice = updInvData || { ...linkedInv, ...appliedPayload };
      }

      if (explicitExpiryYmd && subUsername) {
        expirySyncResult = await applySubscriberExpiryAndMikrotikSyncServer(db, {
          subscriberUsername: subUsername,
          targetExpiryYmd: explicitExpiryYmd,
          cycleDayFallback: linkedInv?.cycle_day,
          mikrotik: mikrotikDeps,
          auditActionType: 'EXPIRY_UPDATED_ON_PAYMENT_EDIT',
          auditNote: `Payment receipt updated${linkedInv?.invoice_no ? ` for #${linkedInv.invoice_no}` : ''} -> subscriber expiry set to ${explicitExpiryYmd}.`,
        });
      }

      return res.json({
        success: true,
        data: updatedTx,
        invoice: updatedInvoice,
        rollback: expirySyncResult,
        paymentDate: nextDateYmd || toPktDateKey(updatedTx?.payment_date) || null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to update payment transaction.',
      });
    } finally {
      inFlightTxMutationLocks.delete(txId);
    }
  };

  app.patch('/api/payment-transactions/:id', handleUpdatePaymentTransaction);
  app.put('/api/payment-transactions/:id', handleUpdatePaymentTransaction);
  app.post('/api/payment-transactions/:id/update', handleUpdatePaymentTransaction);
  app.patch('/api/payments/:id', handleUpdatePaymentTransaction);
  app.put('/api/payments/:id', handleUpdatePaymentTransaction);
  app.post('/api/payments/:id/update', handleUpdatePaymentTransaction);

  // DELETE /api/payment-transactions/:id — Delete single payment receipt, recalculate invoice, reconcile cash & roll back expiry cleanly
  const handleDeletePaymentTransaction = async (req: Request, res: Response) => {
    const txId = String(req.params.id || '').trim();
    if (!txId || txId.length > 80) {
      return res.status(400).json({ success: false, error: 'Invalid payment transaction ID.' });
    }
    if (inFlightTxMutationLocks.has(txId)) {
      return res.status(409).json({
        success: false,
        error: 'This payment transaction is already being deleted. Please wait.',
      });
    }
    inFlightTxMutationLocks.add(txId);

    try {
      const db = await getWorkingInvoicesDb(primaryDb);
      const auth = await resolveInvoiceActorAndScope(req, db);
      if (!auth.ok || !auth.caller) {
        return res.status(auth.statusCode || 401).json({ success: false, error: auth.error });
      }
      if (!auth.perms.edit_delete_invoice) {
        return res.status(403).json({
          success: false,
          error: 'Permission Denied: Edit & Delete Invoice / Payment permission is required.',
        });
      }

      const { data: existingTx, error: txFetchErr } = await db
        .from('payment_transactions')
        .select('*')
        .eq('id', txId)
        .maybeSingle();

      if (txFetchErr) {
        return res.status(500).json({ success: false, error: txFetchErr.message });
      }
      if (!existingTx) {
        return res.status(404).json({ success: false, error: 'Payment transaction not found.' });
      }

      let linkedInv: Record<string, any> | null = null;
      if (existingTx.invoice_id) {
        const { data } = await db
          .from('invoices')
          .select('*')
          .eq('id', existingTx.invoice_id)
          .maybeSingle();
        linkedInv = data || null;
        if (linkedInv && !isInvoiceInActorScope(auth.scope, linkedInv)) {
          return res.status(403).json({
            success: false,
            error: 'Access Denied: Payment transaction is outside your Dealer/Sub-Dealer scope.',
          });
        }
      } else if (auth.scope.isIsolated) {
        const txUser = String(existingTx.subscriber_username || '').trim().toLowerCase();
        if (!txUser || !auth.scope.allowedSubscriberUsernames?.has(txUser)) {
          return res.status(403).json({
            success: false,
            error: 'Access Denied: Payment transaction is outside your Dealer/Sub-Dealer scope.',
          });
        }
      }

      const { error: delErr } = await db
        .from('payment_transactions')
        .delete()
        .eq('id', txId);
      if (delErr) {
        return res.status(500).json({ success: false, error: delErr.message });
      }

      const deletedAmt = Number(existingTx.amount_paid) || 0;
      if (existingTx.collected_by_id && deletedAmt > 0) {
        await adjustAgentCashInHand(db, existingTx.collected_by_id, -deletedAmt);
      }

      const cleanUser = String(
        existingTx.subscriber_username || linkedInv?.subscriber_username || ''
      )
        .trim()
        .toLowerCase();

      let updatedInvoice: any = linkedInv;
      let rollbackResult: {
        rolledBack: boolean;
        restoredExpiryYmd: string | null;
        restoredStatus: string | null;
        mikrotikSynced: boolean;
      } = {
        rolledBack: false,
        restoredExpiryYmd: null,
        restoredStatus: null,
        mikrotikSynced: false,
      };

      if (linkedInv?.id) {
        const { data: remainingTxs } = await db
          .from('payment_transactions')
          .select('id, amount_paid, payment_date, created_at')
          .eq('invoice_id', linkedInv.id);

        const remList = Array.isArray(remainingTxs) ? remainingTxs : [];
        const remainingPaid = remList.reduce(
          (sum, row: any) => sum + (Number(row?.amount_paid) || 0),
          0
        );
        const invAmount = Number(linkedInv.amount) || 0;
        const wasPaid = String(linkedInv.status || '').trim().toUpperCase() === 'PAID';
        const nextStatus: 'PAID' | 'PARTIAL' | 'DUE' =
          remainingPaid >= invAmount && invAmount > 0
            ? 'PAID'
            : remainingPaid > 0
            ? 'PARTIAL'
            : 'DUE';

        const sortedRem = [...remList].sort((a: any, b: any) =>
          String(b?.payment_date || b?.created_at || '').localeCompare(
            String(a?.payment_date || a?.created_at || '')
          )
        );
        const latestRem = sortedRem[0];
        const latestRemYmd = latestRem
          ? toPktDateKey(latestRem.payment_date || latestRem.created_at)
          : null;
        const latestRemIso = latestRemYmd ? pktYmdToIsoTimestamp(latestRemYmd) : null;

        const invPatch: Record<string, any> = {
          paid_amount: remainingPaid,
          status: nextStatus,
          payment_date: latestRemYmd,
          paid_at: latestRemIso,
        };

        if (cleanUser && wasPaid && nextStatus !== 'PAID') {
          const snap = await resolveSnapshotPrevExpiryForInvoice(db, linkedInv, cleanUser);
          const { data: subRow } = await db
            .from('portal_users')
            .select('installation_date, created_at, billing_anchor_day, expiry_date, next_billing_date')
            .ilike('username', cleanUser)
            .limit(1)
            .maybeSingle();
          const curSubExp = normalizeToYmd(
            (subRow as any)?.expiry_date || (subRow as any)?.next_billing_date
          );
          const anchor = resolveInstallationAnchorDay({
            installationDate: (subRow as any)?.installation_date,
            billingAnchorDay: (subRow as any)?.billing_anchor_day || linkedInv.cycle_day,
            createdAt: (subRow as any)?.created_at,
            expiryDate: curSubExp || linkedInv.due_date,
          });
          const restoredExpiryYmd =
            snap.prevExpiry ||
            subtractOneCalendarMonth(
              curSubExp || normalizeToYmd(linkedInv.due_date) || getTodayPktDateKey(),
              anchor
            );

          const syncRes = await applySubscriberExpiryAndMikrotikSyncServer(db, {
            subscriberUsername: cleanUser,
            targetExpiryYmd: restoredExpiryYmd,
            explicitPrevStatus: snap.prevStatus,
            cycleDayFallback: linkedInv.cycle_day,
            mikrotik: mikrotikDeps,
            auditActionType: 'ROLLBACK_ON_PAYMENT_DELETE',
            auditNote: `Deleted Rs. ${deletedAmt} receipt on #${linkedInv.invoice_no} (status -> ${nextStatus}) -> rolled back expiry to ${restoredExpiryYmd}.`,
          });
          rollbackResult = {
            rolledBack: syncRes.updated,
            restoredExpiryYmd: syncRes.restoredExpiryYmd,
            restoredStatus: syncRes.restoredStatus,
            mikrotikSynced: syncRes.mikrotikSynced,
          };

          invPatch.previous_expiry_date = null;
          invPatch.previous_status = null;
          invPatch.next_due_date = null;
          invPatch.shifted_to_next_month = false;
          invPatch.due_date = restoredExpiryYmd;
        } else if (cleanUser && wasPaid && nextStatus === 'PAID') {
          // Check if the deleted transaction was a duplicate payment that had double-extended subscriber expiry
          const snap = await resolveSnapshotPrevExpiryForInvoice(db, linkedInv, cleanUser);
          const { data: subRow } = await db
            .from('portal_users')
            .select('installation_date, created_at, billing_anchor_day, expiry_date, next_billing_date')
            .ilike('username', cleanUser)
            .limit(1)
            .maybeSingle();
          const curSubExp = normalizeToYmd(
            (subRow as any)?.expiry_date || (subRow as any)?.next_billing_date
          );
          if (curSubExp) {
            const anchor = resolveInstallationAnchorDay({
              installationDate: (subRow as any)?.installation_date,
              billingAnchorDay: (subRow as any)?.billing_anchor_day || linkedInv.cycle_day,
              createdAt: (subRow as any)?.created_at,
              expiryDate: curSubExp || linkedInv.due_date,
            });
            const expectedOneCycleYmd = snap.prevExpiry
              ? computeExactCalendarMonthRechargeExpiry({
                  currentExpiryRaw: snap.prevExpiry,
                  referenceDate: latestRemYmd || snap.prevExpiry,
                  installationDate: (subRow as any)?.installation_date || null,
                  anchorDay: anchor,
                  months: 1,
                }).expiryYmd
              : normalizeToYmd(linkedInv.next_due_date || linkedInv.due_date);

            if (expectedOneCycleYmd && curSubExp > expectedOneCycleYmd) {
              const steppedBack = subtractOneCalendarMonth(curSubExp, anchor);
              const clampedTarget =
                steppedBack >= expectedOneCycleYmd ? steppedBack : expectedOneCycleYmd;
              const syncRes = await applySubscriberExpiryAndMikrotikSyncServer(db, {
                subscriberUsername: cleanUser,
                targetExpiryYmd: clampedTarget,
                cycleDayFallback: linkedInv.cycle_day,
                mikrotik: mikrotikDeps,
                auditActionType: 'ROLLBACK_DUPLICATE_PAYMENT_DELETE',
                auditNote: `Removed duplicate Rs. ${deletedAmt} receipt on #${linkedInv.invoice_no} -> corrected double-extended expiry from ${curSubExp} back to ${clampedTarget}.`,
              });
              rollbackResult = {
                rolledBack: syncRes.updated,
                restoredExpiryYmd: syncRes.restoredExpiryYmd,
                restoredStatus: syncRes.restoredStatus,
                mikrotikSynced: syncRes.mikrotikSynced,
              };
              invPatch.due_date = clampedTarget;
              invPatch.next_due_date = clampedTarget;
            }
          }
        }

        const { data: updInvData, appliedPayload } = await safeUpdateInvoiceRowAdaptive(
          db,
          linkedInv.id,
          invPatch
        );
        updatedInvoice = updInvData || { ...linkedInv, ...appliedPayload };
      }

      return res.json({
        success: true,
        data: { id: txId },
        invoice: updatedInvoice,
        rollback: rollbackResult,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to delete payment transaction.',
      });
    } finally {
      inFlightTxMutationLocks.delete(txId);
    }
  };

  app.delete('/api/payment-transactions/:id', handleDeletePaymentTransaction);
  app.post('/api/payment-transactions/:id/delete', handleDeletePaymentTransaction);
  app.delete('/api/payments/:id', handleDeletePaymentTransaction);
  app.post('/api/payments/:id/delete', handleDeletePaymentTransaction);

  // POST /api/invoices — Create invoice with adaptive schema column stripping
  app.post('/api/invoices', async (req: Request, res: Response) => {
    try {
      const db = await getWorkingInvoicesDb(primaryDb);
      const auth = await resolveInvoiceActorAndScope(req, db);
      if (!auth.ok || !auth.caller) {
        return res.status(auth.statusCode || 401).json({ success: false, error: auth.error });
      }
      if (!auth.perms.collect_fee && !auth.perms.edit_delete_invoice) {
        return res.status(403).json({
          success: false,
          error: 'Permission Denied: Billing / Invoice creation permission is required.',
        });
      }

      const subUsername = String(req.body?.subscriber_username || '').trim().toLowerCase();
      if (!subUsername) {
        return res.status(400).json({ success: false, error: 'subscriber_username is required.' });
      }

      const amount = Number(req.body?.amount ?? req.body?.net_amount ?? 0);
      if (!Number.isFinite(amount) || amount < 0) {
        return res.status(400).json({ success: false, error: 'Valid invoice amount >= 0 is required.' });
      }

      const { data: subForCreate } = await db
        .from('portal_users')
        .select('id, installation_date, created_at, billing_anchor_day, expiry_date')
        .ilike('username', subUsername)
        .limit(1)
        .maybeSingle();

      const dueDate = req.body?.due_date
        ? String(req.body.due_date).trim().slice(0, 10)
        : resolveInvoiceDueDateFromInstallation({
            installationDate: (subForCreate as any)?.installation_date,
            billingAnchorDay: (subForCreate as any)?.billing_anchor_day,
            createdAt: (subForCreate as any)?.created_at,
            expiryDate: (subForCreate as any)?.expiry_date,
            targetYearMonth: req.body?.target_month ? String(req.body.target_month).trim() : null,
            referenceDate: getTodayPktDateKey(),
          });
      if (!isValidYmdDate(dueDate)) {
        return res.status(400).json({ success: false, error: 'Valid due_date (YYYY-MM-DD) is required.' });
      }

      if (
        auth.scope.isIsolated &&
        !auth.scope.allowedSubscriberUsernames?.has(subUsername)
      ) {
        return res.status(403).json({
          success: false,
          error: 'Access Denied: Subscriber is outside your Dealer/Sub-Dealer scope.',
        });
      }

      const invoiceNo =
        String(req.body?.invoice_no || '').trim() ||
        `INV-${dueDate.slice(0, 7).replace('-', '')}-${Math.floor(1000 + Math.random() * 9000)}`;
      const rawStatus = String(req.body?.status || 'DUE').trim().toUpperCase();
      const allowedStatus = new Set(['DUE', 'PARTIAL', 'PAID', 'OVERDUE']);
      const status = allowedStatus.has(rawStatus) ? rawStatus : 'DUE';

      const [yr, mo] = dueDate.split('-').map(Number);
      const defaultBillingMonth = new Date(Date.UTC(yr || new Date().getUTCFullYear(), Math.max(0, (mo || 1) - 1), 15))
        .toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });

      const resolvedCycleDay =
        Number(req.body?.cycle_day) ||
        resolveInstallationAnchorDay({
          installationDate: (subForCreate as any)?.installation_date,
          billingAnchorDay: (subForCreate as any)?.billing_anchor_day,
          createdAt: (subForCreate as any)?.created_at,
          expiryDate: dueDate,
          fallbackDate: dueDate,
        });

      const insertPayload: Record<string, any> = {
        invoice_no: invoiceNo,
        subscriber_username: subUsername,
        subscriber_id: req.body?.subscriber_id || (subForCreate as any)?.id || null,
        assigned_agent_id: req.body?.assigned_agent_id || null,
        assigned_agent_name: req.body?.assigned_agent_name || null,
        amount,
        base_amount: req.body?.base_amount !== undefined ? Number(req.body.base_amount) : undefined,
        discount_amount: req.body?.discount_amount !== undefined ? Number(req.body.discount_amount) : undefined,
        net_amount: req.body?.net_amount !== undefined ? Number(req.body.net_amount) : amount,
        paid_amount: status === 'PAID' ? amount : Number(req.body?.paid_amount || 0),
        status,
        due_date: dueDate,
        billing_month: req.body?.billing_month ? String(req.body.billing_month).trim() : defaultBillingMonth,
        cycle_day: resolvedCycleDay,
        package_profile: req.body?.package_profile || req.body?.package_name || undefined,
        package_name: req.body?.package_name || req.body?.package_profile || undefined,
        notes: req.body?.notes ? String(req.body.notes).trim().slice(0, 500) : undefined,
        dealer_id: req.body?.dealer_id || undefined,
        sub_dealer_id: req.body?.sub_dealer_id || undefined,
        created_by_id: auth.caller.id,
        tenant_id: req.body?.tenant_id || auth.caller.tenant_id || 'youth-net',
        created_at: new Date().toISOString(),
      };

      const { data, error, appliedPayload } = await safeInsertInvoiceRowAdaptive(db, insertPayload);
      if (error) {
        return res.status(500).json({ success: false, error: error.message || 'Failed to insert invoice.' });
      }
      return res.json({ success: true, data: data || appliedPayload });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Failed to create invoice.' });
    }
  });

  // POST /api/invoices/:id/shift-next-month — Backend Shift +1M endpoint resilient to missing schema columns
  app.post('/api/invoices/:id/shift-next-month', async (req: Request, res: Response) => {
    try {
      const db = await getWorkingInvoicesDb(primaryDb);
      const auth = await resolveInvoiceActorAndScope(req, db);
      if (!auth.ok || !auth.caller) {
        return res.status(auth.statusCode || 401).json({ success: false, error: auth.error });
      }
      if (!auth.perms.collect_fee && !auth.perms.edit_delete_invoice) {
        return res.status(403).json({
          success: false,
          error: 'Permission Denied: Billing / Shift +1M permission is required.',
        });
      }

      const invoiceId = String(req.params.id || '').trim();
      if (!invoiceId || invoiceId.length > 80) {
        return res.status(400).json({ success: false, error: 'Invalid invoice ID.' });
      }

      const { data: sourceInv, error: fetchErr } = await db
        .from('invoices')
        .select('*')
        .eq('id', invoiceId)
        .maybeSingle();

      if (fetchErr) {
        return res.status(500).json({ success: false, error: fetchErr.message });
      }
      if (!sourceInv) {
        return res.status(404).json({ success: false, error: 'Source invoice not found.' });
      }
      if (!isInvoiceInActorScope(auth.scope, sourceInv)) {
        return res.status(403).json({
          success: false,
          error: 'Access Denied: Invoice is outside your Dealer/Sub-Dealer scope.',
        });
      }

      const baseDue = String(sourceInv.due_date || getTodayPktDateKey()).slice(0, 10);
      const { data: subRow } = await db
        .from('portal_users')
        .select('installation_date, created_at, expiry_date, billing_cycle_mode, billing_anchor_day')
        .ilike('username', String(sourceInv.subscriber_username || '').trim().toLowerCase())
        .limit(1)
        .maybeSingle();
      const anchorDay = resolveInstallationAnchorDay({
        installationDate: (subRow as any)?.installation_date,
        billingAnchorDay: (subRow as any)?.billing_anchor_day || sourceInv.cycle_day,
        createdAt: (subRow as any)?.created_at,
        expiryDate: baseDue,
        fallbackDate: baseDue,
      });
      const newDueDate = addOneCalendarMonth(baseDue, anchorDay);
      const [ny, nm] = newDueDate.split('-').map(Number);
      const billingMonthLabel = new Date(Date.UTC(ny, nm - 1, 15)).toLocaleString('en-US', {
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
      });
      const compactYm = `${ny}${String(nm).padStart(2, '0')}`;
      const invoiceNo = `INV-${compactYm}-${Math.floor(1000 + Math.random() * 9000)}`;

      const { data: created, error: insertErr, appliedPayload } = await safeInsertInvoiceRowAdaptive(db, {
        invoice_no: invoiceNo,
        subscriber_id: sourceInv.subscriber_id || null,
        subscriber_username: sourceInv.subscriber_username,
        assigned_agent_id: sourceInv.assigned_agent_id || null,
        assigned_agent_name: sourceInv.assigned_agent_name || null,
        amount: Number(sourceInv.amount || 0),
        paid_amount: 0,
        status: 'DUE',
        due_date: newDueDate,
        billing_month: billingMonthLabel,
        cycle_day: anchorDay,
        package_profile: sourceInv.package_profile || sourceInv.package_name || undefined,
        package_name: sourceInv.package_name || sourceInv.package_profile || undefined,
        dealer_id: sourceInv.dealer_id || undefined,
        sub_dealer_id: sourceInv.sub_dealer_id || undefined,
        tenant_id: sourceInv.tenant_id || auth.caller.tenant_id || 'youth-net',
        notes: `Next-month bill (${billingMonthLabel}) generated via Shift +1M from #${sourceInv.invoice_no}.`,
        created_at: new Date().toISOString(),
      });

      if (insertErr) {
        return res.status(500).json({ success: false, error: insertErr.message || 'Shift +1M failed.' });
      }

      return res.json({
        success: true,
        data: created || appliedPayload,
        billingMonthLabel,
        newDueDate,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Shift +1M failed.' });
    }
  });
}

export interface ServerMikrotikRollbackDeps {
  getAllRouters?: () => Promise<Array<{ id: string; name?: string }>>;
  getRouterCredentials?: (routerId: string) => Promise<any>;
  updatePppoeSecretInMikrotik?: (
    params: any,
    username: string,
    updates: {
      profile?: string;
      remoteAddress?: string;
      callerId?: string;
      comment?: string;
      disabled?: boolean;
    }
  ) => Promise<{ success: boolean; error?: string }>;
  kickPppoeSessionByUsername?: (
    params: any,
    username: string
  ) => Promise<{ success: boolean; message?: string; error?: string }>;
  routerOSPool?: {
    execute: <T>(params: any, action: (api: any) => Promise<T>, timeoutMs?: number) => Promise<T>;
  };
}

/**
 * Server-side Subscriber Validity, Status & Ledger Rollback for DELETE /api/invoices/:id and
 * PUT/PATCH /api/invoices/:id (when reverting PAID/PARTIAL back to DUE/OVERDUE).
 */
export async function rollbackSubscriberValidityServer(
  db: SupabaseClient,
  params: {
    invoice: Record<string, any>;
    mode: 'delete' | 'revert';
    deleteLinkedPayments?: boolean;
    mikrotik?: ServerMikrotikRollbackDeps;
  }
): Promise<{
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
  const explicitPrevYmd = normalizeToYmd(inv.previous_expiry_date);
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
      const { data: linkedTxs } = await db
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
        const { data: delRows } = await db
          .from('payment_transactions')
          .delete()
          .eq('invoice_id', invoiceId)
          .select('id');
        deletedPaymentsCount = Array.isArray(delRows) ? delRows.length : linkedTxs.length;

        for (const [collectorId, totalAmt] of agentDeductions.entries()) {
          try {
            const { data: collectorRow } = await db
              .from('portal_users')
              .select('id, role, cash_in_hand')
              .eq('id', collectorId)
              .maybeSingle();
            if (collectorRow && String((collectorRow as any).role || '').toUpperCase() === 'AGENT') {
              const curCash = Number((collectorRow as any).cash_in_hand) || 0;
              await db
                .from('portal_users')
                .update({ cash_in_hand: Math.max(0, curCash - totalAmt) })
                .eq('id', collectorRow.id);
            }
          } catch {}
        }
      }
    } catch {}

    try {
      await db.from('billing_ledger').delete().eq('invoice_id', invoiceId);
    } catch {}
  }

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
      const { data: auditRows } = await db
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
          const parsedExp = normalizeToYmd(match[1] === 'NONE' ? undefined : match[1]);
          if (parsedExp) snapshotPrevExpiry = parsedExp;
          if (!snapshotPrevStatus && match[2]) {
            snapshotPrevStatus = String(match[2]).trim().toUpperCase();
          }
          break;
        }
      }
    } catch {}
  }

  const { data: userRow } = await db
    .from('portal_users')
    .select('*')
    .ilike('username', cleanUser)
    .limit(1)
    .maybeSingle();

  const currentSubExpiry = normalizeToYmd(
    (userRow as any)?.expiry_date || (userRow as any)?.next_billing_date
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
      currentSubExpiry || normalizeToYmd(inv.due_date) || getTodayPktDateKey(),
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
    const userPatch: Record<string, any> = {
      expiry_date: restoredExpiryIso,
      next_billing_date: restoredExpiryYmd,
      billing_anchor_day: restoredDay,
      billing_day: restoredDay,
      account_status: restoredAccountStatus,
      billing_status: restoredBillingStatus,
      is_suspended: shouldBeExpiredOrSuspended,
      shifted_to_next_month: false,
    };
    for (let attempt = 0; attempt < 12; attempt++) {
      if (Object.keys(userPatch).length === 0) break;
      const { error: uErr } = await db
        .from('portal_users')
        .update(userPatch)
        .eq('id', userRow.id);
      if (!uErr) break;
      const mCol = extractMissingCol(uErr);
      if (mCol && mCol in userPatch) {
        delete userPatch[mCol];
        continue;
      }
      break;
    }
  }

  let mikrotikSynced = false;
  if (params.mikrotik?.getAllRouters && params.mikrotik?.getRouterCredentials && params.mikrotik?.updatePppoeSecretInMikrotik) {
    try {
      const routers = (await params.mikrotik.getAllRouters()) || [];
      const primaryRouter = routers[0];
      if (primaryRouter?.id) {
        const creds = await params.mikrotik.getRouterCredentials(primaryRouter.id);
        if (creds && creds.host) {
          let expiryPool = 'EXPIRED-16-POOL';
          try {
            const { data: settingsRow } = await db
              .from('isp_billing_settings')
              .select('expiry_ppp_profile')
              .eq('id', 1)
              .maybeSingle();
            if (settingsRow?.expiry_ppp_profile) {
              expiryPool = String(settingsRow.expiry_ppp_profile).trim();
            }
          } catch {}

          let existingComment = '';
          let existingProfile = '';
          if (params.mikrotik.routerOSPool?.execute) {
            try {
              const found = await Promise.race([
                params.mikrotik.routerOSPool.execute(
                  creds,
                  async (api) => {
                    const secrets: any = await api.write('/ppp/secret/print');
                    if (Array.isArray(secrets)) {
                      return secrets.find(
                        (s: any) => String(s?.name || '').trim().toLowerCase() === cleanUser
                      );
                    }
                    return null;
                  },
                  4000
                ),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
              ]);
              if (found) {
                existingComment = String(found.comment || '');
                existingProfile = String(found.profile || '');
              }
            } catch {}
          }

          const origPkg =
            extractOrigPkgFromComment(existingComment, expiryPool) ||
            (userRow as any)?.original_package_profile ||
            (userRow as any)?.package_profile_name ||
            (userRow as any)?.package_speed ||
            (!isExpiryOrBlockedProfile(existingProfile, expiryPool) ? existingProfile : '') ||
            '';

          const updatedComment = upsertOrigPkgAndExpiryComment(existingComment, {
            profileName: origPkg || undefined,
            expiryYmd: restoredExpiryYmd,
          });

          if (shouldBeExpiredOrSuspended) {
            const mkRes = await Promise.race([
              params.mikrotik.updatePppoeSecretInMikrotik(creds, cleanUser, {
                profile: expiryPool,
                disabled: restoredAccountStatus === 'SUSPENDED',
                comment: updatedComment,
              }),
              new Promise<{ success: boolean }>((resolve) =>
                setTimeout(() => resolve({ success: false }), 4500)
              ),
            ]);
            mikrotikSynced = Boolean(mkRes?.success);
            if (params.mikrotik.kickPppoeSessionByUsername) {
              await Promise.race([
                params.mikrotik.kickPppoeSessionByUsername(creds, cleanUser),
                new Promise((resolve) => setTimeout(resolve, 3500)),
              ]).catch(() => {});
            }
          } else if (origPkg) {
            const mkRes = await Promise.race([
              params.mikrotik.updatePppoeSecretInMikrotik(creds, cleanUser, {
                profile: origPkg,
                disabled: false,
                comment: updatedComment,
              }),
              new Promise<{ success: boolean }>((resolve) =>
                setTimeout(() => resolve({ success: false }), 4500)
              ),
            ]);
            mikrotikSynced = Boolean(mkRes?.success);
          }
        }
      }
    } catch {}
  }

  try {
    const actionType =
      params.mode === 'delete' ? 'ROLLBACK_ON_INVOICE_DELETE' : 'ROLLBACK_ON_INVOICE_REVERT';
    const noteBody = `Invoice ${invNo ? `#${invNo} ` : ''}${
      params.mode === 'delete' ? 'deleted' : 'reverted to DUE'
    } -> rolled back expiry to ${restoredExpiryYmd} (${restoredAccountStatus}), voided ${deletedPaymentsCount} receipt(s).`;
    const { error: auditErr } = await db.from('expiry_audit_logs').insert([
      {
        subscriber_id: userRow?.id ? String(userRow.id) : null,
        username: cleanUser,
        action_type: actionType,
        applied_profile: restoredAccountStatus,
        triggered_by: 'ADMIN',
        notes: noteBody,
        created_at: new Date().toISOString(),
      },
    ]);
    if (auditErr && String(auditErr.code || '') === '23514') {
      await db.from('expiry_audit_logs').insert([
        {
          subscriber_id: userRow?.id ? String(userRow.id) : null,
          username: cleanUser,
          action_type: 'GRACE_EXTENDED',
          applied_profile: restoredAccountStatus,
          triggered_by: 'ADMIN',
          notes: `[${actionType}] ${noteBody}`,
          created_at: new Date().toISOString(),
        },
      ]);
    }
  } catch {}

  return {
    rolledBack: true,
    restoredExpiryYmd,
    restoredStatus: restoredAccountStatus,
    deletedPaymentsCount,
    mikrotikSynced,
  };
}
