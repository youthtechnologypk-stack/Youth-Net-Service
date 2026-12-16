export type DateFilterMode = 'day' | 'month' | 'year' | 'range' | 'all';

export interface DateFilterState {
  mode: DateFilterMode;
  /** YYYY-MM-DD format for single-day PKT filter */
  day?: string;
  /** YYYY-MM format, e.g. '2026-12' */
  month: string;
  /** YYYY format, e.g. '2026' */
  year?: string;
  /** YYYY-MM-DD format */
  startDate: string;
  /** YYYY-MM-DD format */
  endDate: string;
}

export function getTodayDateInputValue(): string {
  return getTodayPktDateKey();
}

export function getCurrentMonthInputValue(): string {
  return getCurrentPktMonthKey();
}

export function getCurrentYearInputValue(): string {
  return getCurrentPktYearKey();
}

export function getMonthStartDateInputValue(monthStr?: string): string {
  const target = monthStr && /^\d{4}-\d{2}$/.test(monthStr) ? monthStr : getCurrentMonthInputValue();
  return `${target}-01`;
}

export function createDefaultDateFilter(mode: DateFilterMode = 'day'): DateFilterState {
  const today = getTodayPktDateKey();
  const currentMonth = getCurrentPktMonthKey();
  const currentYear = getCurrentPktYearKey();
  return {
    mode,
    day: today,
    month: currentMonth,
    year: currentYear,
    startDate: getMonthStartDateInputValue(currentMonth),
    endDate: today,
  };
}

/**
 * Parses a date string into local Date components safely:
 * - Date-only 'YYYY-MM-DD' is anchored at local noon to prevent UTC timezone day shifts.
 * - Full ISO timestamps are parsed into Date.
 */
export function parseFlexibleDate(raw?: string | null): Date | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  const dateOnlyMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const d = new Date(Date.UTC(year, month - 1, day, 7, 0, 0, 0));
    return isNaN(d.getTime()) ? null : d;
  }

  const parsed = new Date(trimmed);
  return isNaN(parsed.getTime()) ? null : parsed;
}

export function toLocalYearMonthKey(date: Date): string {
  return getPktDateParts(date).ym;
}

export function toLocalDateKey(date: Date): string {
  return getPktDateParts(date).ymd;
}

/**
 * Checks whether a single candidate date string (or any of an array of candidate dates)
 * matches the active DateFilterState in Asia/Karachi (PKT) timezone.
 */
export function matchesDateFilter(
  candidates: string | null | undefined | Array<string | null | undefined>,
  filter: DateFilterState
): boolean {
  if (filter.mode === 'all') return true;

  const list = Array.isArray(candidates) ? candidates : [candidates];
  const validPktKeys = list
    .map((raw) => toPktDateKey(raw))
    .filter((ymd): ymd is string => Boolean(ymd));

  if (validPktKeys.length === 0) return false;

  if (filter.mode === 'day') {
    const targetDay = (filter.day || getTodayPktDateKey()).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDay)) return true;
    return validPktKeys.some((ymd) => ymd === targetDay);
  }

  if (filter.mode === 'month') {
    const targetMonth = (filter.month || '').trim();
    if (!/^\d{4}-\d{2}$/.test(targetMonth)) return true;
    return validPktKeys.some((ymd) => ymd.slice(0, 7) === targetMonth);
  }

  if (filter.mode === 'year') {
    const targetYear = (filter.year || getCurrentPktYearKey()).trim();
    if (!/^\d{4}$/.test(targetYear)) return true;
    return validPktKeys.some((ymd) => ymd.slice(0, 4) === targetYear);
  }

  if (filter.mode === 'range') {
    const hasStart = Boolean(filter.startDate && /^\d{4}-\d{2}-\d{2}$/.test(filter.startDate));
    const hasEnd = Boolean(filter.endDate && /^\d{4}-\d{2}-\d{2}$/.test(filter.endDate));
    if (!hasStart && !hasEnd) return true;

    return validPktKeys.some((ymd) => {
      if (hasStart && ymd < filter.startDate) return false;
      if (hasEnd && ymd > filter.endDate) return false;
      return true;
    });
  }

  return true;
}

