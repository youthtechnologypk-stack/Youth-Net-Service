import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { verifyJwtToken } from './authMiddleware.ts';
import { sanitizeSlug } from './tenantUsersApi.ts';
import {
  DateFilterState,
  getCurrentPktMonthKey,
  getCurrentPktYearKey,
  getTodayPktDateKey,
  matchesDateFilter,
  toPktDateKey,
} from '../lib/dateFilter.ts';
import {
  UNIFIED_EXPENSES_LEDGER_SQL,
  computeUnifiedFinancialSummary,
  encodeVendorTagInNotes,
  mapCategoryToExpenseBucket,
  mapExpenseBucketToDisplayCategory,
  normalizeCommissionPayoutRow,
  normalizeExpenseRow,
  normalizePaymentMethodCode,
  roundMoney2,
} from '../lib/ledgerCanonical.ts';
import {
  unscopedSupabase as defaultUnscopedSupabase,
  type SupabaseAgentCashTransaction,
  type SupabaseInventoryItem,
  type SupabaseInventorySale,
  type SupabaseInvoice,
  type SupabaseIspCommissionPayout,
  type SupabaseIspExpense,
  type SupabasePaymentTransaction,
  type SupabasePortalUser,
} from '../services/supabaseClient.ts';

const DEFAULT_TENANT_ID = 'youth-net';
const syncedTenantsInProcess = new Set<string>();
const pendingSyncPromises = new Map<string, Promise<void>>();

function isMissingColumnError(error: any): boolean {
  if (!error) return false;
  const code = String(error.code || '').toUpperCase();
  const msg = String(error.message || error.details || '').toLowerCase();
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    (msg.includes('column') && (msg.includes('does not exist') || msg.includes('could not find')))
  );
}

function isMissingTableOrSchemaError(error: any): boolean {
  if (!error) return false;
  if (isMissingColumnError(error)) return false;
  const code = String(error.code || '').toUpperCase();
  const msg = String(error.message || error.details || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    ((msg.includes('relation') || msg.includes('table')) &&
      (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('could not find')))
  );
}

function applyTenantFilterToQuery(
  query: any,
  tenantId: string,
  hasTenantColumn: boolean
): any {
  if (!hasTenantColumn) return query;
  if (tenantId === DEFAULT_TENANT_ID) {
    return query.or(`tenant_id.eq.${DEFAULT_TENANT_ID},tenant_id.is.null`);
  }
  return query.eq('tenant_id', tenantId);
}

async function safeSelectTenantRows(
  sb: SupabaseClient,
  table: string,
  tenantId: string,
  orderCol?: string
): Promise<{ rows: Record<string, any>[]; tableMissing: boolean; error?: string }> {
  try {
    let q: any = sb.from(table).select('*');
    q = applyTenantFilterToQuery(q, tenantId, true);
    if (orderCol) q = q.order(orderCol, { ascending: false });
    const first = await q;

    if (!first.error && Array.isArray(first.data)) {
      return { rows: first.data as Record<string, any>[], tableMissing: false };
    }
    if (isMissingColumnError(first.error)) {
      let retryQ: any = sb.from(table).select('*');
      if (orderCol) retryQ = retryQ.order(orderCol, { ascending: false });
      const retry = await retryQ;
      if (!retry.error && Array.isArray(retry.data)) {
        return {
          rows:
            tenantId === DEFAULT_TENANT_ID
              ? (retry.data as Record<string, any>[])
              : [],
          tableMissing: false,
        };
      }
      if (isMissingTableOrSchemaError(retry.error)) {
        return {
          rows: [],
          tableMissing: true,
          error: retry.error?.message || `Table ${table} missing`,
        };
      }
    }
    if (isMissingTableOrSchemaError(first.error)) {
      return {
        rows: [],
        tableMissing: true,
        error: first.error?.message || `Table ${table} missing`,
      };
    }
    return {
      rows: [],
      tableMissing: false,
      error: first.error?.message || `Failed reading ${table}`,
    };
  } catch (err: any) {
    return { rows: [], tableMissing: false, error: err?.message || `Failed reading ${table}` };
  }
}

function extractMissingColName(msg: string): string | null {
  const m =
    msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
    msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?/i);
  return m?.[1] || null;
}

async function safeInsertAdaptive(
  sb: SupabaseClient,
  table: string,
  payload: Record<string, any>
): Promise<{ row: Record<string, any> | null; tableMissing: boolean; error?: string }> {
  const candidate = { ...payload };
  for (let attempt = 0; attempt < 12; attempt++) {
    const res = await sb.from(table).insert([candidate]).select('*').single();
    if (!res.error && res.data) {
      return { row: res.data as Record<string, any>, tableMissing: false };
    }
    if (isMissingTableOrSchemaError(res.error)) {
      return {
        row: null,
        tableMissing: true,
        error: res.error?.message || `Table ${table} missing`,
      };
    }
    const msg = String(res.error?.message || '');
    const missingCol = extractMissingColName(msg);
    if (isMissingColumnError(res.error) && missingCol) {
      const matchedKey = Object.keys(candidate).find(
        (k) => k.toLowerCase() === missingCol.toLowerCase()
      );
      if (matchedKey) {
        delete candidate[matchedKey];
        continue;
      }
    }
    return { row: null, tableMissing: false, error: msg || `Insert into ${table} failed.` };
  }
  return { row: null, tableMissing: false, error: `Insert into ${table} exceeded retries.` };
}

