import React, { useState, useEffect, useMemo, useRef } from 'react';
import ReactDOM from 'react-dom';
import {
  ArrowLeft,
  User,
  Wifi,
  WifiOff,
  Activity,
  Zap,
  RefreshCw,
  Key,
  Edit,
  Plus,
  CheckCircle2,
  Clock,
  AlertTriangle,
  ShieldCheck,
  DollarSign,
  FileText,
  Check,
  Copy,
  Send,
  HardDrive,
  Cpu,
  Radio,
  Layers,
  Server,
  X,
  Eye,
  EyeOff,
  Wrench,
  Receipt,
  History,
  MessageSquareWarning,
  Smartphone,
  MapPin,
  Calendar,
  CreditCard,
  Printer,
  ChevronRight,
  Info,
  Trash2,
  Sliders,
} from 'lucide-react';
import {
  supabase,
  SupabasePortalUser,
  SupabaseInvoice,
  SupabasePaymentTransaction,
  SupabaseTicket,
  SupabaseSubscriberInventoryLog,
  SupabaseSubscriberSessionLog,
} from '../services/supabaseClient';
import { safeMikrotikFetch, provisionPppoeSecretRest } from '../services/mikrotikRestClient';
import { computeSubscriberPreviousArrears } from '../lib/billingArrears';
import {
  sessionSyncEngine,
  formatBytesTransfer,
  formatDurationHms,
  formatRadiusDateTime,
  formatDisconnectReasonBadge,
  computeExactSessionUptimeSeconds,
  parseRouterOsUptimeSeconds,
} from '../services/sessionSyncEngine';
import { useCurrency } from '../context/CurrencyContext';
import { useISP } from '../context/ISPContext';
import { ComplaintTicket } from '../types/isp';
import { CreateInvoiceModal, resolvePackageRate } from './CreateInvoiceModal';
import { EditTicketModal } from './EditTicketModal';
import { AreaNodeSelector } from './AreaNodeSelector';
import {
  fetchMikrotikInterfaceTrafficOnce,
  restoreSubscriberOnInvoicePaid,
  compute31DayRechargeExpiry,
  addCalendarMonthDateString,
  fetchNetworkAreas,
  resolveAreaFromUsername,
  NetworkAreaNode,
  PARENT_FLEET_ROUTER,
  safeInsertInvoiceInSupabase,
  safeUpdateInvoiceInSupabase,
  syncMikrotikSecretProfile,
  kickMikrotikActiveSessionForUser,
  fetchConfiguredExpiryProfileName,
  fetchLiveMikrotikProfilesAndSecrets,
} from '../lib/billingAndNetwork';
import {
  buildLiveMikrotikPlanOptions,
  fetchLivePackageOptions,
  isExpiryOrBlockedProfile,
  LiveMikrotikPlanOption,
  resolvePkrTariffForProfile,
  upsertOrigPkgComment,
} from '../lib/mikrotikProfileSync';
import {
  formatPackagePlanOptionLabel,
  getCachedPackageTariffs,
  loadPackageTariffsFromSupabase,
  resolveMatchedMonthlyFeeForPackage,
} from '../lib/packageTariffs';
import { buildWhatsAppUrl } from '../lib/whatsappBilling';
import {
  dispatchComplaintCreatedWhatsApp,
  dispatchDualPaymentReceiptWhatsApp,
  formatComplaintDispatchToastSummary,
} from '../lib/whatsappRouting';
import {
  BillingCycleMode,
  computeBillingAnchorDay,
  computeNextBillingDateFromInstall,
  computeNextCycleDueDate,
  extractYmdString,
  formatOrdinalDay,
  insertTicketSafe,
  normalizeTicketPriority,
  resolveSubscriberBillingCycle,
} from '../lib/anniversaryBilling';
import {
  computeCalendarMonthRenewalExpiry,
  computeExactCalendarMonthRechargeExpiry,
  previewNextCalendarMonthExpiry,
  resolveInstallationAnchorDay,
  resolveInvoiceDueDateFromInstallation,
} from '../lib/calendarMonth';
import { isMissingTableOrColumnError } from '../lib/expiryUtils';
import { fetchInvoiceItemsForInvoice } from '../lib/billingGroups';
import {
  extractMaterialChargesFromInvoice,
  formatMaterialChargesNoteSegment,
  insertMaterialLogAdaptive,
  markMaterialLogsAsBilled,
  resolvePackagePriceFromInvoice,
  upsertMaterialChargesInNotes,
} from '../lib/materialCharges';
import { getStoredToken, getStoredUser } from '../lib/auth';
import {
  SESSION_LOG_RETENTION_BANNER_TEXT,
  filterSessionLogsWithinRetention,
  getSessionLogCutoffIso,
  purgeExpiredSessionLogsClient,
} from '../lib/sessionLogRetention';
import {
  formatShortPktDate,
  getInvoicePaymentDateKey,
  getTodayPktDateKey,
  isValidYmdDate,
  pktYmdToIsoTimestamp,
  toPktDateKey,
} from '../lib/dateFilter';
import {
  deletePaymentTransactionViaApi,
  recordInvoicePaymentViaApi,
  updatePaymentTransactionViaApi,
} from '../lib/invoicePaymentClient';
import {
  StaffPermissions,
  maskSensitiveCnic,
  resolveStaffPermissions,
} from '../lib/staffPermissions';
import {
  buildOwnershipStamp,
  checkAndDeductResellerWallet,
  doesSubscriberMatchScope,
  filterFieldAgentsForUser,
  getResellerTier,
  isResellerUser,
  refundResellerWallet,
  resolveActiveResellerIdForSubscriber,
  resolveResellerScope,
  stampOwnershipOnPortalUserAndInvoices,
  WalletGatePreviewResult,
} from '../lib/resellerEngine';
import { ResellerWalletGatePreview } from './ResellerWalletGatePreview';
import {
  deleteInventoryLogApi,
  deleteInvoiceApi,
  updateInventoryLogApi,
  updateInvoiceApi,
} from '../lib/inventoryInvoiceSync';
import { ChangePlanModal } from './ChangePlanModal';
import { readSubscriberCreditBalance, readSubscriberScheduledPlan } from '../lib/planChange';

export interface SubscriberProfileViewProps {
  username: string;
  onBack: () => void;
  onOpenReceiptModal?: (invoice: any) => void;
  staffPermissions?: StaffPermissions;
}

