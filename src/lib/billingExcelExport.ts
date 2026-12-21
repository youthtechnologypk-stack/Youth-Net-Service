import * as XLSX from 'xlsx';
import type {
  SupabaseInvoice,
  SupabasePaymentTransaction,
  SupabasePortalUser,
} from '../services/supabaseClient';
import {
  type DateFilterState,
  describeDateFilter,
  getCurrentPktYearKey,
  getTodayPktDateKey,
  toPktDateKey,
} from './dateFilter';
import { sanitizeSpreadsheetCell } from './settlementLedgerExport';

export type BillingExcelExportMode = 'full' | 'paid' | 'due';

export interface BillingExcelExportParams {
  invoices: SupabaseInvoice[];
  paymentTransactions: SupabasePaymentTransaction[];
  clientByUsername: Record<string, SupabasePortalUser>;
  dateFilter: DateFilterState;
  searchTerm?: string;
  areaFilter?: string;
  agentFilter?: string;
  agentFilterLabel?: string;
  ownerFilterLabel?: string;
  companyName?: string;
  exportedBy?: string;
  mode?: BillingExcelExportMode;
}

export interface BillingExcelExportResult {
  filename: string;
  paidCount: number;
  dueCount: number;
  paidUsersCount: number;
  dueUsersCount: number;
  totalInvoiced: number;
  totalCollected: number;
  totalBalanceDue: number;
}

const MONTH_SHORT_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/**
 * Formats the period slug for `YouthNet_Billing_<Period>_<YYYY-MM-DD>.xlsx`.
 * Examples:
 * - month '2026-12' -> 'Dec2026'
 * - day   '2026-12-20' -> 'Today_2026-12-20' or '2026-12-20'
 * - year  '2026' -> '2026'
 * - range -> '2026-12-01_to_2026-12-20'
 * - all   -> 'AllTime'
 */
export function buildBillingExportPeriodSlug(filter: DateFilterState): string {
  if (filter.mode === 'all') return 'AllTime';
  if (filter.mode === 'month') {
    const match = String(filter.month || '').match(/^(\d{4})-(\d{2})$/);
    if (match) {
      const yr = match[1];
      const moIdx = Number(match[2]) - 1;
      const mon = MONTH_SHORT_NAMES[moIdx] || match[2];
      return `${mon}${yr}`;
    }
    return 'Month';
  }
  if (filter.mode === 'year') {
    const yr = String(filter.year || getCurrentPktYearKey()).trim();
    return /^\d{4}$/.test(yr) ? yr : 'Year';
  }
  if (filter.mode === 'day') {
    const day = String(filter.day || getTodayPktDateKey()).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      return day === getTodayPktDateKey() ? 'Today' : day;
    }
    return 'Day';
  }
  const s = String(filter.startDate || 'Start').trim().replace(/[^0-9A-Za-z-]/g, '');
  const e = String(filter.endDate || 'End').trim().replace(/[^0-9A-Za-z-]/g, '');
  return `${s}_to_${e}`;
}

export function buildBillingExportFilename(
  filter: DateFilterState,
  todayYmd: string = getTodayPktDateKey(),
  mode: BillingExcelExportMode = 'full',
  companyName?: string
): string {
  const rawBrand = String(companyName || 'YouthNet')
    .replace(/service/i, '')
    .replace(/[^A-Za-z0-9]+/g, '')
    .trim();
  const brandSlug = rawBrand && rawBrand.length <= 24 ? rawBrand : 'YouthNet';
  const periodSlug = buildBillingExportPeriodSlug(filter);
  const modeSuffix = mode === 'paid' ? '_PaidUsers' : mode === 'due' ? '_DueUsers' : '';
  return `${brandSlug}_Billing_${periodSlug}${modeSuffix}_${todayYmd}.xlsx`;
}

/**
 * Formats any date / ISO string into a clean `YYYY-MM-DD` string in PKT (`Asia/Karachi`).
 */
export function formatPktYmdCell(raw?: string | null): string {
  if (!raw) return '—';
  const ymd = toPktDateKey(raw);
  return ymd || '—';
}

/**
 * Computes integer days overdue (`>= 0`) comparing `dueDateYmd` against `todayYmd` using UTC midnight math.
 */