async function safeUpdateAdaptive(
  sb: SupabaseClient,
  table: string,
  id: string,
  tenantId: string,
  patch: Record<string, any>
): Promise<{ row: Record<string, any> | null; tableMissing: boolean; error?: string }> {
  const candidate = { ...patch };
  let useTenantScope = true;
  for (let attempt = 0; attempt < 12; attempt++) {
    let q: any = sb.from(table).update(candidate).eq('id', id);
    q = applyTenantFilterToQuery(q, tenantId, useTenantScope);
    const res = await q.select('*').maybeSingle();
    if (!res.error && res.data) {
      return { row: res.data as Record<string, any>, tableMissing: false };
    }
    if (!res.error && !res.data) {
      return { row: null, tableMissing: false, error: 'Expense record not found.' };
    }
    if (isMissingTableOrSchemaError(res.error)) {
      return { row: null, tableMissing: true, error: res.error?.message };
    }
    const msg = String(res.error?.message || '');
    if (isMissingColumnError(res.error) && msg.toLowerCase().includes('tenant_id') && useTenantScope) {
      useTenantScope = false;
      continue;
    }
    const missingCol = extractMissingColName(msg);
    if (isMissingColumnError(res.error) && missingCol) {
      const matchedKey = Object.keys(candidate).find(
        (k) => k.toLowerCase() === missingCol.toLowerCase()
      );
      if (matchedKey) {
        delete candidate[matchedKey];
        continue;
      }
    }
    return { row: null, tableMissing: false, error: msg || `Update on ${table} failed.` };
  }
  return { row: null, tableMissing: false, error: `Update on ${table} exceeded retries.` };
}

interface LedgerActor {
  tenantId: string;
  role: string;
  actorName: string;
  authenticated: boolean;
  canView: boolean;
  canWrite: boolean;
  canDelete: boolean;
}

function resolveLedgerActor(req: Request): LedgerActor {
  let tenantId = '';
  let role = '';
  let actorName = '';
  let hasVerifiedJwt = false;

  const rawAuth = String(
    req.headers['authorization'] || req.headers['x-portal-auth-token'] || ''
  ).trim();
  if (rawAuth.startsWith('Bearer ')) {
    const verified = verifyJwtToken(rawAuth.slice(7).trim());
    if (verified) {
      hasVerifiedJwt = true;
      tenantId = sanitizeSlug(String(verified.tenantId || '')) || '';
      role = String(verified.role || '').trim().toUpperCase();
      actorName = String(verified.username || verified.userId || '').trim();
    }
  }

  const headerRole = String(req.headers['x-portal-role'] || '').trim().toUpperCase();
  const headerUsername = String(req.headers['x-portal-username'] || '').trim();
  const headerUserId = String(req.headers['x-portal-user-id'] || '').trim();

  if (!hasVerifiedJwt) {
    role = headerRole;
    actorName = headerUsername || headerUserId;
  }

  if (!tenantId) {
    const fromBody =
      req.body && typeof req.body === 'object' ? String((req.body as any).tenantId || '') : '';
    const fromQuery = typeof req.query?.tenantId === 'string' ? req.query.tenantId : '';
    const fromHeader = String(req.headers['x-tenant-id'] || '');
    tenantId =
      sanitizeSlug(fromBody || fromQuery || fromHeader || DEFAULT_TENANT_ID) ||
      DEFAULT_TENANT_ID;
  }

  const authenticated =
    hasVerifiedJwt || Boolean(headerRole && (headerUsername || headerUserId || rawAuth.startsWith('Bearer ')));

  const viewAllowedRoles = new Set([
    'ADMIN',
    'SUPER_ADMIN',
    'MASTER_ADMIN',
    'MANAGER',
    'OWNER',
    'TENANT_OWNER',
    'ISP_ADMIN',
    'BILLING_AGENT',
  ]);
  const writeAllowedRoles = new Set([
    'ADMIN',
    'SUPER_ADMIN',
    'MASTER_ADMIN',
    'MANAGER',
    'OWNER',
    'TENANT_OWNER',
    'ISP_ADMIN',
  ]);
  const blockedRoles = new Set(['CLIENT', 'SUBSCRIBER', 'DEALER', 'SUB_DEALER', 'FIELD_TECH']);

  const isBlocked = blockedRoles.has(role);
  return {
    tenantId,
    role,
    actorName: actorName || 'Master Admin',
    authenticated,
    canView: authenticated && !isBlocked && viewAllowedRoles.has(role),
    canWrite: authenticated && !isBlocked && writeAllowedRoles.has(role),
    canDelete: authenticated && !isBlocked && writeAllowedRoles.has(role),
  };
}

/**
 * One-time idempotent backfill per tenant:
 * 1) Migrates any legacy `daily_expenses` rows not yet in `isp_expenses` into `isp_expenses`
 * 2) Syncs any PAID `agent_commissions`, legacy `AGENT_COMMISSION` `isp_expenses`, and
 *    `agent_cash_transactions` (`SALARY_PAYOUT`) into `isp_commission_payouts` so PostgreSQL
 *    holds every commission & salary payout cleanly without double-counting.
 */
