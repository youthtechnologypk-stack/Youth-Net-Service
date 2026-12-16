import type {
  IspExpenseCategory,
  IspExpensePaymentMethod,
  SupabaseAgentCashTransaction,
  SupabaseInvoice,
  SupabaseIspCommissionPayout,
  SupabaseIspExpense,
  SupabasePaymentTransaction,
} from '../services/supabaseClient.ts';
import {
  DateFilterState,
  formatPktMonthLabel,
  getCurrentPktMonthKey,
  getCurrentPktYearKey,
  getTodayPktDateKey,
  matchesDateFilter,
  toPktDateKey,
  toPktMonthKey,
} from './dateFilter.ts';

export const UNIFIED_EXPENSES_LEDGER_SQL = `-- Unified Youth Net Service PostgreSQL Expense & Commission Ledger Schema
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS public.isp_expenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL DEFAULT 'youth-net',
  expense_date DATE NOT NULL DEFAULT CURRENT_DATE,
  category TEXT NOT NULL DEFAULT 'Operational',
  expense_category TEXT NOT NULL DEFAULT 'OTHER',
  title TEXT NOT NULL,
  vendor_or_payee TEXT NULL,
  amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  payment_method TEXT NOT NULL DEFAULT 'CASH',
  recorded_by TEXT NOT NULL DEFAULT 'Master Admin',
  notes TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.isp_commission_payouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL DEFAULT 'youth-net',
  agent_name TEXT NOT NULL,
  agent_username TEXT NULL,
  amount NUMERIC(12, 2) NOT NULL CHECK (amount >= 0),
  status TEXT NOT NULL DEFAULT 'PAID',
  payout_date DATE NOT NULL DEFAULT CURRENT_DATE,
  notes TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_isp_expenses_tenant_date
  ON public.isp_expenses (tenant_id, expense_date DESC);
CREATE INDEX IF NOT EXISTS idx_isp_commission_payouts_tenant_date
  ON public.isp_commission_payouts (tenant_id, payout_date DESC);

ALTER TABLE public.isp_expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.isp_commission_payouts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow portal access to isp_expenses" ON public.isp_expenses;
CREATE POLICY "Allow portal access to isp_expenses"
  ON public.isp_expenses FOR ALL USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Allow portal access to isp_commission_payouts" ON public.isp_commission_payouts;
CREATE POLICY "Allow portal access to isp_commission_payouts"
  ON public.isp_commission_payouts FOR ALL USING (true) WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.isp_expenses TO anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.isp_commission_payouts TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';`;

export function roundMoney2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Normalizes any payment method label to the strict PostgreSQL check constraint
 * values allowed on `payment_transactions.payment_mode` ('CASH' | 'ONLINE').
 */
export function normalizePaymentTransactionMode(method?: string | null): 'CASH' | 'ONLINE' {
  const s = String(method || '').trim().toLowerCase();
  if (!s || s === 'cash' || /cash|handover|counter|office|manual|cod|desk/.test(s)) {
    return 'CASH';
  }
  return 'ONLINE';
}

export function encodeVendorTagInNotes(vendor?: string | null, notes?: string | null): string | null {
  const cleanVendor = String(vendor || '').trim();
  const cleanNotes = String(notes || '').trim();
  if (cleanVendor && cleanNotes) {
    if (/^\[Vendor:/i.test(cleanNotes)) return cleanNotes;
    return `[Vendor: ${cleanVendor}] ${cleanNotes}`;
  }
  if (cleanVendor) return `[Vendor: ${cleanVendor}]`;
  return cleanNotes || null;
}

export function extractVendorAndNotes(rawNotes?: string | null, explicitVendor?: string | null): {
  vendor: string;
  cleanNotes: string;
} {
  const text = String(rawNotes || '').trim();
  const explicit = String(explicitVendor || '').trim();
  if (!text) return { vendor: explicit, cleanNotes: '' };
  const match = text.match(/^\[Vendor:\s*([^\]]+)\]\s*(.*)$/is);
  if (match) {
    return {
      vendor: explicit || match[1].trim(),
      cleanNotes: (match[2] || '').trim(),
    };
  }
  return { vendor: explicit, cleanNotes: text };
}

