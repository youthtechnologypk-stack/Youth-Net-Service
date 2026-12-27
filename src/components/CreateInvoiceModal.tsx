import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  X,
  CreditCard,
  Search,
  Lock,
  CheckCircle2,
  Calendar,
  DollarSign,
  User,
  RefreshCw,
  AlertCircle,
  ShieldCheck,
  ChevronDown,
  Check,
  Wifi,
} from 'lucide-react';
import {
  supabase,
  SupabasePortalUser,
  computeNetBillingAmounts,
  resolveSubscriberDiscountAmount,
} from '../services/supabaseClient';
import { useCurrency } from '../context/CurrencyContext';
import { useISP } from '../context/ISPContext';
import { safeMikrotikFetch } from '../services/mikrotikRestClient';
import {
  addCalendarMonthDateString,
  fetchLiveMikrotikProfilesAndSecrets,
  restoreSubscriberOnInvoicePaid,
  safeInsertInvoiceInSupabase,
  syncSubscriberPackageAndRestoreIfPaid,
} from '../lib/billingAndNetwork';
import { computeBillingAnchorDay, extractYmdString } from '../lib/anniversaryBilling';
import { normalizePaymentTransactionMode } from '../lib/ledgerCanonical';
import {
  buildLiveMikrotikPlanOptions,
  resolvePreselectedInvoiceProfile,
  resolvePkrTariffForProfile,
} from '../lib/mikrotikProfileSync';
import {
  formatPackagePlanOptionLabel,
  getCachedPackageTariffs,
  loadPackageTariffsFromSupabase,
  lookupPackageTariffPrice,
  resolveMatchedMonthlyFeeForPackage,
} from '../lib/packageTariffs';
import { getStoredUser } from '../lib/auth';
import { triggerAutoWhatsAppNotification } from '../lib/whatsappRouting';
import {
  buildOwnershipStamp,
  filterFieldAgentsForUser,
  isResellerUser,
  isVisibleToCurrentUser,
  resolveResellerScope,
} from '../lib/resellerEngine';
import {
  getTodayPktDateKey,
  isValidYmdDate,
  pktYmdToIsoTimestamp,
} from '../lib/dateFilter';
import {
  computeSubscriberPreviousArrears,
  type ArrearsInvoiceLike,
} from '../lib/billingArrears';
import {
  addOneCalendarMonth,
  computeExactCalendarMonthRechargeExpiry,
  previewNextCalendarMonthExpiry,
  resolveInstallationAnchorDay,
  resolveInvoiceDueDateFromInstallation,
} from '../lib/calendarMonth';
import {
  buildScheduledAndCreditPermissionsPatch,
  computeCreditAppliedBilling,
  readSubscriberCreditBalance,
  readSubscriberScheduledPlan,
  readSubscriberScheduledPlanRate,
} from '../lib/planChange';
import {
  fetchUnbilledMaterialChargesForSubscriber,
  fetchUnbilledMaterialChargesMap,
  formatMaterialChargesNoteSegment,
  insertMaterialLogAdaptive,
  markMaterialLogsAsBilled,
  type UnbilledMaterialSummary,
} from '../lib/materialCharges';
import {
  buildMonthlyPackageInvoiceItem,
  collectUnbilledMaterialsForGroup,
  fetchUnbilledFieldMaterialLogsIndex,
  formatConsolidatedItemsNoteTag,
  insertInvoiceItemsSafe,
  markFieldMaterialLogsAsBilled,
  resolveAccountLabel,
  sumInvoiceItemAmounts,
  type ConsolidatedInvoiceItemDraft,
  type GroupMaterialBundle,
  type WhatsAppConsolidatedLineItem,
} from '../lib/billingGroups';

export interface PPPoESecretOption {
  name: string;
  profile: string;
  remoteAddress: string;
  displayName: string;
}

export interface CreateInvoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultCustomerId?: string;
  defaultSubscriberUsername?: string;
  defaultBillingMonth?: string;
  onSuccess?: (invoice?: any) => void;
}

export const PACKAGE_RATE_MAP: Record<string, number> = {
  '10M': 1500,
  '15M': 2000,
  '20M': 2500,
  '30M': 3000,
  '50M': 3500,
  '100M': 5000,
};

export const resolvePackageRate = (profileOrSpeed?: string, monthlyFee?: number): number => {
  if (monthlyFee && Number(monthlyFee) > 0) return Number(monthlyFee);
  if (!profileOrSpeed) return 2000;
  return lookupPackageTariffPrice(profileOrSpeed).pricePkr;
};

function computeRechargedCalendarMonthExpiry(
  currentExpiryRaw?: string | null,
  paymentDateRaw?: string | null,
  installationDate?: string | null,
  anchorDay?: number | null,
  invoiceDueDateRaw?: string | null
): string {
  return computeExactCalendarMonthRechargeExpiry({
    invoiceDueDateRaw: invoiceDueDateRaw || null,
    currentExpiryRaw,
    referenceDate: paymentDateRaw || getTodayPktDateKey(),
    installationDate,
    anchorDay,
    months: 1,
  }).expiryYmd;
}

