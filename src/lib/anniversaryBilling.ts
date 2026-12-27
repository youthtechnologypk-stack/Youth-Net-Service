import type { SupabaseClient } from '@supabase/supabase-js';
import type { FieldAgent } from '../types/isp';
import type { SupabaseInvoice, SupabasePortalUser } from '../services/supabaseClient';
import { isMissingTableOrColumnError, parseExpiryDateWithCutoffMs } from './expiryUtils';
import { resolvePackageRate } from '../components/CreateInvoiceModal';
export { resolvePackageRate };
import { triggerAutoWhatsAppNotification } from './whatsappRouting';
import {
  addCalendarMonths,
  addOneCalendarMonth,
  resolveInstallationAnchorDay,
  resolveInvoiceDueDateFromInstallation,
} from './calendarMonth';
import { getTodayPktDateKey, toPktDateKey } from './dateFilter';
import {
  extractMaterialChargesFromInvoice,
  fetchUnbilledMaterialChargesMap,
  formatMaterialChargesNoteSegment,
  markMaterialLogsAsBilled,
  resolvePackagePriceFromInvoice,
} from './materialCharges';
import {
  buildMonthlyPackageInvoiceItem,
  collectUnbilledMaterialsForGroup,
  fetchUnbilledFieldMaterialLogsIndex,
  formatConsolidatedItemsNoteTag,
  groupAccountsByBillingGroup,
  insertInvoiceItemsSafe,
  markFieldMaterialLogsAsBilled,
  sumInvoiceItemAmounts,
  type ConsolidatedInvoiceItemDraft,
  type WhatsAppConsolidatedLineItem,
} from './billingGroups';

export type NormalizedTicketPriority = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export const FIELD_STAFF_ROLES = [
  'AGENT',
  'TECHNICIAN',
  'FIELD_AGENT',
  'RECOVERY',
  'agent',
  'technician',
  'field_agent',
  'recovery',
] as const;

export function isFieldStaffRole(role?: string | null): boolean {
  const upper = String(role || '').trim().toUpperCase();
  return (
    upper === 'AGENT' ||
    upper === 'TECHNICIAN' ||
    upper === 'FIELD_AGENT' ||
    upper === 'RECOVERY'
  );
}

/**
 * Normalizes any ticket priority label (including legacy 'NORMAL') to match Supabase tickets_priority_check.
 */
export function normalizeTicketPriority(raw?: string | null): NormalizedTicketPriority {
  const upper = String(raw || 'MEDIUM').trim().toUpperCase();
  if (upper === 'CRITICAL') return 'CRITICAL';
  if (upper === 'HIGH') return 'HIGH';
  if (upper === 'LOW') return 'LOW';
  // Map 'NORMAL', 'MED', 'MEDIUM', or unknown values to 'MEDIUM'
  return 'MEDIUM';
}

function isTicketPriorityConstraintError(error: any): boolean {
  const code = String(error?.code || '');
  const msg = String(error?.message || '').toLowerCase();
  return (
    code === '23514' ||
    msg.includes('tickets_priority_check') ||
    (msg.includes('check constraint') && msg.includes('priority'))
  );
}

/**
 * Inserts a ticket row into Supabase while normalizing priority and gracefully retrying
 * lowercase priority if a deployment has a lowercase check constraint.
 */
export async function insertTicketSafe(
  supabase: SupabaseClient,
  payload: Record<string, any>
): Promise<{ data: any; error: any }> {
  const normalizedPriority = normalizeTicketPriority(payload.priority);
  const normalizedStatus = String(payload.status || 'OPEN').trim().toUpperCase();

  const cleanPayload = {
    ...payload,
    priority: normalizedPriority,
    status: normalizedStatus,
  };

  let res = await supabase.from('tickets').insert([cleanPayload]).select().maybeSingle();
  if (res.error && isTicketPriorityConstraintError(res.error)) {
    res = await supabase
      .from('tickets')
      .insert([{ ...cleanPayload, priority: normalizedPriority.toLowerCase() }])
      .select()
      .maybeSingle();
  }
  return res;
}

const TICKET_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractTicketFilterParts(idOrFilter: string, ticketNoHint?: string): {
  uuidId: string | null;
  ticketNo: string | null;
} {
  const raw = String(idOrFilter || '').trim();
  const idMatch = raw.match(/id\.eq\.([^,]+)/i);
  const tktMatch = raw.match(/ticket_no\.eq\.([^,]+)/i);

  const rawIdCandidate = idMatch ? idMatch[1].trim() : !raw.includes(',') ? raw : '';
  const uuidId = TICKET_UUID_REGEX.test(rawIdCandidate) ? rawIdCandidate : null;

  let ticketNo = tktMatch ? tktMatch[1].trim() : ticketNoHint ? String(ticketNoHint).trim() : null;
  if (!ticketNo && rawIdCandidate && !uuidId) {
    ticketNo = rawIdCandidate;
  }
  return { uuidId, ticketNo };
}

/**
 * Updates a ticket row in Supabase while normalizing priority cleanly against tickets_priority_check
 * and safely matching either UUID `id` or `ticket_no` without triggering Postgres UUID syntax errors.
 */
export async function updateTicketSafe(
  supabase: SupabaseClient,
  idOrTicketNoFilter: string,
  payload: Record<string, any>,
  ticketNoHint?: string
): Promise<{ error: any }> {
  const normalizedPayload: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) normalizedPayload[k] = v;
  }
  if (normalizedPayload.priority !== undefined) {
    normalizedPayload.priority = normalizeTicketPriority(normalizedPayload.priority);
  }
  if (normalizedPayload.status !== undefined) {
    normalizedPayload.status = String(normalizedPayload.status).trim().toUpperCase();
  }

  const { uuidId, ticketNo } = extractTicketFilterParts(idOrTicketNoFilter, ticketNoHint);

  const runUpdate = async (body: Record<string, any>) => {
    if (uuidId && ticketNo && ticketNo !== uuidId) {
      return supabase.from('tickets').update(body).or(`id.eq.${uuidId},ticket_no.eq.${ticketNo}`);
    }
    if (uuidId) {
      return supabase.from('tickets').update(body).eq('id', uuidId);
    }
    if (ticketNo) {
      return supabase.from('tickets').update(body).eq('ticket_no', ticketNo);
    }
    return supabase.from('tickets').update(body).or(idOrTicketNoFilter);
  };

  let res = await runUpdate(normalizedPayload);
  if (res.error && isTicketPriorityConstraintError(res.error) && normalizedPayload.priority) {
    res = await runUpdate({
      ...normalizedPayload,
      priority: String(normalizedPayload.priority).toLowerCase(),
    });
  }
  return { error: res.error };
}

/**
 * Deletes a ticket row in Supabase safely by UUID `id` or `ticket_no`.
 */
export async function deleteTicketSafe(
  supabase: SupabaseClient,
  idOrTicketNo: string,
  ticketNoHint?: string
): Promise<{ error: any }> {
  const { uuidId, ticketNo } = extractTicketFilterParts(idOrTicketNo, ticketNoHint);
  if (uuidId && ticketNo && ticketNo !== uuidId) {
    const { error } = await supabase.from('tickets').delete().or(`id.eq.${uuidId},ticket_no.eq.${ticketNo}`);
    return { error };
  }
  if (uuidId) {
    const { error } = await supabase.from('tickets').delete().eq('id', uuidId);
    return { error };
  }
  if (ticketNo) {
    const { error } = await supabase.from('tickets').delete().eq('ticket_no', ticketNo);
    return { error };
  }
  return { error: new Error('Invalid ticket identifier') };
}

export interface LiveFieldAgentLedger extends FieldAgent {
  username: string;
  role: string;
  tier_level?: string | null;
  dealer_id?: string | null;
  sub_dealer_id?: string | null;
  created_by_id?: string | null;
  parent_dealer_id?: string | null;
  account_status?: string | null;
  totalCashCollected: number;
  totalHandedOver: number;
  advanceBalance: number;
  netPayable: number;
  totalSalaryPaid: number;
  expensesRecorded: number;
}

/**
 * Fetches live field staff from Supabase portal_users + agent_cash_transactions +
 * payment_transactions + tickets + isp_expenses (gracefully ignoring missing optional tables).
 */
