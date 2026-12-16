import {
  SupabaseAgentCashTransaction,
  SupabaseInvoice,
  SupabaseIspCommissionPayout,
  SupabaseIspExpense,
  SupabasePaymentTransaction,
} from './supabaseClient';
import {
  DateFilterState,
  describeDateFilter,
  getTodayPktDateKey,
  matchesDateFilter,
} from '../lib/dateFilter';
import {
  UNIFIED_EXPENSES_LEDGER_SQL,
  computeUnifiedFinancialSummary,
  mapCategoryToExpenseBucket,
  mapExpenseBucketToDisplayCategory,
  normalizeExpenseRow,
} from '../lib/ledgerCanonical';
import {
  createExpenseViaApi,
  deleteExpenseViaApi,
  fetchExpensesFromApi,
  updateExpenseViaApi,
} from '../lib/expensesLedgerClient';
import { SystemRole } from '../types/auth';

export const DAILY_EXPENSE_CATEGORIES = [
  'Bandwidth / Upstream Bill',
  'Fiber & Splicing Material',
  'Solar & Power / Electricity',
  'Fuel / Bike Patrol',
  'Office / Electricity',
  'Staff Tea / Food',
  'Technician Advance',
  'Other',
] as const;

export type DailyExpenseCategory = (typeof DAILY_EXPENSE_CATEGORIES)[number];

export const DAILY_EXPENSE_PAYMENT_METHODS = [
  'Cash',
  'Bank Transfer',
  'EasyPaisa',
  'JazzCash',
  'Agent Wallet',
] as const;

export type DailyExpensePaymentMethod = (typeof DAILY_EXPENSE_PAYMENT_METHODS)[number];

export interface SupabaseDailyExpense {
  id: string;
  expense_date: string; // YYYY-MM-DD (PKT)
  category: DailyExpenseCategory | string;
  expense_category?: string;
  description: string;
  amount: number;
  paid_by: string;
  payment_method: DailyExpensePaymentMethod | string;
  recorded_by: string;
  notes?: string | null;
  created_at: string;
}

export interface DailyCollectionLineItem {
  id: string;
  invoiceId?: string | null;
  txId?: string | null;
  isResidualInvoice?: boolean;
  date: string; // YYYY-MM-DD
  timestamp: string;
  invoiceNo: string;
  subscriberUsername: string;
  collectedBy: string;
  paymentMethod: string;
  amount: number;
  notes: string;
}

export type DailyReportPeriodMode = 'day' | 'month' | 'year' | 'range' | 'all';

export type DailyReportFilterState = DateFilterState;

export interface DailyCashChartPoint {
  dateKey: string;
  label: string;
  collections: number;
  operationalExpenses: number;
  commissions: number;
  expenses: number;
  netProfit: number;
}

export interface DailyCashReportSummary {
  totalCollections: number;
  totalExpenses: number; // Total Operational Expenses (isp_expenses)
  totalCommissions: number; // Total Commissions & Payouts (isp_commission_payouts)
  totalOutgoing: number; // Total Operational Expenses + Total Commissions
  netCashInHand: number; // Gross Collections - Total Operational Expenses - Total Commissions
  pendingDues: number;
  collectionsCount: number;
  expensesCount: number;
  commissionsCount: number;
  filteredCollections: DailyCollectionLineItem[];
  filteredExpenses: SupabaseDailyExpense[];
  filteredCommissions: SupabaseIspCommissionPayout[];
  dailySeries: DailyCashChartPoint[];
  expensesByCategory: Array<{
    category: string;
    amount: number;
    count: number;
    pct: number;
  }>;
}

export const DAILY_EXPENSES_MIGRATION_SQL = UNIFIED_EXPENSES_LEDGER_SQL;

export function isMissingDailyExpensesTableError(error: any): boolean {
  const msg = String(error?.message || error?.details || '').toLowerCase();
  const code = String(error?.code || '');
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    ((msg.includes('isp_expenses') || msg.includes('isp_commission_payouts')) &&
      (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('not found')))
  );
}

export function normalizeDailyExpenseCategory(raw?: string | null): string {
  const clean = String(raw || '').trim();
  const hit = DAILY_EXPENSE_CATEGORIES.find((c) => c.toLowerCase() === clean.toLowerCase());
  if (hit) return hit;
  return mapExpenseBucketToDisplayCategory(clean, clean || undefined);
}

