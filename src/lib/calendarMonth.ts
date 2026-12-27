import { getTodayPktDateKey, toPktDateKey } from './dateFilter';

/**
 * Extracts a canonical YYYY-MM-DD string from a Date, ISO timestamp, or YYYY-MM-DD string.
 * Preserves explicit YYYY-MM-DD prefixes without timezone shifts and converts Date objects
 * using Asia/Karachi (PKT) timezone.
 */
export function normalizeToYmd(input?: Date | string | null): string | null {
  if (!input) return null;
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) return null;
    return toPktDateKey(input.toISOString());
  }
  const clean = String(input).trim();
  if (!clean) return null;
  const ymdMatch = clean.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymdMatch) {
    const y = Number(ymdMatch[1]);
    const m = Number(ymdMatch[2]);
    const d = Number(ymdMatch[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1970) {
      return `${ymdMatch[1]}-${ymdMatch[2]}-${ymdMatch[3]}`;
    }
  }
  return toPktDateKey(clean);
}

/**
 * Returns the number of days in a given (year, 1-indexed month 1..12).
 */
export function getDaysInCalendarMonth(year: number, month1To12: number): number {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
}

/**
 * Adds N exact calendar months to a Date or YYYY-MM-DD string, preserving the original day
 * of the month (or optional anchorDayOverride 1..31) and clamping cleanly to the last day of
 * shorter target months (e.g., 2026-01-31 -> 2026-02-28, 2024-01-31 -> 2024-02-29,
 * 2026-03-31 -> 2026-04-30, 2026-12-05 -> 2027-01-05, 2026-04-05 -> 2026-05-05).
 */