export async function fetchLiveFieldStaffWithBalances(
  supabase: SupabaseClient
): Promise<LiveFieldAgentLedger[]> {
  const [usersRes, cashTxRes, ticketsRes, expensesRes, billingLedgerRes, handoversRes] =
    await Promise.all([
      supabase
        .from('portal_users')
        .select('*')
        .in('role', [...FIELD_STAFF_ROLES])
        .order('full_name', { ascending: true }),
      supabase
        .from('agent_cash_transactions')
        .select('*')
        .order('created_at', { ascending: false }),
      supabase
        .from('tickets')
        .select('id, assigned_agent_id, assigned_agent_name, status')
        .neq('status', 'RESOLVED'),
      supabase.from('isp_expenses').select('*'),
      supabase.from('billing_ledger').select('*'),
      supabase.from('agent_handovers').select('*'),
    ]);

  let staffRows = (usersRes.data || []) as Array<Record<string, any>>;

  // Fallback: if filtered IN returned empty (e.g. mixed-case role), fetch non-CLIENT/non-ADMIN rows
  if (staffRows.length === 0) {
    const allRes = await supabase
      .from('portal_users')
      .select('*')
      .neq('role', 'CLIENT')
      .order('full_name', { ascending: true });
    staffRows = ((allRes.data || []) as Array<Record<string, any>>).filter((u) => {
      const r = String(u.role || '').trim().toUpperCase();
      const t = String(u.tier_level || '').trim().toUpperCase();
      return (
        r !== 'ADMIN' &&
        r !== 'CLIENT' &&
        r !== 'DEALER' &&
        r !== 'SUB_DEALER' &&
        t !== 'DEALER' &&
        t !== 'SUB_DEALER' &&
        u.account_status !== 'DELETED'
      );
    });
  }

  const cashTxns =
    cashTxRes.error && isMissingTableOrColumnError(cashTxRes.error)
      ? []
      : ((cashTxRes.data || []) as Array<Record<string, any>>);

  const openTickets =
    ticketsRes.error && isMissingTableOrColumnError(ticketsRes.error)
      ? []
      : ((ticketsRes.data || []) as Array<Record<string, any>>);

  const ispExpenses =
    expensesRes.error && isMissingTableOrColumnError(expensesRes.error)
      ? []
      : ((expensesRes.data || []) as Array<Record<string, any>>);

  const billingLedgerRows =
    billingLedgerRes.error && isMissingTableOrColumnError(billingLedgerRes.error)
      ? []
      : ((billingLedgerRes.data || []) as Array<Record<string, any>>);

  const handoverRows =
    handoversRes.error && isMissingTableOrColumnError(handoversRes.error)
      ? []
      : ((handoversRes.data || []) as Array<Record<string, any>>);

  const todayStr = new Date().toISOString().slice(0, 10);

  return staffRows.map((u) => {
    const id = String(u.id || '');
    const name = String(u.full_name || u.username || 'Field Agent').trim();
    const uname = String(u.username || '').trim().toLowerCase();
    const nameLower = name.toLowerCase();

    const matchesAgent = (row: Record<string, any>) => {
      const rid = String(row.agent_id || row.collected_by_id || '').trim();
      const rname = String(row.agent_name || row.collected_by_name || '').trim().toLowerCase();
      return (rid && rid === id) || (rname && rname === nameLower);
    };

    const agentTxns = cashTxns.filter(matchesAgent);
    let advTakenFromTxns = 0;
    let advReturnedFromTxns = 0;
    let totalHandedOver = 0;
    let totalSalaryPaid = 0;
    let totalCollectedFromTxns = 0;
    let collectedToday = 0;

    for (const tx of agentTxns) {
      const amt = Number(tx.amount) || 0;
      const t = String(tx.transaction_type || '').toUpperCase();
      if (t === 'ADVANCE_TAKEN' || t === 'ADVANCE_DISBURSED') {
        advTakenFromTxns += amt;
      } else if (t === 'ADVANCE_RETURNED' || t === 'ADVANCE_REPAID') {
        advReturnedFromTxns += amt;
      } else if (t === 'CASH_HANDOVER' || t === 'HANDOVER') {
        totalHandedOver += amt;
      } else if (t === 'SALARY_PAYOUT' || t === 'SALARY_PAID') {
        totalSalaryPaid += amt;
      } else if (t === 'CASH_COLLECTED' || t === 'COLLECTION' || t === 'PAYMENT_COLLECTED') {
        totalCollectedFromTxns += amt;
        if (String(tx.created_at || '').slice(0, 10) === todayStr) {
          collectedToday += amt;
        }
      }
    }

    // Also include optional agent_handovers & billing_ledger if present
    for (const ho of handoverRows) {
      if (matchesAgent(ho)) {
        totalHandedOver += Number(ho.amount) || 0;
      }
    }
    for (const bl of billingLedgerRows) {
      if (matchesAgent(bl)) {
        totalCollectedFromTxns += Number(bl.credit || bl.amount || 0);
      }
    }

    const expensesRecorded = ispExpenses
      .filter((exp) => {
        const title = String(exp.title || '').toLowerCase();
        const notes = String(exp.notes || '').toLowerCase();
        const vendor = String(exp.vendor_or_payee || '').toLowerCase();
        return (
          (nameLower && (title.includes(nameLower) || notes.includes(nameLower) || vendor.includes(nameLower))) ||
          (uname && (title.includes(uname) || notes.includes(uname)))
        );
      })
      .reduce((sum, exp) => sum + (Number(exp.amount) || 0), 0);

    const activeTicketsAssigned = openTickets.filter((t) => {
      const tid = String(t.assigned_agent_id || '').trim();
      const tname = String(t.assigned_agent_name || '').trim().toLowerCase();
      return (tid && tid === id) || (tname && tname === nameLower);
    }).length;

    const dbCash = u.cash_in_hand !== null && u.cash_in_hand !== undefined ? Number(u.cash_in_hand) : null;
    const cashInHand =
      dbCash !== null && !Number.isNaN(dbCash)
        ? Math.max(0, dbCash)
        : Math.max(0, totalCollectedFromTxns - totalHandedOver);

    const dbAdvance =
      u.advance_balance !== null && u.advance_balance !== undefined ? Number(u.advance_balance) : null;
    const computedAdvance = Math.max(0, advTakenFromTxns - advReturnedFromTxns);
    const advanceBalance =
      dbAdvance !== null && !Number.isNaN(dbAdvance) ? Math.max(0, dbAdvance) : computedAdvance;

    const baseSalary = Number(u.base_salary) || 0;
    const netPayable = Math.max(0, baseSalary - advanceBalance);
    const statusRaw = String(u.account_status || 'ACTIVE').toUpperCase();
    const status: FieldAgent['status'] =
      statusRaw === 'SUSPENDED' || statusRaw === 'OFFLINE' || statusRaw === 'INACTIVE'
        ? 'offline'
        : 'active';

    return {
      id,
      username: uname,
      role: String(u.role || 'AGENT').toUpperCase(),
      tier_level: u.tier_level ?? null,
      dealer_id: u.dealer_id ?? null,
      sub_dealer_id: u.sub_dealer_id ?? null,
      created_by_id: u.created_by_id ?? null,
      parent_dealer_id: u.parent_dealer_id ?? null,
      account_status: u.account_status ?? 'ACTIVE',
      name,
      phone: String(u.phone || ''),
      email: uname.includes('@') ? uname : `${uname || 'agent'}@youthnet.pk`,
      assignedArea: String(u.area || 'Saddar Node'),
      status,
      cashInHand,
      totalCollectedToday: collectedToday,
      activeTicketsAssigned,
      baseSalary,
      advanceSalaryTaken: Math.max(advanceBalance, advTakenFromTxns),
      advanceSalaryReturned: Math.max(0, Math.max(advanceBalance, advTakenFromTxns) - advanceBalance),
      totalCashCollected: totalCollectedFromTxns,
      totalHandedOver,
      advanceBalance,
      netPayable,
      totalSalaryPaid,
      expensesRecorded,
    };
  });
}

/**
 * Extracts a YYYY-MM-DD string from an ISO date or timestamp string.
 */
export function extractYmdString(raw?: string | null): string | null {
  const clean = String(raw || '').trim();
  if (!clean) return null;
  const ymdMatch = clean.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymdMatch) {
    return `${ymdMatch[1]}-${ymdMatch[2]}-${ymdMatch[3]}`;
  }
  const d = new Date(clean);
  if (Number.isNaN(d.getTime())) return null;
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Extracts day-of-month anchor (1..31) prioritizing `installation_date` first,
 * then `billing_anchor_day`, `created_at`, `expiry_date`, or PKT today.
 */
export function computeBillingAnchorDay(sub: {
  billing_anchor_day?: number | null;
  installation_date?: string | null;
  created_at?: string | null;
  expiry_date?: string | null;
}): number {
  return resolveInstallationAnchorDay({
    installationDate: sub.installation_date,
    billingAnchorDay: sub.billing_anchor_day,
    createdAt: sub.created_at,
    expiryDate: sub.expiry_date,
  });
}

/**
 * Builds YYYY-MM-DD for the given year & 0-indexed month, clamping anchorDay to month's max days
 * (e.g. Jan 31 -> Feb 28/29, Mar 31 -> Apr 30).
 */
