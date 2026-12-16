import { buildPortalAuthHeaders } from './whatsappRouting';
import { getActiveTenantId, getStoredSaasJwt } from './tenantState';
import {
  getCurrentPktYearKey,
  getTodayPktDateKey,
  matchesDateFilter,
  toPktDateKey,
  type DateFilterState,
} from './dateFilter';
import {
  computeUnifiedFinancialSummary,
  encodeVendorTagInNotes,
  mapCategoryToExpenseBucket,
  mapExpenseBucketToDisplayCategory,
  normalizeCommissionPayoutRow,
  normalizeExpenseRow,
  normalizePaymentMethodCode,
  roundMoney2,
  type UnifiedFinancialSummary,
} from './ledgerCanonical';
import {
  supabase,
  type SupabaseAgentCashTransaction,
  type SupabaseInventoryItem,
  type SupabaseInventorySale,
  type SupabaseInvoice,
  type SupabaseIspCommissionPayout,
  type SupabaseIspExpense,
  type SupabasePaymentTransaction,
  type SupabasePortalUser,
} from '../services/supabaseClient';

export const EXPENSES_LEDGER_UPDATED_EVENT = 'isp:expenses-ledger-updated';

export function notifyExpensesLedgerUpdated(): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(EXPENSES_LEDGER_UPDATED_EVENT));
  } catch {
    // ignore
  }
}

export interface CreateOrUpdateExpenseRequest {
  expense_date: string;
  category?: string;
  expense_category?: string;
  title?: string;
  description?: string;
  vendor?: string;
  vendor_or_payee?: string;
  paid_by?: string;
  amount: number;
  payment_method: string;
  notes?: string;
  recorded_by?: string;
  agent_username?: string;
}

export interface UnifiedLedgerApiResponse {
  ok: boolean;
  tableMissing: boolean;
  sql?: string;
  tenantId: string;
  syncedAt: string;
  timezone: string;
  filter: DateFilterState;
  summary: UnifiedFinancialSummary;
  data: {
    expenses: SupabaseIspExpense[];
    commissionPayouts: SupabaseIspCommissionPayout[];
    invoices: SupabaseInvoice[];
    paymentTransactions: SupabasePaymentTransaction[];
    salaryTransactions: SupabaseAgentCashTransaction[];
    staffUsers: SupabasePortalUser[];
    inventorySales: SupabaseInventorySale[];
    inventoryItems: SupabaseInventoryItem[];
  };
  error?: string;
}

function buildApiHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...buildPortalAuthHeaders(),
    'x-tenant-id': getActiveTenantId(),
  };
  const saasJwt = getStoredSaasJwt();
  if (saasJwt) {
    headers['Authorization'] = `Bearer ${saasJwt}`;
  }
  if (extra) {
    Object.assign(headers, extra);
  }
  return headers;
}

interface ParsedApiBody {
  json: any;
  rawText: string;
  isHtml: boolean;
}

async function parseApiResponseBody(res: Response): Promise<ParsedApiBody> {
  let rawText = '';
  try {
    rawText = await res.text();
  } catch {
    return { json: null, rawText: '', isHtml: false };
  }
  const trimmed = rawText.trim();
  const isHtml =
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<!DOCTYPE') ||
    trimmed.startsWith('<html');
  if (!trimmed || isHtml) {
    return { json: null, rawText, isHtml };
  }
  try {
    return { json: JSON.parse(trimmed), rawText, isHtml: false };
  } catch {
    return { json: null, rawText, isHtml: false };
  }
}

function extractResponseErrorMessage(
  res: Response,
  parsed: ParsedApiBody,
  fallbackMessage: string
): string {
  const jsonErr =
    parsed.json && typeof parsed.json === 'object'
      ? parsed.json.error || parsed.json.message || parsed.json.details || parsed.json.hint
      : null;
  if (typeof jsonErr === 'string' && jsonErr.trim()) {
    return jsonErr.trim();
  }
  if (!parsed.isHtml && parsed.rawText.trim()) {
    return parsed.rawText.trim().slice(0, 220);
  }
  return fallbackMessage || `Request failed (${res.status}).`;
}

function isUnmountedRoute404(res: Response, parsed: ParsedApiBody): boolean {
  if (res.status !== 404) return false;
  if (parsed.isHtml) return true;
  const errStr = String(parsed.json?.error || parsed.rawText || '').toLowerCase();
  return (
    errStr.includes('api route not found') ||
    errStr.includes('cannot post') ||
    errStr.includes('cannot get') ||
    errStr.includes('cannot put') ||
    errStr.includes('cannot patch') ||
    errStr.includes('cannot delete') ||
    errStr.includes('not found')
  );
}

