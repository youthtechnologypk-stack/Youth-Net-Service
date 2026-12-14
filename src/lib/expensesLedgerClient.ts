import { buildPortalAuthHeaders } from './whatsappRouting';
import { getActiveTenantId, getStoredSaasJwt } from './tenantState';
import type { DateFilterState } from './dateFilter';
import {
  computeUnifiedFinancialSummary,
  normalizeCommissionPayoutRow,
  normalizeExpenseRow,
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

async function parseJsonSafe(res: Response): Promise<any> {
  const ct = String(res.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('application/json')) {
    return null;
  }
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export async function fetchUnifiedLedgerFromApi(
  filter?: Partial<DateFilterState>
): Promise<UnifiedLedgerApiResponse> {
  const qs = new URLSearchParams();
  if (filter?.mode) qs.set('mode', filter.mode);
  if (filter?.day) qs.set('day', filter.day);
  if (filter?.month) qs.set('month', filter.month);
  if (filter?.startDate) qs.set('startDate', filter.startDate);
  if (filter?.endDate) qs.set('endDate', filter.endDate);

  const url = `/api/ledger${qs.toString() ? `?${qs.toString()}` : ''}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: buildApiHeaders(),
  });
  const body = await parseJsonSafe(res);
  if (body && typeof body === 'object' && 'summary' in body && 'data' in body) {
    if (!res.ok && !body.tableMissing) {
      throw new Error(body.error || `Failed to load ledger (${res.status}).`);
    }
    return body as UnifiedLedgerApiResponse;
  }
  if (!res.ok) {
    throw new Error(body?.error || `Ledger API error (${res.status}).`);
  }
  throw new Error('Unexpected response from /api/ledger.');
}

export async function fetchExpensesFromApi(params?: {
  mode?: DateFilterState['mode'];
  day?: string;
  month?: string;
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
  if (params?.startDate) qs.set('startDate', params.startDate);
  if (params?.endDate) qs.set('endDate', params.endDate);
  if (params?.category) qs.set('category', params.category);

  const res = await fetch(`/api/expenses${qs.toString() ? `?${qs.toString()}` : ''}`, {
    method: 'GET',
    headers: buildApiHeaders(),
  });
  const body = await parseJsonSafe(res);
  if (body && typeof body === 'object') {
    if (!res.ok && !body.tableMissing) {
      throw new Error(body.error || `Failed to load expenses (${res.status}).`);
    }
    return {
      expenses: Array.isArray(body.expenses) ? body.expenses : [],
      tableMissing: Boolean(body.tableMissing),
      sql: body.sql,
      error: body.error,
    };
  }
  throw new Error(`Unexpected response from /api/expenses (${res.status}).`);
}

export async function createExpenseViaApi(payload: CreateOrUpdateExpenseRequest): Promise<{
  kind: 'OPERATIONAL_EXPENSE' | 'COMMISSION_PAYOUT';
  expense?: SupabaseIspExpense;
  payout?: SupabaseIspCommissionPayout;
}> {
  const res = await fetch('/api/expenses', {
    method: 'POST',
    headers: buildApiHeaders(),
    body: JSON.stringify(payload),
  });
  const body = await parseJsonSafe(res);
  if (!res.ok || !body?.ok) {
    throw new Error(body?.error || `Failed to save expense (${res.status}).`);
  }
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
  const res = await fetch(`/api/expenses/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: buildApiHeaders(),
    body: JSON.stringify(payload),
  });
  const body = await parseJsonSafe(res);
  if (!res.ok || !body?.ok || !body?.expense) {
    throw new Error(body?.error || `Failed to update expense (${res.status}).`);
  }
  return normalizeExpenseRow(body.expense);
}

export async function deleteExpenseViaApi(id: string): Promise<void> {
  const res = await fetch(`/api/expenses/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: buildApiHeaders(),
  });
  const body = await parseJsonSafe(res);
  if (!res.ok || !body?.ok) {
    throw new Error(body?.error || `Failed to delete expense (${res.status}).`);
  }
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
  const body = await parseJsonSafe(res);
  if (!res.ok || !body?.ok || !body?.payout) {
    throw new Error(body?.error || `Failed to save commission payout (${res.status}).`);
  }
  return normalizeCommissionPayoutRow(body.payout);
}

export async function deleteCommissionPayoutViaApi(id: string): Promise<void> {
  const res = await fetch(`/api/commissions/payouts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: buildApiHeaders(),
  });
  const body = await parseJsonSafe(res);
  if (!res.ok || !body?.ok) {
    throw new Error(body?.error || `Failed to delete commission payout (${res.status}).`);
  }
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
