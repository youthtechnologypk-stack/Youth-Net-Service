import {
  IspExpenseCategory,
  IspExpensePaymentMethod,
  SupabaseAgentCashTransaction,
  SupabaseInventoryItem,
  SupabaseInventorySale,
  SupabaseInvoice,
  SupabaseIspCommissionPayout,
  SupabaseIspExpense,
  SupabasePaymentTransaction,
  SupabasePortalUser,
} from '../services/supabaseClient';
import {
  DateFilterState,
  matchesDateFilter,
} from './dateFilter';
import {
  computeUnifiedFinancialSummary,
  encodeVendorTagInNotes,
  extractVendorAndNotes,
  mapCategoryToExpenseBucket,
  roundMoney2,
} from './ledgerCanonical';

export interface ExpenseCategoryMeta {
  value: IspExpenseCategory;
  label: string;
  shortLabel: string;
  color: string;
}

export const ISP_EXPENSE_CATEGORIES: ExpenseCategoryMeta[] = [
  {
    value: 'UPSTREAM_BANDWIDTH',
    label: 'Upstream Bandwidth Bill (Multinet / CIR)',
    shortLabel: 'Upstream Bandwidth',
    color: '#06b6d4', // cyan-500
  },
  {
    value: 'FIBER_HARDWARE',
    label: 'Fiber Roll, Splitters, ONU & DB Hardware',
    shortLabel: 'Fiber & Hardware',
    color: '#6366f1', // indigo-500
  },
  {
    value: 'POWER_SOLAR_UPS',
    label: 'Solar / Inverter / Battery & Electricity',
    shortLabel: 'Solar & Power',
    color: '#f59e0b', // amber-500
  },
  {
    value: 'FIELD_MAINTENANCE',
    label: 'Field Maintenance, Splicer & Fuel',
    shortLabel: 'Field Maintenance',
    color: '#ec4899', // pink-500
  },
  {
    value: 'OFFICE_RENT_UTILS',
    label: 'NOC Office Rent & Utilities',
    shortLabel: 'Office Rent & Utils',
    color: '#8b5cf6', // violet-500
  },
  {
    value: 'AGENT_COMMISSION',
    label: 'Agent Commissions & Payouts',
    shortLabel: 'Commissions & Payouts',
    color: '#a855f7', // purple-500
  },
  {
    value: 'OTHER',
    label: 'Other Operational Expense',
    shortLabel: 'Other Expense',
    color: '#64748b', // slate-500
  },
];

export const PAYMENT_METHODS: Array<{ value: IspExpensePaymentMethod; label: string }> = [
  { value: 'BANK_TRANSFER', label: 'Bank Transfer' },
  { value: 'CASH', label: 'Cash' },
  { value: 'JAZZCASH_EASYPAISA', label: 'JazzCash / Easypaisa' },
];

export function getExpenseCategoryMeta(category: string): {
  label: string;
  shortLabel: string;
  color: string;
} {
  if (category === 'SALARY_PAYOUT') {
    return {
      label: 'Staff & Field Agent Salaries',
      shortLabel: 'Agent Salaries',
      color: '#10b981',
    };
  }
  const bucket = mapCategoryToExpenseBucket(category);
  const found = ISP_EXPENSE_CATEGORIES.find((c) => c.value === bucket);
  if (found) {
    return {
      label: found.label,
      shortLabel:
        category && category !== bucket && category.toLowerCase() !== 'operational'
          ? category
          : found.shortLabel,
      color: found.color,
    };
  }
  return {
    label: 'Other Operational Expense',
    shortLabel: 'Other Expense',
    color: '#64748b',
  };
}

export function formatPaymentMethodLabel(method?: string | null): string {
  switch ((method || '').toUpperCase()) {
    case 'BANK_TRANSFER':
      return 'Bank Transfer';
    case 'CASH':
      return 'Cash';
    case 'JAZZCASH_EASYPAISA':
      return 'JazzCash / Easypaisa';
    case 'SALARY_PAYOUT':
      return 'Cash / Payroll';
    default:
      return method || 'Cash';
  }
}

export function encodeExpenseNotes(vendor?: string | null, notes?: string | null): string | null {
  return encodeVendorTagInNotes(vendor, notes);
}