export async function ensureLegacySyncedToUnifiedTables(
  sb: SupabaseClient,
  tenantId: string
): Promise<void> {
  if (syncedTenantsInProcess.has(tenantId)) return;
  const inFlight = pendingSyncPromises.get(tenantId);
  if (inFlight) return inFlight;

  const job = (async () => {
    try {
      // 1. Check isp_expenses vs daily_expenses
      const [ispExpRes, dailyExpRes, payoutsRes, commRes, salRes] = await Promise.all([
        safeSelectTenantRows(sb, 'isp_expenses', tenantId),
        safeSelectTenantRows(sb, 'daily_expenses', tenantId),
        safeSelectTenantRows(sb, 'isp_commission_payouts', tenantId),
        safeSelectTenantRows(sb, 'agent_commissions', tenantId),
        safeSelectTenantRows(sb, 'agent_cash_transactions', tenantId),
      ]);

      if (!ispExpRes.tableMissing && !dailyExpRes.tableMissing && dailyExpRes.rows.length > 0) {
        const existingNotesSet = new Set(
          ispExpRes.rows.map((r) => String(r.notes || '')).filter(Boolean)
        );
        const existingSignatures = new Set(
          ispExpRes.rows.map(
            (r) =>
              `${toPktDateKey(r.expense_date || r.created_at) || ''}|${String(r.title || '').trim().toLowerCase()}|${roundMoney2(Number(r.amount) || 0)}`
          )
        );

        for (const d of dailyExpRes.rows) {
          const dId = String(d.id || '').trim();
          const marker = `[Migrated daily_expenses:${dId}]`;
          const dateKey = toPktDateKey(d.expense_date || d.created_at) || getTodayPktDateKey();
          const title = String(d.description || 'Operational Expense').trim();
          const amt = roundMoney2(Number(d.amount) || 0);
          if (amt <= 0 || !title) continue;

          const sig = `${dateKey}|${title.toLowerCase()}|${amt}`;
          const alreadyByMarker = Array.from(existingNotesSet).some((n) => n.includes(marker));
          if (alreadyByMarker || existingSignatures.has(sig)) continue;

          const bucket = mapCategoryToExpenseBucket(d.category);
          await safeInsertAdaptive(sb, 'isp_expenses', {
            tenant_id: tenantId,
            expense_date: dateKey,
            category: String(d.category || 'Operational').trim(),
            expense_category: bucket,
            title,
            vendor_or_payee: String(d.paid_by || 'Office Cashier').trim(),
            amount: amt,
            payment_method: normalizePaymentMethodCode(d.payment_method),
            recorded_by: String(d.recorded_by || 'Master Admin').trim(),
            notes: encodeVendorTagInNotes(
              d.paid_by,
              `${marker} Migrated from daily_expenses`
            ),
            created_at: d.created_at || new Date().toISOString(),
          });
          existingSignatures.add(sig);
        }
      }

      // 2. Sync paid agent commissions & salary payouts into `isp_commission_payouts`
      if (!payoutsRes.tableMissing) {
        const existingPayoutNotes = payoutsRes.rows.map((p) => String(p.notes || ''));
        const hasMarker = (marker: string) =>
          existingPayoutNotes.some((n) => n.includes(marker));

        // 2a. Paid rows from `agent_commissions`
        for (const c of commRes.rows) {
          if (String(c.status || '').toUpperCase() !== 'PAID') continue;
          const marker = `[comm_id:${c.id}]`;
          if (hasMarker(marker)) continue;
          const amt = roundMoney2(Number(c.commission_amount) || 0);
          if (amt <= 0) continue;
          const payoutDate = toPktDateKey(c.paid_at || c.created_at) || getTodayPktDateKey();
          const legacyExpRef = c.ledger_entry_id ? ` [legacy_exp_id:${c.ledger_entry_id}]` : '';
          await safeInsertAdaptive(sb, 'isp_commission_payouts', {
            tenant_id: tenantId,
            agent_name: String(c.agent_name || 'Field Agent').trim(),
            agent_username: null,
            amount: amt,
            status: 'PAID',
            payout_date: payoutDate,
            notes: `${marker}${legacyExpRef} Commission for @${c.subscriber_username || c.client_name || 'client'} (${c.package_name || 'Fiber'})`,
            created_at: c.paid_at || c.created_at || new Date().toISOString(),
          });
          existingPayoutNotes.push(`${marker}${legacyExpRef}`);
        }

        // 2b. Any unlinked legacy `AGENT_COMMISSION` rows in `isp_expenses`
        for (const exp of ispExpRes.rows) {
          if (String(exp.expense_category || '').toUpperCase() !== 'AGENT_COMMISSION') continue;
          const expMarker = `[legacy_exp_id:${exp.id}]`;
          if (hasMarker(expMarker)) continue;
          const amt = roundMoney2(Number(exp.amount) || 0);
          if (amt <= 0) continue;
          const payoutDate = toPktDateKey(exp.expense_date || exp.created_at) || getTodayPktDateKey();
          await safeInsertAdaptive(sb, 'isp_commission_payouts', {
            tenant_id: tenantId,
            agent_name: String(exp.vendor_or_payee || exp.recorded_by || 'Field Agent').trim(),
            agent_username: null,
            amount: amt,
            status: 'PAID',
            payout_date: payoutDate,
            notes: `${expMarker} ${exp.title || 'Agent Commission'}`.trim(),
            created_at: exp.created_at || new Date().toISOString(),
          });
          existingPayoutNotes.push(expMarker);
        }

        // 2c. Historical SALARY_PAYOUT rows from `agent_cash_transactions`
        for (const sal of salRes.rows) {
          if (String(sal.transaction_type || '').toUpperCase() !== 'SALARY_PAYOUT') continue;
          const salMarker = `[sal_tx_id:${sal.id}]`;
          if (hasMarker(salMarker)) continue;
          const amt = roundMoney2(Number(sal.amount) || 0);
          if (amt <= 0) continue;
          const payoutDate = toPktDateKey(sal.created_at) || getTodayPktDateKey();
          await safeInsertAdaptive(sb, 'isp_commission_payouts', {
            tenant_id: tenantId,
            agent_name: String(sal.agent_name || sal.received_by || 'Field Staff').trim(),
            agent_username: sal.agent_username ? String(sal.agent_username).trim() : null,
            amount: amt,
            status: 'PAID',
            payout_date: payoutDate,
            notes: `${salMarker} [Salary Payout] ${sal.notes || 'Monthly salary disbursement'}`.trim(),
            created_at: sal.created_at || new Date().toISOString(),
          });
          existingPayoutNotes.push(salMarker);
        }
      }

      syncedTenantsInProcess.add(tenantId);
    } catch (err: any) {
      console.warn('[Ledger-Sync] Non-fatal legacy sync notice:', err?.message || err);
    } finally {
      pendingSyncPromises.delete(tenantId);
    }
  })();

  pendingSyncPromises.set(tenantId, job);
  return job;
}