export function computeDaysOverduePkt(
  dueDateRaw?: string | null,
  todayYmd: string = getTodayPktDateKey()
): number {
  const dueYmd = toPktDateKey(dueDateRaw);
  if (!dueYmd) return 0;
  const dueParts = dueYmd.split('-').map(Number);
  const todayParts = todayYmd.split('-').map(Number);
  if (dueParts.length !== 3 || todayParts.length !== 3) return 0;
  const dueMs = Date.UTC(dueParts[0], dueParts[1] - 1, dueParts[2]);
  const todayMs = Date.UTC(todayParts[0], todayParts[1] - 1, todayParts[2]);
  const diffDays = Math.floor((todayMs - dueMs) / 86_400_000);
  return diffDays > 0 ? diffDays : 0;
}

/**
 * Formats a phone/WhatsApp string strictly as text preserving leading zeros (e.g. `03001234567`).
 * Prevents Excel from stripping leading zeros or turning numbers into scientific notation.
 */
function normalizePhoneText(raw?: string | null): string {
  if (!raw) return '—';
  const trimmed = String(raw).trim();
  if (!trimmed) return '—';
  return trimmed;
}

/**
 * Forces a specific cell in a SheetJS worksheet to be stored strictly as text (`t: 's'`, `z: '@'`).
 */
function forceTextCell(ws: XLSX.WorkSheet, rowIdx: number, colIdx: number, value: string): void {
  const ref = XLSX.utils.encode_cell({ r: rowIdx, c: colIdx });
  ws[ref] = {
    t: 's',
    v: value,
    z: '@',
  };
}

/**
 * Applies currency integer format `#,##0` to a numeric cell.
 */
function formatNumberCell(
  ws: XLSX.WorkSheet,
  rowIdx: number,
  colIdx: number,
  numFmt: string = '#,##0'
): void {
  const ref = XLSX.utils.encode_cell({ r: rowIdx, c: colIdx });
  const cell = ws[ref];
  if (cell && cell.t === 'n') {
    cell.z = numFmt;
  }
}

/**
 * Computes auto-fit column widths (`!cols`) from cell display lengths so text and numbers never clip into `###`.
 */
function computeAutoFitCols(
  rows: Array<Array<string | number>>,
  minWidths: number[] = [],
  maxWidth: number = 42
): Array<{ wch: number }> {
  let maxCols = 0;
  for (const r of rows) {
    if (r.length > maxCols) maxCols = r.length;
  }
  const cols: Array<{ wch: number }> = [];
  for (let c = 0; c < maxCols; c++) {
    let best = minWidths[c] ?? 10;
    for (const r of rows) {
      const val = r[c];
      if (val === null || val === undefined) continue;
      let len = 0;
      if (typeof val === 'number') {
        len = Math.round(val).toLocaleString('en-US').length + 2;
      } else {
        const str = String(val);
        len = str.length;
      }
      if (len > best) best = len;
    }
    cols.push({ wch: Math.min(maxWidth, best + 3) });
  }
  return cols;
}

function resolvePackageLabel(
  inv: SupabaseInvoice,
  client?: SupabasePortalUser | null
): string {
  return (
    String(inv.package_profile || '').trim() ||
    String(inv.package_name || '').trim() ||
    String(client?.package_profile_name || '').trim() ||
    String(client?.original_package_profile || '').trim() ||
    String(client?.package_name || '').trim() ||
    String(client?.package_speed || '').trim() ||
    '—'
  );
}

/**
 * Builds the 3-sheet Billing & MRR `.xlsx` workbook in memory without triggering download.
 * Useful for both browser export and automated verification tests.
 */