export function mapCategoryToExpenseBucket(rawCategory?: string | null): IspExpenseCategory {
  const clean = String(rawCategory || '').trim().toUpperCase();
  if (
    clean === 'UPSTREAM_BANDWIDTH' ||
    clean === 'FIBER_HARDWARE' ||
    clean === 'POWER_SOLAR_UPS' ||
    clean === 'FIELD_MAINTENANCE' ||
    clean === 'OFFICE_RENT_UTILS' ||
    clean === 'AGENT_COMMISSION' ||
    clean === 'OTHER'
  ) {
    return clean as IspExpenseCategory;
  }

  const lower = String(rawCategory || '').trim().toLowerCase();
  if (lower.includes('bandwidth') || lower.includes('upstream') || lower.includes('cir') || lower.includes('multinet') || lower.includes('transworld')) {
    return 'UPSTREAM_BANDWIDTH';
  }
  if (lower.includes('fiber') || lower.includes('splic') || lower.includes('hardware') || lower.includes('onu') || lower.includes('splitter') || lower.includes('cable')) {
    return 'FIBER_HARDWARE';
  }
  if (lower.includes('solar') || lower.includes('ups') || lower.includes('battery') || lower.includes('electricity') || lower.includes('power')) {
    return 'POWER_SOLAR_UPS';
  }
  if (lower.includes('office') || lower.includes('rent') || lower.includes('util')) {
    return 'OFFICE_RENT_UTILS';
  }
  if (lower.includes('fuel') || lower.includes('patrol') || lower.includes('bike') || lower.includes('tea') || lower.includes('food') || lower.includes('advance') || lower.includes('field') || lower.includes('maint')) {
    return 'FIELD_MAINTENANCE';
  }
  if (lower.includes('commission')) {
    return 'AGENT_COMMISSION';
  }
  return 'OTHER';
}

export function mapExpenseBucketToDisplayCategory(
  bucketOrRaw?: string | null,
  explicitCategory?: string | null
): string {
  const cat = String(explicitCategory || '').trim();
  if (cat && cat.toLowerCase() !== 'operational') {
    return cat;
  }
  const bucket = mapCategoryToExpenseBucket(bucketOrRaw);
  switch (bucket) {
    case 'UPSTREAM_BANDWIDTH':
      return 'Bandwidth / Upstream Bill';
    case 'FIBER_HARDWARE':
      return 'Fiber & Hardware';
    case 'POWER_SOLAR_UPS':
      return 'Solar & Power / Electricity';
    case 'FIELD_MAINTENANCE':
      return 'Field Maintenance & Fuel';
    case 'OFFICE_RENT_UTILS':
      return 'Office Rent & Utilities';
    case 'AGENT_COMMISSION':
      return 'Agent Commissions';
    default:
      return cat || 'Other Operational Expense';
  }
}

export function normalizePaymentMethodCode(raw?: string | null): IspExpensePaymentMethod {
  const clean = String(raw || '').trim().toUpperCase();
  if (clean === 'BANK_TRANSFER' || clean.includes('BANK') || clean.includes('IBFT')) {
    return 'BANK_TRANSFER';
  }
  if (
    clean === 'JAZZCASH_EASYPAISA' ||
    clean.includes('JAZZ') ||
    clean.includes('EASY') ||
    clean.includes('WALLET')
  ) {
    return 'JAZZCASH_EASYPAISA';
  }
  return 'CASH';
}

