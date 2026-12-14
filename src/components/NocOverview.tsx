import React, { useState, useEffect, useMemo } from 'react';
import {
  Activity,
  Users,
  CreditCard,
  AlertTriangle,
  Server,
  Zap,
  ArrowUpRight,
  ArrowDownLeft,
  ShieldAlert,
  Send,
  CheckCircle2,
  Clock,
  Radio,
  FileText,
  DollarSign,
  Layers,
  RefreshCw,
  Wallet,
  TrendingUp,
  TrendingDown,
  Calendar,
} from 'lucide-react';
import { useISP } from '../context/ISPContext';
import { useCurrency } from '../context/CurrencyContext';
import { ActiveTab } from './Header';
import { UsageAnalytics } from './UsageAnalytics';
import { ReceivingVsDuesChart } from './ReceivingVsDuesChart';
import { ModernNocAnalyticsSuite } from './ModernNocAnalyticsSuite';
import { OutageBanner } from './OutageBanner';
import { fetchMikrotikPppSecrets } from '../services/mikrotikRestClient';
import {
  supabase,
  SupabaseAgentCashTransaction,
  SupabaseInvoice,
  SupabaseIspCommissionPayout,
  SupabaseIspExpense,
  SupabasePaymentTransaction,
  SupabasePortalUser,
} from '../services/supabaseClient';
import {
  createDefaultDateFilter,
  formatPktDateLabel,
  formatPktMonthLabel,
  getCurrentPktMonthKey,
  getCurrentPktYearKey,
  getTodayPktDateKey,
  toPktDateKey,
  toPktMonthKey,
  toPktYearKey,
} from '../lib/dateFilter';
import { computeProfitLossSummary } from '../lib/profitLoss';
import { getStoredUser } from '../lib/auth';
import {
  doesInvoiceMatchScope,
  isResellerUser,
  isVisibleToCurrentUser,
  resolveResellerScope,
  ResellerScope,
} from '../lib/resellerEngine';

interface NocOverviewProps {
  onNavigateTab: (tab: ActiveTab) => void;
  onOpenOutageModal: () => void;
  onOpenTicketModal: () => void;
  onOpenAddRouterModal?: () => void;
}