export function parseExpenseNotes(rawNotes?: string | null): {
  vendor: string;
  cleanNotes: string;
} {
  return extractVendorAndNotes(rawNotes);
}

export interface ProfitLossPeriodBucket {
  sortKey: string;
  label: string;
  collections: number;
  operationalExpenses: number;
  commissions: number;
  expenses: number;
  netProfit: number;
}

export interface ExpenseDistributionItem {
  key: string;
  label: string;
  amount: number;
  sharePct: number;
  color: string;
}

export interface HardwareCategoryBreakdownItem {
  categoryKey: string;
  label: string;
  color: string;
  salesCount: number;
  qtySold: number;
  revenue: number;
  cogs: number;
  netProfit: number;
}

export interface ProfitLossSummary {
  totalCollections: number;
  paymentTxCount: number;
  upstreamCost: number;
  actualSalaryPayouts: number;
  projectedBaseSalaries: number;
  staffSalaries: number;
  infraMaintenanceCost: number;
  totalOperationalExpenses: number;
  agentCommissionsCost: number;
  totalCommissions: number;
  totalOutgoing: number;
  netProfit: number;
  pendingDues: number;
  marginPct: number;
  // Segmented Hardware & Combined Profit Metrics
  hardwareRevenue: number;
  hardwareCogs: number;
  hardwareNetProfit: number;
  hardwareMarginPct: number;
  hardwareSalesCount: number;
  hardwareCategoryBreakdown: HardwareCategoryBreakdownItem[];
  combinedGrossRevenue: number;
  combinedNetProfit: number;
  combinedMarginPct: number;
  filteredExpenses: SupabaseIspExpense[];
  filteredCommissions: SupabaseIspCommissionPayout[];
  filteredSalaries: SupabaseAgentCashTransaction[];
  filteredHardwareSales: SupabaseInventorySale[];
  periodSeries: ProfitLossPeriodBucket[];
  distribution: ExpenseDistributionItem[];
}