async function adaptiveDirectSupabaseInsert(
  table: string,
  payload: Record<string, any>
): Promise<{ row: Record<string, any> | null; error?: string }> {
  const candidate = { ...payload };
  for (let attempt = 0; attempt < 12; attempt++) {
    const res = await supabase.from(table).insert([candidate]).select('*').single();
    if (!res.error && res.data) {
      return { row: res.data as Record<string, any> };
    }
    const msg = String(res.error?.message || res.error?.details || '');
    const code = String(res.error?.code || '').toUpperCase();
    const isMissingCol =
      code === '42703' ||
      code === 'PGRST204' ||
      (msg.toLowerCase().includes('column') &&
        (msg.toLowerCase().includes('does not exist') || msg.toLowerCase().includes('could not find')));
    const colMatch =
      msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
      msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?/i);
    if (isMissingCol && colMatch?.[1]) {
      const key = Object.keys(candidate).find(
        (k) => k.toLowerCase() === colMatch[1].toLowerCase()
      );
      if (key) {
        delete candidate[key];
        continue;
      }
    }
    return { row: null, error: msg || `Failed inserting into ${table}.` };
  }
  return { row: null, error: `Insert into ${table} exceeded column fallback retries.` };
}

async function adaptiveDirectSupabaseUpdate(
  table: string,
  id: string,
  patch: Record<string, any>
): Promise<{ row: Record<string, any> | null; error?: string }> {
  const candidate = { ...patch };
  for (let attempt = 0; attempt < 12; attempt++) {
    const res = await supabase.from(table).update(candidate).eq('id', id).select('*').maybeSingle();
    if (!res.error && res.data) {
      return { row: res.data as Record<string, any> };
    }
    if (!res.error && !res.data) {
      return { row: null, error: 'Expense record not found.' };
    }
    const msg = String(res.error?.message || res.error?.details || '');
    const code = String(res.error?.code || '').toUpperCase();
    const isMissingCol =
      code === '42703' ||
      code === 'PGRST204' ||
      (msg.toLowerCase().includes('column') &&
        (msg.toLowerCase().includes('does not exist') || msg.toLowerCase().includes('could not find')));
    const colMatch =
      msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
      msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?/i);
    if (isMissingCol && colMatch?.[1]) {
      const key = Object.keys(candidate).find(
        (k) => k.toLowerCase() === colMatch[1].toLowerCase()
      );
      if (key) {
        delete candidate[key];
        continue;
      }
    }
    return { row: null, error: msg || `Failed updating ${table}.` };
  }
  return { row: null, error: `Update on ${table} exceeded column fallback retries.` };
}