export function buildCycleDateString(year: number, monthIndex0: number, anchorDay: number): string {
  const lastDay = new Date(year, monthIndex0 + 1, 0).getDate();
  const clampedDay = Math.min(Math.max(1, anchorDay), lastDay);
  const mm = String(monthIndex0 + 1).padStart(2, '0');
  const dd = String(clampedDay).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

/**
 * Adds N true calendar months to a date (or YYYY-MM-DD string), anchored to anchorDayOverride
 * (clamping to the last day of shorter months such as Feb 28/29 or Apr 30).
 */
export function addCalendarMonthsYmd(
  baseDate: string | Date,
  monthsToAdd: number = 1,
  anchorDayOverride?: number
): string {
  return addCalendarMonths(baseDate, monthsToAdd, anchorDayOverride);
}

/**
 * Calculates the subscriber's first/next due date as +1 calendar month from installation_date.
 */
export function computeNextBillingDateFromInstall(
  installationDate?: string | null,
  anchorDayOverride?: number
): string {
  const baseYmd = extractYmdString(installationDate) || getTodayPktDateKey();
  const anchor = anchorDayOverride ?? computeBillingAnchorDay({ installation_date: baseYmd });
  return addCalendarMonthsYmd(baseYmd, 1, anchor);
}

export const MAX_AUTO_DUE_DATE_FUTURE_DAYS = 35;

/**
 * Adds whole calendar days to a YYYY-MM-DD date string (UTC-safe, no DST drift).
 */
export function addDaysToYmd(baseYmd: string, days: number): string {
  const clean = extractYmdString(baseYmd) || new Date().toISOString().slice(0, 10);
  const [y, m, d] = clean.split('-').map((n) => parseInt(n, 10));
  const utcMs = Date.UTC(y, m - 1, d) + Math.round(days) * 86_400_000;
  return new Date(utcMs).toISOString().slice(0, 10);
}

export type BillingCycleMode = 'fixed_day' | 'rolling_31';

export function formatOrdinalDay(day: number): string {
  const d = Math.max(1, Math.min(31, Math.floor(Number(day) || 1)));
  if (d >= 11 && d <= 13) return `${d}th`;
  switch (d % 10) {
    case 1:
      return `${d}st`;
    case 2:
      return `${d}nd`;
    case 3:
      return `${d}rd`;
    default:
      return `${d}th`;
  }
}

/**
 * Resolves a subscriber's effective Monthly Billing Cycle (mode + cycleDay):
 * - Checks explicit subscriber `billing_cycle_mode` (or `permissions.billing_cycle_mode`)
 * - Supports `billing_anchor_day === 0` fallback convention for `'rolling_31'`
 * - Falls back to provided global settings (`fixed_day` + `billingCycleDay` or `rolling_31`)
 */
export function resolveSubscriberBillingCycle(
  sub?: {
    billing_cycle_mode?: string | null;
    billing_anchor_day?: number | null;
    installation_date?: string | null;
    created_at?: string | null;
    expiry_date?: string | null;
    permissions?: Record<string, any> | null;
  } | null,
  globalDefaults?: { billingCycleMode?: BillingCycleMode; billingCycleDay?: number } | null
): { mode: BillingCycleMode; cycleDay: number; source: 'subscriber' | 'global' } {
  const rawMode = String(
    sub?.billing_cycle_mode ?? (sub?.permissions as any)?.billing_cycle_mode ?? ''
  )
    .trim()
    .toLowerCase();

  // Single Source of Truth: if installation_date exists, its day is ALWAYS the cycle anchor day.
  const installYmd = extractYmdString(sub?.installation_date);
  const installDay = installYmd ? parseInt(installYmd.slice(8, 10), 10) : NaN;
  const hasInstallDay = Number.isFinite(installDay) && installDay >= 1 && installDay <= 31;

  if (rawMode === 'rolling_31' || rawMode === 'rolling' || rawMode === 'calendar_month') {
    const fallbackYmd = extractYmdString(sub?.expiry_date || sub?.created_at);
    const derivedFromDates = fallbackYmd ? parseInt(fallbackYmd.slice(8, 10), 10) : NaN;
    const rawAnchor = Number(sub?.billing_anchor_day);
    const day = hasInstallDay
      ? installDay
      : Number.isFinite(derivedFromDates) && derivedFromDates >= 1 && derivedFromDates <= 31
        ? derivedFromDates
        : Number.isFinite(rawAnchor) && rawAnchor >= 1 && rawAnchor <= 31
          ? Math.floor(rawAnchor)
          : computeBillingAnchorDay(sub || {});
    return { mode: 'rolling_31', cycleDay: day, source: 'subscriber' };
  }

  if (rawMode === 'fixed_day' || rawMode === 'fixed') {
    const explicitDay = Number(
      sub?.billing_anchor_day ?? (sub?.permissions as any)?.billing_cycle_day
    );
    const cycleDay = hasInstallDay
      ? installDay
      : Number.isFinite(explicitDay) && explicitDay >= 1 && explicitDay <= 31
        ? Math.floor(explicitDay)
        : computeBillingAnchorDay(sub || {});
    return { mode: 'fixed_day', cycleDay, source: 'subscriber' };
  }

  // Fallback sentinel: billing_anchor_day === 0 indicates rolling_31 when billing_cycle_mode column is absent
  if (sub && sub.billing_anchor_day !== null && sub.billing_anchor_day !== undefined && Number(sub.billing_anchor_day) === 0) {
    return {
      mode: 'rolling_31',
      cycleDay: hasInstallDay
        ? installDay
        : computeBillingAnchorDay({ ...sub, billing_anchor_day: null }),
      source: 'subscriber',
    };
  }

  const fallbackYmd = extractYmdString(sub?.expiry_date || sub?.created_at);
  const derivedFromDates = fallbackYmd ? parseInt(fallbackYmd.slice(8, 10), 10) : NaN;
  const explicitAnchor = Number(sub?.billing_anchor_day);
  const hasExplicitAnchor = Number.isFinite(explicitAnchor) && explicitAnchor >= 1 && explicitAnchor <= 31;

  const fallbackMode: BillingCycleMode =
    globalDefaults?.billingCycleMode === 'fixed_day' ? 'fixed_day' : 'rolling_31';
  const globalDay = Number(globalDefaults?.billingCycleDay);
  const fallbackDay = hasInstallDay
    ? installDay
    : fallbackMode === 'rolling_31' && Number.isFinite(derivedFromDates) && derivedFromDates >= 1 && derivedFromDates <= 31
      ? derivedFromDates
      : hasExplicitAnchor
        ? Math.floor(explicitAnchor)
        : Number.isFinite(globalDay) && globalDay >= 1 && globalDay <= 31 && fallbackMode === 'fixed_day'
          ? Math.floor(globalDay)
          : computeBillingAnchorDay(sub || {});

  return { mode: fallbackMode, cycleDay: fallbackDay, source: hasInstallDay || hasExplicitAnchor ? 'subscriber' : 'global' };
}

/**
 * Computes the next billing due date for Shift +1M or pre-expiry auto-billing
 * strictly anchored to the subscriber's installation_date / cycleDay.
 */
export function computeNextCycleDueDate(
  baseDueYmd: string,
  sub?: Parameters<typeof resolveSubscriberBillingCycle>[0],
  globalDefaults?: Parameters<typeof resolveSubscriberBillingCycle>[1]
): { nextDueDate: string; mode: BillingCycleMode; cycleDay: number } {
  const cleanBase = extractYmdString(baseDueYmd) || getTodayPktDateKey();
  const { mode, cycleDay } = resolveSubscriberBillingCycle(sub, globalDefaults);
  const installYmd = extractYmdString(sub?.installation_date);
  const effectiveAnchor = installYmd
    ? parseInt(installYmd.slice(8, 10), 10)
    : cycleDay >= 1 && cycleDay <= 31
      ? cycleDay
      : undefined;
  const nextDueDate = addOneCalendarMonth(cleanBase, effectiveAnchor);
  return {
    nextDueDate,
    mode,
    cycleDay: effectiveAnchor ?? (Number(nextDueDate.slice(8, 10)) || cycleDay),
  };
}

/**
 * Signed whole-day difference: targetYmd - refTodayYmd.
 */
export function diffDaysBetweenYmd(targetYmd: string, refTodayYmd: string): number {
  const t = extractYmdString(targetYmd);
  const r = extractYmdString(refTodayYmd);
  if (!t || !r) return 0;
  const [ty, tm, td] = t.split('-').map((n) => parseInt(n, 10));
  const [ry, rm, rd] = r.split('-').map((n) => parseInt(n, 10));
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(ry, rm - 1, rd)) / 86_400_000);
}

/**
 * Returns the maximum allowed YYYY-MM-DD date for automatic shifts/CRON (today + 35 days).
 */