export function computeProfitLossSummary(params: {
  invoices: SupabaseInvoice[];
  paymentTransactions: SupabasePaymentTransaction[];
  expenses: SupabaseIspExpense[];
  commissionPayouts?: SupabaseIspCommissionPayout[];
  salaryTransactions: SupabaseAgentCashTransaction[];
  staffUsers?: SupabasePortalUser[];
  inventorySales?: SupabaseInventorySale[];
  inventoryItems?: SupabaseInventoryItem[];
  filter: DateFilterState;
  includeProjectedBaseSalaries?: boolean;
}): ProfitLossSummary {
  const {
    invoices,
    paymentTransactions,
    expenses,
    commissionPayouts = [],
    salaryTransactions = [],
    staffUsers = [],
    inventorySales = [],
    inventoryItems = [],
    filter,
    includeProjectedBaseSalaries = false,
  } = params;

  const canonical = computeUnifiedFinancialSummary({
    invoices,
    paymentTransactions,
    expenses,
    commissionPayouts,
    salaryTransactions,
    filter,
  });

  let upstreamCost = 0;
  let infraMaintenanceCost = 0;
  const categoryTotals: Record<string, number> = {
    UPSTREAM_BANDWIDTH: 0,
    AGENT_COMMISSION: canonical.totalCommissions,
    FIBER_HARDWARE: 0,
    POWER_SOLAR_UPS: 0,
    FIELD_MAINTENANCE: 0,
    OFFICE_RENT_UTILS: 0,
    OTHER: 0,
  };

  for (const exp of canonical.filteredOperationalExpenses) {
    const amt = Number(exp.amount) || 0;
    if (amt <= 0) continue;
    const cat = mapCategoryToExpenseBucket(exp.expense_category || exp.category);
    if (cat === 'UPSTREAM_BANDWIDTH') {
      upstreamCost += amt;
    } else {
      infraMaintenanceCost += amt;
    }
    if (categoryTotals[cat] !== undefined) {
      categoryTotals[cat] += amt;
    } else {
      categoryTotals.OTHER += amt;
    }
  }

  const filteredSalaries = (salaryTransactions || []).filter(
    (tx) =>
      (tx.transaction_type || '').toUpperCase() === 'SALARY_PAYOUT' &&
      matchesDateFilter(tx.created_at, filter)
  );
  const actualSalaryPayouts = roundMoney2(
    filteredSalaries.reduce((sum, s) => sum + (Number(s.amount) || 0), 0)
  );

  const eligibleStaff = (staffUsers || []).filter(
    (u) => u.role === 'AGENT' || u.role === 'MANAGER'
  );
  const projectedBaseSalaries = roundMoney2(
    eligibleStaff.reduce((sum, u) => sum + (Number(u.base_salary) || 0), 0)
  );

  const projectedDelta = includeProjectedBaseSalaries
    ? Math.max(0, projectedBaseSalaries - actualSalaryPayouts)
    : 0;
  const staffSalaries = actualSalaryPayouts;
  const totalCommissions = roundMoney2(canonical.totalCommissions + projectedDelta);
  categoryTotals.AGENT_COMMISSION = totalCommissions;

  const totalCollections = canonical.grossCollections;
  const paymentTxCount = canonical.collectionsCount;
  const totalOperationalExpenses = canonical.totalOperationalExpenses;
  const agentCommissionsCost = totalCommissions;
  const totalOutgoing = roundMoney2(totalOperationalExpenses + totalCommissions);
  const netProfit = roundMoney2(totalCollections - totalOperationalExpenses - totalCommissions);
  const marginPct =
    totalCollections > 0
      ? (netProfit / totalCollections) * 100
      : netProfit < 0
      ? -100
      : 0;

  // Segmented Hardware & Accessories Sales Profit (Independent of Subscription MRR)
  const itemCategoryById = new Map<string, string>();
  for (const it of inventoryItems || []) {
    if (it?.id) {
      itemCategoryById.set(it.id, (it.category || 'ACCESSORY').toUpperCase());
    }
  }

  const inferHardwareCategory = (sale: SupabaseInventorySale): string => {
    if (sale.item_id && itemCategoryById.has(sale.item_id)) {
      return itemCategoryById.get(sale.item_id)!;
    }
    const nm = (sale.item_name || '').toLowerCase();
    if (nm.includes('router') || nm.includes('ont') || nm.includes('onu') || nm.includes('tenda') || nm.includes('tplink')) {
      return 'ROUTER_ONT';
    }
    if (nm.includes('patch')) return 'PATCH_CORD';
    if (nm.includes('fdb') || nm.includes('splitter') || nm.includes('fosc') || nm.includes('fat')) {
      return 'FDB_SPLITTER';
    }
    if (nm.includes('cat6') || nm.includes('cat-6') || nm.includes('ethernet') || nm.includes('rj45')) {
      return 'CAT6_CABLE';
    }
    if (nm.includes('fiber') || nm.includes('drop') || nm.includes('wire')) return 'FIBER_CABLE';
    return 'ACCESSORY';
  };

  const HARDWARE_CAT_META: Record<string, { label: string; color: string }> = {
    ROUTER_ONT: { label: 'Routers / ONTs', color: '#06b6d4' },
    PATCH_CORD: { label: 'Fiber Patch Cords', color: '#8b5cf6' },
    FDB_SPLITTER: { label: 'FDB Boxes & Splitters', color: '#10b981' },
    CAT6_CABLE: { label: 'Cat6 Cable', color: '#f59e0b' },
    FIBER_CABLE: { label: 'Fiber Drop Cable', color: '#3b82f6' },
    ACCESSORY: { label: 'Accessories & Connectors', color: '#ec4899' },
  };

  const filteredHardwareSales = (inventorySales || []).filter((sale) =>
    matchesDateFilter(sale.sale_date, filter)
  );

  let hardwareRevenue = 0;
  let hardwareCogs = 0;
  let hardwareNetProfit = 0;
  const hwCatMap = new Map<string, HardwareCategoryBreakdownItem>();

  for (const key of Object.keys(HARDWARE_CAT_META)) {
    hwCatMap.set(key, {
      categoryKey: key,
      label: HARDWARE_CAT_META[key].label,
      color: HARDWARE_CAT_META[key].color,
      salesCount: 0,
      qtySold: 0,
      revenue: 0,
      cogs: 0,
      netProfit: 0,
    });
  }

  for (const sale of filteredHardwareSales) {
    const qty = Number(sale.qty) || 0;
    const rev = Number(sale.total_sale) || qty * (Number(sale.unit_sale_price) || 0);
    const cogs = qty * (Number(sale.unit_cost_snapshot) || 0);
    const profit =
      sale.net_profit !== undefined && sale.net_profit !== null
        ? Number(sale.net_profit)
        : rev - cogs;

    hardwareRevenue += rev;
    hardwareCogs += cogs;
    hardwareNetProfit += profit;

    const catKey = inferHardwareCategory(sale);
    const existingCat = hwCatMap.get(catKey) || {
      categoryKey: catKey,
      label: catKey.replace(/_/g, ' '),
      color: '#64748b',
      salesCount: 0,
      qtySold: 0,
      revenue: 0,
      cogs: 0,
      netProfit: 0,
    };
    existingCat.salesCount += 1;
    existingCat.qtySold += qty;
    existingCat.revenue += rev;
    existingCat.cogs += cogs;
    existingCat.netProfit += profit;
    hwCatMap.set(catKey, existingCat);
  }

  const hardwareMarginPct =
    hardwareRevenue > 0
      ? (hardwareNetProfit / hardwareRevenue) * 100
      : hardwareNetProfit < 0
      ? -100
      : 0;

  const hardwareCategoryBreakdown = Array.from(hwCatMap.values()).map((c) => ({
    ...c,
    qtySold: Math.round(c.qtySold * 100) / 100,
    revenue: Math.round(c.revenue * 100) / 100,
    cogs: Math.round(c.cogs * 100) / 100,
    netProfit: Math.round(c.netProfit * 100) / 100,
  }));

  const combinedGrossRevenue = totalCollections + hardwareRevenue;
  const combinedNetProfit = netProfit + hardwareNetProfit;
  const combinedMarginPct =
    combinedGrossRevenue > 0
      ? (combinedNetProfit / combinedGrossRevenue) * 100
      : combinedNetProfit < 0
      ? -100
      : 0;

  const periodSeries: ProfitLossPeriodBucket[] = canonical.series.map((b) => ({
    sortKey: b.sortKey,
    label: b.label,
    collections: b.collections,
    operationalExpenses: b.operationalExpenses,
    commissions: b.commissions,
    expenses: b.expenses,
    netProfit: b.netProfit,
  }));

  const distributionOrder = [
    'UPSTREAM_BANDWIDTH',
    'AGENT_COMMISSION',
    'FIBER_HARDWARE',
    'POWER_SOLAR_UPS',
    'FIELD_MAINTENANCE',
    'OFFICE_RENT_UTILS',
    'OTHER',
  ];

  const distribution: ExpenseDistributionItem[] = distributionOrder.map((key) => {
    const meta = getExpenseCategoryMeta(key);
    const amount = roundMoney2(categoryTotals[key] || 0);
    const sharePct = totalOutgoing > 0 ? Math.round((amount / totalOutgoing) * 1000) / 10 : 0;
    return {
      key,
      label: meta.shortLabel,
      amount,
      sharePct,
      color: meta.color,
    };
  });

  return {
    totalCollections,
    paymentTxCount,
    upstreamCost: roundMoney2(upstreamCost),
    actualSalaryPayouts,
    projectedBaseSalaries,
    staffSalaries,
    infraMaintenanceCost: roundMoney2(infraMaintenanceCost),
    totalOperationalExpenses,
    agentCommissionsCost,
    totalCommissions,
    totalOutgoing,
    netProfit,
    pendingDues: canonical.pendingDues,
    marginPct,
    hardwareRevenue: Math.round(hardwareRevenue * 100) / 100,
    hardwareCogs: Math.round(hardwareCogs * 100) / 100,
    hardwareNetProfit: Math.round(hardwareNetProfit * 100) / 100,
    hardwareMarginPct,
    hardwareSalesCount: filteredHardwareSales.length,
    hardwareCategoryBreakdown,
    combinedGrossRevenue: Math.round(combinedGrossRevenue * 100) / 100,
    combinedNetProfit: Math.round(combinedNetProfit * 100) / 100,
    combinedMarginPct,
    filteredExpenses: canonical.filteredOperationalExpenses,
    filteredCommissions: canonical.filteredCommissions,
    filteredSalaries,
    filteredHardwareSales,
    periodSeries,
    distribution,
  };
}