export async function fetchUnifiedLedgerFromApi(
  filter?: Partial<DateFilterState>
): Promise<UnifiedLedgerApiResponse> {
  const qs = new URLSearchParams();
  if (filter?.mode) qs.set('mode', filter.mode);
  if (filter?.day) qs.set('day', filter.day);
  if (filter?.month) qs.set('month', filter.month);
  if (filter?.year) qs.set('year', filter.year);
  if (filter?.startDate) qs.set('startDate', filter.startDate);
  if (filter?.endDate) qs.set('endDate', filter.endDate);

  const url = `/api/ledger${qs.toString() ? `?${qs.toString()}` : ''}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: buildApiHeaders(),
  });
  const parsed = await parseApiResponseBody(res);
  const body = parsed.json;
  if (body && typeof body === 'object' && 'summary' in body && 'data' in body) {
    if (!res.ok && !body.tableMissing) {
      throw new Error(extractResponseErrorMessage(res, parsed, `Failed to load ledger (${res.status}).`));
    }
    return body as UnifiedLedgerApiResponse;
  }
  if (!res.ok) {
    throw new Error(extractResponseErrorMessage(res, parsed, `Ledger API error (${res.status}).`));
  }
  throw new Error('Unexpected response from /api/ledger.');
}

export async function fetchExpensesFromApi(params?: {
  mode?: DateFilterState['mode'];
  day?: string;
  month?: string;
  year?: string;
  startDate?: string;
  endDate?: string;
  category?: string;
}): Promise<{
  expenses: SupabaseIspExpense[];
  tableMissing: boolean;
  sql?: string;
  error?: string;
}> {
  const qs = new URLSearchParams();
  if (params?.mode) qs.set('mode', params.mode);
  if (params?.day) qs.set('day', params.day);
  if (params?.month) qs.set('month', params.month);
  if (params?.year) qs.set('year', params.year);
  if (params?.startDate) qs.set('startDate', params.startDate);
  if (params?.endDate) qs.set('endDate', params.endDate);
  if (params?.category) qs.set('category', params.category);

  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  let res = await fetch(`/api/expenses${suffix}`, {
    method: 'GET',
    headers: buildApiHeaders(),
  });
  let parsed = await parseApiResponseBody(res);

  if (isUnmountedRoute404(res, parsed)) {
    res = await fetch(`/api/ledger/expenses${suffix}`, {
      method: 'GET',
      headers: buildApiHeaders(),
    });
    parsed = await parseApiResponseBody(res);
  }

  if (isUnmountedRoute404(res, parsed)) {
    const { data, error } = await supabase
      .from('isp_expenses')
      .select('*')
      .order('expense_date', { ascending: false });
    if (error) {
      const code = String(error.code || '');
      return {
        expenses: [],
        tableMissing: code === '42P01' || code === 'PGRST205',
        error: error.message,
      };
    }
    const filter: DateFilterState = {
      mode: params?.mode || 'all',
      day: params?.day || getTodayPktDateKey(),
      month: params?.month || getTodayPktDateKey().slice(0, 7),
      year: params?.year || getCurrentPktYearKey(),
      startDate: params?.startDate || getTodayPktDateKey(),
      endDate: params?.endDate || getTodayPktDateKey(),
    };
    const expenses = (Array.isArray(data) ? data : [])
      .map((r: any) => normalizeExpenseRow(r))
      .filter((e) => String(e.expense_category || '').toUpperCase() !== 'AGENT_COMMISSION')
      .filter((e) => matchesDateFilter(e.expense_date || e.created_at, filter));
    return { expenses, tableMissing: false };
  }

  const body = parsed.json;
  if (body && typeof body === 'object') {
    if (!res.ok && !body.tableMissing) {
      throw new Error(extractResponseErrorMessage(res, parsed, `Failed to load expenses (${res.status}).`));
    }
    return {
      expenses: Array.isArray(body.expenses) ? body.expenses : [],
      tableMissing: Boolean(body.tableMissing),
      sql: body.sql,
      error: body.error,
    };
  }
  throw new Error(extractResponseErrorMessage(res, parsed, `Unexpected response from /api/expenses (${res.status}).`));
}

export async function createExpenseViaApi(payload: CreateOrUpdateExpenseRequest): Promise<{
  kind: 'OPERATIONAL_EXPENSE' | 'COMMISSION_PAYOUT';
  expense?: SupabaseIspExpense;
  payout?: SupabaseIspCommissionPayout;
}> {
  let res = await fetch('/api/expenses', {
    method: 'POST',
    headers: buildApiHeaders(),
    body: JSON.stringify(payload),
  });
  let parsed = await parseApiResponseBody(res);

  if (isUnmountedRoute404(res, parsed)) {
    res = await fetch('/api/ledger/expenses', {
      method: 'POST',
      headers: buildApiHeaders(),
      body: JSON.stringify(payload),
    });
    parsed = await parseApiResponseBody(res);
  }

  // Fallback directly to Supabase only when backend API routes are unmounted (e.g. static hosting)
  if (isUnmountedRoute404(res, parsed)) {
    const title = String(payload.title ?? payload.description ?? '').trim();
    const amount = roundMoney2(Number(payload.amount));
    const rawDate = String(payload.expense_date || '').trim();
    const expenseDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
      ? rawDate
      : toPktDateKey(rawDate) || getTodayPktDateKey();
    const rawCategory = String(payload.expense_category || payload.category || 'OTHER').trim();
    const bucket = mapCategoryToExpenseBucket(rawCategory);
    const displayCategory = mapExpenseBucketToDisplayCategory(
      bucket,
      typeof payload.category === 'string' && payload.category.trim() !== bucket
        ? payload.category
        : undefined
    );
    const vendor = String(
      payload.vendor_or_payee ?? payload.vendor ?? payload.paid_by ?? 'Office Cashier'
    ).trim();

    if (bucket === 'AGENT_COMMISSION') {
      const payoutRes = await adaptiveDirectSupabaseInsert('isp_commission_payouts', {
        tenant_id: getActiveTenantId(),
        agent_name: vendor || payload.recorded_by || 'Field Agent',
        agent_username: payload.agent_username || null,
        amount,
        status: 'PAID',
        payout_date: expenseDate,
        notes: payload.notes ? `${title} — ${payload.notes}` : title,
        created_at: new Date().toISOString(),
      });
      if (payoutRes.error || !payoutRes.row) {
        throw new Error(payoutRes.error || 'Failed to save commission payout to Supabase.');
      }
      notifyExpensesLedgerUpdated();
      return {
        kind: 'COMMISSION_PAYOUT',
        payout: normalizeCommissionPayoutRow(payoutRes.row),
      };
    }

    const ins = await adaptiveDirectSupabaseInsert('isp_expenses', {
      tenant_id: getActiveTenantId(),
      expense_date: expenseDate,
      category: displayCategory,
      expense_category: bucket,
      title,
      vendor: vendor || null,
      vendor_or_payee: vendor || null,
      amount,
      payment_method: normalizePaymentMethodCode(payload.payment_method),
      recorded_by: String(payload.recorded_by || 'Master Admin').trim(),
      notes: encodeVendorTagInNotes(vendor, payload.notes),
      created_at: new Date().toISOString(),
    });
    if (ins.error || !ins.row) {
      throw new Error(ins.error || 'Failed to save expense to Supabase.');
    }
    notifyExpensesLedgerUpdated();
    return {
      kind: 'OPERATIONAL_EXPENSE',
      expense: normalizeExpenseRow(ins.row),
    };
  }

  const body = parsed.json;
  if (!res.ok || !body?.ok) {
    throw new Error(extractResponseErrorMessage(res, parsed, `Failed to save expense (${res.status}).`));
  }
  notifyExpensesLedgerUpdated();
  return {
    kind: body.kind || 'OPERATIONAL_EXPENSE',
    expense: body.expense ? normalizeExpenseRow(body.expense) : undefined,
    payout: body.payout ? normalizeCommissionPayoutRow(body.payout) : undefined,
  };
}

export async function updateExpenseViaApi(
  id: string,
  payload: Partial<CreateOrUpdateExpenseRequest>
): Promise<SupabaseIspExpense> {
  let res = await fetch(`/api/expenses/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: buildApiHeaders(),
    body: JSON.stringify(payload),
  });
  let parsed = await parseApiResponseBody(res);

  if (isUnmountedRoute404(res, parsed)) {
    res = await fetch(`/api/ledger/expenses/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: buildApiHeaders(),
      body: JSON.stringify(payload),
    });
    parsed = await parseApiResponseBody(res);
  }

  if (isUnmountedRoute404(res, parsed)) {
    const patch: Record<string, any> = {};
    if (payload.title !== undefined || payload.description !== undefined) {
      patch.title = String(payload.title ?? payload.description ?? '').trim();
    }
    if (payload.amount !== undefined) patch.amount = roundMoney2(Number(payload.amount));
    if (payload.expense_date !== undefined) patch.expense_date = payload.expense_date;
    if (payload.expense_category !== undefined || payload.category !== undefined) {
      const bucket = mapCategoryToExpenseBucket(payload.expense_category || payload.category);
      patch.expense_category = bucket;
      patch.category = mapExpenseBucketToDisplayCategory(bucket, payload.category);
    }
    if (payload.payment_method !== undefined) {
      patch.payment_method = normalizePaymentMethodCode(payload.payment_method);
    }
    if (
      payload.vendor_or_payee !== undefined ||
      payload.vendor !== undefined ||
      payload.paid_by !== undefined ||
      payload.notes !== undefined
    ) {
      const vendor = String(
        payload.vendor_or_payee ?? payload.vendor ?? payload.paid_by ?? ''
      ).trim();
      if (vendor) {
        patch.vendor = vendor;
        patch.vendor_or_payee = vendor;
      }
      patch.notes = encodeVendorTagInNotes(vendor, payload.notes);
    }
    const upd = await adaptiveDirectSupabaseUpdate('isp_expenses', id, patch);
    if (upd.error || !upd.row) {
      throw new Error(upd.error || 'Failed to update expense in Supabase.');
    }
    notifyExpensesLedgerUpdated();
    return normalizeExpenseRow(upd.row);
  }

  const body = parsed.json;
  if (!res.ok || !body?.ok || !body?.expense) {
    throw new Error(extractResponseErrorMessage(res, parsed, `Failed to update expense (${res.status}).`));
  }
  notifyExpensesLedgerUpdated();
  return normalizeExpenseRow(body.expense);
}

export async function deleteExpenseViaApi(id: string): Promise<void> {
  let res = await fetch(`/api/expenses/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: buildApiHeaders(),
  });
  let parsed = await parseApiResponseBody(res);

  if (isUnmountedRoute404(res, parsed)) {
    res = await fetch(`/api/ledger/expenses/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: buildApiHeaders(),
    });
    parsed = await parseApiResponseBody(res);
  }

  if (isUnmountedRoute404(res, parsed)) {
    const delRes = await supabase.from('isp_expenses').delete().eq('id', id);
    if (delRes.error) {
      throw new Error(delRes.error.message || 'Failed to delete expense from Supabase.');
    }
    notifyExpensesLedgerUpdated();
    return;
  }

  const body = parsed.json;
  if (!res.ok || !body?.ok) {
    throw new Error(extractResponseErrorMessage(res, parsed, `Failed to delete expense (${res.status}).`));
  }
  notifyExpensesLedgerUpdated();
}

export async function createCommissionPayoutViaApi(payload: {
  agent_name: string;
  agent_username?: string | null;
  amount: number;
  status?: 'PAID' | 'UNPAID' | string;
  payout_date?: string;
  notes?: string | null;
}): Promise<SupabaseIspCommissionPayout> {
  const res = await fetch('/api/commissions/payouts', {
    method: 'POST',
    headers: buildApiHeaders(),
    body: JSON.stringify(payload),
  });
  const parsed = await parseApiResponseBody(res);
  const body = parsed.json;
  if (!res.ok || !body?.ok || !body?.payout) {
    throw new Error(
      extractResponseErrorMessage(res, parsed, `Failed to save commission payout (${res.status}).`)
    );
  }
  notifyExpensesLedgerUpdated();
  return normalizeCommissionPayoutRow(body.payout);
}

export async function deleteCommissionPayoutViaApi(id: string): Promise<void> {
  const res = await fetch(`/api/commissions/payouts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: buildApiHeaders(),
  });
  const parsed = await parseApiResponseBody(res);
  const body = parsed.json;
  if (!res.ok || !body?.ok) {
    throw new Error(
      extractResponseErrorMessage(res, parsed, `Failed to delete commission payout (${res.status}).`)
    );
  }
  notifyExpensesLedgerUpdated();
}

