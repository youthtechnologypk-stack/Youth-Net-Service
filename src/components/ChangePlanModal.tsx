import React, { useEffect, useMemo, useState } from 'react';
import ReactDOM from 'react-dom';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  Calendar,
  CheckCircle2,
  Clock,
  CreditCard,
  Loader2,
  RefreshCw,
  Sliders,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import { useISP } from '../context/ISPContext';
import { useCurrency } from '../context/CurrencyContext';
import type { SupabasePortalUser } from '../services/supabaseClient';
import type { RouterAuthInfo } from '../services/apiClient';
import { getTodayPktDateKey, isValidYmdDate } from '../lib/dateFilter';
import { normalizeToYmd } from '../lib/calendarMonth';
import {
  formatPackagePlanOptionLabel,
  lookupPackageTariffPrice,
} from '../lib/packageTariffs';
import {
  fetchLivePackageOptions,
  isDummyPackageNameOrId,
  isExpiryOrBlockedProfile,
  LiveMikrotikPlanOption,
  resolvePkrTariffForProfile,
} from '../lib/mikrotikProfileSync';
import { buildPortalAuthHeaders } from '../lib/whatsappRouting';
import {
  computeMidCycleProRata,
  PlanAdjustmentMode,
  PlanChangeTiming,
  readSubscriberCreditBalance,
  readSubscriberScheduledPlan,
} from '../lib/planChange';

export interface ChangePlanModalProps {
  isOpen: boolean;
  onClose: () => void;
  subscriber: SupabasePortalUser | null;
  liveSecretProfile?: string | null;
  activeRouter?: RouterAuthInfo | null;
  onSuccess?: (result: any) => void | Promise<void>;
}