function parseFilterFromQuery(query: Request['query']): DateFilterState {
  const rawMode = String(query?.mode || 'all').trim().toLowerCase();
  const mode: DateFilterState['mode'] =
    rawMode === 'day' ||
    rawMode === 'month' ||
    rawMode === 'year' ||
    rawMode === 'range' ||
    rawMode === 'all'
      ? rawMode
      : 'all';
  const today = getTodayPktDateKey();
  const currentMonth = getCurrentPktMonthKey();
  const currentYear = getCurrentPktYearKey();
  const day = typeof query?.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(query.day)
    ? query.day
    : today;
  const month = typeof query?.month === 'string' && /^\d{4}-\d{2}$/.test(query.month)
    ? query.month
    : currentMonth;
  const year = typeof query?.year === 'string' && /^\d{4}$/.test(query.year.trim())
    ? query.year.trim()
    : currentYear;
  const startDate =
    typeof query?.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(query.startDate)
      ? query.startDate
      : `${month}-01`;
  const endDate =
    typeof query?.endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(query.endDate)
      ? query.endDate
      : today;
  return { mode, day, month, year, startDate, endDate };
}

export function registerExpensesLedgerApi(app: Express, rawSb: SupabaseClient | null): void {
  let cachedWorkingDb: SupabaseClient | null = null;
  const getDb = async (): Promise<SupabaseClient | null> => {
    if (cachedWorkingDb) return cachedWorkingDb;
    if (!rawSb) {
      cachedWorkingDb = defaultUnscopedSupabase;
      return cachedWorkingDb;
    }
    try {
      const probe = await rawSb.from('isp_expenses').select('id').limit(1);
      const errMsg = String(probe.error?.message || '').toLowerCase();
      if (probe.error && (errMsg.includes('invalid api key') || errMsg.includes('jwt'))) {
        console.warn(
          '[ExpensesLedgerApi] Primary SUPABASE_SERVICE_ROLE_KEY rejected ("Invalid API key"); using project Supabase client.'
        );
        cachedWorkingDb = defaultUnscopedSupabase;
        return cachedWorkingDb;
      }
      cachedWorkingDb = rawSb;
      return cachedWorkingDb;
    } catch {
      cachedWorkingDb = rawSb;
      return cachedWorkingDb;
    }
  };

  // 1. GET /api/expenses (and /api/ledger/expenses) — live operational expenses from Supabase `isp_expenses`
  const handleGetExpenses = async (req: Request, res: Response) => {
    const sb = await getDb();
    if (!sb) {
      return res.status(503).json({ ok: false, error: 'Database client not initialized.' });
    }
    const actor = resolveLedgerActor(req);
    if (!actor.authenticated) {
      return res.status(401).json({ ok: false, error: 'Authentication required.' });
    }
    if (!actor.canView) {
      return res.status(403).json({ ok: false, error: 'Permission denied to view expenses.' });
    }

    try {
      await ensureLegacySyncedToUnifiedTables(sb, actor.tenantId);
      const { rows, tableMissing, error } = await safeSelectTenantRows(
        sb,
        'isp_expenses',
        actor.tenantId,
        'expense_date'
      );

      if (tableMissing) {
        return res.status(200).json({
          ok: false,
          tableMissing: true,
          expenses: [],
          sql: UNIFIED_EXPENSES_LEDGER_SQL,
          error: error || 'Table public.isp_expenses not found in Supabase.',
        });
      }
      if (error) {
        return res.status(500).json({ ok: false, expenses: [], error });
      }

      const includeCommissions = String(req.query?.includeCommissions || '') === '1';
      const filter = parseFilterFromQuery(req.query);
      const categoryFilter = String(req.query?.category || 'ALL').trim();

      const normalized = rows
        .map(normalizeExpenseRow)
        .filter((exp) => {
          if (!includeCommissions && String(exp.expense_category).toUpperCase() === 'AGENT_COMMISSION') {
            return false;
          }
          if (!matchesDateFilter(exp.expense_date || exp.created_at, filter)) return false;
          if (categoryFilter !== 'ALL') {
            const targetBucket = mapCategoryToExpenseBucket(categoryFilter);
            const matchesBucket = String(exp.expense_category).toUpperCase() === targetBucket;
            const matchesDisplay =
              String(exp.category || '').toLowerCase() === categoryFilter.toLowerCase();
            if (!matchesBucket && !matchesDisplay) return false;
          }
          return true;
        })
        .sort((a, b) => {
          const cmp = (b.expense_date || '').localeCompare(a.expense_date || '');
          if (cmp !== 0) return cmp;
          return (b.created_at || '').localeCompare(a.created_at || '');
        });

      return res.json({
        ok: true,
        tableMissing: false,
        tenantId: actor.tenantId,
        expenses: normalized,
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, expenses: [], error: err?.message || 'Failed to load expenses.' });
    }
  };

  // 2. POST /api/expenses (and /api/ledger/expenses) — unified endpoint used by BOTH Daily Cash Report & ISP Profit/Loss Ledger
  const handleCreateExpense = async (req: Request, res: Response) => {
    const sb = await getDb();
    if (!sb) {
      return res.status(503).json({ ok: false, error: 'Database client not initialized.' });
    }
    const actor = resolveLedgerActor(req);
    if (!actor.authenticated) {
      return res.status(401).json({ ok: false, error: 'Authentication required.' });
    }
    if (!actor.canWrite) {
      return res.status(403).json({ ok: false, error: 'Only Admin or Operations Manager can record expenses.' });
    }

    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
      const title = String(body.title ?? body.description ?? '').trim();
      if (!title || title.length > 500) {
        return res.status(400).json({
          ok: false,
          error: 'Valid expense title / description is required (1-500 characters).',
        });
      }

      const amount = roundMoney2(Number(body.amount));
      if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) {
        return res.status(400).json({
          ok: false,
          error: 'Expense amount must be a valid positive number.',
        });
      }

      const rawDate = String(body.expense_date || body.date || '').trim();
      const expenseDate =
        /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
          ? rawDate
          : toPktDateKey(rawDate) || getTodayPktDateKey();

      const rawCategory = String(body.expense_category || body.category || 'OTHER').trim();
      const bucket = mapCategoryToExpenseBucket(rawCategory);
      const displayCategory = mapExpenseBucketToDisplayCategory(
        bucket,
        typeof body.category === 'string' && body.category.trim() !== bucket
          ? body.category
          : undefined
      );

      const vendorOrPayee = String(
        body.vendor_or_payee ?? body.vendor ?? body.paid_by ?? body.paidTo ?? 'Office Cashier'
      )
        .trim()
        .slice(0, 140);

      const recordedBy = String(body.recorded_by || actor.actorName || 'Master Admin')
        .trim()
        .slice(0, 120);

      // If category is explicitly AGENT_COMMISSION, store in isp_commission_payouts so commissions never pollute operational expenses
      if (bucket === 'AGENT_COMMISSION') {
        const payoutIns = await safeInsertAdaptive(sb, 'isp_commission_payouts', {
          tenant_id: actor.tenantId,
          agent_name: vendorOrPayee || recordedBy || 'Field Agent',
          agent_username: body.agent_username ? String(body.agent_username).trim() : null,
          amount,
          status: 'PAID',
          payout_date: expenseDate,
          notes: body.notes ? `${title} — ${String(body.notes).trim()}` : title,
          created_at: new Date().toISOString(),
        });

        if (payoutIns.tableMissing) {
          return res.status(400).json({
            ok: false,
            tableMissing: true,
            sql: UNIFIED_EXPENSES_LEDGER_SQL,
            error: payoutIns.error || 'Table public.isp_commission_payouts missing.',
          });
        }
        if (payoutIns.error || !payoutIns.row) {
          return res.status(500).json({ ok: false, error: payoutIns.error || 'Failed to save commission payout.' });
        }

        return res.status(201).json({
          ok: true,
          kind: 'COMMISSION_PAYOUT',
          payout: normalizeCommissionPayoutRow(payoutIns.row),
        });
      }

      const paymentMethod = normalizePaymentMethodCode(body.payment_method || body.paymentMode);
      const notes = encodeVendorTagInNotes(vendorOrPayee, body.notes);

      const ins = await safeInsertAdaptive(sb, 'isp_expenses', {
        tenant_id: actor.tenantId,
        expense_date: expenseDate,
        category: displayCategory,
        expense_category: bucket,
        title,
        vendor: vendorOrPayee || null,
        vendor_or_payee: vendorOrPayee || null,
        amount,
        payment_method: paymentMethod,
        recorded_by: recordedBy,
        notes,
        created_at: new Date().toISOString(),
      });

      if (ins.tableMissing) {
        return res.status(400).json({
          ok: false,
          tableMissing: true,
          sql: UNIFIED_EXPENSES_LEDGER_SQL,
          error: ins.error || 'Table public.isp_expenses missing.',
        });
      }
      if (ins.error || !ins.row) {
        return res.status(500).json({ ok: false, error: ins.error || 'Failed to save expense.' });
      }

      return res.status(201).json({
        ok: true,
        kind: 'OPERATIONAL_EXPENSE',
        expense: normalizeExpenseRow(ins.row),
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || 'Failed to record expense.' });
    }
  };

  // 3. PUT/PATCH /api/expenses/:id (and /api/ledger/expenses/:id) — update expense in Supabase `isp_expenses`
  const handleUpdateExpense = async (req: Request, res: Response) => {
    const sb = await getDb();
    if (!sb) {
      return res.status(503).json({ ok: false, error: 'Database client not initialized.' });
    }
    const actor = resolveLedgerActor(req);
    if (!actor.authenticated) {
      return res.status(401).json({ ok: false, error: 'Authentication required.' });
    }
    if (!actor.canWrite) {
      return res.status(403).json({ ok: false, error: 'Only Admin or Operations Manager can edit expenses.' });
    }

    const id = String(req.params.id || '').trim();
    if (!id || id.length > 80) {
      return res.status(400).json({ ok: false, error: 'Valid expense ID is required.' });
    }

    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
      const patch: Record<string, any> = {};

      if (body.title !== undefined || body.description !== undefined) {
        const title = String(body.title ?? body.description ?? '').trim();
        if (!title || title.length > 500) {
          return res.status(400).json({ ok: false, error: 'Expense title must be 1-500 characters.' });
        }
        patch.title = title;
      }
      if (body.amount !== undefined) {
        const amt = roundMoney2(Number(body.amount));
        if (!Number.isFinite(amt) || amt <= 0 || amt > 100_000_000) {
          return res.status(400).json({ ok: false, error: 'Amount must be a positive number.' });
        }
        patch.amount = amt;
      }
      if (body.expense_date !== undefined) {
        const dt = String(body.expense_date).trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dt)) {
          return res.status(400).json({ ok: false, error: 'Expense date must be YYYY-MM-DD.' });
        }
        patch.expense_date = dt;
      }
      if (body.expense_category !== undefined || body.category !== undefined) {
        const rawCat = String(body.expense_category || body.category || 'OTHER').trim();
        const bucket = mapCategoryToExpenseBucket(rawCat);
        patch.expense_category = bucket;
        patch.category = mapExpenseBucketToDisplayCategory(
          bucket,
          typeof body.category === 'string' && body.category.trim() !== bucket
            ? body.category
            : undefined
        );
      }
      if (body.payment_method !== undefined) {
        patch.payment_method = normalizePaymentMethodCode(body.payment_method);
      }
      if (body.vendor_or_payee !== undefined || body.vendor !== undefined || body.paid_by !== undefined || body.notes !== undefined) {
        const vendor = String(body.vendor_or_payee ?? body.vendor ?? body.paid_by ?? '').trim().slice(0, 140);
        if (vendor) {
          patch.vendor = vendor;
          patch.vendor_or_payee = vendor;
        }
        patch.notes = encodeVendorTagInNotes(vendor, body.notes);
      }

      const upd = await safeUpdateAdaptive(sb, 'isp_expenses', id, actor.tenantId, patch);
      if (upd.error || !upd.row) {
        return res.status(upd.error === 'Expense record not found.' ? 404 : 500).json({
          ok: false,
          error: upd.error || 'Failed to update expense.',
        });
      }

      return res.json({
        ok: true,
        expense: normalizeExpenseRow(upd.row),
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || 'Failed to update expense.' });
    }
  };

  // 4. DELETE /api/expenses/:id (and /api/ledger/expenses/:id) — delete from `isp_expenses`
  const handleDeleteExpense = async (req: Request, res: Response) => {
    const sb = await getDb();
    if (!sb) {
      return res.status(503).json({ ok: false, error: 'Database client not initialized.' });
    }
    const actor = resolveLedgerActor(req);
    if (!actor.authenticated) {
      return res.status(401).json({ ok: false, error: 'Authentication required.' });
    }
    if (!actor.canDelete) {
      return res.status(403).json({ ok: false, error: 'Only Admin or Operations Manager can delete expenses.' });
    }

    const id = String(req.params.id || '').trim();
    if (!id || id.length > 80) {
      return res.status(400).json({ ok: false, error: 'Valid expense ID is required.' });
    }

    try {
      let existingQ: any = sb.from('isp_expenses').select('id, notes').eq('id', id);
      existingQ = applyTenantFilterToQuery(existingQ, actor.tenantId, true);
      let existingRes = await existingQ.maybeSingle();
      if (existingRes.error && isMissingColumnError(existingRes.error)) {
        existingRes = await sb.from('isp_expenses').select('id, notes').eq('id', id).maybeSingle();
      }

      if (!existingRes.data) {
        const legacyDel = await sb.from('daily_expenses').delete().eq('id', id).select('id');
        if (!legacyDel.error && Array.isArray(legacyDel.data) && legacyDel.data.length > 0) {
          return res.json({ ok: true, deletedId: id });
        }
        return res.status(404).json({ ok: false, error: 'Expense record not found.' });
      }

      const legacyMatch = String(existingRes.data.notes || '').match(
        /\[Migrated daily_expenses:([^\]]+)\]/i
      );

      let delQ: any = sb.from('isp_expenses').delete().eq('id', id);
      delQ = applyTenantFilterToQuery(delQ, actor.tenantId, true);
      let delRes = await delQ;
      if (delRes.error && isMissingColumnError(delRes.error)) {
        delRes = await sb.from('isp_expenses').delete().eq('id', id);
      }

      if (delRes.error) {
        return res.status(500).json({ ok: false, error: delRes.error.message });
      }

      if (legacyMatch?.[1]) {
        await sb.from('daily_expenses').delete().eq('id', legacyMatch[1].trim());
      }

      return res.json({ ok: true, deletedId: id });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || 'Failed to delete expense.' });
    }
  };

  app.get('/api/expenses', handleGetExpenses);
  app.get('/api/ledger/expenses', handleGetExpenses);
  app.post('/api/expenses', handleCreateExpense);
  app.post('/api/ledger/expenses', handleCreateExpense);
  app.put('/api/expenses/:id', handleUpdateExpense);
  app.patch('/api/expenses/:id', handleUpdateExpense);
  app.put('/api/ledger/expenses/:id', handleUpdateExpense);
  app.patch('/api/ledger/expenses/:id', handleUpdateExpense);
  app.delete('/api/expenses/:id', handleDeleteExpense);
  app.delete('/api/ledger/expenses/:id', handleDeleteExpense);

  // 5. Commission & Salary Payouts directly in Supabase `public.isp_commission_payouts`
  app.get('/api/commissions/payouts', async (req: Request, res: Response) => {
    const sb = await getDb();
    if (!sb) {
      return res.status(503).json({ ok: false, error: 'Database client not initialized.' });
    }
    const actor = resolveLedgerActor(req);
    if (!actor.authenticated) {
      return res.status(401).json({ ok: false, error: 'Authentication required.' });
    }
    if (!actor.canView) {
      return res.status(403).json({ ok: false, error: 'Permission denied.' });
    }

    try {
      await ensureLegacySyncedToUnifiedTables(sb, actor.tenantId);
      const { rows, tableMissing, error } = await safeSelectTenantRows(
        sb,
        'isp_commission_payouts',
        actor.tenantId,
        'payout_date'
      );

      if (tableMissing) {
        return res.status(200).json({
          ok: false,
          tableMissing: true,
          payouts: [],
          sql: UNIFIED_EXPENSES_LEDGER_SQL,
          error: error || 'Table public.isp_commission_payouts not found.',
        });
      }
      if (error) {
        return res.status(500).json({ ok: false, payouts: [], error });
      }

      const filter = parseFilterFromQuery(req.query);
      const payouts = rows
        .map(normalizeCommissionPayoutRow)
        .filter((p) => matchesDateFilter(p.payout_date || p.created_at, filter));

      return res.json({
        ok: true,
        tableMissing: false,
        tenantId: actor.tenantId,
        payouts,
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, payouts: [], error: err?.message || 'Failed to load payouts.' });
    }
  });

  app.post('/api/commissions/payouts', async (req: Request, res: Response) => {
    const sb = await getDb();
    if (!sb) {
      return res.status(503).json({ ok: false, error: 'Database client not initialized.' });
    }
    const actor = resolveLedgerActor(req);
    if (!actor.authenticated) {
      return res.status(401).json({ ok: false, error: 'Authentication required.' });
    }
    if (!actor.canWrite) {
      return res.status(403).json({ ok: false, error: 'Only Admin or Operations Manager can record payouts.' });
    }

    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
      const agentName = String(body.agent_name || body.agentName || '').trim().slice(0, 140);
      if (!agentName) {
        return res.status(400).json({ ok: false, error: 'Agent or staff name is required.' });
      }
      const amount = roundMoney2(Number(body.amount));
      if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) {
        return res.status(400).json({ ok: false, error: 'Commission/payout amount must be a positive number.' });
      }
      const rawDate = String(body.payout_date || body.date || '').trim();
      const payoutDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
        ? rawDate
        : toPktDateKey(rawDate) || getTodayPktDateKey();

      const ins = await safeInsertAdaptive(sb, 'isp_commission_payouts', {
        tenant_id: actor.tenantId,
        agent_name: agentName,
        agent_username: body.agent_username ? String(body.agent_username).trim().slice(0, 80) : null,
        amount,
        status: String(body.status || 'PAID').trim().toUpperCase(),
        payout_date: payoutDate,
        notes: body.notes ? String(body.notes).trim().slice(0, 500) : null,
        created_at: new Date().toISOString(),
      });

      if (ins.tableMissing) {
        return res.status(400).json({
          ok: false,
          tableMissing: true,
          sql: UNIFIED_EXPENSES_LEDGER_SQL,
          error: ins.error || 'Table public.isp_commission_payouts missing.',
        });
      }
      if (ins.error || !ins.row) {
        return res.status(500).json({ ok: false, error: ins.error || 'Failed to record commission payout.' });
      }

      return res.status(201).json({
        ok: true,
        payout: normalizeCommissionPayoutRow(ins.row),
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || 'Failed to record commission payout.' });
    }
  });

  app.delete('/api/commissions/payouts/:id', async (req: Request, res: Response) => {
    const sb = await getDb();
    if (!sb) {
      return res.status(503).json({ ok: false, error: 'Database client not initialized.' });
    }
    const actor = resolveLedgerActor(req);
    if (!actor.authenticated) {
      return res.status(401).json({ ok: false, error: 'Authentication required.' });
    }
    if (!actor.canDelete) {
      return res.status(403).json({ ok: false, error: 'Permission denied.' });
    }

    const id = String(req.params.id || '').trim();
    if (!id || id.length > 80) {
      return res.status(400).json({ ok: false, error: 'Valid payout ID is required.' });
    }

    try {
      let q: any = sb.from('isp_commission_payouts').delete().eq('id', id);
      q = applyTenantFilterToQuery(q, actor.tenantId, true);
      let del = await q;
      if (del.error && isMissingColumnError(del.error)) {
        del = await sb.from('isp_commission_payouts').delete().eq('id', id);
      }
      if (del.error) {
        return res.status(500).json({ ok: false, error: del.error.message });
      }
      return res.json({ ok: true, deletedId: id });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || 'Failed to delete payout.' });
    }
  });

  // 6. GET /api/ledger — Single Source of Truth endpoint powering BOTH Financial Reports
  app.get('/api/ledger', async (req: Request, res: Response) => {
    const sb = await getDb();
    if (!sb) {
      return res.status(503).json({ ok: false, error: 'Database client not initialized.' });
    }
    const actor = resolveLedgerActor(req);
    if (!actor.authenticated) {
      return res.status(401).json({ ok: false, error: 'Authentication required.' });
    }
    if (!actor.canView) {
      return res.status(403).json({ ok: false, error: 'Permission denied to view ledger.' });
    }

    try {
      await ensureLegacySyncedToUnifiedTables(sb, actor.tenantId);

      const [expRes, payoutRes, invRes, payRes, salRes, staffRes, hwSalesRes, hwItemsRes] =
        await Promise.all([
          safeSelectTenantRows(sb, 'isp_expenses', actor.tenantId, 'expense_date'),
          safeSelectTenantRows(sb, 'isp_commission_payouts', actor.tenantId, 'payout_date'),
          safeSelectTenantRows(sb, 'invoices', actor.tenantId, 'created_at'),
          safeSelectTenantRows(sb, 'payment_transactions', actor.tenantId, 'payment_date'),
          safeSelectTenantRows(sb, 'agent_cash_transactions', actor.tenantId, 'created_at'),
          safeSelectTenantRows(sb, 'portal_users', actor.tenantId),
          safeSelectTenantRows(sb, 'inventory_sales', actor.tenantId, 'sale_date'),
          safeSelectTenantRows(sb, 'inventory_items', actor.tenantId, 'item_name'),
        ]);

      const tableMissing = expRes.tableMissing || payoutRes.tableMissing;
      const filter = parseFilterFromQuery(req.query);

      const expenses = expRes.rows.map(normalizeExpenseRow) as SupabaseIspExpense[];
      const commissionPayouts = payoutRes.rows.map(normalizeCommissionPayoutRow);
      const invoices = invRes.rows as SupabaseInvoice[];
      const paymentTransactions = payRes.rows as SupabasePaymentTransaction[];
      const salaryTransactions = salRes.rows.filter(
        (r) => String(r.transaction_type || '').toUpperCase() === 'SALARY_PAYOUT'
      ) as SupabaseAgentCashTransaction[];
      const staffUsers = staffRes.rows.filter((u) => {
        const r = String(u.role || '').toUpperCase();
        return r === 'AGENT' || r === 'MANAGER';
      }) as SupabasePortalUser[];
      const inventorySales = hwSalesRes.rows as SupabaseInventorySale[];
      const inventoryItems = hwItemsRes.rows as SupabaseInventoryItem[];

      const summary = computeUnifiedFinancialSummary({
        invoices,
        paymentTransactions,
        expenses,
        commissionPayouts,
        salaryTransactions,
        filter,
      });

      return res.json({
        ok: !tableMissing,
        tableMissing,
        sql: tableMissing ? UNIFIED_EXPENSES_LEDGER_SQL : undefined,
        tenantId: actor.tenantId,
        syncedAt: new Date().toISOString(),
        timezone: 'Asia/Karachi',
        filter,
        summary,
        data: {
          expenses: expenses.filter(
            (e) => String(e.expense_category || '').toUpperCase() !== 'AGENT_COMMISSION'
          ),
          commissionPayouts,
          invoices,
          paymentTransactions,
          salaryTransactions,
          staffUsers,
          inventorySales,
          inventoryItems,
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        ok: false,
        error: err?.message || 'Failed to compute unified ledger from Supabase PostgreSQL.',
      });
    }
  });
}
