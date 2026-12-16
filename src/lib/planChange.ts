import { addCalendarMonths, getDaysInCalendarMonth, normalizeToYmd } from './calendarMonth';
import { getTodayPktDateKey, isValidYmdDate } from './dateFilter';

export type PlanChangeTiming = 'IMMEDIATE' | 'SCHEDULE_NEXT_RENEWAL';

export type PlanAdjustmentMode =
  | 'GENERATE_DUE'
  | 'MARK_PAID_NOW'
  | 'WAIVE'
  | 'CARRY_FORWARD_CREDIT'
  | 'NO_REFUND';

export type PlanChangeDirection = 'UPGRADE' | 'DOWNGRADE' | 'LATERAL';

export interface MidCycleProRataInput {
  currentPackageName?: string | null;
  currentRate: number;
  targetPackageName: string;
  targetRate: number;
  expiryDateRaw?: string | null;
  todayYmd?: string | null;
  billingDay?: number | null;
}

export interface MidCycleProRataResult {
  todayYmd: string;
  expiryYmd: string | null;
  cycleStartYmd: string | null;
  daysInCycle: number;
  remainingDays: number;
  oldRate: number;
  newRate: number;
  rateDelta: number;
  dailyRateDiff: number;
  proRataAmount: number; // Signed integer PKR (> 0 upgrade charge, < 0 downgrade credit)
  absProRataAmount: number;
  direction: PlanChangeDirection;
  isExpiredOrUnset: boolean;
}

/**
 * Computes exact UTC day difference between two YYYY-MM-DD strings (toYmd - fromYmd).
 */
export function diffYmdDays(fromYmd: string, toYmd: string): number {
  if (!isValidYmdDate(fromYmd) || !isValidYmdDate(toYmd)) return 0;
  const [fy, fm, fd] = fromYmd.split('-').map(Number);
  const [ty, tm, td] = toYmd.split('-').map(Number);
  const fromMs = Date.UTC(fy, (fm || 1) - 1, fd || 1);
  const toMs = Date.UTC(ty, (tm || 1) - 1, td || 1);
  return Math.round((toMs - fromMs) / 86_400_000);
}

/**
 * Pure deterministic mid-cycle pro-rata calculation using Asia/Karachi (PKT) dates
 * and the exact calendar-month cycle length (28, 29, 30, or 31 days).
 *
 * Formula:
 *   remainingDays = Math.max(0, diffYmdDays(todayPKT, expiryYmd))
 *   proRataAmount = Math.round(((newRate - oldRate) / daysInCycle) * remainingDays)
 */
export function computeMidCycleProRata(input: MidCycleProRataInput): MidCycleProRataResult {
  const todayYmd =
    (input.todayYmd && isValidYmdDate(input.todayYmd.trim()) ? input.todayYmd.trim() : null) ||
    getTodayPktDateKey();
  const expiryYmd = normalizeToYmd(input.expiryDateRaw);

  const oldRate = Math.max(0, Number(input.currentRate) || 0);
  const newRate = Math.max(0, Number(input.targetRate) || 0);
  const rateDelta = newRate - oldRate;
  const direction: PlanChangeDirection =
    rateDelta > 0 ? 'UPGRADE' : rateDelta < 0 ? 'DOWNGRADE' : 'LATERAL';

  let daysInCycle = 30;
  let cycleStartYmd: string | null = null;
  if (expiryYmd) {
    cycleStartYmd = addCalendarMonths(expiryYmd, -1, input.billingDay);
    const diff = diffYmdDays(cycleStartYmd, expiryYmd);
    if (diff >= 28 && diff <= 31) {
      daysInCycle = diff;
    }
  } else {
    const [ty, tm] = todayYmd.split('-').map(Number);
    daysInCycle = getDaysInCalendarMonth(ty || 2026, tm || 1);
  }

  const remainingDays =
    expiryYmd && expiryYmd > todayYmd ? Math.max(0, diffYmdDays(todayYmd, expiryYmd)) : 0;
  const isExpiredOrUnset = !expiryYmd || expiryYmd <= todayYmd;

  const dailyRateDiff = daysInCycle > 0 ? rateDelta / daysInCycle : 0;
  const proRataAmount = remainingDays > 0 ? Math.round(dailyRateDiff * remainingDays) : 0;

  return {
    todayYmd,
    expiryYmd,
    cycleStartYmd,
    daysInCycle,
    remainingDays,
    oldRate,
    newRate,
    rateDelta,
    dailyRateDiff,
    proRataAmount,
    absProRataAmount: Math.abs(proRataAmount),
    direction,
    isExpiredOrUnset,
  };
}

export function readSubscriberScheduledPlan(sub?: Record<string, any> | null): string | null {
  if (!sub) return null;
  const raw = sub.scheduled_plan ?? sub.permissions?.scheduled_plan ?? null;
  const clean = typeof raw === 'string' ? raw.trim() : '';
  return clean || null;
}