export function addCalendarMonths(
  baseDate: Date | string = new Date(),
  monthsToAdd: number = 1,
  anchorDayOverride?: number | null
): string {
  const baseYmd = normalizeToYmd(baseDate) || getTodayPktDateKey();
  const [yStr, mStr, dStr] = baseYmd.split('-');
  const year = parseInt(yStr, 10) || new Date().getUTCFullYear();
  const month0 = (parseInt(mStr, 10) || 1) - 1;
  const day = parseInt(dStr, 10) || 1;

  const anchorNum = Number(anchorDayOverride);
  const targetDaySeed =
    Number.isFinite(anchorNum) && anchorNum >= 1 && anchorNum <= 31
      ? Math.floor(anchorNum)
      : day;

  const offset = Math.trunc(Number(monthsToAdd) || 0);
  const totalMonths = year * 12 + month0 + offset;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth0 = ((totalMonths % 12) + 12) % 12;
  const targetMonth1 = targetMonth0 + 1;
  const maxDayInTarget = getDaysInCalendarMonth(targetYear, targetMonth1);
  const clampedDay = Math.min(Math.max(1, targetDaySeed), maxDayInTarget);

  return `${targetYear}-${String(targetMonth1).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

/**
 * Standard Exact Calendar Month Helper (+1 Calendar Month).
 * Replaces fixed "+31 days" math across renewals, invoices, auto-billing, and Shift +1M.
 */
export function addOneCalendarMonth(
  baseDate: Date | string = new Date(),
  anchorDayOverride?: number | null
): string {
  return addCalendarMonths(baseDate, 1, anchorDayOverride);
}

/**
 * Subtracts 1 exact calendar month from a Date or YYYY-MM-DD string, preserving anchor day
 * where possible and clamping cleanly to the target month's last day (e.g., 2027-01-16 -> 2026-12-16,
 * 2026-03-31 -> 2026-02-28). Used as fallback rollback when legacy PAID invoices lack previous_expiry_date.
 */
export function subtractOneCalendarMonth(
  baseDate: Date | string = new Date(),
  anchorDayOverride?: number | null
): string {
  return addCalendarMonths(baseDate, -1, anchorDayOverride);
}

export interface ExactCalendarMonthRechargeResult {
  expiryYmd: string;
  expiryIso: string;
  baseYmd: string;
  anchorSource: 'custom' | 'invoice_due_date' | 'current_expiry' | 'payment_date';
  billingDay: number;
}

/**
 * Extracts day-of-month anchor (1..31) prioritizing `installation_date` first.
 * Never defaults to the 1st or 5th unless that is the actual installation/fallback PKT day.
 */
export function resolveInstallationAnchorDay(options?: {
  installationDate?: string | null;
  billingAnchorDay?: number | null;
  createdAt?: string | null;
  expiryDate?: string | null;
  fallbackDate?: Date | string | null;
}): number {
  const installYmd = normalizeToYmd(options?.installationDate);
  if (installYmd) {
    const d = parseInt(installYmd.slice(8, 10), 10);
    if (d >= 1 && d <= 31) return d;
  }

  const explicit = Number(options?.billingAnchorDay);
  if (Number.isFinite(explicit) && explicit >= 1 && explicit <= 31) {
    return Math.floor(explicit);
  }

  const createdYmd = normalizeToYmd(options?.createdAt);
  if (createdYmd) {
    const d = parseInt(createdYmd.slice(8, 10), 10);
    if (d >= 1 && d <= 31) return d;
  }

  const expYmd = normalizeToYmd(options?.expiryDate);
  if (expYmd) {
    const d = parseInt(expYmd.slice(8, 10), 10);
    if (d >= 1 && d <= 31) return d;
  }

  const refYmd = normalizeToYmd(options?.fallbackDate) || getTodayPktDateKey();
  const refDay = parseInt(refYmd.slice(8, 10), 10);
  return refDay >= 1 && refDay <= 31 ? refDay : 1;
}

/**
 * Single Source of Truth for Invoice `due_date`:
 * Sets the invoice `due_date` directly to the subscriber's `installation_date` day of the
 * target billing month (`YYYY-MM`, defaulting to PKT today's month), clamping only to the
 * last day of shorter months (e.g., 31st -> Feb 28/29).
 * Never adds any grace offset, never defaults to the 1st or 5th.
 */
export function resolveInvoiceDueDateFromInstallation(options?: {
  installationDate?: string | null;
  billingAnchorDay?: number | null;
  createdAt?: string | null;
  expiryDate?: string | null;
  targetYearMonth?: string | null;
  referenceDate?: Date | string | null;
}): string {
  const refYmd = normalizeToYmd(options?.referenceDate) || getTodayPktDateKey();
  const rawTargetYm = String(options?.targetYearMonth || '').trim();
  const targetYm = /^\d{4}-\d{2}$/.test(rawTargetYm) ? rawTargetYm : refYmd.slice(0, 7);
  const [yStr, mStr] = targetYm.split('-');
  const targetYear = parseInt(yStr, 10) || parseInt(refYmd.slice(0, 4), 10);
  const targetMonth1 = parseInt(mStr, 10) || parseInt(refYmd.slice(5, 7), 10);

  const anchorDay = resolveInstallationAnchorDay({
    installationDate: options?.installationDate,
    billingAnchorDay: options?.billingAnchorDay,
    createdAt: options?.createdAt,
    expiryDate: options?.expiryDate,
    fallbackDate: refYmd,
  });

  const maxDay = getDaysInCalendarMonth(targetYear, targetMonth1);
  const clampedDay = Math.min(Math.max(1, anchorDay), maxDay);
  return `${targetYear}-${String(targetMonth1).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

function resolveOptionalAnchorOverride(options?: {
  installationDate?: string | null;
  anchorDay?: number | null;
}): number | undefined {
  const installYmd = normalizeToYmd(options?.installationDate);
  if (installYmd) {
    const d = parseInt(installYmd.slice(8, 10), 10);
    if (d >= 1 && d <= 31) return d;
  }
  const explicit = Number(options?.anchorDay);
  if (Number.isFinite(explicit) && explicit >= 1 && explicit <= 31) {
    return Math.floor(explicit);
  }
  return undefined;
}

/**
 * Single Source of Truth for Exact Calendar Month (+1 Month) Recharge / Payment Expiry:
 * - Never resets or forces validity to the 1st of next month (`YYYY-MM-01`).
 * - Anchor Date Rule (Asia/Karachi PKT):
 *   1. If `customExpiryDate` (`YYYY-MM-DD`) is provided, uses it directly.
 *   2. If `invoiceDueDateRaw` (`invoice.due_date`) is provided, ALWAYS uses `invoice.due_date`
 *      as the base date and adds `+N` exact calendar months (e.g., `2027-01-15` paid on
 *      `2026-12-27` -> `2027-02-15`, never `2027-01-27`).
 *   3. Otherwise (no invoice due date, e.g. standalone manual recharge): if subscriber is active
 *      and `currentExpiryRaw >= referenceDate`, adds `+N` exact calendar months to `currentExpiryRaw`
 *      preserving `installationDate` day; else adds `+N` exact calendar months to `referenceDate`.
 *   4. Only clamps to the last day of the target month when the day exceeds the target month's days
 *      (e.g. `2026-01-31` -> `2026-02-28`, `2024-01-31` -> `2024-02-29`).
 */
export function computeExactCalendarMonthRechargeExpiry(options?: {
  invoiceDueDateRaw?: string | null;
  currentExpiryRaw?: string | null;
  referenceDate?: Date | string | null;
  customExpiryDate?: string | null;
  installationDate?: string | null;
  anchorDay?: number | null;
  months?: number;
}): ExactCalendarMonthRechargeResult {
  const refYmd = normalizeToYmd(options?.referenceDate) || getTodayPktDateKey();
  const invoiceDueYmd = normalizeToYmd(options?.invoiceDueDateRaw);
  const currentYmd = normalizeToYmd(options?.currentExpiryRaw);
  const customYmd = normalizeToYmd(options?.customExpiryDate);
  const months = Math.max(1, Math.round(Number(options?.months ?? 1)));
  const resolvedAnchorDay = resolveOptionalAnchorOverride({
    installationDate: options?.installationDate,
    anchorDay: options?.anchorDay,
  });

  if (customYmd) {
    return {
      expiryYmd: customYmd,
      expiryIso: `${customYmd}T14:00:00+05:00`,
      baseYmd: invoiceDueYmd || (currentYmd && currentYmd >= refYmd ? currentYmd : refYmd),
      anchorSource: 'custom',
      billingDay: resolvedAnchorDay ?? (Number(customYmd.slice(8, 10)) || 1),
    };
  }

  if (invoiceDueYmd) {
    const dueDay = Number(invoiceDueYmd.slice(8, 10)) || 1;
    const expiryYmd = addCalendarMonths(invoiceDueYmd, months, dueDay);
    return {
      expiryYmd,
      expiryIso: `${expiryYmd}T14:00:00+05:00`,
      baseYmd: invoiceDueYmd,
      anchorSource: 'invoice_due_date',
      billingDay: dueDay,
    };
  }

  const isActiveFromExpiry = Boolean(currentYmd && currentYmd >= refYmd);
  const baseYmd = isActiveFromExpiry ? currentYmd! : refYmd;
  const expiryYmd = addCalendarMonths(baseYmd, months, resolvedAnchorDay);

  return {
    expiryYmd,
    expiryIso: `${expiryYmd}T14:00:00+05:00`,
    baseYmd,
    anchorSource: isActiveFromExpiry ? 'current_expiry' : 'payment_date',
    billingDay: resolvedAnchorDay ?? (Number(expiryYmd.slice(8, 10)) || 1),
  };
}

/**
 * Shared UI preview helper for Mark Invoice Paid & Manual Activate / Recharge modals.
 * Uses the exact same computation as settlement and recharge persistence.
 */
export function previewNextCalendarMonthExpiry(options?: {
  invoiceDueDateRaw?: string | null;
  currentExpiryRaw?: string | null;
  referenceDate?: Date | string | null;
  customExpiryDate?: string | null;
  installationDate?: string | null;
  anchorDay?: number | null;
  months?: number;
}): ExactCalendarMonthRechargeResult {
  return computeExactCalendarMonthRechargeExpiry(options);
}

/**
 * Computes exact +1 calendar month (or N calendar months) prepaid renewal expiry:
 * - Active subscriber whose current_expiry >= referenceDate: extends +N calendar months from current_expiry
 * - Expired subscriber or new activation: extends +N calendar months from referenceDate (payment/activation date)
 * Preserves `installationDate` day and never snaps or overrides to the 1st of next month.
 */
export function computeCalendarMonthRenewalExpiry(options?: {
  currentExpiryRaw?: string | null;
  referenceDate?: Date | string | null;
  installationDate?: string | null;
  anchorDay?: number | null;
  months?: number;
}): { expiryYmd: string; expiryIso: string; baseYmd: string } {
  const res = computeExactCalendarMonthRechargeExpiry({
    currentExpiryRaw: options?.currentExpiryRaw,
    referenceDate: options?.referenceDate,
    installationDate: options?.installationDate,
    anchorDay: options?.anchorDay,
    months: options?.months,
  });
  return {
    expiryYmd: res.expiryYmd,
    expiryIso: res.expiryIso,
    baseYmd: res.baseYmd,
  };
}

/**
 * Computes +1 exact calendar month recharge expiry on invoice settlement:
 * Always uses `invoiceDueDateRaw` (`invoice.due_date`) when present so paying early or late
 * computes `invoice.due_date + 1 month` (e.g., `2027-01-15` paid on `2026-12-27` -> `2027-02-15`).
 */
export function computeInvoiceAnchoredCalendarMonthExpiry(options?: {
  invoiceDueDateRaw?: string | null;
  currentExpiryRaw?: string | null;
  referenceDate?: Date | string | null;
  installationDate?: string | null;
  anchorDay?: number | null;
  months?: number;
}): { expiryYmd: string; expiryIso: string; anchoredDueYmd: string | null } {
  const res = computeExactCalendarMonthRechargeExpiry({
    invoiceDueDateRaw: options?.invoiceDueDateRaw,
    currentExpiryRaw: options?.currentExpiryRaw,
    referenceDate: options?.referenceDate,
    installationDate: options?.installationDate,
    anchorDay: options?.anchorDay,
    months: options?.months,
  });
  return {
    expiryYmd: res.expiryYmd,
    expiryIso: res.expiryIso,
    anchoredDueYmd:
      res.anchorSource === 'invoice_due_date' || res.anchorSource === 'current_expiry'
        ? res.baseYmd
        : null,
  };
}