export const NocOverview: React.FC<NocOverviewProps> = ({
  onNavigateTab,
  onOpenOutageModal,
  onOpenTicketModal,
  onOpenAddRouterModal,
}) => {
  const {
    routers,
    selectedRouterId,
    setSelectedRouterId,
    customers,
    activeSessions,
    provisionedSecrets,
    bandwidthProfiles,
    invoices,
    complaints,
    outages,
    bandwidthHistory,
    routerError,
    runMonthlyBillingCron,
    runOverdueScanCron,
    isTrafficStreaming,
    setIsTrafficStreaming,
    whatsAppLogs,
    olts,
    onus,
    syncSelectedRouterNow,
    isSyncingRouter,
  } = useISP();
  const { formatCurrency } = useCurrency();

  const currentRouter = routers.find((r) => r.id === selectedRouterId) || routers[0];
  const loggedInUser = getStoredUser();
  const isResellerSession = isResellerUser(loggedInUser);

  const [resellerScope, setResellerScope] = useState<ResellerScope | null>(null);
  const [scopedPortalClientCount, setScopedPortalClientCount] = useState<number>(0);
  const [scopedSupabaseInvoices, setScopedSupabaseInvoices] = useState<SupabaseInvoice[] | null>(null);
  const [liveSupabaseInvoices, setLiveSupabaseInvoices] = useState<SupabaseInvoice[] | null>(null);
  const [liveSupabasePayments, setLiveSupabasePayments] = useState<SupabasePaymentTransaction[]>([]);
  const [revenuePeriod, setRevenuePeriod] = useState<'daily' | 'monthly' | 'yearly' | 'all_time'>('daily');
  const [selectedRevenueDate, setSelectedRevenueDate] = useState<string>(() => getTodayPktDateKey());
  const [selectedRevenueMonth, setSelectedRevenueMonth] = useState<string>(() => getCurrentPktMonthKey());
  const [selectedRevenueYear, setSelectedRevenueYear] = useState<string>(() => getCurrentPktYearKey());
  const [provisionedSecretsCount, setProvisionedSecretsCount] = useState<number>(0);
  const [monthlyNetProfitState, setMonthlyNetProfitState] = useState<{
    loaded: boolean;
    netProfit: number;
    marginPct: number;
    collections: number;
    outgoing: number;
  }>({
    loaded: false,
    netProfit: 0,
    marginPct: 0,
    collections: 0,
    outgoing: 0,
  });

  useEffect(() => {
    let isMounted = true;
    const loadMonthlyNetProfit = async () => {
      try {
        const [usersRes, expRes, payoutRes, invRes, payRes, salRes] = await Promise.all([
          supabase.from('portal_users').select('*'),
          isResellerSession
            ? Promise.resolve({ data: [] as SupabaseIspExpense[] })
            : supabase
                .from('isp_expenses')
                .select(
                  'id,expense_category,category,title,vendor_or_payee,amount,payment_method,expense_date,notes,recorded_by,created_at'
                ),
          isResellerSession
            ? Promise.resolve({ data: [] as SupabaseIspCommissionPayout[] })
            : supabase
                .from('isp_commission_payouts')
                .select('id,tenant_id,agent_name,agent_username,amount,status,payout_date,notes,created_at'),
          supabase.from('invoices').select('*'),
          supabase.from('payment_transactions').select('*'),
          isResellerSession
            ? Promise.resolve({ data: [] as SupabaseAgentCashTransaction[] })
            : supabase
                .from('agent_cash_transactions')
                .select('*')
                .eq('transaction_type', 'SALARY_PAYOUT'),
        ]);
        if (!isMounted) return;

        const allPortalRows = (usersRes.data || []) as SupabasePortalUser[];
        const computedScope = resolveResellerScope(loggedInUser, allPortalRows);
        setResellerScope(computedScope);

        const rawInvoices = (invRes.data as SupabaseInvoice[]) || [];
        const rawPayments = (payRes.data as SupabasePaymentTransaction[]) || [];

        let effectiveInvoices = rawInvoices;
        let effectivePayments = rawPayments;

        if (computedScope.isIsolated) {
          const ownClientsCount = allPortalRows.filter(
            (u) =>
              String(u.role || '').toUpperCase() === 'CLIENT' &&
              isVisibleToCurrentUser(u, loggedInUser, {
                childSubDealerIds: computedScope.allowedResellerIds,
                allowedSubscriberUsernames: computedScope.allowedSubscriberUsernames,
              })
          ).length;
          setScopedPortalClientCount(ownClientsCount);

          effectiveInvoices = rawInvoices.filter((inv) => doesInvoiceMatchScope(inv, computedScope));
          setScopedSupabaseInvoices(effectiveInvoices);

          const allowedNames = new Set<string>([
            ...(computedScope.allowedSubscriberUsernames || []),
            ...effectiveInvoices.map((i) => String(i.subscriber_username || '').trim().toLowerCase()),
          ]);
          effectivePayments = rawPayments.filter((tx) =>
            allowedNames.has(String(tx.subscriber_username || '').trim().toLowerCase())
          );
        } else {
          setScopedSupabaseInvoices(null);
        }

        setLiveSupabaseInvoices(effectiveInvoices);
        setLiveSupabasePayments(effectivePayments);

        const summary = computeProfitLossSummary({
          invoices: effectiveInvoices,
          paymentTransactions: effectivePayments,
          expenses: isResellerSession ? [] : ((expRes.data as SupabaseIspExpense[]) || []),
          commissionPayouts: isResellerSession
            ? []
            : ((payoutRes.data as SupabaseIspCommissionPayout[]) || []),
          salaryTransactions: isResellerSession
            ? []
            : ((salRes.data as SupabaseAgentCashTransaction[]) || []),
          filter: createDefaultDateFilter('month'),
        });
        setMonthlyNetProfitState({
          loaded: true,
          netProfit: summary.netProfit,
          marginPct: summary.marginPct,
          collections: summary.totalCollections,
          outgoing: summary.totalOutgoing,
        });
      } catch {
        // ignore network hiccup on overview card
      }
    };

    loadMonthlyNetProfit();

    const pnlChannel = supabase
      .channel('public:noc_overview_monthly_pnl')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'portal_users' }, loadMonthlyNetProfit)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'isp_expenses' }, loadMonthlyNetProfit)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'isp_commission_payouts' }, loadMonthlyNetProfit)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payment_transactions' }, loadMonthlyNetProfit)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'invoices' }, loadMonthlyNetProfit)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'agent_cash_transactions' }, loadMonthlyNetProfit)
      .subscribe();

    return () => {
      isMounted = false;
      supabase.removeChannel(pnlChannel);
    };
  }, [isResellerSession, loggedInUser?.id]);

  useEffect(() => {
    let isMounted = true;
    if (
      !isResellerSession &&
      currentRouter?.id &&
      currentRouter.status === 'online' &&
      (!provisionedSecrets || provisionedSecrets.length === 0)
    ) {
      fetchMikrotikPppSecrets(currentRouter)
        .then((res) => {
          if (isMounted && res.success && Array.isArray(res.secrets)) {
            setProvisionedSecretsCount(res.secrets.length);
          }
        })
        .catch(() => {});
    }
    return () => {
      isMounted = false;
    };
  }, [isResellerSession, currentRouter?.id, currentRouter?.status, provisionedSecrets?.length]);

  const allowedUsernamesSet = resellerScope?.isIsolated
    ? resellerScope.allowedSubscriberUsernames || new Set<string>()
    : null;

  const rawSafeInvoices = Array.isArray(invoices) ? invoices : [];
  const rawSafeComplaints = Array.isArray(complaints) ? complaints : [];
  const rawSafeSessions = Array.isArray(activeSessions) ? activeSessions : [];
  const rawSafeCustomers = Array.isArray(customers) ? customers : [];
  const rawSafeSecrets = Array.isArray(provisionedSecrets) ? provisionedSecrets : [];
  const safeOnus = Array.isArray(onus) ? onus : [];
  const safeOlts = Array.isArray(olts) ? olts : [];
  const rawSafeWhatsAppLogs = Array.isArray(whatsAppLogs) ? whatsAppLogs : [];

  const safeCustomers = isResellerSession
    ? allowedUsernamesSet
      ? rawSafeCustomers.filter((c) =>
          isVisibleToCurrentUser(
            {
              id: c?.id,
              pppoeUsername: c?.pppoeUsername,
              dealer_id: (c as any)?.dealer_id || (c as any)?.dealerId || null,
              sub_dealer_id: (c as any)?.sub_dealer_id || (c as any)?.subDealerId || null,
              created_by_id: (c as any)?.created_by_id || (c as any)?.createdById || null,
            },
            loggedInUser,
            {
              childSubDealerIds: resellerScope?.allowedResellerIds,
              allowedSubscriberUsernames: allowedUsernamesSet,
            }
          )
        )
      : []
    : rawSafeCustomers;

  const safeSecrets = isResellerSession
    ? allowedUsernamesSet
      ? rawSafeSecrets.filter((s) =>
          allowedUsernamesSet.has(String((s as any)?.name || (s as any)?.username || '').trim().toLowerCase())
        )
      : []
    : rawSafeSecrets;

  const safeSessions = isResellerSession
    ? allowedUsernamesSet
      ? rawSafeSessions.filter((s) =>
          allowedUsernamesSet.has(String(s?.username || '').trim().toLowerCase())
        )
      : []
    : rawSafeSessions;

  const safeInvoices = isResellerSession
    ? scopedSupabaseInvoices !== null
      ? (scopedSupabaseInvoices as any[])
      : allowedUsernamesSet
      ? rawSafeInvoices.filter((inv) =>
          isVisibleToCurrentUser(
            {
              id: inv?.id,
              subscriber_username:
                (inv as any)?.subscriber_username || inv?.customerId || inv?.customerName || '',
              dealer_id: (inv as any)?.dealer_id || null,
              sub_dealer_id: (inv as any)?.sub_dealer_id || null,
              created_by_id: (inv as any)?.created_by_id || null,
            },
            loggedInUser,
            {
              childSubDealerIds: resellerScope?.allowedResellerIds,
              allowedSubscriberUsernames: allowedUsernamesSet,
            }
          )
        )
      : []
    : rawSafeInvoices;

  const safeComplaints = isResellerSession
    ? allowedUsernamesSet
      ? rawSafeComplaints.filter((c) => {
          const uname = String(
            (c as any)?.subscriber_username || (c as any)?.pppoeUsername || c?.customerId || ''
          )
            .trim()
            .toLowerCase();
          return Boolean(uname && allowedUsernamesSet.has(uname));
        })
      : []
    : rawSafeComplaints;

  const safeWhatsAppLogs = isResellerSession
    ? allowedUsernamesSet
      ? rawSafeWhatsAppLogs.filter((log) => {
          const recipient = String((log as any)?.recipientUsername || log?.recipientName || '')
            .trim()
            .toLowerCase();
          return Boolean(recipient && allowedUsernamesSet.has(recipient));
        })
      : []
    : rawSafeWhatsAppLogs;

  const activeCount = safeSessions.length;
  const totalSubscribersCount = isResellerSession
    ? Math.max(scopedPortalClientCount, safeCustomers.length, safeSecrets.length, activeCount)
    : safeSecrets.length > 0
    ? safeSecrets.length
    : provisionedSecretsCount > 0
    ? provisionedSecretsCount
    : safeCustomers.length > 0
    ? safeCustomers.length
    : activeCount;
  const offlineCount = Math.max(0, totalSubscribersCount - activeCount);

  const todayPktKey = getTodayPktDateKey();
  const currentPktYear = getCurrentPktYearKey();

  const availableRevenueYears = useMemo(() => {
    const years = new Set<string>([currentPktYear, selectedRevenueYear]);
    const invSource = liveSupabaseInvoices !== null ? liveSupabaseInvoices : safeInvoices;
    for (const inv of invSource as any[]) {
      const y = toPktYearKey(inv?.payment_date || inv?.paid_at || inv?.created_at || inv?.due_date);
      if (y) years.add(y);
    }
    for (const tx of liveSupabasePayments) {
      const y = toPktYearKey(tx?.payment_date || tx?.created_at);
      if (y) years.add(y);
    }
    return Array.from(years).sort((a, b) => b.localeCompare(a));
  }, [liveSupabaseInvoices, safeInvoices, liveSupabasePayments, currentPktYear, selectedRevenueYear]);

  const periodRevenueStats = useMemo(() => {
    const invSource = (liveSupabaseInvoices !== null ? liveSupabaseInvoices : safeInvoices) as any[];
    const txSource = liveSupabasePayments || [];

    const matchesPeriod = (rawDate?: string | null): boolean => {
      if (revenuePeriod === 'all_time') return true;
      if (!rawDate) return false;
      if (revenuePeriod === 'daily') return toPktDateKey(rawDate) === selectedRevenueDate;
      if (revenuePeriod === 'monthly') return toPktMonthKey(rawDate) === selectedRevenueMonth;
      if (revenuePeriod === 'yearly') return toPktYearKey(rawDate) === selectedRevenueYear;
      return true;
    };

    const totalCreditedInTxByInvoiceId: Record<string, number> = {};
    let collectedAmount = 0;
    let collectedTxCount = 0;

    for (const tx of txSource) {
      const amt = Number(tx?.amount_paid) || 0;
      if (amt <= 0) continue;
      if (tx?.invoice_id) {
        totalCreditedInTxByInvoiceId[tx.invoice_id] =
          (totalCreditedInTxByInvoiceId[tx.invoice_id] || 0) + amt;
      }
      if (matchesPeriod(tx?.payment_date || tx?.created_at)) {
        collectedAmount += amt;
        collectedTxCount += 1;
      }
    }

    let billedAmount = 0;
    let billedInvoiceCount = 0;
    let pendingDuesAmount = 0;
    let unpaidInvoiceCount = 0;

    for (const inv of invSource) {
      const totalAmt = Number(inv?.amount ?? inv?.totalAmount ?? 0) || 0;
      const statusUpper = String(inv?.status || '').toUpperCase();
      const rawPaid = Number(inv?.paid_amount);
      const paidAmt =
        Number.isFinite(rawPaid) && rawPaid > 0
          ? rawPaid
          : statusUpper === 'PAID'
          ? totalAmt
          : 0;

      if (matchesPeriod(inv?.created_at || inv?.due_date)) {
        billedAmount += totalAmt;
        billedInvoiceCount += 1;
        const unpaid = Math.max(0, totalAmt - paidAmt);
        if (statusUpper !== 'PAID' && unpaid > 0) {
          pendingDuesAmount += unpaid;
          unpaidInvoiceCount += 1;
        }
      }

      // Include legacy invoice paid_amount not backed by payment_transactions without double-counting
      const txCredited = inv?.id ? totalCreditedInTxByInvoiceId[inv.id] || 0 : 0;
      const residualPaid = Math.max(0, paidAmt - txCredited);
      if (residualPaid > 0 && matchesPeriod(inv?.payment_date || inv?.paid_at || inv?.created_at || inv?.due_date)) {
        collectedAmount += residualPaid;
        collectedTxCount += 1;
      }
    }

    const recoveryBase = billedAmount > 0 ? billedAmount : collectedAmount + pendingDuesAmount;
    const recoveryPct =
      recoveryBase > 0 ? Math.min(100, Math.round((collectedAmount / recoveryBase) * 1000) / 10) : 0;

    const isToday = revenuePeriod === 'daily' && selectedRevenueDate === todayPktKey;
    const periodContextLabel =
      revenuePeriod === 'daily'
        ? `${isToday ? 'Today · ' : ''}${formatPktDateLabel(selectedRevenueDate)} (PKT)`
        : revenuePeriod === 'monthly'
        ? `${formatPktMonthLabel(selectedRevenueMonth)} (PKT)`
        : revenuePeriod === 'yearly'
        ? `Year ${selectedRevenueYear} (PKT)`
        : 'All-Time Ledger';

    const metricPrefix =
      revenuePeriod === 'daily'
        ? isToday
          ? "Today's"
          : 'Daily'
        : revenuePeriod === 'monthly'
        ? 'Monthly'
        : revenuePeriod === 'yearly'
        ? 'Yearly'
        : 'All-Time';

    const recoveryPrefix =
      revenuePeriod === 'daily'
        ? 'Daily'
        : revenuePeriod === 'monthly'
        ? 'Monthly'
        : revenuePeriod === 'yearly'
        ? 'Yearly'
        : 'All-Time';

    return {
      billedAmount,
      billedInvoiceCount,
      collectedAmount,
      collectedTxCount,
      pendingDuesAmount,
      unpaidInvoiceCount,
      recoveryPct,
      periodContextLabel,
      metricPrefix,
      recoveryPrefix,
      hasAnyInvoices: invSource.length > 0,
      isToday,
    };
  }, [
    liveSupabaseInvoices,
    safeInvoices,
    liveSupabasePayments,
    revenuePeriod,
    selectedRevenueDate,
    selectedRevenueMonth,
    selectedRevenueYear,
    todayPktKey,
  ]);

  const urgentComplaints = safeComplaints.filter(
    (c) =>
      ((c?.priority || '').toLowerCase() === 'critical' || (c?.priority || '').toLowerCase() === 'high') &&
      (c?.status || '').toLowerCase() !== 'resolved'
  );

  const currentWanRx = bandwidthHistory[bandwidthHistory.length - 1]?.rxMbps || 0;
  const currentWanTx = bandwidthHistory[bandwidthHistory.length - 1]?.txMbps || 0;

  return (
    <div className="w-full max-w-full min-w-0 box-border space-y-6">
      {/* Real Router Proxy Connection Notice ONLY when /api/mikrotik reports offline */}
      {routerError && currentRouter?.status !== 'online' && (
        <div className="bg-rose-950/90 border border-rose-500/60 text-rose-200 px-4 py-3.5 rounded-xl flex flex-col md:flex-row md:items-center justify-between gap-3 text-xs sm:text-sm font-mono shadow-lg shadow-rose-950/50">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
            <div>
              <div className="flex items-center gap-2">
                <span className="text-rose-100 font-bold">RouterOS Proxy Connection Notice</span>
                <span className="text-[11px] px-2 py-0.5 bg-rose-900/60 border border-rose-700/60 rounded font-semibold text-rose-300">
                  Router Offline
                </span>
              </div>
              <p className="mt-1 font-mono text-rose-200 leading-relaxed text-xs">
                {routerError}
              </p>
              <p className="mt-1 text-rose-300/90 text-[11px] font-sans">
                All telemetry routes through backend proxy <code className="bg-rose-900/50 px-1 rounded">/api/mikrotik</code>. Verify upstream router reachability or credentials, then click Retry Sync.
              </p>
            </div>
          </div>
          <button
            onClick={() => syncSelectedRouterNow()}
            disabled={isSyncingRouter}
            className="self-start md:self-center px-3.5 py-2 bg-rose-900/80 hover:bg-rose-800 text-white border border-rose-600 rounded-lg font-mono text-xs shrink-0 cursor-pointer disabled:opacity-50 transition flex items-center gap-1.5 shadow-md"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isSyncingRouter ? 'animate-spin' : ''}`} />
            <span>{isSyncingRouter ? 'Connecting...' : 'Retry Sync'}</span>
          </button>
        </div>
      )}

      {/* Router Status & Real Telemetry Status */}
      {currentRouter ? (
        <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-900/80 border border-slate-800/80 px-3.5 py-2.5 rounded-xl backdrop-blur-sm">
          <div className="flex items-center gap-2.5">
            <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono font-medium border shadow-sm ${
              currentRouter.status === 'online'
                ? 'bg-emerald-950/90 text-emerald-300 border-emerald-500/30 shadow-emerald-950/40'
                : 'bg-rose-950/90 text-rose-300 border-rose-500/30 shadow-rose-950/40'
            }`}>
              <span className={`w-2 h-2 rounded-full ${currentRouter.status === 'online' ? 'bg-emerald-400 animate-pulse' : 'bg-rose-400'}`} />
              {currentRouter.status === 'online' ? 'Router Online' : 'Router Offline'}
            </span>
            <span className="text-xs text-slate-400 font-mono hidden sm:inline">
              Active BNG: <span className="text-slate-200 font-bold">{currentRouter.name}</span> ({currentRouter.ip || currentRouter.ipAddress}:{currentRouter.port || (currentRouter.useSsl ? 443 : 80)})
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:gap-3 text-xs font-mono text-slate-400 min-w-0">
            <span className="flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-cyan-400" />
              CPU: <span className="text-cyan-300 font-bold">{currentRouter.cpuLoad || 0}%</span>
            </span>
            <span className="text-slate-700">|</span>
            <span className="flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
              Live WAN: <span className="text-emerald-400 font-bold">{currentWanRx}M</span> RX
            </span>
            <span className="text-slate-700">|</span>
            <span className="flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-indigo-400" />
              Sessions:{' '}
              <span className="text-indigo-300 font-bold">
                {isResellerSession
                  ? activeCount
                  : safeSessions.filter((s) => s?.routerId === currentRouter.id).length ||
                    currentRouter.activePppoeCount ||
                    0}
              </span>
            </span>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-900/80 border border-slate-800/80 px-3.5 py-2.5 rounded-xl backdrop-blur-sm text-xs">
          <div className="flex items-center gap-2.5 text-slate-400">
            <Server className="w-4 h-4 text-slate-500 shrink-0" />
            <span>No MikroTik Routers Connected. Click "+ Add Router" to register a BNG/BRAS device.</span>
          </div>
          <button
            onClick={() => onOpenAddRouterModal ? onOpenAddRouterModal() : onNavigateTab('mikrotik')}
            className="px-3 py-1 bg-sky-600 hover:bg-sky-500 text-white font-bold rounded-lg transition shrink-0 cursor-pointer shadow-sm"
          >
            + Add Router
          </button>
        </div>
      )}

      {/* Active Outage Warning Banner if any active (with minimize and full update modal) */}
      <OutageBanner onNavigateTab={onNavigateTab} />

      {/* Top 5 Carrier Metric Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3.5">
        {/* Card 1: PPPoE Subscribers - Primary: Total Registered Secrets, Subtext: Active Online & Offline */}
        <div className="bg-slate-900/90 border border-slate-800 p-4 rounded-xl relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
              PPPoE Subscribers
            </span>
            <Users className="w-4 h-4 text-cyan-400" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold font-mono text-white">{totalSubscribersCount}</span>
            <span className="text-xs text-emerald-400 font-medium">
              {activeCount} Active Online
            </span>
          </div>
          <div className="mt-3 flex items-center justify-between text-xs text-slate-400 pt-2 border-t border-slate-800">
            <span className="flex items-center gap-1 text-slate-400">
              <span className="w-2 h-2 rounded-full bg-emerald-400 inline-block animate-pulse" />
              {activeCount} Online
            </span>
            <span className="font-mono text-amber-400/90">
              {offlineCount} Offline
            </span>
          </div>
        </div>

        {/* Card 2: Core Bandwidth Throughput - Calculated strictly from real interface throughput */}
        <div className="bg-slate-900/90 border border-slate-800 p-4 rounded-xl relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
              Aggregate WAN Traffic
            </span>
            <Activity className="w-4 h-4 text-emerald-400 animate-pulse" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold font-mono text-white">
              {currentWanRx >= 1000 ? (currentWanRx / 1000).toFixed(2) : currentWanRx.toFixed(1)}{' '}
              <span className="text-xs font-sans text-slate-400">
                {currentWanRx >= 1000 ? 'Gbps' : 'Mbps'}
              </span>
            </span>
            <span className="text-xs text-emerald-400 font-mono">RX</span>
          </div>
          <div className="mt-3 flex items-center justify-between text-xs text-slate-400 pt-2 border-t border-slate-800">
            <span className="flex items-center gap-1 font-mono text-cyan-300">
              <ArrowUpRight className="w-3.5 h-3.5 text-cyan-400" />
              TX: {currentWanTx} Mbps
            </span>
            <span className="font-mono text-slate-400">
              <ArrowDownLeft className="w-3.5 h-3.5 text-emerald-400 inline" /> RX: {currentWanRx} Mbps
            </span>
          </div>
        </div>

        {/* Card 4: SLA Complaints & Fiber Cuts - Based on localStorage tickets */}
        <div className="bg-slate-900/90 border border-slate-800 p-4 rounded-xl relative overflow-hidden">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
              Field SLA Tickets
            </span>
            <AlertTriangle className="w-4 h-4 text-amber-400" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold font-mono text-white">{safeComplaints.length}</span>
            <span className={`text-xs font-semibold ${urgentComplaints.length > 0 ? 'text-rose-400' : 'text-slate-500'}`}>
              {urgentComplaints.length > 0 ? `${urgentComplaints.length} Critical Fiber/LOS` : '0 Critical Issues'}
            </span>
          </div>
          <div className="mt-3 flex items-center justify-between text-xs text-slate-400 pt-2 border-t border-slate-800">
            <span className="text-slate-400">
              {safeComplaints.length > 0 ? 'SLA Queues Active' : 'All SLA Queues Clear'}
            </span>
            <span className="text-cyan-400 cursor-pointer" onClick={() => onNavigateTab('complaints')}>
              {safeComplaints.length > 0 ? 'Dispatch &rarr;' : '+ Log Ticket'}
            </span>
          </div>
        </div>

        {/* Card 5: VSOL OLT Optical Health */}
        <div
          onClick={() => onNavigateTab('olt')}
          className="bg-slate-900/90 border border-slate-800 hover:border-cyan-500/50 p-4 rounded-xl relative overflow-hidden transition cursor-pointer group"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider group-hover:text-cyan-400 transition">
              VSOL OLT Optics
            </span>
            <Layers className="w-4 h-4 text-cyan-400" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold font-mono text-white">{safeOnus.length}</span>
            <span className="text-xs text-emerald-400 font-medium">
              {safeOnus.length > 0 ? `${safeOnus.filter((o) => (o?.opticalQuality || '').toLowerCase() === 'good').length} Optimal` : 'No OLT Connected'}
            </span>
          </div>
          <div className="mt-3 flex items-center justify-between text-xs text-slate-400 pt-2 border-t border-slate-800">
            <span className="text-slate-400">PON Optical Health</span>
            <span className="text-cyan-400 group-hover:translate-x-0.5 transition font-mono">
              {safeOlts.length > 0 ? `${safeOlts.length} OLTs Online` : 'Configure &rarr;'}
            </span>
          </div>
        </div>

        {/* Card 6: Monthly Net Profit (Links directly to Profit & Expenses Ledger) */}
        <div
          onClick={() => onNavigateTab('profit_expenses')}
          className={`p-4 rounded-xl border relative overflow-hidden transition cursor-pointer group ${
            monthlyNetProfitState.netProfit >= 0
              ? 'bg-slate-900/90 border-emerald-500/30 hover:border-emerald-400/60'
              : 'bg-slate-900/90 border-rose-500/35 hover:border-rose-400/60'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider group-hover:text-white transition">
              Monthly Net Profit
            </span>
            {monthlyNetProfitState.netProfit >= 0 ? (
              <TrendingUp className="w-4 h-4 text-emerald-400 shrink-0" />
            ) : (
              <TrendingDown className="w-4 h-4 text-rose-400 shrink-0" />
            )}
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span
              className={`text-xl font-bold font-mono tabular-nums ${
                monthlyNetProfitState.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              {monthlyNetProfitState.loaded
                ? formatCurrency(monthlyNetProfitState.netProfit, 0)
                : '—'}
            </span>
          </div>
          <div className="mt-3 flex items-center justify-between text-xs text-slate-400 pt-2 border-t border-slate-800 font-mono tabular-nums">
            <span
              className={
                monthlyNetProfitState.netProfit >= 0 ? 'text-emerald-400' : 'text-rose-400'
              }
            >
              {monthlyNetProfitState.netProfit >= 0
                ? `${monthlyNetProfitState.marginPct.toFixed(1)}% Margin`
                : 'Net Deficit'}
            </span>
            <span className="text-cyan-400 group-hover:translate-x-0.5 transition flex items-center gap-1">
              <Wallet className="w-3 h-3" />
              <span>Ledger &rarr;</span>
            </span>
          </div>
        </div>
      </div>

      {/* Period-Filtered Revenue & Recovery Widget (Daily PKT default, Monthly, Yearly, All-Time) */}
      <section className="bg-[#F8FAFC] dark:bg-slate-900/90 border border-[#D5DEE8] dark:border-slate-800 rounded-2xl p-4 sm:p-5 shadow-[0_1px_2px_rgba(15,23,42,0.04)] dark:shadow-lg space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-3 border-b border-[#D5DEE8] dark:border-slate-800">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <CreditCard className="w-4 h-4 text-[#3730A3] dark:text-indigo-400 shrink-0" />
              <h3 className="text-sm font-bold text-[#1E293B] dark:text-white tracking-tight">
                Revenue &amp; Recovery
              </h3>
              <span className="text-[11px] font-mono font-medium px-2 py-0.5 rounded-md bg-[#EEF2FF] text-[#3730A3] border border-[#C7D2FE] dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-500/30 whitespace-nowrap">
                {periodRevenueStats.periodContextLabel}
              </span>
            </div>
            <p className="text-xs text-[#64748B] dark:text-slate-400 mt-1">
              Live invoice billing, recovered collections, and unpaid dues scoped to PKT (Asia/Karachi).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div
              role="tablist"
              aria-label="Revenue period filter"
              className="inline-flex items-center gap-1 p-1 rounded-xl bg-[#F1F5F9] dark:bg-slate-950 border border-[#CBD5E1] dark:border-slate-800"
            >
              {(
                [
                  { id: 'daily', label: 'Daily' },
                  { id: 'monthly', label: 'Monthly' },
                  { id: 'yearly', label: 'Yearly' },
                  { id: 'all_time', label: 'All-Time' },
                ] as const
              ).map((tab) => {
                const active = revenuePeriod === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setRevenuePeriod(tab.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-[#EEF2FF] text-[#3730A3] border border-[#C7D2FE] shadow-xs dark:bg-indigo-500/20 dark:text-indigo-200 dark:border-indigo-400/50'
                        : 'text-[#475569] hover:text-[#1E293B] hover:bg-[#E2E8F0]/60 border border-transparent dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-800/70'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {revenuePeriod === 'daily' && (
              <div className="flex items-center gap-1.5 shrink-0">
                <label className="relative flex items-center">
                  <Calendar className="w-3.5 h-3.5 text-[#64748B] dark:text-slate-400 absolute left-2.5 pointer-events-none" />
                  <input
                    type="date"
                    aria-label="Select date for daily revenue"
                    value={selectedRevenueDate}
                    onChange={(e) => {
                      if (e.target.value) setSelectedRevenueDate(e.target.value);
                    }}
                    className="pl-8 pr-2.5 py-1.5 rounded-xl bg-[#F1F5F9] dark:bg-slate-950 border border-[#CBD5E1] dark:border-slate-700 text-xs font-mono text-[#1E293B] dark:text-slate-100 focus:outline-none focus:border-[#3B66F5] dark:focus:border-indigo-400"
                  />
                </label>
                {!periodRevenueStats.isToday && (
                  <button
                    type="button"
                    onClick={() => setSelectedRevenueDate(todayPktKey)}
                    className="px-2.5 py-1.5 rounded-xl bg-[#EEF2FF] hover:bg-[#E0E7FF] text-[#3730A3] border border-[#C7D2FE] dark:bg-indigo-950/70 dark:hover:bg-indigo-900/70 dark:text-indigo-200 dark:border-indigo-700/60 text-xs font-semibold cursor-pointer whitespace-nowrap shrink-0 transition"
                  >
                    Today
                  </button>
                )}
              </div>
            )}

            {revenuePeriod === 'monthly' && (
              <input
                type="month"
                aria-label="Select month for monthly revenue"
                value={selectedRevenueMonth}
                onChange={(e) => {
                  if (e.target.value) setSelectedRevenueMonth(e.target.value);
                }}
                className="px-3 py-1.5 rounded-xl bg-[#F1F5F9] dark:bg-slate-950 border border-[#CBD5E1] dark:border-slate-700 text-xs font-mono text-[#1E293B] dark:text-slate-100 focus:outline-none focus:border-[#3B66F5] dark:focus:border-indigo-400 shrink-0"
              />
            )}

            {revenuePeriod === 'yearly' && (
              <select
                aria-label="Select year for yearly revenue"
                value={selectedRevenueYear}
                onChange={(e) => setSelectedRevenueYear(e.target.value)}
                className="px-3 py-1.5 rounded-xl bg-[#F1F5F9] dark:bg-slate-950 border border-[#CBD5E1] dark:border-slate-700 text-xs font-mono font-semibold text-[#1E293B] dark:text-slate-100 focus:outline-none focus:border-[#3B66F5] dark:focus:border-indigo-400 shrink-0 cursor-pointer"
              >
                {availableRevenueYears.map((yr) => (
                  <option key={yr} value={yr}>
                    {yr}
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              onClick={() => onNavigateTab('billing')}
              className="px-2.5 py-1.5 rounded-xl bg-[#F1F5F9] hover:bg-[#E2E8F0] text-[#3730A3] border border-[#CBD5E1] dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-cyan-300 dark:border-slate-700 text-xs font-semibold cursor-pointer whitespace-nowrap shrink-0 transition"
            >
              Billing Ledger &rarr;
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {/* Badge 1: Billed */}
          <div className="bg-[#F1F5F9] dark:bg-slate-950/75 border border-[#CBD5E1] dark:border-slate-800 rounded-xl p-3.5 flex flex-col justify-between gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[#475569] dark:text-slate-400">
                {periodRevenueStats.metricPrefix} Billed
              </span>
              <span className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-[#E2E8F0] text-[#334155] dark:bg-slate-800 dark:text-slate-300 tabular-nums">
                {periodRevenueStats.billedInvoiceCount} inv
              </span>
            </div>
            <div className="text-xl sm:text-2xl font-bold font-mono tabular-nums text-[#1E293B] dark:text-white">
              {formatCurrency(periodRevenueStats.billedAmount, 0)}
            </div>
            <div className="text-[11px] text-[#64748B] dark:text-slate-400">
              {periodRevenueStats.billedInvoiceCount > 0
                ? `${periodRevenueStats.billedInvoiceCount} invoice${periodRevenueStats.billedInvoiceCount === 1 ? '' : 's'} generated`
                : 'No invoices generated in period'}
            </div>
          </div>

          {/* Badge 2: Collected / Recovered */}
          <div className="bg-[#ECFDF5] dark:bg-emerald-950/25 border border-[#A7F3D0] dark:border-emerald-800/60 rounded-xl p-3.5 flex flex-col justify-between gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[#166534] dark:text-emerald-300">
                {periodRevenueStats.metricPrefix} Collected / Recovered
              </span>
              <span className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-[#D1FAE5] text-[#166534] dark:bg-emerald-900/60 dark:text-emerald-300 tabular-nums">
                {periodRevenueStats.collectedTxCount} pmt
              </span>
            </div>
            <div className="text-xl sm:text-2xl font-bold font-mono tabular-nums text-[#14532D] dark:text-emerald-300">
              {formatCurrency(periodRevenueStats.collectedAmount, 0)}
            </div>
            <div className="text-[11px] text-[#166534]/85 dark:text-emerald-400/80">
              {periodRevenueStats.collectedTxCount > 0
                ? `${periodRevenueStats.collectedTxCount} verified receipt${periodRevenueStats.collectedTxCount === 1 ? '' : 's'}`
                : 'No payments recorded in period'}
            </div>
          </div>

          {/* Badge 3: Pending Dues */}
          <div className="bg-[#FEF2F2] dark:bg-rose-950/25 border border-[#FECACA] dark:border-rose-800/60 rounded-xl p-3.5 flex flex-col justify-between gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[#991B1B] dark:text-rose-300">
                {periodRevenueStats.metricPrefix} Pending Dues
              </span>
              <span className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-[#FEE2E2] text-[#991B1B] dark:bg-rose-900/60 dark:text-rose-300 tabular-nums">
                {periodRevenueStats.unpaidInvoiceCount} due
              </span>
            </div>
            <div className="text-xl sm:text-2xl font-bold font-mono tabular-nums text-[#7F1D1D] dark:text-rose-300">
              {formatCurrency(periodRevenueStats.pendingDuesAmount, 0)}
            </div>
            <div className="text-[11px] text-[#991B1B]/85 dark:text-rose-400/80">
              {periodRevenueStats.unpaidInvoiceCount > 0
                ? `${periodRevenueStats.unpaidInvoiceCount} unpaid/partial invoice${periodRevenueStats.unpaidInvoiceCount === 1 ? '' : 's'}`
                : 'Zero unpaid balance in period'}
            </div>
          </div>

          {/* Badge 4: Recovery % */}
          <div className="bg-[#EEF2FF] dark:bg-indigo-950/25 border border-[#C7D2FE] dark:border-indigo-800/60 rounded-xl p-3.5 flex flex-col justify-between gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[#3730A3] dark:text-indigo-300">
                {periodRevenueStats.recoveryPrefix} Recovery %
              </span>
              <TrendingUp className="w-3.5 h-3.5 text-[#3730A3] dark:text-indigo-400 shrink-0" />
            </div>
            <div className="text-xl sm:text-2xl font-bold font-mono tabular-nums text-[#312E81] dark:text-indigo-200">
              {periodRevenueStats.recoveryPct.toFixed(
                Number.isInteger(periodRevenueStats.recoveryPct) ? 0 : 1
              )}
              %
            </div>
            <div className="space-y-1">
              <div className="w-full h-1.5 rounded-full bg-[#C7D2FE]/60 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full rounded-full bg-[#3B66F5] dark:bg-indigo-400 transition-all duration-300"
                  style={{ width: `${Math.min(100, Math.max(0, periodRevenueStats.recoveryPct))}%` }}
                />
              </div>
              <div className="text-[11px] text-[#4338CA]/85 dark:text-indigo-300/80 font-mono tabular-nums">
                {periodRevenueStats.billedAmount > 0
                  ? `${formatCurrency(periodRevenueStats.collectedAmount, 0)} / ${formatCurrency(periodRevenueStats.billedAmount, 0)}`
                  : 'Collection ratio vs billed'}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Upgraded Modern NOC & Financial Charts Suite */}
      <ModernNocAnalyticsSuite
        onOpenDailyCashReport={() => onNavigateTab('daily_cash_report')}
      />

      {/* Usage Analytics Component with Recharts */}
      <UsageAnalytics />

      {/* Monthly / Date-Range Receiving vs. Pending Dues Analytics */}
      <ReceivingVsDuesChart autoFetch showFilterToolbar />

      {/* Quick Automation CRON Execution Bar */}
      <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl flex flex-wrap items-center justify-between gap-4 shadow-lg">
        <div>
          <span className="text-sm font-semibold text-slate-100 flex items-center gap-2">
            <Zap className="w-4 h-4 text-cyan-400" />
            Carrier Engine Automations & CRON Simulators
          </span>
          <p className="text-xs text-slate-400 mt-0.5">
            Trigger production CRON jobs manually to test invoice generation & MikroTik walled-garden isolation.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
          <button
            onClick={() => runMonthlyBillingCron()}
            className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold px-3.5 py-2 rounded-lg transition shadow-sm cursor-pointer"
          >
            <Zap className="w-3.5 h-3.5 shrink-0" />
            <span>Simulate 1st Month Billing CRON</span>
          </button>

          <button
            onClick={() => runOverdueScanCron()}
            className="flex items-center gap-1.5 bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold px-3.5 py-2 rounded-lg transition shadow-sm cursor-pointer"
          >
            <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
            <span>Simulate Overdue Walled Garden Scan</span>
          </button>
        </div>
      </div>

      {/* Bottom Grid: MikroTik Hardware Telemetry & Automated WhatsApp Feed */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Active MikroTik BNG Router Card */}
        {currentRouter ? (
          <div className="bg-slate-900/90 border border-slate-800 rounded-xl p-5 space-y-3.5 shadow-lg">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Server className="w-4 h-4 text-cyan-400" />
                <span className="font-bold text-slate-200 text-sm font-mono">{currentRouter.name}</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] bg-cyan-950 text-cyan-300 border border-cyan-800 px-2 py-0.5 rounded font-mono">
                  {routers.length} Fleet
                </span>
                <span className="text-[10px] bg-emerald-950 text-emerald-300 border border-emerald-800 px-2 py-0.5 rounded font-mono">
                  {currentRouter.version}
                </span>
              </div>
            </div>

            <p className="text-xs text-slate-400">{currentRouter.location}</p>

            <div className="space-y-2 text-xs">
              <div>
                <div className="flex justify-between text-slate-300 font-mono mb-1">
                  <span>CPU Load:</span>
                  <span className="text-cyan-400">{currentRouter.cpuLoad ?? 0}%</span>
                </div>
                <div className="w-full bg-slate-800 rounded-full h-1.5">
                  <div
                    className="bg-cyan-500 h-1.5 rounded-full transition-all duration-500"
                    style={{ width: `${currentRouter.cpuLoad || 0}%` }}
                  />
                </div>
              </div>

              <div>
                <div className="flex justify-between text-slate-300 font-mono mb-1">
                  <span>RAM Used:</span>
                  <span className="text-indigo-400">
                    {currentRouter.memoryUsageMb ?? 0} MB / {currentRouter.totalMemoryMb ?? 0} MB
                  </span>
                </div>
                <div className="w-full bg-slate-800 rounded-full h-1.5">
                  <div
                    className="bg-indigo-500 h-1.5 rounded-full"
                    style={{
                      width: `${
                        currentRouter.totalMemoryMb && currentRouter.totalMemoryMb > 0
                          ? ((currentRouter.memoryUsageMb || 0) / currentRouter.totalMemoryMb) * 100
                          : 0
                      }%`,
                    }}
                  />
                </div>
              </div>

              <div className="pt-2 border-t border-slate-800 flex justify-between text-slate-400 text-[11px] font-mono">
                <span>Uptime: {currentRouter.uptime || 'Offline'}</span>
                <span className="text-slate-300">IP: {currentRouter.ipAddress}</span>
              </div>
            </div>

            <button
              onClick={() => onNavigateTab('mikrotik')}
              className="w-full bg-slate-800 hover:bg-slate-700 text-white font-semibold text-xs py-2 rounded-lg transition text-center cursor-pointer shadow-sm"
            >
              Open MikroTik v7 Console &rarr;
            </button>
          </div>
        ) : (
          <div className="bg-slate-900/90 border border-slate-800 rounded-xl p-6 text-center space-y-3 shadow-lg flex flex-col items-center justify-center">
            <Server className="w-8 h-8 text-slate-600" />
            <h4 className="text-sm font-bold text-white">No MikroTik Routers Connected</h4>
            <p className="text-xs text-slate-400 max-w-xs">
              No MikroTik Routers Connected. Click "+ Add Router" to register a BNG/BRAS device.
            </p>
            <button
              onClick={() => onOpenAddRouterModal ? onOpenAddRouterModal() : onNavigateTab('mikrotik')}
              className="bg-sky-600 hover:bg-sky-500 text-white font-bold text-xs px-4 py-2 rounded-lg transition cursor-pointer shadow-sm"
            >
              + Add Router
            </button>
          </div>
        )}

        {/* WhatsApp Automated Delivery Feed */}
        <div className="bg-slate-900/90 border border-slate-800 rounded-xl p-5 space-y-3.5 shadow-lg">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Send className="w-4 h-4 text-emerald-400" />
              <span className="font-bold text-slate-200 text-sm">Automated WhatsApp Feed</span>
            </div>
            <span className="text-[10px] bg-emerald-950 text-emerald-300 px-2 py-0.5 rounded font-mono">
              Cloud API Active
            </span>
          </div>

          <div className="space-y-2.5 max-h-56 overflow-y-auto pr-1">
            {safeWhatsAppLogs.slice(0, 4).map((log) => (
              <div
                key={log.id}
                className="bg-slate-950/70 border border-slate-800/80 p-2.5 rounded text-xs space-y-1"
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-200">{log.recipientName}</span>
                  <span className="text-[10px] text-slate-500 font-mono">
                    {new Date(log.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
                <p className="text-slate-400 text-[11px] line-clamp-2">{log.messageBody}</p>
                <div className="flex items-center justify-between text-[10px] pt-1 text-slate-500">
                  <span className="font-mono text-slate-400">{log.recipientPhone}</span>
                  <span className="text-emerald-400 flex items-center gap-1">
                    <CheckCircle2 className="w-3 h-3" /> Delivered
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