export function buildBillingWorkbook(params: BillingExcelExportParams): {
  wb: XLSX.WorkBook;
  result: BillingExcelExportResult;
} {
  const {
    invoices,
    paymentTransactions,
    clientByUsername,
    dateFilter,
    searchTerm,
    areaFilter,
    agentFilter,
    agentFilterLabel,
    ownerFilterLabel,
    companyName = 'Youth Net Service',
    exportedBy = 'Billing Desk',
    mode = 'full',
  } = params;

  const todayPkt = getTodayPktDateKey();
  const exportTimestampPkt = new Date().toLocaleString('en-GB', {
    timeZone: 'Asia/Karachi',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
  const periodLabel = describeDateFilter(dateFilter);

  // Index payment transactions per invoice_id sorted newest first
  const latestTxByInvoiceId = new Map<string, SupabasePaymentTransaction>();
  const sortedTxs = [...(paymentTransactions || [])].sort((a, b) =>
    String(b.payment_date || b.created_at || '').localeCompare(
      String(a.payment_date || a.created_at || '')
    )
  );
  for (const tx of sortedTxs) {
    if (tx.invoice_id && !latestTxByInvoiceId.has(tx.invoice_id)) {
      latestTxByInvoiceId.set(tx.invoice_id, tx);
    }
  }

  const paidRows: Array<{
    inv: SupabaseInvoice;
    client: SupabasePortalUser | null;
    invoiceAmount: number;
    paidAmount: number;
    latestTx?: SupabasePaymentTransaction;
    phoneText: string;
  }> = [];

  const dueRows: Array<{
    inv: SupabaseInvoice;
    client: SupabasePortalUser | null;
    invoiceAmount: number;
    paidAmount: number;
    balanceDue: number;
    daysOverdue: number;
    statusLabel: string;
    phoneText: string;
  }> = [];

  const paidUsernameSet = new Set<string>();
  const dueUsernameSet = new Set<string>();

  let totalInvoiced = 0;
  let totalCollected = 0;
  let totalBalanceDue = 0;

  for (const inv of invoices || []) {
    const unameKey = String(inv.subscriber_username || '').trim().toLowerCase();
    const client = clientByUsername[unameKey] || null;
    const invoiceAmount = Math.max(0, Number(inv.amount) || 0);
    const rawStatusUpper = String(inv.status || 'DUE').trim().toUpperCase();
    const recordedPaid = Math.max(0, Number(inv.paid_amount) || 0);
    const paidAmount =
      rawStatusUpper === 'PAID' && recordedPaid === 0 && invoiceAmount > 0
        ? invoiceAmount
        : recordedPaid;
    const balanceDue = Math.max(0, invoiceAmount - paidAmount);
    const isPaid = balanceDue === 0 || rawStatusUpper === 'PAID';
    const phoneText = normalizePhoneText(client?.phone);

    totalInvoiced += invoiceAmount;
    totalCollected += paidAmount;
    totalBalanceDue += balanceDue;

    if (isPaid) {
      if (unameKey) paidUsernameSet.add(unameKey);
      paidRows.push({
        inv,
        client,
        invoiceAmount,
        paidAmount,
        latestTx: latestTxByInvoiceId.get(inv.id),
        phoneText,
      });
    } else {
      if (unameKey) dueUsernameSet.add(unameKey);
      const statusLabel = paidAmount > 0 ? 'PARTIAL' : 'DUE';
      const daysOverdue = computeDaysOverduePkt(inv.due_date, todayPkt);
      dueRows.push({
        inv,
        client,
        invoiceAmount,
        paidAmount,
        balanceDue,
        daysOverdue,
        statusLabel,
        phoneText,
      });
    }
  }

  // Sort Paid Users newest paid date first; Due Users oldest due date / highest overdue first
  paidRows.sort((a, b) => {
    const da = formatPktYmdCell(a.inv.payment_date || a.inv.paid_at || a.latestTx?.payment_date || a.inv.due_date);
    const db = formatPktYmdCell(b.inv.payment_date || b.inv.paid_at || b.latestTx?.payment_date || b.inv.due_date);
    return db.localeCompare(da);
  });
  dueRows.sort((a, b) => {
    if (b.daysOverdue !== a.daysOverdue) return b.daysOverdue - a.daysOverdue;
    return String(a.inv.due_date || '').localeCompare(String(b.inv.due_date || ''));
  });

  const collectionRatePct =
    totalInvoiced > 0 ? (totalCollected / totalInvoiced) * 100 : 0;

  const wb = XLSX.utils.book_new();

  // ---------------- TAB 1: SUMMARY ----------------
  if (mode === 'full') {
    const activeFiltersList: string[] = [];
    if (ownerFilterLabel && ownerFilterLabel !== 'All Owners') {
      activeFiltersList.push(`Owner: ${ownerFilterLabel}`);
    }
    if (areaFilter && areaFilter !== 'ALL') {
      activeFiltersList.push(`Area: ${areaFilter}`);
    }
    if (agentFilter && agentFilter !== 'ALL') {
      activeFiltersList.push(`Agent: ${agentFilterLabel || agentFilter}`);
    }
    if (searchTerm && searchTerm.trim()) {
      activeFiltersList.push(`Search: "${searchTerm.trim()}"`);
    }
    const filterNotesText =
      activeFiltersList.length > 0 ? activeFiltersList.join(' | ') : 'None (All scoped records)';

    const summaryAoa: Array<Array<string | number>> = [
      [sanitizeSpreadsheetCell(`${companyName} — Billing & MRR Export Report`)],
      ['Report Metadata', 'Details'],
      ['Active Billing Period (PKT)', sanitizeSpreadsheetCell(periodLabel)],
      ['Active Filters', sanitizeSpreadsheetCell(filterNotesText)],
      ['Export Timestamp (PKT Asia/Karachi)', sanitizeSpreadsheetCell(`${exportTimestampPkt} PKT`)],
      ['Exported By', sanitizeSpreadsheetCell(exportedBy)],
      [],
      ['Billing Summary Metric', 'Value', 'Breakdown / Notes'],
      [
        'Total Invoiced Amount (PKR)',
        Math.round(totalInvoiced * 100) / 100,
        `${invoices.length} invoice(s) in filtered period`,
      ],
      [
        'Total Collected / Paid (PKR)',
        Math.round(totalCollected * 100) / 100,
        `Collection Rate: ${collectionRatePct.toFixed(1)}%`,
      ],
      [
        'Total Outstanding / Due Balance (PKR)',
        Math.round(totalBalanceDue * 100) / 100,
        `${dueRows.length} unpaid / partial invoice(s)`,
      ],
      [],
      ['User & Invoice Counts', 'Count', 'Details'],
      [
        'Paid Users Count (Unique Subscribers)',
        paidUsernameSet.size,
        `${paidRows.length} PAID invoice(s)`,
      ],
      [
        'Due / Unpaid Users Count (Unique Subscribers)',
        dueUsernameSet.size,
        `${dueRows.length} DUE / PARTIAL invoice(s)`,
      ],
      [
        'Total Invoices Exported',
        paidRows.length + dueRows.length,
        `Paid: ${paidRows.length} | Due/Partial: ${dueRows.length}`,
      ],
    ];

    const wsSummary = XLSX.utils.aoa_to_sheet(summaryAoa);
    // Format PKR values on rows 8, 9, 10 (0-indexed) and integer counts on rows 13, 14, 15
    formatNumberCell(wsSummary, 8, 1, '#,##0');
    formatNumberCell(wsSummary, 9, 1, '#,##0');
    formatNumberCell(wsSummary, 10, 1, '#,##0');
    formatNumberCell(wsSummary, 13, 1, '#,##0');
    formatNumberCell(wsSummary, 14, 1, '#,##0');
    formatNumberCell(wsSummary, 15, 1, '#,##0');
    wsSummary['!cols'] = computeAutoFitCols(summaryAoa, [42, 22, 36], 52);
    wsSummary['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 2 } }];
    XLSX.utils.book_append_sheet(wb, wsSummary, 'Summary');
  }

  // ---------------- TAB 2: PAID USERS ----------------
  if (mode === 'full' || mode === 'paid') {
    const paidHeaders = [
      'Sr #',
      'Invoice #',
      'Username / PPPoE',
      'Subscriber Name',
      'Phone / WhatsApp',
      'Area / Coverage',
      'Package',
      'Installation Date',
      'Due Date',
      'Paid Date',
      'Invoice Amount',
      'Paid Amount',
      'Payment Mode',
      'Collected By / Agent',
      'New Expiry / Validity Date',
      'Status (PAID)',
    ];

    const paidAoa: Array<Array<string | number>> = [paidHeaders];
    let sumPaidInvAmt = 0;
    let sumPaidColAmt = 0;

    paidRows.forEach((item, idx) => {
      const { inv, client, invoiceAmount, paidAmount, latestTx, phoneText } = item;
      sumPaidInvAmt += invoiceAmount;
      sumPaidColAmt += paidAmount;

      const paidDateYmd = formatPktYmdCell(
        inv.payment_date || inv.paid_at || latestTx?.payment_date || latestTx?.created_at
      );
      const newExpiryYmd = formatPktYmdCell(
        inv.next_due_date || client?.expiry_date || client?.next_billing_date || inv.due_date
      );
      const paymentMode =
        String(latestTx?.payment_mode || latestTx?.payment_method || '').trim() ||
        'Cash Handover';
      const collectedBy =
        String(latestTx?.collected_by_name || inv.assigned_agent_name || '').trim() ||
        'NOC Billing Desk';

      paidAoa.push([
        idx + 1,
        sanitizeSpreadsheetCell(inv.invoice_no || '—'),
        sanitizeSpreadsheetCell(inv.subscriber_username || '—'),
        sanitizeSpreadsheetCell(client?.full_name || inv.subscriber_username || '—'),
        phoneText,
        sanitizeSpreadsheetCell(client?.area || '—'),
        sanitizeSpreadsheetCell(resolvePackageLabel(inv, client)),
        formatPktYmdCell(client?.installation_date || client?.created_at),
        formatPktYmdCell(inv.due_date),
        paidDateYmd,
        Math.round(invoiceAmount * 100) / 100,
        Math.round(paidAmount * 100) / 100,
        sanitizeSpreadsheetCell(paymentMode),
        sanitizeSpreadsheetCell(collectedBy),
        newExpiryYmd,
        'PAID',
      ]);
    });

    if (paidRows.length === 0) {
      paidAoa.push([
        '',
        '—',
        'No PAID invoices match the active filters',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        0,
        0,
        '',
        '',
        '',
        'PAID',
      ]);
    }

    const totalRowIndex = paidAoa.length;
    paidAoa.push([
      '',
      'TOTAL',
      `${paidRows.length} PAID invoice(s)`,
      `${paidUsernameSet.size} user(s)`,
      '',
      '',
      '',
      '',
      '',
      '',
      Math.round(sumPaidInvAmt * 100) / 100,
      Math.round(sumPaidColAmt * 100) / 100,
      '',
      '',
      '',
      '',
    ]);

    const wsPaid = XLSX.utils.aoa_to_sheet(paidAoa);
    // Preserve leading zeros in Phone / WhatsApp column (col index 4) strictly as text
    for (let r = 1; r <= paidRows.length; r++) {
      forceTextCell(wsPaid, r, 4, paidRows[r - 1].phoneText);
      // Force date columns as text YYYY-MM-DD so Excel displays unambiguously
      forceTextCell(wsPaid, r, 7, String(paidAoa[r][7]));
      forceTextCell(wsPaid, r, 8, String(paidAoa[r][8]));
      forceTextCell(wsPaid, r, 9, String(paidAoa[r][9]));
      forceTextCell(wsPaid, r, 14, String(paidAoa[r][14]));
      formatNumberCell(wsPaid, r, 10, '#,##0');
      formatNumberCell(wsPaid, r, 11, '#,##0');
    }
    formatNumberCell(wsPaid, totalRowIndex, 10, '#,##0');
    formatNumberCell(wsPaid, totalRowIndex, 11, '#,##0');

    wsPaid['!cols'] = computeAutoFitCols(
      paidAoa,
      [6, 16, 18, 22, 17, 16, 16, 16, 13, 13, 15, 14, 16, 20, 22, 13],
      40
    );
    wsPaid['!autofilter'] = {
      ref: XLSX.utils.encode_range({
        s: { r: 0, c: 0 },
        e: { r: Math.max(1, paidRows.length), c: paidHeaders.length - 1 },
      }),
    };
    XLSX.utils.book_append_sheet(wb, wsPaid, 'Paid Users');
  }

  // ---------------- TAB 3: DUE USERS ----------------
  if (mode === 'full' || mode === 'due') {
    const dueHeaders = [
      'Sr #',
      'Invoice #',
      'Username / PPPoE',
      'Subscriber Name',
      'Phone / WhatsApp',
      'Area / Coverage',
      'Package',
      'Installation Date',
      'Due Date',
      'Invoice Amount',
      'Paid Amount',
      'Balance Due',
      'Assigned Agent',
      'Current Expiry Date',
      'Days Overdue',
      'Status (DUE / PARTIAL)',
    ];

    const dueAoa: Array<Array<string | number>> = [dueHeaders];
    let sumDueInvAmt = 0;
    let sumDuePaidAmt = 0;
    let sumDueBalance = 0;

    dueRows.forEach((item, idx) => {
      const { inv, client, invoiceAmount, paidAmount, balanceDue, daysOverdue, statusLabel, phoneText } =
        item;
      sumDueInvAmt += invoiceAmount;
      sumDuePaidAmt += paidAmount;
      sumDueBalance += balanceDue;

      const currentExpiryYmd = formatPktYmdCell(
        client?.expiry_date || client?.next_billing_date || inv.due_date
      );
      const assignedAgent =
        String(inv.assigned_agent_name || '').trim() || 'Unassigned';

      dueAoa.push([
        idx + 1,
        sanitizeSpreadsheetCell(inv.invoice_no || '—'),
        sanitizeSpreadsheetCell(inv.subscriber_username || '—'),
        sanitizeSpreadsheetCell(client?.full_name || inv.subscriber_username || '—'),
        phoneText,
        sanitizeSpreadsheetCell(client?.area || '—'),
        sanitizeSpreadsheetCell(resolvePackageLabel(inv, client)),
        formatPktYmdCell(client?.installation_date || client?.created_at),
        formatPktYmdCell(inv.due_date),
        Math.round(invoiceAmount * 100) / 100,
        Math.round(paidAmount * 100) / 100,
        Math.round(balanceDue * 100) / 100,
        sanitizeSpreadsheetCell(assignedAgent),
        currentExpiryYmd,
        daysOverdue,
        statusLabel,
      ]);
    });

    if (dueRows.length === 0) {
      dueAoa.push([
        '',
        '—',
        'No DUE / PARTIAL invoices match the active filters',
        '',
        '',
        '',
        '',
        '',
        '',
        0,
        0,
        0,
        '',
        '',
        0,
        'DUE',
      ]);
    }

    const totalRowIndex = dueAoa.length;
    dueAoa.push([
      '',
      'TOTAL',
      `${dueRows.length} DUE/PARTIAL invoice(s)`,
      `${dueUsernameSet.size} user(s)`,
      '',
      '',
      '',
      '',
      '',
      Math.round(sumDueInvAmt * 100) / 100,
      Math.round(sumDuePaidAmt * 100) / 100,
      Math.round(sumDueBalance * 100) / 100,
      '',
      '',
      '',
      '',
    ]);

    const wsDue = XLSX.utils.aoa_to_sheet(dueAoa);
    for (let r = 1; r <= dueRows.length; r++) {
      forceTextCell(wsDue, r, 4, dueRows[r - 1].phoneText);
      forceTextCell(wsDue, r, 7, String(dueAoa[r][7]));
      forceTextCell(wsDue, r, 8, String(dueAoa[r][8]));
      forceTextCell(wsDue, r, 13, String(dueAoa[r][13]));
      formatNumberCell(wsDue, r, 9, '#,##0');
      formatNumberCell(wsDue, r, 10, '#,##0');
      formatNumberCell(wsDue, r, 11, '#,##0');
      formatNumberCell(wsDue, r, 14, '0');
    }
    formatNumberCell(wsDue, totalRowIndex, 9, '#,##0');
    formatNumberCell(wsDue, totalRowIndex, 10, '#,##0');
    formatNumberCell(wsDue, totalRowIndex, 11, '#,##0');

    wsDue['!cols'] = computeAutoFitCols(
      dueAoa,
      [6, 16, 18, 22, 17, 16, 16, 16, 13, 15, 13, 14, 20, 18, 13, 18],
      40
    );
    wsDue['!autofilter'] = {
      ref: XLSX.utils.encode_range({
        s: { r: 0, c: 0 },
        e: { r: Math.max(1, dueRows.length), c: dueHeaders.length - 1 },
      }),
    };
    XLSX.utils.book_append_sheet(wb, wsDue, 'Due Users');
  }

  const filename = buildBillingExportFilename(dateFilter, todayPkt, mode, companyName);

  return {
    wb,
    result: {
      filename,
      paidCount: paidRows.length,
      dueCount: dueRows.length,
      paidUsersCount: paidUsernameSet.size,
      dueUsersCount: dueUsernameSet.size,
      totalInvoiced,
      totalCollected,
      totalBalanceDue,
    },
  };
}

/**
 * Generates and downloads the real multi-sheet `.xlsx` Billing & MRR workbook via SheetJS.
 */
export function exportBillingWorkbookToExcel(
  params: BillingExcelExportParams
): BillingExcelExportResult {
  const { wb, result } = buildBillingWorkbook(params);
  XLSX.writeFile(wb, result.filename);
  return result;
}