export function normalizeDailyPaymentMethod(raw?: string | null): DailyExpensePaymentMethod {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'bank_transfer' || clean.includes('bank')) return 'Bank Transfer';
  if (clean === 'jazzcash_easypaisa' || clean.includes('jazz')) return 'JazzCash';
  if (clean.includes('easy')) return 'EasyPaisa';
  if (clean.includes('wallet')) return 'Agent Wallet';
  const hit = DAILY_EXPENSE_PAYMENT_METHODS.find((m) => m.toLowerCase() === clean);
  return hit || 'Cash';
}

export function mapUnifiedIspExpenseToDailyRow(exp: SupabaseIspExpense): SupabaseDailyExpense {
  const norm = normalizeExpenseRow(exp as Record<string, any>);
  return {
    id: norm.id || '',
    expense_date: norm.expense_date,
    category: norm.displayCategory,
    expense_category: norm.expense_category,
    description: norm.title,
    amount: norm.amount,
    paid_by: norm.vendor || 'Office Cashier',
    payment_method: normalizeDailyPaymentMethod(norm.payment_method),
    recorded_by: norm.recorded_by || 'Master Admin',
    notes: norm.cleanNotes || norm.notes || null,
    created_at: norm.created_at || `${norm.expense_date}T00:00:00.000Z`,
  };
}

export function matchesDailyReportFilter(
  candidates: string | null | undefined | Array<string | null | undefined>,
  filter: DailyReportFilterState
): boolean {
  return matchesDateFilter(candidates, filter);
}

export function describeDailyReportFilter(filter: DailyReportFilterState): string {
  return describeDateFilter(filter);
}

export async function fetchDailyExpenses(): Promise<{
  data: SupabaseDailyExpense[];
  tableMissing: boolean;
  error?: string;
}> {
  try {
    const res = await fetchExpensesFromApi({ mode: 'all' });
    return {
      data: (res.expenses || []).map(mapUnifiedIspExpenseToDailyRow),
      tableMissing: res.tableMissing,
      error: res.error,
    };
  } catch (err: any) {
    return {
      data: [],
      tableMissing: false,
      error: err?.message || 'Failed to load expenses.',
    };
  }
}

export interface CreateDailyExpenseInput {
  expense_date: string;
  category: DailyExpenseCategory | string;
  description: string;
  amount: number;
  paid_by: string;
  payment_method: DailyExpensePaymentMethod | string;
  recorded_by: string;
  notes?: string;
}

export async function createDailyExpense(
  input: CreateDailyExpenseInput,
  callerRole: SystemRole
): Promise<SupabaseDailyExpense> {
  if (callerRole !== 'ADMIN' && callerRole !== 'MANAGER') {
    throw new Error('Only Admin or Operations Manager can record daily expenses.');
  }

  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) {
    throw new Error('Expense amount must be a positive number.');
  }

  const description = String(input.description || '').trim();
  if (!description || description.length > 500) {
    throw new Error('Please enter a valid expense description (max 500 chars).');
  }

  const expenseDate = /^\d{4}-\d{2}-\d{2}$/.test(String(input.expense_date || '').trim())
    ? String(input.expense_date).trim()
    : getTodayPktDateKey();

  const created = await createExpenseViaApi({
    expense_date: expenseDate,
    category: normalizeDailyExpenseCategory(input.category),
    expense_category: mapCategoryToExpenseBucket(input.category),
    title: description,
    description,
    amount: Math.round(amount * 100) / 100,
    paid_by: String(input.paid_by || 'Office Cashier').trim().slice(0, 140),
    vendor_or_payee: String(input.paid_by || 'Office Cashier').trim().slice(0, 140),
    payment_method: input.payment_method,
    recorded_by: String(input.recorded_by || 'Master Admin').trim().slice(0, 120),
    notes: input.notes,
  });

  if (!created.expense) {
    throw new Error('Expense saved under Commission Payouts rather than Operational Expenses.');
  }

  return mapUnifiedIspExpenseToDailyRow(created.expense);
}

export async function updateDailyExpense(
  id: string,
  updates: Partial<CreateDailyExpenseInput>,
  callerRole: SystemRole
): Promise<SupabaseDailyExpense> {
  if (callerRole !== 'ADMIN' && callerRole !== 'MANAGER') {
    throw new Error('Only Admin or Operations Manager can edit expenses.');
  }
  if (!id || typeof id !== 'string') {
    throw new Error('Valid expense ID is required.');
  }

  const updated = await updateExpenseViaApi(id, {
    expense_date: updates.expense_date,
    category: updates.category ? normalizeDailyExpenseCategory(updates.category) : undefined,
    expense_category: updates.category ? mapCategoryToExpenseBucket(updates.category) : undefined,
    title: updates.description,
    description: updates.description,
    amount: updates.amount,
    paid_by: updates.paid_by,
    vendor_or_payee: updates.paid_by,
    payment_method: updates.payment_method,
    notes: updates.notes,
  });

  return mapUnifiedIspExpenseToDailyRow(updated);
}