export function describeDateFilter(filter: DateFilterState): string {
  if (filter.mode === 'all') return 'All Time';
  if (filter.mode === 'day') {
    const target = filter.day || getTodayPktDateKey();
    return formatShortPktDate(target);
  }
  if (filter.mode === 'month') {
    if (!/^\d{4}-\d{2}$/.test(filter.month)) return 'Selected Month';
    return formatPktMonthLabel(filter.month);
  }
  if (filter.mode === 'year') {
    const targetYear = (filter.year || getCurrentPktYearKey()).trim();
    return /^\d{4}$/.test(targetYear) ? `Year ${targetYear}` : 'Selected Year';
  }
  const s = filter.startDate || '...';
  const e = filter.endDate || '...';
  return `${s} to ${e}`;
}

const PKT_TIMEZONE = 'Asia/Karachi';

export function getPktDateParts(date: Date = new Date()): {
  year: string;
  month: string;
  day: string;
  ymd: string;
  ym: string;
} {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: PKT_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const year = parts.find((p) => p.type === 'year')?.value || String(date.getFullYear());
    const month = parts.find((p) => p.type === 'month')?.value || String(date.getMonth() + 1).padStart(2, '0');
    const day = parts.find((p) => p.type === 'day')?.value || String(date.getDate()).padStart(2, '0');
    return {
      year,
      month,
      day,
      ymd: `${year}-${month}-${day}`,
      ym: `${year}-${month}`,
    };
  } catch {
    const pktMs = date.getTime() + 5 * 60 * 60 * 1000;
    const d = new Date(pktMs);
    const year = String(d.getUTCFullYear());
    const month = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return {
      year,
      month,
      day,
      ymd: `${year}-${month}-${day}`,
      ym: `${year}-${month}`,
    };
  }
}

export function getTodayPktDateKey(): string {
  return getPktDateParts(new Date()).ymd;
}

export function getCurrentPktMonthKey(): string {
  return getPktDateParts(new Date()).ym;
}

export function getCurrentPktYearKey(): string {
  return getPktDateParts(new Date()).year;
}

export function toPktDateKey(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const dateOnlyMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    return `${dateOnlyMatch[1]}-${dateOnlyMatch[2]}-${dateOnlyMatch[3]}`;
  }
  const parsed = new Date(trimmed);
  if (isNaN(parsed.getTime())) return null;
  return getPktDateParts(parsed).ymd;
}

export function toPktMonthKey(raw?: string | null): string | null {
  const ymd = toPktDateKey(raw);
  return ymd ? ymd.slice(0, 7) : null;
}

export function toPktYearKey(raw?: string | null): string | null {
  const ymd = toPktDateKey(raw);
  return ymd ? ymd.slice(0, 4) : null;
}

export function formatPktDateLabel(ymd: string): string {
  const match = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return ymd;
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 7, 0, 0));
  return d.toLocaleDateString('en-US', {
    timeZone: PKT_TIMEZONE,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function formatPktMonthLabel(ym: string): string {
  const match = String(ym || '').match(/^(\d{4})-(\d{2})$/);
  if (!match) return ym;
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 15, 7, 0, 0));
  return d.toLocaleDateString('en-US', {
    timeZone: PKT_TIMEZONE,
    month: 'short',
    year: 'numeric',
  });
}

export function isValidYmdDate(raw?: string | null): boolean {
  if (!raw) return false;
  const trimmed = String(raw).trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return (
    !Number.isNaN(dt.getTime()) &&
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Anchors a YYYY-MM-DD date to 12:00 PM Asia/Karachi (+05:00) in UTC ISO format
 * so converting back with toPktDateKey() never drifts across day boundaries.
 */
export function pktYmdToIsoTimestamp(ymd?: string | null): string {
  const clean = String(ymd || '').trim().slice(0, 10);
  const validYmd = isValidYmdDate(clean) ? clean : getTodayPktDateKey();
  const parsed = new Date(`${validYmd}T12:00:00+05:00`);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  return new Date().toISOString();
}

/**
 * Formats a date or ISO timestamp as "05 Dec 2026" in PKT timezone.
 */
export function formatShortPktDate(raw?: string | null): string {
  const ymd = toPktDateKey(raw);
  if (!ymd) return '—';
  const match = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return ymd;
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 7, 0, 0));
  return d.toLocaleDateString('en-GB', {
    timeZone: PKT_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

/**
 * Extracts the canonical PKT YYYY-MM-DD payment receipt date from an invoice
 * (`payment_date` prioritized over `paid_at`).
 */
export function getInvoicePaymentDateKey(inv?: {
  payment_date?: string | null;
  paid_at?: string | null;
} | null): string | null {
  if (!inv) return null;
  return toPktDateKey(inv.payment_date) || toPktDateKey(inv.paid_at);
}