export function getMaxAllowedAutoDueDateYmd(
  refDate: Date | string = new Date(),
  maxFutureDays: number = MAX_AUTO_DUE_DATE_FUTURE_DAYS
): string {
  const todayYmd =
    typeof refDate === 'string'
      ? extractYmdString(refDate) || new Date().toISOString().slice(0, 10)
      : extractYmdString(refDate.toISOString()) || refDate.toISOString().slice(0, 10);
  return addDaysToYmd(todayYmd, maxFutureDays);
}

/**
 * Returns true when targetYmd is strictly more than maxFutureDays (default 35) past today.
 */
export function exceedsMaxAutoFutureDays(
  targetYmd: string,
  refDate: Date | string = new Date(),
  maxFutureDays: number = MAX_AUTO_DUE_DATE_FUTURE_DAYS
): boolean {
  const cleanTarget = extractYmdString(targetYmd);
  if (!cleanTarget) return false;
  const maxYmd = getMaxAllowedAutoDueDateYmd(refDate, maxFutureDays);
  return cleanTarget > maxYmd;
}

export function getCycleYearMonth(date: Date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  return `${yyyy}-${mm}`;
}

export function doesInvoiceCoverMonth(inv: Partial<SupabaseInvoice>, targetYm: string): boolean {
  const invNo = String(inv.invoice_no || '').toUpperCase();
  if (invNo.startsWith('INV-MAT-')) return false;
  const compactYm = targetYm.replace('-', '');
  if (invNo.startsWith(`INV-${compactYm}-`)) return true;
  if (String(inv.due_date || '').slice(0, 7) === targetYm) return true;
  if (String(inv.created_at || '').slice(0, 7) === targetYm) return true;
  return false;
}

/**
 * Resolves the effective calendar-month anniversary next_billing_date for a subscriber:
 * - Honors explicit `next_billing_date` if stored on the subscriber record
 * - Otherwise derives +1 calendar month from `installation_date || created_at`, advancing through
 *   prior months if installed >1 month ago and adjusting +1 month if the current cycle invoice is already PAID.
 */
export function resolveSubscriberAnniversaryNextDue(
  sub: Partial<SupabasePortalUser>,
  subscriberInvoices: Array<Partial<SupabaseInvoice>> = [],
  refDate: Date = new Date()
): { anchorDay: number; nextBillingDate: string } {
  const refTodayYmd = toPktDateKey(refDate.toISOString()) || getTodayPktDateKey();
  const currentYm = refTodayYmd.slice(0, 7);
  const anchorDay = resolveInstallationAnchorDay({
    installationDate: sub.installation_date,
    billingAnchorDay: sub.billing_anchor_day,
    createdAt: sub.created_at,
    expiryDate: sub.expiry_date,
    fallbackDate: refTodayYmd,
  });

  const directExpiry = extractYmdString(sub.expiry_date);
  const explicitNext = extractYmdString((sub as any).next_billing_date);
  if (directExpiry) {
    return {
      anchorDay: sub.installation_date ? anchorDay : (Number(directExpiry.slice(8, 10)) || anchorDay),
      nextBillingDate: directExpiry,
    };
  }
  if (explicitNext) {
    return {
      anchorDay: sub.installation_date ? anchorDay : (Number(explicitNext.slice(8, 10)) || anchorDay),
      nextBillingDate: explicitNext,
    };
  }

  const hasPaidMonth = (ym: string) =>
    subscriberInvoices.some((inv) => {
      const bal = Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0));
      const isPaid = String(inv.status || '').toUpperCase() === 'PAID' || bal <= 0;
      return isPaid && (doesInvoiceCoverMonth(inv, ym) || String(inv.paid_at || '').slice(0, 7) === ym);
    });

  const installYmd = extractYmdString(sub.installation_date || sub.created_at);
  if (installYmd) {
    const installYm = installYmd.slice(0, 7);
    if (installYm >= currentYm) {
      if (hasPaidMonth(installYm)) {
        return {
          anchorDay,
          nextBillingDate: addCalendarMonthsYmd(installYmd, 1, anchorDay),
        };
      }
      return { anchorDay, nextBillingDate: installYmd };
    }
  }

  // Installed in an earlier month: due date in target billing month IS the installation_date day
  const currentCycleDue = resolveInvoiceDueDateFromInstallation({
    installationDate: sub.installation_date,
    billingAnchorDay: anchorDay,
    createdAt: sub.created_at,
    expiryDate: sub.expiry_date,
    targetYearMonth: currentYm,
    referenceDate: refTodayYmd,
  });
  if (hasPaidMonth(currentYm)) {
    const nextDue = addCalendarMonthsYmd(currentCycleDue, 1, anchorDay);
    return { anchorDay, nextBillingDate: nextDue };
  }
  return { anchorDay, nextBillingDate: currentCycleDue };
}

export interface AnniversaryCronSummary {
  cycleMonth: string;
  scanned: number;
  generatedCount: number;
  skippedExisting: number;
  skippedUpcomingAnchor: number;
  totalBilled: number;
  generatedInvoices: SupabaseInvoice[];
}

let lastAutoAnniversaryRunAt = 0;

/**
 * Calendar-Month Anniversary Billing Model:
 * When today >= next_billing_date, bills active subscribers monthly on their exact anchor day
 * (clamping shorter months like Feb 28/29 and Apr 30), skips YYYY-MM cycles already in `invoices`,
 * and advances `next_billing_date` by +1 calendar month anchored to `billing_anchor_day`.
 */