export const CreateInvoiceModal: React.FC<CreateInvoiceModalProps> = ({
  isOpen,
  onClose,
  defaultCustomerId,
  defaultSubscriberUsername,
  onSuccess,
}) => {
  const { formatCurrency, currencySymbol } = useCurrency();
  const { routers, selectedRouterId, packages, profilePriceMap } = useISP();

  const activeRouter = useMemo(
    () => routers.find((r) => r.id === selectedRouterId) || routers[0],
    [routers, selectedRouterId]
  );

  // Resolved subscriber identifier
  const lockedSubscriber = defaultSubscriberUsername || defaultCustomerId || '';
  const isLocked = Boolean(lockedSubscriber);

  // Form states - default Due Date = Subscriber installation_date anchor in current PKT month (fallback today PKT)
  const [selectedSubscriberUsername, setSelectedSubscriberUsername] = useState<string>(lockedSubscriber);
  const [selectedPackageProfile, setSelectedPackageProfile] = useState<string>('');
  const [baseRate, setBaseRate] = useState<number | string>(2000);
  const [discountAmount, setDiscountAmount] = useState<number | string>(0);
  const [anchorDay, setAnchorDay] = useState<number>(() => Number(getTodayPktDateKey().slice(8, 10)) || 1);
  const [dueDate, setDueDate] = useState<string>(() => getTodayPktDateKey());
  const [initialStatus, setInitialStatus] = useState<'DUE' | 'PAID'>('DUE');
  const [paymentReceivedDate, setPaymentReceivedDate] = useState<string>(() => getTodayPktDateKey());
  const [paymentMethod, setPaymentMethod] = useState<string>('Cash');
  const [selectedAgentId, setSelectedAgentId] = useState<string>('');
  const [scheduledPlanHint, setScheduledPlanHint] = useState<string | null>(null);
  const [availableCreditBalance, setAvailableCreditBalance] = useState<number>(0);
  const [applyCreditBalance, setApplyCreditBalance] = useState<boolean>(true);
  const [pendingMaterials, setPendingMaterials] = useState<UnbilledMaterialSummary>({
    totalAmount: 0,
    items: [],
    itemIds: [],
    summaryLabel: '',
  });
  const [includePendingMaterials, setIncludePendingMaterials] = useState<boolean>(true);
  const [extraMaterialCharge, setExtraMaterialCharge] = useState<number | string>(0);
  const [extraMaterialLabel, setExtraMaterialLabel] = useState<string>('');
  const [groupMembers, setGroupMembers] = useState<Array<Record<string, any>>>([]);
  const [activeBillingGroupId, setActiveBillingGroupId] = useState<string | null>(null);
  const [groupMaterialBundle, setGroupMaterialBundle] = useState<GroupMaterialBundle | null>(null);

  const billingSummary = useMemo(
    () => computeNetBillingAmounts(Number(baseRate) || 0, Math.max(0, Number(discountAmount) || 0)),
    [baseRate, discountAmount]
  );

  const siblingGroupEntries = useMemo(() => {
    const primaryLower = (selectedSubscriberUsername || lockedSubscriber || '').trim().toLowerCase();
    return (groupMembers || [])
      .filter((m) => String(m?.username || '').trim().toLowerCase() !== primaryLower)
      .map((m) => {
        const mSched = readSubscriberScheduledPlan(m as any);
        const mSchedRate = readSubscriberScheduledPlanRate(m as any);
        const pkgName =
          mSched ||
          String(
            m.original_package_profile ||
              m.package_profile_name ||
              m.package_name ||
              m.package_speed ||
              'Fiber Broadband'
          ).trim() ||
          'Fiber Broadband';
        const rate = mSched
          ? mSchedRate && mSchedRate > 0
            ? mSchedRate
            : resolvePackageRate(mSched)
          : Number(m.package_rate) > 0
            ? Math.round(Number(m.package_rate))
            : Number((m as any).commercial_rate) > 0
              ? Math.round(Number((m as any).commercial_rate))
              : Number(m.monthly_fee) > 0
                ? Math.round(Number(m.monthly_fee))
                : resolvePackageRate(pkgName);
        return {
          account: m,
          username: String(m.username || '').trim().toLowerCase(),
          label: resolveAccountLabel(m),
          packageName: pkgName,
          rate,
        };
      });
  }, [groupMembers, selectedSubscriberUsername, lockedSubscriber]);

  const siblingPackageTotal = useMemo(
    () => siblingGroupEntries.reduce((sum, entry) => sum + (Number(entry.rate) || 0), 0),
    [siblingGroupEntries]
  );

  const pendingMaterialAmount = includePendingMaterials ? Math.round(pendingMaterials.totalAmount) : 0;
  const extraMaterialAmount = Math.max(0, Math.round(Number(extraMaterialCharge) || 0));
  const totalMaterialCharges = pendingMaterialAmount + extraMaterialAmount;

  const creditBilling = useMemo(
    () =>
      computeCreditAppliedBilling({
        netBillAmount: billingSummary.netAmount + siblingPackageTotal + totalMaterialCharges,
        creditBalance: applyCreditBalance ? availableCreditBalance : 0,
      }),
    [billingSummary.netAmount, siblingPackageTotal, totalMaterialCharges, applyCreditBalance, availableCreditBalance]
  );

  // Dropdown & Search states for MikroTik PPPoE secrets & live profiles
  const [secretOptions, setSecretOptions] = useState<PPPoESecretOption[]>([]);
  const [liveMikrotikProfiles, setLiveMikrotikProfiles] = useState<
    Array<{ name: string; rateLimit?: string }>
  >([]);
  const [liveMikrotikSecrets, setLiveMikrotikSecrets] = useState<Array<Record<string, any>>>([]);
  const [portalClients, setPortalClients] = useState<Array<Record<string, any>>>([]);
  const [openUnpaidInvoices, setOpenUnpaidInvoices] = useState<ArrearsInvoiceLike[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isDropdownOpen, setIsDropdownOpen] = useState<boolean>(false);
  const [isLoadingSecrets, setIsLoadingSecrets] = useState<boolean>(false);

  // Agents list from Supabase portal_users
  const [portalAgents, setPortalAgents] = useState<SupabasePortalUser[]>([]);

  const priorArrearsInfo = useMemo(() => {
    const activeUser = (selectedSubscriberUsername || searchQuery || lockedSubscriber || '').trim();
    if (!activeUser) return { previousArrears: 0, priorInvoiceCount: 0, priorInvoices: [] };
    return computeSubscriberPreviousArrears({
      subscriberUsername: activeUser,
      invoices: openUnpaidInvoices,
      targetDueDateYmd: dueDate,
    });
  }, [selectedSubscriberUsername, searchQuery, lockedSubscriber, openUnpaidInvoices, dueDate]);

  // Submitting, Feedback & Notifications
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const dropdownRef = useRef<HTMLDivElement>(null);

  // 1. Fetch live PPPoE profiles (/ppp/profile), secrets (/ppp/secret & /ppp/active) + Supabase
  const loadSubscribersAndSecrets = async () => {
    setIsLoadingSecrets(true);
    const optionsMap = new Map<string, PPPoESecretOption>();

    try {
      let fetchedProfiles: Array<{ name: string; rateLimit?: string }> = [];
      let fetchedSecrets: Array<Record<string, any>> = [];
      let fetchedClients: Array<Record<string, any>> = [];

      const loggedInUser = getStoredUser();

      // 1.0 Fetch portal_users + open unpaid invoices for arrears preview
      let allPortalRows: SupabasePortalUser[] = [];
      try {
        const [{ data: allUsersData }, { data: unpaidInvData }] = await Promise.all([
          supabase.from('portal_users').select('*'),
          supabase
            .from('invoices')
            .select('id, invoice_no, subscriber_username, amount, net_amount, paid_amount, status, due_date, created_at')
            .neq('status', 'PAID'),
        ]);
        if (Array.isArray(allUsersData)) {
          allPortalRows = allUsersData as SupabasePortalUser[];
        }
        if (Array.isArray(unpaidInvData)) {
          setOpenUnpaidInvoices(unpaidInvData as ArrearsInvoiceLike[]);
        }
      } catch (err) {
        console.warn('Could not query portal_users for clients:', err);
      }

      const resellerScope = resolveResellerScope(loggedInUser, allPortalRows);
      const isIsolatedReseller = resellerScope.isIsolated;
      const isAllowedUsername = (uname: string): boolean => {
        if (!isIsolatedReseller) return true;
        const clean = uname.trim().toLowerCase();
        return Boolean(clean && resellerScope.allowedSubscriberUsernames?.has(clean));
      };

      const rawClients = allPortalRows.filter(
        (u) => String(u.role || '').toUpperCase() === 'CLIENT'
      );
      fetchedClients = isIsolatedReseller
        ? rawClients.filter((c) =>
            isVisibleToCurrentUser(c, loggedInUser, {
              childSubDealerIds: resellerScope.allowedResellerIds,
              allowedSubscriberUsernames: resellerScope.allowedSubscriberUsernames,
            })
          )
        : rawClients;
      setPortalClients(fetchedClients as Array<Record<string, any>>);

      // 1.1 Fetch live MikroTik /ppp/profile and /ppp/secret via REST proxy
      try {
        const mk = await fetchLiveMikrotikProfilesAndSecrets(activeRouter);
        fetchedProfiles = mk.profiles;
        fetchedSecrets = isIsolatedReseller
          ? mk.secrets.filter((sec: any) => isAllowedUsername(String(sec.name || sec.user || '')))
          : mk.secrets;
        if (mk.profiles.length > 0) setLiveMikrotikProfiles(mk.profiles);
        if (fetchedSecrets.length > 0) setLiveMikrotikSecrets(fetchedSecrets);

        fetchedSecrets.forEach((sec: any) => {
          const name = String(sec.name || sec.user || '').trim();
          if (name && isAllowedUsername(name)) {
            const profile = sec.profile || 'Default';
            const remoteAddress = sec['remote-address'] || sec.remoteAddress || sec.address || 'Dynamic';
            optionsMap.set(name.toLowerCase(), {
              name,
              profile,
              remoteAddress,
              displayName: `${name} (${profile} - ${remoteAddress})`,
            });
          }
        });
      } catch (err) {
        console.warn('Could not query MikroTik profiles/secrets:', err);
      }

      // 1.2 Fetch MikroTik active sessions from REST proxy (filtered strictly by reseller scope)
      try {
        const actRes = await safeMikrotikFetch('/api/mikrotik/ppp/active', {}, activeRouter);
        if (actRes.ok) {
          const activeData = await actRes.json();
          if (Array.isArray(activeData)) {
            activeData.forEach((act: any) => {
              const name = String(act.name || act.user || '').trim();
              if (name && isAllowedUsername(name) && !optionsMap.has(name.toLowerCase())) {
                const profile = act.profile || act.service || 'Default';
                const remoteAddress = act.address || act['caller-id'] || 'Dynamic IP';
                optionsMap.set(name.toLowerCase(), {
                  name,
                  profile,
                  remoteAddress,
                  displayName: `${name} (${profile} - ${remoteAddress})`,
                });
              }
            });
          }
        }
      } catch (err) {
        console.warn('Could not query /api/mikrotik/ppp/active:', err);
      }

      // 1.3 Add scoped Supabase portal_users clients into optionsMap
      fetchedClients.forEach((client: any) => {
        const name = String(client.username || '').trim();
        if (name && !optionsMap.has(name.toLowerCase())) {
          const profile =
            client.original_package_profile ||
            client.package_name ||
            client.package_profile_name ||
            client.package_speed ||
            'Active';
          const remoteAddress = 'Supabase Client';
          optionsMap.set(name.toLowerCase(), {
            name,
            profile,
            remoteAddress,
            displayName: `${name} (${profile} - ${remoteAddress})`,
          });
        }
      });

      // 1.4 If lockedSubscriber provided (and allowed in scope), guarantee it exists in list
      if (
        lockedSubscriber &&
        isAllowedUsername(lockedSubscriber) &&
        !optionsMap.has(lockedSubscriber.toLowerCase())
      ) {
        optionsMap.set(lockedSubscriber.toLowerCase(), {
          name: lockedSubscriber,
          profile: 'Active Subscriber',
          remoteAddress: 'Profile Locked',
          displayName: `${lockedSubscriber} (Active Subscriber - Profile Locked)`,
        });
      }

      const optionsArray = Array.from(optionsMap.values()).sort((a, b) =>
        a.name.localeCompare(b.name)
      );

      setSecretOptions(optionsArray);

      const initialUser = lockedSubscriber || (optionsArray[0]?.name || '');
      if (lockedSubscriber) {
        setSelectedSubscriberUsername(lockedSubscriber);
        setSearchQuery(lockedSubscriber);
      } else if (!selectedSubscriberUsername && optionsArray.length > 0) {
        setSelectedSubscriberUsername(optionsArray[0].name);
        setSearchQuery(optionsArray[0].displayName);
      }

      if (initialUser) {
        const cleanU = initialUser.trim().toLowerCase();
        const clientMatch =
          fetchedClients.find((c) => String(c.username || '').trim().toLowerCase() === cleanU) ||
          null;
        const resolved = resolvePreselectedInvoiceProfile({
          username: initialUser,
          secrets: fetchedSecrets,
          subscriber: clientMatch,
          mikrotikProfiles: fetchedProfiles,
        });
        if (clientMatch) {
          const todayPkt = getTodayPktDateKey();
          const subAnchor = resolveInstallationAnchorDay({
            installationDate: (clientMatch as any).installation_date,
            billingAnchorDay: (clientMatch as any).billing_anchor_day,
            createdAt: (clientMatch as any).created_at,
            expiryDate: (clientMatch as any).expiry_date || (clientMatch as any).next_billing_date,
            fallbackDate: todayPkt,
          });
          const alignedDue = resolveInvoiceDueDateFromInstallation({
            installationDate: (clientMatch as any).installation_date,
            billingAnchorDay: (clientMatch as any).billing_anchor_day,
            createdAt: (clientMatch as any).created_at,
            expiryDate: (clientMatch as any).expiry_date || (clientMatch as any).next_billing_date,
            referenceDate: todayPkt,
          });
          setAnchorDay(subAnchor);
          setDueDate(alignedDue);
          const subDiscount = resolveSubscriberDiscountAmount(clientMatch as any);
          setDiscountAmount(subDiscount);
          const subBase =
            Number((clientMatch as any).commercial_rate) > 0
              ? Number((clientMatch as any).commercial_rate)
              : Number(clientMatch.monthly_fee) > 0
                ? Number(clientMatch.monthly_fee)
                : 0;
          if (subBase > 0) {
            setBaseRate(subBase);
          }
        }
        if (resolved.selectedProfile) {
          setSelectedPackageProfile(resolved.selectedProfile);
          const hasExplicitBase =
            Number((clientMatch as any)?.commercial_rate) > 0 ||
            Number(clientMatch?.monthly_fee) > 0;
          if (!hasExplicitBase) {
            const tariff = resolvePkrTariffForProfile(resolved.selectedProfile, {
              profilePriceMap,
              packages,
              portalClients: fetchedClients,
            });
            setBaseRate(tariff.pricePkr);
          }
        }
      }
    } catch (err) {
      console.error('Error loading subscribers and secrets:', err);
    } finally {
      setIsLoadingSecrets(false);
    }
  };

  // 2. Fetch live field agents strictly scoped to the logged-in Master ISP / Dealer / Sub-Dealer
  const loadPortalAgents = async () => {
    try {
      const { data, error } = await supabase
        .from('portal_users')
        .select('*')
        .order('full_name', { ascending: true });

      if (!error && Array.isArray(data)) {
        const allRows = data as SupabasePortalUser[];
        const activeUser = getStoredUser();
        const scoped = filterFieldAgentsForUser(allRows, activeUser, {
          allPortalUsers: allRows,
        });
        setPortalAgents(scoped);
      }
    } catch (err) {
      console.warn('Failed to load agents from portal_users:', err);
    }
  };

  // Auto-fill rate, user discount, MikroTik profile & monthly anniversary due date helper
  const autoFillRateForSubscriber = async (subUsername: string, fallbackProfile?: string) => {
    try {
      const clean = subUsername.trim().toLowerCase();
      const [{ data }, unbilledMatSummary, fieldLogsIndex, invMatMap] = await Promise.all([
        supabase
          .from('portal_users')
          .select('*')
          .eq('username', clean)
          .maybeSingle(),
        fetchUnbilledMaterialChargesForSubscriber(supabase, clean),
        fetchUnbilledFieldMaterialLogsIndex(supabase),
        fetchUnbilledMaterialChargesMap(supabase),
      ]);

      const groupId = String((data as any)?.billing_group_id || '').trim() || null;
      setActiveBillingGroupId(groupId);
      let resolvedMembers: Array<Record<string, any>> = data ? [data as Record<string, any>] : [];
      if (groupId) {
        try {
          const { data: siblingRows } = await supabase
            .from('portal_users')
            .select('*')
            .eq('billing_group_id', groupId);
          if (Array.isArray(siblingRows) && siblingRows.length > 0) {
            resolvedMembers = siblingRows.filter(
              (r: any) => String(r.account_status || 'ACTIVE').toUpperCase() !== 'DELETED'
            );
          }
        } catch {}
      }
      setGroupMembers(resolvedMembers);

      const mergedInvMap = new Map<string, any>(invMatMap);
      if (!mergedInvMap.has(clean) && unbilledMatSummary.items.length > 0) {
        mergedInvMap.set(clean, unbilledMatSummary);
      }
      const bundle = collectUnbilledMaterialsForGroup({
        members: resolvedMembers.length > 0 ? resolvedMembers : [{ username: clean }],
        fieldLogsIndex,
        inventoryLogsByUsername: mergedInvMap,
      });
      setGroupMaterialBundle(bundle);
      setPendingMaterials({
        totalAmount: Math.round(bundle.totalMaterialAmount),
        items: [
          ...bundle.inventoryLogs,
          ...bundle.fieldMaterialLogs.map((fm) => ({
            id: String(fm.id || ''),
            subscriber_username: String(fm.subscriber_username || clean),
            item_name: String(fm.material_category || fm.item_name || 'Field Material'),
            quantity: Number(fm.quantity) || 1,
            unit_cost: Number(fm.unit_cost) || Number(fm.amount) || 0,
          })),
        ] as any,
        itemIds: bundle.inventoryLogIds,
        summaryLabel: bundle.summaryLabel,
      });
      setIncludePendingMaterials(bundle.totalMaterialAmount > 0);

      let schedPlan: string | null = null;
      let schedRate: number | null = null;
      const todayPkt = getTodayPktDateKey();
      const matchedFallbackClient =
        data ||
        portalClients.find((c) => String(c.username || '').trim().toLowerCase() === clean) ||
        null;
      if (matchedFallbackClient) {
        const subAnchor = resolveInstallationAnchorDay({
          installationDate: (matchedFallbackClient as any).installation_date,
          billingAnchorDay: (matchedFallbackClient as any).billing_anchor_day,
          createdAt: (matchedFallbackClient as any).created_at,
          expiryDate:
            (matchedFallbackClient as any).expiry_date ||
            (matchedFallbackClient as any).next_billing_date,
          fallbackDate: todayPkt,
        });
        const alignedDue = resolveInvoiceDueDateFromInstallation({
          installationDate: (matchedFallbackClient as any).installation_date,
          billingAnchorDay: (matchedFallbackClient as any).billing_anchor_day,
          createdAt: (matchedFallbackClient as any).created_at,
          expiryDate:
            (matchedFallbackClient as any).expiry_date ||
            (matchedFallbackClient as any).next_billing_date,
          referenceDate: todayPkt,
        });
        setAnchorDay(subAnchor);
        setDueDate(alignedDue);
      } else {
        setAnchorDay(Number(todayPkt.slice(8, 10)) || 1);
        setDueDate(todayPkt);
      }
      if (data) {
        setDiscountAmount(resolveSubscriberDiscountAmount(data as any));
        schedPlan = readSubscriberScheduledPlan(data as any);
        schedRate = readSubscriberScheduledPlanRate(data as any);
        const credBal = readSubscriberCreditBalance(data as any);
        setScheduledPlanHint(schedPlan);
        setAvailableCreditBalance(credBal);
        setApplyCreditBalance(credBal > 0);
      } else {
        setDiscountAmount(0);
        setScheduledPlanHint(null);
        setAvailableCreditBalance(0);
        setApplyCreditBalance(false);
      }

      const resolved = resolvePreselectedInvoiceProfile({
        username: clean,
        invoicePackage: schedPlan || fallbackProfile,
        secrets: liveMikrotikSecrets,
        subscriber: (data as any) || null,
        mikrotikProfiles: liveMikrotikProfiles,
      });

      const preferredProfile = schedPlan || resolved.selectedProfile;
      if (preferredProfile) {
        setSelectedPackageProfile(preferredProfile);
      }

      if (schedPlan) {
        if (schedRate && schedRate > 0) {
          setBaseRate(schedRate);
          return;
        }
        const tariff = resolvePkrTariffForProfile(schedPlan, {
          profilePriceMap,
          packages,
          portalClients,
        });
        if (tariff.pricePkr > 0) {
          setBaseRate(tariff.pricePkr);
          return;
        }
      }

      const explicitRate =
        Number((data as any)?.package_rate) > 0
          ? Number((data as any).package_rate)
          : Number((data as any)?.commercial_rate) > 0
            ? Number((data as any).commercial_rate)
            : Number((data as any)?.monthly_fee) > 0
              ? Number((data as any).monthly_fee)
              : 0;

      if (explicitRate > 0) {
        setBaseRate(explicitRate);
        return;
      }

      if (preferredProfile) {
        const tariff = resolvePkrTariffForProfile(preferredProfile, {
          profilePriceMap,
          packages,
          portalClients,
        });
        setBaseRate(tariff.pricePkr);
        return;
      }

      const rate = resolvePackageRate((data as any)?.package_speed || fallbackProfile);
      setBaseRate(rate);
    } catch {
      setDiscountAmount(0);
      setScheduledPlanHint(null);
      setAvailableCreditBalance(0);
      setApplyCreditBalance(false);
      setBaseRate(resolvePackageRate(fallbackProfile));
    }
  };

  // Initialize on open
  useEffect(() => {
    if (isOpen) {
      setToastMessage(null);
      setErrorMessage(null);
      setIsSubmitting(false);
      setDueDate(getTodayPktDateKey());
      setInitialStatus('DUE');
      setPaymentReceivedDate(getTodayPktDateKey());
      setPaymentMethod('Cash');

      if (lockedSubscriber) {
        setSelectedSubscriberUsername(lockedSubscriber);
        setSearchQuery(lockedSubscriber);
        autoFillRateForSubscriber(lockedSubscriber);
      }

      loadSubscribersAndSecrets();
      loadPortalAgents();
    }
  }, [isOpen, lockedSubscriber]);

  // Close dropdown on outside click
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  // Filtered PPPoE secrets for searchable combobox
  const filteredSecretOptions = useMemo(() => {
    if (!searchQuery.trim()) return secretOptions;
    const q = searchQuery.toLowerCase().trim();
    return (secretOptions || []).filter(
      (opt) =>
        (opt?.name || '').toLowerCase().includes(q) ||
        (opt?.profile || '').toLowerCase().includes(q) ||
        (opt?.remoteAddress || '').toLowerCase().includes(q) ||
        (opt?.displayName || '').toLowerCase().includes(q)
    );
  }, [secretOptions, searchQuery]);

  const [freshTariffMap, setFreshTariffMap] = useState<Record<string, number>>({});

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    loadPackageTariffsFromSupabase()
      .then((tariffs) => {
        if (active && tariffs && Object.keys(tariffs).length > 0) {
          setFreshTariffMap(tariffs);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [isOpen]);

  const effectiveTariffMap = useMemo(
    () => ({ ...(profilePriceMap || {}), ...freshTariffMap }),
    [profilePriceMap, freshTariffMap]
  );

  const planOptions = useMemo(() => {
    return buildLiveMikrotikPlanOptions({
      mikrotikProfiles: liveMikrotikProfiles,
      secrets: liveMikrotikSecrets,
      portalClients,
      assignedProfileName: selectedPackageProfile || null,
      profilePriceMap: effectiveTariffMap,
      packages,
    });
  }, [
    liveMikrotikProfiles,
    liveMikrotikSecrets,
    portalClients,
    selectedPackageProfile,
    effectiveTariffMap,
    packages,
  ]);

  // Handle subscriber selection with auto package rate populate
  const handleSelectOption = (opt: PPPoESecretOption) => {
    setSelectedSubscriberUsername(opt.name);
    setSearchQuery(opt.displayName);
    setIsDropdownOpen(false);
    autoFillRateForSubscriber(opt.name, opt.profile);
  };

  // Form submission: Direct Supabase insert + safe package_profile sync
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setToastMessage(null);

    const subUsername = (selectedSubscriberUsername || searchQuery || lockedSubscriber).trim().toLowerCase();
    if (!subUsername) {
      setErrorMessage('Please select a valid subscriber.');
      return;
    }

    const rawBaseRate = Number(baseRate);
    const rawDiscount = Math.max(0, Number(discountAmount) || 0);
    if (isNaN(rawBaseRate) || rawBaseRate <= 0) {
      setErrorMessage('Please specify a package rate greater than 0.');
      return;
    }
    const {
      baseAmount: numBaseAmount,
      discountAmount: numDiscountAmount,
      netAmount: netPackageBeforeMaterial,
    } = computeNetBillingAmounts(rawBaseRate, rawDiscount);

    const activePendingMat = includePendingMaterials ? pendingMaterials : { totalAmount: 0, items: [], itemIds: [], summaryLabel: '' };
    const extraMatAmt = Math.max(0, Math.round(Number(extraMaterialCharge) || 0));
    const numMaterialCharges = Math.round(activePendingMat.totalAmount) + extraMatAmt;
    const netBeforeCredit = netPackageBeforeMaterial + siblingPackageTotal + numMaterialCharges;

    if (netBeforeCredit <= 0) {
      setErrorMessage('Net payable amount must be greater than 0 after discount.');
      return;
    }

    const appliedCreditInfo = computeCreditAppliedBilling({
      netBillAmount: netBeforeCredit,
      creditBalance: applyCreditBalance ? availableCreditBalance : 0,
    });
    const numNetAmount = appliedCreditInfo.finalPayable;

    if (!dueDate) {
      setErrorMessage('Please select an invoice due date.');
      return;
    }

    if (initialStatus === 'PAID' && !isValidYmdDate(paymentReceivedDate)) {
      setErrorMessage('Please select a valid Payment Received Date (YYYY-MM-DD).');
      return;
    }

    setIsSubmitting(true);

    try {
      // 1. Auto-generate valid unique invoice number
      const generatedInvoiceNo = `INV-${new Date().getFullYear()}${String(
        new Date().getMonth() + 1
      ).padStart(2, '0')}-${Math.floor(1000 + Math.random() * 9000)}`;

      // 2. Identify assigned agent, selected package profile & ownership stamp
      const selectedAgent = portalAgents.find((a) => a.id === selectedAgentId);
      const cleanProfile = (selectedPackageProfile || '').trim();
      const loggedInUser = getStoredUser();
      const matchedClient = portalClients.find(
        (c) => String(c.username || '').trim().toLowerCase() === subUsername
      );
      const ownershipStamp = isResellerUser(loggedInUser)
        ? buildOwnershipStamp(loggedInUser)
        : {
            dealer_id: matchedClient?.dealer_id || null,
            sub_dealer_id: matchedClient?.sub_dealer_id || null,
            created_by_id: loggedInUser?.id || null,
          };

      const isInitiallyPaid = initialStatus === 'PAID' || numNetAmount === 0;
      const cleanPayYmd = isValidYmdDate(paymentReceivedDate)
        ? paymentReceivedDate.trim()
        : getTodayPktDateKey();
      const paidIso = pktYmdToIsoTimestamp(cleanPayYmd);

      const noteSegments: string[] = [];
      if (scheduledPlanHint) {
        noteSegments.push(`Scheduled plan applied: ${scheduledPlanHint}.`);
      }
      const matDetailParts: string[] = [];
      if (activePendingMat.summaryLabel) matDetailParts.push(activePendingMat.summaryLabel);
      if (extraMatAmt > 0) {
        const label = (extraMaterialLabel || '').trim() || 'Additional Material Charge';
        matDetailParts.push(`${label} (Rs. ${extraMatAmt.toLocaleString()})`);
      }
      if (numMaterialCharges > 0) {
        noteSegments.push(
          formatMaterialChargesNoteSegment(numMaterialCharges, matDetailParts.join(', '))
        );
      }
      if (appliedCreditInfo.creditApplied > 0) {
        noteSegments.push(`Credit Balance Applied: -Rs. ${appliedCreditInfo.creditApplied.toLocaleString()}.`);
      }
      if (priorArrearsInfo.previousArrears > 0 && !isInitiallyPaid) {
        noteSegments.push(
          `Previous unpaid balance: Rs. ${priorArrearsInfo.previousArrears.toLocaleString()}. Total combined payable: Rs. ${(numNetAmount + priorArrearsInfo.previousArrears).toLocaleString()}.`
        );
      }

      // Build consolidated invoice_items drafts (primary + sibling group accounts + group materials + manual extra material)
      const primaryAccountObj: Record<string, any> =
        groupMembers.find((m) => String(m?.username || '').trim().toLowerCase() === subUsername) ||
        matchedClient || { username: subUsername };
      const invoiceItemDrafts: ConsolidatedInvoiceItemDraft[] = [
        buildMonthlyPackageInvoiceItem({
          account: primaryAccountObj,
          packagePrice: numBaseAmount,
          packageName: cleanProfile || primaryAccountObj?.package_speed || 'Fiber Broadband',
        }),
        ...siblingGroupEntries.map((entry) =>
          buildMonthlyPackageInvoiceItem({
            account: entry.account,
            packagePrice: entry.rate,
            packageName: entry.packageName,
          })
        ),
      ];
      if (includePendingMaterials && groupMaterialBundle && groupMaterialBundle.lineItems.length > 0) {
        invoiceItemDrafts.push(...groupMaterialBundle.lineItems);
      }
      if (extraMatAmt > 0) {
        invoiceItemDrafts.push({
          subscriber_id: primaryAccountObj?.id ? String(primaryAccountObj.id) : null,
          subscriber_username: subUsername,
          account_label: resolveAccountLabel(primaryAccountObj) || null,
          item_type: 'material_charge',
          description: (extraMaterialLabel || '').trim() || 'Additional Material Charge',
          amount: extraMatAmt,
          quantity: 1,
          unit_price: extraMatAmt,
          source_table: 'manual',
          source_id: null,
        });
      }

      const consolidatedNoteTag =
        siblingGroupEntries.length > 0 || activeBillingGroupId
          ? formatConsolidatedItemsNoteTag(invoiceItemDrafts)
          : '';
      if (consolidatedNoteTag) {
        noteSegments.push(consolidatedNoteTag);
      }

      const waConsolidatedItems: WhatsAppConsolidatedLineItem[] = invoiceItemDrafts.map((it) => ({
        itemType: it.item_type,
        accountLabel: it.account_label || null,
        username: it.subscriber_username || null,
        description: it.description,
        amount: it.amount,
      }));

      const totalPackageAmount = sumInvoiceItemAmounts(
        invoiceItemDrafts.filter((it) => it.item_type === 'monthly_package')
      );

      const prePaidExpirySnap = isInitiallyPaid
        ? extractYmdString(
            matchedClient?.expiry_date || (matchedClient as any)?.next_billing_date || undefined
          ) || null
        : null;
      const prePaidStatusSnap = isInitiallyPaid && matchedClient
        ? String(
            matchedClient.account_status ||
              (matchedClient.is_suspended || matchedClient.billing_status === 'SUSPENDED_EXPIRED'
                ? 'EXPIRED'
                : 'ACTIVE')
          )
            .trim()
            .toUpperCase()
        : null;

      const subAnchorDay = resolveInstallationAnchorDay({
        installationDate: (matchedClient as any)?.installation_date,
        billingAnchorDay: (matchedClient as any)?.billing_anchor_day,
        createdAt: (matchedClient as any)?.created_at,
        expiryDate: (matchedClient as any)?.expiry_date || (matchedClient as any)?.next_billing_date,
        fallbackDate: dueDate || cleanPayYmd,
      });

      // Strict rule: when generated as PAID, new validity is strictly invoice.due_date + 1 month
      const cleanDueYmd = isValidYmdDate(dueDate) ? dueDate.trim() : null;
      let paidComputedExpiry = cleanDueYmd
        ? addOneCalendarMonth(cleanDueYmd, subAnchorDay || Number(cleanDueYmd.slice(8, 10)) || 1)
        : computeRechargedCalendarMonthExpiry(
            matchedClient?.expiry_date || (matchedClient as any)?.next_billing_date || null,
            cleanPayYmd,
            (matchedClient as any)?.installation_date || null,
            subAnchorDay,
            dueDate || null
          );

      // 3. Exact database schema payload - net payable + base/discount breakdown + billing_group_id
      const invoicePayload: Record<string, any> = {
        invoice_no: generatedInvoiceNo,
        subscriber_username: subUsername,
        ...(activeBillingGroupId ? { billing_group_id: activeBillingGroupId } : {}),
        assigned_agent_id: selectedAgentId || null,
        assigned_agent_name: selectedAgent ? selectedAgent.full_name : null,
        amount: numNetAmount,
        base_amount: totalPackageAmount,
        ...(numMaterialCharges > 0 ? { material_charges: numMaterialCharges } : {}),
        discount_amount: numDiscountAmount + appliedCreditInfo.creditApplied,
        net_amount: numNetAmount,
        auto_generated: false,
        paid_amount: isInitiallyPaid ? numNetAmount : 0,
        status: isInitiallyPaid ? 'PAID' : 'DUE',
        due_date: isInitiallyPaid ? paidComputedExpiry : dueDate, // YYYY-MM-DD
        ...(isInitiallyPaid ? { next_due_date: paidComputedExpiry } : {}),
        ...(isInitiallyPaid && prePaidExpirySnap ? { previous_expiry_date: prePaidExpirySnap } : {}),
        ...(isInitiallyPaid && prePaidStatusSnap ? { previous_status: prePaidStatusSnap } : {}),
        cycle_day: subAnchorDay || anchorDay,
        ...(isInitiallyPaid ? { payment_date: cleanPayYmd, paid_at: paidIso } : {}),
        ...(ownershipStamp.dealer_id ? { dealer_id: ownershipStamp.dealer_id } : {}),
        ...(ownershipStamp.sub_dealer_id ? { sub_dealer_id: ownershipStamp.sub_dealer_id } : {}),
        ...(ownershipStamp.created_by_id ? { created_by_id: ownershipStamp.created_by_id } : {}),
        ...(cleanProfile ? { package_profile: cleanProfile, package_name: cleanProfile } : {}),
        ...(noteSegments.length > 0 ? { notes: noteSegments.join(' ') } : {}),
      };

      // 4. Supabase Insert (safely strips optional columns if migration isn't applied yet)
      const { data, error } = await safeInsertInvoiceInSupabase(invoicePayload);

      if (error || !data) {
        console.error('Supabase invoice insert error:', error);
        throw new Error(error?.message || 'PostgreSQL invoice insert constraint failed');
      }

      // 4a. Insert consolidated invoice_items rows (schema-safe)
      if (invoiceItemDrafts.length > 0) {
        await insertInvoiceItemsSafe(supabase, String(data.id), invoiceItemDrafts).catch(() => {});
      }

      // 4b. Link & mark pending field_material_logs + subscriber_inventory_logs as billed (prevents double-charging)
      if (includePendingMaterials && groupMaterialBundle && groupMaterialBundle.fieldMaterialIds.length > 0) {
        await markFieldMaterialLogsAsBilled(supabase, groupMaterialBundle.fieldMaterialIds, {
          invoiceId: data.id,
          invoiceNo: generatedInvoiceNo,
        }).catch(() => {});
      }
      if (includePendingMaterials && activePendingMat.itemIds.length > 0) {
        await markMaterialLogsAsBilled(supabase, activePendingMat.itemIds, {
          invoiceId: data.id,
          invoiceNo: generatedInvoiceNo,
        }).catch(() => {});
      }
      if (extraMatAmt > 0) {
        await insertMaterialLogAdaptive(supabase, {
          subscriber_username: subUsername,
          item_name: (extraMaterialLabel || '').trim() || 'Additional Material Charge',
          quantity: 1,
          unit_cost: extraMatAmt,
          added_to_invoice: true,
          invoice_id: data.id,
          invoice_no: generatedInvoiceNo,
          installed_by_agent_name: selectedAgent ? selectedAgent.full_name : 'NOC Billing Desk',
          created_at: new Date().toISOString(),
        }).catch(() => {});
      }

      const persistedTotalAmount = Math.round(Number((data as any).amount ?? numNetAmount));

      if (isInitiallyPaid) {
        try {
          await supabase.from('payment_transactions').insert([
            {
              invoice_id: data.id,
              subscriber_username: subUsername,
              collected_by_id: selectedAgentId || null,
              collected_by_name: selectedAgent ? selectedAgent.full_name : 'Direct NOC Office',
              amount_paid: numNetAmount,
              payment_mode: normalizePaymentTransactionMode(paymentMethod),
              payment_date: paidIso,
              notes: `Invoice #${generatedInvoiceNo} generated as PAID (${paymentMethod})`,
            },
          ]);
        } catch {}
      }

      // 5. Sync package profile & restore ALL billing group accounts strictly from dueDate + 1 month if generated as PAID
      if (isInitiallyPaid) {
        try {
          const restoreRes = await restoreSubscriberOnInvoicePaid(subUsername, {
            triggeredBy: 'ADMIN',
            performedBy: loggedInUser?.fullName || loggedInUser?.username || 'Billing Desk',
            invoiceId: data.id,
            invoiceNo: generatedInvoiceNo,
            invoiceDueDate: dueDate || null,
            paymentDate: cleanPayYmd,
            paymentMethod,
            amountPaid: numNetAmount,
            selectedProfile: cleanProfile || undefined,
            activeRouter,
            consolidatedItems: waConsolidatedItems,
            skipAutoWhatsapp: true,
          });
          if (restoreRes.newExpiryIso) {
            paidComputedExpiry = restoreRes.newExpiryIso;
          }
        } catch {}
      } else if (cleanProfile) {
        try {
          await syncSubscriberPackageAndRestoreIfPaid({
            username: subUsername,
            selectedProfile: cleanProfile,
            isPaid: false,
            invoiceNo: generatedInvoiceNo,
            invoiceDueDate: dueDate || null,
            paymentDate: cleanPayYmd,
            triggeredBy: 'ADMIN',
            activeRouter,
            preloadedSecrets: liveMikrotikSecrets,
            skipAutoWhatsapp: true,
          });
        } catch {}
      }

      // Sync subscriber base monthly_fee, discount_amount, assigned_package_profile, credit_balance, net_balance & PAID validity in Supabase
      try {
        const updatedPermissions =
          appliedCreditInfo.creditApplied > 0 || (isInitiallyPaid && scheduledPlanHint)
            ? buildScheduledAndCreditPermissionsPatch((matchedClient as any)?.permissions, {
                ...(appliedCreditInfo.creditApplied > 0
                  ? { creditBalance: appliedCreditInfo.remainingCredit }
                  : {}),
                ...(isInitiallyPaid && scheduledPlanHint
                  ? { scheduledPlan: null, scheduledPlanRate: null }
                  : {}),
              })
            : undefined;

        const paidAnchorDay = subAnchorDay || Number(paidComputedExpiry.slice(8, 10)) || anchorDay;
        const subPatch: Record<string, any> = {
          monthly_fee: numBaseAmount,
          package_rate: numBaseAmount,
          discount_amount: numDiscountAmount,
          net_balance: numNetAmount,
          ...(cleanProfile ? { assigned_package_profile: cleanProfile } : {}),
          ...(appliedCreditInfo.creditApplied > 0
            ? { credit_balance: appliedCreditInfo.remainingCredit }
            : {}),
          ...(isInitiallyPaid
            ? {
                expiry_date: `${paidComputedExpiry}T14:00:00+05:00`,
                next_billing_date: paidComputedExpiry,
                billing_anchor_day: paidAnchorDay,
                account_status: 'ACTIVE',
                billing_status: 'ACTIVE',
                is_suspended: false,
              }
            : {}),
          ...(isInitiallyPaid && scheduledPlanHint ? { scheduled_plan: null } : {}),
          ...(updatedPermissions ? { permissions: updatedPermissions } : {}),
        };
        const workingPatch = { ...subPatch };
        for (let attempt = 0; attempt < 10; attempt++) {
          const { error: patchErr } = await supabase
            .from('portal_users')
            .update(workingPatch)
            .ilike('username', subUsername);
          if (!patchErr) break;
          const m =
            String(patchErr.message || '').match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
            String(patchErr.message || '').match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+/i);
          if (m?.[1] && m[1] in workingPatch) {
            delete workingPatch[m[1]];
            if (Object.keys(workingPatch).length === 0) break;
            continue;
          }
          break;
        }
      } catch {}

      // Also persist to localStorage for offline cache
      try {
        const raw = localStorage.getItem('youthnet_invoices');
        const list = raw ? JSON.parse(raw) : [];
        list.unshift({
          id: data.id,
          invoiceNumber: generatedInvoiceNo,
          customerId: subUsername,
          customerName: subUsername,
          packageId: cleanProfile || undefined,
          packageName: cleanProfile || undefined,
          totalAmount: numNetAmount,
          baseAmount: numBaseAmount,
          discountAmount: numDiscountAmount,
          taxAmount: 0,
          status: isInitiallyPaid ? 'paid' : 'unpaid',
          dueDate: isInitiallyPaid ? paidComputedExpiry : dueDate,
          ...(isInitiallyPaid ? { paidAt: paidIso } : {}),
          issuedAt: new Date().toISOString(),
        });
        localStorage.setItem('youthnet_invoices', JSON.stringify(list));
      } catch {}

      // Zero-click background WhatsApp Monthly Bill notification via hierarchical Baileys sender
      void triggerAutoWhatsAppNotification({
        eventType: isInitiallyPaid ? 'PAYMENT_RESTORED' : 'INVOICE_GENERATED',
        manualTrigger: true,
        subscriberUsername: subUsername,
        subscriber: matchedClient ? { ...(matchedClient as Partial<SupabasePortalUser>) } : undefined,
        messageVars: {
          subscriberName: matchedClient?.full_name || subUsername,
          username: subUsername,
          phone: matchedClient?.phone || undefined,
          invoiceNo: generatedInvoiceNo,
          amountDue: persistedTotalAmount,
          amountPaid: isInitiallyPaid ? persistedTotalAmount : 0,
          totalAmount: persistedTotalAmount,
          baseAmount: totalPackageAmount,
          materialCharges: numMaterialCharges > 0 ? numMaterialCharges : undefined,
          consolidatedItems:
            siblingGroupEntries.length > 0 || activeBillingGroupId
              ? waConsolidatedItems
              : undefined,
          discountAmount: numDiscountAmount + appliedCreditInfo.creditApplied,
          previousUnpaidBalance: isInitiallyPaid ? 0 : priorArrearsInfo.previousArrears,
          dueDate: isInitiallyPaid ? paidComputedExpiry : dueDate,
          expiryDate: isInitiallyPaid
            ? paidComputedExpiry
            : (matchedClient?.expiry_date ? String(matchedClient.expiry_date).slice(0, 10) : '') ||
              dueDate,
          anchoredDueDate: isInitiallyPaid && dueDate ? dueDate : undefined,
          packageName: cleanProfile || matchedClient?.package_speed || 'Fiber Broadband',
        },
      });

      // 6. Success Toast & Trigger Refresh
      setToastMessage(
        isInitiallyPaid
          ? `PAID invoice #${generatedInvoiceNo} recorded (${cleanPayYmd}) & confirmed via WhatsApp`
          : `DUE invoice #${generatedInvoiceNo} created & sent via WhatsApp (validity recharges +1 calendar month when marked PAID)`
      );

      if (onSuccess) {
        onSuccess(data);
      }

      setTimeout(() => {
        onClose();
      }, 700);
    } catch (err: any) {
      console.error('Supabase invoice creation error:', err);
      setErrorMessage(err.message || 'Failed to insert invoice into PostgreSQL.');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto animate-fade-in font-sans">
      <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-[#111A2E] border border-slate-700 shadow-2xl relative">
        {/* Header */}
        <div className="bg-gradient-to-r from-slate-900 via-[#111A2E] to-slate-900 p-4 sm:p-5 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-cyan-950 border border-cyan-800 text-cyan-400 rounded-xl shadow-inner">
              <CreditCard className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base font-bold text-white tracking-tight">Generate Subscriber Invoice</h3>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-950 text-emerald-400 border border-emerald-800 flex items-center gap-1 font-semibold">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  Live PostgreSQL
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                Populate subscriber directly from live MikroTik PPPoE secrets (/ppp/secret)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1.5 rounded-lg bg-slate-800/60 hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Feedback Messages */}
        {toastMessage && (
          <div className="bg-emerald-950/90 border-b border-emerald-800 px-4 py-2.5 text-emerald-300 text-xs font-mono flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{toastMessage}</span>
          </div>
        )}

        {errorMessage && (
          <div className="bg-rose-950/90 border-b border-rose-800 px-4 py-2.5 text-rose-300 text-xs font-mono flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-4 sm:p-6 space-y-4 text-xs font-sans">
          {/* STEP 1: SUBSCRIBER SELECTION (Searchable Combobox from MikroTik Secrets) */}
          <div className="space-y-1.5 relative" ref={dropdownRef}>
            <div className="flex items-center justify-between">
              <label className="text-slate-300 font-bold flex items-center gap-1.5">
                <User className="w-3.5 h-3.5 text-cyan-400" />
                <span>Subscriber (MikroTik PPPoE Secret) *</span>
              </label>
              <div className="flex items-center gap-2">
                {isLocked ? (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-950 text-indigo-300 border border-indigo-800 flex items-center gap-1 font-bold">
                    <Lock className="w-3 h-3 text-indigo-400" />
                    Locked to @{lockedSubscriber}
                  </span>
                ) : (
                  <span className="text-[10px] text-slate-500 font-mono">
                    {isLoadingSecrets ? 'Loading secrets...' : `${secretOptions.length} secrets available`}
                  </span>
                )}
              </div>
            </div>

            {isLocked ? (
              <div className="flex items-center gap-2 p-2.5 rounded-lg bg-slate-900/90 border border-indigo-800/80 text-white font-mono text-xs">
                <Lock className="w-4 h-4 text-indigo-400 shrink-0" />
                <span className="font-bold text-cyan-300">@{lockedSubscriber}</span>
                <span className="text-slate-400 text-[11px]">
                  (Pre-selected from Subscriber 360° Profile)
                </span>
              </div>
            ) : (
              <div className="relative">
                <div className="relative flex items-center">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 pointer-events-none" />
                  <input
                    type="text"
                    required
                    placeholder="Search by secret username, profile, or IP address..."
                    value={searchQuery}
                    onFocus={() => setIsDropdownOpen(true)}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setIsDropdownOpen(true);
                    }}
                    className="w-full bg-slate-900 border border-slate-700 text-slate-100 pl-9 pr-8 py-2.5 rounded-lg text-xs font-mono focus:outline-none focus:border-cyan-500"
                  />
                  <button
                    type="button"
                    onClick={() => setIsDropdownOpen((prev) => !prev)}
                    className="absolute right-2.5 text-slate-400 hover:text-white p-1"
                  >
                    <ChevronDown className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Combobox Dropdown Options */}
                {isDropdownOpen && (
                  <div className="absolute left-0 right-0 top-full mt-1 bg-slate-900 border border-slate-700 rounded-xl shadow-2xl max-h-56 overflow-y-auto z-50 divide-y divide-slate-800">
                    {filteredSecretOptions.length === 0 ? (
                      <div className="p-3 text-center text-slate-500 text-xs font-mono">
                        {isLoadingSecrets ? 'Fetching router secrets...' : 'No matching PPPoE secrets found.'}
                      </div>
                    ) : (
                      filteredSecretOptions.map((opt) => {
                        const isSelected = (selectedSubscriberUsername || '').toLowerCase() === (opt?.name || '').toLowerCase();
                        return (
                          <button
                            key={opt.name}
                            type="button"
                            onClick={() => handleSelectOption(opt)}
                            className={`w-full p-2.5 text-left flex items-center justify-between hover:bg-slate-800 transition cursor-pointer ${
                              isSelected ? 'bg-cyan-950/70 border-l-2 border-cyan-400' : ''
                            }`}
                          >
                            <div className="min-w-0 pr-2">
                              <span className="font-bold text-cyan-300 font-mono text-xs block truncate">
                                {opt.name}
                              </span>
                              <span className="text-[11px] text-slate-400 font-mono block mt-0.5 truncate">
                                {opt.profile} &bull; {opt.remoteAddress}
                              </span>
                            </div>
                            <span className="px-2 py-0.5 rounded bg-indigo-950 text-indigo-300 border border-indigo-800 text-[10px] font-mono shrink-0">
                              /ppp/secret
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* STEP 1.5: PACKAGE PLAN (LIVE MIKROTIK PPPoE PROFILE) */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-slate-300 font-bold flex items-center gap-1.5 font-mono">
                <Wifi className="w-3.5 h-3.5 text-cyan-400" />
                <span>Package Plan (Live MikroTik PPPoE Profile)</span>
              </label>
              <span className="text-[10px] font-mono text-cyan-400">
                {isLoadingSecrets ? 'Syncing RouterOS...' : `${planOptions.length} live profiles`}
              </span>
            </div>
            <select
              value={selectedPackageProfile}
              onChange={(e) => {
                const nextProf = e.target.value;
                const selectedLabel = e.target.options?.[e.target.selectedIndex]?.text || '';
                setSelectedPackageProfile(nextProf);
                const opt = planOptions.find((o) => o.profileName === nextProf);
                const fallbackTariff = resolvePkrTariffForProfile(nextProf, {
                  profilePriceMap: effectiveTariffMap,
                  packages,
                  portalClients,
                });
                const matched = resolveMatchedMonthlyFeeForPackage({
                  profileName: nextProf,
                  optionLabel: selectedLabel,
                  tariffMap: effectiveTariffMap,
                  matchedOptionPrice: opt?.pricePkr,
                  fallbackPrice: fallbackTariff.pricePkr,
                });
                if (matched.pricePkr > 0) {
                  setBaseRate(matched.pricePkr);
                }
              }}
              className="w-full bg-slate-900 border border-slate-700 text-cyan-200 font-mono p-2 rounded-lg text-xs focus:outline-none focus:border-cyan-500 cursor-pointer"
            >
              {planOptions.length === 0 ? (
                <option value={selectedPackageProfile || ''}>
                  {isLoadingSecrets
                    ? 'Loading live MikroTik profiles...'
                    : selectedPackageProfile || 'No MikroTik profiles detected'}
                </option>
              ) : (
                planOptions.map((opt) => (
                  <option key={opt.profileName} value={opt.profileName}>
                    {formatPackagePlanOptionLabel(opt.profileName, opt.pricePkr, opt.rateLimit)}
                  </option>
                ))
              )}
            </select>
            <span className="text-[10px] text-slate-500 font-mono mt-0.5 block">
              Loaded directly from MikroTik <code className="text-cyan-400">/ppp/profile</code> &amp; auto-preselected from subscriber secret.
            </span>
            {scheduledPlanHint && (
              <div className="mt-1.5 px-2.5 py-1.5 rounded-lg bg-amber-950/60 border border-amber-700/70 text-[11px] font-mono text-amber-200">
                Scheduled next-cycle plan <strong>{scheduledPlanHint}</strong> auto-selected for this bill.
              </div>
            )}
          </div>

          {siblingGroupEntries.length > 0 && (
            <div className="p-3 rounded-xl bg-indigo-950/35 border border-indigo-700/60 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-indigo-200">
                  Consolidated Billing Group ({siblingGroupEntries.length + 1} accounts)
                </span>
                <span className="font-mono text-[11px] font-bold text-indigo-300">
                  +{formatCurrency(siblingPackageTotal, 0)} linked
                </span>
              </div>
              <div className="space-y-1 text-[11px] font-mono text-slate-300">
                {siblingGroupEntries.map((entry) => (
                  <div key={entry.username} className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      {entry.label ? `${entry.label} ` : ''}@{entry.username} ({entry.packageName})
                    </span>
                    <span className="text-indigo-200 shrink-0">
                      Rs. {Math.round(entry.rate).toLocaleString()}
                    </span>
                  </div>
                ))}
              </div>
              <span className="text-[10px] text-indigo-300/80 font-mono block">
                One master invoice will include all linked accounts and renew each account from Due Date + 1 Month when PAID.
              </span>
            </div>
          )}

          {/* STEP 2: PACKAGE RATE, USER DISCOUNT & DUE DATE */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-slate-300 font-bold mb-1 font-mono">
                Package Rate ({currencySymbol}) *
              </label>
              <div className="relative flex items-center">
                <span className="absolute left-3 text-slate-500 font-mono">Rs.</span>
                <input
                  type="number"
                  required
                  min="1"
                  step="any"
                  value={baseRate}
                  onChange={(e) => setBaseRate(e.target.value)}
                  className="w-full bg-slate-900 border border-slate-700 text-white font-mono font-bold pl-10 pr-3 py-2 rounded-lg text-xs focus:outline-none focus:border-cyan-500"
                />
              </div>
              <span className="text-[10px] text-slate-500 font-mono mt-0.5 block">
                Base monthly package rate
              </span>
            </div>

            <div>
              <label className="block text-slate-300 font-bold mb-1 font-mono">
                User Discount (Rs.)
              </label>
              <div className="relative flex items-center">
                <span className="absolute left-3 text-slate-500 font-mono">Rs.</span>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={discountAmount}
                  onChange={(e) => setDiscountAmount(e.target.value)}
                  className="w-full bg-slate-900 border border-slate-700 text-emerald-300 font-mono font-bold pl-10 pr-3 py-2 rounded-lg text-xs focus:outline-none focus:border-emerald-500"
                />
              </div>
              <span className="text-[10px] text-emerald-400/80 font-mono mt-0.5 block">
                Auto-loaded from profile
              </span>
            </div>

            <div>
              <label className="block text-slate-300 font-bold mb-1 font-mono">
                Due Date *
              </label>
              <div className="relative flex items-center">
                <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-3 pointer-events-none" />
                <input
                  type="date"
                  required
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  className="w-full bg-slate-900 border border-slate-700 text-slate-100 font-mono pl-9 pr-3 py-2 rounded-lg text-xs focus:outline-none focus:border-cyan-500"
                />
              </div>
              <span className="text-[10px] text-cyan-400/90 font-mono mt-0.5 block">
                Default: Today + 3 days
              </span>
            </div>
          </div>

          {pendingMaterials.totalAmount > 0 && (
            <label className="flex items-start justify-between gap-2 p-3 rounded-xl bg-amber-950/35 border border-amber-700/60 cursor-pointer">
              <div className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={includePendingMaterials}
                  onChange={(e) => setIncludePendingMaterials(e.target.checked)}
                  className="mt-0.5 rounded border-amber-600 bg-slate-950 text-amber-500 cursor-pointer"
                />
                <div>
                  <span className="text-xs font-semibold text-amber-200 block">
                    Include Pending Material Charges ({pendingMaterials.items.length} unbilled item{pendingMaterials.items.length === 1 ? '' : 's'})
                  </span>
                  <span className="text-[10px] text-amber-300/80 font-mono block">
                    {pendingMaterials.summaryLabel}
                  </span>
                </div>
              </div>
              <span className="font-mono font-bold text-xs text-amber-300 shrink-0">
                +{formatCurrency(pendingMaterials.totalAmount, 0)}
              </span>
            </label>
          )}

          {/* Optional Additional Material Charge */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-xl bg-slate-900/50 border border-slate-800">
            <div>
              <label className="block text-slate-300 font-bold mb-1 font-mono text-[11px]">
                Add Material Charge (Optional, Rs.)
              </label>
              <input
                type="number"
                min={0}
                step="1"
                value={extraMaterialCharge}
                onChange={(e) => setExtraMaterialCharge(e.target.value)}
                placeholder="0"
                className="w-full bg-slate-950 border border-slate-700 text-slate-100 font-mono px-3 py-1.5 rounded-lg text-xs focus:outline-none focus:border-amber-500"
              />
            </div>
            <div>
              <label className="block text-slate-300 font-bold mb-1 font-mono text-[11px]">
                Material Description
              </label>
              <input
                type="text"
                value={extraMaterialLabel}
                onChange={(e) => setExtraMaterialLabel(e.target.value)}
                placeholder="e.g., Patch cord, Drop wire, Connector"
                className="w-full bg-slate-950 border border-slate-700 text-slate-100 font-mono px-3 py-1.5 rounded-lg text-xs focus:outline-none focus:border-amber-500"
              />
            </div>
          </div>

          {availableCreditBalance > 0 && (
            <label className="flex items-center justify-between gap-2 p-3 rounded-xl bg-emerald-950/35 border border-emerald-700/60 cursor-pointer">
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={applyCreditBalance}
                  onChange={(e) => setApplyCreditBalance(e.target.checked)}
                  className="rounded border-emerald-600 bg-slate-950 text-emerald-500 cursor-pointer"
                />
                <span className="text-xs font-semibold text-emerald-200">
                  Apply Carry-Forward Credit Balance (Available: {formatCurrency(availableCreditBalance, 0)})
                </span>
              </div>
              <span className="font-mono font-bold text-xs text-emerald-400">
                -{formatCurrency(creditBilling.creditApplied, 0)}
              </span>
            </label>
          )}

          {/* STEP 3: ASSIGNED FIELD RECOVERY AGENT */}
          <div>
            <label className="block text-slate-300 font-bold mb-1 font-mono">
              Assigned Field Recovery Agent (portal_users)
            </label>
            <select
              value={selectedAgentId}
              onChange={(e) => setSelectedAgentId(e.target.value)}
              className="w-full bg-slate-900 border border-slate-700 text-slate-200 font-mono p-2 rounded-lg text-xs focus:outline-none focus:border-cyan-500 cursor-pointer"
            >
              <option value="">-- Unassigned (Direct NOC Office Collection) --</option>
              {portalAgents.map((ag) => (
                <option key={ag.id} value={ag.id}>
                  {ag.full_name} (@{ag.username}) {ag.area ? `• Area: ${ag.area}` : ''}
                </option>
              ))}
            </select>
            <span className="text-[10px] text-slate-500 font-mono mt-0.5 block">
              Directly queried from <code className="text-purple-400">portal_users</code>. Real-time synced to Field Agent Portal tasks.
            </span>
          </div>

          {/* STEP 3.5: PAYMENT STATUS & SELECTABLE RECEIVED DATE */}
          <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-slate-300 font-bold mb-1 font-mono">
                  Initial Invoice Status
                </label>
                <select
                  value={initialStatus}
                  onChange={(e) => setInitialStatus(e.target.value as 'DUE' | 'PAID')}
                  className="w-full bg-slate-950 border border-slate-700 text-slate-100 font-mono p-2 rounded-lg text-xs focus:outline-none focus:border-cyan-500 cursor-pointer"
                >
                  <option value="DUE">DUE — Pending Collection</option>
                  <option value="PAID">PAID — Payment Already Received</option>
                </select>
              </div>

              {initialStatus === 'PAID' && (
                <div>
                  <label className="block text-emerald-300 font-bold mb-1 font-mono">
                    Payment Received Date *
                  </label>
                  <div className="relative flex items-center">
                    <Calendar className="w-3.5 h-3.5 text-emerald-400 absolute left-3 pointer-events-none" />
                    <input
                      type="date"
                      required
                      value={paymentReceivedDate}
                      onChange={(e) => setPaymentReceivedDate(e.target.value)}
                      className="w-full bg-slate-950 border border-emerald-700/70 text-emerald-200 font-mono pl-9 pr-3 py-2 rounded-lg text-xs focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>
              )}
            </div>

            {initialStatus === 'PAID' && (
              <div>
                <label className="block text-slate-300 font-bold mb-1 font-mono">
                  Payment Method
                </label>
                <div className="grid grid-cols-4 gap-2">
                  {['Cash', 'JazzCash', 'EasyPaisa', 'Bank Transfer'].map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setPaymentMethod(m)}
                      className={`px-2 py-1.5 rounded-lg border text-[11px] font-bold transition cursor-pointer ${
                        paymentMethod === m
                          ? 'bg-emerald-500 text-slate-950 border-emerald-400'
                          : 'bg-slate-950 text-slate-300 border-slate-700 hover:border-slate-500'
                      }`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
                {(() => {
                  const activeSub = (selectedSubscriberUsername || searchQuery || lockedSubscriber || '')
                    .trim()
                    .toLowerCase();
                  const subObj = portalClients.find(
                    (c) => String(c.username || '').trim().toLowerCase() === activeSub
                  );
                  const subAnchorPreview = resolveInstallationAnchorDay({
                    installationDate: (subObj as any)?.installation_date,
                    billingAnchorDay: (subObj as any)?.billing_anchor_day,
                    createdAt: (subObj as any)?.created_at,
                    expiryDate: subObj?.expiry_date || (subObj as any)?.next_billing_date,
                    fallbackDate: dueDate || paymentReceivedDate,
                  });
                  const cleanDuePreview = isValidYmdDate(dueDate) ? dueDate.trim() : null;
                  const strictExpiryYmd = cleanDuePreview
                    ? addOneCalendarMonth(
                        cleanDuePreview,
                        subAnchorPreview || Number(cleanDuePreview.slice(8, 10)) || 1
                      )
                    : previewNextCalendarMonthExpiry({
                        invoiceDueDateRaw: dueDate || null,
                        currentExpiryRaw:
                          subObj?.expiry_date || (subObj as any)?.next_billing_date || null,
                        referenceDate: paymentReceivedDate,
                        installationDate: (subObj as any)?.installation_date || null,
                        anchorDay: subAnchorPreview,
                        months: 1,
                      }).expiryYmd;
                  return (
                    <div className="mt-2.5 rounded-xl border border-cyan-500/40 bg-cyan-950/35 px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
                      <span className="inline-flex items-center gap-1.5 text-xs font-bold font-mono text-cyan-200">
                        <Calendar className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                        <span>New Expiry Date: {strictExpiryYmd} (+1 Calendar Month)</span>
                      </span>
                      <span className="text-[10px] font-mono text-slate-300">
                        {cleanDuePreview
                          ? `From invoice due date ${cleanDuePreview}`
                          : `From payment date ${paymentReceivedDate}`}
                      </span>
                    </div>
                  );
                })()}
              </div>
            )}
          </div>

          {/* TOTAL SUMMARY CARD */}
          <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-between gap-3">
            <div>
              <span className="text-[11px] text-slate-400 font-mono uppercase block">
                Net Payable Bill {creditBilling.creditApplied > 0 ? '(After Credit)' : '(Rate − Discount)'}
              </span>
              <span className="text-xl font-bold font-mono text-cyan-300">
                {formatCurrency(creditBilling.finalPayable)}
              </span>
              {(billingSummary.discountAmount > 0 || creditBilling.creditApplied > 0 || totalMaterialCharges > 0 || siblingPackageTotal > 0) && (
                <span className="text-[11px] text-emerald-400 font-mono block mt-0.5">
                  Package: Rs. {(billingSummary.baseAmount + siblingPackageTotal).toLocaleString()}
                  {totalMaterialCharges > 0
                    ? ` | Material: +Rs. ${totalMaterialCharges.toLocaleString()}`
                    : ''}
                  {billingSummary.discountAmount > 0
                    ? ` | Disc: -Rs. ${billingSummary.discountAmount.toLocaleString()}`
                    : ''}
                  {creditBilling.creditApplied > 0
                    ? ` | Credit: -Rs. ${creditBilling.creditApplied.toLocaleString()}`
                    : ''}{' '}
                  | Final: Rs. {creditBilling.finalPayable.toLocaleString()}
                </span>
              )}
              {priorArrearsInfo.previousArrears > 0 && initialStatus !== 'PAID' && (
                <span className="text-[11px] text-amber-300 font-mono block mt-1">
                  Prior Unpaid Balance ({priorArrearsInfo.priorInvoiceCount} inv): +Rs.{' '}
                  {priorArrearsInfo.previousArrears.toLocaleString()} |{' '}
                  <strong className="text-rose-300">
                    Total Payable: Rs.{' '}
                    {(creditBilling.finalPayable + priorArrearsInfo.previousArrears).toLocaleString()}
                  </strong>
                </span>
              )}
            </div>
            <div className="text-right shrink-0">
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold border ${
                  initialStatus === 'PAID'
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                    : 'bg-rose-950 text-rose-300 border-rose-800'
                }`}
              >
                Initial Status: {initialStatus}
              </span>
              <span className="text-[10px] text-amber-400 font-mono block mt-1">
                {initialStatus === 'PAID'
                  ? `Received ${paymentReceivedDate} • Auto WA`
                  : 'Recharges +1 Calendar Month on PAID • Auto WA'}
              </span>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-800">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold transition cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-5 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold flex items-center gap-2 shadow-lg shadow-cyan-950/50 transition active:scale-95 cursor-pointer disabled:opacity-50"
            >
              {isSubmitting ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>Inserting...</span>
                </>
              ) : (
                <>
                  <Check className="w-4 h-4" />
                  <span>Insert to PostgreSQL</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default CreateInvoiceModal;