export async function deleteDailyExpense(
  id: string,
  callerRole: SystemRole
): Promise<void> {
  if (callerRole !== 'ADMIN' && callerRole !== 'MANAGER') {
    throw new Error('Only Admin or Operations Manager can delete expenses.');
  }
  if (!id || typeof id !== 'string') {
    throw new Error('Valid expense ID is required.');
  }

  await deleteExpenseViaApi(id);
}

/**
 * Computes the Daily Cash, Expense & Collection Report summary using the EXACT same
 * Single Source of Truth formulas & PKT filtering as the ISP Profit & Expense Ledger:
 * - Gross Collections = verified paid amounts in period
 * - Total Operational Expenses = sum of `isp_expenses` in period
 * - Total Commissions = sum of `isp_commission_payouts` in period
 * - Net Cash-in-Hand = Gross Collections - Total Operational Expenses - Total Commissions
 */
export function computeDailyCashReportSummary(params: {
  invoices: SupabaseInvoice[];
  paymentTransactions: SupabasePaymentTransaction[];
  ispExpenses?: SupabaseIspExpense[];
  dailyExpenses?: SupabaseDailyExpense[];
  commissionPayouts?: SupabaseIspCommissionPayout[];
  salaryTransactions?: SupabaseAgentCashTransaction[];
  filter: DailyReportFilterState;
}): DailyCashReportSummary {
  const {
    invoices,
    paymentTransactions,
    ispExpenses,
    dailyExpenses = [],
    commissionPayouts = [],
    salaryTransactions = [],
    filter,
  } = params;

  const sourceExpenses: SupabaseIspExpense[] =
    ispExpenses && ispExpenses.length > 0
      ? ispExpenses
      : dailyExpenses.map((d) => ({
          id: d.id,
          expense_date: d.expense_date,
          category: d.category,
          expense_category: d.expense_category || mapCategoryToExpenseBucket(d.category),
          title: d.description,
          vendor_or_payee: d.paid_by,
          amount: d.amount,
          payment_method: d.payment_method,
          recorded_by: d.recorded_by,
          notes: d.notes || null,
          created_at: d.created_at,
        }));

  const canonical = computeUnifiedFinancialSummary({
    invoices,
    paymentTransactions,
    expenses: sourceExpenses,
    commissionPayouts,
    salaryTransactions,
    filter,
  });

  const filteredExpenses = canonical.filteredOperationalExpenses.map(mapUnifiedIspExpenseToDailyRow);

  const catMap = new Map<string, { amount: number; count: number }>();
  for (const exp of filteredExpenses) {
    const cat = exp.category || 'Other';
    const cur = catMap.get(cat) || { amount: 0, count: 0 };
    cur.amount += Number(exp.amount) || 0;
    cur.count += 1;
    catMap.set(cat, cur);
  }

  const expensesByCategory = Array.from(catMap.entries())
    .map(([category, vals]) => ({
      category,
      amount: Math.round(vals.amount * 100) / 100,
      count: vals.count,
      pct:
        canonical.totalOperationalExpenses > 0
          ? Math.round((vals.amount / canonical.totalOperationalExpenses) * 1000) / 10
          : 0,
    }))
    .sort((a, b) => b.amount - a.amount);

  return {
    totalCollections: canonical.grossCollections,
    totalExpenses: canonical.totalOperationalExpenses,
    totalCommissions: canonical.totalCommissions,
    totalOutgoing: canonical.totalOutgoing,
    netCashInHand: canonical.netCashInHand,
    pendingDues: canonical.pendingDues,
    collectionsCount: canonical.collectionsCount,
    expensesCount: canonical.expensesCount,
    commissionsCount: canonical.commissionsCount,
    filteredCollections: canonical.filteredCollections,
    filteredExpenses,
    filteredCommissions: canonical.filteredCommissions,
    dailySeries: canonical.series.map((b) => ({
      dateKey: b.dateKey,
      label: b.label,
      collections: b.collections,
      operationalExpenses: b.operationalExpenses,
      commissions: b.commissions,
      expenses: b.expenses,
      netProfit: b.netProfit,
    })),
    expensesByCategory,
  };
}