export async function runAnniversaryInvoicingCron(
  supabase: SupabaseClient,
  options?: { force?: boolean; refDate?: Date }
): Promise<AnniversaryCronSummary> {
  const now = options?.refDate || new Date();
  const cycleMonth = getCycleYearMonth(now);
  const todayYmd = toPktDateKey(now.toISOString()) || getTodayPktDateKey();

  if (!options?.force) {
    const ts = Date.now();
    if (ts - lastAutoAnniversaryRunAt < 25_000) {
      return {
        cycleMonth,
        scanned: 0,
        generatedCount: 0,
        skippedExisting: 0,
        skippedUpcomingAnchor: 0,
        totalBilled: 0,
        generatedInvoices: [],
      };
    }
    lastAutoAnniversaryRunAt = ts;
  }

  const [{ data: clients }, { data: existingInvoices }, unbilledMaterialsMap, fieldLogsIndex] = await Promise.all([
    supabase.from('portal_users').select('*').eq('role', 'CLIENT'),
    supabase
      .from('invoices')
      .select('id, invoice_no, subscriber_username, billing_group_id, amount, paid_amount, status, due_date, cycle_day, paid_at, created_at'),
    fetchUnbilledMaterialChargesMap(supabase),
    fetchUnbilledFieldMaterialLogsIndex(supabase),
  ]);

  const activeClients = ((clients || []) as SupabasePortalUser[]).filter((c) => {
    const st = String(c.account_status || 'ACTIVE').toUpperCase();
    const bil = String(c.billing_status || 'ACTIVE').toUpperCase();
    if ((c as any).is_suspended === true) return false;
    if (st === 'SUSPENDED' || st === 'DELETED' || st === 'EXPIRED' || st === 'PENDING_RECHARGE') {
      return false;
    }
    if (bil === 'PENDING_RECHARGE' || bil === 'SUSPENDED_EXPIRED') {
      return false;
    }
    return true;
  });

  const allInvoices = (existingInvoices || []) as SupabaseInvoice[];
  const invoicesByUser = new Map<string, SupabaseInvoice[]>();
  const invoicedMonthKeys = new Set<string>();
  const invoicedGroupMonthKeys = new Set<string>();

  for (const inv of allInvoices) {
    const uname = String(inv.subscriber_username || '').trim().toLowerCase();
    const grpId = String((inv as any).billing_group_id || '').trim();
    const invNoUpper = String(inv.invoice_no || '').trim().toUpperCase();
    if (invNoUpper.startsWith('INV-MAT-')) continue;

    if (uname) {
      const arr = invoicesByUser.get(uname) || [];
      arr.push(inv);
      invoicesByUser.set(uname, arr);
    }

    const markMonth = (ym: string) => {
      if (uname) invoicedMonthKeys.add(`${uname}::${ym}`);
      if (grpId) invoicedGroupMonthKeys.add(`${grpId}::${ym}`);
    };

    if (doesInvoiceCoverMonth(inv, cycleMonth)) {
      markMonth(cycleMonth);
    }
    const dueYm = String(inv.due_date || '').slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(dueYm)) {
      markMonth(dueYm);
    }
    const createdYm = String(inv.created_at || '').slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(createdYm)) {
      markMonth(createdYm);
    }
    const invNoYmMatch = invNoUpper.match(/^INV-(\d{4})(\d{2})-/);
    if (invNoYmMatch) {
      markMonth(`${invNoYmMatch[1]}-${invNoYmMatch[2]}`);
    }
  }

  const groupedAccounts = groupAccountsByBillingGroup(activeClients);
  const toInsert: Array<Record<string, any>> = [];
  const pendingMaterialLinks: Array<{
    invoiceNo: string;
    fieldMaterialIds: string[];
    inventoryLogIds: string[];
    invoiceItems: ConsolidatedInvoiceItemDraft[];
  }> = [];
  const waConsolidatedByInvoiceNo = new Map<string, { items: WhatsAppConsolidatedLineItem[]; baseTotal: number; matTotal: number }>();
  const subscriberAdvances: Array<{ id: string; anchorDay: number | null; nextBillingDate: string }> = [];
  let skippedExisting = 0;
  let skippedUpcomingAnchor = 0;
  const nowIso = now.toISOString();

  for (const group of groupedAccounts) {
    const members = group.members.filter((m) => String(m.username || '').trim() !== '');
    if (members.length === 0) continue;
    const primarySub = members[0];
    const primaryUname = String(primarySub.username || '').trim().toLowerCase();

    const groupInvoices = members.flatMap(
      (m) => invoicesByUser.get(String(m.username || '').trim().toLowerCase()) || []
    );
    const { anchorDay, nextBillingDate } = resolveSubscriberAnniversaryNextDue(primarySub, groupInvoices, now);
    const billingYm = nextBillingDate.slice(0, 7);
    const compactBillingYm = billingYm.replace('-', '');

    const alreadyInvoicedForPeriod =
      (group.billingGroupId && invoicedGroupMonthKeys.has(`${group.billingGroupId}::${billingYm}`)) ||
      members.some((m) => {
        const u = String(m.username || '').trim().toLowerCase();
        return (
          invoicedMonthKeys.has(`${u}::${billingYm}`) ||
          (invoicesByUser.get(u) || []).some((inv) => doesInvoiceCoverMonth(inv, billingYm))
        );
      });

    if (alreadyInvoicedForPeriod) {
      skippedExisting++;
      for (const m of members) {
        if (!m.id) continue;
        const storedNextYmd = extractYmdString((m as any).next_billing_date);
        const subExpiryYmd = extractYmdString(m.expiry_date);
        if (subExpiryYmd && subExpiryYmd > todayYmd) {
          if (storedNextYmd !== subExpiryYmd) {
            subscriberAdvances.push({
              id: m.id,
              anchorDay,
              nextBillingDate: subExpiryYmd,
            });
          }
          continue;
        }
        if (storedNextYmd && storedNextYmd <= todayYmd) {
          const candidateAdvance = addCalendarMonthsYmd(nextBillingDate, 1, anchorDay);
          const candidateYm = candidateAdvance.slice(0, 7);
          const mUname = String(m.username || '').trim().toLowerCase();
          const candidateAlreadyInvoiced =
            invoicedMonthKeys.has(`${mUname}::${candidateYm}`) ||
            (invoicesByUser.get(mUname) || []).some((inv) => doesInvoiceCoverMonth(inv, candidateYm));
          if (
            !exceedsMaxAutoFutureDays(candidateAdvance, now, MAX_AUTO_DUE_DATE_FUTURE_DAYS) &&
            !candidateAlreadyInvoiced
          ) {
            subscriberAdvances.push({
              id: m.id,
              anchorDay,
              nextBillingDate: candidateAdvance,
            });
          }
        }
      }
      continue;
    }

    if (
      todayYmd < nextBillingDate ||
      exceedsMaxAutoFutureDays(nextBillingDate, now, MAX_AUTO_DUE_DATE_FUTURE_DAYS)
    ) {
      skippedUpcomingAnchor++;
      continue;
    }

    const pkgItems: ConsolidatedInvoiceItemDraft[] = [];
    for (const m of members) {
      const rate =
        Number(m.monthly_fee) > 0
          ? Number(m.monthly_fee)
          : resolvePackageRate(
              m.package_profile_name || m.original_package_profile || m.package_speed || undefined
            );
      if (rate <= 0) continue;
      pkgItems.push(
        buildMonthlyPackageInvoiceItem({
          account: m,
          packagePrice: Math.round(rate),
          packageName: m.package_profile_name || m.original_package_profile || m.package_speed || 'Fiber Broadband',
        })
      );
    }

    if (pkgItems.length === 0) continue;

    const groupMaterials = collectUnbilledMaterialsForGroup({
      members,
      fieldLogsIndex,
      inventoryLogsByUsername: unbilledMaterialsMap,
    });
    const allLineItems: ConsolidatedInvoiceItemDraft[] = [...pkgItems, ...groupMaterials.lineItems];
    const packageTotal = sumInvoiceItemAmounts(pkgItems);
    const matAmt = Math.round(groupMaterials.totalMaterialAmount);
    const totalAmountWithItems = sumInvoiceItemAmounts(allLineItems);

    const invoiceNo = `INV-${compactBillingYm}-${Math.floor(1000 + Math.random() * 9000)}`;
    if (group.billingGroupId) invoicedGroupMonthKeys.add(`${group.billingGroupId}::${billingYm}`);
    for (const m of members) {
      const u = String(m.username || '').trim().toLowerCase();
      if (u) invoicedMonthKeys.add(`${u}::${billingYm}`);
    }

    const anchoredInvoiceDueDate = resolveInvoiceDueDateFromInstallation({
      installationDate: primarySub.installation_date,
      billingAnchorDay: anchorDay,
      createdAt: primarySub.created_at,
      expiryDate: nextBillingDate,
      targetYearMonth: billingYm,
      referenceDate: todayYmd,
    });

    const noteParts: string[] = [];
    if (matAmt > 0) {
      noteParts.push(formatMaterialChargesNoteSegment(matAmt, groupMaterials.summaryLabel));
    }
    if (members.length > 1 || group.billingGroupId) {
      noteParts.push(formatConsolidatedItemsNoteTag(allLineItems));
    }
    const mergedNotes = noteParts.filter(Boolean).join(' ') || undefined;

    toInsert.push({
      invoice_no: invoiceNo,
      subscriber_username: primaryUname,
      ...(group.billingGroupId ? { billing_group_id: group.billingGroupId } : {}),
      assigned_agent_id: null,
      assigned_agent_name: null,
      amount: totalAmountWithItems,
      base_amount: packageTotal,
      ...(matAmt > 0 ? { material_charges: matAmt } : {}),
      net_amount: totalAmountWithItems,
      ...(mergedNotes ? { notes: mergedNotes } : {}),
      paid_amount: 0,
      status: 'DUE',
      due_date: anchoredInvoiceDueDate,
      cycle_day: anchorDay,
      created_at: nowIso,
    });

    pendingMaterialLinks.push({
      invoiceNo,
      fieldMaterialIds: groupMaterials.fieldMaterialIds,
      inventoryLogIds: groupMaterials.inventoryLogIds,
      invoiceItems: allLineItems,
    });

    waConsolidatedByInvoiceNo.set(invoiceNo, {
      baseTotal: packageTotal,
      matTotal: matAmt,
      items: allLineItems.map((i) => ({
        itemType: i.item_type,
        accountLabel: i.account_label || null,
        username: i.subscriber_username || null,
        description: i.description,
        amount: i.amount,
      })),
    });

    const candidateAdvance = addCalendarMonthsYmd(anchoredInvoiceDueDate, 1, anchorDay);
    const candidateYm = candidateAdvance.slice(0, 7);
    for (const m of members) {
      if (!m.id) continue;
      const mUname = String(m.username || '').trim().toLowerCase();
      const candidateAlreadyInvoiced =
        invoicedMonthKeys.has(`${mUname}::${candidateYm}`) ||
        (invoicesByUser.get(mUname) || []).some((inv) => doesInvoiceCoverMonth(inv, candidateYm));

      if (
        !exceedsMaxAutoFutureDays(candidateAdvance, now, MAX_AUTO_DUE_DATE_FUTURE_DAYS) &&
        !candidateAlreadyInvoiced
      ) {
        subscriberAdvances.push({
          id: m.id,
          anchorDay,
          nextBillingDate: candidateAdvance,
        });
      }
    }
  }

  let insertedRows: SupabaseInvoice[] = [];
  if (toInsert.length > 0) {
    let workingBatch = toInsert.map((r) => ({ ...r }));
    let inserted: any = null;
    let error: any = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      const res = await supabase.from('invoices').insert(workingBatch).select();
      inserted = res.data;
      error = res.error;
      if (!error) break;
      const msg = String(error.message || '');
      const m =
        msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
        msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+/i);
      const col = m?.[1];
      if (col && ['base_amount', 'material_charges', 'net_amount', 'notes', 'billing_group_id'].includes(col)) {
        workingBatch = workingBatch.map((row) => {
          const copy = { ...row };
          delete copy[col];
          return copy;
        });
        continue;
      }
      break;
    }
    if (error) {
      throw new Error(`Anniversary invoicing insert failed: ${error.message}`);
    }
    insertedRows = (inserted || []) as SupabaseInvoice[];

    const insertedByNo = new Map<string, SupabaseInvoice>();
    for (const r of insertedRows) {
      insertedByNo.set(String(r.invoice_no || '').trim(), r);
    }
    for (const link of pendingMaterialLinks) {
      const matched = insertedByNo.get(link.invoiceNo);
      if (matched?.id && link.invoiceItems.length > 0) {
        await insertInvoiceItemsSafe(supabase, String(matched.id), link.invoiceItems).catch(() => {});
      }
      if (link.fieldMaterialIds.length > 0) {
        await markFieldMaterialLogsAsBilled(supabase, link.fieldMaterialIds, {
          invoiceId: matched?.id || null,
          invoiceNo: link.invoiceNo,
        }).catch(() => {});
      }
      if (link.inventoryLogIds.length > 0) {
        await markMaterialLogsAsBilled(supabase, link.inventoryLogIds, {
          invoiceId: matched?.id || null,
          invoiceNo: link.invoiceNo,
        }).catch(() => {});
      }
    }
  }

  for (const adv of subscriberAdvances) {
    try {
      const patch: Record<string, any> = {
        next_billing_date: adv.nextBillingDate,
      };
      if (adv.anchorDay && adv.anchorDay >= 1 && adv.anchorDay <= 31) {
        patch.billing_anchor_day = adv.anchorDay;
      }
      const { error } = await supabase
        .from('portal_users')
        .update(patch as any)
        .eq('id', adv.id);
      if (error && isMissingTableOrColumnError(error)) {
        break;
      }
    } catch {
      break;
    }
  }

  const totalBilled = insertedRows.reduce((sum, i) => sum + (Number(i.amount) || 0), 0);

  if (typeof window !== 'undefined' && insertedRows.length > 0) {
    for (const invRow of insertedRows) {
      const rowTotal = Math.round(Number(invRow.amount) || 0);
      const bundle = waConsolidatedByInvoiceNo.get(String(invRow.invoice_no || '').trim());
      const rowMat = bundle ? bundle.matTotal : Math.round(extractMaterialChargesFromInvoice(invRow as any));
      const rowPkg = bundle ? bundle.baseTotal : resolvePackagePriceFromInvoice(invRow as any, rowTotal, rowMat);
      void triggerAutoWhatsAppNotification({
        eventType: 'INVOICE_GENERATED',
        subscriberUsername: invRow.subscriber_username,
        messageVars: {
          username: invRow.subscriber_username,
          invoiceNo: invRow.invoice_no,
          baseAmount: rowPkg,
          materialCharges: rowMat > 0 ? rowMat : undefined,
          amountDue: rowTotal,
          totalAmount: rowTotal,
          dueDate: invRow.due_date,
          packageName: invRow.package_profile || invRow.package_name || 'Fiber Broadband',
          consolidatedItems: bundle?.items || undefined,
        },
      });
    }
  }

  return {
    cycleMonth,
    scanned: activeClients.length,
    generatedCount: insertedRows.length,
    skippedExisting,
    skippedUpcomingAnchor,
    totalBilled,
    generatedInvoices: insertedRows,
  };
}