export function readSubscriberScheduledPlanRate(sub?: Record<string, any> | null): number | null {
  if (!sub) return null;
  const raw = sub.scheduled_plan_rate ?? sub.permissions?.scheduled_plan_rate ?? null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : null;
}

export function readSubscriberCreditBalance(sub?: Record<string, any> | null): number {
  if (!sub) return 0;
  const raw = sub.credit_balance ?? sub.permissions?.credit_balance ?? 0;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
}

export function buildScheduledAndCreditPermissionsPatch(
  existingPermissions: unknown,
  updates: {
    scheduledPlan?: string | null;
    scheduledPlanRate?: number | null;
    creditBalance?: number;
  }
): Record<string, any> {
  const base =
    existingPermissions && typeof existingPermissions === 'object' && !Array.isArray(existingPermissions)
      ? { ...(existingPermissions as Record<string, any>) }
      : {};

  if (updates.scheduledPlan !== undefined) {
    if (updates.scheduledPlan) {
      base.scheduled_plan = updates.scheduledPlan;
      if (updates.scheduledPlanRate !== undefined && updates.scheduledPlanRate !== null) {
        base.scheduled_plan_rate = Math.round(Number(updates.scheduledPlanRate) || 0);
      }
    } else {
      delete base.scheduled_plan;
      delete base.scheduled_plan_rate;
    }
  }

  if (updates.creditBalance !== undefined) {
    const cleanCredit = Math.max(0, Math.round(Number(updates.creditBalance) || 0));
    if (cleanCredit > 0) {
      base.credit_balance = cleanCredit;
    } else {
      delete base.credit_balance;
    }
  }

  return base;
}

export function computeCreditAppliedBilling(params: {
  netBillAmount: number;
  creditBalance: number;
}): {
  creditApplied: number;
  finalPayable: number;
  remainingCredit: number;
} {
  const net = Math.max(0, Math.round(Number(params.netBillAmount) || 0));
  const credit = Math.max(0, Math.round(Number(params.creditBalance) || 0));
  const creditApplied = Math.min(net, credit);
  const finalPayable = Math.max(0, net - creditApplied);
  const remainingCredit = Math.max(0, credit - creditApplied);
  return { creditApplied, finalPayable, remainingCredit };
}

export interface ValidatedChangePlanInput {
  targetPackage: string;
  targetRate: number;
  timing: PlanChangeTiming;
  adjustmentMode: PlanAdjustmentMode;
  paymentMethod: string;
  paymentDate: string;
  disconnectSession: boolean;
  routerId?: string;
  notes?: string;
}

export function validateChangePlanPayload(body: Record<string, any>): {
  ok: true;
  data: ValidatedChangePlanInput;
} | {
  ok: false;
  error: string;
} {
  const targetPackage = String(body?.targetPackage || body?.target_package || '').trim();
  if (!targetPackage || targetPackage.length > 100) {
    return { ok: false, error: 'A valid target package profile is required.' };
  }

  const targetRate = Number(body?.targetRate ?? body?.target_rate ?? 0);
  if (!Number.isFinite(targetRate) || targetRate < 0 || targetRate > 10_000_000) {
    return { ok: false, error: 'Target package rate must be a valid non-negative number.' };
  }

  const rawTiming = String(body?.timing || 'IMMEDIATE').trim().toUpperCase();
  const timing: PlanChangeTiming =
    rawTiming === 'SCHEDULE_NEXT_RENEWAL' ? 'SCHEDULE_NEXT_RENEWAL' : 'IMMEDIATE';

  const allowedModes = new Set<PlanAdjustmentMode>([
    'GENERATE_DUE',
    'MARK_PAID_NOW',
    'WAIVE',
    'CARRY_FORWARD_CREDIT',
    'NO_REFUND',
  ]);
  const rawMode = String(body?.adjustmentMode || body?.adjustment_mode || 'GENERATE_DUE')
    .trim()
    .toUpperCase() as PlanAdjustmentMode;
  const adjustmentMode: PlanAdjustmentMode = allowedModes.has(rawMode) ? rawMode : 'GENERATE_DUE';

  const rawPayDate = String(body?.paymentDate || body?.payment_date || getTodayPktDateKey()).trim().slice(0, 10);
  if (!isValidYmdDate(rawPayDate)) {
    return { ok: false, error: 'Payment Received Date must be a valid YYYY-MM-DD date.' };
  }

  const paymentMethod = String(body?.paymentMethod || body?.payment_method || 'Cash Handover')
    .trim()
    .slice(0, 80) || 'Cash Handover';

  const disconnectSession = body?.disconnectSession !== false && body?.disconnect_session !== false;
  const routerId = body?.routerId ? String(body.routerId).trim().slice(0, 80) : undefined;
  const notes = body?.notes ? String(body.notes).trim().slice(0, 400) : undefined;

  return {
    ok: true,
    data: {
      targetPackage,
      targetRate: Math.round(targetRate),
      timing,
      adjustmentMode,
      paymentMethod,
      paymentDate: rawPayDate,
      disconnectSession,
      routerId,
      notes,
    },
  };
}