export const SubscriberProfileView: React.FC<SubscriberProfileViewProps> = ({
  username,
  onBack,
  onOpenReceiptModal,
  staffPermissions,
}) => {
  const perms = useMemo(
    () => staffPermissions || resolveStaffPermissions(getStoredUser()),
    [staffPermissions]
  );
  const { formatCurrency, currencySymbol } = useCurrency();
  const { routers, selectedRouterId, kickSession, resolveTicket, deleteComplaintTicket, packages, profilePriceMap, dynamicPppProfiles } = useISP();

  const cleanUsername = useMemo(() => (username || '').replace(/^@+/, '').trim(), [username]);
  const activeRouter = useMemo(
    () => routers.find((r) => r.id === selectedRouterId) || routers[0],
    [routers, selectedRouterId]
  );

  // Primary Data States
  const [user, setUser] = useState<SupabasePortalUser | null>(null);
  const [invoices, setInvoices] = useState<SupabaseInvoice[]>([]);
  const [transactions, setTransactions] = useState<SupabasePaymentTransaction[]>([]);
  const [inventoryLogs, setInventoryLogs] = useState<SupabaseSubscriberInventoryLog[]>([]);
  const [sessionLogs, setSessionLogs] = useState<SupabaseSubscriberSessionLog[]>([]);
  const [tickets, setTickets] = useState<SupabaseTicket[]>([]);
  const [portalAgents, setPortalAgents] = useState<SupabasePortalUser[]>([]);
  const [mikrotikSecret, setMikrotikSecret] = useState<Record<string, any> | null>(null);
  const [gisFdbLocation, setGisFdbLocation] = useState<string>('');

  // Active MikroTik session state with live RouterOS v7 transferred bytes
  const [activeSession, setActiveSession] = useState<{
    id?: string;
    name?: string;
    address?: string;
    callerId?: string;
    uptime?: string;
    service?: string;
    rawBytesIn?: number;
    rawBytesOut?: number;
    gbIn?: string;
    gbOut?: string;
  } | null>(null);
  const [liveSecretProfile, setLiveSecretProfile] = useState<string>('');
  const [networkAreas, setNetworkAreas] = useState<NetworkAreaNode[]>([]);

  const [isGenerateInvoiceModalOpen, setIsGenerateInvoiceModalOpen] = useState<boolean>(false);
  const [editingTicket, setEditingTicket] = useState<ComplaintTicket | null>(null);
  const [deletingTicket, setDeletingTicket] = useState<SupabaseTicket | null>(null);
  const [isDeletingTicket, setIsDeletingTicket] = useState<boolean>(false);

  // Live Speed Gauge Polling State
  const [liveSpeed, setLiveSpeed] = useState<{
    rxMbps: number;
    txMbps: number;
    isPolling: boolean;
    lastUpdated: Date;
  }>({
    rxMbps: 0,
    txMbps: 0,
    isPolling: false,
    lastUpdated: new Date(),
  });

  // UI state
  const [activeTab, setActiveTab] = useState<'inventory' | 'ledger' | 'connection' | 'tickets'>('inventory');
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

  // Modal States
  const [isKickModalOpen, setIsKickModalOpen] = useState<boolean>(false);
  const [isPasswordModalOpen, setIsPasswordModalOpen] = useState<boolean>(false);
  const [isEditUserModalOpen, setIsEditUserModalOpen] = useState<boolean>(false);
  const [isAddMaterialModalOpen, setIsAddMaterialModalOpen] = useState<boolean>(false);
  const [isNewTicketModalOpen, setIsNewTicketModalOpen] = useState<boolean>(false);
  const [isRecordPaymentModalOpen, setIsRecordPaymentModalOpen] = useState<boolean>(false);
  const [isChangePlanModalOpen, setIsChangePlanModalOpen] = useState<boolean>(false);
  const [planAuditLogs, setPlanAuditLogs] = useState<Array<Record<string, any>>>([]);
  const [selectedInvoiceForPayment, setSelectedInvoiceForPayment] = useState<SupabaseInvoice | null>(null);
  const [paymentAmountInput, setPaymentAmountInput] = useState<number | string>('');
  const [paymentDateInput, setPaymentDateInput] = useState<string>(() => getTodayPktDateKey());
  const [paymentModeInput, setPaymentModeInput] = useState<string>('Cash Handover');
  const [collectingAgentInput, setCollectingAgentInput] = useState<string>('');
  const [isSubmittingPayment, setIsSubmittingPayment] = useState<boolean>(false);
  const [allowExtraPaymentOnPaid, setAllowExtraPaymentOnPaid] = useState<boolean>(false);
  const paymentSubmitLockRef = useRef<boolean>(false);

  // Password Modal form
  const [newPassword, setNewPassword] = useState<string>('');
  const [confirmPassword, setConfirmPassword] = useState<string>('');
  const [isUpdatingPassword, setIsUpdatingPassword] = useState<boolean>(false);

  // Edit Customer Modal form
  const [editForm, setEditForm] = useState({
    fullName: '',
    phone: '',
    cnic: '',
    address: '',
    area: '',
    installationDate: new Date().toISOString().slice(0, 10),
    billingCycleMode: 'rolling_31' as BillingCycleMode,
    billingCycleDay: new Date().getDate(),
    accountStatus: 'ACTIVE' as 'ACTIVE' | 'EXPIRED' | 'SUSPENDED',
    packageSpeed: '',
    packageVolumeGb: 1500,
    monthlyFee: 0,
    onuDeviceModel: '',
    onuMac: '',
    onuPonSerial: '',
    dropWireMeters: 0,
    fiberBoxLocation: '',
    patchCordQty: 1,
    assignedOwnerId: '',
  });
  const [isSavingEdit, setIsSavingEdit] = useState<boolean>(false);
  const [isPurgingOldLogs, setIsPurgingOldLogs] = useState<boolean>(false);
  const [isPushingToMikrotik, setIsPushingToMikrotik] = useState<boolean>(false);
  const [liveMkProfiles, setLiveMkProfiles] = useState<Array<{ name: string; rateLimit?: string }>>([]);
  const [freshTariffMap, setFreshTariffMap] = useState<Record<string, number>>({});
  const [livePlanOptions, setLivePlanOptions] = useState<LiveMikrotikPlanOption[]>([]);
  const [isLoadingPackages, setIsLoadingPackages] = useState<boolean>(false);
  const [isManualRecharging, setIsManualRecharging] = useState<boolean>(false);
  const [isManualRechargeModalOpen, setIsManualRechargeModalOpen] = useState<boolean>(false);
  const [manualRechargeCustomDate, setManualRechargeCustomDate] = useState<string>('');
  const [manualRechargeError, setManualRechargeError] = useState<string | null>(null);
  const [editWalletStatus, setEditWalletStatus] = useState<WalletGatePreviewResult | null>(null);
  const [editWalletError, setEditWalletError] = useState<string | null>(null);
  const [paymentWalletStatus, setPaymentWalletStatus] = useState<WalletGatePreviewResult | null>(null);
  const [paymentWalletError, setPaymentWalletError] = useState<string | null>(null);
  const [allResellers, setAllResellers] = useState<SupabasePortalUser[]>([]);
  const isAdminSession = useMemo(() => {
    const u = getStoredUser();
    return String(u?.role || '').toUpperCase() === 'ADMIN' && !isResellerUser(u);
  }, []);
  const activeOwnerResellerId = useMemo(
    () => resolveActiveResellerIdForSubscriber(user, getStoredUser()),
    [user]
  );
  const editRequiresWalletGate = useMemo(() => {
    if (!activeOwnerResellerId) return false;
    const targetPkg = String(editForm.packageSpeed || '').trim();
    const currentPkg = String(
      liveSecretProfile || mikrotikSecret?.profile || user?.original_package_profile || user?.package_speed || ''
    ).trim();
    const isTargetExpiry = !targetPkg || isExpiryOrBlockedProfile(targetPkg);
    const packageChangedToActivePlan =
      Boolean(targetPkg) &&
      !isTargetExpiry &&
      targetPkg.toLowerCase() !== currentPkg.toLowerCase();
    const prevStatus = String(user?.account_status || '').toUpperCase();
    const wasSuspendedOrExpired =
      prevStatus === 'EXPIRED' ||
      prevStatus === 'SUSPENDED' ||
      mikrotikSecret?.disabled === 'true' ||
      mikrotikSecret?.disabled === true ||
      isExpiryOrBlockedProfile(currentPkg);
    const restoringToActive =
      editForm.accountStatus === 'ACTIVE' && wasSuspendedOrExpired && !isTargetExpiry;
    return packageChangedToActivePlan || restoringToActive;
  }, [activeOwnerResellerId, editForm.packageSpeed, editForm.accountStatus, liveSecretProfile, mikrotikSecret, user]);

  const editAnchorDay = useMemo(() => {
    if (editForm.billingCycleMode === 'rolling_31') {
      return computeBillingAnchorDay({
        installation_date: editForm.installationDate || new Date().toISOString().slice(0, 10),
      });
    }
    return Math.min(31, Math.max(1, Math.round(Number(editForm.billingCycleDay) || 1)));
  }, [editForm.billingCycleMode, editForm.billingCycleDay, editForm.installationDate]);

  const editNextBillingPreview = useMemo(
    () =>
      computeNextCycleDueDate(
        editForm.installationDate || new Date().toISOString().slice(0, 10),
        {
          billing_cycle_mode: editForm.billingCycleMode,
          billing_anchor_day: editAnchorDay,
        }
      ).nextDueDate,
    [editForm.installationDate, editForm.billingCycleMode, editAnchorDay]
  );

  // Add Material Modal form
  const [materialForm, setMaterialForm] = useState({
    itemName: '2-Core FTTH Drop Wire Cable',
    customItemName: '',
    quantity: 1,
    unitCost: 35,
    installedByAgent: '',
    appendToInvoice: true,
  });
  const [isSavingMaterial, setIsSavingMaterial] = useState<boolean>(false);

  // New Ticket Modal form
  const [ticketForm, setTicketForm] = useState({
    issue: '',
    priority: 'MEDIUM' as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL',
    assignedAgentName: '',
  });
  const [isSavingTicket, setIsSavingTicket] = useState<boolean>(false);
  const [isAccessDenied, setIsAccessDenied] = useState<boolean>(false);
  const [owningDealerLabel, setOwningDealerLabel] = useState<string | null>(null);

  // RBAC: Edit / Delete Inventory Logs & Invoices
  const canEditDeleteLedger = Boolean(perms.edit_delete_invoice || isAdminSession);

  // Edit / Delete Material Log Modal State (Tab 1)
  const [materialToEdit, setMaterialToEdit] = useState<SupabaseSubscriberInventoryLog | null>(null);
  const [editMaterialForm, setEditMaterialForm] = useState({
    itemName: '',
    quantity: 1,
    unitCost: 0,
    installedByAgent: '',
    date: new Date().toISOString().slice(0, 10),
  });
  const [isUpdatingMaterial, setIsUpdatingMaterial] = useState<boolean>(false);
  const [editMaterialError, setEditMaterialError] = useState<string | null>(null);
  const [materialToDelete, setMaterialToDelete] = useState<SupabaseSubscriberInventoryLog | null>(null);
  const [isDeletingMaterial, setIsDeletingMaterial] = useState<boolean>(false);
  const [deleteMaterialError, setDeleteMaterialError] = useState<string | null>(null);

  // Edit / Delete Invoice Modal State (Tab 2)
  const [invoiceToEdit, setInvoiceToEdit] = useState<SupabaseInvoice | null>(null);
  const [editInvoiceForm, setEditInvoiceForm] = useState({
    amount: 0,
    dueDate: new Date().toISOString().slice(0, 10),
    paymentDate: getTodayPktDateKey(),
    status: 'DUE' as 'DUE' | 'PARTIAL' | 'PAID' | 'OVERDUE',
    assignedAgentId: '',
    notes: '',
  });
  const [isUpdatingInvoice, setIsUpdatingInvoice] = useState<boolean>(false);
  const [editInvoiceWalletStatus, setEditInvoiceWalletStatus] = useState<WalletGatePreviewResult | null>(null);
  const [editInvoiceError, setEditInvoiceError] = useState<string | null>(null);
  const [invoiceToDelete, setInvoiceToDelete] = useState<SupabaseInvoice | null>(null);
  const [deleteLinkedPayments, setDeleteLinkedPayments] = useState<boolean>(true);
  const [isDeletingInvoice, setIsDeletingInvoice] = useState<boolean>(false);
  const [deleteInvoiceError, setDeleteInvoiceError] = useState<string | null>(null);

  // Edit / Delete Payment Transaction Modal State (Tab 2)
  const [txToEdit, setTxToEdit] = useState<SupabasePaymentTransaction | null>(null);
  const [editTxForm, setEditTxForm] = useState({
    amountPaid: 0,
    paymentMode: 'Cash Handover',
    paymentDate: getTodayPktDateKey(),
    collectedById: '',
    collectedByName: '',
    notes: '',
    adjustExpiry: false,
    expiryDate: '',
  });
  const [isUpdatingTx, setIsUpdatingTx] = useState<boolean>(false);
  const [editTxError, setEditTxError] = useState<string | null>(null);
  const [txToDelete, setTxToDelete] = useState<SupabasePaymentTransaction | null>(null);
  const [isDeletingTx, setIsDeletingTx] = useState<boolean>(false);
  const [deleteTxError, setDeleteTxError] = useState<string | null>(null);

  const speedPollingTimerRef = useRef<any>(null);

  const parseUptimeSeconds = (uptimeStr?: string): number => {
    if (!uptimeStr) return 0;
    let total = 0;
    const w = uptimeStr.match(/(\d+)w/);
    const d = uptimeStr.match(/(\d+)d/);
    const h = uptimeStr.match(/(\d+)h/);
    const m = uptimeStr.match(/(\d+)m/);
    const s = uptimeStr.match(/(\d+)s/);
    if (w) total += Number(w[1]) * 604800;
    if (d) total += Number(d[1]) * 86400;
    if (h) total += Number(h[1]) * 3600;
    if (m) total += Number(m[1]) * 60;
    if (s) total += Number(s[1]);
    return total;
  };

  useEffect(() => {
    fetchNetworkAreas().then(setNetworkAreas).catch(() => {});
  }, []);

  const showToast = (text: string, type: 'success' | 'error' = 'success') => {
    setToastMessage({ text, type });
    setTimeout(() => setToastMessage(null), 4500);
  };

  const copyToClipboard = (text: string, fieldName: string) => {
    navigator.clipboard.writeText(text);
    setCopiedField(fieldName);
    showToast(`Copied ${fieldName} to clipboard!`);
    setTimeout(() => setCopiedField(null), 2000);
  };

  // 1. Fetch Complete Profile Data from Supabase & MikroTik
  const fetchAllProfileData = async () => {
    if (!cleanUsername) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    try {
      // 1.1 Fetch User Record from portal_users (case-insensitive)
      const { data: userData, error: userError } = await supabase
        .from('portal_users')
        .select('*')
        .ilike('username', cleanUsername)
        .limit(1)
        .maybeSingle();

      if (userError) {
        console.warn('Error fetching portal user:', userError);
      }

      // Enforce multi-tier Dealer / Sub-Dealer strict data isolation & resolve ownership hierarchy
      const loggedInUser = getStoredUser();
      const { data: allPortalRowsData } = await supabase
        .from('portal_users')
        .select('*');
      const allPortalRows = (allPortalRowsData || []) as SupabasePortalUser[];
      const resellerRows = allPortalRows.filter((r) => getResellerTier(r) !== null);
      setAllResellers(resellerRows);

      if (isResellerUser(loggedInUser)) {
        const scope = resolveResellerScope(loggedInUser, allPortalRows);
        if (!userData || !doesSubscriberMatchScope(userData as SupabasePortalUser, scope)) {
          setIsAccessDenied(true);
          setUser(null);
          setIsLoading(false);
          return;
        }
        setIsAccessDenied(false);
      } else {
        setIsAccessDenied(false);
      }

      const subDealerRow = userData?.sub_dealer_id
        ? resellerRows.find((r) => r.id === userData.sub_dealer_id) || null
        : null;
      const dealerRow = userData?.dealer_id
        ? resellerRows.find((r) => r.id === userData.dealer_id) || null
        : null;

      if (subDealerRow) {
        const parentSuffix = dealerRow
          ? ` • Dealer: ${dealerRow.full_name || dealerRow.username}`
          : '';
        setOwningDealerLabel(
          `${subDealerRow.full_name || subDealerRow.username} (Sub-Dealer)${parentSuffix}`
        );
      } else if (dealerRow) {
        const tierTag = getResellerTier(dealerRow) === 'SUB_DEALER' ? 'Sub-Dealer' : 'Dealer';
        setOwningDealerLabel(`${dealerRow.full_name || dealerRow.username} (${tierTag})`);
      } else {
        setOwningDealerLabel(null);
      }

      if (userData) {
        setUser(userData as SupabasePortalUser);
        const resolvedInstallDate =
          extractYmdString(userData.installation_date || userData.created_at) ||
          new Date().toISOString().slice(0, 10);
        const resolvedCycle = resolveSubscriberBillingCycle(userData);
        const resolvedProfile =
          (userData as any).assigned_package_profile ||
          userData.original_package_profile ||
          (userData as any).package_profile ||
          userData.package_profile_name ||
          userData.package_name ||
          userData.package_speed ||
          '';
        const mergedTariffs = { ...(profilePriceMap || {}), ...freshTariffMap };
        const initialMonthlyFee =
          userData.monthly_fee !== undefined &&
          userData.monthly_fee !== null &&
          Number(userData.monthly_fee) > 0
            ? Number(userData.monthly_fee)
            : resolveMatchedMonthlyFeeForPackage({
                profileName: resolvedProfile,
                tariffMap: mergedTariffs,
              }).pricePkr;
        setEditForm({
          fullName: userData.full_name || '',
          phone: userData.phone || '',
          cnic: userData.cnic || '',
          address: userData.address || '',
          area: userData.area || '',
          installationDate: resolvedInstallDate,
          billingCycleMode: resolvedCycle.mode,
          billingCycleDay: resolvedCycle.cycleDay,
          accountStatus: (userData.account_status as any) || 'ACTIVE',
          packageSpeed: resolvedProfile || '',
          packageVolumeGb: userData.package_volume_gb || 1500,
          monthlyFee: initialMonthlyFee,
          onuDeviceModel: userData.onu_device_model || '',
          onuMac: userData.onu_mac || '',
          onuPonSerial: userData.onu_pon_serial || '',
          dropWireMeters: userData.drop_wire_meters || 0,
          fiberBoxLocation: userData.fiber_box_location || '',
          patchCordQty: userData.patch_cord_qty || 1,
          assignedOwnerId: userData.sub_dealer_id || userData.dealer_id || '',
        });
      } else {
        setUser(null);
      }

      // 1.2 Fetch Invoices
      const { data: invData } = await supabase
        .from('invoices')
        .select('*')
        .ilike('subscriber_username', cleanUsername)
        .order('created_at', { ascending: false });

      if (invData) {
        setInvoices(invData as SupabaseInvoice[]);
      }

      // 1.3 Fetch Payment Transactions
      const { data: txData } = await supabase
        .from('payment_transactions')
        .select('*')
        .ilike('subscriber_username', cleanUsername)
        .order('payment_date', { ascending: false });

      if (txData) {
        setTransactions(txData as SupabasePaymentTransaction[]);
      }

      // 1.4 Fetch Inventory Logs
      const { data: invLogData } = await supabase
        .from('subscriber_inventory_logs')
        .select('*')
        .ilike('subscriber_username', cleanUsername)
        .order('created_at', { ascending: false });

      if (invLogData) {
        setInventoryLogs(invLogData as SupabaseSubscriberInventoryLog[]);
      }

      // 1.5 Fetch Session Logs (strictly last 31 days ordered by recorded_at DESC, auto-purging older rows)
      void purgeExpiredSessionLogsClient(supabase);
      const retentionCutoffIso = getSessionLogCutoffIso();
      const { data: sessLogData } = await supabase
        .from('subscriber_session_logs')
        .select('*')
        .ilike('subscriber_username', cleanUsername)
        .gte('recorded_at', retentionCutoffIso)
        .order('recorded_at', { ascending: false })
        .limit(50);

      if (sessLogData) {
        setSessionLogs(
          filterSessionLogsWithinRetention(sessLogData as SupabaseSubscriberSessionLog[])
        );
      }

      // 1.6 Fetch Complaints / Tickets
      const { data: tktData } = await supabase
        .from('tickets')
        .select('*')
        .ilike('subscriber_username', cleanUsername)
        .order('created_at', { ascending: false });

      if (tktData) {
        const seenTicketIds = new Set<string>();
        const uniqueTickets = (tktData as SupabaseTicket[]).filter((t) => {
          if (!t?.id || seenTicketIds.has(t.id)) return false;
          seenTicketIds.add(t.id);
          return true;
        });
        setTickets(uniqueTickets);
      }

      // 1.6b Fetch Subscriber Activity / Plan Change Audit Logs
      try {
        const { data: auditRows } = await supabase
          .from('expiry_audit_logs')
          .select('*')
          .ilike('username', cleanUsername)
          .order('created_at', { ascending: false })
          .limit(30);
        if (Array.isArray(auditRows)) {
          setPlanAuditLogs(auditRows as Array<Record<string, any>>);
        }
      } catch {
        // Table or column may be optional in early schemas
      }

      // 1.7 Fetch Portal Agents strictly scoped to the logged-in Master ISP / Dealer / Sub-Dealer
      const { data: allAgentsScan } = await supabase
        .from('portal_users')
        .select('*')
        .order('full_name', { ascending: true });

      if (Array.isArray(allAgentsScan)) {
        const allRows = allAgentsScan as SupabasePortalUser[];
        const scopedAgents = filterFieldAgentsForUser(allRows, getStoredUser(), {
          allPortalUsers: allRows,
        });
        setPortalAgents(scopedAgents);
      }

      // 1.7a Lookup GIS FDB Port & Node assignment for real FAT / DP location
      try {
        let resolvedFdb = '';
        const { data: portData } = await supabase
          .from('gis_fdb_ports')
          .select('fdb_id')
          .ilike('pppoe_username', cleanUsername)
          .limit(1)
          .maybeSingle();

        if (portData?.fdb_id) {
          const { data: nodeData } = await supabase
            .from('gis_nodes')
            .select('name, label')
            .eq('id', portData.fdb_id)
            .maybeSingle();
          if (nodeData) {
            resolvedFdb = String(nodeData.label || nodeData.name || '');
          }
        }
        setGisFdbLocation(resolvedFdb);
      } catch {
        setGisFdbLocation('');
      }

      // 1.7b Query MikroTik /ppp/secret & /ppp/profile strictly for this subscriber's actual PPPoE profile
      try {
        fetchLiveMikrotikProfilesAndSecrets(activeRouter)
          .then((mk) => {
            if (mk.profiles.length > 0) setLiveMkProfiles(mk.profiles);
          })
          .catch(() => {});

        let secRes = await safeMikrotikFetch(
          `/api/mikrotik/ppp/secret?name=${encodeURIComponent(cleanUsername)}`,
          {},
          activeRouter
        );
        let secrets = secRes.ok ? await secRes.json() : [];
        if (!Array.isArray(secrets) || secrets.length === 0) {
          secRes = await safeMikrotikFetch('/api/mikrotik/ppp/secret', {}, activeRouter);
          secrets = secRes.ok ? await secRes.json() : [];
        }
        if (Array.isArray(secrets)) {
          const secMatch = secrets.find(
            (s: any) => String(s?.name || '').toLowerCase() === cleanUsername.toLowerCase()
          );
          setMikrotikSecret(secMatch || null);
          setLiveSecretProfile(secMatch?.profile ? String(secMatch.profile) : '');
        } else {
          setMikrotikSecret(null);
          setLiveSecretProfile('');
        }
      } catch {
        setMikrotikSecret(null);
        setLiveSecretProfile('');
      }

      // 1.8 Query MikroTik for live active session strictly for this username (read-only)
      try {
        const queryUrl = `/api/mikrotik/ppp/active?name=${encodeURIComponent(cleanUsername)}`;
        let res = await safeMikrotikFetch(queryUrl, {}, activeRouter);
        if (!res.ok) {
          res = await safeMikrotikFetch('/api/mikrotik/ppp/active', {}, activeRouter);
        }

        if (res.ok) {
          const sessions = await res.json();
          if (Array.isArray(sessions)) {
            const match = sessions.find(
              (s: any) => String(s?.name || '').toLowerCase() === cleanUsername.toLowerCase()
            );

            if (match) {
              let rawBytesIn = 0;
              let rawBytesOut = 0;
              if (match.bytes && typeof match.bytes === 'string' && match.bytes.includes('/')) {
                const parts = match.bytes.split('/');
                rawBytesIn = Number(parts[0]) || 0;
                rawBytesOut = Number(parts[1]) || 0;
              } else {
                rawBytesIn = Number(match['rx-byte'] || match['bytes-in'] || match['rx-bytes'] || 0);
                rawBytesOut = Number(match['tx-byte'] || match['bytes-out'] || match['tx-bytes'] || 0);
              }

              // Check <pppoe-username> interface counters for exact TX/RX byte totals
              try {
                const ifaceRes = await safeMikrotikFetch(
                  `/api/mikrotik/interface?name=${encodeURIComponent(`<pppoe-${cleanUsername}>`)}`,
                  {},
                  activeRouter
                );
                if (ifaceRes.ok) {
                  const ifaces = await ifaceRes.json();
                  const ifaceMatch = Array.isArray(ifaces)
                    ? ifaces.find((i: any) => {
                        const n = (i?.name || '').toLowerCase();
                        return n === `<pppoe-${cleanUsername.toLowerCase()}>` || n === `pppoe-${cleanUsername.toLowerCase()}`;
                      }) || ifaces[0]
                    : ifaces;
                  if (ifaceMatch) {
                    rawBytesIn = Math.max(rawBytesIn, Number(ifaceMatch['rx-byte'] || 0));
                    rawBytesOut = Math.max(rawBytesOut, Number(ifaceMatch['tx-byte'] || 0));
                  }
                }
              } catch {}

              const gbIn = (Number(rawBytesIn) / (1024 * 1024 * 1024)).toFixed(2);
              const gbOut = (Number(rawBytesOut) / (1024 * 1024 * 1024)).toFixed(2);

              setActiveSession({
                id: match['.id'],
                name: match.name,
                address: match.address || '',
                callerId: match['caller-id'] || '',
                uptime: match.uptime,
                service: match.service,
                rawBytesIn,
                rawBytesOut,
                gbIn,
                gbOut,
              });
            } else {
              setActiveSession(null);
              const healedLogs = await sessionSyncEngine.reconcileOfflineSubscriberActiveRows(
                cleanUsername,
                false
              );
              if (healedLogs) {
                setSessionLogs(healedLogs);
              }
            }
          }
        }
      } catch (err) {
        // Router proxy offline or unreachable, handle gracefully
      }
    } catch (err: any) {
      console.error('Error fetching subscriber profile:', err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchAllProfileData();
  }, [cleanUsername, activeRouter?.id]);

  const loadEditModalPackages = async (assignedName?: string) => {
    setIsLoadingPackages(true);
    try {
      const res = await fetchLivePackageOptions({
        router: activeRouter,
        assignedProfileName: assignedName ?? (editForm.packageSpeed || null),
        profilePriceMap,
        dynamicPppProfiles,
        packages,
      });
      if (res.rawProfiles.length > 0) {
        setLiveMkProfiles(res.rawProfiles);
      }
      if (Object.keys(res.configuredTariffs).length > 0) {
        setFreshTariffMap(res.configuredTariffs);
      }
      setLivePlanOptions(res.options);
    } catch {
      setLivePlanOptions([]);
    } finally {
      setIsLoadingPackages(false);
    }
  };

  // Refresh live PPPoE profiles and authoritative package tariffs when opening Edit Modal
  useEffect(() => {
    if (!isEditUserModalOpen) return;
    void loadEditModalPackages(editForm.packageSpeed || undefined);
  }, [isEditUserModalOpen, activeRouter?.id]);

  // Real-time Supabase subscription for subscriber_session_logs
  useEffect(() => {
    if (!cleanUsername) return;
    const refreshSessionLogsOnly = async () => {
      void purgeExpiredSessionLogsClient(supabase);
      const cutoffIso = getSessionLogCutoffIso();
      const { data } = await supabase
        .from('subscriber_session_logs')
        .select('*')
        .ilike('subscriber_username', cleanUsername)
        .gte('recorded_at', cutoffIso)
        .order('recorded_at', { ascending: false })
        .limit(50);
      if (Array.isArray(data)) {
        setSessionLogs(filterSessionLogsWithinRetention(data as SupabaseSubscriberSessionLog[]));
      }
    };

    const channel = supabase
      .channel(`profile-session-logs-${cleanUsername.toLowerCase()}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'subscriber_session_logs' },
        (payload: any) => {
          const changedUser = (
            payload?.new?.subscriber_username ||
            payload?.old?.subscriber_username ||
            ''
          ).toLowerCase();
          if (changedUser === cleanUsername.toLowerCase()) {
            void refreshSessionLogsOnly();
          }
        }
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [cleanUsername]);

  // 2. Real-time Live Speed Gauge Poller (Runs every 15s with single in-flight lock, read-only ?once)
  useEffect(() => {
    let isMounted = true;
    let inFlight = false;

    const pollSpeed = async () => {
      if (!activeSession || !cleanUsername) {
        if (isMounted) {
          setLiveSpeed({
            rxMbps: 0,
            txMbps: 0,
            isPolling: false,
            lastUpdated: new Date(),
          });
        }
        return;
      }
      if (inFlight || (typeof document !== 'undefined' && document.hidden)) return;
      inFlight = true;

      try {
        setLiveSpeed((prev) => ({ ...prev, isPolling: true }));
        let result = await fetchMikrotikInterfaceTrafficOnce(`<pppoe-${cleanUsername}>`, activeRouter);
        if (!result.ok) {
          result = await fetchMikrotikInterfaceTrafficOnce(`pppoe-${cleanUsername}`, activeRouter);
        }

        let rxMbps = result.ok ? result.rxMbps : 0;
        let txMbps = result.ok ? result.txMbps : 0;
        let pollingOk = result.ok;

        if (!result.ok || (rxMbps === 0 && txMbps === 0)) {
          try {
            const qRes = await safeMikrotikFetch('/api/mikrotik/queue/simple', {}, activeRouter);
            if (qRes.ok) {
              const queues = await qRes.json();
              if (Array.isArray(queues)) {
                const targetIp = String(activeSession.address || '').trim();
                const lowerUser = cleanUsername.toLowerCase();
                const qMatch = queues.find((q: any) => {
                  const qTarget = String(q?.target || '');
                  const qName = String(q?.name || '').toLowerCase();
                  return (
                    (targetIp && qTarget.includes(targetIp)) ||
                    qName.includes(lowerUser)
                  );
                });
                if (qMatch && typeof qMatch.rate === 'string' && qMatch.rate.includes('/')) {
                  const [rawTxBps, rawRxBps] = qMatch.rate.split('/');
                  const parsedTx = Number(((Number(rawTxBps) || 0) / 1_000_000).toFixed(2));
                  const parsedRx = Number(((Number(rawRxBps) || 0) / 1_000_000).toFixed(2));
                  txMbps = Math.max(txMbps, parsedTx);
                  rxMbps = Math.max(rxMbps, parsedRx);
                  pollingOk = true;
                }
              }
            }
          } catch {}
        }

        if (isMounted) {
          setLiveSpeed({
            rxMbps,
            txMbps,
            isPolling: pollingOk,
            lastUpdated: new Date(),
          });
        }
      } catch {
        if (isMounted) {
          setLiveSpeed((prev) => ({ ...prev, rxMbps: 0, txMbps: 0, isPolling: false }));
        }
      } finally {
        inFlight = false;
      }
    };

    pollSpeed();
    speedPollingTimerRef.current = setInterval(pollSpeed, 15000);

    return () => {
      isMounted = false;
      if (speedPollingTimerRef.current) {
        clearInterval(speedPollingTimerRef.current);
      }
    };
  }, [cleanUsername, Boolean(activeSession), activeSession?.address, activeRouter?.id]);

  // Financial Balances Calculation
  const totalInvoiced = useMemo(() => {
    return (invoices || []).reduce((acc, i) => acc + (Number(i.amount) || 0), 0);
  }, [invoices]);

  const totalPaid = useMemo(() => {
    return (invoices || []).reduce((acc, i) => {
      return acc + (Number(i.paid_amount) || (i.status === 'PAID' ? Number(i.amount) : 0));
    }, 0);
  }, [invoices]);

  const netBalance = Math.max(0, totalInvoiced - totalPaid);

  // Data Usage Calculations for Donut Chart (Current Billing Cycle from subscriber_session_logs)
  const packageTotalGb = user?.package_volume_gb || 1500;
  const consumedGb = useMemo(() => {
    const now = new Date();
    const paidInvoices = (invoices || []).filter((i) => i.status === 'PAID' && (i.paid_at || i.created_at));
    const cycleStartMs =
      paidInvoices.length > 0
        ? Math.max(
            new Date(paidInvoices[0].paid_at || paidInvoices[0].created_at || 0).getTime(),
            now.getTime() - 31 * 86400 * 1000
          )
        : new Date(now.getFullYear(), now.getMonth(), 1).getTime();

    const seenIds = new Set<string>();
    const cycleLogs = (sessionLogs || []).filter((s) => {
      const rowKey = s.id || `${s.connected_at}-${s.session_id || ''}`;
      if (seenIds.has(rowKey)) return false;
      seenIds.add(rowKey);
      const ts = new Date(s.connected_at || s.recorded_at || 0).getTime();
      return !Number.isNaN(ts) && ts >= cycleStartMs;
    });

    const liveSessionBytes = (activeSession?.rawBytesIn || 0) + (activeSession?.rawBytesOut || 0);
    let hasActiveLogRow = false;

    const fromLogsBytes = cycleLogs.reduce((acc, s) => {
      const rowBytes = Number(s.bytes_in || 0) + Number(s.bytes_out || 0);
      const isRowActive = (s.session_status || '').toUpperCase() === 'ACTIVE' && !s.disconnected_at;
      if (isRowActive && !hasActiveLogRow) {
        hasActiveLogRow = true;
        return acc + Math.max(rowBytes, liveSessionBytes);
      }
      return acc + rowBytes;
    }, 0);

    const totalBytes = hasActiveLogRow ? fromLogsBytes : fromLogsBytes + liveSessionBytes;
    const fromTotalGb = Number((totalBytes / (1024 * 1024 * 1024)).toFixed(2));
    return Math.min(fromTotalGb, packageTotalGb);
  }, [sessionLogs, activeSession, invoices, packageTotalGb]);

  const remainingGb = Number(Math.max(0, packageTotalGb - consumedGb).toFixed(2));
  const usagePercentage = Math.min(100, Math.round((consumedGb / packageTotalGb) * 100));

  // Action 1: Disconnect / Kick Session
  const handleKickSession = async () => {
    try {
      let sessionId = activeSession?.id;
      if (!sessionId) {
        try {
          const actRes = await safeMikrotikFetch(
            `/api/mikrotik/ppp/active?name=${encodeURIComponent(cleanUsername)}`,
            {},
            activeRouter
          );
          if (actRes.ok) {
            const actData = await actRes.json();
            if (Array.isArray(actData)) {
              const match = actData.find(
                (s: any) => String(s?.name || '').toLowerCase() === cleanUsername.toLowerCase()
              );
              if (match) sessionId = match['.id'];
            }
          }
        } catch {}
      }

      // Finalize active session log in Supabase as KICKED before disconnecting on RouterOS
      await sessionSyncEngine.finalizeSessionKick(
        cleanUsername,
        {
          id: sessionId,
          username: cleanUsername,
          address: activeSession?.address,
          callerId: activeSession?.callerId,
          uptime: activeSession?.uptime,
          rawBytesIn: activeSession?.rawBytesIn,
          rawBytesOut: activeSession?.rawBytesOut,
        }
      );

      if (sessionId) {
        // Call router kick endpoint
        await safeMikrotikFetch(
          '/api/mikrotik/ppp/active/remove',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ '.id': sessionId }),
          },
          activeRouter
        ).catch(() => {});
      }

      // Also call server kick helper if configured
      try {
        await safeMikrotikFetch(
          '/api/mikrotik/kick',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: cleanUsername, sessionId: sessionId || '*1' }),
          },
          activeRouter
        );
      } catch {}

      setActiveSession(null);
      setIsKickModalOpen(false);
      showToast(`Subscriber @${cleanUsername} disconnected from MikroTik router.`);
      await fetchAllProfileData();
    } catch (err: any) {
      showToast(`Failed to disconnect: ${err.message}`, 'error');
    }
  };

  // Action 2: Change Password
  const handleUpdatePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!perms.view_passwords) {
      showToast('Permission required: Reveal & manage subscriber PPPoE passwords is disabled for your account.', 'error');
      return;
    }
    if (!newPassword || newPassword.length < 4) {
      showToast('Password must be at least 4 characters long', 'error');
      return;
    }
    if (newPassword !== confirmPassword) {
      showToast('Passwords do not match', 'error');
      return;
    }

    setIsUpdatingPassword(true);
    try {
      // 1. Update in Supabase portal_users
      const updateQuery = user?.id
        ? supabase.from('portal_users').update({ password: newPassword }).eq('id', user.id)
        : supabase.from('portal_users').update({ password: newPassword }).ilike('username', cleanUsername);
      const { error: sbError } = await updateQuery;

      if (sbError) throw new Error(sbError.message);

      // 2. Dispatch update to MikroTik /ppp/secret/set
      try {
        await safeMikrotikFetch(
          '/api/mikrotik/ppp/secret/set',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: cleanUsername,
              password: newPassword,
            }),
          },
          activeRouter
        );
      } catch {}

      showToast(`Password successfully updated & synchronized to MikroTik!`);
      setIsPasswordModalOpen(false);
      setNewPassword('');
      setConfirmPassword('');
      await fetchAllProfileData();
    } catch (err: any) {
      showToast(`Error updating password: ${err.message}`, 'error');
    } finally {
      setIsUpdatingPassword(false);
    }
  };

  // Action 3: Save Edited Customer Details (with Prepaid Reseller Wallet Payment Gate on Package Change / Restore)
  const handleSaveCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    setEditWalletError(null);

    if (editRequiresWalletGate && editWalletStatus?.blocked) {
      const msg =
        editWalletStatus.error || 'Prepaid reseller wallet gate blocked this package assignment.';
      setEditWalletError(msg);
      showToast(msg, 'error');
      return;
    }

    setIsSavingEdit(true);
    let chargedAmount = 0;
    const actingUser = getStoredUser();

    try {
      const normalizedInstallDate =
        extractYmdString(editForm.installationDate) || new Date().toISOString().slice(0, 10);
      const selectedCycleMode: BillingCycleMode = editForm.billingCycleMode;
      const anchorDay =
        selectedCycleMode === 'rolling_31'
          ? computeBillingAnchorDay({ installation_date: normalizedInstallDate })
          : Math.min(31, Math.max(1, Math.round(Number(editForm.billingCycleDay) || 1)));
      const nextBillingDate = computeNextCycleDueDate(normalizedInstallDate, {
        billing_cycle_mode: selectedCycleMode,
        billing_anchor_day: anchorDay,
      }).nextDueDate;
      const targetPackageProfile = String(editForm.packageSpeed || '').trim();

      // STRICT PREPAID WALLET PAYMENT GATE BEFORE CHANGING PACKAGE OR RESTORING ACTIVE STATUS
      if (editRequiresWalletGate && activeOwnerResellerId && targetPackageProfile) {
        const walletCheck = await checkAndDeductResellerWallet({
          resellerId: activeOwnerResellerId,
          profileName: targetPackageProfile,
          subscriberUsername: cleanUsername,
          txType: 'RENEWAL_DEDUCTION',
          performedBy: actingUser?.fullName || actingUser?.username || 'Subscriber Profile Desk',
          notes: `Subscriber 360 package/restore update for @${cleanUsername} -> ${targetPackageProfile}`,
        });

        if (!walletCheck.ok) {
          const msg =
            walletCheck.error || 'Insufficient Dealer Wallet Balance. Package update blocked.';
          setEditWalletError(msg);
          showToast(msg, 'error');
          setIsSavingEdit(false);
          return;
        }
        chargedAmount = Number(walletCheck.chargedAmount || 0);

        const mkRes = await syncMikrotikSecretProfile(
          cleanUsername,
          targetPackageProfile,
          { disabled: 'false' },
          activeRouter
        );
        if (!mkRes.ok) {
          let refundMsg = '';
          if (chargedAmount > 0) {
            const refundRes = await refundResellerWallet({
              resellerId: activeOwnerResellerId,
              amount: chargedAmount,
              profileName: targetPackageProfile,
              subscriberUsername: cleanUsername,
              performedBy: actingUser?.fullName || actingUser?.username || 'System Auto-Refund',
              reason: `Auto-refund: MikroTik profile update failed for @${cleanUsername} (${(mkRes as any).error || 'Router error'})`,
            });
            refundMsg = refundRes.ok
              ? ` Wallet automatically refunded Rs. ${chargedAmount.toLocaleString()}.`
              : ` Refund warning: ${refundRes.error || 'Please reconcile wallet.'}`;
          }
          const failMsg = `${(mkRes as any).error || 'MikroTik profile sync failed.'}${refundMsg}`;
          setEditWalletError(failMsg);
          showToast(failMsg, 'error');
          setIsSavingEdit(false);
          return;
        }
        await kickMikrotikActiveSessionForUser(cleanUsername, activeRouter).catch(() => {});
      }

      const existingPerms =
        user?.permissions && typeof user.permissions === 'object' ? { ...(user.permissions as any) } : {};
      const updatedPerms = {
        ...existingPerms,
        billing_cycle_mode: selectedCycleMode,
        billing_cycle_day: anchorDay,
      };

      const baseUpdatePayload: Record<string, any> = {
        full_name: editForm.fullName,
        phone: editForm.phone,
        cnic: perms.view_passwords ? editForm.cnic : (user?.cnic || ''),
        address: editForm.address,
        area: editForm.area,
        installation_date: normalizedInstallDate,
        account_status: editForm.accountStatus,
        package_speed: editForm.packageSpeed,
        package_volume_gb: Number(editForm.packageVolumeGb),
        monthly_fee: Number(editForm.monthlyFee),
        onu_device_model: editForm.onuDeviceModel,
        onu_mac: editForm.onuMac,
        onu_pon_serial: editForm.onuPonSerial,
        drop_wire_meters: Number(editForm.dropWireMeters),
        fiber_box_location: editForm.fiberBoxLocation,
        patch_cord_qty: Number(editForm.patchCordQty),
        ...(targetPackageProfile && !isExpiryOrBlockedProfile(targetPackageProfile)
          ? {
              package_profile: targetPackageProfile,
              assigned_package_profile: targetPackageProfile,
              original_package_profile: targetPackageProfile,
              package_name: targetPackageProfile,
              package_profile_name: targetPackageProfile,
            }
          : {}),
        ...(editRequiresWalletGate && targetPackageProfile
          ? {
              is_suspended: false,
            }
          : {}),
      };

      const extendedPayload: Record<string, any> = {
        ...baseUpdatePayload,
        net_balance: Number(editForm.monthlyFee),
        billing_cycle_mode: selectedCycleMode,
        billing_anchor_day: anchorDay,
        next_billing_date: nextBillingDate,
        permissions: updatedPerms as any,
      };

      const runUpdate = (payload: Record<string, any>) =>
        user?.id
          ? supabase.from('portal_users').update(payload as any).eq('id', user.id)
          : supabase.from('portal_users').update(payload as any).ilike('username', cleanUsername);

      const workingPayload = { ...extendedPayload };
      let error: any = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        const res = await runUpdate(workingPayload);
        error = res.error;
        if (!error) break;
        const msg = String(error.message || '');
        const colMatch =
          msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
          msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+/i);
        if (colMatch?.[1] && colMatch[1] in workingPayload) {
          delete workingPayload[colMatch[1]];
          continue;
        }
        if (isMissingTableOrColumnError(error)) {
          delete workingPayload.billing_cycle_mode;
          delete workingPayload.assigned_package_profile;
          delete workingPayload.net_balance;
          continue;
        }
        break;
      }

      if (error) throw new Error(error.message);

      // Admin-only owner reassignment: move subscriber + their invoices to Master Direct / Dealer / Sub-Dealer
      if (isAdminSession) {
        const currentOwnerId = user?.sub_dealer_id || user?.dealer_id || '';
        if (editForm.assignedOwnerId !== currentOwnerId) {
          const selectedOwner = editForm.assignedOwnerId
            ? allResellers.find((r) => r.id === editForm.assignedOwnerId) || null
            : null;
          const loggedInUser = getStoredUser();
          const newStamp = buildOwnershipStamp(loggedInUser, selectedOwner);
          await stampOwnershipOnPortalUserAndInvoices(cleanUsername, newStamp, {
            userId: user?.id,
            updateInvoices: true,
          });
        }
      }

      const cycleDesc =
        selectedCycleMode === 'rolling_31'
          ? 'Calendar Month Cycle (+1M)'
          : `Fixed Day (${formatOrdinalDay(anchorDay)} of every month)`;
      showToast(
        `Subscriber @${cleanUsername} updated! Billing Cycle: ${cycleDesc} • Next Due: ${nextBillingDate}.`
      );
      setIsEditUserModalOpen(false);
      await fetchAllProfileData();
    } catch (err: any) {
      setEditWalletError(err?.message || 'Update failed.');
      showToast(`Update error: ${err.message}`, 'error');
    } finally {
      setIsSavingEdit(false);
    }
  };

  // Action 4: Add Maintenance Material / Wire Charge (Tab 1)
  const handleSaveMaterial = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingMaterial(true);
    try {
      const targetItem = materialForm.itemName === 'Custom'
        ? materialForm.customItemName || 'Custom Material'
        : materialForm.itemName;

      const qty = Number(materialForm.quantity) || 1;
      const cost = Number(materialForm.unitCost) || 0;
      const totalCharge = qty * cost;

      // 1. Insert into subscriber_inventory_logs (schema-safe)
      const { data: insertedMat, error: invErr } = await insertMaterialLogAdaptive(supabase, {
        subscriber_username: cleanUsername,
        item_name: targetItem,
        quantity: qty,
        unit_cost: cost,
        added_to_invoice: materialForm.appendToInvoice,
        installed_by_agent_name: materialForm.installedByAgent || portalAgents[0]?.full_name || 'Field Technician',
        created_at: new Date().toISOString(),
      });

      if (invErr) throw new Error(invErr.message);

      // 2. If append to invoice is checked, prefer existing unpaid INV-MAT-* invoice, otherwise append to latest unpaid invoice or create INV-MAT-*
      if (materialForm.appendToInvoice && totalCharge > 0) {
        const matDetail = `${targetItem}${qty > 1 ? ` x${qty}` : ''} (Rs. ${Math.round(totalCharge).toLocaleString()})`;
        const unpaidMatInv = invoices.find(
          (i) =>
            String(i.invoice_no || '').toUpperCase().startsWith('INV-MAT-') &&
            (i.status || '').toUpperCase() !== 'PAID'
        );
        const unpaidInv = unpaidMatInv || invoices.find((i) => (i.status || '').toUpperCase() !== 'PAID');
        if (unpaidInv) {
          const prevMat = extractMaterialChargesFromInvoice(unpaidInv as any);
          const nextMat = Math.round((prevMat + totalCharge) * 100) / 100;
          const newAmount = Number(unpaidInv.amount) + totalCharge;
          const prevPkgBase = resolvePackagePriceFromInvoice(unpaidInv as any, Number(unpaidInv.amount), prevMat);
          const updatedNotes = upsertMaterialChargesInNotes(unpaidInv.notes, nextMat, matDetail);
          await safeUpdateInvoiceInSupabase(
            { id: unpaidInv.id, invoiceNo: unpaidInv.invoice_no },
            {
              amount: newAmount,
              net_amount: newAmount,
              ...(prevPkgBase > 0 ? { base_amount: prevPkgBase } : {}),
              material_charges: nextMat,
              notes: updatedNotes,
            }
          );
          if (insertedMat?.id) {
            await markMaterialLogsAsBilled(supabase, [String(insertedMat.id)], {
              invoiceId: unpaidInv.id,
              invoiceNo: unpaidInv.invoice_no,
            }).catch(() => {});
          }
        } else {
          const matAnchor = computeBillingAnchorDay(user || {});
          const exactMatDue = computeExactCalendarMonthRechargeExpiry({
            currentExpiryRaw: user?.expiry_date || (user as any)?.next_billing_date || null,
            referenceDate: getTodayPktDateKey(),
            installationDate: user?.installation_date || null,
            anchorDay: matAnchor,
            months: 1,
          });
          const anchorDay = exactMatDue.billingDay;
          const nextDue = exactMatDue.expiryYmd;
          const loggedInActor = getStoredUser();
          const matStamp = isResellerUser(loggedInActor)
            ? buildOwnershipStamp(loggedInActor)
            : {
                dealer_id: user?.dealer_id || null,
                sub_dealer_id: user?.sub_dealer_id || null,
                created_by_id: loggedInActor?.id || null,
              };
          const newMatInvNo = `INV-MAT-${Math.floor(1000 + Math.random() * 9000)}`;
          const { data: createdMatInv } = await safeInsertInvoiceInSupabase({
            invoice_no: newMatInvNo,
            subscriber_username: cleanUsername,
            amount: totalCharge,
            base_amount: 0,
            material_charges: totalCharge,
            net_amount: totalCharge,
            notes: formatMaterialChargesNoteSegment(totalCharge, matDetail),
            paid_amount: 0,
            status: 'DUE',
            due_date: nextDue,
            cycle_day: anchorDay,
            assigned_agent_name: materialForm.installedByAgent || 'NOC Billing',
            ...(matStamp.dealer_id ? { dealer_id: matStamp.dealer_id } : {}),
            ...(matStamp.sub_dealer_id ? { sub_dealer_id: matStamp.sub_dealer_id } : {}),
            ...(matStamp.created_by_id ? { created_by_id: matStamp.created_by_id } : {}),
          });
          if (insertedMat?.id) {
            await markMaterialLogsAsBilled(supabase, [String(insertedMat.id)], {
              invoiceId: (createdMatInv as any)?.id || null,
              invoiceNo: newMatInvNo,
            }).catch(() => {});
          }
        }
      }

      showToast(`Material ${targetItem} (Rs. ${totalCharge}) logged to subscriber hardware log!`);
      setIsAddMaterialModalOpen(false);
      setMaterialForm({
        itemName: '2-Core FTTH Drop Wire Cable',
        customItemName: '',
        quantity: 1,
        unitCost: 35,
        installedByAgent: '',
        appendToInvoice: true,
      });
      await fetchAllProfileData();
    } catch (err: any) {
      showToast(`Error adding material: ${err.message}`, 'error');
    } finally {
      setIsSavingMaterial(false);
    }
  };

  // Action 5: Log New Complaint / Service Ticket (Tab 4)
  const handleSaveTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSavingTicket) return;
    if (!ticketForm.issue.trim()) {
      showToast('Please enter complaint details', 'error');
      return;
    }

    setIsSavingTicket(true);
    try {
      const selectedAgent =
        portalAgents.find(
          (ag) =>
            ag.full_name === ticketForm.assignedAgentName ||
            ag.id === ticketForm.assignedAgentName
        ) || (ticketForm.assignedAgentName ? undefined : portalAgents[0]);
      const resolvedAgentId = selectedAgent?.id || null;
      const resolvedAgentName =
        selectedAgent?.full_name || ticketForm.assignedAgentName || 'NOC Support';

      const ticketNo = `TKT-${Math.floor(100000 + Math.random() * 900000)}`;
      const { error } = await insertTicketSafe(supabase, {
        ticket_no: ticketNo,
        subscriber_username: cleanUsername,
        issue: ticketForm.issue.trim(),
        priority: normalizeTicketPriority(ticketForm.priority),
        status: resolvedAgentId ? 'IN_PROGRESS' : 'OPEN',
        assigned_agent_id: resolvedAgentId,
        assigned_agent_name: resolvedAgentName,
        created_at: new Date().toISOString(),
      });

      if (error) throw new Error(error.message);

      const waRes = await dispatchComplaintCreatedWhatsApp({
        ticketId: ticketNo,
        subscriberUsername: cleanUsername,
        clientName: user?.full_name || cleanUsername,
        phone: user?.phone || '',
        area: user?.area || 'Main Service Area',
        address: user?.address || 'On file',
        issue: ticketForm.issue.trim(),
        assignedAgentId: resolvedAgentId,
        assignedAgentName: resolvedAgentName,
        assignedAgentPhone:
          selectedAgent?.whatsapp_phone || selectedAgent?.phone || null,
        subscriber: user || undefined,
      });

      const summary = formatComplaintDispatchToastSummary(ticketNo, waRes);
      showToast(summary.message, summary.type === 'success' ? 'success' : 'error');
      setIsNewTicketModalOpen(false);
      setTicketForm({
        issue: '',
        priority: 'MEDIUM',
        assignedAgentName: '',
      });
      await fetchAllProfileData();
    } catch (err: any) {
      showToast(`Error logging ticket: ${err.message}`, 'error');
    } finally {
      setIsSavingTicket(false);
    }
  };

  // Action 5b: Open Manual Activate / Recharge Modal with Custom Expiry Date Picker
  const openManualRechargeModal = () => {
    if (!perms.collect_fee) {
      showToast('Permission required: Receive Cash / Manual Recharge is disabled for your account.', 'error');
      return;
    }
    const defaultExpiry = computeExactCalendarMonthRechargeExpiry({
      currentExpiryRaw: user?.expiry_date || (user as any)?.next_billing_date || null,
      referenceDate: getTodayPktDateKey(),
      installationDate: user?.installation_date || null,
      anchorDay: computeBillingAnchorDay(user || {}),
      months: 1,
    }).expiryYmd;
    setManualRechargeCustomDate(defaultExpiry);
    setManualRechargeError(null);
    setIsManualRechargeModalOpen(true);
  };

  const applyManualRechargePreset = (opts: { days?: number; months?: number }) => {
    let presetYmd: string;
    if (opts.months) {
      presetYmd = computeExactCalendarMonthRechargeExpiry({
        currentExpiryRaw: user?.expiry_date || (user as any)?.next_billing_date || null,
        referenceDate: getTodayPktDateKey(),
        installationDate: user?.installation_date || null,
        anchorDay: computeBillingAnchorDay(user || {}),
        months: opts.months,
      }).expiryYmd;
    } else {
      const todayYmd = getTodayPktDateKey();
      const rawCur = String(user?.expiry_date || (user as any)?.next_billing_date || '').slice(0, 10);
      const baseYmd = isValidYmdDate(rawCur) && rawCur >= todayYmd ? rawCur : todayYmd;
      const baseMs = Date.parse(`${baseYmd}T00:00:00Z`);
      const nextDate = new Date(baseMs + Math.max(1, Number(opts.days || 15)) * 86_400_000);
      presetYmd = nextDate.toISOString().slice(0, 10);
    }
    setManualRechargeCustomDate(presetYmd);
    setManualRechargeError(null);
  };

  const handleConfirmManualRecharge = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!perms.collect_fee) {
      showToast('Permission required: Receive Cash / Manual Recharge is disabled for your account.', 'error');
      return;
    }
    if (!cleanUsername) return;
    const cleanDate = manualRechargeCustomDate.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      setManualRechargeError('Please select a valid Custom Expiry / Activation Date.');
      return;
    }

    setIsManualRecharging(true);
    setManualRechargeError(null);
    try {
      const targetPkg =
        user?.original_package_profile ||
        user?.package_profile_name ||
        user?.package_name ||
        user?.package_speed ||
        undefined;
      const res = await restoreSubscriberOnInvoicePaid(cleanUsername, {
        triggeredBy: 'ADMIN',
        customExpiryDate: cleanDate,
        selectedProfile: targetPkg,
        performedBy: getStoredUser()?.fullName || getStoredUser()?.username || 'Subscriber 360 Desk',
        notes: `Manual Activate / Recharge until ${cleanDate} via Subscriber 360 Profile`,
        activeRouter,
        paymentMethod: 'Manual Recharge',
        amountPaid: Number(user?.monthly_fee || 0),
      });

      if (!res.success) {
        const msg = res.error || 'Manual recharge failed (check dealer wallet / MikroTik connection).';
        setManualRechargeError(msg);
        showToast(msg, 'error');
        return;
      }

      setIsManualRechargeModalOpen(false);
      showToast(
        `Activated & recharged until ${res.newExpiryIso} on "${res.restoredProfile}" (${res.kickedSessions} session kicked) • WhatsApp receipt dispatched.`
      );
      await fetchAllProfileData();
    } catch (err: any) {
      const msg = err?.message || 'Manual recharge failed.';
      setManualRechargeError(msg);
      showToast(`Manual recharge error: ${msg}`, 'error');
    } finally {
      setIsManualRecharging(false);
    }
  };

  // Action 6: Record Payment on an Invoice (Concurrency-Locked & Duplicate-Protected)
  const handleConfirmPayment = async () => {
    if (paymentSubmitLockRef.current || isSubmittingPayment) return;
    if (!perms.collect_fee) {
      showToast('Permission required: Receive Cash / Mark Invoice Paid is disabled for your account.', 'error');
      return;
    }
    if (!selectedInvoiceForPayment) return;
    const enteredVal = Number(paymentAmountInput);
    if (isNaN(enteredVal) || enteredVal <= 0) {
      showToast('Please enter a valid payment amount', 'error');
      return;
    }

    if (!isValidYmdDate(paymentDateInput)) {
      showToast('Please select a valid Payment Received Date (YYYY-MM-DD)', 'error');
      return;
    }

    paymentSubmitLockRef.current = true;
    setIsSubmittingPayment(true);

    try {
      // Pre-flight fresh DB check so stale modal state or rapid double-click cannot double-extend expiry or double-insert tx
      const { data: freshInv } = await supabase
        .from('invoices')
        .select('*')
        .eq('id', selectedInvoiceForPayment.id)
        .maybeSingle();

      const inv: SupabaseInvoice = (freshInv as SupabaseInvoice) || selectedInvoiceForPayment;
      const totalAmount = Number(inv.amount || 0);
      const previousPaid = Number(inv.paid_amount || 0);
      const currentRemaining = Math.max(0, totalAmount - previousPaid);
      const alreadyPaidUpper = String(inv.status || '').trim().toUpperCase();

      if (alreadyPaidUpper === 'PAID' && currentRemaining <= 0 && !allowExtraPaymentOnPaid) {
        const msg = `Invoice #${inv.invoice_no} is already PAID (Rs. 0 balance remaining). Use Edit on the transaction row or enable Extra Payment.`;
        setPaymentWalletError(msg);
        showToast(msg, 'error');
        await fetchAllProfileData();
        return;
      }

      if (!allowExtraPaymentOnPaid) {
        const { data: recentRows } = await supabase
          .from('payment_transactions')
          .select('id, amount_paid, created_at')
          .eq('invoice_id', inv.id)
          .order('created_at', { ascending: false })
          .limit(3);
        const nowMs = Date.now();
        const hasRecentDup = (recentRows || []).some((row: any) => {
          const amt = Number(row?.amount_paid || 0);
          const ms = row?.created_at ? new Date(row.created_at).getTime() : 0;
          return Math.abs(amt - enteredVal) < 0.01 && ms > 0 && nowMs - ms <= 15_000;
        });
        if (hasRecentDup) {
          const msg = `Duplicate payment blocked: Rs. ${enteredVal} for Invoice #${inv.invoice_no} was already recorded moments ago.`;
          setPaymentWalletError(msg);
          showToast(msg, 'error');
          await fetchAllProfileData();
          return;
        }
      }

      const newPaidTotal = previousPaid + enteredVal;
      const remaining = totalAmount - newPaidTotal;

      // Strictly evaluate PAID vs PARTIAL
      const newStatus = remaining <= 0 ? 'PAID' : 'PARTIAL';
      const cleanPayYmd = paymentDateInput.trim();

      // 1. Recharge +1 exact calendar month & switch MikroTik from Expiry Pool to active package ONLY when transitioning to PAID
      const exactPayCalc = computeExactCalendarMonthRechargeExpiry({
        invoiceDueDateRaw: inv.due_date || null,
        currentExpiryRaw: user?.expiry_date || (user as any)?.next_billing_date || null,
        referenceDate: cleanPayYmd,
        installationDate: user?.installation_date || null,
        anchorDay: computeBillingAnchorDay(user || {}),
        months: 1,
      });
      const anchorDay = exactPayCalc.billingDay;
      setPaymentWalletError(null);
      let rechargedExpiryYmd: string | null = null;
      let restoredProfileName: string | null = null;
      let anchoredDueYmd: string | null = null;
      let validitySummaryText: string | null = null;
      let capturedPrevExpiryYmd: string | null =
        extractYmdString(user?.expiry_date || (user as any)?.next_billing_date || undefined) || null;
      let capturedPrevStatus: string | null = user
        ? String(
            user.account_status ||
              (user.is_suspended || user.billing_status === 'SUSPENDED_EXPIRED'
                ? 'EXPIRED'
                : 'ACTIVE')
          )
            .trim()
            .toUpperCase()
        : null;

      const shouldAdvanceValidity = newStatus === 'PAID' && alreadyPaidUpper !== 'PAID';

      if (shouldAdvanceValidity) {
        if (paymentWalletStatus?.blocked) {
          const msg =
            paymentWalletStatus.error || 'Insufficient Dealer Wallet Balance. Renewal blocked.';
          setPaymentWalletError(msg);
          showToast(msg, 'error');
          return;
        }
        const restoreRes = await restoreSubscriberOnInvoicePaid(cleanUsername, {
          triggeredBy: 'ADMIN',
          performedBy: getStoredUser()?.fullName || getStoredUser()?.username || 'Subscriber 360 Desk',
          notes: `Payment recorded via 360 Profile on Invoice #${inv.invoice_no}`,
          activeRouter,
          selectedProfile: inv.package_profile || inv.package_name || undefined,
          amountPaid: enteredVal,
          invoiceId: inv.id,
          invoiceNo: inv.invoice_no,
          invoiceDueDate: inv.due_date || null,
          paymentDate: cleanPayYmd,
          paymentMethod: paymentModeInput,
          skipAutoWhatsapp: true,
        });
        if (restoreRes.insufficientWalletFunds || !restoreRes.success) {
          const msg =
            restoreRes.error || 'Insufficient Dealer Wallet Balance. Renewal blocked.';
          setPaymentWalletError(msg);
          showToast(msg, 'error');
          return;
        }
        rechargedExpiryYmd = restoreRes.newExpiryIso || null;
        restoredProfileName = restoreRes.restoredProfile || null;
        anchoredDueYmd = restoreRes.anchoredFromDueDate || (inv.due_date ? String(inv.due_date).slice(0, 10) : null);
        validitySummaryText = restoreRes.validitySummary || null;
        if (restoreRes.previousExpiryDate) capturedPrevExpiryYmd = restoreRes.previousExpiryDate;
        if (restoreRes.previousStatus) capturedPrevStatus = restoreRes.previousStatus;
      }

      // 2. Identify collecting agent
      let updatedAgentCash: number | null = null;
      let agentPhone = '';
      let agentFullName = '';
      if (collectingAgentInput) {
        const { data: agentRec } = await supabase
          .from('portal_users')
          .select('id, cash_in_hand, phone, full_name')
          .eq('id', collectingAgentInput)
          .maybeSingle();
        if (agentRec) {
          const cur = Number(agentRec.cash_in_hand) || 0;
          updatedAgentCash = cur + enteredVal;
          agentPhone = String((agentRec as any).phone || '').trim();
          agentFullName = agentRec.full_name || '';
          await supabase.from('portal_users').update({ cash_in_hand: updatedAgentCash }).eq('id', agentRec.id);
        }
      }

      // 3. Record invoice payment & transaction atomically with selectable payment_date
      const agentObj = portalAgents.find(a => a.id === collectingAgentInput);
      const resolvedPaidNextDue = shouldAdvanceValidity
        ? rechargedExpiryYmd || exactPayCalc.expiryYmd
        : extractYmdString(inv.due_date || undefined) || null;
      await recordInvoicePaymentViaApi({
        invoiceId: inv.id,
        invoiceNo: inv.invoice_no,
        subscriberUsername: cleanUsername,
        totalAmount,
        previousPaidAmount: previousPaid,
        amountPaidNow: enteredVal,
        paymentMethod: paymentModeInput,
        paymentDateYmd: cleanPayYmd,
        cycleDay: anchorDay,
        nextDueDateYmd: resolvedPaidNextDue,
        previousExpiryDate: shouldAdvanceValidity ? capturedPrevExpiryYmd : undefined,
        previousStatus: shouldAdvanceValidity ? capturedPrevStatus : undefined,
        collectorId: collectingAgentInput || null,
        collectorName: agentObj?.full_name || agentFullName || 'NOC Billing Desk',
        notes: `Recorded via Subscriber 360 Profile (${newStatus})`,
        allowExtraPayment: allowExtraPaymentOnPaid,
      });
      if (shouldAdvanceValidity && resolvedPaidNextDue) {
        setUser((prev) =>
          prev
            ? {
                ...prev,
                expiry_date: `${resolvedPaidNextDue}T14:00:00+05:00`,
                next_billing_date: resolvedPaidNextDue,
                billing_anchor_day: anchorDay,
                account_status: 'ACTIVE',
                billing_status: 'ACTIVE',
                is_suspended: false,
              }
            : prev
        );
      }

      // 4. Dual Payment Receipt Automation (Client + Recovery Agent via Baileys)
      const invMaterialCharges = extractMaterialChargesFromInvoice(inv as any);
      const invPackagePrice = resolvePackagePriceFromInvoice(inv as any, totalAmount, invMaterialCharges);
      const invConsolidatedItems = await fetchInvoiceItemsForInvoice(supabase, inv.id).catch(() => []);
      void dispatchDualPaymentReceiptWhatsApp({
        invoiceNo: inv.invoice_no,
        subscriberUsername: cleanUsername,
        subscriber: user || undefined,
        clientName: user?.full_name || cleanUsername,
        clientPhone: user?.phone || '',
        packageName:
          restoredProfileName ||
          inv.package_name ||
          inv.package_profile ||
          user?.package_speed ||
          'Fiber Broadband',
        amountPaid: enteredVal,
        totalAmount,
        baseAmount: invPackagePrice,
        materialCharges: invMaterialCharges > 0 ? invMaterialCharges : undefined,
        consolidatedItems: invConsolidatedItems.length > 0 ? invConsolidatedItems : undefined,
        remainingBalance: Math.max(0, remaining),
        paymentMethod: paymentModeInput,
        expiryDate: rechargedExpiryYmd || inv.due_date,
        anchoredDueDate: anchoredDueYmd,
        agentId: collectingAgentInput || null,
        agentName: agentObj?.full_name || 'Recovery Agent',
        agentPhone: agentPhone || agentObj?.phone || '',
        agentUpdatedCashBalance: updatedAgentCash,
      }).catch(() => {});

      showToast(
        `Payment of ${formatCurrency(enteredVal)} recorded (${newStatus})${
          validitySummaryText
            ? ` • ${validitySummaryText}`
            : rechargedExpiryYmd
            ? ` • Recharged until ${rechargedExpiryYmd}`
            : ''
        }`
      );
      setIsRecordPaymentModalOpen(false);
      setSelectedInvoiceForPayment(null);
      setAllowExtraPaymentOnPaid(false);
      await fetchAllProfileData();
    } catch (err: any) {
      showToast(`Payment error: ${err.message}`, 'error');
    } finally {
      paymentSubmitLockRef.current = false;
      setIsSubmittingPayment(false);
    }
  };

  // Action 7: Open Edit Material Modal (Tab 1)
  const handleOpenEditMaterial = (log: SupabaseSubscriberInventoryLog) => {
    if (!canEditDeleteLedger) {
      showToast('Permission required: Edit & Delete Invoice / Hardware Log is disabled for your account.', 'error');
      return;
    }
    setEditMaterialError(null);
    setMaterialToEdit(log);
    const dateVal = log.created_at
      ? extractYmdString(log.created_at) || new Date().toISOString().slice(0, 10)
      : new Date().toISOString().slice(0, 10);
    setEditMaterialForm({
      itemName: log.item_name || '',
      quantity: Number(log.quantity) || 1,
      unitCost: Number(log.unit_cost) || 0,
      installedByAgent: log.installed_by_agent_name || '',
      date: dateVal,
    });
  };

  // Action 8: Save Edited Material Log + Auto-Sync Linked INV-MAT Invoice
  const handleUpdateMaterial = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditDeleteLedger || !materialToEdit?.id) return;
    setEditMaterialError(null);
    const trimmedItem = editMaterialForm.itemName.trim();
    const qty = Number(editMaterialForm.quantity);
    const cost = Number(editMaterialForm.unitCost);
    if (!trimmedItem) {
      const msg = 'Please enter an Item Name.';
      setEditMaterialError(msg);
      showToast(msg, 'error');
      return;
    }
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(cost) || cost < 0) {
      const msg = 'Quantity must be greater than 0 and Unit Cost cannot be negative.';
      setEditMaterialError(msg);
      showToast(msg, 'error');
      return;
    }

    setIsUpdatingMaterial(true);
    try {
      const dateIso = editMaterialForm.date
        ? new Date(`${editMaterialForm.date}T12:00:00.000Z`).toISOString()
        : materialToEdit.created_at || new Date().toISOString();

      const res = await updateInventoryLogApi(materialToEdit.id, {
        item_name: trimmedItem,
        quantity: qty,
        unit_cost: cost,
        installed_by_agent_name: editMaterialForm.installedByAgent || 'Field Technician',
        installed_by: editMaterialForm.installedByAgent || 'Field Technician',
        created_at: dateIso,
      });

      if (res.data) {
        setInventoryLogs((prev) =>
          prev.map((row) => (row.id === materialToEdit.id ? { ...row, ...res.data } : row))
        );
      }

      const syncNote =
        res.invoiceSync && res.invoiceSync.action !== 'NOOP'
          ? ` ${res.invoiceSync.reason}`
          : '';
      showToast(`Material "${trimmedItem}" updated!${syncNote}`);
      setEditMaterialError(null);
      setMaterialToEdit(null);
      await fetchAllProfileData();
    } catch (err: any) {
      const msg = err?.message || 'Failed to update material log.';
      setEditMaterialError(msg);
      showToast(msg, 'error');
    } finally {
      setIsUpdatingMaterial(false);
    }
  };

  // Action 9: Delete Material Log + Auto-Sync / Cleanup Linked INV-MAT Invoice
  const handleDeleteMaterial = async () => {
    if (!canEditDeleteLedger || !materialToDelete?.id) return;
    setDeleteMaterialError(null);
    setIsDeletingMaterial(true);
    try {
      const targetId = materialToDelete.id;
      const itemLabel = materialToDelete.item_name;
      const res = await deleteInventoryLogApi(targetId);
      setInventoryLogs((prev) => prev.filter((row) => row.id !== targetId));
      const syncNote =
        res.invoiceSync && res.invoiceSync.action !== 'NOOP'
          ? ` ${res.invoiceSync.reason}`
          : '';
      showToast(`Material "${itemLabel}" deleted.${syncNote}`);
      setDeleteMaterialError(null);
      setMaterialToDelete(null);
      await fetchAllProfileData();
    } catch (err: any) {
      const msg = err?.message || 'Failed to delete material log.';
      setDeleteMaterialError(msg);
      showToast(msg, 'error');
    } finally {
      setIsDeletingMaterial(false);
    }
  };

  // Action 10: Open Edit Invoice Modal (Tab 2)
  const handleOpenEditInvoice = (inv: SupabaseInvoice) => {
    if (!canEditDeleteLedger) {
      showToast('Permission required: Edit & Delete Invoice is disabled for your account.', 'error');
      return;
    }
    setEditInvoiceError(null);
    setEditInvoiceWalletStatus(null);
    setInvoiceToEdit(inv);
    setEditInvoiceForm({
      amount: Number(inv.amount) || 0,
      dueDate: inv.due_date ? String(inv.due_date).slice(0, 10) : new Date().toISOString().slice(0, 10),
      paymentDate: getInvoicePaymentDateKey(inv) || getTodayPktDateKey(),
      status: ((inv.status || 'DUE').toUpperCase() as 'DUE' | 'PARTIAL' | 'PAID' | 'OVERDUE'),
      assignedAgentId: inv.assigned_agent_id || '',
      notes: inv.notes || '',
    });
  };

  // Action 11: Save Edited Invoice + Refresh KPI Cards (With Automatic Rollback on Revert)
  const handleUpdateInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditDeleteLedger || !invoiceToEdit) return;
    setEditInvoiceError(null);

    const amountNum = Number(editInvoiceForm.amount);
    if (!Number.isFinite(amountNum) || amountNum < 0) {
      setEditInvoiceError('Amount must be 0 or greater.');
      return;
    }

    const origStatusUpper = String(invoiceToEdit.status || '').toUpperCase();
    const wasPaid = origStatusUpper === 'PAID';
    const wasPaidOrPartial = origStatusUpper === 'PAID' || origStatusUpper === 'PARTIAL';
    const becomingPaid = editInvoiceForm.status === 'PAID' && !wasPaid;
    const isRevertingToDueOrOverdue =
      wasPaidOrPartial &&
      (editInvoiceForm.status === 'DUE' || editInvoiceForm.status === 'OVERDUE');

    if (becomingPaid && editInvoiceWalletStatus?.blocked) {
      const msg =
        editInvoiceWalletStatus.error || 'Insufficient Dealer Wallet Balance. Renewal blocked.';
      setEditInvoiceError(msg);
      showToast(msg, 'error');
      return;
    }

    setIsUpdatingInvoice(true);
    try {
      const cleanEditPayYmd = isValidYmdDate(editInvoiceForm.paymentDate)
        ? editInvoiceForm.paymentDate.trim()
        : getInvoicePaymentDateKey(invoiceToEdit) || getTodayPktDateKey();
      let restoreNote = '';
      let paidDueYmd: string | null = null;
      let capturedPrevExpiryYmd: string | null =
        extractYmdString(user?.expiry_date || (user as any)?.next_billing_date || undefined) || null;
      let capturedPrevStatus: string | null = user
        ? String(
            user.account_status ||
              (user.is_suspended || user.billing_status === 'SUSPENDED_EXPIRED'
                ? 'EXPIRED'
                : 'ACTIVE')
          )
            .trim()
            .toUpperCase()
        : null;

      if (becomingPaid) {
        const restoreRes = await restoreSubscriberOnInvoicePaid(cleanUsername, {
          triggeredBy: 'ADMIN',
          performedBy: getStoredUser()?.fullName || getStoredUser()?.username || 'Subscriber 360 Desk',
          notes: `Invoice #${invoiceToEdit.invoice_no} marked PAID via Subscriber 360 Edit`,
          activeRouter,
          invoiceId: invoiceToEdit.id,
          invoiceNo: invoiceToEdit.invoice_no,
          invoiceDueDate: editInvoiceForm.dueDate || invoiceToEdit.due_date || null,
          paymentDate: cleanEditPayYmd,
          amountPaid: amountNum,
        });
        if (restoreRes.insufficientWalletFunds || (!restoreRes.success && restoreRes.error)) {
          throw new Error(restoreRes.error || 'Insufficient Dealer Wallet Balance. Renewal blocked.');
        }
        if (restoreRes.previousExpiryDate) capturedPrevExpiryYmd = restoreRes.previousExpiryDate;
        if (restoreRes.previousStatus) capturedPrevStatus = restoreRes.previousStatus;
        paidDueYmd =
          restoreRes.newExpiryIso ||
          computeExactCalendarMonthRechargeExpiry({
            invoiceDueDateRaw: editInvoiceForm.dueDate || invoiceToEdit.due_date || null,
            currentExpiryRaw: user?.expiry_date || (user as any)?.next_billing_date || null,
            referenceDate: cleanEditPayYmd,
            installationDate: user?.installation_date || null,
            anchorDay: computeBillingAnchorDay(user || {}),
            months: 1,
          }).expiryYmd;
        if (restoreRes.validitySummary) {
          restoreNote = ` ${restoreRes.validitySummary}.`;
        } else if (restoreRes.restoredProfile) {
          restoreNote = ` Restored MikroTik profile "${restoreRes.restoredProfile}".`;
        }
      }

      const selectedAgent = portalAgents.find((a) => a.id === editInvoiceForm.assignedAgentId);
      const nextPaidAmount =
        editInvoiceForm.status === 'PAID'
          ? amountNum
          : editInvoiceForm.status === 'DUE' || editInvoiceForm.status === 'OVERDUE'
          ? 0
          : Math.min(amountNum, Number(invoiceToEdit.paid_amount) || 0);

      const isSettledOrPartial =
        editInvoiceForm.status === 'PAID' || editInvoiceForm.status === 'PARTIAL';
      const effectiveDueDate = paidDueYmd || editInvoiceForm.dueDate;

      const res = await updateInvoiceApi(invoiceToEdit.id, {
        amount: amountNum,
        due_date: effectiveDueDate,
        ...(paidDueYmd ? { next_due_date: paidDueYmd } : {}),
        ...(becomingPaid
          ? {
              previous_expiry_date: capturedPrevExpiryYmd,
              previous_status: capturedPrevStatus,
            }
          : {}),
        ...(isRevertingToDueOrOverdue
          ? {
              previous_expiry_date: null,
              previous_status: null,
              next_due_date: null,
              shifted_to_next_month: false,
            }
          : {}),
        status: editInvoiceForm.status,
        assigned_agent_id: editInvoiceForm.assignedAgentId || null,
        assigned_agent_name: selectedAgent ? selectedAgent.full_name : null,
        assigned_agent: selectedAgent ? selectedAgent.full_name : null,
        notes: editInvoiceForm.notes.trim() || null,
        paid_amount: nextPaidAmount,
        payment_date: isSettledOrPartial ? cleanEditPayYmd : null,
        paid_at: isSettledOrPartial ? pktYmdToIsoTimestamp(cleanEditPayYmd) : null,
      });

      const rollback = res.rollback;
      if (isRevertingToDueOrOverdue) {
        setTransactions((prev) => prev.filter((tx) => tx.invoice_id !== invoiceToEdit.id));
      }

      if (res.data) {
        setInvoices((prev) =>
          prev.map((row) => (row.id === invoiceToEdit.id ? { ...row, ...res.data } : row))
        );
      }
      if (paidDueYmd) {
        setUser((prev) =>
          prev
            ? {
                ...prev,
                expiry_date: `${paidDueYmd}T14:00:00+05:00`,
                next_billing_date: paidDueYmd,
                billing_anchor_day: resolveInstallationAnchorDay({
                  installationDate: prev.installation_date,
                  billingAnchorDay: prev.billing_anchor_day,
                  createdAt: prev.created_at,
                  expiryDate: paidDueYmd,
                }),
                account_status: 'ACTIVE',
                billing_status: 'ACTIVE',
                is_suspended: false,
              }
            : prev
        );
      } else if (isRevertingToDueOrOverdue && rollback?.rolledBack) {
        const isExpiredAfterRollback =
          rollback.restoredStatus === 'EXPIRED' || rollback.restoredStatus === 'SUSPENDED';
        setUser((prev) =>
          prev
            ? {
                ...prev,
                expiry_date: rollback.restoredExpiryYmd
                  ? `${rollback.restoredExpiryYmd}T14:00:00+05:00`
                  : null,
                next_billing_date: rollback.restoredExpiryYmd || null,
                billing_anchor_day: resolveInstallationAnchorDay({
                  installationDate: prev.installation_date,
                  billingAnchorDay: prev.billing_anchor_day,
                  createdAt: prev.created_at,
                  expiryDate: rollback.restoredExpiryYmd || undefined,
                }),
                account_status: (isExpiredAfterRollback
                  ? rollback.restoredStatus === 'SUSPENDED'
                    ? 'SUSPENDED'
                    : 'EXPIRED'
                  : 'ACTIVE') as SupabasePortalUser['account_status'],
                billing_status: isExpiredAfterRollback ? 'SUSPENDED_EXPIRED' : 'ACTIVE',
                is_suspended: isExpiredAfterRollback,
              }
            : prev
        );
      }

      if (isRevertingToDueOrOverdue && rollback?.rolledBack) {
        showToast(
          rollback.restoredExpiryYmd
            ? `Invoice #${invoiceToEdit.invoice_no} reverted to ${editInvoiceForm.status} & subscriber validity rolled back to ${rollback.restoredExpiryYmd} (${rollback.restoredStatus || 're-evaluated'})`
            : `Invoice #${invoiceToEdit.invoice_no} reverted to ${editInvoiceForm.status} & subscriber status rolled back to ${rollback.restoredStatus || 'EXPIRED'}`
        );
      } else {
        showToast(`Invoice #${invoiceToEdit.invoice_no} updated!${restoreNote}`);
      }
      setEditInvoiceError(null);
      setInvoiceToEdit(null);
      await fetchAllProfileData();
    } catch (err: any) {
      const msg = err?.message || 'Failed to update invoice.';
      setEditInvoiceError(msg);
      showToast(msg, 'error');
    } finally {
      setIsUpdatingInvoice(false);
    }
  };

  // Action 12: Open Delete Invoice Confirmation Modal (Tab 2)
  const handleOpenDeleteInvoice = (inv: SupabaseInvoice) => {
    if (!canEditDeleteLedger) {
      showToast('Permission required: Edit & Delete Invoice is disabled for your account.', 'error');
      return;
    }
    setDeleteInvoiceError(null);
    const linkedTxCount = transactions.filter((t) => t.invoice_id === inv.id).length;
    const invStatusUpper = String(inv.status || '').toUpperCase();
    setDeleteLinkedPayments(linkedTxCount > 0 || invStatusUpper === 'PAID' || invStatusUpper === 'PARTIAL');
    setInvoiceToDelete(inv);
  };

  // Action 13: Confirm Delete Invoice (+ Automatic Validity Rollback & Linked Payment Cleanup)
  const handleDeleteInvoice = async () => {
    if (!canEditDeleteLedger || !invoiceToDelete) return;
    setDeleteInvoiceError(null);
    setIsDeletingInvoice(true);
    try {
      const targetId = invoiceToDelete.id;
      const invNo = invoiceToDelete.invoice_no;
      const invStatusUpper = String(invoiceToDelete.status || '').toUpperCase();
      const effectiveDeletePayments =
        deleteLinkedPayments || invStatusUpper === 'PAID' || invStatusUpper === 'PARTIAL';

      const res = await deleteInvoiceApi(targetId, {
        deleteLinkedPayments: effectiveDeletePayments,
      });
      setInvoices((prev) => prev.filter((row) => row.id !== targetId));
      if (effectiveDeletePayments || (res.deletedPaymentsCount && res.deletedPaymentsCount > 0)) {
        setTransactions((prev) => prev.filter((tx) => tx.invoice_id !== targetId));
      }

      const rollback = res.rollback;
      if (rollback?.rolledBack) {
        const isExpiredAfterRollback =
          rollback.restoredStatus === 'EXPIRED' || rollback.restoredStatus === 'SUSPENDED';
        setUser((prev) =>
          prev
            ? {
                ...prev,
                expiry_date: rollback.restoredExpiryYmd
                  ? `${rollback.restoredExpiryYmd}T14:00:00+05:00`
                  : null,
                next_billing_date: rollback.restoredExpiryYmd || null,
                billing_anchor_day: resolveInstallationAnchorDay({
                  installationDate: prev.installation_date,
                  billingAnchorDay: prev.billing_anchor_day,
                  createdAt: prev.created_at,
                  expiryDate: rollback.restoredExpiryYmd || undefined,
                }),
                account_status: (isExpiredAfterRollback
                  ? rollback.restoredStatus === 'SUSPENDED'
                    ? 'SUSPENDED'
                    : 'EXPIRED'
                  : 'ACTIVE') as SupabasePortalUser['account_status'],
                billing_status: isExpiredAfterRollback ? 'SUSPENDED_EXPIRED' : 'ACTIVE',
                is_suspended: isExpiredAfterRollback,
              }
            : prev
        );
      }

      const txNote =
        res.deletedPaymentsCount && res.deletedPaymentsCount > 0
          ? ` Removed ${res.deletedPaymentsCount} linked payment receipt(s).`
          : '';
      if (rollback?.rolledBack) {
        showToast(
          rollback.restoredExpiryYmd
            ? `Invoice deleted & subscriber validity rolled back to ${rollback.restoredExpiryYmd}.${txNote}`
            : `Invoice #${invNo} deleted & subscriber status rolled back to ${rollback.restoredStatus || 'EXPIRED'}.${txNote}`
        );
      } else {
        showToast(`Invoice #${invNo} deleted.${txNote}`);
      }
      setDeleteInvoiceError(null);
      setInvoiceToDelete(null);
      await fetchAllProfileData();
    } catch (err: any) {
      const msg = err?.message || 'Failed to delete invoice.';
      setDeleteInvoiceError(msg);
      showToast(msg, 'error');
    } finally {
      setIsDeletingInvoice(false);
    }
  };

  // Action 14: Open Edit Payment Transaction Modal (Tab 2)
  const handleOpenEditTx = (tx: SupabasePaymentTransaction) => {
    if (!canEditDeleteLedger) {
      showToast('Permission required: Edit & Delete Invoice / Payment is disabled for your account.', 'error');
      return;
    }
    setEditTxError(null);
    setTxToEdit(tx);
    const txDateYmd =
      toPktDateKey(tx.payment_date || tx.created_at) || getTodayPktDateKey();
    const curUserExpYmd =
      extractYmdString(user?.expiry_date || (user as any)?.next_billing_date || undefined) ||
      getTodayPktDateKey();
    setEditTxForm({
      amountPaid: Number(tx.amount_paid) || 0,
      paymentMode: tx.payment_mode || tx.payment_method || 'Cash Handover',
      paymentDate: txDateYmd,
      collectedById: tx.collected_by_id || '',
      collectedByName: tx.collected_by_name || 'NOC Billing',
      notes: tx.notes || '',
      adjustExpiry: false,
      expiryDate: curUserExpYmd,
    });
  };

  // Action 15: Save Edited Payment Transaction (+ Recalculate Invoice & Optional Expiry Update)
  const handleUpdateTx = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEditDeleteLedger || !txToEdit?.id) return;
    setEditTxError(null);

    const amtNum = Number(editTxForm.amountPaid);
    if (!Number.isFinite(amtNum) || amtNum <= 0) {
      setEditTxError('Amount paid must be greater than 0.');
      return;
    }
    if (!isValidYmdDate(editTxForm.paymentDate)) {
      setEditTxError('Please choose a valid Receipt Date (YYYY-MM-DD).');
      return;
    }
    if (editTxForm.adjustExpiry && !isValidYmdDate(editTxForm.expiryDate)) {
      setEditTxError('Please choose a valid Subscriber Expiry Date (YYYY-MM-DD).');
      return;
    }

    setIsUpdatingTx(true);
    try {
      const selectedAgent = portalAgents.find((a) => a.id === editTxForm.collectedById);
      const resolvedCollectorName = selectedAgent
        ? selectedAgent.full_name
        : editTxForm.collectedByName.trim() || 'NOC Billing';

      const res = await updatePaymentTransactionViaApi({
        txId: txToEdit.id,
        amountPaid: amtNum,
        paymentMode: editTxForm.paymentMode,
        paymentDateYmd: editTxForm.paymentDate.trim(),
        collectedById: editTxForm.collectedById || null,
        collectedByName: resolvedCollectorName,
        notes: editTxForm.notes.trim(),
        ...(editTxForm.adjustExpiry ? { expiryDateYmd: editTxForm.expiryDate.trim() } : {}),
      });

      const rbNote =
        res.rollback?.restoredExpiryYmd
          ? ` Subscriber expiry adjusted to ${res.rollback.restoredExpiryYmd}.`
          : '';
      showToast(`Payment receipt updated (${formatCurrency(amtNum)}).${rbNote}`);
      setEditTxError(null);
      setTxToEdit(null);
      await fetchAllProfileData();
    } catch (err: any) {
      const msg = err?.message || 'Failed to update payment transaction.';
      setEditTxError(msg);
      showToast(msg, 'error');
    } finally {
      setIsUpdatingTx(false);
    }
  };

  // Action 16: Open Delete Payment Transaction Modal (Tab 2)
  const handleOpenDeleteTx = (tx: SupabasePaymentTransaction) => {
    if (!canEditDeleteLedger) {
      showToast('Permission required: Edit & Delete Invoice / Payment is disabled for your account.', 'error');
      return;
    }
    setDeleteTxError(null);
    setTxToDelete(tx);
  };

  // Action 17: Confirm Delete Payment Transaction (+ Recalculate Invoice & Roll Back Expiry)
  const handleDeleteTx = async () => {
    if (!canEditDeleteLedger || !txToDelete?.id) return;
    setDeleteTxError(null);
    setIsDeletingTx(true);
    try {
      const targetId = txToDelete.id;
      const amt = Number(txToDelete.amount_paid) || 0;
      const res = await deletePaymentTransactionViaApi(targetId);
      setTransactions((prev) => prev.filter((row) => row.id !== targetId));

      if (res.rollback?.rolledBack && res.rollback.restoredExpiryYmd) {
        const isExp =
          res.rollback.restoredStatus === 'EXPIRED' ||
          res.rollback.restoredStatus === 'SUSPENDED';
        setUser((prev) =>
          prev
            ? {
                ...prev,
                expiry_date: `${res.rollback!.restoredExpiryYmd}T14:00:00+05:00`,
                next_billing_date: res.rollback!.restoredExpiryYmd || null,
                account_status: (isExp
                  ? res.rollback!.restoredStatus === 'SUSPENDED'
                    ? 'SUSPENDED'
                    : 'EXPIRED'
                  : 'ACTIVE') as SupabasePortalUser['account_status'],
                billing_status: isExp ? 'SUSPENDED_EXPIRED' : 'ACTIVE',
                is_suspended: isExp,
              }
            : prev
        );
      }

      const rbNote =
        res.rollback?.rolledBack && res.rollback.restoredExpiryYmd
          ? ` Expiry rolled back to ${res.rollback.restoredExpiryYmd}.`
          : '';
      showToast(`Deleted receipt of ${formatCurrency(amt)}.${rbNote}`);
      setDeleteTxError(null);
      setTxToDelete(null);
      await fetchAllProfileData();
    } catch (err: any) {
      const msg = err?.message || 'Failed to delete payment transaction.';
      setDeleteTxError(msg);
      showToast(msg, 'error');
    } finally {
      setIsDeletingTx(false);
    }
  };

  const isMikrotikDisabled =
    mikrotikSecret?.disabled === 'true' || mikrotikSecret?.disabled === true;
  const accountStatus =
    user?.account_status || (isMikrotikDisabled ? 'SUSPENDED' : 'ACTIVE');
  const effectivePackage =
    liveSecretProfile || mikrotikSecret?.profile || user?.package_speed || 'Standard Plan';
  const effectivePassword = user?.password || mikrotikSecret?.password || '';
  const isOnline = Boolean(activeSession);

  if (isAccessDenied) {
    return (
      <div className="space-y-4 animate-fade-in font-sans pb-12">
        <button
          type="button"
          onClick={onBack}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-700/80 rounded-xl text-xs font-bold transition cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5 text-cyan-400" />
          <span>← Back to User Directory</span>
        </button>
        <div className="bg-slate-900 border border-rose-800/70 rounded-2xl p-8 text-center space-y-2.5 max-w-xl mx-auto">
          <AlertTriangle className="w-10 h-10 text-rose-400 mx-auto" />
          <h2 className="text-lg font-bold text-white">Subscriber Outside Reseller Scope</h2>
          <p className="text-xs text-slate-400 leading-relaxed">
            Account <span className="font-mono text-rose-300">@{cleanUsername}</span> does not belong to your Dealer or Sub-Dealer hierarchy. Access is restricted by multi-tier reseller isolation.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5 animate-fade-in font-sans pb-12">
      {/* 1. TOP BREADCRUMB & HEADER */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-3 border-b border-slate-800">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-700/80 rounded-xl text-xs font-bold transition cursor-pointer shadow-sm active:scale-95"
          >
            <ArrowLeft className="w-3.5 h-3.5 text-cyan-400" />
            <span>← Back to User Directory</span>
          </button>

          <div className="flex items-center gap-2 text-xs text-slate-500 font-mono">
            <span>/</span>
            <span>Subscribers</span>
            <span>/</span>
            <span className="text-cyan-400 font-bold">@{cleanUsername}</span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-mono font-bold bg-slate-900 border border-slate-800 text-slate-300">
            <Radio className="w-3.5 h-3.5 text-cyan-400 animate-pulse" />
            <span>Youth Net 360° Profile</span>
          </span>

          <button
            type="button"
            onClick={fetchAllProfileData}
            disabled={isLoading}
            className="p-2 bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded-xl text-slate-300 hover:text-white transition cursor-pointer"
            title="Refresh All 360° Data"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin text-cyan-400' : ''}`} />
          </button>
        </div>
      </div>

      {/* Toast Banner */}
      {toastMessage && (
        <div
          className={`p-3.5 rounded-xl border text-xs font-mono flex items-center justify-between shadow-lg ${
            toastMessage.type === 'error'
              ? 'bg-rose-950/90 border-rose-800 text-rose-300'
              : 'bg-emerald-950/90 border-emerald-800 text-emerald-300'
          }`}
        >
          <div className="flex items-center gap-2">
            {toastMessage.type === 'error' ? (
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            )}
            <span>{toastMessage.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setToastMessage(null)}
            className="text-slate-400 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 2. MAIN 360 TOP SECTION: LEFT IDENTITY PANEL + TOP RIGHT METRICS */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* LEFT IDENTITY PANEL (5 Columns) */}
        <div className="lg:col-span-5 bg-[#111A2E] border border-slate-800 rounded-2xl p-5 space-y-4 shadow-xl">
          {/* Header & Avatar */}
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3.5">
              <div className="relative">
                <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-cyan-600 to-indigo-700 flex items-center justify-center font-bold text-xl text-white shadow-lg shadow-cyan-950/40">
                  {(user?.full_name || mikrotikSecret?.comment || cleanUsername || 'YN').slice(0, 2).toUpperCase()}
                </div>
                <span
                  className={`absolute -bottom-1 -right-1 w-4 h-4 rounded-full border-2 border-[#111A2E] flex items-center justify-center ${
                    isOnline ? 'bg-emerald-400' : 'bg-slate-600'
                  }`}
                  title={isOnline ? 'Active Online Session' : 'Offline'}
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${isOnline ? 'bg-white animate-ping' : 'bg-slate-400'}`} />
                </span>
              </div>

              <div>
                <h2 className="text-lg font-bold text-white tracking-tight flex items-center gap-2">
                  <span>{user?.full_name || mikrotikSecret?.comment || mikrotikSecret?.name || cleanUsername || 'Subscriber Account'}</span>
                </h2>
                <div className="flex items-center gap-2 mt-0.5">
                  <span className="text-cyan-400 font-mono font-bold text-xs">@{cleanUsername}</span>
                  <button
                    onClick={() => copyToClipboard(cleanUsername, 'Username')}
                    className="text-slate-500 hover:text-slate-300 transition"
                    title="Copy Username"
                  >
                    {copiedField === 'Username' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  </button>
                </div>
              </div>
            </div>

            {/* Status Badges: Account Status & MikroTik Live Status */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`px-2.5 py-1 rounded-full text-xs font-mono font-bold uppercase tracking-wider inline-flex items-center gap-1.5 border ${
                  accountStatus === 'ACTIVE'
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                    : accountStatus === 'SUSPENDED'
                    ? 'bg-rose-950 text-rose-300 border-rose-800'
                    : 'bg-amber-950 text-amber-300 border-amber-800'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    accountStatus === 'ACTIVE' ? 'bg-emerald-400' : accountStatus === 'SUSPENDED' ? 'bg-rose-400' : 'bg-amber-400'
                  }`}
                />
                <span>{accountStatus}</span>
              </span>

              {/* MikroTik Live Connection Status */}
              <span
                className={`px-2.5 py-1 rounded-full text-xs font-mono font-bold uppercase tracking-wider inline-flex items-center gap-1.5 border ${
                  activeSession
                    ? 'bg-emerald-950/80 text-emerald-300 border-emerald-700/80'
                    : 'bg-rose-950/80 text-rose-300 border-rose-800/80'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    activeSession ? 'bg-emerald-400 animate-pulse' : 'bg-rose-500'
                  }`}
                />
                <span>{activeSession ? 'ONLINE' : 'OFFLINE'}</span>
              </span>
            </div>
          </div>

          {/* NET BALANCE CARD */}
          <div
            className={`p-3.5 rounded-xl border flex items-center justify-between ${
              netBalance > 0
                ? 'bg-rose-950/40 border-rose-800/80'
                : 'bg-emerald-950/30 border-emerald-800/70'
            }`}
          >
            <div>
              <span className="text-[11px] font-mono text-slate-400 uppercase tracking-wider block">
                Net Balance / Arrears
              </span>
              <div
                className={`text-xl font-bold font-mono mt-0.5 ${
                  netBalance > 0 ? 'text-rose-400' : 'text-emerald-400'
                }`}
              >
                {formatCurrency(netBalance)}
              </div>
              <span className="text-[10px] text-slate-500">
                Invoiced: {formatCurrency(totalInvoiced)} • Paid: {formatCurrency(totalPaid)}
              </span>
            </div>

            {netBalance > 0 ? (
              <span className="px-2 py-1 rounded bg-rose-900/60 text-rose-300 text-[11px] font-bold font-mono border border-rose-700/60">
                Dues Pending
              </span>
            ) : (
              <span className="px-2 py-1 rounded bg-emerald-900/60 text-emerald-300 text-[11px] font-bold font-mono border border-emerald-700/60 flex items-center gap-1">
                <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                <span>Settled</span>
              </span>
            )}
          </div>

          {/* DETAILS METADATA LIST */}
          <div className="bg-slate-900/90 rounded-xl p-3.5 border border-slate-800 space-y-2.5 text-xs font-mono">
            <div className="flex justify-between items-center">
              <span className="text-slate-400 font-sans">CNIC:</span>
              <span className="text-white font-bold">
                {perms.view_passwords
                  ? user?.cnic || 'N/A'
                  : user?.cnic
                  ? maskSensitiveCnic(user.cnic)
                  : 'N/A'}
              </span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-slate-400 font-sans">Phone / WhatsApp:</span>
              <div className="flex items-center gap-2">
                <span className="text-white font-bold">{user?.phone || 'N/A'}</span>
                {user?.phone && (
                  <a
                    href={buildWhatsAppUrl(user.phone, '')}
                    target="_blank"
                    rel="noopener noreferrer external"
                    className="p-1 rounded bg-emerald-950 text-emerald-400 hover:text-white transition"
                    title="Open WhatsApp"
                  >
                    <Send className="w-3 h-3" />
                  </a>
                )}
              </div>
            </div>
            <div className="flex justify-between items-start">
              <span className="text-slate-400 font-sans">Installation Address:</span>
              <span className="text-white text-right max-w-[240px] font-sans text-xs">
                {user?.address || user?.area || 'N/A'}
              </span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-slate-400 font-sans">Coverage Area:</span>
              <span className="text-cyan-400 font-bold">{user?.area || 'N/A'}</span>
            </div>
            {owningDealerLabel && (
              <div className="flex justify-between items-center">
                <span className="text-slate-400 font-sans">Assigned Reseller:</span>
                <span className="text-indigo-300 font-bold">{owningDealerLabel}</span>
              </div>
            )}
            <div className="flex justify-between items-center">
              <span className="text-slate-400 font-sans">Installation Date:</span>
              <span className="text-slate-300">
                {extractYmdString(user?.installation_date || user?.created_at) || 'N/A'}
              </span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-slate-400 font-sans">Monthly Billing Cycle:</span>
              <span className="text-cyan-400 font-bold text-right">
                {(() => {
                  const cycle = resolveSubscriberBillingCycle(user || {});
                  const anchorOrd = formatOrdinalDay(cycle.cycleDay);
                  const cycleTag =
                    cycle.mode === 'rolling_31'
                      ? `Install Anchor (${anchorOrd} · +1M)`
                      : `Fixed ${anchorOrd}`;
                  const nextDue =
                    extractYmdString(user?.expiry_date || user?.next_billing_date) ||
                    resolveInvoiceDueDateFromInstallation({
                      installationDate: user?.installation_date,
                      billingAnchorDay: user?.billing_anchor_day,
                      createdAt: user?.created_at,
                      referenceDate: getTodayPktDateKey(),
                    });
                  return `${cycleTag} • Valid/Due: ${nextDue}`;
                })()}
              </span>
            </div>

            {/* Password Toggle Row */}
            <div className="pt-2 border-t border-slate-800 flex justify-between items-center">
              <span className="text-slate-400 font-sans">Portal &amp; PPPoE Pass:</span>
              <div className="flex items-center gap-2">
                {perms.view_passwords ? (
                  <>
                    <span className="text-white font-bold tracking-wider">
                      {showPassword ? effectivePassword || '••••••' : '••••••••'}
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="text-slate-400 hover:text-white cursor-pointer"
                      title={showPassword ? 'Hide Password' : 'Show Password'}
                    >
                      {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => copyToClipboard(effectivePassword, 'Password')}
                      className="text-slate-400 hover:text-white cursor-pointer"
                      title="Copy Password"
                    >
                      {copiedField === 'Password' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                    </button>
                  </>
                ) : (
                  <span
                    className="text-slate-500 font-bold tracking-wider"
                    title="Reveal Subscriber PPPoE Passwords & CNIC permission is disabled"
                  >
                    ••••••••
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* MANUAL ACTIVATE / RECHARGE WITH CUSTOM EXPIRY DATE & UPGRADE/DOWNGRADE PLAN */}
          <div className="space-y-2">
            {perms.collect_fee && (
              <button
                type="button"
                onClick={openManualRechargeModal}
                disabled={isManualRecharging}
                className="w-full px-3 py-2.5 rounded-xl bg-emerald-600/90 hover:bg-emerald-500 text-slate-950 font-bold text-xs transition flex items-center justify-center gap-2 cursor-pointer shadow-md shadow-emerald-950/40 active:scale-[0.99] disabled:opacity-50"
                title="Open Manual Activate / Recharge dialog to set custom expiry date, switch MikroTik from Expiry Pool to active monthly package & dispatch WhatsApp receipt"
              >
                <Zap className={`w-3.5 h-3.5 ${isManualRecharging ? 'animate-spin' : ''}`} />
                <span>
                  {isManualRecharging
                    ? 'Activating & Updating Expiry...'
                    : 'Manual Activate / Recharge (Custom Expiry)'}
                </span>
              </button>
            )}

            {(perms.collect_fee || perms.edit_delete_invoice || isAdminSession) && (
              <button
                type="button"
                onClick={() => setIsChangePlanModalOpen(true)}
                className="w-full px-3 py-2.5 rounded-xl bg-indigo-600/90 hover:bg-indigo-500 text-white font-bold text-xs transition flex items-center justify-center gap-2 cursor-pointer shadow-md shadow-indigo-950/40 active:scale-[0.99]"
                title="Upgrade or Downgrade PPPoE plan mid-cycle with live MikroTik switching & automatic pro-rata calculation"
              >
                <Sliders className="w-3.5 h-3.5" />
                <span>Upgrade / Downgrade Plan</span>
              </button>
            )}
          </div>

          {/* SYNC / PUSH DB-ONLY OR EXISTING SUBSCRIBER DIRECTLY TO MIKROTIK /ppp/secret */}
          <button
            type="button"
            onClick={async () => {
              if (!activeRouter) {
                showToast('No active MikroTik NAS router configured.', 'error');
                return;
              }
              setIsPushingToMikrotik(true);
              try {
                const expiryPoolProfile = await fetchConfiguredExpiryProfileName();
                const storedPaidPkg = String(
                  (user as any)?.assigned_package_profile ||
                    user?.original_package_profile ||
                    user?.package_name ||
                    user?.package_profile_name ||
                    user?.package_speed ||
                    editForm.packageSpeed ||
                    ''
                ).trim();
                const isAccountActive =
                  String(user?.account_status || '').toUpperCase() === 'ACTIVE' &&
                  String((user as any)?.billing_status || '').toUpperCase() !== 'PENDING_RECHARGE' &&
                  !user?.is_suspended;
                const routerTargetProfile =
                  isAccountActive && storedPaidPkg && !isExpiryOrBlockedProfile(storedPaidPkg)
                    ? storedPaidPkg
                    : expiryPoolProfile;
                const humanComment = [
                  user?.full_name || cleanUsername,
                  user?.phone || '',
                  user?.area || '',
                ]
                  .filter(Boolean)
                  .join(' | ');
                const fullComment =
                  storedPaidPkg && !isExpiryOrBlockedProfile(storedPaidPkg)
                    ? upsertOrigPkgComment(humanComment, storedPaidPkg)
                    : humanComment;
                const pushPassword = String(
                  user?.password || mikrotikSecret?.password || 'fiber1234'
                ).trim();

                // Check if secret already exists on MikroTik
                const checkRes = await safeMikrotikFetch(
                  `/api/mikrotik/ppp/secret?name=${encodeURIComponent(cleanUsername)}`,
                  {},
                  activeRouter
                );
                const existingArr = checkRes.ok ? await checkRes.json().catch(() => []) : [];
                const existingSecret = Array.isArray(existingArr)
                  ? existingArr.find(
                      (s: any) => String(s?.name || '').trim().toLowerCase() === cleanUsername.toLowerCase()
                    )
                  : null;

                if (existingSecret) {
                  const syncRes = await syncMikrotikSecretProfile(
                    cleanUsername,
                    routerTargetProfile,
                    { disabled: 'false', comment: fullComment, preloadedSecret: existingSecret },
                    activeRouter
                  );
                  if (!syncRes.ok) {
                    throw new Error('MikroTik failed to update existing PPPoE secret.');
                  }
                  showToast(
                    `Synced existing secret "@${cleanUsername}" on MikroTik (${activeRouter.name}) -> Profile: ${routerTargetProfile}.`,
                    'success'
                  );
                } else {
                  const addRes = await provisionPppoeSecretRest(activeRouter, {
                    name: cleanUsername,
                    password: pushPassword,
                    service: 'pppoe',
                    profile: routerTargetProfile,
                    comment: fullComment,
                  });
                  if (!addRes.success) {
                    throw new Error(addRes.error || 'MikroTik rejected PPPoE secret creation.');
                  }
                  showToast(
                    `Pushed new PPPoE secret "@${cleanUsername}" to MikroTik (${activeRouter.name}) -> Profile: ${routerTargetProfile}.`,
                    'success'
                  );
                }

                // Mark mikrotik_synced in Supabase if column exists
                try {
                  await supabase
                    .from('portal_users')
                    .update({ mikrotik_synced: true } as any)
                    .ilike('username', cleanUsername);
                } catch {}

                await fetchAllProfileData();
              } catch (pushErr: any) {
                showToast(
                  `MikroTik Push Failed for "@${cleanUsername}": ${pushErr?.message || 'Router error'}`,
                  'error'
                );
              } finally {
                setIsPushingToMikrotik(false);
              }
            }}
            disabled={isPushingToMikrotik}
            className={`w-full px-3 py-2 rounded-xl border font-bold text-xs transition flex items-center justify-center gap-2 cursor-pointer shadow-sm active:scale-[0.99] disabled:opacity-50 ${
              mikrotikSecret
                ? 'bg-indigo-950/70 hover:bg-indigo-900/80 text-indigo-200 border-indigo-700/70'
                : 'bg-amber-600/90 hover:bg-amber-500 text-slate-950 border-amber-400'
            }`}
            title="Create or update this subscriber's real PPPoE secret directly on the active MikroTik NAS router (/ppp/secret)"
          >
            <Server className={`w-3.5 h-3.5 ${isPushingToMikrotik ? 'animate-spin' : ''}`} />
            <span>
              {isPushingToMikrotik
                ? 'Pushing to MikroTik...'
                : mikrotikSecret
                ? `Sync / Push to MikroTik (${activeRouter?.name || 'NAS'})`
                : `Push DB-Only User to MikroTik (${activeRouter?.name || 'NAS'})`}
            </span>
          </button>

          {/* THREE ACTION BUTTONS */}
          <div className={`grid gap-2 pt-1 ${perms.view_passwords ? 'grid-cols-3' : 'grid-cols-2'}`}>
            <button
              type="button"
              onClick={() => setIsKickModalOpen(true)}
              className="px-2.5 py-2 rounded-xl bg-rose-950/80 hover:bg-rose-900 text-rose-300 border border-rose-800 text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer shadow-sm active:scale-95"
              title="Terminate live PPPoE session from MikroTik core"
            >
              <WifiOff className="w-3.5 h-3.5 text-rose-400" />
              <span>Kick Session</span>
            </button>

            {perms.view_passwords && (
              <button
                type="button"
                onClick={() => setIsPasswordModalOpen(true)}
                className="px-2.5 py-2 rounded-xl bg-amber-950/80 hover:bg-amber-900 text-amber-300 border border-amber-800 text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer shadow-sm active:scale-95"
                title="Update secret password in Supabase and MikroTik"
              >
                <Key className="w-3.5 h-3.5 text-amber-400" />
                <span>Passwd</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setIsEditUserModalOpen(true)}
              className="px-2.5 py-2 rounded-xl bg-cyan-950/80 hover:bg-cyan-900 text-cyan-300 border border-cyan-800 text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer shadow-sm active:scale-95"
              title="Modify subscriber profile and ONU hardware metadata"
            >
              <Edit className="w-3.5 h-3.5 text-cyan-400" />
              <span>Edit Profile</span>
            </button>
          </div>
        </div>

        {/* TOP RIGHT METRICS (Youth Net Card) (7 Columns) */}
        <div className="lg:col-span-7 bg-[#111A2E] border border-slate-800 rounded-2xl p-5 space-y-4 shadow-xl flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2">
                <Zap className="w-4 h-4 text-cyan-400" />
                <h3 className="text-sm font-bold text-white uppercase tracking-wider">
                  YOUTH NET CARRIER TELEMETRY &amp; QUOTA
                </h3>
              </div>

              {/* Package Speed Badge bound from MikroTik /ppp/secret & portal_users */}
              <div className="flex flex-wrap items-center justify-end gap-2">
                {(() => {
                  const schedPlan = readSubscriberScheduledPlan(user as any);
                  const credBal = readSubscriberCreditBalance(user as any);
                  return (
                    <>
                      {schedPlan && (
                        <span
                          className="px-2.5 py-1 rounded-xl bg-amber-950/80 text-amber-300 border border-amber-700/70 text-[11px] font-mono font-bold flex items-center gap-1"
                          title="Scheduled for automatic switch on next cycle renewal"
                        >
                          <Clock className="w-3 h-3" />
                          <span>Next: {schedPlan}</span>
                        </span>
                      )}
                      {credBal > 0 && (
                        <span
                          className="px-2.5 py-1 rounded-xl bg-emerald-950/80 text-emerald-300 border border-emerald-700/70 text-[11px] font-mono font-bold"
                          title="Carry-forward credit balance auto-applied to next invoice"
                        >
                          Credit: {formatCurrency(credBal, 0)}
                        </span>
                      )}
                    </>
                  );
                })()}
                <span className="px-3 py-1 rounded-xl bg-indigo-950 text-indigo-300 border border-indigo-800 text-xs font-mono font-bold flex items-center gap-1.5 shadow-sm">
                  <Activity className="w-3.5 h-3.5 text-indigo-400 animate-pulse" />
                  <span>{effectivePackage}</span>
                </span>
                <span className="text-slate-400 text-xs font-mono">
                  {formatCurrency(
                    Number((user as any)?.package_rate) > 0
                      ? Number((user as any).package_rate)
                      : user?.monthly_fee !== undefined &&
                          user?.monthly_fee !== null &&
                          Number(user.monthly_fee) > 0
                        ? Number(user.monthly_fee)
                        : resolvePackageRate(effectivePackage)
                  )}/mo
                </span>
              </div>
            </div>

            {/* DONUT USAGE CHART & REAL-TIME SPEED GAUGE GRID */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-4">
              {/* DONUT CHART (Data Usage) */}
              <div className="p-4 bg-slate-900 rounded-xl border border-slate-800 flex items-center gap-4">
                {/* SVG Circular Donut Chart */}
                <div className="relative w-28 h-28 shrink-0 flex items-center justify-center">
                  <svg className="w-full h-full transform -rotate-90" viewBox="0 0 100 100">
                    {/* Background Circle */}
                    <circle
                      cx="50"
                      cy="50"
                      r="40"
                      stroke="currentColor"
                      strokeWidth="10"
                      className="text-slate-800"
                      fill="transparent"
                    />
                    {/* Progress Circle */}
                    <circle
                      cx="50"
                      cy="50"
                      r="40"
                      stroke="currentColor"
                      strokeWidth="10"
                      className={usagePercentage > 85 ? 'text-rose-500' : 'text-cyan-400'}
                      fill="transparent"
                      strokeDasharray={2 * Math.PI * 40}
                      strokeDashoffset={2 * Math.PI * 40 * (1 - usagePercentage / 100)}
                      strokeLinecap="round"
                    />
                  </svg>
                  <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                    <span className="text-lg font-bold font-mono text-white leading-none">
                      {usagePercentage}%
                    </span>
                    <span className="text-[9px] text-slate-400 uppercase mt-0.5">Used</span>
                  </div>
                </div>

                <div className="space-y-1.5 text-xs font-mono flex-1">
                  <span className="text-slate-400 block font-sans text-[11px] font-semibold">
                    Monthly FUP Allowance
                  </span>
                  <div>
                    <span className="text-slate-400 text-[10px] block">Consumed:</span>
                    <span className="text-white font-bold">{consumedGb} GB</span>
                  </div>
                  <div>
                    <span className="text-slate-400 text-[10px] block">Remaining Quota:</span>
                    <span className="text-emerald-400 font-bold">{remainingGb} GB</span>
                  </div>
                  <div className="pt-1 border-t border-slate-800 text-[10px] text-slate-500">
                    Total: {packageTotalGb} GB / cycle
                  </div>
                </div>
              </div>

              {/* REAL-TIME LIVE SPEED GAUGE (Youth Net Poller) */}
              <div className="p-4 bg-slate-900 rounded-xl border border-slate-800 flex flex-col justify-between">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-sans font-bold text-slate-300 flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
                    <span>Real-Time Speed Gauge</span>
                  </span>
                  <span className="text-[10px] font-mono text-slate-500">
                    Live MikroTik API
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 my-2.5">
                  {/* Download Rx */}
                  <div className="p-2.5 bg-slate-950 rounded-lg border border-slate-800/80">
                    <span className="text-[10px] text-slate-400 font-mono block">RX DOWNLOAD</span>
                    <div className="text-lg font-bold font-mono text-cyan-400 mt-0.5">
                      {liveSpeed.rxMbps} <span className="text-xs text-slate-400 font-sans">Mbps</span>
                    </div>
                    {/* Visual Bar Meter */}
                    <div className="w-full bg-slate-800 h-1.5 rounded-full mt-1.5 overflow-hidden">
                      <div
                        className="bg-cyan-400 h-full rounded-full transition-all duration-500"
                        style={{ width: `${Math.min(100, (liveSpeed.rxMbps / (parseInt(effectivePackage || '50', 10) || 50)) * 100)}%` }}
                      />
                    </div>
                  </div>

                  {/* Upload Tx */}
                  <div className="p-2.5 bg-slate-950 rounded-lg border border-slate-800/80">
                    <span className="text-[10px] text-slate-400 font-mono block">TX UPLOAD</span>
                    <div className="text-lg font-bold font-mono text-purple-400 mt-0.5">
                      {liveSpeed.txMbps} <span className="text-xs text-slate-400 font-sans">Mbps</span>
                    </div>
                    {/* Visual Bar Meter */}
                    <div className="w-full bg-slate-800 h-1.5 rounded-full mt-1.5 overflow-hidden">
                      <div
                        className="bg-purple-400 h-full rounded-full transition-all duration-500"
                        style={{ width: `${Math.min(100, (liveSpeed.txMbps / ((parseInt(effectivePackage || '50', 10) || 50) * 0.3)) * 100)}%` }}
                      />
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between text-[10px] font-mono text-slate-500 pt-1 border-t border-slate-800/80">
                  <span>Polling: 3.5s cycle</span>
                  <span className="text-emerald-400">Low-Latency BNG Feed</span>
                </div>
              </div>
            </div>
          </div>

          {/* QUICK HARDWARE BADGES BAR */}
          <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-xs font-mono text-slate-400">
            <div className="flex items-center gap-1.5">
              <HardDrive className="w-3.5 h-3.5 text-cyan-400" />
              <span>ONU: <strong className="text-white">{user?.onu_device_model || 'Not Recorded'}</strong></span>
            </div>
            <div className="flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-indigo-400" />
              <span>MAC: <strong className="text-white">{user?.onu_mac || activeSession?.callerId || mikrotikSecret?.['last-caller-id'] || 'Not Recorded'}</strong></span>
            </div>
            <div className="flex items-center gap-1.5">
              <MapPin className="w-3.5 h-3.5 text-emerald-400" />
              <span>FAT: <strong className="text-white">{user?.fiber_box_location || gisFdbLocation || 'Not Assigned'}</strong></span>
            </div>
          </div>
        </div>
      </div>

      {/* 3. TABBED SECTIONS (Youth Net Layout) */}
      <div className="bg-[#111A2E] border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
        {/* TAB HEADERS */}
        <div className="flex items-center overflow-x-auto border-b border-slate-800 bg-slate-900/60 p-2 gap-1.5">
          <button
            type="button"
            onClick={() => setActiveTab('inventory')}
            className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap ${
              activeTab === 'inventory'
                ? 'bg-cyan-600 text-slate-950 shadow-md shadow-cyan-950/50'
                : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
            }`}
          >
            <HardDrive className="w-4 h-4" />
            <span>1. Service &amp; Hardware Inventory ({inventoryLogs.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('ledger')}
            className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap ${
              activeTab === 'ledger'
                ? 'bg-cyan-600 text-slate-950 shadow-md shadow-cyan-950/50'
                : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
            }`}
          >
            <Receipt className="w-4 h-4" />
            <span>2. Ledger &amp; Invoices ({invoices.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('connection')}
            className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap ${
              activeTab === 'connection'
                ? 'bg-cyan-600 text-slate-950 shadow-md shadow-cyan-950/50'
                : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
            }`}
          >
            <History className="w-4 h-4" />
            <span>3. Connection &amp; Live Logs ({sessionLogs.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('tickets')}
            className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap ${
              activeTab === 'tickets'
                ? 'bg-cyan-600 text-slate-950 shadow-md shadow-cyan-950/50'
                : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
            }`}
          >
            <MessageSquareWarning className="w-4 h-4" />
            <span>4. Complaints &amp; SLA ({tickets.length})</span>
          </button>
        </div>

        {/* TAB 1: SERVICE & HARDWARE INVENTORY */}
        {activeTab === 'inventory' && (
          <div className="p-5 space-y-5">
            {/* ONU & Physical Wire Specifications */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              <div className="p-3 bg-slate-900 rounded-xl border border-slate-800">
                <span className="text-[10px] text-slate-400 font-mono block">ONU DEVICE MODEL</span>
                <span className="font-bold text-white text-xs mt-1 block truncate">
                  {user?.onu_device_model || 'N/A'}
                </span>
              </div>
              <div className="p-3 bg-slate-900 rounded-xl border border-slate-800">
                <span className="text-[10px] text-slate-400 font-mono block">ONU MAC ADDRESS</span>
                <span className="font-bold text-cyan-400 font-mono text-xs mt-1 block truncate">
                  {user?.onu_mac || activeSession?.callerId || mikrotikSecret?.['last-caller-id'] || 'N/A'}
                </span>
              </div>
              <div className="p-3 bg-slate-900 rounded-xl border border-slate-800">
                <span className="text-[10px] text-slate-400 font-mono block">PON SERIAL NO</span>
                <span className="font-bold text-purple-400 font-mono text-xs mt-1 block truncate">
                  {user?.onu_pon_serial || 'N/A'}
                </span>
              </div>
              <div className="p-3 bg-slate-900 rounded-xl border border-slate-800">
                <span className="text-[10px] text-slate-400 font-mono block">DROP WIRE LENGTH</span>
                <span className="font-bold text-emerald-400 font-mono text-xs mt-1 block">
                  {user?.drop_wire_meters !== undefined && user?.drop_wire_meters !== null ? `${user.drop_wire_meters} meters` : 'N/A'}
                </span>
              </div>
              <div className="p-3 bg-slate-900 rounded-xl border border-slate-800">
                <span className="text-[10px] text-slate-400 font-mono block">FIBER BOX (FAT / DP)</span>
                <span className="font-bold text-amber-400 font-mono text-xs mt-1 block truncate">
                  {user?.fiber_box_location || gisFdbLocation || 'N/A'}
                </span>
              </div>
              <div className="p-3 bg-slate-900 rounded-xl border border-slate-800">
                <span className="text-[10px] text-slate-400 font-mono block">PATCH CORDS ISSUED</span>
                <span className="font-bold text-white font-mono text-xs mt-1 block">
                  {user?.patch_cord_qty !== undefined && user?.patch_cord_qty !== null ? `${user.patch_cord_qty} Units` : 'N/A'}
                </span>
              </div>
            </div>

            {/* Inventory Logs Header & Add Material Button */}
            <div className="flex items-center justify-between pt-2">
              <div>
                <h4 className="text-sm font-bold text-white flex items-center gap-2">
                  <Wrench className="w-4 h-4 text-cyan-400" />
                  <span>Maintenance Material &amp; Hardware Logs (`subscriber_inventory_logs`)</span>
                </h4>
                <p className="text-slate-400 text-xs mt-0.5">
                  Audit trail of FTTH physical drop cables, connectors, power adapters, and field technician materials.
                </p>
              </div>

              <button
                type="button"
                onClick={() => setIsAddMaterialModalOpen(true)}
                className="px-3.5 py-2 bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold rounded-xl text-xs transition flex items-center gap-1.5 shadow-md shadow-cyan-950/50 cursor-pointer active:scale-95"
              >
                <Plus className="w-3.5 h-3.5 stroke-[3]" />
                <span>+ Add Material / Wire Charge</span>
              </button>
            </div>

            {/* Inventory Table */}
            <div className="rounded-xl border border-slate-800 overflow-x-auto bg-slate-900/60">
              <table className="w-full text-left text-xs text-slate-300">
                <thead className="bg-slate-900 text-slate-400 border-b border-slate-800 uppercase font-mono text-[11px]">
                  <tr>
                    <th className="py-3 px-4">Item Name</th>
                    <th className="py-3 px-4 text-center">Quantity</th>
                    <th className="py-3 px-4 text-right">Unit Cost</th>
                    <th className="py-3 px-4 text-right">Total Charge</th>
                    <th className="py-3 px-4 text-center">Added to Invoice</th>
                    <th className="py-3 px-4">Installed By</th>
                    <th className="py-3 px-4 text-right">Date</th>
                    {canEditDeleteLedger && (
                      <th className="py-3 px-4 text-right">Actions</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-sans">
                  {inventoryLogs.length === 0 ? (
                    <tr>
                      <td colSpan={canEditDeleteLedger ? 8 : 7} className="py-8 text-center text-slate-500 font-mono">
                        No maintenance materials logged yet for @{cleanUsername}. Click "+ Add Material / Wire Charge" above.
                      </td>
                    </tr>
                  ) : (
                    inventoryLogs.map((log) => {
                      const totalCost = Number(log.quantity) * Number(log.unit_cost);
                      return (
                        <tr key={log.id} className="hover:bg-slate-800/40 transition">
                          <td className="py-3 px-4 font-bold text-white">{log.item_name}</td>
                          <td className="py-3 px-4 text-center font-mono font-semibold">{log.quantity}</td>
                          <td className="py-3 px-4 text-right font-mono">{formatCurrency(log.unit_cost)}</td>
                          <td className="py-3 px-4 text-right font-mono font-bold text-white">
                            {formatCurrency(totalCost)}
                          </td>
                          <td className="py-3 px-4 text-center">
                            {log.added_to_invoice ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-950 text-emerald-300 border border-emerald-800">
                                <Check className="w-3 h-3 text-emerald-400" />
                                <span>Billed</span>
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-800 text-slate-400 border border-slate-700">
                                Inventory Only
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 font-mono text-cyan-400">{log.installed_by_agent_name || 'NOC'}</td>
                          <td className="py-3 px-4 text-right font-mono text-slate-400 whitespace-nowrap">
                            {log.created_at ? new Date(log.created_at).toLocaleDateString() : 'N/A'}
                          </td>
                          {canEditDeleteLedger && (
                            <td className="py-3 px-4 text-right whitespace-nowrap">
                              <div className="inline-flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => handleOpenEditMaterial(log)}
                                  title="Edit Material Entry"
                                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-indigo-600/30 border border-slate-700 hover:border-indigo-500/60 text-indigo-300 transition cursor-pointer"
                                >
                                  <Edit className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDeleteMaterialError(null);
                                    setMaterialToDelete(log);
                                  }}
                                  title="Delete Material Entry"
                                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-600/30 border border-slate-700 hover:border-rose-500/60 text-rose-300 transition cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          )}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 2: LEDGER & INVOICES */}
        {activeTab === 'ledger' && (
          <div className="p-5 space-y-6">
            {/* Financial Summary KPI Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="p-4 bg-slate-900 rounded-xl border border-slate-800">
                <span className="text-[11px] font-mono text-slate-400 uppercase">Total Invoiced Amount</span>
                <div className="text-2xl font-bold font-mono text-white mt-1">
                  {formatCurrency(totalInvoiced)}
                </div>
                <span className="text-[11px] text-slate-500 mt-1 block">{invoices.length} invoices generated</span>
              </div>

              <div className="p-4 bg-slate-900 rounded-xl border border-slate-800">
                <span className="text-[11px] font-mono text-slate-400 uppercase">Total Collected / Paid</span>
                <div className="text-2xl font-bold font-mono text-emerald-400 mt-1">
                  {formatCurrency(totalPaid)}
                </div>
                <span className="text-[11px] text-slate-500 mt-1 block">{transactions.length} receipts verified</span>
              </div>

              <div className="p-4 bg-slate-900 rounded-xl border border-slate-800">
                <span className="text-[11px] font-mono text-slate-400 uppercase">Outstanding Balance Due</span>
                <div className={`text-2xl font-bold font-mono mt-1 ${netBalance > 0 ? 'text-rose-400' : 'text-emerald-400'}`}>
                  {formatCurrency(netBalance)}
                </div>
                <span className="text-[11px] text-slate-500 mt-1 block">
                  {netBalance > 0 ? 'Arrears pending collection' : 'Account zeroed / settled'}
                </span>
              </div>
            </div>

            {/* Invoices Table */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h4 className="text-sm font-bold text-white flex items-center gap-2">
                  <FileText className="w-4 h-4 text-cyan-400" />
                  <span>Generated Invoices (`invoices`)</span>
                </h4>
                <button
                  type="button"
                  onClick={() => setIsGenerateInvoiceModalOpen(true)}
                  className="px-3 py-1.5 bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold rounded-lg text-xs flex items-center gap-1.5 transition active:scale-95 shadow cursor-pointer"
                  title="Generate Invoice for this Subscriber"
                >
                  <Plus className="w-3.5 h-3.5 stroke-[3]" />
                  <span>+ Generate Invoice</span>
                </button>
              </div>

              <div className="rounded-xl border border-slate-800 overflow-hidden bg-slate-900/60">
                <table className="w-full text-left text-xs text-slate-300">
                  <thead className="bg-slate-900 text-slate-400 border-b border-slate-800 uppercase font-mono text-[11px]">
                    <tr>
                      <th className="py-3 px-4">Invoice #</th>
                      <th className="py-3 px-4">Due Date</th>
                      <th className="py-3 px-4 text-right">Amount</th>
                      <th className="py-3 px-4 text-right">Paid</th>
                      <th className="py-3 px-4 text-right">Balance</th>
                      <th className="py-3 px-4 text-center">Status</th>
                      <th className="py-3 px-4">Assigned Agent</th>
                      <th className="py-3 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 font-sans">
                    {invoices.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="py-8 text-center text-slate-500 font-mono">
                          No invoices generated yet for @{cleanUsername}.
                        </td>
                      </tr>
                    ) : (
                      invoices.map((inv) => {
                        const totalAmount = Number(inv.amount || 0);
                        const alreadyPaid = Number(inv.paid_amount || 0);
                        const balance = Math.max(0, totalAmount - alreadyPaid);
                        const displayStatus = balance === 0 ? 'PAID' : (inv.status || 'DUE').toUpperCase();
                        const isPaid = displayStatus === 'PAID';
                        const isPartial = displayStatus === 'PARTIAL';

                        return (
                          <tr key={inv.id} className="hover:bg-slate-800/40 transition">
                            <td className="py-3 px-4 font-mono font-bold text-cyan-400">{inv.invoice_no}</td>
                            <td className="py-3 px-4 font-mono text-slate-400 whitespace-nowrap">
                              <div>Due: {inv.due_date}</div>
                              {(isPaid || isPartial) && (inv.payment_date || inv.paid_at) && (
                                <div className="text-[11px] text-emerald-400 mt-0.5">
                                  Paid: {formatShortPktDate(inv.payment_date || inv.paid_at)}
                                </div>
                              )}
                            </td>
                            <td className="py-3 px-4 text-right font-mono font-bold text-white">
                              {formatCurrency(totalAmount)}
                            </td>
                            <td className="py-3 px-4 text-right font-mono text-emerald-400">
                              {formatCurrency(alreadyPaid)}
                            </td>
                            <td className="py-3 px-4 text-right font-mono font-bold text-rose-400">
                              <div>{formatCurrency(balance)}</div>
                              {!isPaid && balance > 0 && (() => {
                                const { previousArrears } = computeSubscriberPreviousArrears({
                                  subscriberUsername: inv.subscriber_username,
                                  invoices,
                                  excludeInvoiceId: inv.id,
                                  excludeInvoiceNo: inv.invoice_no,
                                  targetDueDateYmd: inv.due_date,
                                  targetCreatedAt: inv.created_at,
                                });
                                if (previousArrears <= 0) return null;
                                return (
                                  <div className="text-[10px] font-normal text-amber-300 mt-0.5">
                                    Prev Due: +Rs. {previousArrears.toLocaleString()} · Total:{' '}
                                    {formatCurrency(balance + previousArrears)}
                                  </div>
                                );
                              })()}
                            </td>
                            <td className="py-3 px-4 text-center">
                              {displayStatus === 'PAID' ? (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                                  PAID
                                </span>
                              ) : displayStatus === 'PARTIAL' ? (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-400 border border-amber-500/30">
                                  PARTIAL
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-500/20 text-rose-400 border border-rose-500/30">
                                  DUE
                                </span>
                              )}
                            </td>
                            <td className="py-3 px-4 font-mono text-slate-400">
                              {inv.assigned_agent_name || 'Unassigned'}
                            </td>
                            <td className="py-3 px-4 text-right whitespace-nowrap">
                              <div className="flex items-center justify-end gap-1.5">
                                {balance > 0 && displayStatus !== 'PAID' ? (
                                  perms.collect_fee ? (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setSelectedInvoiceForPayment(inv);
                                        setPaymentAmountInput(balance);
                                        setPaymentDateInput(getTodayPktDateKey());
                                        setPaymentWalletError(null);
                                        setAllowExtraPaymentOnPaid(false);
                                        setIsRecordPaymentModalOpen(true);
                                      }}
                                      className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold text-[11px] transition cursor-pointer"
                                    >
                                      Record Payment
                                    </button>
                                  ) : (
                                    <span className="text-slate-500 font-mono text-[11px]">Unpaid</span>
                                  )
                                ) : (
                                  <>
                                    <span className="text-emerald-400 font-mono text-[11px] font-semibold">
                                      ✓ Paid
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => onOpenReceiptModal?.(inv)}
                                      className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-cyan-400 text-[11px] transition cursor-pointer flex items-center gap-1"
                                    >
                                      <Printer className="w-3 h-3" />
                                      <span>Receipt</span>
                                    </button>
                                  </>
                                )}
                                {canEditDeleteLedger && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => handleOpenEditInvoice(inv)}
                                      title={`Edit Invoice ${inv.invoice_no}`}
                                      className="p-1.5 rounded-lg bg-slate-800 hover:bg-indigo-600/30 border border-slate-700 hover:border-indigo-500/60 text-indigo-300 transition cursor-pointer"
                                    >
                                      <Edit className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleOpenDeleteInvoice(inv)}
                                      title={`Delete Invoice ${inv.invoice_no}`}
                                      className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-600/30 border border-slate-700 hover:border-rose-500/60 text-rose-300 transition cursor-pointer"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Payment Receipts Table */}
            <div className="space-y-2 pt-2">
              <h4 className="text-sm font-bold text-white flex items-center gap-2">
                <Receipt className="w-4 h-4 text-emerald-400" />
                <span>Verified Payment Transactions (`payment_transactions`)</span>
              </h4>

              <div className="rounded-xl border border-slate-800 overflow-x-auto bg-slate-900/60">
                <table className="w-full text-left text-xs text-slate-300">
                  <thead className="bg-slate-900 text-slate-400 border-b border-slate-800 uppercase font-mono text-[11px]">
                    <tr>
                      <th className="py-3 px-4">Receipt Date</th>
                      <th className="py-3 px-4 text-right">Amount Paid</th>
                      <th className="py-3 px-4">Payment Mode</th>
                      <th className="py-3 px-4">Collected By</th>
                      <th className="py-3 px-4">Notes</th>
                      <th className="py-3 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 font-sans">
                    {transactions.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-6 text-center text-slate-500 font-mono">
                          No payment transactions recorded yet.
                        </td>
                      </tr>
                    ) : (
                      transactions.map((tx) => {
                        const linkedInv = invoices.find((i) => i.id === tx.invoice_id);
                        return (
                          <tr key={tx.id || Math.random()} className="hover:bg-slate-800/40 transition">
                            <td className="py-3 px-4 font-mono text-slate-400 whitespace-nowrap">
                              <div>
                                {tx.payment_date || tx.created_at
                                  ? new Date(tx.payment_date || tx.created_at || '').toLocaleString('en-GB', {
                                      timeZone: 'Asia/Karachi',
                                      day: '2-digit',
                                      month: 'short',
                                      year: 'numeric',
                                      hour: '2-digit',
                                      minute: '2-digit',
                                    })
                                  : 'N/A'}
                              </div>
                              {linkedInv?.invoice_no && (
                                <div className="text-[10px] text-cyan-400 mt-0.5">
                                  #{linkedInv.invoice_no}
                                </div>
                              )}
                            </td>
                            <td className="py-3 px-4 text-right font-mono font-bold text-emerald-400 whitespace-nowrap">
                              {formatCurrency(tx.amount_paid)}
                            </td>
                            <td className="py-3 px-4 font-mono whitespace-nowrap">
                              <span className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-300 text-[10px]">
                                {tx.payment_mode || tx.payment_method || 'Cash Handover'}
                              </span>
                            </td>
                            <td className="py-3 px-4 font-mono text-cyan-400 whitespace-nowrap">
                              {tx.collected_by_name || 'NOC Billing'}
                            </td>
                            <td className="py-3 px-4 text-slate-400 text-xs">{tx.notes || 'Settlement verified'}</td>
                            <td className="py-3 px-4 text-right whitespace-nowrap">
                              {canEditDeleteLedger && tx.id ? (
                                <div className="flex items-center justify-end gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => handleOpenEditTx(tx)}
                                    title="Edit Payment Transaction"
                                    className="p-1.5 rounded-lg bg-slate-800 hover:bg-indigo-600/30 border border-slate-700 hover:border-indigo-500/60 text-indigo-300 transition cursor-pointer"
                                  >
                                    <Edit className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleOpenDeleteTx(tx)}
                                    title="Delete Payment Transaction & Recalculate"
                                    className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-600/30 border border-slate-700 hover:border-rose-500/60 text-rose-300 transition cursor-pointer"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              ) : (
                                <span className="text-[11px] font-mono text-slate-600">Locked</span>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Plan Change & Renewal Activity Audit Log */}
            <div className="space-y-2 pt-2">
              <h4 className="text-sm font-bold text-white flex items-center gap-2">
                <Sliders className="w-4 h-4 text-indigo-400" />
                <span>Plan Change &amp; Billing Activity Audit (`expiry_audit_logs`)</span>
              </h4>
              <div className="rounded-xl border border-slate-800 overflow-x-auto bg-slate-900/60">
                <table className="w-full text-left text-xs text-slate-300">
                  <thead className="bg-slate-900 text-slate-400 border-b border-slate-800 uppercase font-mono text-[11px]">
                    <tr>
                      <th className="py-2.5 px-4">Date (PKT)</th>
                      <th className="py-2.5 px-4">Action</th>
                      <th className="py-2.5 px-4">Plan Transition</th>
                      <th className="py-2.5 px-4">By</th>
                      <th className="py-2.5 px-4">Details</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 font-sans">
                    {planAuditLogs.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-5 text-center text-slate-500 font-mono">
                          No plan upgrades, downgrades, or renewal audit logs recorded yet.
                        </td>
                      </tr>
                    ) : (
                      planAuditLogs.map((log, idx) => (
                        <tr key={log.id || idx} className="hover:bg-slate-800/40 transition">
                          <td className="py-2.5 px-4 font-mono text-slate-400 whitespace-nowrap">
                            {log.created_at
                              ? new Date(log.created_at).toLocaleString('en-GB', {
                                  timeZone: 'Asia/Karachi',
                                  day: '2-digit',
                                  month: 'short',
                                  year: 'numeric',
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })
                              : 'N/A'}
                          </td>
                          <td className="py-2.5 px-4 font-mono">
                            <span className="px-2 py-0.5 rounded bg-indigo-950/70 border border-indigo-800 text-indigo-300 text-[10px] font-bold">
                              {log.action_type || 'AUDIT'}
                            </span>
                          </td>
                          <td className="py-2.5 px-4 font-mono text-xs whitespace-nowrap">
                            <span className="text-slate-400">{log.previous_profile || '-'}</span>
                            <span className="mx-1.5 text-slate-600">&rarr;</span>
                            <span className="text-cyan-300 font-semibold">{log.applied_profile || '-'}</span>
                          </td>
                          <td className="py-2.5 px-4 font-mono text-emerald-400 whitespace-nowrap">
                            {log.triggered_by || 'System'}
                          </td>
                          <td className="py-2.5 px-4 text-slate-300 text-xs">{log.notes || '-'}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* TAB 3: CONNECTION & LIVE LOGS */}
        {activeTab === 'connection' && (
          <div className="p-5 space-y-6">
            {/* 31-Day Rolling Log Retention Policy Banner & Master Admin Manual Purge */}
            <div className="p-3.5 rounded-xl bg-amber-950/25 border border-amber-800/50 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="p-1.5 rounded-lg bg-amber-900/50 border border-amber-700/60 shrink-0">
                  <Clock className="w-4 h-4 text-amber-300" />
                </div>
                <div className="min-w-0">
                  <span className="inline-flex items-center gap-1.5 text-xs font-mono font-bold text-amber-200">
                    {SESSION_LOG_RETENTION_BANNER_TEXT}
                  </span>
                  <p className="text-[11px] text-amber-200/70 mt-0.5">
                    Displaying PPPoE connection &amp; session logs strictly from the last 31 days. Background cleanup also runs automatically every 6 hours.
                  </p>
                </div>
              </div>

              {isAdminSession && (
                <button
                  type="button"
                  disabled={isPurgingOldLogs}
                  onClick={async () => {
                    if (isPurgingOldLogs) return;
                    setIsPurgingOldLogs(true);
                    try {
                      const activePortalUser = getStoredUser();
                      const portalToken = getStoredToken();
                      const headers: Record<string, string> = {
                        'Content-Type': 'application/json',
                      };
                      if (portalToken) {
                        headers.Authorization = `Bearer ${portalToken}`;
                        headers['x-portal-auth-token'] = `Bearer ${portalToken}`;
                      }
                      if (activePortalUser?.id) headers['x-portal-user-id'] = String(activePortalUser.id);
                      if (activePortalUser?.username) headers['x-portal-username'] = String(activePortalUser.username);
                      if (activePortalUser?.role) headers['x-portal-role'] = String(activePortalUser.role);
                      if (activePortalUser?.tier_level) headers['x-portal-tier'] = String(activePortalUser.tier_level);

                      let deletedCount = 0;
                      let apiSucceeded = false;

                      try {
                        const resp = await fetch('/api/sessions/purge-old-logs', {
                          method: 'POST',
                          headers,
                          body: JSON.stringify({}),
                        });
                        const contentType = resp.headers.get('content-type') || '';
                        if (contentType.includes('application/json')) {
                          const payload = await resp.json();
                          if (resp.ok && payload?.success) {
                            deletedCount = Number(payload.deletedCount || 0);
                            apiSucceeded = true;
                          } else if (resp.status === 401 || resp.status === 403) {
                            throw new Error(payload?.error || 'Master Admin permission required to purge old logs.');
                          }
                        }
                      } catch (apiErr: any) {
                        if (apiErr?.message && /permission|admin|authentication/i.test(apiErr.message)) {
                          throw apiErr;
                        }
                      }

                      if (!apiSucceeded) {
                        const fallbackRes = await purgeExpiredSessionLogsClient(supabase, { force: true });
                        if (!fallbackRes.success) {
                          throw new Error(fallbackRes.error || 'Failed to purge session logs older than 31 days.');
                        }
                        deletedCount = fallbackRes.deletedCount;
                      }

                      // Immediately refresh the 31-day filtered logs table
                      const cutoffIso = getSessionLogCutoffIso();
                      const { data: refreshedLogs } = await supabase
                        .from('subscriber_session_logs')
                        .select('*')
                        .ilike('subscriber_username', cleanUsername)
                        .gte('recorded_at', cutoffIso)
                        .order('recorded_at', { ascending: false })
                        .limit(50);

                      if (Array.isArray(refreshedLogs)) {
                        setSessionLogs(
                          filterSessionLogsWithinRetention(refreshedLogs as SupabaseSubscriberSessionLog[])
                        );
                      }

                      showToast(
                        deletedCount > 0
                          ? `Purged ${deletedCount.toLocaleString()} PPPoE session log(s) older than 31 days.`
                          : '31-day retention check complete — no session logs older than 31 days found.'
                      );
                    } catch (err: any) {
                      showToast(
                        err?.message || 'Failed to purge session logs older than 31 days.',
                        'error'
                      );
                    } finally {
                      setIsPurgingOldLogs(false);
                    }
                  }}
                  className="px-3 py-1.5 rounded-lg bg-rose-950/90 hover:bg-rose-900 text-rose-200 border border-rose-700/80 text-xs font-mono font-bold transition flex items-center gap-1.5 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shrink-0"
                >
                  {isPurgingOldLogs ? (
                    <RefreshCw className="w-3.5 h-3.5 animate-spin text-rose-300" />
                  ) : (
                    <Trash2 className="w-3.5 h-3.5 text-rose-300" />
                  )}
                  <span>{isPurgingOldLogs ? 'Purging...' : 'Purge >31 Days Now'}</span>
                </button>
              )}
            </div>

            {/* Live RouterOS Active Session Card */}
            <div className="p-4 bg-slate-900 rounded-xl border border-slate-800 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span
                    className={`w-3 h-3 rounded-full ${
                      isOnline ? 'bg-emerald-400 animate-ping' : 'bg-slate-600'
                    }`}
                  />
                  <h4 className="text-sm font-bold text-white font-mono">
                    RouterOS PPPoE Active Session: {isOnline ? 'ONLINE' : 'OFFLINE'}
                  </h4>
                </div>

                {isOnline && (
                  <button
                    type="button"
                    onClick={() => setIsKickModalOpen(true)}
                    className="px-3 py-1 bg-rose-950 hover:bg-rose-900 text-rose-300 border border-rose-800 rounded-lg text-xs font-bold transition flex items-center gap-1 cursor-pointer"
                  >
                    <WifiOff className="w-3.5 h-3.5" />
                    <span>Disconnect Active Session</span>
                  </button>
                )}
              </div>

              {isOnline && activeSession ? (
                <div className="space-y-3 pt-2">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono">
                    <div className="p-2.5 bg-slate-950 rounded-lg border border-slate-800">
                      <span className="text-[10px] text-slate-400 block">ASSIGNED IP</span>
                      <span className="text-cyan-400 font-bold mt-0.5 block">{activeSession.address}</span>
                    </div>
                    <div className="p-2.5 bg-slate-950 rounded-lg border border-slate-800">
                      <span className="text-[10px] text-slate-400 block">CALLER-ID / MAC</span>
                      <span className="text-white font-bold mt-0.5 block">{activeSession.callerId}</span>
                    </div>
                    <div className="p-2.5 bg-slate-950 rounded-lg border border-slate-800">
                      <span className="text-[10px] text-slate-400 block">SESSION UPTIME</span>
                      <span className="text-emerald-400 font-bold mt-0.5 block">
                        {formatDurationHms(parseRouterOsUptimeSeconds(activeSession.uptime))}
                      </span>
                    </div>
                    <div className="p-2.5 bg-slate-950 rounded-lg border border-slate-800">
                      <span className="text-[10px] text-slate-400 block">PROTOCOL / SERVICE</span>
                      <span className="text-purple-400 font-bold mt-0.5 block">{activeSession.service || 'pppoe'}</span>
                    </div>
                  </div>

                  {/* Real-time Session Transferred Telemetry */}
                  <div className="p-3 bg-slate-950 rounded-lg border border-cyan-900/60 flex flex-wrap items-center justify-between gap-3 text-xs font-mono">
                    <div className="flex items-center gap-2">
                      <Activity className="w-4 h-4 text-cyan-400 animate-pulse" />
                      <span className="text-slate-300 font-bold">RouterOS Live Transferred Data:</span>
                    </div>
                    <div className="flex items-center gap-4 text-xs">
                      <div>
                        <span className="text-slate-400 text-[10px] block">DOWNLOAD (RX)</span>
                        <span className="text-emerald-400 font-bold font-mono text-sm">
                          {activeSession.gbIn || '0.00'} GB
                        </span>
                      </div>
                      <span className="text-slate-700">|</span>
                      <div>
                        <span className="text-slate-400 text-[10px] block">UPLOAD (TX)</span>
                        <span className="text-cyan-400 font-bold font-mono text-sm">
                          {activeSession.gbOut || '0.00'} GB
                        </span>
                      </div>
                      <span className="text-slate-700">|</span>
                      <div>
                        <span className="text-slate-400 text-[10px] block">TOTAL SESSION USAGE</span>
                        <span className="text-purple-400 font-bold font-mono text-sm">
                          {(Number(activeSession.gbIn || 0) + Number(activeSession.gbOut || 0)).toFixed(2)} GB
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="p-3 bg-slate-950 rounded-lg text-xs text-slate-400 font-mono">
                  Subscriber @{cleanUsername} is currently disconnected from the physical BNG router. No active interface lock.
                </div>
              )}
            </div>

            {/* Historical Session Logs */}
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-bold text-white flex items-center gap-2">
                    <History className="w-4 h-4 text-purple-400" />
                    <span>Persisted PPPoE Session Audit Log (`subscriber_session_logs`)</span>
                  </h4>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    Real-time connect, 60s telemetry checkpoint, reconnect, disconnect, and NOC kick records.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={fetchAllProfileData}
                  className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 text-xs font-mono flex items-center gap-1.5 cursor-pointer transition"
                >
                  <RefreshCw className={`w-3.5 h-3.5 text-cyan-400 ${isLoading ? 'animate-spin' : ''}`} />
                  <span>Refresh Logs</span>
                </button>
              </div>

              <div className="rounded-xl border border-slate-800 overflow-x-auto bg-slate-900/60">
                <table className="w-full text-left text-xs text-slate-300">
                  <thead className="bg-slate-900 text-slate-400 border-b border-slate-800 uppercase font-mono text-[11px]">
                    <tr>
                      <th className="py-3 px-4">DC Reason / Status</th>
                      <th className="py-3 px-4">Login</th>
                      <th className="py-3 px-4">Logoff</th>
                      <th className="py-3 px-4">Uptime</th>
                      <th className="py-3 px-4 text-right">Data Used</th>
                      <th className="py-3 px-4">MAC Address</th>
                      <th className="py-3 px-4">IP Address</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 font-sans">
                    {sessionLogs.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-8 text-center text-slate-500 font-mono">
                          No persisted session logs recorded yet for @{cleanUsername}.
                        </td>
                      </tr>
                    ) : (
                      sessionLogs.map((sess) => {
                        const rawStatus = (
                          sess.session_status ||
                          (sess.disconnected_at ? 'DISCONNECTED' : 'ACTIVE')
                        ).toUpperCase();
                        const isRowActive =
                          rawStatus === 'ACTIVE' && !sess.disconnected_at && isOnline;

                        const loginIso = sess.connected_at || sess.recorded_at || null;
                        const logoffIso = isRowActive
                          ? null
                          : sess.disconnected_at || sess.recorded_at || null;

                        const uptimeSec =
                          isRowActive && activeSession
                            ? parseRouterOsUptimeSeconds(activeSession.uptime) ||
                              computeExactSessionUptimeSeconds(
                                loginIso,
                                new Date().toISOString(),
                                sess.uptime_seconds,
                                sess.uptime_duration
                              )
                            : computeExactSessionUptimeSeconds(
                                loginIso,
                                logoffIso,
                                sess.uptime_seconds,
                                sess.uptime_duration
                              );
                        const uptimeHms = formatDurationHms(uptimeSec);

                        const reasonLabel = isRowActive
                          ? 'ONLINE (Active)'
                          : formatDisconnectReasonBadge(sess.disconnect_reason, rawStatus);

                        const rawBytesIn =
                          isRowActive && activeSession
                            ? Math.max(Number(sess.bytes_in || 0), Number(activeSession.rawBytesIn || 0))
                            : Number(sess.bytes_in || 0);
                        const rawBytesOut =
                          isRowActive && activeSession
                            ? Math.max(Number(sess.bytes_out || 0), Number(activeSession.rawBytesOut || 0))
                            : Number(sess.bytes_out || 0);

                        const badgeStyle = isRowActive
                          ? 'bg-emerald-950/90 text-emerald-300 border-emerald-700/80'
                          : reasonLabel === 'Admin-Reset'
                          ? 'bg-rose-950/90 text-rose-300 border-rose-700/80'
                          : reasonLabel === 'Peer-Not-Responding' || reasonLabel === 'Lost-Carrier'
                          ? 'bg-amber-950/90 text-amber-300 border-amber-700/80'
                          : reasonLabel === 'User-Request'
                          ? 'bg-cyan-950/90 text-cyan-300 border-cyan-700/80'
                          : 'bg-slate-800 text-slate-300 border-slate-700';

                        return (
                          <tr
                            key={sess.id || `${sess.recorded_at}-${sess.session_id}`}
                            className="hover:bg-slate-800/40 transition"
                          >
                            <td className="py-3 px-4 whitespace-nowrap">
                              <span
                                className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold inline-flex items-center gap-1.5 border ${badgeStyle}`}
                              >
                                {isRowActive && (
                                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                                )}
                                {reasonLabel}
                              </span>
                            </td>
                            <td className="py-3 px-4 font-mono text-[11px] text-slate-200 whitespace-nowrap">
                              {formatRadiusDateTime(loginIso)}
                            </td>
                            <td className="py-3 px-4 font-mono text-[11px] whitespace-nowrap">
                              {isRowActive ? (
                                <span className="text-emerald-400 font-bold">Active Now</span>
                              ) : (
                                <span className="text-slate-300">{formatRadiusDateTime(logoffIso)}</span>
                              )}
                            </td>
                            <td className="py-3 px-4 font-mono text-white font-semibold tabular-nums whitespace-nowrap">
                              {uptimeHms}
                            </td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                              <div className="font-bold text-cyan-400">
                                ↓ {formatBytesTransfer(rawBytesIn)}
                              </div>
                              <div className="text-[11px] text-purple-400">
                                ↑ {formatBytesTransfer(rawBytesOut)}
                              </div>
                            </td>
                            <td className="py-3 px-4 font-mono text-slate-300 whitespace-nowrap">
                              {sess.mac_address || user?.onu_mac || 'N/A'}
                            </td>
                            <td className="py-3 px-4 font-mono text-cyan-400 whitespace-nowrap">
                              {sess.ip_address || 'Dynamic IP'}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: COMPLAINTS & SLA */}
        {activeTab === 'tickets' && (
          <div className="p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h4 className="text-sm font-bold text-white flex items-center gap-2">
                  <MessageSquareWarning className="w-4 h-4 text-amber-400" />
                  <span>Complaints &amp; Support Tickets (`tickets`)</span>
                </h4>
                <p className="text-slate-400 text-xs mt-0.5">
                  Live SLA tracking, optical power alarms, fiber fault complaints, and technician dispatch history.
                </p>
              </div>

              <button
                type="button"
                onClick={() => setIsNewTicketModalOpen(true)}
                className="px-3.5 py-2 bg-amber-600 hover:bg-amber-500 text-slate-950 font-bold rounded-xl text-xs transition flex items-center gap-1.5 shadow-md shadow-amber-950/50 cursor-pointer active:scale-95"
              >
                <Plus className="w-3.5 h-3.5 stroke-[3]" />
                <span>+ Log New Complaint Ticket</span>
              </button>
            </div>

            <div className="rounded-xl border border-slate-800 overflow-hidden bg-slate-900/60">
              <table className="w-full text-left text-xs text-slate-300">
                <thead className="bg-slate-900 text-slate-400 border-b border-slate-800 uppercase font-mono text-[11px]">
                  <tr>
                    <th className="py-3 px-4">Ticket #</th>
                    <th className="py-3 px-4">Issue / Complaint</th>
                    <th className="py-3 px-4 text-center">Priority</th>
                    <th className="py-3 px-4 text-center">Status</th>
                    <th className="py-3 px-4">Assigned Agent</th>
                    <th className="py-3 px-4 text-right">Reporting Date</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-sans">
                  {tickets.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-slate-500 font-mono">
                        No support tickets or complaints recorded for @{cleanUsername}. All services optimal!
                      </td>
                    </tr>
                  ) : (
                    tickets.map((tkt) => (
                      <tr key={tkt.id} className="hover:bg-slate-800/40 transition">
                        <td className="py-3 px-4 font-mono font-bold text-amber-400">{tkt.ticket_no}</td>
                        <td className="py-3 px-4 font-semibold text-white max-w-[280px]">{tkt.issue}</td>
                        <td className="py-3 px-4 text-center">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold ${
                              tkt.priority === 'CRITICAL'
                                ? 'bg-rose-950 text-rose-300 border border-rose-800'
                                : tkt.priority === 'HIGH'
                                ? 'bg-amber-950 text-amber-300 border border-amber-800'
                                : 'bg-slate-800 text-slate-300 border border-slate-700'
                            }`}
                          >
                            {tkt.priority}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-center">
                          {tkt.status === 'RESOLVED' ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-950 text-emerald-300 border border-emerald-800">
                              <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                              <span>RESOLVED</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-rose-950 text-rose-300 border border-rose-800 animate-pulse">
                              <Clock className="w-3 h-3 text-rose-400" />
                              <span>{tkt.status || 'OPEN'}</span>
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4 font-mono text-cyan-400">{tkt.assigned_agent_name || 'NOC Field Tech'}</td>
                        <td className="py-3 px-4 text-right font-mono text-slate-400">
                          {tkt.created_at ? new Date(tkt.created_at).toLocaleDateString() : 'N/A'}
                        </td>
                        <td className="py-3 px-4 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                const rawIssue = String(tkt.issue || '').trim();
                                const catMatch = rawIssue.match(/^\[([A-Z0-9_]+)\]\s*(.*)$/i);
                                const parsedCat = catMatch?.[1]?.toLowerCase() || '';
                                const validCats = new Set(['fiber_cut', 'no_internet', 'slow_speed', 'router_issue', 'billing_issue']);
                                const body = catMatch ? catMatch[2] : rawIssue;
                                const colIdx = body.indexOf(':');
                                setEditingTicket({
                                  id: tkt.id,
                                  ticketNumber: tkt.ticket_no,
                                  customerId: tkt.subscriber_username,
                                  customerName: tkt.subscriber_username,
                                  pppoeUsername: tkt.subscriber_username,
                                  customerPhone: user?.phone || '',
                                  customerAddress: user?.address || '',
                                  areaNode: user?.area || 'Main Node',
                                  category: (validCats.has(parsedCat) ? parsedCat : 'router_issue') as ComplaintTicket['category'],
                                  priority: (tkt.priority || 'medium').toLowerCase() as ComplaintTicket['priority'],
                                  status:
                                    String(tkt.status || 'OPEN').toUpperCase() === 'RESOLVED'
                                      ? 'resolved'
                                      : String(tkt.status || 'OPEN').toUpperCase() === 'IN_PROGRESS'
                                        ? 'in_progress'
                                        : 'open',
                                  title: colIdx > 0 ? body.slice(0, colIdx).trim() : body,
                                  description: colIdx > 0 ? body.slice(colIdx + 1).trim() : body,
                                  assignedAgentId: tkt.assigned_agent_id || undefined,
                                  assignedAgentName: tkt.assigned_agent_name || undefined,
                                  slaTargetHours: 4,
                                  createdAt: tkt.created_at || new Date().toISOString(),
                                  slaDeadline: new Date().toISOString(),
                                  routerId: 'router-ccr2004-core',
                                });
                              }}
                              className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                              title="Edit Complaint"
                            >
                              <Edit className="w-3 h-3" />
                              <span>Edit</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeletingTicket(tkt)}
                              className="px-2 py-1 rounded bg-rose-950/70 hover:bg-rose-900 text-rose-300 border border-rose-800/80 text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                              title="Delete Complaint"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>Delete</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* MODAL 1: KICK / DISCONNECT CONFIRMATION */}
      {isKickModalOpen && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto animate-fade-in font-sans">
          <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-[#111A2E] border border-rose-800 p-4 sm:p-5 shadow-2xl relative">
            <div className="flex items-center gap-2.5 text-rose-400 pb-3 border-b border-slate-800">
              <WifiOff className="w-5 h-5 text-rose-400" />
              <h3 className="text-base font-bold text-white">Disconnect PPPoE Session?</h3>
            </div>
            <p className="text-xs text-slate-300 mt-3 leading-relaxed">
              This will send an instant tear-down signal to the physical MikroTik BNG router for user <strong className="text-white font-mono">@{cleanUsername}</strong>.
              The active tunnel interface will be terminated, prompting the ONT to re-authenticate.
            </p>
            <div className="flex items-center justify-end gap-2.5 mt-5">
              <button
                type="button"
                onClick={() => setIsKickModalOpen(false)}
                className="px-3.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleKickSession}
                className="px-4 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs transition shadow cursor-pointer"
              >
                Confirm Disconnect
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 2: CHANGE PASSWORD */}
      {isPasswordModalOpen && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto animate-fade-in font-sans">
          <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-[#111A2E] border border-slate-700 p-4 sm:p-5 shadow-2xl relative">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <Key className="w-4 h-4 text-amber-400" />
                <span>Update Secret Password</span>
              </h3>
              <button
                type="button"
                onClick={() => setIsPasswordModalOpen(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleUpdatePassword} className="space-y-3.5 mt-4">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">New Password</label>
                <input
                  type="password"
                  required
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Enter new credential"
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm text-white font-mono focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Confirm Password</label>
                <input
                  type="password"
                  required
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Repeat new credential"
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm text-white font-mono focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div className="p-2.5 bg-amber-950/40 border border-amber-900/60 rounded-lg text-[11px] text-amber-300 flex items-center gap-2">
                <Info className="w-4 h-4 text-amber-400 shrink-0" />
                <span>Updates password in Supabase `portal_users` and dispatches update to `/ppp/secret`.</span>
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsPasswordModalOpen(false)}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-xs transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isUpdatingPassword}
                  className="px-4 py-1.5 bg-amber-600 hover:bg-amber-500 text-slate-950 font-bold rounded-lg text-xs transition shadow flex items-center gap-1.5 cursor-pointer font-mono"
                >
                  {isUpdatingPassword ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Updating...</span>
                    </>
                  ) : (
                    <span>Update &amp; Sync</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 3: EDIT CUSTOMER & HARDWARE METADATA */}
      {isEditUserModalOpen && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto animate-fade-in font-sans">
          <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-[#111A2E] border border-slate-700 p-4 sm:p-5 shadow-2xl relative">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <Edit className="w-4 h-4 text-cyan-400" />
                <span>Edit Subscriber &amp; Hardware Details</span>
              </h3>
              <button
                type="button"
                onClick={() => setIsEditUserModalOpen(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveCustomer} className="space-y-4 mt-4 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Full Name</label>
                  <input
                    type="text"
                    required
                    value={editForm.fullName}
                    onChange={(e) => setEditForm({ ...editForm, fullName: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Phone Number</label>
                  <input
                    type="text"
                    required
                    value={editForm.phone}
                    onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-300 mb-1">CNIC Number</label>
                  <input
                    type="text"
                    disabled={!perms.view_passwords}
                    value={
                      perms.view_passwords
                        ? editForm.cnic
                        : editForm.cnic
                        ? maskSensitiveCnic(editForm.cnic)
                        : 'Masked'
                    }
                    onChange={(e) => {
                      if (!perms.view_passwords) return;
                      setEditForm({ ...editForm, cnic: e.target.value });
                    }}
                    placeholder="37405-XXXXXXX-X"
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500 disabled:opacity-60 disabled:cursor-not-allowed"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Account Status</label>
                  <select
                    value={editForm.accountStatus}
                    onChange={(e) => setEditForm({ ...editForm, accountStatus: e.target.value as any })}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                  >
                    <option value="ACTIVE">ACTIVE</option>
                    <option value="EXPIRED">EXPIRED</option>
                    <option value="SUSPENDED">SUSPENDED</option>
                  </select>
                </div>
              </div>

              {isAdminSession && (
                <div className="p-3 bg-indigo-950/30 rounded-xl border border-indigo-500/30 space-y-1.5">
                  <label className="block font-semibold text-indigo-300">
                    Assigned Dealer / Sub-Dealer (Subscriber Ownership)
                  </label>
                  <select
                    value={editForm.assignedOwnerId}
                    onChange={(e) =>
                      setEditForm({ ...editForm, assignedOwnerId: e.target.value })
                    }
                    className="w-full px-3 py-2 bg-slate-950 border border-indigo-500/40 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                  >
                    <option value="">Master Direct ISP (No Dealer / Direct Subscriber)</option>
                    {allResellers
                      .filter((r) => getResellerTier(r) === 'DEALER')
                      .map((d) => (
                        <React.Fragment key={d.id}>
                          <option value={d.id}>
                            [Dealer] {d.full_name || d.username} (@{d.username})
                          </option>
                          {allResellers
                            .filter((s) => s.parent_dealer_id === d.id)
                            .map((s) => (
                              <option key={s.id} value={s.id}>
                                &nbsp;&nbsp;↳ [Sub-Dealer] {s.full_name || s.username} (@{s.username})
                              </option>
                            ))}
                        </React.Fragment>
                      ))}
                    {allResellers
                      .filter((r) => getResellerTier(r) === 'SUB_DEALER' && !r.parent_dealer_id)
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          [Sub-Dealer] {s.full_name || s.username} (@{s.username})
                        </option>
                      ))}
                  </select>
                  <p className="text-[10px] text-slate-400">
                    Reassigning ownership updates both the subscriber profile and their invoices to enforce strict Dealer / Sub-Dealer isolation.
                  </p>
                </div>
              )}

              <div className="p-3 bg-slate-900/90 rounded-xl border border-slate-800 space-y-2.5">
                <div>
                  <label className="block font-medium text-slate-300 mb-1">
                    Installation Date
                  </label>
                  <input
                    type="date"
                    required
                    value={editForm.installationDate}
                    onChange={(e) => setEditForm({ ...editForm, installationDate: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                  />
                </div>

                <div className="pt-2 border-t border-slate-800 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-cyan-300 flex items-center gap-1.5">
                      <Calendar className="w-3.5 h-3.5" />
                      Monthly Billing Cycle
                    </span>
                    <span className="text-[10px] font-mono text-slate-400">
                      Applies to auto-invoices &amp; Shift +1M
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setEditForm({ ...editForm, billingCycleMode: 'fixed_day' })}
                      className={`px-2.5 py-2 rounded-lg border text-left transition cursor-pointer ${
                        editForm.billingCycleMode === 'fixed_day'
                          ? 'bg-cyan-950/60 border-cyan-500 text-cyan-200 font-semibold'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
                      }`}
                    >
                      <div className="text-[11px]">Fixed Day of Month</div>
                      <div className="text-[10px] text-slate-400 font-normal">Day 1–31 every month</div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditForm({ ...editForm, billingCycleMode: 'rolling_31' })}
                      className={`px-2.5 py-2 rounded-lg border text-left transition cursor-pointer ${
                        editForm.billingCycleMode === 'rolling_31'
                          ? 'bg-cyan-950/60 border-cyan-500 text-cyan-200 font-semibold'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
                      }`}
                    >
                      <div className="text-[11px]">Calendar Month Cycle</div>
                      <div className="text-[10px] text-slate-400 font-normal">+1 calendar month per renewal</div>
                    </button>
                  </div>

                  {editForm.billingCycleMode === 'fixed_day' && (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2">
                        <label className="text-[11px] text-slate-300 whitespace-nowrap">
                          Billing Cycle Day:
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={31}
                          value={editForm.billingCycleDay}
                          onChange={(e) =>
                            setEditForm({
                              ...editForm,
                              billingCycleDay: Math.min(31, Math.max(1, Number(e.target.value) || 1)),
                            })
                          }
                          className="w-20 px-2.5 py-1.5 bg-slate-950 border border-slate-700 rounded-lg text-white font-mono text-center focus:outline-none focus:border-cyan-500"
                        />
                        <div className="flex flex-wrap gap-1">
                          {[1, 5, 10, 15, 25].map((d) => (
                            <button
                              key={d}
                              type="button"
                              onClick={() => setEditForm({ ...editForm, billingCycleDay: d })}
                              className={`px-2 py-1 rounded text-[10px] font-mono border cursor-pointer transition ${
                                editForm.billingCycleDay === d
                                  ? 'bg-cyan-600 border-cyan-500 text-slate-950 font-bold'
                                  : 'bg-slate-950 border-slate-700 text-slate-300 hover:border-cyan-500'
                              }`}
                            >
                              {formatOrdinalDay(d)}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="text-[11px] font-mono text-cyan-400 pt-0.5">
                    {editForm.billingCycleMode === 'rolling_31' ? (
                      <>
                        Mode: <strong className="text-white">Calendar Month Cycle</strong> &bull; Projected Next Due:{' '}
                        <strong className="text-emerald-400">{editNextBillingPreview}</strong>
                      </>
                    ) : (
                      <>
                        Monthly Billing Day: <strong className="text-white">{formatOrdinalDay(editAnchorDay)}</strong> of every month &bull; Next Due Date:{' '}
                        <strong className="text-emerald-400">{editNextBillingPreview}</strong>
                      </>
                    )}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Installation Address</label>
                  <input
                    type="text"
                    value={editForm.address}
                    onChange={(e) => setEditForm({ ...editForm, address: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>
                <AreaNodeSelector
                  label="Area / Child Node"
                  value={editForm.area}
                  onChange={(area) => setEditForm({ ...editForm, area })}
                  areas={networkAreas}
                  onAreasUpdated={setNetworkAreas}
                  compact
                />
              </div>

              <div className="space-y-3">
                <div>
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <label className="block font-medium text-slate-300">
                      Package Plan / PPPoE Profile
                    </label>
                    {isLoadingPackages && (
                      <span className="text-[10px] text-cyan-400 font-mono animate-pulse">
                        Loading live packages...
                      </span>
                    )}
                  </div>
                  {(() => {
                    const effectiveTariffMap = {
                      ...(profilePriceMap || {}),
                      ...freshTariffMap,
                    };
                    const mkSrc =
                      liveMkProfiles.length > 0
                        ? liveMkProfiles
                        : (dynamicPppProfiles || []).map((p: any) => ({
                            name: p.name,
                            rateLimit: p.rateLimit || p['rate-limit'],
                          }));
                    const editPlanOpts =
                      livePlanOptions.length > 0
                        ? livePlanOptions
                        : buildLiveMikrotikPlanOptions({
                            mikrotikProfiles: mkSrc,
                            assignedProfileName: editForm.packageSpeed || null,
                            profilePriceMap: effectiveTariffMap,
                            configuredTariffs: freshTariffMap,
                            packages,
                          });

                    if (isLoadingPackages && editPlanOpts.length === 0) {
                      return (
                        <select
                          disabled
                          className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-cyan-300 font-mono text-xs opacity-75"
                        >
                          <option value="">Loading live packages...</option>
                        </select>
                      );
                    }

                    if (editPlanOpts.length === 0) {
                      return (
                        <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-900 border border-amber-800/50 text-amber-300 text-xs">
                          <span>No live packages found on router or database</span>
                          <button
                            type="button"
                            onClick={() => void loadEditModalPackages(editForm.packageSpeed || undefined)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 font-semibold border border-slate-700 cursor-pointer whitespace-nowrap shrink-0"
                          >
                            <RefreshCw className="w-3 h-3" />
                            <span>Retry</span>
                          </button>
                        </div>
                      );
                    }

                    return (
                      <select
                        value={editForm.packageSpeed}
                        onChange={(e) => {
                          const nextProf = e.target.value;
                          const selectedLabel =
                            e.target.options?.[e.target.selectedIndex]?.text || '';
                          const matchedOpt = editPlanOpts.find((o) => o.profileName === nextProf);
                          const fallbackTariff = resolvePkrTariffForProfile(nextProf, {
                            profilePriceMap: effectiveTariffMap,
                            packages,
                          });
                          const matchedFee = resolveMatchedMonthlyFeeForPackage({
                            profileName: nextProf,
                            optionLabel: selectedLabel,
                            tariffMap: effectiveTariffMap,
                            matchedOptionPrice: matchedOpt?.pricePkr,
                            fallbackPrice: fallbackTariff.pricePkr,
                          });
                          setEditForm((prev) => ({
                            ...prev,
                            packageSpeed: nextProf,
                            monthlyFee:
                              matchedFee.pricePkr > 0 ? matchedFee.pricePkr : prev.monthlyFee,
                          }));
                        }}
                        className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-cyan-200 font-mono text-xs focus:outline-none focus:border-cyan-500 cursor-pointer"
                      >
                        {!editForm.packageSpeed && (
                          <option value="">-- Select Live Package Plan --</option>
                        )}
                        {editPlanOpts.map((opt) => (
                          <option key={opt.profileName} value={opt.profileName}>
                            {formatPackagePlanOptionLabel(
                              opt.profileName,
                              opt.pricePkr,
                              opt.rateLimit,
                              opt.isAssignedFallback
                            )}
                          </option>
                        ))}
                      </select>
                    );
                  })()}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Monthly Fee (Rs.)</label>
                    <input
                      type="number"
                      min="0"
                      value={editForm.monthlyFee}
                      onChange={(e) =>
                        setEditForm((prev) => ({ ...prev, monthlyFee: Number(e.target.value) || 0 }))
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-emerald-300 font-mono font-bold tabular-nums focus:outline-none focus:border-cyan-500"
                    />
                    <span className="text-[10px] text-emerald-400/80 font-mono block mt-1">
                      Auto-updates when Package Plan changes (editable)
                    </span>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Volume Quota (GB)</label>
                    <input
                      type="number"
                      min="0"
                      value={editForm.packageVolumeGb}
                      onChange={(e) =>
                        setEditForm((prev) => ({
                          ...prev,
                          packageVolumeGb: Number(e.target.value) || 0,
                        }))
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>
              </div>

              {/* Hardware specifications section */}
              <div className="pt-2 border-t border-slate-800 space-y-3">
                <span className="font-bold text-cyan-400 uppercase tracking-wider text-[11px] block">
                  FTTH Optical Hardware Metadata
                </span>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">ONU Model</label>
                    <input
                      type="text"
                      value={editForm.onuDeviceModel}
                      onChange={(e) => setEditForm({ ...editForm, onuDeviceModel: e.target.value })}
                      placeholder="e.g. Huawei EchoLife HG8546M"
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">ONU MAC Address</label>
                    <input
                      type="text"
                      value={editForm.onuMac}
                      onChange={(e) => setEditForm({ ...editForm, onuMac: e.target.value })}
                      placeholder="48:8A:D2:XX:XX:XX"
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">PON Serial Number</label>
                    <input
                      type="text"
                      value={editForm.onuPonSerial}
                      onChange={(e) => setEditForm({ ...editForm, onuPonSerial: e.target.value })}
                      placeholder="e.g. HWTC-E97A124B"
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Fiber Box / DP Location</label>
                    <input
                      type="text"
                      value={editForm.fiberBoxLocation}
                      onChange={(e) => setEditForm({ ...editForm, fiberBoxLocation: e.target.value })}
                      placeholder="FAT-F8-DP#04"
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Drop Wire Length (Meters)</label>
                    <input
                      type="number"
                      value={editForm.dropWireMeters}
                      onChange={(e) => setEditForm({ ...editForm, dropWireMeters: Number(e.target.value) })}
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Patch Cords Quantity</label>
                    <input
                      type="number"
                      value={editForm.patchCordQty}
                      onChange={(e) => setEditForm({ ...editForm, patchCordQty: Number(e.target.value) })}
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>
              </div>

              {editRequiresWalletGate && activeOwnerResellerId && (
                <ResellerWalletGatePreview
                  resellerId={activeOwnerResellerId}
                  subscriberUsername={cleanUsername}
                  profileName={editForm.packageSpeed}
                  actionLabel="package update"
                  compact
                  onStatusChange={setEditWalletStatus}
                />
              )}

              {editWalletError && (
                <div className="rounded-xl border border-rose-500/70 bg-rose-950/90 px-3 py-2.5 text-xs font-semibold text-rose-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{editWalletError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    setEditWalletError(null);
                    setIsEditUserModalOpen(false);
                  }}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    isSavingEdit || Boolean(editRequiresWalletGate && editWalletStatus?.blocked)
                  }
                  className="px-5 py-2 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 disabled:cursor-not-allowed text-slate-950 font-bold rounded-lg transition shadow flex items-center gap-1.5 cursor-pointer"
                >
                  {isSavingEdit ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      <span>Saving...</span>
                    </>
                  ) : editRequiresWalletGate && editWalletStatus?.blocked ? (
                    <>
                      <AlertTriangle className="w-4 h-4" />
                      <span>Wallet Payment Gate Blocked</span>
                    </>
                  ) : (
                    <span>Save Changes</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 4: ADD MATERIAL / WIRE CHARGE (TAB 1) */}
      {isAddMaterialModalOpen && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto animate-fade-in font-sans">
          <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-[#111A2E] border border-slate-700 p-4 sm:p-5 shadow-2xl relative">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <Wrench className="w-4 h-4 text-cyan-400" />
                <span>+ Add Maintenance Material / Wire Charge</span>
              </h3>
              <button
                type="button"
                onClick={() => setIsAddMaterialModalOpen(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveMaterial} className="space-y-3.5 mt-4 text-xs">
              <div>
                <label className="block font-medium text-slate-300 mb-1">Select Hardware / Material</label>
                <select
                  value={materialForm.itemName}
                  onChange={(e) => {
                    const val = e.target.value;
                    let suggestedCost = 35;
                    if (val.includes('Drop Wire')) suggestedCost = 35;
                    else if (val.includes('Connector')) suggestedCost = 150;
                    else if (val.includes('Power Adapter')) suggestedCost = 650;
                    else if (val.includes('FAT') || val.includes('Box')) suggestedCost = 1200;
                    else if (val.includes('Patch Cord')) suggestedCost = 250;
                    setMaterialForm({
                      ...materialForm,
                      itemName: val,
                      unitCost: suggestedCost,
                    });
                  }}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                >
                  <option value="2-Core FTTH Drop Wire Cable">2-Core FTTH Drop Wire Cable (per meter)</option>
                  <option value="SC/UPC Fiber Fast Connector">SC/UPC Fiber Fast Connector (unit)</option>
                  <option value="12V 1.5A Replacement Power Adapter">12V 1.5A Replacement Power Adapter</option>
                  <option value="Fiber Termination Box (FAT / Rosette)">Fiber Termination Box (FAT / Rosette)</option>
                  <option value="FTTH Simplex Patch Cord 3m">FTTH Simplex Patch Cord 3m</option>
                  <option value="Custom">Custom Maintenance Charge...</option>
                </select>
              </div>

              {materialForm.itemName === 'Custom' && (
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Custom Item Description</label>
                  <input
                    type="text"
                    required
                    value={materialForm.customItemName}
                    onChange={(e) => setMaterialForm({ ...materialForm, customItemName: e.target.value })}
                    placeholder="e.g. Splicing Machine Service Charge"
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Quantity (Meters / Units)</label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={materialForm.quantity}
                    onChange={(e) => setMaterialForm({ ...materialForm, quantity: Number(e.target.value) })}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Unit Cost (PKR)</label>
                  <input
                    type="number"
                    min="0"
                    required
                    value={materialForm.unitCost}
                    onChange={(e) => setMaterialForm({ ...materialForm, unitCost: Number(e.target.value) })}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                  />
                </div>
              </div>

              <div>
                <label className="block font-medium text-slate-300 mb-1">Installed By (Field Agent)</label>
                <select
                  value={materialForm.installedByAgent}
                  onChange={(e) => setMaterialForm({ ...materialForm, installedByAgent: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                >
                  <option value="">-- Select Field Technician --</option>
                  {portalAgents.map((ag) => (
                    <option key={ag.id} value={ag.full_name}>
                      {ag.full_name} ({ag.area})
                    </option>
                  ))}
                </select>
              </div>

              {/* Total Charge & Append to Invoice Checkbox */}
              <div className="p-3 bg-slate-900 rounded-xl border border-slate-800 space-y-2">
                <div className="flex justify-between items-center text-xs font-mono">
                  <span className="text-slate-400">Total Material Charge:</span>
                  <span className="text-white font-bold text-sm">
                    {formatCurrency(Number(materialForm.quantity) * Number(materialForm.unitCost))}
                  </span>
                </div>

                <label className="flex items-center gap-2 cursor-pointer pt-2 border-t border-slate-800 text-xs">
                  <input
                    type="checkbox"
                    checked={materialForm.appendToInvoice}
                    onChange={(e) => setMaterialForm({ ...materialForm, appendToInvoice: e.target.checked })}
                    className="w-4 h-4 rounded text-cyan-600 focus:ring-0 bg-slate-800 border-slate-700 cursor-pointer"
                  />
                  <span className="text-slate-200">
                    Append charge to current unpaid invoice (increments balance due)
                  </span>
                </label>
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsAddMaterialModalOpen(false)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingMaterial}
                  className="px-5 py-2 bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold rounded-lg transition shadow flex items-center gap-1.5 cursor-pointer font-mono"
                >
                  {isSavingMaterial ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <span>Confirm &amp; Log Material</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 5: LOG NEW COMPLAINT TICKET (TAB 4) */}
      {isNewTicketModalOpen && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto animate-fade-in font-sans">
          <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-[#111A2E] border border-slate-700 p-4 sm:p-5 shadow-2xl relative">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <MessageSquareWarning className="w-4 h-4 text-amber-400" />
                <span>+ Log New Service Complaint Ticket</span>
              </h3>
              <button
                type="button"
                onClick={() => setIsNewTicketModalOpen(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveTicket} className="space-y-3.5 mt-4 text-xs">
              <div>
                <label className="block font-medium text-slate-300 mb-1">Issue / Fault Description</label>
                <textarea
                  rows={3}
                  required
                  value={ticketForm.issue}
                  onChange={(e) => setTicketForm({ ...ticketForm, issue: e.target.value })}
                  placeholder="Describe optical line problem, red LOS, high latency, or physical fiber break..."
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500 font-sans"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-300 mb-1">SLA Priority</label>
                  <select
                    value={ticketForm.priority}
                    onChange={(e) => setTicketForm({ ...ticketForm, priority: e.target.value as any })}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                  >
                    <option value="LOW">LOW</option>
                    <option value="MEDIUM">MEDIUM</option>
                    <option value="HIGH">HIGH</option>
                    <option value="CRITICAL">CRITICAL</option>
                  </select>
                </div>

                <div>
                  <label className="block font-medium text-slate-300 mb-1">Assign Field Agent</label>
                  <select
                    value={ticketForm.assignedAgentName}
                    onChange={(e) => setTicketForm({ ...ticketForm, assignedAgentName: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                  >
                    <option value="">-- Select Field Agent --</option>
                    {portalAgents.map((ag) => (
                      <option key={ag.id} value={ag.full_name}>
                        {ag.full_name} ({ag.area})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsNewTicketModalOpen(false)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingTicket}
                  className="px-5 py-2 bg-amber-600 hover:bg-amber-500 text-slate-950 font-bold rounded-lg transition shadow flex items-center gap-1.5 cursor-pointer font-mono"
                >
                  {isSavingTicket ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      <span>Dispatching...</span>
                    </>
                  ) : (
                    <span>Submit &amp; Dispatch</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 6: QUICK RECORD PAYMENT (TAB 2) */}
      {isRecordPaymentModalOpen &&
        selectedInvoiceForPayment &&
        typeof document !== 'undefined' &&
        ReactDOM.createPortal(
          <div
            style={{
              position: 'fixed',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              width: '100vw',
              height: '100dvh',
              zIndex: 999999,
            }}
            className="bg-black/85 backdrop-blur-sm flex items-center justify-center p-3 overflow-y-auto font-sans"
          >
            <div
              style={{ width: '100%', maxWidth: '390px', maxHeight: '88dvh' }}
              className="mobile-safe-modal overflow-y-auto overflow-x-hidden rounded-2xl p-4 box-border mx-auto bg-[#111A2E] border border-slate-700 shadow-2xl relative text-base"
            >
              <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-800 w-full min-w-0">
                <h3 className="text-base font-bold text-white flex items-center gap-2 min-w-0 truncate">
                  <DollarSign className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span className="truncate">Record Invoice Payment</span>
                </h3>
                <button
                  type="button"
                  onClick={() => setIsRecordPaymentModalOpen(false)}
                  className="text-slate-400 hover:text-white shrink-0 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="space-y-3.5 mt-4 w-full min-w-0">
                <div className="p-3 bg-slate-900 rounded-xl border border-slate-800 space-y-1.5 font-mono text-xs w-full min-w-0">
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Invoice:</span>
                    <span className="text-cyan-400 font-bold truncate">
                      #{selectedInvoiceForPayment.invoice_no}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Total Amount:</span>
                    <span className="text-white">
                      {formatCurrency(selectedInvoiceForPayment.amount)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Already Paid:</span>
                    <span className="text-emerald-400">
                      {formatCurrency(selectedInvoiceForPayment.paid_amount || 0)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2 pt-1 border-t border-slate-800 font-bold text-sm">
                    <span className="text-amber-400">Balance Due:</span>
                    <span className="text-amber-400">
                      {formatCurrency(
                        Math.max(
                          0,
                          Number(selectedInvoiceForPayment.amount) -
                            Number(selectedInvoiceForPayment.paid_amount || 0)
                        )
                      )}
                    </span>
                  </div>
                </div>

                <div className="w-full min-w-0">
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Payment Received (Rs.)
                  </label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={paymentAmountInput}
                    onChange={(e) => setPaymentAmountInput(e.target.value)}
                    className="w-full min-w-0 px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-white font-mono text-base focus:outline-none focus:border-cyan-500"
                  />
                </div>

                <div className="w-full min-w-0">
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Collecting Agent
                  </label>
                  <select
                    value={collectingAgentInput}
                    onChange={(e) => setCollectingAgentInput(e.target.value)}
                    className="w-full min-w-0 px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-white text-base focus:outline-none focus:border-cyan-500"
                  >
                    <option value="">-- Direct NOC / Bank --</option>
                    {portalAgents.map((ag) => (
                      <option key={ag.id} value={ag.id}>
                        {ag.full_name} ({ag.area})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="w-full min-w-0">
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Payment Method
                  </label>
                  <select
                    value={paymentModeInput}
                    onChange={(e) => setPaymentModeInput(e.target.value)}
                    className="w-full min-w-0 px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-white text-base focus:outline-none focus:border-cyan-500"
                  >
                    <option value="Cash Handover">Cash Handover</option>
                    <option value="JazzCash">JazzCash</option>
                    <option value="EasyPaisa">EasyPaisa</option>
                    <option value="Bank Transfer">Bank Transfer</option>
                  </select>
                </div>

                <div className="w-full min-w-0">
                  <label className="block text-xs font-medium text-emerald-300 mb-1">
                    Payment Received Date (PKT)
                  </label>
                  <input
                    type="date"
                    required
                    value={paymentDateInput}
                    onChange={(e) => setPaymentDateInput(e.target.value)}
                    className="w-full min-w-0 px-3 py-2 bg-slate-900 border border-emerald-700/70 rounded-xl text-emerald-200 font-mono text-base focus:outline-none focus:border-emerald-500"
                  />
                </div>

                {Number(selectedInvoiceForPayment.paid_amount || 0) +
                  (Number(paymentAmountInput) || 0) >=
                  Number(selectedInvoiceForPayment.amount || 0) &&
                  (() => {
                    const previewExp = previewNextCalendarMonthExpiry({
                      invoiceDueDateRaw: selectedInvoiceForPayment.due_date || null,
                      currentExpiryRaw:
                        user?.expiry_date || (user as any)?.next_billing_date || null,
                      referenceDate: paymentDateInput,
                      installationDate: user?.installation_date || null,
                      anchorDay: computeBillingAnchorDay(user || {}),
                      months: 1,
                    });
                    return (
                      <div className="rounded-xl border border-cyan-500/40 bg-cyan-950/35 px-3 py-2 space-y-0.5">
                        <div className="flex items-center gap-1.5 text-xs font-bold font-mono text-cyan-200">
                          <Calendar className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                          <span>New Expiry Date: {previewExp.expiryYmd} (+1 Calendar Month)</span>
                        </div>
                        <p className="text-[11px] text-slate-300 font-mono">
                          {previewExp.anchorSource === 'invoice_due_date'
                            ? `Extended +1M from invoice due date (${previewExp.baseYmd})`
                            : previewExp.anchorSource === 'current_expiry'
                            ? `Extended +1M from active expiry (${previewExp.baseYmd})`
                            : `Activated +1M from payment date (${previewExp.baseYmd})`}
                        </p>
                      </div>
                    );
                  })()}

                {Number(selectedInvoiceForPayment.paid_amount || 0) +
                  (Number(paymentAmountInput) || 0) >=
                  Number(selectedInvoiceForPayment.amount || 0) && (
                  <ResellerWalletGatePreview
                    resellerId={activeOwnerResellerId}
                    subscriberUsername={cleanUsername}
                    profileName={
                      selectedInvoiceForPayment.package_profile ||
                      selectedInvoiceForPayment.package_name ||
                      user?.original_package_profile ||
                      user?.package_profile_name ||
                      user?.package_speed ||
                      effectivePackage
                    }
                    actionLabel="renewal"
                    compact
                    onStatusChange={setPaymentWalletStatus}
                  />
                )}

                {String(selectedInvoiceForPayment.status || '').toUpperCase() === 'PAID' &&
                  Math.max(
                    0,
                    Number(selectedInvoiceForPayment.amount || 0) -
                      Number(selectedInvoiceForPayment.paid_amount || 0)
                  ) <= 0 && (
                    <div className="rounded-xl border border-amber-500/60 bg-amber-950/50 p-3 space-y-2">
                      <div className="flex items-start gap-2 text-xs text-amber-200 font-semibold">
                        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                        <span>
                          This invoice is already <strong>PAID</strong> with Rs. 0 balance. Recording another payment is blocked to prevent duplicate entries.
                        </span>
                      </div>
                      <label className="flex items-center gap-2 text-xs text-amber-100 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={allowExtraPaymentOnPaid}
                          onChange={(e) => setAllowExtraPaymentOnPaid(e.target.checked)}
                          className="w-4 h-4 rounded bg-slate-900 border-amber-600 text-amber-500 cursor-pointer"
                        />
                        <span>Explicitly allow extra / overpayment (won&apos;t double-bump expiry)</span>
                      </label>
                    </div>
                  )}

                {paymentWalletError && (
                  <div className="rounded-xl border border-rose-500/70 bg-rose-950/90 px-3 py-2.5 text-xs font-semibold text-rose-200 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                    <span>{paymentWalletError}</span>
                  </div>
                )}

                <div className="flex flex-col gap-2 pt-2 border-t border-slate-800 w-full min-w-0">
                  <button
                    type="button"
                    onClick={handleConfirmPayment}
                    disabled={
                      isSubmittingPayment ||
                      Number(paymentAmountInput) <= 0 ||
                      (String(selectedInvoiceForPayment.status || '').toUpperCase() === 'PAID' &&
                        Math.max(
                          0,
                          Number(selectedInvoiceForPayment.amount || 0) -
                            Number(selectedInvoiceForPayment.paid_amount || 0)
                        ) <= 0 &&
                        !allowExtraPaymentOnPaid) ||
                      Boolean(
                        Number(selectedInvoiceForPayment.paid_amount || 0) +
                          (Number(paymentAmountInput) || 0) >=
                          Number(selectedInvoiceForPayment.amount || 0) &&
                          paymentWalletStatus?.blocked
                      )
                    }
                    className="w-full min-w-0 py-3 px-4 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold rounded-xl text-base transition shadow flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    {isSubmittingPayment ? (
                      <>
                        <RefreshCw className="w-4 h-4 shrink-0 animate-spin" />
                        <span>Saving Payment...</span>
                      </>
                    ) : Number(selectedInvoiceForPayment.paid_amount || 0) +
                      (Number(paymentAmountInput) || 0) >=
                      Number(selectedInvoiceForPayment.amount || 0) &&
                    paymentWalletStatus?.blocked ? (
                      <>
                        <AlertTriangle className="w-4 h-4 shrink-0" />
                        <span>Wallet Payment Gate Blocked</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span>Confirm &amp; Save Payment</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={isSubmittingPayment}
                    onClick={() => {
                      setPaymentWalletError(null);
                      setAllowExtraPaymentOnPaid(false);
                      setIsRecordPaymentModalOpen(false);
                    }}
                    className="w-full min-w-0 py-2.5 px-4 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-300 rounded-xl text-base transition cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* MODAL 7: EDIT MATERIAL / HARDWARE LOG ENTRY (TAB 1) */}
      {materialToEdit &&
        typeof document !== 'undefined' &&
        ReactDOM.createPortal(
          <div className="fixed inset-0 z-[999999] flex items-center justify-center bg-black/80 backdrop-blur-sm p-3 overflow-y-auto font-sans">
            <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto rounded-2xl box-border bg-[#111A2E] border border-indigo-700/70 p-4 sm:p-5 shadow-2xl relative">
              <div className="flex items-center justify-between pb-3 border-b border-slate-800">
                <h3 className="text-sm font-bold text-white flex items-center gap-2">
                  <Edit className="w-4 h-4 text-indigo-400" />
                  <span>Edit Material &amp; Hardware Log</span>
                </h3>
                <button
                  type="button"
                  onClick={() => setMaterialToEdit(null)}
                  className="text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <form onSubmit={handleUpdateMaterial} className="space-y-3.5 mt-4 text-xs">
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Item Name</label>
                  <input
                    type="text"
                    required
                    value={editMaterialForm.itemName}
                    onChange={(e) => setEditMaterialForm({ ...editMaterialForm, itemName: e.target.value })}
                    placeholder="e.g. 2-Core FTTH Drop Wire Cable"
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Quantity (Meters / Units)</label>
                    <input
                      type="number"
                      min="1"
                      step="any"
                      required
                      value={editMaterialForm.quantity}
                      onChange={(e) =>
                        setEditMaterialForm({ ...editMaterialForm, quantity: Number(e.target.value) })
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Unit Cost ({currencySymbol})</label>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      required
                      value={editMaterialForm.unitCost}
                      onChange={(e) =>
                        setEditMaterialForm({ ...editMaterialForm, unitCost: Number(e.target.value) })
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Installed By (Agent)</label>
                    <select
                      value={editMaterialForm.installedByAgent}
                      onChange={(e) =>
                        setEditMaterialForm({ ...editMaterialForm, installedByAgent: e.target.value })
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                    >
                      <option value="">-- Field Technician / NOC --</option>
                      {editMaterialForm.installedByAgent &&
                        !portalAgents.some((ag) => ag.full_name === editMaterialForm.installedByAgent) && (
                          <option value={editMaterialForm.installedByAgent}>
                            {editMaterialForm.installedByAgent}
                          </option>
                        )}
                      {portalAgents.map((ag) => (
                        <option key={ag.id} value={ag.full_name}>
                          {ag.full_name} {ag.area ? `(${ag.area})` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Date</label>
                    <input
                      type="date"
                      required
                      value={editMaterialForm.date}
                      onChange={(e) => setEditMaterialForm({ ...editMaterialForm, date: e.target.value })}
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>

                <div className="p-3 bg-slate-900 rounded-xl border border-slate-800 space-y-1.5">
                  <div className="flex justify-between items-center font-mono">
                    <span className="text-slate-400">Recalculated Total Charge:</span>
                    <span className="text-cyan-300 font-bold text-sm">
                      {formatCurrency(
                        (Number(editMaterialForm.quantity) || 0) * (Number(editMaterialForm.unitCost) || 0)
                      )}
                    </span>
                  </div>
                  {materialToEdit.added_to_invoice && (
                    <p className="text-[11px] text-emerald-300/90 flex items-center gap-1.5 pt-1 border-t border-slate-800">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      <span>
                        Billed item: any linked unpaid <strong className="font-mono">INV-MAT-*</strong> invoice will auto-recalculate to match.
                      </span>
                    </p>
                  )}
                </div>

                {editMaterialError && (
                  <div className="rounded-xl border border-rose-500/70 bg-rose-950/90 px-3 py-2.5 text-xs font-semibold text-rose-200 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                    <span>{editMaterialError}</span>
                  </div>
                )}

                <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                  <button
                    type="button"
                    onClick={() => {
                      setEditMaterialError(null);
                      setMaterialToEdit(null);
                    }}
                    className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isUpdatingMaterial}
                    className="px-5 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-bold rounded-lg transition shadow flex items-center gap-1.5 cursor-pointer"
                  >
                    {isUpdatingMaterial ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Saving...</span>
                      </>
                    ) : (
                      <span>Save Material Changes</span>
                    )}
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )}

      {/* MODAL 8: DELETE MATERIAL CONFIRMATION (TAB 1) */}
      {materialToDelete &&
        typeof document !== 'undefined' &&
        ReactDOM.createPortal(
          <div className="fixed inset-0 z-[999999] flex items-center justify-center bg-black/80 backdrop-blur-sm p-3 overflow-y-auto font-sans">
            <div className="w-[95vw] sm:w-full max-w-md mx-auto rounded-2xl box-border bg-[#111A2E] border border-rose-800/80 p-5 shadow-2xl space-y-4">
              <div className="flex items-center gap-3 pb-3 border-b border-slate-800">
                <div className="p-2.5 bg-rose-950 border border-rose-700 text-rose-400 rounded-xl shrink-0">
                  <Trash2 className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-base font-bold text-white">Delete Material Entry?</h3>
                  <p className="text-xs text-rose-300 font-mono truncate">{materialToDelete.item_name}</p>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-xs font-mono space-y-1">
                <div className="flex justify-between">
                  <span className="text-slate-400">Quantity × Unit Cost:</span>
                  <span className="text-white">
                    {materialToDelete.quantity} × {formatCurrency(materialToDelete.unit_cost)}
                  </span>
                </div>
                <div className="flex justify-between font-bold">
                  <span className="text-slate-400">Total Charge:</span>
                  <span className="text-rose-300">
                    {formatCurrency(Number(materialToDelete.quantity) * Number(materialToDelete.unit_cost))}
                  </span>
                </div>
              </div>

              <p className="text-xs text-slate-300 leading-relaxed">
                This permanently removes the material row from <code className="text-cyan-300">subscriber_inventory_logs</code>.
                {materialToDelete.added_to_invoice && (
                  <>
                    {' '}
                    Because this item was billed, any linked unpaid <strong className="text-white font-mono">INV-MAT-*</strong> invoice will automatically recalculate (or be removed if no billed items remain and Rs. 0 is paid).
                  </>
                )}
              </p>

              {deleteMaterialError && (
                <div className="rounded-xl border border-rose-500/70 bg-rose-950/90 px-3 py-2.5 text-xs font-semibold text-rose-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{deleteMaterialError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    setDeleteMaterialError(null);
                    setMaterialToDelete(null);
                  }}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-xs transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleDeleteMaterial}
                  disabled={isDeletingMaterial}
                  className="px-4 py-2 bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white font-bold rounded-lg text-xs transition flex items-center gap-1.5 cursor-pointer"
                >
                  {isDeletingMaterial ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Deleting...</span>
                    </>
                  ) : (
                    <span>Delete Material</span>
                  )}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* MODAL 9: EDIT INVOICE MODAL (TAB 2) */}
      {invoiceToEdit &&
        typeof document !== 'undefined' &&
        ReactDOM.createPortal(
          <div className="fixed inset-0 z-[999999] flex items-center justify-center bg-black/80 backdrop-blur-sm p-3 overflow-y-auto font-sans">
            <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto rounded-2xl box-border bg-[#111A2E] border border-indigo-700/70 p-4 sm:p-5 shadow-2xl relative">
              <div className="flex items-center justify-between pb-3 border-b border-slate-800">
                <div>
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <Edit className="w-4 h-4 text-indigo-400" />
                    <span>Edit Invoice Details</span>
                  </h3>
                  <p className="text-[11px] font-mono text-cyan-400 mt-0.5">
                    #{invoiceToEdit.invoice_no} • @{cleanUsername}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setEditInvoiceError(null);
                    setInvoiceToEdit(null);
                  }}
                  className="text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <form onSubmit={handleUpdateInvoice} className="space-y-3.5 mt-4 text-xs">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Amount ({currencySymbol})</label>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      required
                      value={editInvoiceForm.amount}
                      onChange={(e) =>
                        setEditInvoiceForm({ ...editInvoiceForm, amount: Number(e.target.value) })
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Due Date</label>
                    <input
                      type="date"
                      required
                      value={editInvoiceForm.dueDate}
                      onChange={(e) =>
                        setEditInvoiceForm({ ...editInvoiceForm, dueDate: e.target.value })
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Status</label>
                    <select
                      value={editInvoiceForm.status}
                      onChange={(e) =>
                        setEditInvoiceForm({
                          ...editInvoiceForm,
                          status: e.target.value as 'DUE' | 'PARTIAL' | 'PAID' | 'OVERDUE',
                        })
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                    >
                      <option value="DUE">DUE</option>
                      <option value="PARTIAL">PARTIAL</option>
                      <option value="PAID">PAID</option>
                      <option value="OVERDUE">OVERDUE</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Assigned Agent</label>
                    <select
                      value={editInvoiceForm.assignedAgentId}
                      onChange={(e) =>
                        setEditInvoiceForm({ ...editInvoiceForm, assignedAgentId: e.target.value })
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                    >
                      <option value="">-- Unassigned --</option>
                      {portalAgents.map((ag) => (
                        <option key={ag.id} value={ag.id}>
                          {ag.full_name} {ag.area ? `(${ag.area})` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {(editInvoiceForm.status === 'PAID' || editInvoiceForm.status === 'PARTIAL') && (
                  <div>
                    <label className="block font-medium text-emerald-300 mb-1">
                      Payment Received Date (PKT)
                    </label>
                    <input
                      type="date"
                      required
                      value={editInvoiceForm.paymentDate}
                      onChange={(e) =>
                        setEditInvoiceForm({ ...editInvoiceForm, paymentDate: e.target.value })
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-emerald-700/70 rounded-lg text-emerald-200 font-mono focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                )}

                <div>
                  <label className="block font-medium text-slate-300 mb-1">Notes</label>
                  <textarea
                    rows={2}
                    value={editInvoiceForm.notes}
                    onChange={(e) => setEditInvoiceForm({ ...editInvoiceForm, notes: e.target.value })}
                    placeholder="Optional billing adjustment note or remark..."
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>

                {editInvoiceForm.status === 'PAID' &&
                  String(invoiceToEdit.status || '').toUpperCase() !== 'PAID' && (
                    <ResellerWalletGatePreview
                      resellerId={activeOwnerResellerId}
                      subscriberUsername={cleanUsername}
                      profileName={
                        invoiceToEdit.package_profile ||
                        invoiceToEdit.package_name ||
                        user?.original_package_profile ||
                        user?.package_profile_name ||
                        user?.package_speed ||
                        effectivePackage
                      }
                      actionLabel="renewal"
                      compact
                      onStatusChange={setEditInvoiceWalletStatus}
                    />
                  )}

                {editInvoiceError && (
                  <div className="rounded-xl border border-rose-500/70 bg-rose-950/90 px-3 py-2.5 text-xs font-semibold text-rose-200 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                    <span>{editInvoiceError}</span>
                  </div>
                )}

                <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                  <button
                    type="button"
                    onClick={() => {
                      setEditInvoiceError(null);
                      setInvoiceToEdit(null);
                    }}
                    className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={
                      isUpdatingInvoice ||
                      Boolean(
                        editInvoiceForm.status === 'PAID' &&
                          String(invoiceToEdit.status || '').toUpperCase() !== 'PAID' &&
                          editInvoiceWalletStatus?.blocked
                      )
                    }
                    className="px-5 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-bold rounded-lg transition shadow flex items-center gap-1.5 cursor-pointer"
                  >
                    {isUpdatingInvoice ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Saving...</span>
                      </>
                    ) : (
                      <span>Save Invoice</span>
                    )}
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )}

      {/* MODAL 10: DELETE INVOICE CONFIRMATION (TAB 2) */}
      {invoiceToDelete &&
        typeof document !== 'undefined' &&
        ReactDOM.createPortal(
          (() => {
            const linkedTxs = transactions.filter((t) => t.invoice_id === invoiceToDelete.id);
            return (
              <div className="fixed inset-0 z-[999999] flex items-center justify-center bg-black/80 backdrop-blur-sm p-3 overflow-y-auto font-sans">
                <div className="w-[95vw] sm:w-full max-w-md mx-auto rounded-2xl box-border bg-[#111A2E] border border-rose-800/80 p-5 shadow-2xl space-y-4">
                  <div className="flex items-center gap-3 pb-3 border-b border-slate-800">
                    <div className="p-2.5 bg-rose-950 border border-rose-700 text-rose-400 rounded-xl shrink-0">
                      <Trash2 className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-base font-bold text-white">
                        Delete Invoice {invoiceToDelete.invoice_no}?
                      </h3>
                      <p className="text-xs text-rose-300 font-mono truncate">@{cleanUsername}</p>
                    </div>
                  </div>

                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-xs font-mono space-y-1">
                    <div className="flex justify-between">
                      <span className="text-slate-400">Invoice Amount:</span>
                      <span className="text-white font-bold">{formatCurrency(invoiceToDelete.amount)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Paid Recorded:</span>
                      <span className="text-emerald-400">
                        {formatCurrency(invoiceToDelete.paid_amount || 0)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Linked Receipts:</span>
                      <span className="text-amber-300">{linkedTxs.length} payment transaction(s)</span>
                    </div>
                  </div>

                  {linkedTxs.length > 0 && (
                    <label className="flex items-start gap-2.5 p-3 rounded-xl bg-rose-950/30 border border-rose-800/60 cursor-pointer text-xs">
                      <input
                        type="checkbox"
                        checked={deleteLinkedPayments}
                        onChange={(e) => setDeleteLinkedPayments(e.target.checked)}
                        className="mt-0.5 w-4 h-4 rounded bg-slate-900 border-slate-700 text-rose-600 cursor-pointer"
                      />
                      <span className="text-rose-200 leading-relaxed">
                        Also delete <strong>{linkedTxs.length}</strong> linked receipt(s) from{' '}
                        <code className="text-cyan-300">payment_transactions</code> so the subscriber&apos;s balance and receipt ledger stay in sync.
                      </span>
                    </label>
                  )}

                  {String(invoiceToDelete.status || '').toUpperCase() === 'PAID' && (
                    <div className="p-3 rounded-xl bg-amber-950/35 border border-amber-700/60 text-xs text-amber-200 leading-relaxed flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                      <span>
                        This invoice is <strong>PAID</strong>. Deleting it will automatically roll back{' '}
                        <strong className="text-white">@{cleanUsername}</strong>&apos;s validity (
                        {(invoiceToDelete as any).previous_expiry_date
                          ? `back to ${(invoiceToDelete as any).previous_expiry_date}`
                          : '-1 calendar month'}
                        ), re-sync MikroTik expiry state, and void linked receipts.
                      </span>
                    </div>
                  )}

                  <p className="text-xs text-slate-400">
                    This action permanently deletes the invoice and immediately updates the subscriber&apos;s KPI totals and outstanding balance.
                  </p>

                  {deleteInvoiceError && (
                    <div className="rounded-xl border border-rose-500/70 bg-rose-950/90 px-3 py-2.5 text-xs font-semibold text-rose-200 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                      <span>{deleteInvoiceError}</span>
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                    <button
                      type="button"
                      onClick={() => {
                        setDeleteInvoiceError(null);
                        setInvoiceToDelete(null);
                      }}
                      className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-xs transition cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleDeleteInvoice}
                      disabled={isDeletingInvoice}
                      className="px-4 py-2 bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white font-bold rounded-lg text-xs transition flex items-center gap-1.5 cursor-pointer"
                    >
                      {isDeletingInvoice ? (
                        <>
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          <span>Deleting...</span>
                        </>
                      ) : (
                        <span>Delete Invoice</span>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            );
          })(),
          document.body
        )}

      {/* MODAL 11: MANUAL ACTIVATE / RECHARGE WITH CUSTOM EXPIRY DATE PICKER */}
      {isManualRechargeModalOpen &&
        typeof document !== 'undefined' &&
        ReactDOM.createPortal(
          <div className="fixed inset-0 z-[999999] flex items-center justify-center bg-black/80 backdrop-blur-sm p-3 overflow-y-auto font-sans">
            <div className="w-[95vw] sm:w-full max-w-md mx-auto rounded-2xl box-border bg-[#111A2E] border border-emerald-700/70 p-5 shadow-2xl space-y-4">
              <div className="flex items-center justify-between pb-3 border-b border-slate-800">
                <div className="flex items-center gap-2.5">
                  <div className="p-2 bg-emerald-950 border border-emerald-700 text-emerald-400 rounded-xl">
                    <Zap className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-white">Manual Activate / Recharge</h3>
                    <p className="text-[11px] text-slate-400 font-mono">
                      @{cleanUsername} &bull; {effectivePackage}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setIsManualRechargeModalOpen(false)}
                  className="text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <form onSubmit={handleConfirmManualRecharge} className="space-y-4 text-xs">
                <div className="p-3 rounded-xl bg-slate-900/90 border border-slate-800 space-y-1.5 font-mono">
                  <div className="flex justify-between">
                    <span className="text-slate-400 font-sans">Current Expiry:</span>
                    <span className="text-amber-300 font-semibold">
                      {extractYmdString(user?.expiry_date) || 'Not set / Expired'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400 font-sans">Target MikroTik Profile:</span>
                    <span className="text-cyan-300 font-semibold">
                      {user?.original_package_profile ||
                        user?.package_profile_name ||
                        user?.package_name ||
                        effectivePackage}
                    </span>
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="block font-semibold text-emerald-300">
                    Custom Expiry / Activation Date *
                  </label>
                  <input
                    type="date"
                    required
                    value={manualRechargeCustomDate}
                    onChange={(e) => {
                      setManualRechargeCustomDate(e.target.value);
                      setManualRechargeError(null);
                    }}
                    className="w-full px-3 py-2.5 bg-slate-950 border border-emerald-600/60 rounded-xl text-white font-mono text-sm focus:outline-none focus:border-emerald-400"
                  />

                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    <span className="text-[10px] text-slate-400 mr-1">Quick Presets:</span>
                    {[
                      { label: '+15 Days', opts: { days: 15 } },
                      { label: '+1 Month', opts: { months: 1 } },
                      { label: '+2 Months', opts: { months: 2 } },
                      { label: '+3 Months', opts: { months: 3 } },
                    ].map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => applyManualRechargePreset(preset.opts)}
                        className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-emerald-950 border border-slate-700 hover:border-emerald-500 text-slate-200 hover:text-emerald-300 font-mono text-[11px] transition cursor-pointer"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                  {(() => {
                    const oneMonthPreview = previewNextCalendarMonthExpiry({
                      currentExpiryRaw:
                        user?.expiry_date || (user as any)?.next_billing_date || null,
                      referenceDate: getTodayPktDateKey(),
                      installationDate: user?.installation_date || null,
                      anchorDay: computeBillingAnchorDay(user || {}),
                      months: 1,
                    });
                    const displayExpiry = manualRechargeCustomDate || oneMonthPreview.expiryYmd;
                    const suffixLabel =
                      displayExpiry === oneMonthPreview.expiryYmd
                        ? '(+1 Calendar Month)'
                        : '(Custom Expiry Date)';
                    return (
                      <div className="rounded-xl border border-emerald-500/40 bg-emerald-950/35 px-3 py-2 space-y-0.5">
                        <div className="flex items-center gap-1.5 text-xs font-bold font-mono text-emerald-200">
                          <Calendar className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          <span>
                            New Expiry Date: {displayExpiry} {suffixLabel}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-300 font-mono">
                          {oneMonthPreview.anchorSource === 'current_expiry'
                            ? `Active expiry (${oneMonthPreview.baseYmd}) + 1 Calendar Month = ${oneMonthPreview.expiryYmd}`
                            : `Recharge date (${oneMonthPreview.baseYmd}) + 1 Calendar Month = ${oneMonthPreview.expiryYmd}`}
                        </p>
                      </div>
                    );
                  })()}
                </div>

                {manualRechargeError && (
                  <div className="rounded-xl border border-rose-500/70 bg-rose-950/90 px-3 py-2.5 text-xs font-semibold text-rose-200 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                    <span>{manualRechargeError}</span>
                  </div>
                )}

                <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                  <button
                    type="button"
                    onClick={() => setIsManualRechargeModalOpen(false)}
                    disabled={isManualRecharging}
                    className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg font-medium transition cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isManualRecharging}
                    className="px-5 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-slate-950 font-bold rounded-lg transition shadow flex items-center gap-1.5 cursor-pointer"
                  >
                    <Zap className={`w-3.5 h-3.5 ${isManualRecharging ? 'animate-spin' : ''}`} />
                    <span>
                      {isManualRecharging
                        ? 'Activating...'
                        : `Activate Until ${manualRechargeCustomDate || '...'}`}
                    </span>
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )}

      {/* Modal: Generate Invoice for Current Locked Subscriber */}
      <CreateInvoiceModal
        isOpen={isGenerateInvoiceModalOpen}
        onClose={() => setIsGenerateInvoiceModalOpen(false)}
        defaultCustomerId={cleanUsername}
        defaultSubscriberUsername={cleanUsername}
        onSuccess={() => {
          showToast('Invoice created successfully');
          fetchAllProfileData();
        }}
      />

      {/* Modal: Mid-Cycle Upgrade / Downgrade Plan */}
      <ChangePlanModal
        isOpen={isChangePlanModalOpen}
        onClose={() => setIsChangePlanModalOpen(false)}
        subscriber={user}
        liveSecretProfile={liveSecretProfile}
        activeRouter={activeRouter}
        onSuccess={(res) => {
          showToast(res?.message || `Plan updated for @${cleanUsername}`);
          fetchAllProfileData();
        }}
      />

      {/* Modal: Edit Complaint Ticket */}
      <EditTicketModal
        ticket={editingTicket}
        isOpen={Boolean(editingTicket)}
        onClose={() => setEditingTicket(null)}
        onTicketUpdated={() => {
          showToast('Complaint updated successfully');
          fetchAllProfileData();
        }}
      />

      {/* Modal: Confirm Delete Complaint Ticket */}
      {deletingTicket && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto animate-fade-in">
          <div className="w-[95vw] sm:w-full max-w-md mx-auto my-auto rounded-2xl box-border bg-slate-900 border border-rose-800/80 p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2 text-rose-400">
                <Trash2 className="w-5 h-5" />
                <h3 className="text-base font-bold text-white">Delete Complaint Ticket?</h3>
              </div>
              <button
                type="button"
                onClick={() => setDeletingTicket(null)}
                disabled={isDeletingTicket}
                className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-300">
              Delete ticket <strong className="font-mono text-white">{deletingTicket.ticket_no}</strong> ({deletingTicket.issue})?
            </p>
            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setDeletingTicket(null)}
                disabled={isDeletingTicket}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeletingTicket}
                onClick={async () => {
                  setIsDeletingTicket(true);
                  try {
                    await deleteComplaintTicket(deletingTicket.id, deletingTicket.ticket_no);
                    setTickets((prev) => prev.filter((item) => item.id !== deletingTicket.id));
                    setDeletingTicket(null);
                    showToast(`Complaint ${deletingTicket.ticket_no} deleted`);
                  } catch (err: any) {
                    showToast(err?.message || 'Failed to delete complaint', 'error');
                  } finally {
                    setIsDeletingTicket(false);
                  }
                }}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{isDeletingTicket ? 'Deleting...' : 'Delete Complaint'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 12: EDIT PAYMENT TRANSACTION (TAB 2) */}
      {txToEdit &&
        typeof document !== 'undefined' &&
        ReactDOM.createPortal(
          <div className="fixed inset-0 z-[999999] flex items-center justify-center bg-black/80 backdrop-blur-sm p-3 overflow-y-auto font-sans">
            <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto rounded-2xl box-border bg-[#111A2E] border border-indigo-700/70 p-4 sm:p-5 shadow-2xl relative">
              <div className="flex items-center justify-between pb-3 border-b border-slate-800">
                <div>
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <Edit className="w-4 h-4 text-indigo-400" />
                    <span>Edit Payment Transaction</span>
                  </h3>
                  <p className="text-[11px] font-mono text-cyan-400 mt-0.5">
                    @{cleanUsername}
                    {(() => {
                      const linked = invoices.find((i) => i.id === txToEdit.invoice_id);
                      return linked?.invoice_no ? ` • #${linked.invoice_no}` : '';
                    })()}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={isUpdatingTx}
                  onClick={() => {
                    setEditTxError(null);
                    setTxToEdit(null);
                  }}
                  className="text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <form onSubmit={handleUpdateTx} className="space-y-3.5 mt-4 text-xs">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">
                      Amount Paid ({currencySymbol})
                    </label>
                    <input
                      type="number"
                      min="1"
                      step="any"
                      required
                      value={editTxForm.amountPaid}
                      onChange={(e) =>
                        setEditTxForm({ ...editTxForm, amountPaid: Number(e.target.value) })
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-emerald-300 mb-1">
                      Receipt Date (PKT)
                    </label>
                    <input
                      type="date"
                      required
                      value={editTxForm.paymentDate}
                      onChange={(e) =>
                        setEditTxForm({ ...editTxForm, paymentDate: e.target.value })
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-emerald-700/70 rounded-lg text-emerald-200 font-mono focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Payment Method</label>
                    <select
                      value={editTxForm.paymentMode}
                      onChange={(e) =>
                        setEditTxForm({ ...editTxForm, paymentMode: e.target.value })
                      }
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                    >
                      <option value="Cash Handover">Cash Handover</option>
                      <option value="JazzCash">JazzCash</option>
                      <option value="EasyPaisa">EasyPaisa</option>
                      <option value="Bank Transfer">Bank Transfer</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-300 mb-1">Collected By</label>
                    <select
                      value={editTxForm.collectedById}
                      onChange={(e) => {
                        const cid = e.target.value;
                        const found = portalAgents.find((a) => a.id === cid);
                        setEditTxForm({
                          ...editTxForm,
                          collectedById: cid,
                          collectedByName: found ? found.full_name : 'NOC Billing Desk',
                        });
                      }}
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                    >
                      <option value="">-- Direct NOC / Bank --</option>
                      {portalAgents.map((ag) => (
                        <option key={ag.id} value={ag.id}>
                          {ag.full_name} {ag.area ? `(${ag.area})` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block font-medium text-slate-300 mb-1">Notes</label>
                  <textarea
                    rows={2}
                    value={editTxForm.notes}
                    onChange={(e) => setEditTxForm({ ...editTxForm, notes: e.target.value })}
                    placeholder="Payment remark or reference..."
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>

                <div className="p-3 rounded-xl bg-slate-900/90 border border-slate-800 space-y-2">
                  <label className="flex items-center gap-2 text-xs text-cyan-200 font-semibold cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editTxForm.adjustExpiry}
                      onChange={(e) =>
                        setEditTxForm({ ...editTxForm, adjustExpiry: e.target.checked })
                      }
                      className="w-4 h-4 rounded bg-slate-900 border-slate-700 text-cyan-500 cursor-pointer"
                    />
                    <span>Also adjust subscriber expiry date (Valid / Due)</span>
                  </label>
                  {editTxForm.adjustExpiry && (
                    <div>
                      <label className="block text-[11px] font-mono text-slate-400 mb-1">
                        Subscriber Expiry Date (YYYY-MM-DD)
                      </label>
                      <input
                        type="date"
                        required={editTxForm.adjustExpiry}
                        value={editTxForm.expiryDate}
                        onChange={(e) =>
                          setEditTxForm({ ...editTxForm, expiryDate: e.target.value })
                        }
                        className="w-full px-3 py-2 bg-slate-950 border border-cyan-700/70 rounded-lg text-cyan-200 font-mono focus:outline-none focus:border-cyan-500"
                      />
                    </div>
                  )}
                </div>

                {editTxError && (
                  <div className="rounded-xl border border-rose-500/70 bg-rose-950/90 px-3 py-2.5 text-xs font-semibold text-rose-200 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                    <span>{editTxError}</span>
                  </div>
                )}

                <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                  <button
                    type="button"
                    disabled={isUpdatingTx}
                    onClick={() => {
                      setEditTxError(null);
                      setTxToEdit(null);
                    }}
                    className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isUpdatingTx}
                    className="px-5 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-bold rounded-lg transition shadow flex items-center gap-1.5 cursor-pointer"
                  >
                    {isUpdatingTx ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Saving...</span>
                      </>
                    ) : (
                      <span>Save Payment Changes</span>
                    )}
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )}

      {/* MODAL 13: DELETE PAYMENT TRANSACTION CONFIRMATION (TAB 2) */}
      {txToDelete &&
        typeof document !== 'undefined' &&
        ReactDOM.createPortal(
          (() => {
            const linkedInv = invoices.find((i) => i.id === txToDelete.invoice_id);
            return (
              <div className="fixed inset-0 z-[999999] flex items-center justify-center bg-black/80 backdrop-blur-sm p-3 overflow-y-auto font-sans">
                <div className="w-[95vw] sm:w-full max-w-md mx-auto rounded-2xl box-border bg-[#111A2E] border border-rose-800/80 p-5 shadow-2xl space-y-4">
                  <div className="flex items-center gap-3 pb-3 border-b border-slate-800">
                    <div className="p-2.5 bg-rose-950 border border-rose-700 text-rose-400 rounded-xl shrink-0">
                      <Trash2 className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-base font-bold text-white">
                        Delete Payment Receipt?
                      </h3>
                      <p className="text-xs text-rose-300 font-mono truncate">
                        @{cleanUsername}
                        {linkedInv?.invoice_no ? ` • #${linkedInv.invoice_no}` : ''}
                      </p>
                    </div>
                  </div>

                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-xs font-mono space-y-1">
                    <div className="flex justify-between">
                      <span className="text-slate-400">Amount Paid:</span>
                      <span className="text-emerald-400 font-bold">
                        {formatCurrency(txToDelete.amount_paid)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Payment Mode:</span>
                      <span className="text-white">
                        {txToDelete.payment_mode || txToDelete.payment_method || 'Cash Handover'}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Collected By:</span>
                      <span className="text-cyan-300">
                        {txToDelete.collected_by_name || 'NOC Billing'}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-400">Receipt Date:</span>
                      <span className="text-slate-300">
                        {toPktDateKey(txToDelete.payment_date || txToDelete.created_at) || 'N/A'}
                      </span>
                    </div>
                  </div>

                  <div className="p-3 rounded-xl bg-amber-950/35 border border-amber-700/60 text-xs text-amber-200 leading-relaxed flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    <span>
                      Deleting this row removes it from <code className="text-cyan-300">payment_transactions</code>, recalculates the linked invoice&apos;s Paid / Balance / Status, reconciles agent cash-in-hand, and automatically rolls back subscriber validity if the invoice reverts or was double-extended.
                    </span>
                  </div>

                  {deleteTxError && (
                    <div className="rounded-xl border border-rose-500/70 bg-rose-950/90 px-3 py-2.5 text-xs font-semibold text-rose-200 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                      <span>{deleteTxError}</span>
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                    <button
                      type="button"
                      disabled={isDeletingTx}
                      onClick={() => {
                        setDeleteTxError(null);
                        setTxToDelete(null);
                      }}
                      className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-xs transition cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleDeleteTx}
                      disabled={isDeletingTx}
                      className="px-4 py-2 bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white font-bold rounded-lg text-xs transition flex items-center gap-1.5 cursor-pointer"
                    >
                      {isDeletingTx ? (
                        <>
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          <span>Deleting...</span>
                        </>
                      ) : (
                        <span>Delete Receipt &amp; Roll Back</span>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            );
          })(),
          document.body
        )}
    </div>
  );
};

export default SubscriberProfileView;