/**
 * Direct Supabase query fallback for environments where `/api/*` backend proxy is unavailable.
 * Uses the exact same canonical calculation without static dummy arrays.
 */
export async function fetchUnifiedLedgerDirectSupabase(
  filter: DateFilterState
): Promise<UnifiedLedgerApiResponse> {
  const [expRes, payoutRes, invRes, payRes, salRes, staffRes, hwSalesRes, hwItemsRes] =
    await Promise.all([
      supabase.from('isp_expenses').select('*').order('expense_date', { ascending: false }),
      supabase.from('isp_commission_payouts').select('*').order('payout_date', { ascending: false }),
      supabase.from('invoices').select('*').order('created_at', { ascending: false }),
      supabase.from('payment_transactions').select('*').order('payment_date', { ascending: false }),
      supabase
        .from('agent_cash_transactions')
        .select('*')
        .eq('transaction_type', 'SALARY_PAYOUT')
        .order('created_at', { ascending: false }),
      supabase
        .from('portal_users')
        .select('id,username,full_name,role,base_salary')
        .in('role', ['AGENT', 'MANAGER']),
      supabase.from('inventory_sales').select('*').order('sale_date', { ascending: false }),
      supabase.from('inventory_items').select('*').order('item_name', { ascending: true }),
    ]);

  const expenses = Array.isArray(expRes.data)
    ? (expRes.data as Record<string, any>[]).map(normalizeExpenseRow)
    : [];
  const commissionPayouts = Array.isArray(payoutRes.data)
    ? (payoutRes.data as Record<string, any>[]).map(normalizeCommissionPayoutRow)
    : [];
  const invoices = (Array.isArray(invRes.data) ? invRes.data : []) as SupabaseInvoice[];
  const paymentTransactions = (
    Array.isArray(payRes.data) ? payRes.data : []
  ) as SupabasePaymentTransaction[];
  const salaryTransactions = (
    Array.isArray(salRes.data) ? salRes.data : []
  ) as SupabaseAgentCashTransaction[];
  const staffUsers = (
    Array.isArray(staffRes.data) ? staffRes.data : []
  ) as SupabasePortalUser[];
  const inventorySales = (
    Array.isArray(hwSalesRes.data) ? hwSalesRes.data : []
  ) as SupabaseInventorySale[];
  const inventoryItems = (
    Array.isArray(hwItemsRes.data) ? hwItemsRes.data : []
  ) as SupabaseInventoryItem[];

  const summary = computeUnifiedFinancialSummary({
    invoices,
    paymentTransactions,
    expenses,
    commissionPayouts,
    salaryTransactions,
    filter,
  });

  return {
    ok: !expRes.error,
    tableMissing: Boolean(expRes.error && String(expRes.error.code || '') === '42P01'),
    tenantId: getActiveTenantId(),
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
  };
}