export type ExpiryBucket = 'expiring_3d' | 'grace_24h' | 'suspended_16' | 'active';

export interface EvaluatedSubscriberExpiry {
  subscriber: SupabasePortalUser;
  username: string;
  anchorDay: number;
  nextBillingDate: string;
  amountDue: number;
  effectiveExpiryMs: number | null;
  graceEndsMs: number | null;
  daysRemaining: number;
  bucket: ExpiryBucket;
  isSyntheticRecord: boolean;
  isExtraGrace?: boolean;
  extraGraceNote?: string | null;
  suspensionReason?: string;
}

export interface PaidSuspendedSubscriberNotice {
  subscriber: SupabasePortalUser;
  username: string;
  isSyntheticRecord: boolean;
  reason: string;
}

export function getSubscriberGraceUntilIso(
  sub?: Partial<SupabasePortalUser> | null
): string | null {
  if (!sub) return null;
  const raw = (sub as any).grace_until || sub.grace_ends_at || null;
  if (!raw) return null;
  const s = String(raw).trim();
  return s || null;
}

export function hasSubscriberActiveGrace(
  sub?: Partial<SupabasePortalUser> | null,
  nowMs: number = Date.now()
): boolean {
  if (!sub) return false;
  const raw = getSubscriberGraceUntilIso(sub);
  if (raw) {
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms)) {
      return ms > nowMs;
    }
  }
  return String(sub.billing_status || '').toUpperCase() === 'GRACE_PERIOD';
}

export function isSubscriberShiftedNextMonth(
  sub?: Partial<SupabasePortalUser> | null,
  inv?: { shifted_to_next_month?: boolean | null } | null
): boolean {
  return Boolean(
    (sub as any)?.shifted_to_next_month === true || inv?.shifted_to_next_month === true
  );
}

export function formatShortGraceDate(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
}

export function isInvoiceOverdueOrGraceExpired(params: {
  status?: string | null;
  amount?: number | null;
  paidAmount?: number | null;
  dueDate?: string | null;
  shiftedToNextMonth?: boolean | null;
  subscriber?: Partial<SupabasePortalUser> | null;
  nowMs?: number;
  todayYmd?: string;
}): boolean {
  const nowMs = params.nowMs ?? Date.now();
  const todayYmd =
    params.todayYmd || extractYmdString(new Date(nowMs).toISOString()) || new Date(nowMs).toISOString().slice(0, 10);

  const st = String(params.status || '').trim().toUpperCase();
  const total = Number(params.amount) || 0;
  const paid = Number(params.paidAmount) || 0;
  const balanceDue = Math.max(0, total - paid);

  if (st === 'PAID' || st === 'CANCELLED' || balanceDue <= 0) {
    return false;
  }

  const sub = params.subscriber || null;
  const dueYmd = extractYmdString(params.dueDate);
  const graceRaw = getSubscriberGraceUntilIso(sub);
  const graceMs = graceRaw ? Date.parse(graceRaw) : NaN;
  const isGraceExpired = !Number.isNaN(graceMs) && graceMs < nowMs;
  const isSuspended = Boolean(
    sub &&
      ((sub as any).is_suspended === true ||
        String(sub.billing_status || '').toUpperCase() === 'SUSPENDED_EXPIRED' ||
        ['EXPIRED', 'SUSPENDED'].includes(String(sub.account_status || '').toUpperCase()))
  );
  const isDueDatePast = Boolean(dueYmd && dueYmd < todayYmd);

  // If shifted to next month with a future due date and not suspended, exempt from overdue
  const isShifted = Boolean(params.shiftedToNextMonth || (sub as any)?.shifted_to_next_month === true);
  if (isShifted && dueYmd && dueYmd >= todayYmd && !isSuspended && !isGraceExpired) {
    return false;
  }

  return Boolean(isDueDatePast || isGraceExpired || isSuspended || st === 'OVERDUE');
}

/**
 * Evaluates live expiry & 24h / Extra Grace period buckets directly from each subscriber's
 * calendar-month anniversary next_billing_date (`installation_date` / `billing_anchor_day`),
 * `grace_until` / `grace_ends_at`, unpaid/partial invoices (`due_amount > 0`),
 * and live MikroTik 16.16.16.0/24 / Expire / disabled state.
 *
 * Guarantees:
 * - Exact Single Source of Truth: `inGrace` and `suspended16` `amountDue` equals exact sum of unpaid invoices.
 * - Paid users (`unpaidInvoiceTotal <= 0`) NEVER appear in `suspended16` or `inGrace` and are returned in `paidSuspendedToRestore`.
 * - Shifted-next-month users (`shifted_to_next_month === true` with upcoming due date) are exempted from suspension.
 */