export function normalizeExpenseRow(row: Record<string, any>): SupabaseIspExpense & {
  vendor: string;
  cleanNotes: string;
  displayCategory: string;
} {
  const bucket = mapCategoryToExpenseBucket(row.expense_category || row.category);
  const { vendor, cleanNotes } = extractVendorAndNotes(
    row.notes,
    row.vendor_or_payee || row.paid_by
  );
  const expenseDate =
    toPktDateKey(row.expense_date || row.created_at) || getTodayPktDateKey();
  const displayCategory = mapExpenseBucketToDisplayCategory(bucket, row.category);

  return {
    id: String(row.id || ''),
    tenant_id: row.tenant_id || 'youth-net',
    expense_category: bucket,
    category: displayCategory,
    displayCategory,
    title: String(row.title || row.description || '').trim(),
    vendor_or_payee: vendor || null,
    vendor: vendor || 'Office Cashier',
    amount: roundMoney2(Number(row.amount) || 0),
    payment_method: normalizePaymentMethodCode(row.payment_method),
    expense_date: expenseDate,
    notes: row.notes || null,
    cleanNotes,
    recorded_by: String(row.recorded_by || 'Master Admin').trim(),
    created_at: row.created_at || `${expenseDate}T00:00:00.000Z`,
  };
}

export function normalizeCommissionPayoutRow(
  row: Record<string, any>
): SupabaseIspCommissionPayout {
  const payoutDate =
    toPktDateKey(row.payout_date || row.paid_at || row.created_at) || getTodayPktDateKey();
  return {
    id: String(row.id || ''),
    tenant_id: row.tenant_id || 'youth-net',
    agent_name: String(row.agent_name || 'Field Agent').trim(),
    agent_username: row.agent_username ? String(row.agent_username).trim() : null,
    amount: roundMoney2(Number(row.amount ?? row.commission_amount) || 0),
    status: String(row.status || 'PAID').trim().toUpperCase(),
    payout_date: payoutDate,
    notes: row.notes ? String(row.notes) : null,
    created_at: row.created_at || `${payoutDate}T00:00:00.000Z`,
  };
}

export interface UnifiedCollectionLineItem {
  id: string;
  invoiceId?: string | null;
  txId?: string | null;
  isResidualInvoice?: boolean;
  date: string;
  timestamp: string;
  invoiceNo: string;
  subscriberUsername: string;
  collectedBy: string;
  paymentMethod: string;
  amount: number;
  notes: string;
}

export interface UnifiedSeriesBucket {
  dateKey: string;
  sortKey: string;
  label: string;
  collections: number;
  operationalExpenses: number;
  commissions: number;
  expenses: number; // total outgoing (operationalExpenses + commissions)
  netProfit: number;
}

export interface UnifiedFinancialSummary {
  grossCollections: number;
  totalOperationalExpenses: number;
  totalCommissions: number;
  totalOutgoing: number;
  netCashInHand: number;
  netSubscriptionProfit: number;
  pendingDues: number;
  marginPct: number;
  collectionsCount: number;
  expensesCount: number;
  commissionsCount: number;
  filteredCollections: UnifiedCollectionLineItem[];
  filteredOperationalExpenses: Array<
    SupabaseIspExpense & { vendor: string; cleanNotes: string; displayCategory: string }
  >;
  filteredCommissions: SupabaseIspCommissionPayout[];
  series: UnifiedSeriesBucket[];
}

function formatSeriesLabel(sortKey: string, isMonthly: boolean): string {
  if (isMonthly) {
    return formatPktMonthLabel(sortKey);
  }
  const match = String(sortKey).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return sortKey;
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 7, 0, 0));
  return d.toLocaleDateString('en-GB', {
    timeZone: 'Asia/Karachi',
    day: '2-digit',
    month: 'short',
  });
}

/**
 * Single Source of Truth financial calculator shared across:
 * - Backend GET /api/ledger
 * - Daily Cash, Expense & Collection Report
 * - ISP Profit & Expense Ledger
 * - NOC Analytics / Overview
 *
 * Formulas (all dates evaluated in Asia/Karachi PKT):
 * - Gross Collections = verified paid amounts in period (payment_transactions + residual invoices.paid_amount)
 * - Total Operational Expenses = sum of operational isp_expenses in period
 * - Total Commissions = sum of isp_commission_payouts in period (PAID)
 * - Net Cash-in-Hand / Net Subscription Profit = Gross Collections - Total Operational Expenses - Total Commissions
 */