export const ChangePlanModal: React.FC<ChangePlanModalProps> = ({
  isOpen,
  onClose,
  subscriber,
  liveSecretProfile,
  activeRouter: propRouter,
  onSuccess,
}) => {
  const { formatCurrency } = useCurrency();
  const { routers, selectedRouterId, packages, profilePriceMap, dynamicPppProfiles } = useISP();

  const activeRouter = useMemo(
    () => propRouter || routers.find((r) => r.id === selectedRouterId) || routers[0] || null,
    [propRouter, routers, selectedRouterId]
  );

  const [liveOptions, setLiveOptions] = useState<LiveMikrotikPlanOption[]>([]);
  const [freshTariffMap, setFreshTariffMap] = useState<Record<string, number>>({});
  const [isLoadingPlans, setIsLoadingPlans] = useState<boolean>(false);

  const [targetPackage, setTargetPackage] = useState<string>('');
  const [customTargetRate, setCustomTargetRate] = useState<string>('');
  const [timing, setTiming] = useState<PlanChangeTiming>('IMMEDIATE');
  const [adjustmentMode, setAdjustmentMode] = useState<PlanAdjustmentMode>('GENERATE_DUE');
  const [paymentMethod, setPaymentMethod] = useState<string>('Cash');
  const [paymentDate, setPaymentDate] = useState<string>(() => getTodayPktDateKey());
  const [disconnectSession, setDisconnectSession] = useState<boolean>(true);
  const [notes, setNotes] = useState<string>('');

  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const cleanUsername = String(subscriber?.username || '').trim();

  const currentPackage = useMemo(() => {
    const candidates = [
      liveSecretProfile && !isExpiryOrBlockedProfile(liveSecretProfile) ? liveSecretProfile : null,
      (subscriber as any)?.assigned_package_profile,
      subscriber?.original_package_profile,
      subscriber?.package_profile_name,
      subscriber?.package_name,
      subscriber?.package_speed,
    ];
    for (const c of candidates) {
      const val = String(c || '').trim();
      if (val && !isExpiryOrBlockedProfile(val) && !isDummyPackageNameOrId(val)) {
        return val;
      }
    }
    return String(subscriber?.package_name || subscriber?.package_speed || 'Standard').trim();
  }, [subscriber, liveSecretProfile]);

  const effectiveTariffMap = useMemo(
    () => ({ ...(profilePriceMap || {}), ...freshTariffMap }),
    [profilePriceMap, freshTariffMap]
  );

  const currentRate = useMemo(() => {
    const explicit =
      Number((subscriber as any)?.package_rate) > 0
        ? Number((subscriber as any).package_rate)
        : Number(subscriber?.commercial_rate) > 0
          ? Number(subscriber?.commercial_rate)
          : Number(subscriber?.monthly_fee) > 0
            ? Number(subscriber?.monthly_fee)
            : 0;
    if (explicit > 0) return explicit;
    return resolvePkrTariffForProfile(currentPackage, {
      profilePriceMap: effectiveTariffMap,
      packages,
    }).pricePkr;
  }, [subscriber, currentPackage, effectiveTariffMap, packages]);

  const currentExpiryYmd = useMemo(
    () => normalizeToYmd(subscriber?.expiry_date || (subscriber as any)?.next_billing_date || null),
    [subscriber]
  );

  const existingScheduledPlan = useMemo(
    () => readSubscriberScheduledPlan(subscriber as any),
    [subscriber]
  );
  const existingCreditBalance = useMemo(
    () => readSubscriberCreditBalance(subscriber as any),
    [subscriber]
  );

  useEffect(() => {
    if (!isOpen || !subscriber) return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setIsSubmitting(false);
    setTiming('IMMEDIATE');
    setPaymentDate(getTodayPktDateKey());
    setPaymentMethod('Cash');
    setDisconnectSession(true);
    setNotes('');

    let active = true;
    setIsLoadingPlans(true);
    fetchLivePackageOptions({
      router: activeRouter || undefined,
      assignedProfileName: currentPackage,
      profilePriceMap,
      dynamicPppProfiles,
      packages,
    })
      .then((res) => {
        if (!active) return;
        const cleanOpts = (res.options || []).filter(
          (o) => o.profileName && !isExpiryOrBlockedProfile(o.profileName)
        );
        setLiveOptions(cleanOpts);
        if (res.configuredTariffs) {
          setFreshTariffMap(res.configuredTariffs);
        }

        const firstDifferent =
          cleanOpts.find((o) => o.profileName.toLowerCase() !== currentPackage.toLowerCase()) ||
          cleanOpts[0];

        if (firstDifferent) {
          setTargetPackage(firstDifferent.profileName);
          const rate =
            firstDifferent.pricePkr > 0
              ? firstDifferent.pricePkr
              : lookupPackageTariffPrice(firstDifferent.profileName, effectiveTariffMap).pricePkr;
          setCustomTargetRate(String(rate));
        } else {
          setTargetPackage(currentPackage);
          setCustomTargetRate(String(currentRate));
        }
      })
      .catch(() => {
        if (active) {
          setTargetPackage(currentPackage);
          setCustomTargetRate(String(currentRate));
        }
      })
      .finally(() => {
        if (active) setIsLoadingPlans(false);
      });

    return () => {
      active = false;
    };
  }, [isOpen, subscriber?.id, currentPackage, activeRouter?.id]);

  const selectedOption = useMemo(
    () =>
      liveOptions.find(
        (o) => o.profileName.toLowerCase() === String(targetPackage || '').trim().toLowerCase()
      ) || null,
    [liveOptions, targetPackage]
  );

  const numericTargetRate = useMemo(() => {
    const parsed = Number(customTargetRate);
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
    if (selectedOption && selectedOption.pricePkr > 0) return selectedOption.pricePkr;
    return resolvePkrTariffForProfile(targetPackage, {
      profilePriceMap: effectiveTariffMap,
      packages,
    }).pricePkr;
  }, [customTargetRate, selectedOption, targetPackage, effectiveTariffMap, packages]);

  const proRata = useMemo(
    () =>
      computeMidCycleProRata({
        currentPackageName: currentPackage,
        currentRate,
        targetPackageName: targetPackage,
        targetRate: numericTargetRate,
        expiryDateRaw: currentExpiryYmd,
        todayYmd: getTodayPktDateKey(),
        billingDay: subscriber?.billing_anchor_day || subscriber?.billing_day || null,
      }),
    [currentPackage, currentRate, targetPackage, numericTargetRate, currentExpiryYmd, subscriber]
  );

  // Sync default adjustment mode whenever upgrade/downgrade direction flips
  useEffect(() => {
    if (proRata.direction === 'UPGRADE') {
      setAdjustmentMode((prev) =>
        prev === 'GENERATE_DUE' || prev === 'MARK_PAID_NOW' || prev === 'WAIVE'
          ? prev
          : 'GENERATE_DUE'
      );
    } else if (proRata.direction === 'DOWNGRADE') {
      setAdjustmentMode((prev) =>
        prev === 'CARRY_FORWARD_CREDIT' || prev === 'NO_REFUND'
          ? prev
          : 'CARRY_FORWARD_CREDIT'
      );
    } else {
      setAdjustmentMode('WAIVE');
    }
  }, [proRata.direction]);

  const handleSelectPackage = (nextProf: string) => {
    setTargetPackage(nextProf);
    setErrorMsg(null);
    const opt = liveOptions.find((o) => o.profileName === nextProf);
    const rate =
      opt && opt.pricePkr > 0
        ? opt.pricePkr
        : resolvePkrTariffForProfile(nextProf, {
            profilePriceMap: effectiveTariffMap,
            packages,
          }).pricePkr;
    setCustomTargetRate(String(rate));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subscriber) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!targetPackage.trim()) {
      setErrorMsg('Please select a target PPPoE package plan.');
      return;
    }

    if (
      timing === 'IMMEDIATE' &&
      proRata.direction === 'UPGRADE' &&
      adjustmentMode === 'MARK_PAID_NOW' &&
      !isValidYmdDate(paymentDate)
    ) {
      setErrorMsg('Please select a valid Payment Received Date (YYYY-MM-DD).');
      return;
    }

    setIsSubmitting(true);
    try {
      const targetKey = encodeURIComponent(subscriber.id || cleanUsername);
      const res = await fetch(`/api/subscribers/${targetKey}/change-plan`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildPortalAuthHeaders(),
        },
        body: JSON.stringify({
          targetPackage: targetPackage.trim(),
          targetRate: numericTargetRate,
          timing,
          adjustmentMode,
          paymentMethod,
          paymentDate,
          disconnectSession,
          routerId: activeRouter?.id,
          notes: notes.trim() || undefined,
        }),
      });

      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.success) {
        throw new Error(payload?.error || `Plan change failed (HTTP ${res.status})`);
      }

      const data = payload.data || {};
      const mkNote =
        timing === 'IMMEDIATE'
          ? data.mikrotikSynced
            ? data.sessionKicked
              ? 'MikroTik updated & active session reconnected.'
              : 'MikroTik profile updated.'
            : data.mikrotikWarning
              ? `Saved in PostgreSQL (${data.mikrotikWarning}).`
              : 'Saved in PostgreSQL.'
          : 'Saved for next cycle renewal.';

      setSuccessMsg(`${data.message || 'Plan updated successfully.'} ${mkNote}`);

      if (onSuccess) {
        await onSuccess(data);
      }

      setTimeout(() => {
        onClose();
      }, 900);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to process package upgrade / downgrade.');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!isOpen || !subscriber) return null;

  const isUpgrade = proRata.direction === 'UPGRADE';
  const isDowngrade = proRata.direction === 'DOWNGRADE';
  const samePlanWarning =
    targetPackage.trim().toLowerCase() === currentPackage.trim().toLowerCase() &&
    Math.abs(numericTargetRate - currentRate) < 1;

  const modalContent = (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/80 backdrop-blur-sm p-3 overflow-y-auto font-sans">
      <div className="w-[95vw] sm:w-full max-w-2xl max-h-[92vh] overflow-y-auto mx-auto my-auto rounded-2xl bg-[#111A2E] border border-slate-700 shadow-2xl">
        {/* Header */}
        <div className="sticky top-0 z-10 bg-slate-950/95 backdrop-blur-md px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2.5 rounded-xl bg-indigo-950 border border-indigo-700/80 text-indigo-300 shrink-0">
              <Sliders className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-bold text-white truncate">
                Upgrade / Downgrade Package Plan
              </h3>
              <p className="text-xs text-slate-400 font-mono truncate">
                @{cleanUsername} &bull; {subscriber.full_name || 'Subscriber'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4 text-xs">
          {/* Current Plan & Expiry Telemetry Banner */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 p-3.5 rounded-xl bg-slate-950 border border-slate-800">
            <div>
              <span className="text-[10px] font-mono uppercase text-slate-400 block">
                Current Package &amp; Rate
              </span>
              <div className="font-bold text-white text-sm mt-0.5 truncate" title={currentPackage}>
                {currentPackage}
              </div>
              <div className="font-mono text-cyan-400 font-semibold">
                {formatCurrency(currentRate, 0)}/mo
              </div>
            </div>
            <div>
              <span className="text-[10px] font-mono uppercase text-slate-400 block">
                Current Expiry (PKT)
              </span>
              <div className="font-mono font-bold text-amber-300 text-sm mt-0.5">
                {currentExpiryYmd || 'Not Set / Expired'}
              </div>
              <div className="font-mono text-[11px] text-slate-400">
                {proRata.remainingDays} day(s) remaining ({proRata.daysInCycle}d cycle)
              </div>
            </div>
            <div>
              <span className="text-[10px] font-mono uppercase text-slate-400 block">
                Credit &amp; Scheduled Plan
              </span>
              <div className="font-mono text-emerald-400 font-bold text-sm mt-0.5">
                Credit: {formatCurrency(existingCreditBalance, 0)}
              </div>
              <div className="font-mono text-[11px] text-indigo-300 truncate">
                {existingScheduledPlan ? `Scheduled: ${existingScheduledPlan}` : 'No plan scheduled'}
              </div>
            </div>
          </div>

          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-950/90 border border-rose-700 text-rose-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {successMsg && (
            <div className="p-3 rounded-xl bg-emerald-950/90 border border-emerald-700 text-emerald-200 flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              <span>{successMsg}</span>
            </div>
          )}

          {/* Target Package & Rate */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <div className="flex items-center justify-between mb-1">
                <label className="text-slate-200 font-bold flex items-center gap-1.5">
                  <Wifi className="w-3.5 h-3.5 text-cyan-400" />
                  <span>New Target Package (Live MikroTik /ppp/profile) *</span>
                </label>
                {isLoadingPlans && (
                  <span className="text-[10px] font-mono text-cyan-400 flex items-center gap-1">
                    <Loader2 className="w-3 h-3 animate-spin" /> Syncing...
                  </span>
                )}
              </div>
              <select
                value={targetPackage}
                onChange={(e) => handleSelectPackage(e.target.value)}
                disabled={isSubmitting}
                className="w-full px-3 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-cyan-200 font-mono text-xs focus:outline-none focus:border-cyan-500 cursor-pointer"
              >
                {liveOptions.length === 0 ? (
                  <option value={targetPackage || currentPackage}>
                    {targetPackage || currentPackage}
                  </option>
                ) : (
                  liveOptions.map((opt) => (
                    <option key={opt.profileName} value={opt.profileName}>
                      {formatPackagePlanOptionLabel(opt.profileName, opt.pricePkr, opt.rateLimit)}
                    </option>
                  ))
                )}
              </select>
            </div>

            <div>
              <label className="block text-slate-200 font-bold mb-1">
                Monthly Rate (PKR) *
              </label>
              <input
                type="number"
                min="0"
                step="50"
                required
                value={customTargetRate}
                onChange={(e) => setCustomTargetRate(e.target.value)}
                disabled={isSubmitting}
                className="w-full px-3 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-white font-mono font-bold text-xs focus:outline-none focus:border-cyan-500"
              />
              <div className="mt-1 flex items-center gap-1 font-mono text-[10px]">
                {isUpgrade ? (
                  <span className="text-emerald-400 inline-flex items-center gap-0.5 font-bold">
                    <ArrowUpRight className="w-3 h-3" />
                    +{formatCurrency(proRata.rateDelta, 0)}/mo Upgrade
                  </span>
                ) : isDowngrade ? (
                  <span className="text-amber-300 inline-flex items-center gap-0.5 font-bold">
                    <ArrowDownRight className="w-3 h-3" />
                    {formatCurrency(proRata.rateDelta, 0)}/mo Downgrade
                  </span>
                ) : (
                  <span className="text-slate-400">Same monthly rate</span>
                )}
              </div>
            </div>
          </div>

          {/* Effective Timing Selector */}
          <div className="space-y-2">
            <label className="block text-slate-200 font-bold">Effective Timing</label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setTiming('IMMEDIATE')}
                className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                  timing === 'IMMEDIATE'
                    ? 'bg-cyan-950/50 border-cyan-500/80 text-white shadow'
                    : 'bg-slate-900/70 border-slate-800 text-slate-300 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-bold flex items-center gap-1.5 text-xs">
                    <Zap className="w-3.5 h-3.5 text-cyan-400" />
                    Immediate (Mid-Cycle Change Now)
                  </span>
                  {timing === 'IMMEDIATE' && (
                    <span className="w-2 h-2 rounded-full bg-cyan-400" />
                  )}
                </div>
                <p className="text-[11px] text-slate-400 mt-1">
                  Switches MikroTik PPPoE profile &amp; speed immediately with pro-rata billing.
                </p>
              </button>

              <button
                type="button"
                onClick={() => setTiming('SCHEDULE_NEXT_RENEWAL')}
                className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                  timing === 'SCHEDULE_NEXT_RENEWAL'
                    ? 'bg-indigo-950/60 border-indigo-500/80 text-white shadow'
                    : 'bg-slate-900/70 border-slate-800 text-slate-300 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-bold flex items-center gap-1.5 text-xs">
                    <Clock className="w-3.5 h-3.5 text-indigo-400" />
                    Schedule on Next Renewal
                  </span>
                  {timing === 'SCHEDULE_NEXT_RENEWAL' && (
                    <span className="w-2 h-2 rounded-full bg-indigo-400" />
                  )}
                </div>
                <p className="text-[11px] text-slate-400 mt-1">
                  Keep current speed until {currentExpiryYmd || 'expiry'}, then apply automatically.
                </p>
              </button>
            </div>
          </div>

          {/* Pro-Rata & Billing Adjustment Panel (Immediate Mode) */}
          {timing === 'IMMEDIATE' && (
            <div className="p-3.5 rounded-xl bg-slate-900/90 border border-slate-800 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-800">
                <div>
                  <span className="text-[10px] font-mono uppercase text-slate-400 block">
                    Automatic Mid-Cycle Pro-Rata Calculation
                  </span>
                  <div className="font-mono text-xs text-slate-200 mt-0.5 flex items-center gap-1.5 flex-wrap">
                    <span>{currentPackage}</span>
                    <ArrowRight className="w-3 h-3 text-slate-500" />
                    <span className="text-cyan-300 font-bold">{targetPackage}</span>
                    <span className="text-slate-500">•</span>
                    <span>
                      ({formatCurrency(proRata.newRate, 0)} − {formatCurrency(proRata.oldRate, 0)}) ÷{' '}
                      {proRata.daysInCycle}d × {proRata.remainingDays}d
                    </span>
                  </div>
                </div>
                <div className="text-right font-mono">
                  <span className="text-[10px] text-slate-400 block">PRO-RATA DIFFERENCE</span>
                  <span
                    className={`text-base font-bold ${
                      proRata.proRataAmount > 0
                        ? 'text-emerald-400'
                        : proRata.proRataAmount < 0
                          ? 'text-amber-300'
                          : 'text-slate-300'
                    }`}
                  >
                    {proRata.proRataAmount > 0
                      ? `+${formatCurrency(proRata.proRataAmount, 0)}`
                      : proRata.proRataAmount < 0
                        ? `-${formatCurrency(proRata.absProRataAmount, 0)} Credit`
                        : formatCurrency(0, 0)}
                  </span>
                </div>
              </div>

              {proRata.proRataAmount > 0 && (
                <div className="space-y-2">
                  <label className="block text-slate-200 font-bold">
                    Upgrade Pro-Rata Billing Option
                  </label>
                  <div className="grid grid-cols-1 gap-2">
                    {[
                      {
                        mode: 'GENERATE_DUE' as PlanAdjustmentMode,
                        title: `Generate Pro-Rata Adjustment Invoice (DUE: ${formatCurrency(proRata.proRataAmount, 0)})`,
                        desc: 'Adds a DUE pro-rata invoice to subscriber ledger without charging today.',
                      },
                      {
                        mode: 'MARK_PAID_NOW' as PlanAdjustmentMode,
                        title: `Mark Pro-Rata Paid Now (${formatCurrency(proRata.proRataAmount, 0)})`,
                        desc: 'Generates PAID pro-rata invoice & records cash/bank receipt in Daily Cash Report.',
                      },
                      {
                        mode: 'WAIVE' as PlanAdjustmentMode,
                        title: 'Waive / No Extra Charge (Rs. 0)',
                        desc: 'Upgrades MikroTik speed immediately with zero pro-rata invoice.',
                      },
                    ].map((item) => (
                      <label
                        key={item.mode}
                        className={`flex items-start gap-2.5 p-2.5 rounded-xl border cursor-pointer transition ${
                          adjustmentMode === item.mode
                            ? 'bg-emerald-950/35 border-emerald-500/70'
                            : 'bg-slate-950/70 border-slate-800 hover:border-slate-700'
                        }`}
                      >
                        <input
                          type="radio"
                          name="adjustmentMode"
                          checked={adjustmentMode === item.mode}
                          onChange={() => setAdjustmentMode(item.mode)}
                          className="mt-0.5 text-emerald-500 cursor-pointer"
                        />
                        <div>
                          <div className="font-bold text-white">{item.title}</div>
                          <div className="text-[11px] text-slate-400">{item.desc}</div>
                        </div>
                      </label>
                    ))}
                  </div>

                  {adjustmentMode === 'MARK_PAID_NOW' && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
                      <div>
                        <label className="block text-emerald-300 font-bold mb-1">
                          Payment Received Date (PKT) *
                        </label>
                        <div className="relative flex items-center">
                          <Calendar className="w-3.5 h-3.5 text-emerald-400 absolute left-3 pointer-events-none" />
                          <input
                            type="date"
                            required
                            value={paymentDate}
                            onChange={(e) => setPaymentDate(e.target.value)}
                            className="w-full pl-9 pr-3 py-2 bg-slate-950 border border-emerald-700/70 rounded-lg text-emerald-200 font-mono text-xs focus:outline-none focus:border-emerald-500"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-slate-200 font-bold mb-1">
                          Payment Method
                        </label>
                        <div className="grid grid-cols-2 gap-1.5">
                          {['Cash', 'JazzCash', 'EasyPaisa', 'Bank Transfer'].map((m) => (
                            <button
                              key={m}
                              type="button"
                              onClick={() => setPaymentMethod(m)}
                              className={`px-2 py-1.5 rounded-lg border text-[11px] font-bold transition cursor-pointer ${
                                paymentMethod === m
                                  ? 'bg-emerald-500 text-slate-950 border-emerald-400'
                                  : 'bg-slate-950 text-slate-300 border-slate-700 hover:border-slate-600'
                              }`}
                            >
                              {m}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {proRata.proRataAmount < 0 && (
                <div className="space-y-2">
                  <label className="block text-slate-200 font-bold">
                    Downgrade Unused Balance Handling
                  </label>
                  <div className="grid grid-cols-1 gap-2">
                    {[
                      {
                        mode: 'CARRY_FORWARD_CREDIT' as PlanAdjustmentMode,
                        title: `Carry Forward Credit to Next Invoice (+${formatCurrency(proRata.absProRataAmount, 0)})`,
                        desc: `Adds ${formatCurrency(proRata.absProRataAmount, 0)} to subscriber credit balance; automatically deducts on next generated bill.`,
                      },
                      {
                        mode: 'NO_REFUND' as PlanAdjustmentMode,
                        title: 'No Refund / Apply Next Cycle',
                        desc: 'Downgrades speed immediately without adding a carry-forward credit.',
                      },
                    ].map((item) => (
                      <label
                        key={item.mode}
                        className={`flex items-start gap-2.5 p-2.5 rounded-xl border cursor-pointer transition ${
                          adjustmentMode === item.mode
                            ? 'bg-amber-950/35 border-amber-500/70'
                            : 'bg-slate-950/70 border-slate-800 hover:border-slate-700'
                        }`}
                      >
                        <input
                          type="radio"
                          name="adjustmentMode"
                          checked={adjustmentMode === item.mode}
                          onChange={() => setAdjustmentMode(item.mode)}
                          className="mt-0.5 text-amber-500 cursor-pointer"
                        />
                        <div>
                          <div className="font-bold text-white">{item.title}</div>
                          <div className="text-[11px] text-slate-400">{item.desc}</div>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {proRata.proRataAmount === 0 && (
                <p className="text-[11px] text-slate-400 font-mono">
                  {proRata.isExpiredOrUnset
                    ? 'Subscriber has 0 active days remaining — MikroTik profile & package rate will update with Rs. 0 pro-rata charge.'
                    : 'Target monthly rate equals current rate — zero pro-rata adjustment required.'}
                </p>
              )}

              <label className="flex items-center gap-2 pt-2 border-t border-slate-800/80 cursor-pointer text-slate-200">
                <input
                  type="checkbox"
                  checked={disconnectSession}
                  onChange={(e) => setDisconnectSession(e.target.checked)}
                  className="rounded border-slate-600 bg-slate-950 text-cyan-500 cursor-pointer"
                />
                <span>
                  Disconnect active MikroTik PPPoE session immediately so new bandwidth profile applies on reconnect
                </span>
              </label>
            </div>
          )}

          {/* Optional Remark */}
          <div>
            <label className="block text-slate-300 font-semibold mb-1">
              Audit Note / Reason (Optional)
            </label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g., Customer requested mid-month speed upgrade via WhatsApp"
              className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-slate-200 focus:outline-none focus:border-cyan-500"
            />
          </div>

          {/* Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-800">
            <span className="text-[11px] font-mono text-slate-400 flex items-center gap-1.5">
              <CreditCard className="w-3.5 h-3.5 text-cyan-400" />
              {timing === 'SCHEDULE_NEXT_RENEWAL'
                ? 'Will update scheduled_plan & audit log'
                : 'Updates PostgreSQL, MikroTik /ppp/secret & audit log'}
            </span>
            <div className="flex items-center gap-2 ml-auto">
              <button
                type="button"
                onClick={onClose}
                disabled={isSubmitting}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSubmitting || samePlanWarning}
                className="px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold flex items-center gap-1.5 shadow-lg cursor-pointer transition"
              >
                {isSubmitting ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Applying Change...</span>
                  </>
                ) : timing === 'SCHEDULE_NEXT_RENEWAL' ? (
                  <>
                    <Clock className="w-3.5 h-3.5" />
                    <span>Schedule Plan Change</span>
                  </>
                ) : (
                  <>
                    <Zap className="w-3.5 h-3.5" />
                    <span>Confirm &amp; Switch Plan Now</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== 'undefined'
    ? ReactDOM.createPortal(modalContent, document.body)
    : modalContent;
};

export default ChangePlanModal;