export function evaluateSubscribersExpiryBuckets(params: {
  subscribers: SupabasePortalUser[];
  allInvoices: SupabaseInvoice[];
  auditLogs?: Array<{
    username?: string | null;
    action_type?: string | null;
    notes?: string | null;
    created_at?: string | null;
  }>;
  cutoffTimePkt?: string;
  graceHours?: number;
  expiryProfileName?: string;
  mikrotikSecrets?: Array<Record<string, any>>;
  mikrotikActive?: Array<Record<string, any>>;
  nowMs?: number;
}): {
  expiring3d: EvaluatedSubscriberExpiry[];
  inGrace: EvaluatedSubscriberExpiry[];
  suspended16: EvaluatedSubscriberExpiry[];
  paidSuspendedToRestore: PaidSuspendedSubscriberNotice[];
} {
  const nowMs = params.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const todayYmd =
    extractYmdString(nowDate.toISOString()) || nowDate.toISOString().slice(0, 10);
  const cutoffPkt = params.cutoffTimePkt || '14:00';
  const graceHours = Math.max(0, Number(params.graceHours ?? 24));
  const threeDaysMs = 3 * 86_400_000;
  const expiryProfLower = String(params.expiryProfileName || 'EXPIRED-16-POOL').trim().toLowerCase();

  // Map subscriber id -> lowercase username so invoices referencing subscriber_id match reliably
  const usernameBySubId = new Map<string, string>();
  for (const sub of params.subscribers || []) {
    const uname = String(sub.username || '').trim().toLowerCase();
    if (sub.id && uname) {
      usernameBySubId.set(String(sub.id), uname);
    }
  }

  // Index latest Extra Grace notes by username from expiry_audit_logs
  const extraGraceAuditByUser = new Map<string, { note: string | null; createdAtMs: number }>();
  for (const log of params.auditLogs || []) {
    const uname = String(log?.username || '').trim().toLowerCase();
    if (!uname) continue;
    if (
      String(log?.action_type || '').toUpperCase() === 'GRACE_EXTENDED' &&
      String(log?.notes || '').includes('[EXTRA_GRACE')
    ) {
      const ts = log?.created_at ? Date.parse(String(log.created_at)) : 0;
      const existing = extraGraceAuditByUser.get(uname);
      if (!existing || ts >= existing.createdAtMs) {
        const rawNote = String(log?.notes || '');
        const noteMatch = rawNote.match(/Note:\s*(.+)$/i);
        extraGraceAuditByUser.set(uname, {
          note: noteMatch ? noteMatch[1].trim() : null,
          createdAtMs: Number.isNaN(ts) ? 0 : ts,
        });
      }
    }
  }

  // Index invoices strictly by subscriber_id (if matched) or lowercase subscriber_username
  const unpaidByUser = new Map<
    string,
    { amountDue: number; earliestDueDate: string | null; cycleDay?: number | null; allShiftedNextMonth: boolean }
  >();
  const invoicesByUser = new Map<string, SupabaseInvoice[]>();

  for (const inv of params.allInvoices || []) {
    const matchedFromId = inv.subscriber_id ? usernameBySubId.get(String(inv.subscriber_id)) : undefined;
    const uname = matchedFromId || String(inv.subscriber_username || '').trim().toLowerCase();
    if (!uname) continue;

    const list = invoicesByUser.get(uname) || [];
    list.push(inv);
    invoicesByUser.set(uname, list);

    const total = Number(inv.amount) || 0;
    const paid = Number(inv.paid_amount) || 0;
    const balance = Math.max(0, total - paid);
    const status = String(inv.status || '').toUpperCase();

    if (status === 'PAID' || status === 'CANCELLED' || balance <= 0) {
      continue;
    }

    const prev = unpaidByUser.get(uname) || {
      amountDue: 0,
      earliestDueDate: null,
      cycleDay: null,
      allShiftedNextMonth: true,
    };
    prev.amountDue += balance;
    if (inv.shifted_to_next_month !== true) {
      prev.allShiftedNextMonth = false;
    }
    if (inv.due_date && (!prev.earliestDueDate || inv.due_date < prev.earliestDueDate)) {
      prev.earliestDueDate = inv.due_date;
      prev.cycleDay = inv.cycle_day;
    }
    unpaidByUser.set(uname, prev);
  }

  // Index MikroTik secrets & active sessions
  const mkSecretByUser = new Map<string, Record<string, any>>();
  for (const sec of params.mikrotikSecrets || []) {
    const key = String(sec?.name || sec?.user || '').trim().toLowerCase();
    if (key) mkSecretByUser.set(key, sec);
  }

  const mkActiveByUser = new Map<string, Record<string, any>>();
  for (const act of params.mikrotikActive || []) {
    const key = String(act?.name || act?.user || '').trim().toLowerCase();
    if (key) mkActiveByUser.set(key, act);
  }

  // Build unified candidate list (portal_users + unpaid-invoice users + 16.16.16/expired MikroTik secrets)
  const candidates = new Map<string, { sub: SupabasePortalUser; isSynthetic: boolean }>();

  for (const sub of params.subscribers || []) {
    const uname = String(sub.username || '').trim().toLowerCase();
    if (!uname) continue;
    candidates.set(uname, { sub, isSynthetic: false });
  }

  for (const [uname, unpaid] of unpaidByUser.entries()) {
    if (candidates.has(uname)) continue;
    const sec = mkSecretByUser.get(uname);
    candidates.set(uname, {
      isSynthetic: true,
      sub: {
        id: `inv-user:${uname}`,
        username: uname,
        full_name: sec?.name || uname,
        role: 'CLIENT',
        phone: '',
        area: 'Saddar Node',
        account_status: 'ACTIVE',
        billing_status: 'ACTIVE',
        package_speed: sec?.profile || 'Fiber Broadband',
        package_profile_name: sec?.profile || 'Fiber Broadband',
        monthly_fee: unpaid.amountDue,
        expiry_date: unpaid.earliestDueDate || undefined,
        shifted_to_next_month: unpaid.allShiftedNextMonth,
        created_at: new Date().toISOString(),
      },
    });
  }

  const isExpiredProfile = (prof?: string | null) => {
    const p = String(prof || '').trim().toLowerCase();
    return Boolean(
      p &&
        (p === expiryProfLower ||
          p === 'expire' ||
          p === 'expired' ||
          p.includes('expired') ||
          p.includes('16-pool') ||
          p.includes('walled'))
    );
  };

  for (const [uname, act] of mkActiveByUser.entries()) {
    const ip = String(act?.address || '').trim();
    if (!ip.startsWith('16.16.16.') || candidates.has(uname)) continue;
    const sec = mkSecretByUser.get(uname);
    candidates.set(uname, {
      isSynthetic: true,
      sub: {
        id: `mk-user:${uname}`,
        username: uname,
        full_name: sec?.name || uname,
        role: 'CLIENT',
        phone: '',
        area: 'Saddar Node',
        account_status: 'EXPIRED',
        billing_status: 'SUSPENDED_EXPIRED',
        package_speed: sec?.profile || 'Expire',
        package_profile_name: sec?.profile || 'Expire',
        monthly_fee: 0,
        created_at: new Date().toISOString(),
      },
    });
  }

  for (const [uname, sec] of mkSecretByUser.entries()) {
    if (candidates.has(uname)) continue;
    if (isExpiredProfile(sec?.profile) || sec?.disabled === 'true' || sec?.disabled === true) {
      candidates.set(uname, {
        isSynthetic: true,
        sub: {
          id: `mk-user:${uname}`,
          username: uname,
          full_name: sec?.name || uname,
          role: 'CLIENT',
          phone: '',
          area: 'Saddar Node',
          account_status: 'EXPIRED',
          billing_status: 'SUSPENDED_EXPIRED',
          package_speed: sec?.profile || 'Expire',
          package_profile_name: sec?.profile || 'Expire',
          monthly_fee: 0,
          created_at: new Date().toISOString(),
        },
      });
    }
  }

  const expiring3d: EvaluatedSubscriberExpiry[] = [];
  const inGrace: EvaluatedSubscriberExpiry[] = [];
  const suspended16: EvaluatedSubscriberExpiry[] = [];
  const paidSuspendedToRestore: PaidSuspendedSubscriberNotice[] = [];

  for (const [uname, entry] of candidates.entries()) {
    const { sub, isSynthetic } = entry;
    const subInvoices = invoicesByUser.get(uname) || [];
    const unpaid = unpaidByUser.get(uname);
    const { anchorDay, nextBillingDate } = resolveSubscriberAnniversaryNextDue(sub, subInvoices, nowDate);
    const sec = mkSecretByUser.get(uname);
    const act = mkActiveByUser.get(uname);

    // Exact sum of unpaid invoices from `invoices` table (Single Source of Truth)
    const unpaidInvoiceTotal = unpaid ? Math.max(0, unpaid.amountDue) : 0;
    const hasUnpaidDue = unpaidInvoiceTotal > 0;
    const upcomingReferenceAmount = hasUnpaidDue
      ? unpaidInvoiceTotal
      : Number(sub.monthly_fee) > 0
      ? Number(sub.monthly_fee)
      : resolvePackageRate(sub.package_profile_name || sub.package_speed || sec?.profile);

    const billingStatus = String(sub.billing_status || '').toUpperCase();
    const accountStatus = String(sub.account_status || 'ACTIVE').toUpperCase();
    const isSuspendedFlag = (sub as any).is_suspended === true;
    const isMkSuspendedIp = String(act?.address || '').startsWith('16.16.16.');
    const isMkExpiredProfile = isExpiredProfile(sec?.profile);
    const isMkDisabled = sec?.disabled === 'true' || sec?.disabled === true;

    const hasSuspensionMarker =
      isSuspendedFlag ||
      billingStatus === 'SUSPENDED_EXPIRED' ||
      accountStatus === 'EXPIRED' ||
      accountStatus === 'SUSPENDED' ||
      isMkSuspendedIp ||
      isMkExpiredProfile ||
      isMkDisabled;

    // 0. Paid Users Guard: NEVER show paid users with valid future expiry in Suspended or Grace.
    // Flag ONLY truly active paid users (NOT new PENDING_RECHARGE accounts with expired/now expiry_date)
    // that still have DB/MikroTik suspension markers for auto-restore.
    const isPendingInitialRecharge =
      billingStatus === 'PENDING_RECHARGE' || accountStatus === 'PENDING_RECHARGE';
    const rawSubExpiryMs = sub.expiry_date
      ? parseExpiryDateWithCutoffMs(sub.expiry_date, cutoffPkt)
      : null;
    const hasValidFutureValidity = rawSubExpiryMs !== null && rawSubExpiryMs > nowMs;

    if (!hasUnpaidDue && hasSuspensionMarker && !isPendingInitialRecharge && hasValidFutureValidity) {
      paidSuspendedToRestore.push({
        subscriber: sub,
        username: uname,
        isSyntheticRecord: isSynthetic,
        reason: isMkSuspendedIp
          ? `Paid subscriber still active in ${act?.address}`
          : isMkExpiredProfile
          ? `Paid subscriber still on MikroTik profile ${sec?.profile}`
          : isMkDisabled
          ? 'Paid subscriber secret still disabled in MikroTik'
          : 'Paid subscriber still marked suspended in DB',
      });
    }

    const subExplicitNextYmd = extractYmdString((sub as any).next_billing_date);
    const isShiftedNextMonth = Boolean(
      ((sub as any).shifted_to_next_month === true && (!subExplicitNextYmd || subExplicitNextYmd > todayYmd)) ||
        (unpaid?.allShiftedNextMonth && (!unpaid.earliestDueDate || unpaid.earliestDueDate > todayYmd))
    );

    const effectiveNextBillingDate =
      unpaid?.earliestDueDate && unpaid.earliestDueDate < nextBillingDate
        ? unpaid.earliestDueDate
        : nextBillingDate;

    const effectiveExpiryMs = parseExpiryDateWithCutoffMs(effectiveNextBillingDate, cutoffPkt);

    // 0b. Exempt subscribers shifted to next month from Suspended & Grace until shifted due date arrives
    if (isShiftedNextMonth) {
      if (effectiveExpiryMs !== null && nowMs < effectiveExpiryMs && effectiveExpiryMs <= nowMs + threeDaysMs) {
        const daysRemaining = Math.max(0, Math.ceil((effectiveExpiryMs - nowMs) / 86_400_000));
        expiring3d.push({
          subscriber: sub,
          username: uname,
          anchorDay,
          nextBillingDate: effectiveNextBillingDate,
          amountDue: upcomingReferenceAmount,
          effectiveExpiryMs,
          graceEndsMs: effectiveExpiryMs + graceHours * 3_600_000,
          daysRemaining,
          bucket: 'expiring_3d',
          isSyntheticRecord: isSynthetic,
        });
      }
      continue;
    }

    // 1. Check explicit DB or MikroTik suspension state (ONLY if unpaidInvoiceTotal > 0!)
    if (hasUnpaidDue && hasSuspensionMarker) {
      const fallbackExpMs = parseExpiryDateWithCutoffMs(
        unpaid?.earliestDueDate || effectiveNextBillingDate || sub.expiry_date,
        cutoffPkt
      );
      suspended16.push({
        subscriber: sub,
        username: uname,
        anchorDay,
        nextBillingDate: effectiveNextBillingDate,
        amountDue: unpaidInvoiceTotal,
        effectiveExpiryMs: fallbackExpMs,
        graceEndsMs: fallbackExpMs ? fallbackExpMs + graceHours * 3_600_000 : null,
        daysRemaining: 0,
        bucket: 'suspended_16',
        isSyntheticRecord: isSynthetic,
        suspensionReason: isMkSuspendedIp
          ? `Active IP ${act?.address}`
          : isMkExpiredProfile
          ? `MikroTik Profile: ${sec?.profile}`
          : isMkDisabled
          ? 'MikroTik Secret Disabled'
          : 'Billing Past Grace / Suspended',
      });
      continue;
    }

    // 2. Compute expiry & grace deadline (`grace_until` / `grace_ends_at`, else `next_billing_date + grace_hours`)
    const explicitGraceRaw = getSubscriberGraceUntilIso(sub);
    const explicitGraceMs = explicitGraceRaw ? Date.parse(explicitGraceRaw) : NaN;
    const standardGraceEndsMs =
      effectiveExpiryMs !== null ? effectiveExpiryMs + graceHours * 3_600_000 : null;
    const graceEndsMs = !Number.isNaN(explicitGraceMs) ? explicitGraceMs : standardGraceEndsMs;

    if (effectiveExpiryMs === null && Number.isNaN(explicitGraceMs)) continue;

    const hasActiveExplicitGrace = !Number.isNaN(explicitGraceMs) && explicitGraceMs > nowMs;
    const extraGraceAudit = extraGraceAuditByUser.get(uname);

    // Only place unpaid subscribers into Grace or Suspended buckets
    if (
      hasUnpaidDue &&
      (hasActiveExplicitGrace ||
        billingStatus === 'GRACE_PERIOD' ||
        (effectiveExpiryMs !== null &&
          graceEndsMs !== null &&
          nowMs >= effectiveExpiryMs &&
          nowMs < graceEndsMs))
    ) {
      // If grace_ends_at already expired while DB still shows GRACE_PERIOD, transition to suspended
      if (graceEndsMs !== null && nowMs >= graceEndsMs) {
        suspended16.push({
          subscriber: sub,
          username: uname,
          anchorDay,
          nextBillingDate: effectiveNextBillingDate,
          amountDue: unpaidInvoiceTotal,
          effectiveExpiryMs,
          graceEndsMs,
          daysRemaining: 0,
          bucket: 'suspended_16',
          isSyntheticRecord: isSynthetic,
          suspensionReason: 'Extra / 24h Grace Expired',
        });
        continue;
      }

      const isExtraGrace = Boolean(
        extraGraceAudit ||
          (standardGraceEndsMs !== null &&
            !Number.isNaN(explicitGraceMs) &&
            (explicitGraceMs > standardGraceEndsMs + 60_000 || nowMs >= standardGraceEndsMs))
      );

      inGrace.push({
        subscriber: sub,
        username: uname,
        anchorDay,
        nextBillingDate: effectiveNextBillingDate,
        amountDue: unpaidInvoiceTotal,
        effectiveExpiryMs,
        graceEndsMs: graceEndsMs ?? nowMs + graceHours * 3_600_000,
        daysRemaining: 0,
        bucket: 'grace_24h',
        isSyntheticRecord: isSynthetic,
        isExtraGrace,
        extraGraceNote: extraGraceAudit?.note || null,
      });
      continue;
    }

    if (graceEndsMs !== null && nowMs >= graceEndsMs && hasUnpaidDue) {
      suspended16.push({
        subscriber: sub,
        username: uname,
        anchorDay,
        nextBillingDate: effectiveNextBillingDate,
        amountDue: unpaidInvoiceTotal,
        effectiveExpiryMs,
        graceEndsMs,
        daysRemaining: 0,
        bucket: 'suspended_16',
        isSyntheticRecord: isSynthetic,
        suspensionReason: 'Past Due & 24h Grace Expired',
      });
      continue;
    }

    if (effectiveExpiryMs !== null && nowMs < effectiveExpiryMs && effectiveExpiryMs <= nowMs + threeDaysMs) {
      const daysRemaining = Math.max(0, Math.ceil((effectiveExpiryMs - nowMs) / 86_400_000));
      expiring3d.push({
        subscriber: sub,
        username: uname,
        anchorDay,
        nextBillingDate: effectiveNextBillingDate,
        amountDue: upcomingReferenceAmount,
        effectiveExpiryMs,
        graceEndsMs,
        daysRemaining,
        bucket: 'expiring_3d',
        isSyntheticRecord: isSynthetic,
      });
    }
  }

  expiring3d.sort((a, b) => (a.effectiveExpiryMs || 0) - (b.effectiveExpiryMs || 0));
  inGrace.sort((a, b) => (a.graceEndsMs || 0) - (b.graceEndsMs || 0));
  suspended16.sort((a, b) => (a.effectiveExpiryMs || 0) - (b.effectiveExpiryMs || 0));

  return { expiring3d, inGrace, suspended16, paidSuspendedToRestore };
}
