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
 * Computes exact +1 calendar month (or N calendar months) prepaid renewal expiry:
 * - Active subscriber whose current_expiry >= today: extends +1 calendar month from current_expiry
 *   (preserving billing_day if provided).
 * - Expired subscriber or new activation: extends +1 calendar month from referenceDate (payment/activation date).
 */
export function computeCalendarMonthRenewalExpiry(options?: {
  currentExpiryRaw?: string | null;
  referenceDate?: Date | string;
  anchorDay?: number | null;
  months?: number;
}): { expiryYmd: string; expiryIso: string; baseYmd: string } {
  const todayYmd = normalizeToYmd(options?.referenceDate) || getTodayPktDateKey();
  const currentYmd = normalizeToYmd(options?.currentExpiryRaw);
  const isActiveFuture = Boolean(currentYmd && currentYmd >= todayYmd);
  const baseYmd = isActiveFuture ? currentYmd! : todayYmd;
  const months = Math.max(1, Math.round(Number(options?.months ?? 1)));
  // Preserve billing anchor day only when extending an active/cycle-aligned date
  const anchor = isActiveFuture ? options?.anchorDay : undefined;

  const expiryYmd = addCalendarMonths(baseYmd, months, anchor);
  return {
    expiryYmd,
    expiryIso: `${expiryYmd}T14:00:00+05:00`,
    baseYmd,
  };
}

/**
 * Computes late-payment-safe +1 calendar month recharge expiry anchored to an invoice's due_date:
 * - Advances invoice.due_date by +1 calendar month (e.g. Due 25 Nov -> 25 Dec, Due 05 Dec -> 05 Jan),
 *   preserving the subscriber's billing day.
 * - If the resulting date would still be in the past relative to referenceDate (e.g. multi-month arrears
 *   paid months later), falls back cleanly to +1 calendar month from referenceDate so the client receives
 *   active service upon payment.
 */
export function computeInvoiceAnchoredCalendarMonthExpiry(options?: {
  invoiceDueDateRaw?: string | null;
  currentExpiryRaw?: string | null;
  referenceDate?: Date | string;
  anchorDay?: number | null;
  months?: number;
}): { expiryYmd: string; expiryIso: string; anchoredDueYmd: string | null } {
  const todayYmd = normalizeToYmd(options?.referenceDate) || getTodayPktDateKey();
  const dueYmd = normalizeToYmd(options?.invoiceDueDateRaw);
  const currentYmd = normalizeToYmd(options?.currentExpiryRaw);
  const months = Math.max(1, Math.round(Number(options?.months ?? 1)));

  if (dueYmd) {
    // If subscriber already has a future expiry beyond this invoice's due_date (early payment),
    // extend from max(dueYmd, currentYmd) so prepaid validity isn't shortened.
    const anchorBase = currentYmd && currentYmd > dueYmd && currentYmd >= todayYmd ? currentYmd : dueYmd;
    const candidateYmd = addCalendarMonths(anchorBase, months, options?.anchorDay);
    if (candidateYmd >= todayYmd) {
      return {
        expiryYmd: candidateYmd,
        expiryIso: `${candidateYmd}T14:00:00+05:00`,
        anchoredDueYmd: dueYmd,
      };
    }
    // Multi-month stale overdue invoice paid today -> grant +1 calendar month from payment date
    const activeFromPay = addCalendarMonths(todayYmd, months, undefined);
    return {
      expiryYmd: activeFromPay,
      expiryIso: `${activeFromPay}T14:00:00+05:00`,
      anchoredDueYmd: dueYmd,
    };
  }

  const fallback = computeCalendarMonthRenewalExpiry({
    currentExpiryRaw: currentYmd,
    referenceDate: todayYmd,
    anchorDay: options?.anchorDay,
    months,
  });
  return {
    expiryYmd: fallback.expiryYmd,
    expiryIso: fallback.expiryIso,
    anchoredDueYmd: null,
  };
}
