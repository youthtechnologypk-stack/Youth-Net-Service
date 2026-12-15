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
  'discount_amount',
  'net_amount',
  'auto_generated',
  'subscriber_id',
  'dealer_id',
  'sub_dealer_id',
  'created_by_id',
  'tenant_id',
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

export function registerInvoicesPaymentApi(app: Express, primaryDb: SupabaseClient): void {
  // POST /api/invoices/:id/pay — Mark invoice PAID/PARTIAL with explicit selectable Payment Received Date
  app.post('/api/invoices/:id/pay', async (req: Request, res: Response) => {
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

      const invoiceId = String(req.params.id || '').trim();
      if (!invoiceId || invoiceId.length > 80) {
        return res.status(400).json({ success: false, error: 'Invalid invoice ID.' });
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

      const rawAmountPaid =
        req.body?.amount_paid !== undefined ? Number(req.body.amount_paid) : remainingDue;
      if (!Number.isFinite(rawAmountPaid) || rawAmountPaid <= 0) {
        return res.status(400).json({
          success: false,
          error: 'Payment received amount must be greater than 0.',
        });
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
      const finalPaidAmount = remainingAfter <= 0 ? totalAmount : newPaidTotal;

      const invoicePatch: Record<string, any> = {
        status: newStatus,
        paid_amount: finalPaidAmount,
        payment_date: rawPaymentDate,
        paid_at: paymentDateIso,
        ...(newStatus === 'PAID' ? { shifted_to_next_month: false } : {}),
      };
      if (req.body?.cycle_day !== undefined) {
        const cDay = Number(req.body.cycle_day);
        if (Number.isFinite(cDay) && cDay >= 1 && cDay <= 31) {
          invoicePatch.cycle_day = Math.round(cDay);
        }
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
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to record invoice payment.',
      });
    }
  });

  // PATCH / PUT / POST /api/payment-transactions/:id — Edit receipt payment_date directly from Daily Cash Report
  const handleUpdatePaymentTransaction = async (req: Request, res: Response) => {
    try {
      const db = await getWorkingInvoicesDb(primaryDb);
      const auth = await resolveInvoiceActorAndScope(req, db);
      if (!auth.ok || !auth.caller) {
        return res.status(auth.statusCode || 401).json({ success: false, error: auth.error });
      }
      if (!auth.perms.edit_delete_invoice) {
        return res.status(403).json({
          success: false,
          error: 'Permission Denied: Edit & Delete Invoice permission is required.',
        });
      }

      const txId = String(req.params.id || '').trim();
      if (!txId || txId.length > 80) {
        return res.status(400).json({ success: false, error: 'Invalid payment transaction ID.' });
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

      if (existingTx.invoice_id) {
        const { data: linkedInv } = await db
          .from('invoices')
          .select('*')
          .eq('id', existingTx.invoice_id)
          .maybeSingle();
        if (linkedInv && !isInvoiceInActorScope(auth.scope, linkedInv)) {
          return res.status(403).json({
            success: false,
            error: 'Access Denied: Payment transaction is outside your Dealer/Sub-Dealer scope.',
          });
        }
      }

      const rawDate = String(req.body?.payment_date || '').trim().slice(0, 10);
      if (!isValidYmdDate(rawDate)) {
        return res.status(400).json({
          success: false,
          error: 'Valid Payment Received Date (YYYY-MM-DD) is required.',
        });
      }

      const paymentDateIso = pktYmdToIsoTimestamp(rawDate);
      const { data: updatedTx, error: updErr } = await db
        .from('payment_transactions')
        .update({ payment_date: paymentDateIso })
        .eq('id', txId)
        .select('*')
        .maybeSingle();

      if (updErr) {
        return res.status(500).json({ success: false, error: updErr.message });
      }

      if (existingTx.invoice_id) {
        await safeUpdateInvoiceRowAdaptive(db, existingTx.invoice_id, {
          payment_date: rawDate,
          paid_at: paymentDateIso,
        });
      }

      return res.json({
        success: true,
        data: updatedTx || { ...existingTx, payment_date: paymentDateIso },
        paymentDate: rawDate,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to update payment transaction date.',
      });
    }
  };

  app.patch('/api/payment-transactions/:id', handleUpdatePaymentTransaction);
  app.put('/api/payment-transactions/:id', handleUpdatePaymentTransaction);
  app.post('/api/payment-transactions/:id/update', handleUpdatePaymentTransaction);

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

      const dueDate = String(req.body?.due_date || getTodayPktDateKey()).trim().slice(0, 10);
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

      const insertPayload: Record<string, any> = {
        invoice_no: invoiceNo,
        subscriber_username: subUsername,
        subscriber_id: req.body?.subscriber_id || null,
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
        cycle_day: Number(req.body?.cycle_day || dueDate.split('-')[2] || 1),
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
      const [by, bm, bd] = baseDue.split('-').map(Number);
      const anchorDay = Math.max(1, Math.min(31, Number(sourceInv.cycle_day || bd || 1)));
      const nextMonthAnchor = new Date(Date.UTC(by || new Date().getUTCFullYear(), (bm || 1), 1));
      const ny = nextMonthAnchor.getUTCFullYear();
      const nm = nextMonthAnchor.getUTCMonth() + 1;
      const daysInTarget = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
      const clampedDay = Math.min(anchorDay, daysInTarget);
      const newDueDate = `${ny}-${String(nm).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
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