export function computeUnifiedFinancialSummary(params: {
  invoices: SupabaseInvoice[];
  paymentTransactions: SupabasePaymentTransaction[];
  expenses: SupabaseIspExpense[];
  commissionPayouts: SupabaseIspCommissionPayout[];
  salaryTransactions?: SupabaseAgentCashTransaction[];
  filter: DateFilterState;
}): UnifiedFinancialSummary {
  const {
    invoices = [],
    paymentTransactions = [],
    expenses = [],
    commissionPayouts = [],
    salaryTransactions = [],
    filter,
  } = params;

  const invoiceMap = new Map<string, SupabaseInvoice>();
  for (const inv of invoices) {
    if (inv?.id) invoiceMap.set(inv.id, inv);
  }

  const groupMonthly = filter.mode === 'all' || filter.mode === 'year';
  const buckets = new Map<
    string,
    { collections: number; operationalExpenses: number; commissions: number }
  >();

  const addBucket = (
    rawDate: string | null | undefined,
    field: 'collections' | 'operationalExpenses' | 'commissions',
    amount: number
  ) => {
    if (!amount || amount <= 0) return;
    const key = groupMonthly ? toPktMonthKey(rawDate) : toPktDateKey(rawDate);
    if (!key) return;
    const cur = buckets.get(key) || {
      collections: 0,
      operationalExpenses: 0,
      commissions: 0,
    };
    cur[field] += amount;
    buckets.set(key, cur);
  };

  // 1. Gross Collections (payment_transactions + residual paid_amount on invoices)
  const allRecordedPaidByInvoiceId: Record<string, number> = {};
  for (const tx of paymentTransactions) {
    const amt = Number(tx.amount_paid) || 0;
    if (amt > 0 && tx.invoice_id) {
      allRecordedPaidByInvoiceId[tx.invoice_id] =
        (allRecordedPaidByInvoiceId[tx.invoice_id] || 0) + amt;
    }
  }

  const filteredCollections: UnifiedCollectionLineItem[] = [];
  for (const tx of paymentTransactions) {
    const amt = Number(tx.amount_paid) || 0;
    if (amt <= 0) continue;
    const linkedInv = tx.invoice_id ? invoiceMap.get(tx.invoice_id) : undefined;
    const rawDate =
      tx.payment_date || linkedInv?.payment_date || linkedInv?.paid_at || tx.created_at;
    if (!matchesDateFilter(rawDate, filter)) continue;

    const dateKey = toPktDateKey(rawDate) || getTodayPktDateKey();
    const rounded = roundMoney2(amt);

    filteredCollections.push({
      id: tx.id || `tx-${tx.invoice_id}-${dateKey}-${rounded}`,
      invoiceId: tx.invoice_id || linkedInv?.id || null,
      txId: tx.id || null,
      isResidualInvoice: false,
      date: dateKey,
      timestamp: rawDate || dateKey,
      invoiceNo: linkedInv?.invoice_no || 'DIRECT',
      subscriberUsername:
        tx.subscriber_username || linkedInv?.subscriber_username || 'Subscriber',
      collectedBy: tx.collected_by_name || 'Cashier / Admin',
      paymentMethod: tx.payment_method || tx.payment_mode || 'Cash',
      amount: rounded,
      notes: tx.notes || '',
    });

    addBucket(dateKey, 'collections', rounded);
  }

  let pendingDues = 0;
  for (const inv of invoices) {
    const totalAmt = Number(inv.amount) || 0;
    const statusUpper = String(inv.status || '').toUpperCase();
    const paidAmt = Number(inv.paid_amount) || (statusUpper === 'PAID' ? totalAmt : 0);

    if (statusUpper !== 'PAID') {
      const remaining = Math.max(0, totalAmt - paidAmt);
      if (remaining > 0 && matchesDateFilter(inv.due_date || inv.created_at, filter)) {
        pendingDues += remaining;
      }
    }

    const alreadyRecorded = allRecordedPaidByInvoiceId[inv.id] || 0;
    const residualPaid = Math.max(0, paidAmt - alreadyRecorded);
    if (residualPaid > 0) {
      const effectiveDate = inv.payment_date || inv.paid_at || inv.created_at || inv.due_date;
      if (matchesDateFilter(effectiveDate, filter)) {
        const dateKey = toPktDateKey(effectiveDate) || getTodayPktDateKey();
        const rounded = roundMoney2(residualPaid);
        filteredCollections.push({
          id: `inv-paid-${inv.id}`,
          invoiceId: inv.id,
          txId: null,
          isResidualInvoice: true,
          date: dateKey,
          timestamp: effectiveDate || dateKey,
          invoiceNo: inv.invoice_no || 'INV',
          subscriberUsername: inv.subscriber_username || 'Subscriber',
          collectedBy: inv.assigned_agent_name || 'Office Cashier',
          paymentMethod: 'Cash / Verified',
          amount: rounded,
          notes: inv.notes || 'Invoice marked PAID',
        });
        addBucket(dateKey, 'collections', rounded);
      }
    }
  }

  filteredCollections.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  // 2. Operational Expenses (`isp_expenses`, strictly excluding legacy `AGENT_COMMISSION` rows)
  const normalizedAllExpenses = expenses.map(normalizeExpenseRow);
  const filteredOperationalExpenses = normalizedAllExpenses
    .filter((exp) => {
      const bucket = String(exp.expense_category || '').toUpperCase();
      if (bucket === 'AGENT_COMMISSION') return false;
      return matchesDateFilter(exp.expense_date || exp.created_at, filter);
    })
    .sort((a, b) => {
      const cmp = (b.expense_date || '').localeCompare(a.expense_date || '');
      if (cmp !== 0) return cmp;
      return (b.created_at || '').localeCompare(a.created_at || '');
    });

  for (const exp of filteredOperationalExpenses) {
    addBucket(exp.expense_date || exp.created_at, 'operationalExpenses', exp.amount);
  }

  // 3. Commissions & Payouts (`isp_commission_payouts` + non-duplicated fallback for legacy rows)
  const normalizedPayouts = commissionPayouts.map(normalizeCommissionPayoutRow);
  const trackedExpenseIds = new Set<string>();
  const trackedSalaryIds = new Set<string>();
  for (const p of normalizedPayouts) {
    const noteStr = String(p.notes || '');
    const expMatch = noteStr.match(/\[legacy_exp_id:([^\]]+)\]/i);
    if (expMatch) trackedExpenseIds.add(expMatch[1].trim());
    const salMatch = noteStr.match(/\[sal_tx_id:([^\]]+)\]/i);
    if (salMatch) trackedSalaryIds.add(salMatch[1].trim());
  }

  const combinedCommissions: SupabaseIspCommissionPayout[] = [...normalizedPayouts];

  // Fallback for any legacy AGENT_COMMISSION rows in isp_expenses not yet in isp_commission_payouts
  for (const exp of normalizedAllExpenses) {
    if (String(exp.expense_category || '').toUpperCase() !== 'AGENT_COMMISSION') continue;
    if (exp.id && trackedExpenseIds.has(exp.id)) continue;
    const { vendor, cleanNotes } = extractVendorAndNotes(exp.notes, exp.vendor_or_payee);
    combinedCommissions.push({
      id: `exp-comm-${exp.id}`,
      tenant_id: exp.tenant_id || 'youth-net',
      agent_name: vendor || 'Field Agent',
      agent_username: null,
      amount: exp.amount,
      status: 'PAID',
      payout_date: exp.expense_date,
      notes: cleanNotes ? `${exp.title} — ${cleanNotes}` : exp.title,
      created_at: exp.created_at,
    });
  }

  // Fallback for any historical SALARY_PAYOUT rows not yet mirrored in isp_commission_payouts
  for (const sal of salaryTransactions) {
    if (String(sal.transaction_type || '').toUpperCase() !== 'SALARY_PAYOUT') continue;
    if (sal.id && trackedSalaryIds.has(String(sal.id))) continue;
    const amt = roundMoney2(Number(sal.amount) || 0);
    if (amt <= 0) continue;
    const payoutDate = toPktDateKey(sal.created_at) || getTodayPktDateKey();
    combinedCommissions.push({
      id: `sal-comm-${sal.id || payoutDate}`,
      tenant_id: 'youth-net',
      agent_name: sal.agent_name || sal.agent_username || 'Staff Member',
      agent_username: sal.agent_username || null,
      amount: amt,
      status: 'PAID',
      payout_date: payoutDate,
      notes: sal.notes ? `Salary Payout — ${sal.notes}` : 'Salary Payout',
      created_at: sal.created_at,
    });
  }

  const filteredCommissions = combinedCommissions
    .filter((p) => {
      const st = String(p.status || 'PAID').toUpperCase();
      if (st === 'UNPAID' || st === 'CANCELLED' || st === 'VOID') return false;
      return matchesDateFilter(p.payout_date || p.created_at, filter);
    })
    .sort((a, b) => {
      const cmp = (b.payout_date || '').localeCompare(a.payout_date || '');
      if (cmp !== 0) return cmp;
      return (b.created_at || '').localeCompare(a.created_at || '');
    });

  for (const comm of filteredCommissions) {
    addBucket(comm.payout_date || comm.created_at, 'commissions', comm.amount);
  }

  const grossCollections = roundMoney2(
    filteredCollections.reduce((s, c) => s + (Number(c.amount) || 0), 0)
  );
  const totalOperationalExpenses = roundMoney2(
    filteredOperationalExpenses.reduce((s, e) => s + (Number(e.amount) || 0), 0)
  );
  const totalCommissions = roundMoney2(
    filteredCommissions.reduce((s, c) => s + (Number(c.amount) || 0), 0)
  );
  const totalOutgoing = roundMoney2(totalOperationalExpenses + totalCommissions);
  const netCashInHand = roundMoney2(grossCollections - totalOperationalExpenses - totalCommissions);
  const marginPct =
    grossCollections > 0
      ? (netCashInHand / grossCollections) * 100
      : netCashInHand < 0
      ? -100
      : 0;

  const series: UnifiedSeriesBucket[] = Array.from(buckets.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, vals]) => {
      const collections = roundMoney2(vals.collections);
      const operationalExpenses = roundMoney2(vals.operationalExpenses);
      const commissions = roundMoney2(vals.commissions);
      const expensesTotal = roundMoney2(operationalExpenses + commissions);
      return {
        dateKey: key,
        sortKey: key,
        label: formatSeriesLabel(key, groupMonthly),
        collections,
        operationalExpenses,
        commissions,
        expenses: expensesTotal,
        netProfit: roundMoney2(collections - expensesTotal),
      };
    });

  return {
    grossCollections,
    totalOperationalExpenses,
    totalCommissions,
    totalOutgoing,
    netCashInHand,
    netSubscriptionProfit: netCashInHand,
    pendingDues: roundMoney2(pendingDues),
    marginPct,
    collectionsCount: filteredCollections.length,
    expensesCount: filteredOperationalExpenses.length,
    commissionsCount: filteredCommissions.length,
    filteredCollections,
    filteredOperationalExpenses,
    filteredCommissions,
    series,
  };
}

export function getDefaultPktFilter(mode: DateFilterState['mode'] = 'day'): DateFilterState {
  const today = getTodayPktDateKey();
  const month = getCurrentPktMonthKey();
  const year = getCurrentPktYearKey();
  return {
    mode,
    day: today,
    month,
    year,
    startDate: `${month}-01`,
    endDate: today,
  };
}
