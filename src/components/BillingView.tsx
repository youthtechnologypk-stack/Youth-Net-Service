import React, { useState, useEffect, useMemo, useRef } from 'react';
import ReactDOM from 'react-dom';
import {
  CreditCard,
  Plus,
  Search,
  Filter,
  CheckCircle2,
  Clock,
  AlertCircle,
  AlertTriangle,
  FileText,
  DollarSign,
  Download,
  FileSpreadsheet,
  FastForward,
  Printer,
  X,
  User,
  Calendar,
  Layers,
  ChevronDown,
  RefreshCw,
  Timer,
  Users,
  Edit2,
  Trash2,
  Landmark,
  MessageSquare,
  MessageCircle,
  Send,
  Copy,
  Check,
  Loader2,
  StopCircle,
  Sliders,
} from 'lucide-react';
import {
  supabase,
  SupabaseInvoice,
  SupabasePortalUser,
  SupabasePaymentTransaction,
  SupabasePaymentAccount,
  SupabaseWhatsappBillingConfig,
  resolveSubscriberDiscountAmount,
} from '../services/supabaseClient';
import { useISP } from '../context/ISPContext';
import { useCurrency } from '../context/CurrencyContext';
import { SystemRole, UserAccount } from '../types/auth';
import { CreateInvoiceModal } from './CreateInvoiceModal';
import { ChangePlanModal } from './ChangePlanModal';
import { readSubscriberCreditBalance, readSubscriberScheduledPlan } from '../lib/planChange';
import { DateFilterToolbar } from './DateFilterToolbar';
import { ReceivingVsDuesChart } from './ReceivingVsDuesChart';
import { WhatsAppBillingCenter } from './WhatsAppBillingCenter';
import {
  DateFilterState,
  createDefaultDateFilter,
  describeDateFilter,
  formatShortPktDate,
  getInvoicePaymentDateKey,
  getTodayPktDateKey,
  isValidYmdDate,
  matchesDateFilter,
  pktYmdToIsoTimestamp,
} from '../lib/dateFilter';
import {
  recordInvoicePaymentViaApi,
  updatePaymentReceivedDateViaApi,
} from '../lib/invoicePaymentClient';
import {
  BillingExcelExportMode,
  exportBillingWorkbookToExcel,
} from '../lib/billingExcelExport';
import {
  restoreSubscriberOnInvoicePaid,
  enforce31DayAutoExpiry,
  triggerAutoExpirySweep,
  addCalendarMonthDateString,
  bulkReceivePayments,
  fetchLiveMikrotikProfilesAndSecrets,
  safeInsertInvoiceInSupabase,
  safeUpdateInvoiceInSupabase,
  syncSubscriberPackageAndRestoreIfPaid,
  generateNextMonthBillOnShift,
  runAutoBillingCycleClient,
  fetchAutoBillingCronStatus,
  type AutoBillingCronStatus,
} from '../lib/billingAndNetwork';
import {
  previewNextCalendarMonthExpiry,
  resolveInstallationAnchorDay,
} from '../lib/calendarMonth';
import {
  buildLiveMikrotikPlanOptions,
  resolvePreselectedInvoiceProfile,
} from '../lib/mikrotikProfileSync';
import { BulkReceiveAmountModal } from './BulkReceiveAmountModal';
import {
  DEFAULT_SUPPORT_WHATSAPP,
  WHATSAPP_CONFIG_UPDATED_EVENT,
  buildPreExpiryReminderMessage,
  buildPreExpiryReminderQueue,
  computeDaysUntilDate,
  fetchPaymentAccounts,
  fetchWhatsappBillingConfig,
  getDefaultWhatsappConfig,
} from '../lib/whatsappBilling';
import {
  dispatchDualPaymentReceiptWhatsApp,
  formatWhatsAppDisplayPhone,
  isValidWhatsAppPhone,
  loadPersistedWhatsAppGatewayUrl,
  triggerAutoWhatsAppNotification,
} from '../lib/whatsappRouting';
import { deleteInvoiceApi, updateInvoiceApi } from '../lib/inventoryInvoiceSync';
import {
  FIELD_STAFF_ROLES,
  LiveFieldAgentLedger,
  computeBillingAnchorDay,
  extractYmdString,
  fetchLiveFieldStaffWithBalances,
  formatShortGraceDate,
  getSubscriberGraceUntilIso,
  hasSubscriberActiveGrace,
  isInvoiceOverdueOrGraceExpired,
  isSubscriberShiftedNextMonth,
  runAnniversaryInvoicingCron,
} from '../lib/anniversaryBilling';

import {
  StaffPermissions,
  hasExplicitAdminGracePermission,
  resolveStaffPermissions,
} from '../lib/staffPermissions';
import {
  buildOwnershipStamp,
  doesInvoiceMatchScope,
  doesRecordMatchAdminOwnerFilter,
  filterFieldAgentsForUser,
  getResellerTier,
  isResellerUser,
  isVisibleToCurrentUser,
  resolveAdminDealerFilterIds,
  resolveResellerScope,
  WalletGatePreviewResult,
} from '../lib/resellerEngine';
import { AddScopedFieldAgentModal } from './AddScopedFieldAgentModal';
import { ResellerWalletGatePreview } from './ResellerWalletGatePreview';
import {
  BillingSortField,
  SortDirection,
  sortBillingItems,
} from '../lib/invoiceSort';
import { computeSubscriberPreviousArrears } from '../lib/billingArrears';

export interface BillingViewProps {
  currentRole?: SystemRole;
  currentUser?: UserAccount | null;
  staffPermissions?: StaffPermissions;
  onOpenReceiptModal?: (invoice: any) => void;
}

export const BillingView: React.FC<BillingViewProps> = ({
  currentRole = 'ADMIN',
  currentUser,
  staffPermissions,
  onOpenReceiptModal,
}) => {
  const perms = useMemo(
    () => staffPermissions || resolveStaffPermissions(currentUser, currentRole),
    [staffPermissions, currentUser, currentRole]
  );
  const canBulkReceive = perms.bulk_billing && perms.collect_fee;
  const canUseGraceAndShift = useMemo(
    () => hasExplicitAdminGracePermission(currentUser as any, perms),
    [currentUser, perms]
  );
  const { formatCurrency, currencySymbol } = useCurrency();
  const { customers, agents, routers, selectedRouterId, packages, profilePriceMap } = useISP();
  const activeRouter = routers.find((r) => r.id === selectedRouterId) || routers[0];
  const activeRouterRef = useRef(activeRouter);
  activeRouterRef.current = activeRouter;

  const [invoices, setInvoices] = useState<SupabaseInvoice[]>([]);
  const [paymentTransactions, setPaymentTransactions] = useState<SupabasePaymentTransaction[]>([]);
  const [portalAgents, setPortalAgents] = useState<SupabasePortalUser[]>([]);
  const [liveFieldStaff, setLiveFieldStaff] = useState<LiveFieldAgentLedger[]>([]);
  const [portalClients, setPortalClients] = useState<SupabasePortalUser[]>([]);
  const [allResellers, setAllResellers] = useState<SupabasePortalUser[]>([]);
  const [dealerFilter, setDealerFilter] = useState<string>('ALL');
  const [staffOwnerFilter, setStaffOwnerFilter] = useState<string>('DIRECT_ISP');
  const [sortField, setSortField] = useState<BillingSortField | null>(null);
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
  const [isAddFieldAgentModalOpen, setIsAddFieldAgentModalOpen] = useState<boolean>(false);
  const [isRunningCron, setIsRunningCron] = useState<boolean>(false);
  const [autoBillingStatus, setAutoBillingStatus] = useState<AutoBillingCronStatus | null>(null);
  const [paymentAccounts, setPaymentAccounts] = useState<SupabasePaymentAccount[]>([]);
  const [whatsappConfig, setWhatsappConfig] = useState<SupabaseWhatsappBillingConfig>(() =>
    getDefaultWhatsappConfig()
  );
  const [isPaymentAccountsOpen, setIsPaymentAccountsOpen] = useState<boolean>(false);
  const [copiedReminderKey, setCopiedReminderKey] = useState<string | null>(null);
  const [lastPaidReceiptPayload, setLastPaidReceiptPayload] = useState<{
    username: string;
    fullName: string;
    phone: string;
    invoiceNo: string;
    amountPaid: number;
    totalAmount: number;
    remainingBalance: number;
    paymentMethod: string;
    collectorName: string;
    nextExpiryDate: string;
  } | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [areaFilter, setAreaFilter] = useState<string>('ALL');
  const [agentFilter, setAgentFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'DUE' | 'PARTIAL' | 'PAID' | 'OVERDUE' | 'GRACE'>('ALL');
  const [shiftingInvoiceId, setShiftingInvoiceId] = useState<string | null>(null);
  const [dateFilter, setDateFilter] = useState<DateFilterState>(() => createDefaultDateFilter('day'));
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [isExportMenuOpen, setIsExportMenuOpen] = useState<boolean>(false);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isExportMenuOpen) return;
    const handleClickOutside = (ev: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(ev.target as Node)) {
        setIsExportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isExportMenuOpen]);

  // Modal States
  const [isGenerateModalOpen, setIsGenerateModalOpen] = useState<boolean>(false);
  const [isMarkPaidModalOpen, setIsMarkPaidModalOpen] = useState<boolean>(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState<boolean>(false);
  const [invoiceToEdit, setInvoiceToEdit] = useState<SupabaseInvoice | null>(null);
  const [invoiceToDelete, setInvoiceToDelete] = useState<SupabaseInvoice | null>(null);
  const [selectedInvoice, setSelectedInvoice] = useState<SupabaseInvoice | null>(null);
  const [collectingAgentId, setCollectingAgentId] = useState<string>('');
  const [paidPaymentMethod, setPaidPaymentMethod] = useState<string>('Cash Handover');
  const [paymentReceivedInput, setPaymentReceivedInput] = useState<number | string>('');
  const [paymentReceivedDate, setPaymentReceivedDate] = useState<string>(() => getTodayPktDateKey());
  const [markPaidError, setMarkPaidError] = useState<string | null>(null);
  const [markPaidWalletStatus, setMarkPaidWalletStatus] = useState<WalletGatePreviewResult | null>(null);
  const [editInvoiceError, setEditInvoiceError] = useState<string | null>(null);
  const [editInvoiceWalletStatus, setEditInvoiceWalletStatus] = useState<WalletGatePreviewResult | null>(null);

  // Quick Edit Payment Received Date Modal State
  const [quickEditDateInvoice, setQuickEditDateInvoice] = useState<SupabaseInvoice | null>(null);
  const [quickDateInput, setQuickDateInput] = useState<string>(() => getTodayPktDateKey());
  const [isSavingQuickDate, setIsSavingQuickDate] = useState<boolean>(false);
  const [quickDateError, setQuickDateError] = useState<string | null>(null);
  const [changePlanSubscriber, setChangePlanSubscriber] = useState<SupabasePortalUser | null>(null);
  const [changePlanSecretProfile, setChangePlanSecretProfile] = useState<string | null>(null);

  // Live MikroTik RouterOS Profiles & Secrets (Single Source of Truth)
  const [liveMikrotikProfiles, setLiveMikrotikProfiles] = useState<
    Array<{ name: string; rateLimit?: string }>
  >([]);
  const [liveMikrotikSecrets, setLiveMikrotikSecrets] = useState<Array<Record<string, any>>>([]);
  const [isLoadingMkProfiles, setIsLoadingMkProfiles] = useState<boolean>(false);

  // Edit Invoice Form State
  const [editAmount, setEditAmount] = useState<number>(0);
  const [editDueDate, setEditDueDate] = useState<string>('');
  const [editPaymentDate, setEditPaymentDate] = useState<string>(() => getTodayPktDateKey());
  const [editCycleDay, setEditCycleDay] = useState<number>(() => new Date().getDate());
  const [editStatus, setEditStatus] = useState<'DUE' | 'PARTIAL' | 'PAID' | 'OVERDUE'>('DUE');
  const [editAssignedAgentId, setEditAssignedAgentId] = useState<string>('');
  const [editNotes, setEditNotes] = useState<string>('');
  const [editPackageProfile, setEditPackageProfile] = useState<string>('');
  const [editDetectedMkProfile, setEditDetectedMkProfile] = useState<string | null>(null);
  const [deleteLinkedPayments, setDeleteLinkedPayments] = useState<boolean>(true);
  const [deleteInvoiceError, setDeleteInvoiceError] = useState<string | null>(null);

  // New Invoice Form State
  const [newSubUsername, setNewSubUsername] = useState<string>('');
  const [newAmount, setNewAmount] = useState<number>(2500);
  const [newDueDate, setNewDueDate] = useState<string>(() => addCalendarMonthDateString());
  const [newAssignedAgentId, setNewAssignedAgentId] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);

  // Bulk Receive Amount States
  const [selectedInvoiceIds, setSelectedInvoiceIds] = useState<Record<string, boolean>>({});
  const [isBulkReceiveModalOpen, setIsBulkReceiveModalOpen] = useState<boolean>(false);
  const [isBulkReceiving, setIsBulkReceiving] = useState<boolean>(false);
  const [bulkReceiveProgress, setBulkReceiveProgress] = useState<string | null>(null);

  // WhatsApp Row Dispatch & Non-Blocking Floating Toast State
  const [sendingWaInvoiceId, setSendingWaInvoiceId] = useState<string | null>(null);
  const [selectedReminderKeys, setSelectedReminderKeys] = useState<Record<string, boolean>>({});
  const [isSendingBulkReminders, setIsSendingBulkReminders] = useState<boolean>(false);
  const [bulkReminderProgress, setBulkReminderProgress] = useState<{
    total: number;
    processed: number;
    sent: number;
    failed: number;
  } | null>(null);
  const cancelBulkRemindersRef = useRef<boolean>(false);
  const [waToast, setWaToast] = useState<{
    id: number;
    status: 'sending' | 'sent' | 'warning' | 'error';
    title: string;
    subtitle?: string;
  } | null>(null);
  const waToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showWaToast = (
    toast: { status: 'sending' | 'sent' | 'warning' | 'error'; title: string; subtitle?: string },
    autoDismissMs?: number
  ) => {
    if (waToastTimerRef.current) {
      clearTimeout(waToastTimerRef.current);
      waToastTimerRef.current = null;
    }
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setWaToast({ id, ...toast });
    if (autoDismissMs && autoDismissMs > 0) {
      waToastTimerRef.current = setTimeout(() => {
        setWaToast((prev) => (prev && prev.id === id ? null : prev));
        waToastTimerRef.current = null;
      }, autoDismissMs);
    }
  };

  useEffect(() => {
    void loadPersistedWhatsAppGatewayUrl();
    return () => {
      if (waToastTimerRef.current) clearTimeout(waToastTimerRef.current);
    };
  }, []);

  // 1. Fetch Invoices and Agents from Supabase
  const fetchInvoices = async () => {
    setIsLoading(true);
    void loadPersistedWhatsAppGatewayUrl();
    try {
      const { data, error } = await supabase
        .from('invoices')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) {
        console.warn('Error fetching Supabase invoices:', error);
      } else if (data) {
        setInvoices(data as SupabaseInvoice[]);
        // Run unified Grace + MikroTik EXPIRED-16-POOL auto-expiry sweep asynchronously on load
        enforce31DayAutoExpiry(data as SupabaseInvoice[], activeRouterRef.current)
          .then((suspendedCount) => {
            if (suspendedCount > 0) {
              setActionNotice(
                `Auto-Expiry Engine: Suspended ${suspendedCount} past-grace unpaid account${
                  suspendedCount === 1 ? '' : 's'
                } to EXPIRED-16-POOL.`
              );
            }
          })
          .catch(() => {});
      }

      // Also fetch portal_users (all staff/clients/resellers), live agent balances, payment_transactions, payment_accounts & whatsapp config
      const [
        { data: allPortalUsersData },
        { data: paymentRows },
        loadedAccounts,
        loadedWaConfig,
        computedStaff,
      ] = await Promise.all([
        supabase.from('portal_users').select('*').order('full_name', { ascending: true }),
        supabase.from('payment_transactions').select('*').order('payment_date', { ascending: false }),
        fetchPaymentAccounts(),
        fetchWhatsappBillingConfig(),
        fetchLiveFieldStaffWithBalances(supabase),
      ]);

      const allPortalList = (allPortalUsersData || []) as SupabasePortalUser[];
      const fieldRoleSet = new Set(FIELD_STAFF_ROLES.map((r) => r.toUpperCase()));
      setPortalAgents(
        allPortalList.filter((u) => fieldRoleSet.has(String(u.role || '').toUpperCase()))
      );
      setPortalClients(
        allPortalList.filter((u) => String(u.role || '').toUpperCase() === 'CLIENT')
      );
      setAllResellers(allPortalList.filter((u) => getResellerTier(u) !== null));
      if (Array.isArray(computedStaff)) {
        setLiveFieldStaff(computedStaff);
      }
      if (paymentRows) {
        setPaymentTransactions(paymentRows as SupabasePaymentTransaction[]);
      }
      setPaymentAccounts(loadedAccounts);
      setWhatsappConfig(loadedWaConfig);

      // Refresh live MikroTik /ppp/profile & /ppp/secret in background
      fetchLiveMikrotikProfilesAndSecrets(activeRouterRef.current)
        .then((mk) => {
          if (mk.profiles.length > 0) setLiveMikrotikProfiles(mk.profiles);
          if (mk.secrets.length > 0) setLiveMikrotikSecrets(mk.secrets);
        })
        .catch(() => {});
    } catch (err) {
      console.warn('Supabase fetch invoices failed:', err);
    } finally {
      setIsLoading(false);
    }
  };

  const handleRunAnniversaryCron = async () => {
    setIsRunningCron(true);
    try {
      const userTier = String(currentUser?.tier_level || currentUser?.role || '').toUpperCase();
      const summary = await runAutoBillingCycleClient({
        daysBeforeExpiry: 3,
        dealerId: userTier === 'DEALER' ? String(currentUser?.id || '') : undefined,
        subDealerId: userTier === 'SUB_DEALER' ? String(currentUser?.id || '') : undefined,
      });
      setActionNotice(
        summary.invoicesGenerated > 0
          ? `3-Day Pre-Expiry Auto-Billing: Generated ${summary.invoicesGenerated} DUE invoice${
              summary.invoicesGenerated === 1 ? '' : 's'
            } (${formatCurrency(summary.totalBilled)}) • WhatsApp Delivered: ${summary.whatsappSent} • Skipped: ${summary.skippedExisting}${
              summary.failed > 0 ? ` • Failed: ${summary.failed}` : ''
            }.`
          : `3-Day Pre-Expiry Auto-Billing: Scanned ${summary.scanned} active subscriber${
              summary.scanned === 1 ? '' : 's'
            } — 0 new invoices needed (${summary.skippedExisting} already billed).`
      );
      await Promise.all([
        fetchInvoices(),
        fetchAutoBillingCronStatus().then((st) => {
          if (st) setAutoBillingStatus(st);
        }),
      ]);
    } catch (err: any) {
      setActionNotice(`3-Day Pre-Expiry Auto-Billing notice: ${err?.message || 'Unable to run auto-billing'}`);
    } finally {
      setIsRunningCron(false);
    }
  };

  useEffect(() => {
    fetchInvoices();
    fetchAutoBillingCronStatus()
      .then((st) => {
        if (st) setAutoBillingStatus(st);
      })
      .catch(() => {});

    // Auto-run Creation-Date Anniversary Billing check cleanly on load
    runAnniversaryInvoicingCron(supabase)
      .then((summary) => {
        if (summary.generatedCount > 0) {
          setActionNotice(
            `Auto-Invoicing (${summary.cycleMonth}): Generated ${summary.generatedCount} anniversary invoice${summary.generatedCount === 1 ? '' : 's'} (${formatCurrency(summary.totalBilled)}).`
          );
          fetchInvoices();
        }
      })
      .catch((err) => console.warn('Auto anniversary cron notice:', err));

    const handleWaConfigUpdated = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      if (detail) setWhatsappConfig(detail);
    };
    window.addEventListener(WHATSAPP_CONFIG_UPDATED_EVENT, handleWaConfigUpdated);

    // 2. Enable Supabase Realtime Subscriptions
    const channel = supabase
      .channel('public:billing_view_invoices')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'invoices' }, () => {
        fetchInvoices();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payment_transactions' }, () => {
        fetchInvoices();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'agent_cash_transactions' }, () => {
        fetchInvoices();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'isp_expenses' }, () => {
        fetchInvoices();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payment_accounts' }, () => {
        fetchPaymentAccounts().then(setPaymentAccounts).catch(() => {});
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'portal_users' }, () => {
        fetchInvoices();
      })
      .subscribe();

    const periodicExpiryTimer = setInterval(() => {
      triggerAutoExpirySweep(activeRouterRef.current)
        .then((res) => {
          if (res.ran && (res.suspendedTo16Pool > 0 || res.disabledSecrets > 0)) {
            fetchInvoices();
          }
        })
        .catch(() => {});
    }, 5 * 60_000);

    return () => {
      clearInterval(periodicExpiryTimer);
      window.removeEventListener(WHATSAPP_CONFIG_UPDATED_EVENT, handleWaConfigUpdated);
      supabase.removeChannel(channel);
    };
  }, []);

  // 3. "+ Generate Invoice" Direct Supabase INSERT
  const handleGenerateInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSubUsername.trim()) {
      setActionNotice('Please specify a subscriber username.');
      return;
    }

    setIsSubmitting(true);
    try {
      const selectedAgent = portalAgents.find((a) => a.id === newAssignedAgentId);
      const subClean = newSubUsername.trim().toLowerCase();
      const clientMatch = portalClients.find(
        (c) => (c.username || '').trim().toLowerCase() === subClean
      );
      const anchorDay = clientMatch ? computeBillingAnchorDay(clientMatch) : new Date().getDate();
      const generatedInvoiceNo = `INV-${new Date().getFullYear()}${String(new Date().getMonth() + 1).padStart(2, '0')}-${Math.floor(1000 + Math.random() * 9000)}`;

      const ownershipStamp = isResellerUser(currentUser)
        ? buildOwnershipStamp(currentUser)
        : {
            dealer_id: clientMatch?.dealer_id || null,
            sub_dealer_id: clientMatch?.sub_dealer_id || null,
            created_by_id: currentUser?.id || null,
          };

      const newInvoicePayload: Record<string, any> = {
        invoice_no: generatedInvoiceNo,
        subscriber_username: subClean,
        assigned_agent_id: newAssignedAgentId || null,
        assigned_agent_name: selectedAgent ? selectedAgent.full_name : null,
        amount: Number(newAmount) || 0,
        due_date: newDueDate,
        status: 'DUE',
        cycle_day: anchorDay,
        created_at: new Date().toISOString(),
        ...(ownershipStamp.dealer_id ? { dealer_id: ownershipStamp.dealer_id } : {}),
        ...(ownershipStamp.sub_dealer_id ? { sub_dealer_id: ownershipStamp.sub_dealer_id } : {}),
        ...(ownershipStamp.created_by_id ? { created_by_id: ownershipStamp.created_by_id } : {}),
      };

      const { error } = await safeInsertInvoiceInSupabase(newInvoicePayload);

      if (error) {
        throw new Error(error.message);
      }

      setActionNotice(`Invoice ${generatedInvoiceNo} generated successfully for @${newSubUsername}!`);
      setTimeout(() => setActionNotice(null), 5000);
      setIsGenerateModalOpen(false);
      setNewSubUsername('');
      await fetchInvoices();
    } catch (err: any) {
      setActionNotice(`Failed to generate invoice: ${err.message}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Helper to open Record Payment modal with accurate remaining balance
  const handleOpenMarkPaid = (inv: SupabaseInvoice) => {
    if (!perms.collect_fee) return;
    setSelectedInvoice(inv);
    setMarkPaidError(null);
    setMarkPaidWalletStatus(null);
    const alreadyPaid = Number(inv.paid_amount) || 0;
    const remainingDue = Math.max(0, (Number(inv.amount) || 0) - alreadyPaid);
    if (remainingDue <= 0) {
      setActionNotice('This invoice has already been settled and marked PAID.');
      return;
    }
    setPaymentReceivedInput(remainingDue);
    setPaymentReceivedDate(getTodayPktDateKey());
    setCollectingAgentId(
      inv.assigned_agent_id && scopedPortalAgents.some((a) => a.id === inv.assigned_agent_id)
        ? inv.assigned_agent_id
        : scopedPortalAgents[0]?.id ?? ''
    );
    setIsMarkPaidModalOpen(true);
  };

  // 4. "Record Payment / Mark Paid" API + Supabase UPDATE & Agent cash_in_hand Increment
  const handleConfirmMarkPaid = async () => {
    if (isSubmitting) return;
    if (!perms.collect_fee) return;
    if (!selectedInvoice) return;

    const enteredVal = Number(paymentReceivedInput);
    if (isNaN(enteredVal) || enteredVal <= 0) {
      setMarkPaidError('Please enter a valid payment amount greater than 0.');
      return;
    }

    if (!isValidYmdDate(paymentReceivedDate)) {
      setMarkPaidError('Please choose a valid Payment Received Date (YYYY-MM-DD).');
      return;
    }

    setMarkPaidError(null);
    setIsSubmitting(true);
    try {
      const invoiceId = selectedInvoice.id;
      const { data: freshInv } = await supabase
        .from('invoices')
        .select('id, status, amount, paid_amount, invoice_no')
        .eq('id', invoiceId)
        .maybeSingle();
      const totalAmount = Number((freshInv as any)?.amount ?? selectedInvoice.amount ?? 0);
      const previousPaid = Number((freshInv as any)?.paid_amount ?? selectedInvoice.paid_amount ?? 0);
      const freshRemaining = Math.max(0, totalAmount - previousPaid);
      if (String((freshInv as any)?.status || selectedInvoice.status || '').toUpperCase() === 'PAID' && freshRemaining <= 0) {
        const msg = `Invoice #${selectedInvoice.invoice_no} is already PAID (Rs. 0 balance remaining).`;
        setMarkPaidError(msg);
        setActionNotice(msg);
        setIsMarkPaidModalOpen(false);
        return;
      }

      const collectedNow = Number(enteredVal || 0);
      const newPaidTotal = previousPaid + collectedNow;
      const remaining = totalAmount - newPaidTotal;

      // Strictly evaluate PAID vs PARTIAL
      const newStatus = remaining <= 0 ? 'PAID' : 'PARTIAL';
      const finalPaidAmount = remaining <= 0 ? totalAmount : newPaidTotal;
      const cleanPaymentYmd = paymentReceivedDate.trim();

      const clientForRenewal = portalClients.find(
        (c) =>
          (c.username || '').trim().toLowerCase() ===
          (selectedInvoice.subscriber_username || '').trim().toLowerCase()
      );
      const installAnchorDay = resolveInstallationAnchorDay({
        installationDate: (clientForRenewal as any)?.installation_date,
        billingAnchorDay: (clientForRenewal as any)?.billing_anchor_day,
        createdAt: (clientForRenewal as any)?.created_at,
        expiryDate:
          clientForRenewal?.expiry_date || (clientForRenewal as any)?.next_billing_date,
        fallbackDate: selectedInvoice.due_date || cleanPaymentYmd,
      });
      const expectedExactExpiry = previewNextCalendarMonthExpiry({
        currentExpiryRaw:
          clientForRenewal?.expiry_date || (clientForRenewal as any)?.next_billing_date || null,
        referenceDate: cleanPaymentYmd,
        installationDate: (clientForRenewal as any)?.installation_date || null,
        anchorDay: installAnchorDay,
        months: 1,
      });
      const renewalAnchorDay = expectedExactExpiry.billingDay;

      // STRICT PREPAID WALLET PAYMENT GATE + CALENDAR MONTH DUE-DATE-ANCHORED RECHARGE BEFORE MARKING INVOICE PAID
      let rechargedExpiryYmd: string | null = null;
      let restoredProfileName: string | null = null;
      let anchoredDueDateYmd: string | null = null;
      let capturedPrevExpiryYmd: string | null =
        extractYmdString(
          clientForRenewal?.expiry_date || (clientForRenewal as any)?.next_billing_date || undefined
        ) || null;
      let capturedPrevStatus: string | null = clientForRenewal
        ? String(
            clientForRenewal.account_status ||
              (clientForRenewal.is_suspended || clientForRenewal.billing_status === 'SUSPENDED_EXPIRED'
                ? 'EXPIRED'
                : 'ACTIVE')
          )
            .trim()
            .toUpperCase()
        : null;
      if (newStatus === 'PAID') {
        if (markPaidWalletStatus?.blocked) {
          const msg =
            markPaidWalletStatus.error || 'Insufficient Dealer Wallet Balance: Renewal blocked.';
          setMarkPaidError(msg);
          setActionNotice(msg);
          setIsSubmitting(false);
          return;
        }
        const restoreRes = await restoreSubscriberOnInvoicePaid(selectedInvoice.subscriber_username, {
          triggeredBy: 'ADMIN',
          performedBy: currentUser?.fullName || currentUser?.username || 'Billing Desk',
          notes: `Payment recorded on Invoice #${selectedInvoice.invoice_no} (${paidPaymentMethod})`,
          activeRouter: activeRouterRef.current,
          selectedProfile:
            selectedInvoice.package_profile || selectedInvoice.package_name || undefined,
          amountPaid: enteredVal,
          invoiceNo: selectedInvoice.invoice_no,
          invoiceDueDate: selectedInvoice.due_date || null,
          paymentDate: cleanPaymentYmd,
          paymentMethod: paidPaymentMethod,
          skipAutoWhatsapp: true,
        });
        if (restoreRes.insufficientWalletFunds || !restoreRes.success) {
          const msg = restoreRes.error || 'Insufficient Dealer Wallet Balance: Renewal blocked.';
          setMarkPaidError(msg);
          setActionNotice(msg);
          setIsSubmitting(false);
          return;
        }
        rechargedExpiryYmd = restoreRes.newExpiryIso || null;
        restoredProfileName = restoreRes.restoredProfile || null;
        anchoredDueDateYmd = restoreRes.anchoredFromDueDate || selectedInvoice.due_date || null;
        if (restoreRes.previousExpiryDate) capturedPrevExpiryYmd = restoreRes.previousExpiryDate;
        if (restoreRes.previousStatus) capturedPrevStatus = restoreRes.previousStatus;
      }

      // 1 & 2. Identify collecting agent & record payment atomically via backend API (with Supabase fallback)
      const targetAgentId = collectingAgentId || selectedInvoice.assigned_agent_id;
      let targetAgentName = selectedInvoice.assigned_agent_name || 'Field Agent';
      let targetAgentPhone = '';
      let targetAgentUpdatedCash: number | null = null;
      let agentCurrentCash: number | null = null;

      if (targetAgentId) {
        const { data: agentRecord } = await supabase
          .from('portal_users')
          .select('id, cash_in_hand, full_name, phone')
          .eq('id', targetAgentId)
          .maybeSingle();

        if (agentRecord) {
          targetAgentName = agentRecord.full_name;
          targetAgentPhone = String((agentRecord as any).phone || '').trim();
          agentCurrentCash = Number(agentRecord.cash_in_hand) || 0;
        }
      }

      const collectorId = currentUser?.id || targetAgentId || null;
      const collectorName = currentUser?.fullName || targetAgentName;
      const nextExpiryStr = rechargedExpiryYmd || expectedExactExpiry.expiryYmd;

      await recordInvoicePaymentViaApi({
        invoiceId,
        invoiceNo: selectedInvoice.invoice_no,
        subscriberUsername: selectedInvoice.subscriber_username,
        totalAmount,
        previousPaidAmount: previousPaid,
        amountPaidNow: collectedNow,
        paymentMethod: paidPaymentMethod,
        paymentDateYmd: cleanPaymentYmd,
        cycleDay: renewalAnchorDay,
        nextDueDateYmd: newStatus === 'PAID' ? nextExpiryStr : undefined,
        previousExpiryDate: newStatus === 'PAID' ? capturedPrevExpiryYmd : undefined,
        previousStatus: newStatus === 'PAID' ? capturedPrevStatus : undefined,
        collectorId,
        collectorName,
        notes: `Billing collection for Invoice #${selectedInvoice.invoice_no} (${paidPaymentMethod})`,
      });

      setInvoices((prev) =>
        prev.map((row) =>
          row.id === invoiceId
            ? {
                ...row,
                status: newStatus as any,
                paid_amount: finalPaidAmount,
                payment_date: cleanPaymentYmd,
                paid_at: pktYmdToIsoTimestamp(cleanPaymentYmd),
                cycle_day: renewalAnchorDay,
                ...(newStatus === 'PAID'
                  ? {
                      due_date: nextExpiryStr,
                      next_due_date: nextExpiryStr,
                      previous_expiry_date: capturedPrevExpiryYmd,
                      previous_status: capturedPrevStatus,
                      shifted_to_next_month: false,
                    }
                  : {}),
              }
            : row
        )
      );

      if (newStatus === 'PAID' && nextExpiryStr) {
        const subLower = (selectedInvoice.subscriber_username || '').trim().toLowerCase();
        setPortalClients((prev) =>
          prev.map((c) =>
            (c.username || '').trim().toLowerCase() === subLower
              ? {
                  ...c,
                  expiry_date: `${nextExpiryStr}T14:00:00+05:00`,
                  next_billing_date: nextExpiryStr,
                  billing_anchor_day: renewalAnchorDay,
                  account_status: 'ACTIVE',
                  billing_status: 'ACTIVE',
                  is_suspended: false,
                }
              : c
          )
        );
      }

      if (targetAgentId && agentCurrentCash !== null) {
        const updatedCash = agentCurrentCash + enteredVal;
        targetAgentUpdatedCash = updatedCash;
        await supabase
          .from('portal_users')
          .update({ cash_in_hand: updatedCash })
          .eq('id', targetAgentId);
      }

      const clientMatch = portalClients.find(
        (c) =>
          (c.username || '').trim().toLowerCase() ===
          (selectedInvoice.subscriber_username || '').trim().toLowerCase()
      );
      const remainingAfterPay = Math.max(0, totalAmount - finalPaidAmount);
      const invoiceSnapshot = { ...selectedInvoice };

      setLastPaidReceiptPayload({
        username: invoiceSnapshot.subscriber_username,
        fullName: clientMatch?.full_name || invoiceSnapshot.subscriber_username,
        phone: clientMatch?.phone || '',
        invoiceNo: invoiceSnapshot.invoice_no,
        amountPaid: enteredVal,
        totalAmount,
        remainingBalance: remainingAfterPay,
        paymentMethod: paidPaymentMethod,
        collectorName,
        nextExpiryDate: nextExpiryStr,
      });

      const anchoredRangeLabel =
        newStatus === 'PAID' && rechargedExpiryYmd
          ? anchoredDueDateYmd
            ? `Recharged from Due Date ${anchoredDueDateYmd} -> Valid till ${rechargedExpiryYmd}`
            : `Recharged +1 Calendar Month -> Valid till ${rechargedExpiryYmd}`
          : '';

      setActionNotice(
        `Recorded ${formatCurrency(enteredVal)} for Invoice #${invoiceSnapshot.invoice_no}! Status: ${newStatus}.${
          anchoredRangeLabel
            ? ` ${anchoredRangeLabel}${restoredProfileName ? ` (${restoredProfileName})` : ''}.`
            : ''
        }${targetAgentId ? ` Credited to ${targetAgentName}'s Cash-in-Hand.` : ''}`
      );

      setTimeout(() => setActionNotice(null), 10000);
      setIsMarkPaidModalOpen(false);
      setSelectedInvoice(null);
      await fetchInvoices();

      // Dual Payment Receipt Automation via Baileys Gateway (Client Paid Receipt + Recovery Agent Collection Confirmation)
      void (async () => {
        const displayName = clientMatch?.full_name || invoiceSnapshot.subscriber_username;
        showWaToast({
          status: 'sending',
          title: `Sending WhatsApp receipt to ${displayName}${targetAgentId ? ` & Agent ${targetAgentName}` : ''}...`,
          subtitle: anchoredRangeLabel
            ? `${anchoredRangeLabel} · #${invoiceSnapshot.invoice_no}`
            : `Invoice #${invoiceSnapshot.invoice_no}`,
        });

        const { clientResult, agentResult } = await dispatchDualPaymentReceiptWhatsApp({
          invoiceNo: invoiceSnapshot.invoice_no,
          subscriberUsername: invoiceSnapshot.subscriber_username,
          subscriber: clientMatch
            ? {
                ...clientMatch,
                dealer_id: clientMatch.dealer_id ?? invoiceSnapshot.dealer_id ?? null,
                sub_dealer_id: clientMatch.sub_dealer_id ?? invoiceSnapshot.sub_dealer_id ?? null,
              }
            : {
                username: invoiceSnapshot.subscriber_username,
                dealer_id: invoiceSnapshot.dealer_id ?? null,
                sub_dealer_id: invoiceSnapshot.sub_dealer_id ?? null,
              },
          clientName: displayName,
          clientPhone: clientMatch?.phone || '',
          packageName:
            invoiceSnapshot.package_name ||
            invoiceSnapshot.package_profile ||
            clientMatch?.package_speed ||
            'Fiber Broadband',
          amountPaid: enteredVal,
          totalAmount,
          remainingBalance: remainingAfterPay,
          paymentMethod: paidPaymentMethod,
          expiryDate: nextExpiryStr,
          anchoredDueDate: anchoredDueDateYmd,
          agentId: targetAgentId || null,
          agentName: targetAgentName,
          agentPhone: targetAgentPhone,
          agentUpdatedCashBalance: targetAgentUpdatedCash,
        });

        if (clientResult.ok && clientResult.status === 'SENT') {
          const agentNote =
            agentResult.ok && agentResult.status === 'SENT'
              ? ` • Agent ${targetAgentName} confirmed`
              : '';
          showWaToast(
            {
              status: 'sent',
              title: `Paid & WhatsApp receipt sent to ${clientResult.formattedPhone || displayName}${agentNote}`,
              subtitle: anchoredRangeLabel
                ? `${anchoredRangeLabel} · #${invoiceSnapshot.invoice_no}`
                : `Invoice #${invoiceSnapshot.invoice_no} via ${clientResult.senderCompanyName || 'WhatsApp Gateway'}`,
            },
            9000
          );
        } else {
          showWaToast(
            {
              status: 'error',
              title: anchoredRangeLabel
                ? `Marked PAID (${anchoredRangeLabel}) — WhatsApp not sent`
                : `WhatsApp receipt failed for ${displayName}`,
              subtitle:
                clientResult.error ||
                clientResult.skippedReason ||
                'WhatsApp session is disconnected. Connect your session in WhatsApp & Branding.',
            },
            10000
          );
        }
      })();
    } catch (err: any) {
      setMarkPaidError(`Failed to record payment: ${err.message}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  // 5. Open Edit Invoice Modal with auto-preselected live MikroTik secret profile
  const handleOpenEditModal = (inv: SupabaseInvoice) => {
    if (!perms.edit_delete_invoice) return;
    setEditInvoiceError(null);
    setEditInvoiceWalletStatus(null);
    setInvoiceToEdit(inv);
    setEditAmount(Number(inv.amount) || 0);
    setEditDueDate(inv.due_date || '');
    setEditPaymentDate(getInvoicePaymentDateKey(inv) || getTodayPktDateKey());
    setEditCycleDay(inv.cycle_day || new Date().getDate());
    setEditStatus((inv.status as any) || 'DUE');
    setEditAssignedAgentId(inv.assigned_agent_id || '');
    setEditNotes(inv.notes || '');

    const subClean = (inv.subscriber_username || '').trim().toLowerCase();
    const clientMatch = portalClients.find(
      (c) => (c.username || '').trim().toLowerCase() === subClean
    );
    const initialResolved = resolvePreselectedInvoiceProfile({
      username: inv.subscriber_username,
      invoicePackage: inv.package_profile || inv.package_name,
      secrets: liveMikrotikSecrets,
      subscriber: clientMatch || null,
      mikrotikProfiles: liveMikrotikProfiles,
    });
    setEditPackageProfile(initialResolved.selectedProfile);
    setEditDetectedMkProfile(
      initialResolved.origPkgFromComment || initialResolved.liveSecretProfile || null
    );
    setIsEditModalOpen(true);

    // Fetch fresh /ppp/profile and /ppp/secret right on modal open so dropdown & preselection are exact
    setIsLoadingMkProfiles(true);
    fetchLiveMikrotikProfilesAndSecrets(activeRouterRef.current)
      .then((mk) => {
        const nextProfiles = mk.profiles.length > 0 ? mk.profiles : liveMikrotikProfiles;
        const nextSecrets = mk.secrets.length > 0 ? mk.secrets : liveMikrotikSecrets;
        if (mk.profiles.length > 0) setLiveMikrotikProfiles(mk.profiles);
        if (mk.secrets.length > 0) setLiveMikrotikSecrets(mk.secrets);

        const freshResolved = resolvePreselectedInvoiceProfile({
          username: inv.subscriber_username,
          invoicePackage: inv.package_profile || inv.package_name,
          secrets: nextSecrets,
          subscriber: clientMatch || null,
          mikrotikProfiles: nextProfiles,
        });
        if (freshResolved.selectedProfile) {
          setEditPackageProfile(freshResolved.selectedProfile);
        }
        setEditDetectedMkProfile(
          freshResolved.origPkgFromComment || freshResolved.liveSecretProfile || null
        );
      })
      .catch(() => {})
      .finally(() => setIsLoadingMkProfiles(false));
  };

  const editModalPlanOptions = useMemo(() => {
    return buildLiveMikrotikPlanOptions({
      mikrotikProfiles: liveMikrotikProfiles,
      secrets: liveMikrotikSecrets,
      portalClients,
      assignedProfileName:
        editPackageProfile || invoiceToEdit?.package_profile || invoiceToEdit?.package_name || null,
      profilePriceMap,
      packages,
    });
  }, [
    liveMikrotikProfiles,
    liveMikrotikSecrets,
    portalClients,
    editPackageProfile,
    invoiceToEdit,
    profilePriceMap,
    packages,
  ]);

  // 6. Execute Invoice Update in Supabase + Sync Package Profile & Restore MikroTik if PAID
  const handleUpdateInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!perms.edit_delete_invoice) return;
    if (!invoiceToEdit) return;

    if (editStatus === 'PAID' && editInvoiceWalletStatus?.blocked) {
      setEditInvoiceError(
        editInvoiceWalletStatus.error || 'Insufficient Dealer Wallet Balance: Renewal blocked.'
      );
      return;
    }

    setEditInvoiceError(null);
    setIsSubmitting(true);
    try {
      const selectedAgent = scopedPortalAgents.find((a) => a.id === editAssignedAgentId);
      const selectedProfileClean = (editPackageProfile || '').trim();
      const updatedData: Partial<SupabaseInvoice> = {
        amount: Number(editAmount) || 0,
        due_date: editDueDate,
        cycle_day: Number(editCycleDay) || new Date().getDate(),
        status: editStatus as any,
        assigned_agent_id: editAssignedAgentId || null,
        assigned_agent_name: selectedAgent ? selectedAgent.full_name : null,
        notes: editNotes.trim() || null,
      };
      if (selectedProfileClean) {
        updatedData.package_profile = selectedProfileClean;
        updatedData.package_name = selectedProfileClean;
      }

      if (editStatus === 'PAID' || editStatus === 'PARTIAL') {
        const cleanPayYmd = isValidYmdDate(editPaymentDate)
          ? editPaymentDate.trim()
          : getInvoicePaymentDateKey(invoiceToEdit) || getTodayPktDateKey();
        updatedData.payment_date = cleanPayYmd;
        updatedData.paid_at = pktYmdToIsoTimestamp(cleanPayYmd);
        if (editStatus === 'PAID') {
          updatedData.paid_amount = Number(editAmount) || Number(invoiceToEdit.amount) || 0;
        }
      } else if (editStatus === 'DUE' || editStatus === 'OVERDUE') {
        if (
          String(invoiceToEdit.status || '').toUpperCase() === 'PAID' ||
          String(invoiceToEdit.status || '').toUpperCase() === 'PARTIAL'
        ) {
          updatedData.paid_amount = 0;
          updatedData.paid_at = null;
          updatedData.payment_date = null;
        }
      }

      let syncNote = '';
      let resolvedPaidExpiry: string | null = null;
      const origStatusUpper = String(invoiceToEdit.status || '').toUpperCase();
      const wasAlreadyPaid = origStatusUpper === 'PAID';
      const wasPaidOrPartial = origStatusUpper === 'PAID' || origStatusUpper === 'PARTIAL';
      const isRevertingToDueOrOverdue =
        wasPaidOrPartial && (editStatus === 'DUE' || editStatus === 'OVERDUE');
      const cleanEditPayYmd = isValidYmdDate(editPaymentDate)
        ? editPaymentDate.trim()
        : getInvoicePaymentDateKey(invoiceToEdit) || getTodayPktDateKey();
      const preEditClient = portalClients.find(
        (c) =>
          (c.username || '').trim().toLowerCase() ===
          (invoiceToEdit.subscriber_username || '').trim().toLowerCase()
      );
      let capturedPrevExpiryYmd: string | null =
        extractYmdString(
          preEditClient?.expiry_date || (preEditClient as any)?.next_billing_date || undefined
        ) || null;
      let capturedPrevStatus: string | null = preEditClient
        ? String(
            preEditClient.account_status ||
              (preEditClient.is_suspended || preEditClient.billing_status === 'SUSPENDED_EXPIRED'
                ? 'EXPIRED'
                : 'ACTIVE')
          )
            .trim()
            .toUpperCase()
        : null;

      if (selectedProfileClean && !isRevertingToDueOrOverdue) {
        const syncRes = await syncSubscriberPackageAndRestoreIfPaid({
          username: invoiceToEdit.subscriber_username,
          selectedProfile: selectedProfileClean,
          isPaid: editStatus === 'PAID',
          invoiceNo: invoiceToEdit.invoice_no,
          paymentDate: cleanEditPayYmd,
          triggeredBy: 'ADMIN',
          activeRouter: activeRouterRef.current,
          preloadedSecrets: liveMikrotikSecrets,
        });
        if (syncRes.insufficientWalletFunds || syncRes.error) {
          throw new Error(syncRes.error || 'Insufficient Dealer Wallet Balance');
        }
        if (syncRes.previousExpiryDate) capturedPrevExpiryYmd = syncRes.previousExpiryDate;
        if (syncRes.previousStatus) capturedPrevStatus = syncRes.previousStatus;
        if (editStatus === 'PAID') {
          resolvedPaidExpiry = syncRes.newExpiryIso || null;
          syncNote = ` Valid till ${syncRes.newExpiryIso || ''} · MikroTik set to "${syncRes.appliedProfile}" & kicked ${syncRes.kickedSessions} session(s).`;
        } else {
          syncNote = ` Package profile "${syncRes.appliedProfile}" synced to subscriber.`;
        }
      } else if (editStatus === 'PAID') {
        const restoreRes = await restoreSubscriberOnInvoicePaid(invoiceToEdit.subscriber_username, {
          triggeredBy: 'ADMIN',
          notes: `Invoice #${invoiceToEdit.invoice_no} updated to PAID`,
          invoiceDueDate: updatedData.due_date || editDueDate || invoiceToEdit.due_date || null,
          paymentDate: cleanEditPayYmd,
          invoiceNo: invoiceToEdit.invoice_no,
          activeRouter: activeRouterRef.current,
        });
        if (restoreRes.insufficientWalletFunds || (!restoreRes.success && restoreRes.error)) {
          throw new Error(restoreRes.error || 'Insufficient Dealer Wallet Balance');
        }
        if (restoreRes.previousExpiryDate) capturedPrevExpiryYmd = restoreRes.previousExpiryDate;
        if (restoreRes.previousStatus) capturedPrevStatus = restoreRes.previousStatus;
        resolvedPaidExpiry = restoreRes.newExpiryIso || null;
        syncNote = ` ${restoreRes.validitySummary || `Valid till ${restoreRes.newExpiryIso}`} · Restored "${restoreRes.restoredProfile}" & kicked ${restoreRes.kickedSessions} session(s).`;
      }

      if (editStatus === 'PAID' && !wasAlreadyPaid) {
        const editInstallAnchor = resolveInstallationAnchorDay({
          installationDate: (preEditClient as any)?.installation_date,
          billingAnchorDay: (preEditClient as any)?.billing_anchor_day,
          createdAt: (preEditClient as any)?.created_at,
          expiryDate:
            preEditClient?.expiry_date || (preEditClient as any)?.next_billing_date,
          fallbackDate: editDueDate || invoiceToEdit.due_date || cleanEditPayYmd,
        });
        const exactDue =
          resolvedPaidExpiry ||
          previewNextCalendarMonthExpiry({
            currentExpiryRaw:
              preEditClient?.expiry_date || (preEditClient as any)?.next_billing_date || null,
            referenceDate: cleanEditPayYmd,
            installationDate: (preEditClient as any)?.installation_date || null,
            anchorDay: editInstallAnchor,
            months: 1,
          }).expiryYmd;
        resolvedPaidExpiry = exactDue;
        updatedData.due_date = exactDue;
        (updatedData as any).next_due_date = exactDue;
        (updatedData as any).previous_expiry_date = capturedPrevExpiryYmd;
        (updatedData as any).previous_status = capturedPrevStatus;
      }

      const updateRes = await updateInvoiceApi(invoiceToEdit.id, {
        amount: Number(updatedData.amount) || 0,
        due_date: updatedData.due_date || editDueDate,
        ...((updatedData as any).next_due_date
          ? { next_due_date: (updatedData as any).next_due_date }
          : {}),
        ...(editStatus === 'PAID' && !wasAlreadyPaid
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
        cycle_day: updatedData.cycle_day,
        billing_cycle_day: updatedData.cycle_day,
        status: editStatus,
        assigned_agent_id: updatedData.assigned_agent_id || null,
        assigned_agent_name: updatedData.assigned_agent_name || null,
        assigned_agent: updatedData.assigned_agent_name || null,
        notes: updatedData.notes ?? null,
        package_profile: updatedData.package_profile || null,
        package_name: updatedData.package_name || null,
        paid_amount: updatedData.paid_amount,
        payment_date: updatedData.payment_date ?? null,
        paid_at: updatedData.paid_at ?? null,
      });

      const rollback = updateRes.rollback;
      if (isRevertingToDueOrOverdue) {
        setPaymentTransactions((prev) => prev.filter((tx) => tx.invoice_id !== invoiceToEdit.id));
      }

      // Update local state immediately
      setInvoices((prev) =>
        prev.map((i) =>
          i.id === invoiceToEdit.id
            ? {
                ...i,
                ...updatedData,
                ...(updateRes.data || {}),
                ...(isRevertingToDueOrOverdue && rollback?.restoredExpiryYmd && !(updateRes.data?.due_date)
                  ? { due_date: rollback.restoredExpiryYmd }
                  : {}),
              }
            : i
        )
      );
      if (editStatus === 'PAID' && resolvedPaidExpiry) {
        const subLower = (invoiceToEdit.subscriber_username || '').trim().toLowerCase();
        setPortalClients((prev) =>
          prev.map((c) =>
            (c.username || '').trim().toLowerCase() === subLower
              ? {
                  ...c,
                  expiry_date: `${resolvedPaidExpiry}T14:00:00+05:00`,
                  next_billing_date: resolvedPaidExpiry,
                  billing_anchor_day: resolveInstallationAnchorDay({
                    installationDate: (c as any).installation_date,
                    billingAnchorDay: c.billing_anchor_day,
                    createdAt: c.created_at,
                    expiryDate: resolvedPaidExpiry,
                  }),
                  account_status: 'ACTIVE',
                  billing_status: 'ACTIVE',
                  is_suspended: false,
                }
              : c
          )
        );
      } else if (isRevertingToDueOrOverdue && rollback?.rolledBack) {
        const subLower = (invoiceToEdit.subscriber_username || '').trim().toLowerCase();
        const isExpiredAfterRollback =
          rollback.restoredStatus === 'EXPIRED' || rollback.restoredStatus === 'SUSPENDED';
        setPortalClients((prev) =>
          prev.map((c) =>
            (c.username || '').trim().toLowerCase() === subLower
              ? {
                  ...c,
                  expiry_date: rollback.restoredExpiryYmd
                    ? `${rollback.restoredExpiryYmd}T14:00:00+05:00`
                    : null,
                  next_billing_date: rollback.restoredExpiryYmd || null,
                  billing_anchor_day: resolveInstallationAnchorDay({
                    installationDate: (c as any).installation_date,
                    billingAnchorDay: c.billing_anchor_day,
                    createdAt: c.created_at,
                    expiryDate: rollback.restoredExpiryYmd || undefined,
                  }),
                  account_status: (isExpiredAfterRollback
                    ? rollback.restoredStatus === 'SUSPENDED'
                      ? 'SUSPENDED'
                      : 'EXPIRED'
                    : 'ACTIVE') as SupabasePortalUser['account_status'],
                  billing_status: isExpiredAfterRollback ? 'SUSPENDED_EXPIRED' : 'ACTIVE',
                  is_suspended: isExpiredAfterRollback,
                  shifted_to_next_month: false,
                }
              : c
          )
        );
      }

      if (isRevertingToDueOrOverdue && rollback?.rolledBack) {
        setActionNotice(
          rollback.restoredExpiryYmd
            ? `Invoice #${invoiceToEdit.invoice_no} reverted to ${editStatus} & subscriber validity rolled back to ${rollback.restoredExpiryYmd} (${rollback.restoredStatus || 're-evaluated'}).`
            : `Invoice #${invoiceToEdit.invoice_no} reverted to ${editStatus} & subscriber status rolled back to ${rollback.restoredStatus || 'EXPIRED'}.`
        );
      } else {
        setActionNotice(`Invoice ${invoiceToEdit.invoice_no} updated successfully!${syncNote}`);
      }
      setTimeout(() => setActionNotice(null), 7000);
      setEditInvoiceError(null);
      setIsEditModalOpen(false);
      setInvoiceToEdit(null);
      await fetchInvoices();
    } catch (err: any) {
      setEditInvoiceError(err?.message || 'Failed to update invoice.');
    } finally {
      setIsSubmitting(false);
    }
  };

  // 7. Execute Invoice Delete via Backend/Supabase (+ Automatic Paid Validity Rollback & Linked Payment Cleanup)
  const handleDeleteInvoice = async () => {
    if (!perms.edit_delete_invoice) return;
    if (!invoiceToDelete) return;

    setDeleteInvoiceError(null);
    setIsSubmitting(true);
    try {
      const invoiceId = invoiceToDelete.id;
      const invoiceNo = invoiceToDelete.invoice_no;
      const subLower = (invoiceToDelete.subscriber_username || '').trim().toLowerCase();
      const invStatusUpper = String(invoiceToDelete.status || '').toUpperCase();
      const effectiveDeletePayments =
        deleteLinkedPayments || invStatusUpper === 'PAID' || invStatusUpper === 'PARTIAL';

      const res = await deleteInvoiceApi(invoiceId, {
        deleteLinkedPayments: effectiveDeletePayments,
      });

      // Remove from local state instantly
      setInvoices((prev) => prev.filter((i) => i.id !== invoiceId));
      if (effectiveDeletePayments || (res.deletedPaymentsCount && res.deletedPaymentsCount > 0)) {
        setPaymentTransactions((prev) => prev.filter((tx) => tx.invoice_id !== invoiceId));
      }

      const rollback = res.rollback;
      if (rollback?.rolledBack && subLower) {
        const isExpiredAfterRollback =
          rollback.restoredStatus === 'EXPIRED' || rollback.restoredStatus === 'SUSPENDED';
        setPortalClients((prev) =>
          prev.map((c) =>
            (c.username || '').trim().toLowerCase() === subLower
              ? {
                  ...c,
                  expiry_date: rollback.restoredExpiryYmd
                    ? `${rollback.restoredExpiryYmd}T14:00:00+05:00`
                    : null,
                  next_billing_date: rollback.restoredExpiryYmd || null,
                  billing_anchor_day: resolveInstallationAnchorDay({
                    installationDate: (c as any).installation_date,
                    billingAnchorDay: c.billing_anchor_day,
                    createdAt: c.created_at,
                    expiryDate: rollback.restoredExpiryYmd || undefined,
                  }),
                  account_status: (isExpiredAfterRollback
                    ? rollback.restoredStatus === 'SUSPENDED'
                      ? 'SUSPENDED'
                      : 'EXPIRED'
                    : 'ACTIVE') as SupabasePortalUser['account_status'],
                  billing_status: isExpiredAfterRollback ? 'SUSPENDED_EXPIRED' : 'ACTIVE',
                  is_suspended: isExpiredAfterRollback,
                  shifted_to_next_month: false,
                }
              : c
          )
        );
      }

      const txNote =
        res.deletedPaymentsCount && res.deletedPaymentsCount > 0
          ? ` Removed ${res.deletedPaymentsCount} linked payment receipt(s).`
          : '';
      if (rollback?.rolledBack) {
        setActionNotice(
          rollback.restoredExpiryYmd
            ? `Invoice deleted & subscriber validity rolled back to ${rollback.restoredExpiryYmd}.${txNote}`
            : `Invoice ${invoiceNo} deleted & subscriber status rolled back to ${rollback.restoredStatus || 'EXPIRED'}.${txNote}`
        );
      } else {
        setActionNotice(`Invoice ${invoiceNo} deleted successfully.${txNote}`);
      }
      setTimeout(() => setActionNotice(null), 7000);
      setDeleteInvoiceError(null);
      setInvoiceToDelete(null);
      await fetchInvoices();
    } catch (err: any) {
      const msg = err?.message || 'Failed to delete invoice.';
      setDeleteInvoiceError(msg);
      setActionNotice(`Failed to delete invoice: ${msg}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Client lookup map (used for grace/overdue/shifted badges & filters)
  const clientByUsername = useMemo(() => {
    const map: Record<string, SupabasePortalUser> = {};
    for (const c of portalClients) {
      const key = (c.username || '').trim().toLowerCase();
      if (key) map[key] = c;
    }
    return map;
  }, [portalClients]);

  // Index open unpaid/partial invoices per lowercase username for O(1) prior-arrears computation
  const unpaidInvoicesByUsername = useMemo(() => {
    const map: Record<string, SupabaseInvoice[]> = {};
    for (const inv of invoices || []) {
      const uname = (inv.subscriber_username || '').trim().toLowerCase();
      if (!uname) continue;
      const st = (inv.status || '').toUpperCase();
      const bal = Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0));
      if (st === 'PAID' || bal <= 0) continue;
      if (!map[uname]) map[uname] = [];
      map[uname].push(inv);
    }
    return map;
  }, [invoices]);

  // Multi-Tier Reseller Scope Isolation + Admin Dealer/Sub-Dealer Filter
  const resellerScope = useMemo(
    () => resolveResellerScope(currentUser, [...allResellers, ...portalClients]),
    [currentUser, allResellers, portalClients]
  );

  const adminDealerSelection = useMemo(
    () => resolveAdminDealerFilterIds(dealerFilter, allResellers, true),
    [dealerFilter, allResellers]
  );

  const subscriberOwnerByUsername = useMemo(() => {
    const map = new Map<string, { dealer_id?: string | null; sub_dealer_id?: string | null }>();
    for (const c of portalClients) {
      const key = String(c.username || '').trim().toLowerCase();
      if (key) {
        map.set(key, {
          dealer_id: c.dealer_id || null,
          sub_dealer_id: c.sub_dealer_id || null,
        });
      }
    }
    return map;
  }, [portalClients]);

  const scopedPortalClients = useMemo(() => {
    return (portalClients || []).filter((client) => {
      if (resellerScope.isIsolated) {
        return isVisibleToCurrentUser(client, currentUser, {
          childSubDealerIds: resellerScope.allowedResellerIds,
          allowedSubscriberUsernames: resellerScope.allowedSubscriberUsernames,
        });
      }
      return doesRecordMatchAdminOwnerFilter(client, adminDealerSelection, subscriberOwnerByUsername);
    });
  }, [portalClients, resellerScope, currentUser, adminDealerSelection, subscriberOwnerByUsername]);

  // Strict Multi-Tenant Field Agents & Recovery Staff Isolation
  // - ADMIN: Master ISP direct field agents by default (with optional Dealer/Sub-Dealer inspector dropdown)
  // - DEALER: ONLY own created agents + child Sub-Dealers' agents
  // - SUB_DEALER: ONLY own created agents (sub_dealer_id === self || created_by_id === self)
  const scopedPortalAgents = useMemo(() => {
    if (resellerScope.isIsolated && isLoading && portalAgents.length === 0) return [];
    return filterFieldAgentsForUser(portalAgents, currentUser, {
      childSubDealerIds: resellerScope.allowedResellerIds,
      adminOwnerFilter: staffOwnerFilter,
      allResellers,
    });
  }, [portalAgents, currentUser, resellerScope, staffOwnerFilter, allResellers, isLoading]);

  const scopedLiveFieldStaff = useMemo(() => {
    if (resellerScope.isIsolated && isLoading && liveFieldStaff.length === 0) return [];
    const filteredLedger = filterFieldAgentsForUser(liveFieldStaff, currentUser, {
      childSubDealerIds: resellerScope.allowedResellerIds,
      adminOwnerFilter: staffOwnerFilter,
      allResellers,
    });
    if (filteredLedger.length > 0) return filteredLedger;
    // Also synthesize clean cards for newly created scoped agents before their first transaction
    return scopedPortalAgents.map((a) => ({
      id: a.id,
      username: a.username,
      role: String(a.role || 'AGENT').toUpperCase(),
      tier_level: a.tier_level ?? 'STAFF',
      dealer_id: a.dealer_id ?? null,
      sub_dealer_id: a.sub_dealer_id ?? null,
      created_by_id: a.created_by_id ?? null,
      name: a.full_name || a.username,
      phone: a.phone || '',
      email: `${a.username}@youthnet.pk`,
      assignedArea: a.area || 'Field Sector',
      status: 'active' as const,
      cashInHand: Number(a.cash_in_hand) || 0,
      totalCollectedToday: 0,
      activeTicketsAssigned: 0,
      baseSalary: Number(a.base_salary) || 0,
      advanceSalaryTaken: Number(a.advance_balance) || 0,
      advanceSalaryReturned: 0,
      totalCashCollected: 0,
      totalHandedOver: 0,
      advanceBalance: Number(a.advance_balance) || 0,
      netPayable: Math.max(0, (Number(a.base_salary) || 0) - (Number(a.advance_balance) || 0)),
      totalSalaryPaid: 0,
      expensesRecorded: 0,
    }));
  }, [
    liveFieldStaff,
    scopedPortalAgents,
    currentUser,
    resellerScope,
    staffOwnerFilter,
    allResellers,
    isLoading,
  ]);

  const scopedInvoices = useMemo(() => {
    return (invoices || []).filter((inv) => {
      const uname = (inv.subscriber_username || '').trim().toLowerCase();
      const client = clientByUsername[uname];
      const enrichedRecord = {
        ...inv,
        subscriber_username: uname,
        dealer_id: inv.dealer_id || client?.dealer_id || null,
        sub_dealer_id: inv.sub_dealer_id || client?.sub_dealer_id || null,
        created_by_id: inv.created_by_id || client?.created_by_id || null,
      };

      if (resellerScope.isIsolated) {
        return doesInvoiceMatchScope(enrichedRecord, resellerScope);
      }
      return doesRecordMatchAdminOwnerFilter(
        enrichedRecord,
        adminDealerSelection,
        subscriberOwnerByUsername
      );
    });
  }, [invoices, clientByUsername, resellerScope, adminDealerSelection, subscriberOwnerByUsername]);

  const invoiceById = useMemo(() => {
    const map = new Map<string, SupabaseInvoice>();
    for (const inv of scopedInvoices) {
      if (inv?.id) map.set(inv.id, inv);
    }
    return map;
  }, [scopedInvoices]);

  // Date-filtered Invoices & Payments (strictly scoped by reseller/dealer filter)
  const dateFilteredInvoices = useMemo(() => {
    return scopedInvoices.filter((inv) =>
      matchesDateFilter([inv.payment_date, inv.paid_at, inv.created_at, inv.due_date], dateFilter)
    );
  }, [scopedInvoices, dateFilter]);

  const dateFilteredPayments = useMemo(() => {
    const scopedUsernames = new Set<string>([
      ...scopedInvoices.map((i) => String(i.subscriber_username || '').trim().toLowerCase()),
      ...scopedPortalClients.map((c) => String(c.username || '').trim().toLowerCase()),
    ]);
    return (paymentTransactions || []).filter((tx) => {
      if (resellerScope.isIsolated || adminDealerSelection.mode !== 'ALL') {
        const u = String(tx.subscriber_username || '').trim().toLowerCase();
        if (!scopedUsernames.has(u)) return false;
      }
      const linkedInv = tx.invoice_id ? invoiceById.get(tx.invoice_id) : undefined;
      return matchesDateFilter(
        tx.payment_date || linkedInv?.payment_date || linkedInv?.paid_at || tx.created_at,
        dateFilter
      );
    });
  }, [
    paymentTransactions,
    invoiceById,
    dateFilter,
    scopedInvoices,
    scopedPortalClients,
    resellerScope.isIsolated,
    adminDealerSelection.mode,
  ]);

  const availableAreas = useMemo(() => {
    const areaSet = new Set<string>();
    for (const inv of dateFilteredInvoices) {
      const c = clientByUsername[(inv?.subscriber_username || '').trim().toLowerCase()];
      const area = String(c?.area || '').trim();
      if (area) areaSet.add(area);
    }
    for (const c of scopedPortalClients) {
      const area = String(c?.area || '').trim();
      if (area) areaSet.add(area);
    }
    return Array.from(areaSet).sort((a, b) => a.localeCompare(b));
  }, [dateFilteredInvoices, scopedPortalClients, clientByUsername]);

  const availableAgentOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const ag of scopedPortalAgents) {
      if (ag?.id) map.set(ag.id, ag.full_name || ag.username);
    }
    for (const inv of dateFilteredInvoices) {
      const aid = String(inv?.assigned_agent_id || '').trim();
      const aname = String(inv?.assigned_agent_name || '').trim();
      if (aid && !map.has(aid)) {
        map.set(aid, aname || aid);
      } else if (!aid && aname && !map.has(`name:${aname.toLowerCase()}`)) {
        map.set(`name:${aname.toLowerCase()}`, aname);
      }
    }
    return Array.from(map.entries())
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [scopedPortalAgents, dateFilteredInvoices]);

  // Period + Owner + Area + Agent + Search filtered invoices (shared by status counts and Excel export)
  const periodAndSearchFilteredInvoices = useMemo(() => {
    const searchClean = (searchTerm || '').trim().toLowerCase();
    return dateFilteredInvoices.filter((inv) => {
      const client = clientByUsername[(inv?.subscriber_username || '').trim().toLowerCase()] || null;
      const clientName = String(client?.full_name || '').toLowerCase();
      const clientPhone = String(client?.phone || '').toLowerCase();
      const clientArea = String(client?.area || '').trim();
      const clientAreaLower = clientArea.toLowerCase();

      const matchSearch =
        !searchClean ||
        (inv?.invoice_no || '').toLowerCase().includes(searchClean) ||
        (inv?.subscriber_username || '').toLowerCase().includes(searchClean) ||
        clientName.includes(searchClean) ||
        clientPhone.includes(searchClean) ||
        clientAreaLower.includes(searchClean) ||
        Boolean(inv?.assigned_agent_name && (inv.assigned_agent_name || '').toLowerCase().includes(searchClean));

      const matchArea =
        areaFilter === 'ALL' || clientAreaLower === areaFilter.trim().toLowerCase();

      let matchAgent = true;
      if (agentFilter === 'UNASSIGNED') {
        matchAgent = !inv?.assigned_agent_id && !String(inv?.assigned_agent_name || '').trim();
      } else if (agentFilter !== 'ALL') {
        if (agentFilter.startsWith('name:')) {
          const targetName = agentFilter.slice(5);
          matchAgent = String(inv?.assigned_agent_name || '').trim().toLowerCase() === targetName;
        } else {
          const targetLabel =
            availableAgentOptions.find((o) => o.value === agentFilter)?.label.toLowerCase() || '';
          matchAgent =
            String(inv?.assigned_agent_id || '') === agentFilter ||
            (Boolean(targetLabel) &&
              String(inv?.assigned_agent_name || '').trim().toLowerCase() === targetLabel);
        }
      }

      return matchSearch && matchArea && matchAgent;
    });
  }, [dateFilteredInvoices, searchTerm, areaFilter, agentFilter, clientByUsername, availableAgentOptions]);

  const invoiceStatusCounts = useMemo(() => {
    let due = 0;
    let partial = 0;
    let paid = 0;
    let overdue = 0;
    let grace = 0;
    for (const inv of periodAndSearchFilteredInvoices) {
      const balanceDue = Math.max(0, (Number(inv?.amount) || 0) - (Number(inv?.paid_amount) || 0));
      const displayStatus = balanceDue === 0 ? 'PAID' : (inv?.status || 'DUE').toUpperCase();
      const client = clientByUsername[(inv?.subscriber_username || '').trim().toLowerCase()] || null;
      if (displayStatus === 'PAID') paid++;
      else if (displayStatus === 'PARTIAL') partial++;
      else due++;

      if (
        isInvoiceOverdueOrGraceExpired({
          status: inv?.status,
          amount: inv?.amount,
          paidAmount: inv?.paid_amount,
          dueDate: inv?.due_date,
          shiftedToNextMonth: inv?.shifted_to_next_month,
          subscriber: client,
        })
      ) {
        overdue++;
      }
      if (balanceDue > 0 && displayStatus !== 'PAID' && hasSubscriberActiveGrace(client)) {
        grace++;
      }
    }
    return {
      all: periodAndSearchFilteredInvoices.length,
      due,
      partial,
      paid,
      overdue,
      grace,
    };
  }, [periodAndSearchFilteredInvoices, clientByUsername]);

  // Filtered Invoices (Date + Owner + Area + Agent + Search + Status)
  const filteredInvoices = useMemo(() => {
    return periodAndSearchFilteredInvoices.filter((inv) => {
      const balanceDue = Math.max(0, (Number(inv?.amount) || 0) - (Number(inv?.paid_amount) || 0));
      const displayStatus = balanceDue === 0 ? 'PAID' : (inv?.status || 'DUE').toUpperCase();
      const client = clientByUsername[(inv?.subscriber_username || '').trim().toLowerCase()] || null;

      return statusFilter === 'ALL'
        ? true
        : statusFilter === 'PAID'
        ? displayStatus === 'PAID'
        : statusFilter === 'PARTIAL'
        ? displayStatus === 'PARTIAL'
        : statusFilter === 'OVERDUE'
        ? isInvoiceOverdueOrGraceExpired({
            status: inv?.status,
            amount: inv?.amount,
            paidAmount: inv?.paid_amount,
            dueDate: inv?.due_date,
            shiftedToNextMonth: inv?.shifted_to_next_month,
            subscriber: client,
          })
        : statusFilter === 'GRACE'
        ? balanceDue > 0 && displayStatus !== 'PAID' && hasSubscriberActiveGrace(client)
        : displayStatus === 'DUE';
    });
  }, [periodAndSearchFilteredInvoices, statusFilter, clientByUsername]);

  const handleExportBillingExcel = (mode: BillingExcelExportMode = 'full') => {
    setIsExportMenuOpen(false);
    try {
      const ownerLabel =
        dealerFilter === 'ALL'
          ? 'All Owners'
          : dealerFilter === 'DIRECT_ISP'
          ? 'Master Direct ISP'
          : (() => {
              const found = allResellers.find((r) => r.id === dealerFilter);
              return found ? `${found.full_name || found.username} (@${found.username})` : dealerFilter;
            })();
      const agentLabel =
        agentFilter === 'ALL'
          ? undefined
          : agentFilter === 'UNASSIGNED'
          ? 'Unassigned'
          : availableAgentOptions.find((o) => o.value === agentFilter)?.label || agentFilter;

      const exported = exportBillingWorkbookToExcel({
        invoices: periodAndSearchFilteredInvoices,
        paymentTransactions,
        clientByUsername,
        dateFilter,
        searchTerm,
        areaFilter,
        agentFilter,
        agentFilterLabel: agentLabel,
        ownerFilterLabel: ownerLabel,
        companyName: 'Youth Net Service',
        exportedBy: currentUser?.fullName || currentUser?.username || 'Billing Desk',
        mode,
      });

      const sheetSummary =
        mode === 'paid'
          ? `${exported.paidCount} PAID invoice(s)`
          : mode === 'due'
          ? `${exported.dueCount} DUE/PARTIAL invoice(s)`
          : `Summary + ${exported.paidCount} Paid + ${exported.dueCount} Due/Partial`;
      setActionNotice(`Exported Excel workbook "${exported.filename}" (${sheetSummary}).`);
      setTimeout(() => setActionNotice(null), 8000);
    } catch (err: any) {
      setActionNotice(`Excel export failed: ${err?.message || 'Unable to generate workbook.'}`);
    }
  };

  const handleSort = (field: BillingSortField) => {
    if (sortField === field) {
      setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  const sortedInvoices = useMemo(() => {
    return sortBillingItems(filteredInvoices, sortField, sortDirection, (inv) => {
      const totalAmount = Number(inv?.amount || 0);
      const alreadyPaid = Number(inv?.paid_amount || 0);
      const balanceDue = Math.max(0, totalAmount - alreadyPaid);
      const displayStatus = balanceDue === 0 ? 'PAID' : (inv?.status || 'DUE').toUpperCase();
      const client = clientByUsername[(inv?.subscriber_username || '').trim().toLowerCase()] || null;
      const isOverdue = isInvoiceOverdueOrGraceExpired({
        status: inv?.status,
        amount: inv?.amount,
        paidAmount: inv?.paid_amount,
        dueDate: inv?.due_date,
        shiftedToNextMonth: inv?.shifted_to_next_month,
        subscriber: client,
      });
      return {
        invoiceNo: String(inv?.invoice_no || ''),
        subscriber: String(inv?.subscriber_username || client?.full_name || ''),
        agent: String(inv?.assigned_agent_name || ''),
        dueDate: inv?.due_date,
        amount: totalAmount,
        status: displayStatus,
        isOverdue,
      };
    });
  }, [filteredInvoices, sortField, sortDirection, clientByUsername]);

  const renderSortIndicator = (field: BillingSortField) => {
    if (sortField === field) {
      return (
        <span className="ml-1 text-cyan-400 font-bold text-[10px]" aria-hidden="true">
          {sortDirection === 'asc' ? '▲' : '▼'}
        </span>
      );
    }
    return (
      <span className="ml-1 text-slate-600 group-hover/sort:text-slate-400 text-[10px]" aria-hidden="true">
        ⇅
      </span>
    );
  };

  const selectableUnpaidInvoices = useMemo(
    () =>
      sortedInvoices.filter((inv) => {
        const balanceDue = Math.max(0, (Number(inv?.amount) || 0) - (Number(inv?.paid_amount) || 0));
        const displayStatus = balanceDue === 0 ? 'PAID' : (inv?.status || 'DUE').toUpperCase();
        return balanceDue > 0 && displayStatus !== 'PAID';
      }),
    [sortedInvoices]
  );

  const selectedInvoices = useMemo(
    () => selectableUnpaidInvoices.filter((inv) => Boolean(selectedInvoiceIds[inv.id])),
    [selectableUnpaidInvoices, selectedInvoiceIds]
  );

  const selectedInvoicesTotal = useMemo(
    () =>
      selectedInvoices.reduce(
        (sum, inv) => sum + Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0)),
        0
      ),
    [selectedInvoices]
  );

  const allUnpaidSelected =
    selectableUnpaidInvoices.length > 0 &&
    selectedInvoices.length === selectableUnpaidInvoices.length;

  const toggleSelectAllInvoices = () => {
    if (allUnpaidSelected) {
      setSelectedInvoiceIds((prev) => {
        const next = { ...prev };
        for (const inv of selectableUnpaidInvoices) {
          delete next[inv.id];
        }
        return next;
      });
    } else {
      setSelectedInvoiceIds((prev) => {
        const next = { ...prev };
        for (const inv of selectableUnpaidInvoices) {
          next[inv.id] = true;
        }
        return next;
      });
    }
  };

  const toggleSelectOneInvoice = (invoiceId: string) => {
    if (!invoiceId) return;
    setSelectedInvoiceIds((prev) => ({ ...prev, [invoiceId]: !prev[invoiceId] }));
  };

  const bulkAgentOptions = useMemo(() => {
    if (scopedLiveFieldStaff.length > 0) {
      return scopedLiveFieldStaff.map((s) => ({
        id: s.id,
        full_name: s.name,
        area: s.assignedArea,
        role: s.role,
      }));
    }
    return scopedPortalAgents.map((a) => ({
      id: a.id,
      full_name: a.full_name,
      area: a.area,
      role: a.role,
    }));
  }, [scopedLiveFieldStaff, scopedPortalAgents]);

  const handleConfirmBulkReceive = async (payload: {
    paymentMethod: string;
    paymentDateYmd: string;
    agentId: string;
    agentName: string;
    referenceNote: string;
  }) => {
    if (!canBulkReceive) return;
    if (selectedInvoices.length === 0 || isBulkReceiving) return;
    setIsBulkReceiving(true);
    setBulkReceiveProgress(`Processing 0 / ${selectedInvoices.length}...`);
    try {
      const res = await bulkReceivePayments({
        items: selectedInvoices.map((inv) => ({
          invoice: inv,
          amountToCollect: Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0)),
        })),
        allInvoices: invoices,
        portalClients,
        paymentMethod: payload.paymentMethod,
        paymentDateYmd: payload.paymentDateYmd,
        agentId: payload.agentId || null,
        agentName: payload.agentName,
        collectedByName: currentUser?.fullName || payload.agentName,
        referenceNote: payload.referenceNote,
        activeRouter: activeRouterRef.current,
        onProgress: (curr, total, label) => {
          setBulkReceiveProgress(`Collecting ${curr} / ${total} (${label})...`);
        },
      });

      setSelectedInvoiceIds({});
      setIsBulkReceiveModalOpen(false);
      setActionNotice(
        `Bulk Payment Complete (${payload.paymentDateYmd}): Settled ${res.settledInvoicesCount} invoice(s) (${formatCurrency(
          res.totalCollected,
          0
        )}) via ${payload.paymentMethod}${
          payload.agentId ? ` -> Credited ${payload.agentName}` : ''
        } • Restored ${res.restoredSubscribersCount} MikroTik account(s) & kicked ${
          res.kickedSessions
        } session(s)${res.errors.length > 0 ? ` (${res.errors.length} warning)` : ''}.`
      );
      setTimeout(() => setActionNotice(null), 10000);
      await fetchInvoices();
    } catch (err: any) {
      setActionNotice(`Bulk payment notice: ${err?.message || 'Unable to process bulk payment'}`);
    } finally {
      setIsBulkReceiving(false);
      setBulkReceiveProgress(null);
    }
  };

  // Dynamic Period Aggregate Metrics (Collections strictly evaluated by Payment Received Date)
  const totalBilled = dateFilteredInvoices.reduce((acc, i) => acc + (Number(i.amount) || 0), 0);
  const totalPaid = useMemo(() => {
    const recordedPaidByInvId: Record<string, number> = {};
    for (const tx of paymentTransactions || []) {
      const amt = Number(tx.amount_paid) || 0;
      if (amt > 0 && tx.invoice_id) {
        recordedPaidByInvId[tx.invoice_id] = (recordedPaidByInvId[tx.invoice_id] || 0) + amt;
      }
    }
    let collectedSum = 0;
    for (const tx of dateFilteredPayments) {
      collectedSum += Number(tx.amount_paid) || 0;
    }
    for (const inv of scopedInvoices) {
      const totalAmt = Number(inv.amount) || 0;
      const statusUpper = String(inv.status || '').toUpperCase();
      const paidAmt = Number(inv.paid_amount) || (statusUpper === 'PAID' ? totalAmt : 0);
      const residual = Math.max(0, paidAmt - (recordedPaidByInvId[inv.id] || 0));
      if (residual > 0) {
        const receiptRaw = inv.payment_date || inv.paid_at || inv.created_at || inv.due_date;
        if (matchesDateFilter(receiptRaw, dateFilter)) {
          collectedSum += residual;
        }
      }
    }
    return collectedSum;
  }, [paymentTransactions, dateFilteredPayments, scopedInvoices, dateFilter]);

  const totalDue = dateFilteredInvoices
    .reduce((acc, i) => acc + Math.max(0, (Number(i.amount) || 0) - (Number(i.paid_amount) || 0)), 0);
  const totalAgentCash =
    scopedLiveFieldStaff.length > 0
      ? scopedLiveFieldStaff.reduce((acc, a) => acc + (Number(a.cashInHand) || 0), 0)
      : (scopedPortalAgents || []).reduce((acc, a) => acc + (Number(a.cash_in_hand) || 0), 0);

  const activePaymentAccounts = useMemo(
    () => (paymentAccounts || []).filter((acc) => acc.is_active !== false),
    [paymentAccounts]
  );

  const handleShiftInvoiceNextMonth = async (inv: SupabaseInvoice) => {
    if (shiftingInvoiceId === inv.id) return;
    if (!canUseGraceAndShift && !perms.edit_delete_invoice) {
      showWaToast(
        {
          status: 'warning',
          title: 'Permission required to generate next month’s invoice.',
          subtitle: 'Contact Admin to enable billing shift/invoice creation.',
        },
        7000
      );
      return;
    }

    const uname = String(inv.subscriber_username || '').trim().toLowerCase();
    const client = clientByUsername[uname] || null;
    setShiftingInvoiceId(inv.id);
    showWaToast({
      status: 'sending',
      title: `Generating next month's bill for @${uname}...`,
      subtitle: `Source #${inv.invoice_no} · Due ${inv.due_date || 'N/A'}`,
    });

    try {
      const res = await generateNextMonthBillOnShift({
        sourceInvoice: inv,
        subscriber: client,
        allInvoices: invoices,
        paymentAccounts: activePaymentAccounts,
      });

      if (res.alreadyExists) {
        const warnTitle = "Next month's invoice already exists for this subscriber.";
        const warnSub = res.existingInvoiceNo
          ? `Existing bill #${res.existingInvoiceNo} (${res.billingMonthLabel}) for @${uname}`
          : `${res.billingMonthLabel} bill already open for @${uname}`;
        showWaToast({ status: 'warning', title: warnTitle, subtitle: warnSub }, 8000);
        setActionNotice(`${warnTitle} (${warnSub})`);
        setTimeout(() => setActionNotice(null), 8000);
        return;
      }

      if (!res.ok) {
        const errMsg = res.error || `Unable to generate next month's invoice for @${uname}.`;
        showWaToast({ status: 'error', title: errMsg, subtitle: `Invoice #${inv.invoice_no}` }, 9000);
        setActionNotice(errMsg);
        return;
      }

      if (res.invoice) {
        setInvoices((prev) => {
          const exists = prev.some(
            (row) => row.id === res.invoice!.id || row.invoice_no === res.invoice!.invoice_no
          );
          return exists ? prev : [res.invoice!, ...prev];
        });
      }

      const formattedAmount = Math.round(Number(res.amount || 0)).toLocaleString();
      const confirmTitle = `Shifted to ${res.billingMonthLabel}: New invoice #${res.invoiceNo} (Rs. ${formattedAmount}) added.`;
      const prevBalNote =
        res.previousUnpaidBalance > 0
          ? ` · Prior unpaid Rs. ${Math.round(res.previousUnpaidBalance).toLocaleString()}`
          : '';
      const waDetail = res.whatsappSent
        ? `WhatsApp bill sent to ${formatWhatsAppDisplayPhone(res.whatsappPhone || '') || res.whatsappPhone}${prevBalNote}`
        : res.whatsappAttempted && res.whatsappError
        ? `Due ${res.newDueDate}${prevBalNote} · WhatsApp skipped: ${res.whatsappError}`
        : `Due ${res.newDueDate}${prevBalNote}`;

      showWaToast(
        {
          status: 'sent',
          title: confirmTitle,
          subtitle: waDetail,
        },
        9000
      );
      setActionNotice(`${confirmTitle} ${waDetail}`);
      setTimeout(() => setActionNotice(null), 9000);

      await fetchInvoices();
    } catch (err: any) {
      const errMsg = err?.message || 'Unexpected error while generating next month bill.';
      showWaToast(
        { status: 'error', title: `Unable to shift invoice #${inv.invoice_no}`, subtitle: errMsg },
        9000
      );
      setActionNotice(`Unable to shift invoice #${inv.invoice_no}: ${errMsg}`);
    } finally {
      setShiftingInvoiceId(null);
    }
  };

  const preExpiryReminderQueue = useMemo(
    () =>
      buildPreExpiryReminderQueue({
        subscribers: scopedPortalClients,
        invoices: scopedInvoices,
        maxDays: whatsappConfig.auto_remind_days_before ?? 3,
      }),
    [scopedPortalClients, scopedInvoices, whatsappConfig.auto_remind_days_before]
  );

  const supportWhatsapp = whatsappConfig.support_whatsapp || DEFAULT_SUPPORT_WHATSAPP;

  const allRemindersSelected =
    preExpiryReminderQueue.length > 0 &&
    preExpiryReminderQueue.every((item) => Boolean(selectedReminderKeys[item.key]));

  const selectedReminderItems = useMemo(
    () => preExpiryReminderQueue.filter((item) => Boolean(selectedReminderKeys[item.key])),
    [preExpiryReminderQueue, selectedReminderKeys]
  );

  const toggleSelectReminderKey = (key: string) => {
    setSelectedReminderKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const toggleSelectAllReminders = () => {
    if (allRemindersSelected) {
      setSelectedReminderKeys({});
      return;
    }
    const next: Record<string, boolean> = {};
    for (const item of preExpiryReminderQueue) {
      next[item.key] = true;
    }
    setSelectedReminderKeys(next);
  };

  const handleSendPreExpiryReminder = async (item: (typeof preExpiryReminderQueue)[number]) => {
    if (!isValidWhatsAppPhone(item.phone)) {
      showWaToast(
        {
          status: 'error',
          title: 'Subscriber phone number missing. Please update contact number first.',
          subtitle: `Unable to send reminder to ${item.fullName || item.username}.`,
        },
        8000
      );
      return;
    }

    const formattedPhone = formatWhatsAppDisplayPhone(item.phone);
    showWaToast({
      status: 'sending',
      title: `Sending WhatsApp invoice reminder to ${item.fullName || item.username}...`,
      subtitle: formattedPhone,
    });

    const res = await triggerAutoWhatsAppNotification({
      eventType: 'PRE_EXPIRY_3D',
      manualTrigger: true,
      subscriberUsername: item.username,
      messageVars: {
        subscriberName: item.fullName,
        username: item.username,
        phone: item.phone,
        packageName: item.packageSpeed,
        daysRemaining: item.daysRemaining,
        expiryDate: item.expiryDate,
        invoiceNo: item.invoiceNo,
        amountDue: item.amountDue,
        baseAmount: item.baseAmount,
        discountAmount: item.discountAmount,
        previousUnpaidBalance: item.previousArrears,
        paymentAccounts: activePaymentAccounts,
      },
    });
    if (res.ok && res.status === 'SENT') {
      showWaToast(
        {
          status: 'sent',
          title: `WhatsApp sent to ${res.formattedPhone || formattedPhone}`,
          subtitle: `Renewal reminder sent via ${res.senderCompanyName || 'WhatsApp Gateway'}`,
        },
        7000
      );
    } else {
      showWaToast(
        {
          status: 'error',
          title: `WhatsApp reminder failed for ${item.fullName || item.username}`,
          subtitle: res.error || res.skippedReason || 'WhatsApp session is disconnected. Connect WhatsApp in WhatsApp & Branding.',
        },
        10000
      );
    }
  };

  const handleSendBulkPreExpiryReminders = async () => {
    if (isSendingBulkReminders) return;
    const targets =
      selectedReminderItems.length > 0 ? selectedReminderItems : preExpiryReminderQueue;
    if (targets.length === 0) return;

    setIsSendingBulkReminders(true);
    cancelBulkRemindersRef.current = false;
    let sentCount = 0;
    let failedCount = 0;
    let skippedNoPhone = 0;
    const total = targets.length;
    setBulkReminderProgress({ total, processed: 0, sent: 0, failed: 0 });

    showWaToast({
      status: 'sending',
      title: `Sending Bulk WhatsApp Reminders (0/${total})...`,
      subtitle: 'Dispatching pre-expiry & combined arrears reminders',
    });

    for (let i = 0; i < total; i++) {
      if (cancelBulkRemindersRef.current) break;
      const item = targets[i];
      if (!isValidWhatsAppPhone(item.phone)) {
        skippedNoPhone++;
        failedCount++;
      } else {
        try {
          const res = await triggerAutoWhatsAppNotification({
            eventType: 'PRE_EXPIRY_3D',
            manualTrigger: true,
            subscriberUsername: item.username,
            messageVars: {
              subscriberName: item.fullName,
              username: item.username,
              phone: item.phone,
              packageName: item.packageSpeed,
              daysRemaining: item.daysRemaining,
              expiryDate: item.expiryDate,
              invoiceNo: item.invoiceNo,
              amountDue: item.amountDue,
              baseAmount: item.baseAmount,
              discountAmount: item.discountAmount,
              previousUnpaidBalance: item.previousArrears,
              paymentAccounts: activePaymentAccounts,
            },
          });
          if (res.ok && res.status === 'SENT') {
            sentCount++;
          } else {
            failedCount++;
          }
        } catch {
          failedCount++;
        }
      }

      setBulkReminderProgress({
        total,
        processed: i + 1,
        sent: sentCount,
        failed: failedCount,
      });

      if (i < total - 1 && !cancelBulkRemindersRef.current) {
        await new Promise((r) => setTimeout(r, 450));
      }
    }

    setIsSendingBulkReminders(false);
    showWaToast(
      {
        status: sentCount > 0 && failedCount === 0 ? 'sent' : sentCount > 0 ? 'warning' : 'error',
        title: `Bulk WA Reminders Complete: ${sentCount}/${total} Sent`,
        subtitle:
          failedCount > 0
            ? `${failedCount} failed${skippedNoPhone > 0 ? ` (${skippedNoPhone} missing phone)` : ''}.`
            : 'All selected subscribers notified with combined payable totals.',
      },
      9000
    );
  };

  const handleCopyPreExpiryReminder = (item: (typeof preExpiryReminderQueue)[number]) => {
    const msg = buildPreExpiryReminderMessage({
      fullName: item.fullName,
      username: item.username,
      packageSpeed: item.packageSpeed,
      daysRemaining: item.daysRemaining,
      expiryDate: item.expiryDate,
      invoiceNo: item.invoiceNo,
      amountDue: item.amountDue,
      baseAmount: item.baseAmount,
      discountAmount: item.discountAmount,
      previousArrears: item.previousArrears,
      activePaymentAccounts,
      supportWhatsapp,
    });
    navigator.clipboard?.writeText(msg);
    setCopiedReminderKey(item.key);
    setTimeout(() => setCopiedReminderKey((prev) => (prev === item.key ? null : prev)), 2000);
  };

  const handleSendInvoiceWhatsApp = async (inv: SupabaseInvoice) => {
    if (sendingWaInvoiceId === inv.id) return;
    setSendingWaInvoiceId(inv.id);

    try {
      const unameLower = (inv.subscriber_username || '').trim().toLowerCase();
      let resolvedClient: Partial<SupabasePortalUser> | null = clientByUsername[unameLower]
        ? { ...clientByUsername[unameLower] }
        : null;

      // Always fetch latest phone from Supabase if missing/invalid in cached directory
      if (!isValidWhatsAppPhone(resolvedClient?.phone) && inv.subscriber_username) {
        try {
          const { data: freshSub } = await supabase
            .from('portal_users')
            .select('*')
            .ilike('username', inv.subscriber_username)
            .maybeSingle();
          if (freshSub) {
            resolvedClient = { ...(resolvedClient || {}), ...(freshSub as Partial<SupabasePortalUser>) };
          }
        } catch {
          // fall back to cached client record
        }
      }

      const resolvedPhone = resolvedClient?.phone || '';
      if (!isValidWhatsAppPhone(resolvedPhone)) {
        showWaToast(
          {
            status: 'error',
            title: 'Subscriber phone number missing. Please update contact number first.',
            subtitle: `Subscriber: ${resolvedClient?.full_name || inv.subscriber_username} (#${inv.invoice_no})`,
          },
          8000
        );
        return;
      }

      const totalAmount = Number(inv.amount) || 0;
      const paidAmount = Number(inv.paid_amount) || 0;
      const balanceDue = Math.max(0, totalAmount - paidAmount);
      const invDiscountRaw = Math.max(0, Number((inv as any).discount_amount) || 0);
      const subProfileDiscount = resolvedClient
        ? resolveSubscriberDiscountAmount(resolvedClient as any)
        : 0;
      const subProfileBase =
        Number((resolvedClient as any)?.commercial_rate) > 0
          ? Number((resolvedClient as any).commercial_rate)
          : Number(resolvedClient?.monthly_fee) || 0;
      const resolvedDiscount =
        invDiscountRaw > 0
          ? invDiscountRaw
          : subProfileDiscount > 0 &&
              subProfileBase > 0 &&
              Math.round(totalAmount) === Math.max(0, Math.round(subProfileBase - subProfileDiscount))
            ? subProfileDiscount
            : 0;
      const resolvedBaseAmount =
        Number((inv as any).base_amount) > 0
          ? Number((inv as any).base_amount)
          : resolvedDiscount > 0
            ? totalAmount + resolvedDiscount
            : totalAmount;
      const isPaid = balanceDue <= 0 || (inv.status || '').toUpperCase() === 'PAID';
      const { previousArrears } = isPaid
        ? { previousArrears: 0 }
        : computeSubscriberPreviousArrears({
            subscriberUsername: inv.subscriber_username,
            invoices: unpaidInvoicesByUsername[unameLower] || [],
            excludeInvoiceId: inv.id,
            excludeInvoiceNo: inv.invoice_no,
            targetDueDateYmd: inv.due_date,
            targetCreatedAt: inv.created_at,
          });
      const displayName = resolvedClient?.full_name || inv.subscriber_username;
      const formattedPhone = formatWhatsAppDisplayPhone(resolvedPhone);
      const docTypeLabel = isPaid ? 'receipt' : 'invoice';

      showWaToast({
        status: 'sending',
        title: `Sending WhatsApp ${docTypeLabel} to ${displayName}...`,
        subtitle: `Invoice #${inv.invoice_no} (${formattedPhone})`,
      });

      const res = await triggerAutoWhatsAppNotification({
        eventType: isPaid ? 'PAYMENT_RESTORED' : 'INVOICE_GENERATED',
        manualTrigger: true,
        subscriberUsername: inv.subscriber_username,
        subscriber: {
          ...(resolvedClient || {}),
          username: inv.subscriber_username,
          full_name: displayName,
          phone: resolvedPhone,
          dealer_id: resolvedClient?.dealer_id ?? inv.dealer_id ?? null,
          sub_dealer_id: resolvedClient?.sub_dealer_id ?? inv.sub_dealer_id ?? null,
        },
        messageVars: {
          subscriberName: displayName,
          username: inv.subscriber_username,
          phone: resolvedPhone,
          invoiceNo: inv.invoice_no,
          packageName:
            inv.package_name ||
            inv.package_profile ||
            resolvedClient?.package_speed ||
            'Fiber Broadband',
          amountPaid: isPaid ? (paidAmount > 0 ? paidAmount : totalAmount) : paidAmount,
          amountDue: isPaid ? 0 : balanceDue,
          totalAmount,
          baseAmount: resolvedBaseAmount,
          discountAmount: resolvedDiscount,
          previousUnpaidBalance: isPaid ? 0 : previousArrears,
          remainingBalance: balanceDue,
          dueDate: inv.due_date,
          expiryDate: inv.due_date,
          paymentMethod: 'Verified Payment',
          paymentAccounts: activePaymentAccounts,
        },
      });

      if (res.ok && res.status === 'SENT') {
        showWaToast(
          {
            status: 'sent',
            title: `WhatsApp sent to ${res.formattedPhone || formattedPhone}`,
            subtitle: `${isPaid ? 'Payment receipt' : 'Invoice'} #${inv.invoice_no} via ${res.senderCompanyName || 'WhatsApp Gateway'}`,
          },
          7000
        );
      } else {
        showWaToast(
          {
            status: 'error',
            title: `WhatsApp send failed for ${displayName}`,
            subtitle:
              res.error ||
              res.skippedReason ||
              'WhatsApp session is disconnected. Connect your session in WhatsApp & Branding.',
          },
          10000
        );
      }
    } finally {
      setSendingWaInvoiceId(null);
    }
  };

  return (
    <div className="w-full max-w-full min-w-0 box-border space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-slate-800 min-w-0">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-white flex items-center gap-2">
              <CreditCard className="w-5 h-5 sm:w-6 sm:h-6 text-cyan-400 shrink-0" />
              <span>Billing &amp; Invoices (Supabase PostgreSQL)</span>
            </h1>
            <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-950 text-emerald-400 border border-emerald-800 flex items-center gap-1 shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span>
              Live PostgreSQL
            </span>
            <span
              className="px-2.5 py-0.5 rounded text-[11px] font-semibold bg-[#EEF2FF] text-[#3730A3] border border-[#C7D2FE] dark:bg-cyan-950/70 dark:text-cyan-300 dark:border-cyan-800/80 flex items-center gap-1.5 shrink-0"
              title={
                autoBillingStatus?.lastRunAt
                  ? `Last auto-billing run: ${new Date(autoBillingStatus.lastRunAt).toLocaleString()} (${autoBillingStatus.lastTrigger || 'scheduled'}) • Scanned ${autoBillingStatus.lastScanned}`
                  : 'Automatic 3-day pre-expiry scheduler runs on startup and every 6 hours (Asia/Karachi)'
              }
            >
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
              <span>
                Auto-Billing Cron: Active ({autoBillingStatus?.daysBeforeExpiry ?? 3} Days Before Expiry)
                {autoBillingStatus?.lastRunAt
                  ? ` · Last run: ${autoBillingStatus.lastInvoicesGenerated} generated`
                  : ''}
              </span>
            </span>
          </div>
          <p className="text-slate-400 text-sm mt-1">
            Realtime invoice lifecycle, automated collections reconciliation, and field agent cash settlement.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setIsPaymentAccountsOpen(true)}
            className="px-3.5 py-2.5 rounded-xl border border-emerald-700/60 bg-emerald-950/50 hover:bg-emerald-900/60 text-emerald-300 font-semibold text-xs flex items-center gap-2 transition cursor-pointer whitespace-nowrap shrink-0"
            title="Manage Bank/Wallet Accounts & Support WhatsApp Config"
          >
            <Landmark className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>Payment Accounts &amp; WhatsApp</span>
          </button>

          <button
            type="button"
            onClick={handleRunAnniversaryCron}
            disabled={isRunningCron}
            className="px-3.5 py-2.5 rounded-xl border border-cyan-700/60 bg-cyan-950/50 hover:bg-cyan-900/60 text-cyan-300 font-semibold text-xs flex items-center gap-2 transition cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
            title="Scan active subscribers expiring within 3 days, generate discounted DUE invoices, and auto-deliver via Baileys WhatsApp"
          >
            <RefreshCw className={`w-4 h-4 text-cyan-400 shrink-0 ${isRunningCron ? 'animate-spin' : ''}`} />
            <span>{isRunningCron ? 'Running Auto-Billing...' : 'Run 3-Day Pre-Expiry Auto-Billing'}</span>
          </button>

          <div ref={exportMenuRef} className="relative flex items-center shrink-0">
            <button
              type="button"
              onClick={() => handleExportBillingExcel('full')}
              disabled={isLoading}
              className="px-3.5 py-2.5 rounded-l-xl border border-emerald-600/70 bg-emerald-700/80 hover:bg-emerald-600 text-white font-semibold text-xs flex items-center gap-2 transition cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 shadow-sm"
              title="Export filtered billing report as multi-sheet Excel workbook (Summary, Paid Users, Due Users)"
            >
              <FileSpreadsheet className="w-4 h-4 shrink-0" />
              <span>Export Excel (.xlsx)</span>
            </button>
            <button
              type="button"
              onClick={() => setIsExportMenuOpen((prev) => !prev)}
              disabled={isLoading}
              aria-label="More Excel export options"
              className="px-2 py-2.5 rounded-r-xl border border-l-0 border-emerald-600/70 bg-emerald-800/90 hover:bg-emerald-600 text-white transition cursor-pointer shrink-0 disabled:opacity-50"
            >
              <ChevronDown className="w-4 h-4" />
            </button>
            {isExportMenuOpen && (
              <div className="absolute right-0 top-full mt-1.5 z-50 w-60 rounded-xl border border-slate-700 bg-[#0F172A] shadow-2xl overflow-hidden py-1">
                <button
                  type="button"
                  onClick={() => handleExportBillingExcel('full')}
                  className="w-full px-3.5 py-2.5 text-left text-xs text-slate-100 hover:bg-emerald-600/20 hover:text-emerald-300 flex items-center gap-2 transition cursor-pointer"
                >
                  <FileSpreadsheet className="w-4 h-4 text-emerald-400 shrink-0" />
                  <div>
                    <div className="font-semibold">Full Workbook (3 Sheets)</div>
                    <div className="text-[11px] text-slate-400">Summary + Paid Users + Due Users</div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => handleExportBillingExcel('paid')}
                  className="w-full px-3.5 py-2 text-left text-xs text-slate-200 hover:bg-emerald-600/20 hover:text-emerald-300 flex items-center gap-2 transition cursor-pointer"
                >
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span>Paid Users Sheet Only (.xlsx)</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleExportBillingExcel('due')}
                  className="w-full px-3.5 py-2 text-left text-xs text-slate-200 hover:bg-amber-600/20 hover:text-amber-300 flex items-center gap-2 transition cursor-pointer"
                >
                  <Clock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  <span>Due Users Sheet Only (.xlsx)</span>
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={fetchInvoices}
            disabled={isLoading}
            className="p-2.5 rounded-xl border border-slate-700 bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white transition cursor-pointer shrink-0"
            title="Refresh Invoices from Supabase"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin text-cyan-400' : ''}`} />
          </button>

          <button
            type="button"
            onClick={() => setIsGenerateModalOpen(true)}
            className="px-4 py-2.5 bg-sky-600 hover:bg-sky-500 text-white font-bold rounded-xl transition flex items-center gap-2 shadow-sm cursor-pointer active:scale-95 whitespace-nowrap shrink-0"
          >
            <Plus className="w-4 h-4 stroke-[3]" />
            <span>+ Generate Invoice</span>
          </button>
        </div>
      </div>

      {/* Action Notification Banner with 1-Click Instant WhatsApp Receipt */}
      {actionNotice && (
        <div className="p-3.5 bg-emerald-950/80 border border-emerald-800 rounded-xl text-emerald-300 text-sm flex flex-wrap items-center justify-between gap-3 shadow-lg">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
            <span>{actionNotice}</span>
          </div>
          <div className="flex items-center gap-2">
            {lastPaidReceiptPayload && (
              <button
                type="button"
                onClick={async () => {
                  if (!isValidWhatsAppPhone(lastPaidReceiptPayload.phone)) {
                    showWaToast(
                      {
                        status: 'error',
                        title: 'Subscriber phone number missing. Please update contact number first.',
                        subtitle: `Invoice #${lastPaidReceiptPayload.invoiceNo}`,
                      },
                      8000
                    );
                    return;
                  }
                  const formattedPhone = formatWhatsAppDisplayPhone(lastPaidReceiptPayload.phone);
                  showWaToast({
                    status: 'sending',
                    title: `Sending WhatsApp receipt to ${lastPaidReceiptPayload.fullName}...`,
                    subtitle: `Invoice #${lastPaidReceiptPayload.invoiceNo} (${formattedPhone})`,
                  });
                  const res = await triggerAutoWhatsAppNotification({
                    eventType: 'PAYMENT_RESTORED',
                    manualTrigger: true,
                    subscriberUsername: lastPaidReceiptPayload.username,
                    messageVars: {
                      subscriberName: lastPaidReceiptPayload.fullName,
                      username: lastPaidReceiptPayload.username,
                      phone: lastPaidReceiptPayload.phone,
                      invoiceNo: lastPaidReceiptPayload.invoiceNo,
                      amountPaid: lastPaidReceiptPayload.amountPaid,
                      totalAmount: lastPaidReceiptPayload.totalAmount,
                      remainingBalance: lastPaidReceiptPayload.remainingBalance,
                      paymentMethod: lastPaidReceiptPayload.paymentMethod,
                      expiryDate: lastPaidReceiptPayload.nextExpiryDate,
                    },
                  });
                  if (res.ok && res.status === 'SENT') {
                    showWaToast(
                      {
                        status: 'sent',
                        title: `WhatsApp sent to ${res.formattedPhone || formattedPhone}`,
                        subtitle: `Receipt #${lastPaidReceiptPayload.invoiceNo} via ${res.senderCompanyName || 'WhatsApp Gateway'}`,
                      },
                      7000
                    );
                  } else {
                    showWaToast(
                      {
                        status: 'error',
                        title: `WhatsApp receipt failed for ${lastPaidReceiptPayload.fullName}`,
                        subtitle: res.error || res.skippedReason || 'Ensure WhatsApp session is connected.',
                      },
                      10000
                    );
                  }
                }}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
                <span>Resend Auto WhatsApp Receipt</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setActionNotice(null);
                setLastPaidReceiptPayload(null);
              }}
              className="text-emerald-400 hover:text-white transition cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Date Filter Toolbar */}
      <DateFilterToolbar
        value={dateFilter}
        onChange={setDateFilter}
        totalCount={invoices.length}
        filteredCount={dateFilteredInvoices.length}
        recordLabel="invoices"
      />

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 rounded-xl bg-[#111A2E] border border-slate-800">
          <div className="flex items-center justify-between text-slate-400 text-xs">
            <span>TOTAL BILLED ({describeDateFilter(dateFilter).toUpperCase()})</span>
            <FileText className="w-4 h-4 text-cyan-400" />
          </div>
          <div className="text-2xl font-bold text-white mt-2 font-mono tabular-nums">{formatCurrency(totalBilled)}</div>
          <div className="text-slate-500 text-xs mt-1 font-mono tabular-nums">{dateFilteredInvoices.length} invoices in period</div>
        </div>

        <div className="p-4 rounded-xl bg-[#111A2E] border border-slate-800">
          <div className="flex items-center justify-between text-slate-400 text-xs">
            <span>TOTAL RECEIVED</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="text-2xl font-bold text-emerald-400 mt-2 font-mono tabular-nums">{formatCurrency(totalPaid)}</div>
          <div className="text-slate-500 text-xs mt-1 font-mono tabular-nums">
            {dateFilteredInvoices.filter((i) => (i.status || '').toUpperCase() === 'PAID').length} settled
            {dateFilteredInvoices.filter((i) => (i.status || '').toUpperCase() === 'PARTIAL').length > 0 &&
              ` · ${dateFilteredInvoices.filter((i) => (i.status || '').toUpperCase() === 'PARTIAL').length} partial`}
          </div>
        </div>

        <div className="p-4 rounded-xl bg-[#111A2E] border border-slate-800">
          <div className="flex items-center justify-between text-slate-400 text-xs">
            <span>PENDING DUES</span>
            <Clock className="w-4 h-4 text-amber-400" />
          </div>
          <div className="text-2xl font-bold text-amber-400 mt-2 font-mono tabular-nums">{formatCurrency(totalDue)}</div>
          <div className="text-slate-500 text-xs mt-1 font-mono tabular-nums">
            {dateFilteredInvoices.filter((i) => (i.status || '').toUpperCase() !== 'PAID').length} pending collection / arrears
          </div>
        </div>

        <div className="p-4 rounded-xl bg-[#111A2E] border border-slate-800">
          <div className="flex items-center justify-between text-slate-400 text-xs">
            <span>FIELD AGENT CASH-IN-HAND</span>
            <Users className="w-4 h-4 text-purple-400" />
          </div>
          <div className="text-2xl font-bold text-purple-400 mt-2 font-mono tabular-nums">{formatCurrency(totalAgentCash)}</div>
          <div className="text-slate-500 text-xs mt-1 font-mono tabular-nums">{scopedLiveFieldStaff.length} active field staff</div>
        </div>
      </div>

      {/* Receiving vs. Pending Dues Analytics Graph */}
      <ReceivingVsDuesChart
        invoices={dateFilteredInvoices}
        paymentTransactions={dateFilteredPayments}
        filter={dateFilter}
      />

      {/* 3-Day Pre-Expiry WhatsApp Reminder Queue */}
      <div className="p-4 rounded-xl border border-slate-800 bg-[#111A2E] space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 pb-2.5 border-b border-slate-800">
          <div>
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <MessageSquare className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>3-Day Pre-Expiry WhatsApp Reminder Queue ({preExpiryReminderQueue.length})</span>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5 font-mono tabular-nums">
              Expiring within 0&ndash;{whatsappConfig.auto_remind_days_before ?? 3} days &middot; {activePaymentAccounts.length} active payment account{activePaymentAccounts.length === 1 ? '' : 's'} &middot; Support: {supportWhatsapp}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 self-start lg:self-auto">
            {preExpiryReminderQueue.length > 0 && (
              <>
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#F1F5F9] border border-[#CBD5E1] text-[#1E293B] dark:bg-slate-900 dark:border-slate-700 dark:text-slate-200 text-xs font-semibold cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={allRemindersSelected}
                    onChange={toggleSelectAllReminders}
                    className="w-3.5 h-3.5 rounded border-slate-500 text-emerald-500 focus:ring-emerald-500 cursor-pointer"
                  />
                  <span>
                    Select All ({selectedReminderItems.length}/{preExpiryReminderQueue.length})
                  </span>
                </label>

                {isSendingBulkReminders ? (
                  <button
                    type="button"
                    onClick={() => {
                      cancelBulkRemindersRef.current = true;
                    }}
                    className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap"
                  >
                    <StopCircle className="w-3.5 h-3.5" />
                    <span>
                      Stop ({bulkReminderProgress?.processed ?? 0}/{bulkReminderProgress?.total ?? 0})
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleSendBulkPreExpiryReminders}
                    className="px-3 py-1.5 rounded-lg bg-[#3B66F5] hover:bg-[#2F58E3] text-white dark:bg-emerald-600 dark:hover:bg-emerald-500 dark:text-white text-xs font-bold flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap shadow-sm"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>
                      Send Bulk WA Reminders (
                      {selectedReminderItems.length > 0
                        ? selectedReminderItems.length
                        : preExpiryReminderQueue.length}
                      )
                    </span>
                  </button>
                )}
              </>
            )}

            <button
              type="button"
              onClick={() => setIsPaymentAccountsOpen(true)}
              className="px-3 py-1.5 rounded-lg bg-[#F8FAFC] hover:bg-[#E2E8F0] text-[#334155] border border-[#CBD5E1] dark:bg-slate-900 dark:hover:bg-slate-800 dark:text-cyan-300 dark:border-slate-700 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap shrink-0"
            >
              <Landmark className="w-3.5 h-3.5 text-[#166534] dark:text-emerald-400" />
              <span>Edit Accounts ({activePaymentAccounts.length} Active)</span>
            </button>
          </div>
        </div>

        {preExpiryReminderQueue.length === 0 ? (
          <div className="py-5 px-4 rounded-lg bg-slate-950/70 border border-slate-800/80 text-xs text-slate-400 flex items-center justify-between gap-3">
            <span>
              No active subscribers are expiring within the next {whatsappConfig.auto_remind_days_before ?? 3} days.
            </span>
            <span className="font-mono text-emerald-400 shrink-0">Queue Clear</span>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {preExpiryReminderQueue.map((item) => {
              const isItemSelected = Boolean(selectedReminderKeys[item.key]);
              return (
                <div
                  key={item.key}
                  className={`p-3.5 rounded-xl border flex flex-col justify-between gap-2.5 text-xs transition ${
                    isItemSelected
                      ? 'bg-emerald-950/25 border-emerald-600/70'
                      : 'bg-slate-950 border-slate-800'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <input
                        type="checkbox"
                        checked={isItemSelected}
                        onChange={() => toggleSelectReminderKey(item.key)}
                        aria-label={`Select reminder for ${item.fullName}`}
                        className="mt-0.5 w-3.5 h-3.5 rounded border-slate-600 bg-slate-900 text-emerald-500 focus:ring-emerald-500 cursor-pointer shrink-0"
                      />
                      <div className="min-w-0">
                        <div className="font-bold text-white truncate">
                          {item.fullName}{' '}
                          <span className="font-mono text-cyan-400 font-normal">@{item.username}</span>
                        </div>
                        <div className="text-[11px] text-slate-400 font-mono mt-0.5">
                          {item.packageSpeed} &middot; {item.invoiceNo} &middot; {item.phone || 'No phone'}
                        </div>
                      </div>
                    </div>
                    <div className="text-right font-mono tabular-nums shrink-0">
                      <div className="font-bold text-amber-400">
                        {formatCurrency(item.totalPayableWithArrears, 0)}
                      </div>
                      {item.previousArrears > 0 && (
                        <div className="text-[10px] text-rose-400 font-semibold mt-0.5">
                          Current Net: Rs. {Math.round(item.amountDue).toLocaleString()} + Prev Due: Rs.{' '}
                          {Math.round(item.previousArrears).toLocaleString()} = Total: Rs.{' '}
                          {Math.round(item.totalPayableWithArrears).toLocaleString()}
                        </div>
                      )}
                      {item.discountAmount > 0 && (
                        <div className="text-[10px] text-emerald-400/90">
                          Base: Rs. {Math.round(item.baseAmount).toLocaleString()} • Disc: -Rs.{' '}
                          {Math.round(item.discountAmount).toLocaleString()}
                        </div>
                      )}
                      <div
                        className={`text-[11px] font-semibold ${
                          item.daysRemaining === 0 ? 'text-rose-400' : 'text-amber-300'
                        }`}
                      >
                        {item.daysRemaining === 0
                          ? 'Expires Today'
                          : `${item.daysRemaining} day(s) left · ${item.expiryDate}`}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#D5DEE8] dark:border-slate-800/80">
                    <button
                      type="button"
                      onClick={() => handleCopyPreExpiryReminder(item)}
                      className="px-2.5 py-1.5 rounded-lg bg-[#F8FAFC] hover:bg-[#E2E8F0] text-[#334155] border border-[#CBD5E1] dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700 text-xs font-semibold flex items-center gap-1 transition cursor-pointer whitespace-nowrap"
                    >
                      {copiedReminderKey === item.key ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-[#166534] dark:text-emerald-400" />
                          <span className="text-[#166534] dark:text-emerald-400">Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5 text-[#475569] dark:text-slate-300" />
                          <span>Copy Message</span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleSendPreExpiryReminder(item)}
                      className="px-3 py-1.5 rounded-lg bg-[#ECFDF5] hover:bg-[#D1FAE5] text-[#065F46] border border-[#A7F3D0] dark:bg-emerald-600 dark:hover:bg-emerald-500 dark:text-white dark:border-transparent font-semibold text-xs flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap"
                    >
                      <Send className="w-3.5 h-3.5 text-[#065F46] dark:text-white" />
                      <span>Send WhatsApp Reminder</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Search and Filters Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 p-3 bg-[#111A2E] rounded-xl border border-slate-800">
        <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-2.5 flex-1">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search Invoice #, username, name, phone, area, or agent..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-9 pr-4 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm text-slate-200 placeholder-slate-500 focus:outline-none focus:border-cyan-500"
            />
          </div>

          {availableAreas.length > 0 && (
            <select
              value={areaFilter}
              onChange={(e) => setAreaFilter(e.target.value)}
              className="px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-cyan-500 shrink-0"
              title="Filter invoices and Excel export by Area / Coverage"
            >
              <option value="ALL">All Areas</option>
              {availableAreas.map((area) => (
                <option key={area} value={area}>
                  Area: {area}
                </option>
              ))}
            </select>
          )}

          <select
            value={agentFilter}
            onChange={(e) => setAgentFilter(e.target.value)}
            className="px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-cyan-500 shrink-0"
            title="Filter invoices and Excel export by Assigned Agent"
          >
            <option value="ALL">All Agents</option>
            <option value="UNASSIGNED">Unassigned</option>
            {availableAgentOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                Agent: {opt.label}
              </option>
            ))}
          </select>

          {!resellerScope.isIsolated && allResellers.length > 0 && (
            <select
              value={dealerFilter}
              onChange={(e) => setDealerFilter(e.target.value)}
              className="px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200 focus:outline-none focus:border-cyan-500 shrink-0"
              title="Filter by Owner (All / Master Direct / Dealer / Sub-Dealer)"
            >
              <option value="ALL">Filter by Owner: All Owners</option>
              <option value="DIRECT_ISP">Master Direct ISP Only</option>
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
          )}
        </div>

        <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
          <button
            type="button"
            onClick={() => setStatusFilter('ALL')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap border ${
              statusFilter === 'ALL'
                ? 'bg-sky-600 text-white border-sky-600 font-bold dark:bg-sky-500/20 dark:text-sky-300 dark:border-sky-400/60'
                : 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 dark:hover:bg-slate-700'
            }`}
          >
            All ({invoiceStatusCounts.all})
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter('DUE')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap border ${
              statusFilter === 'DUE'
                ? 'bg-amber-600 text-white border-amber-600 font-bold dark:bg-amber-500/20 dark:text-amber-300 dark:border-amber-400/60'
                : 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 dark:hover:bg-slate-700'
            }`}
          >
            Due ({invoiceStatusCounts.due})
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter('PARTIAL')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap border ${
              statusFilter === 'PARTIAL'
                ? 'bg-amber-600 text-white border-amber-600 font-bold dark:bg-amber-500/20 dark:text-amber-300 dark:border-amber-400/60'
                : 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 dark:hover:bg-slate-700'
            }`}
          >
            Partial ({invoiceStatusCounts.partial})
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter('OVERDUE')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap border inline-flex items-center gap-1 ${
              statusFilter === 'OVERDUE'
                ? 'bg-rose-600 text-white border-rose-500 font-bold'
                : 'bg-rose-950/60 text-rose-300 border-rose-800/80 hover:bg-rose-900/70'
            }`}
          >
            <AlertTriangle className="w-3.5 h-3.5" />
            <span>Overdue / Grace Expired ({invoiceStatusCounts.overdue})</span>
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter('GRACE')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap border inline-flex items-center gap-1 ${
              statusFilter === 'GRACE'
                ? 'bg-cyan-600 text-white border-cyan-500 font-bold'
                : 'bg-cyan-950/60 text-cyan-300 border-cyan-800/80 hover:bg-cyan-900/70'
            }`}
          >
            <Timer className="w-3.5 h-3.5" />
            <span>Grace Period Assigned ({invoiceStatusCounts.grace})</span>
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter('PAID')}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap border ${
              statusFilter === 'PAID'
                ? 'bg-emerald-600 text-white border-emerald-600 font-bold dark:bg-emerald-500/20 dark:text-emerald-300 dark:border-emerald-400/60'
                : 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 dark:hover:bg-slate-700'
            }`}
          >
            Paid ({invoiceStatusCounts.paid})
          </button>
        </div>
      </div>

      {/* Sticky Bulk Payment Action Bar */}
      {canBulkReceive && selectedInvoices.length > 0 && (
        <div className="sticky top-2 z-30 rounded-xl border border-emerald-500/60 bg-slate-950/95 backdrop-blur-md px-3.5 py-2.5 shadow-2xl flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 text-xs">
            <span className="px-2.5 py-1 rounded-md bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-mono font-bold">
              {selectedInvoices.length} Invoice{selectedInvoices.length === 1 ? '' : 's'} Selected • Total{' '}
              {formatCurrency(selectedInvoicesTotal, 0)}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setIsBulkReceiveModalOpen(true)}
              disabled={isBulkReceiving}
              className="px-3.5 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs flex items-center gap-1.5 transition cursor-pointer shadow disabled:opacity-50"
            >
              <DollarSign className="w-3.5 h-3.5" />
              <span>
                Bulk Receive Amount ({selectedInvoices.length} Selected • Total{' '}
                {formatCurrency(selectedInvoicesTotal, 0)})
              </span>
            </button>
            <button
              type="button"
              onClick={() => setSelectedInvoiceIds({})}
              disabled={isBulkReceiving}
              className="px-2.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold cursor-pointer"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {/* Mobile Invoice Card List (< 768px) */}
      <div className="flex flex-col gap-3 md:hidden w-full max-w-full">
        {canBulkReceive && selectableUnpaidInvoices.length > 0 && (
          <div className="flex items-center justify-between px-3 py-2 rounded-xl border border-slate-800 bg-[#111A2E] text-xs">
            <label className="inline-flex items-center gap-2 font-semibold text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={allUnpaidSelected}
                onChange={toggleSelectAllInvoices}
                className="w-4 h-4 rounded border-slate-600 bg-slate-900 text-emerald-500 focus:ring-emerald-500 cursor-pointer"
              />
              <span>Select All Unpaid ({selectableUnpaidInvoices.length})</span>
            </label>
            <span className="font-mono text-slate-400">
              {selectedInvoices.length} selected
            </span>
          </div>
        )}
        {sortedInvoices.length === 0 ? (
          <div className="w-full max-w-full overflow-hidden rounded-xl border border-slate-800 bg-[#111A2E] py-10 px-4 text-center text-slate-500 box-border shadow-lg">
            <FileText className="w-10 h-10 text-slate-600 mx-auto mb-2 opacity-50" />
            <p className="text-base font-semibold text-slate-400">No invoices found</p>
            <p className="text-xs text-slate-500 mt-1">
              Click &quot;+ Generate Invoice&quot; to create an invoice in Supabase PostgreSQL.
            </p>
          </div>
        ) : (
          sortedInvoices.map((inv) => {
            const totalAmount = Number(inv.amount || 0);
            const alreadyPaid = Number(inv.paid_amount || 0);
            const balanceDue = Math.max(0, totalAmount - alreadyPaid);
            const displayStatus = balanceDue === 0 ? 'PAID' : (inv.status || 'DUE').toUpperCase();
            const isPaid = displayStatus === 'PAID';
            const isPartial = displayStatus === 'PARTIAL';
            const isSelectable = balanceDue > 0 && !isPaid;
            const isChecked = Boolean(isSelectable && selectedInvoiceIds[inv.id]);
            const clientMatch = clientByUsername[(inv.subscriber_username || '').trim().toLowerCase()] || null;
            const explicitInvDiscount = Math.max(0, Number((inv as any).discount_amount) || 0);
            const subProfileDiscount = clientMatch ? resolveSubscriberDiscountAmount(clientMatch) : 0;
            const subProfileBase =
              Number((clientMatch as any)?.commercial_rate) > 0
                ? Number((clientMatch as any).commercial_rate)
                : Number(clientMatch?.monthly_fee) || 0;
            const rowDiscount =
              explicitInvDiscount > 0
                ? explicitInvDiscount
                : subProfileDiscount > 0 &&
                    subProfileBase > 0 &&
                    Math.round(totalAmount) === Math.max(0, Math.round(subProfileBase - subProfileDiscount))
                  ? subProfileDiscount
                  : 0;
            const rowBase =
              Number((inv as any).base_amount) > 0
                ? Number((inv as any).base_amount)
                : rowDiscount > 0
                  ? totalAmount + rowDiscount
                  : totalAmount;
            const hasGrace = !isPaid && hasSubscriberActiveGrace(clientMatch);
            const graceIso = hasGrace ? getSubscriberGraceUntilIso(clientMatch) : null;
            const isShifted = !isPaid && isSubscriberShiftedNextMonth(clientMatch, inv);
            const unameKey = (inv.subscriber_username || '').trim().toLowerCase();
            const rowPrevArrears = !isPaid
              ? computeSubscriberPreviousArrears({
                  subscriberUsername: inv.subscriber_username,
                  invoices: unpaidInvoicesByUsername[unameKey] || [],
                  excludeInvoiceId: inv.id,
                  excludeInvoiceNo: inv.invoice_no,
                  targetDueDateYmd: inv.due_date,
                  targetCreatedAt: inv.created_at,
                }).previousArrears
              : 0;

            return (
              <div
                key={inv.id}
                className={`w-full max-w-full overflow-hidden rounded-xl border p-3.5 space-y-3 box-border shadow-lg transition ${
                  isChecked
                    ? 'border-emerald-500/70 bg-emerald-950/15'
                    : 'border-slate-800 bg-[#111A2E]'
                }`}
              >
                {/* Row 1: Checkbox + @username (bold) + INV-# + Status Badge */}
                <div className="flex items-start justify-between gap-2 min-w-0">
                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                    {canBulkReceive && isSelectable && (
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => toggleSelectOneInvoice(inv.id)}
                        aria-label={`Select invoice ${inv.invoice_no}`}
                        className="mt-1 w-4 h-4 rounded border-slate-600 bg-slate-900 text-emerald-500 focus:ring-emerald-500 cursor-pointer shrink-0"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="font-bold text-white text-base truncate">
                        @{inv.subscriber_username}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs mt-0.5">
                        <span className="font-mono font-semibold text-cyan-400">
                          #{inv.invoice_no}
                        </span>
                        <span className="text-slate-500">• Bill Day: {inv.cycle_day || 'Monthly'}</span>
                      </div>
                      {(hasGrace || isShifted || readSubscriberScheduledPlan(clientMatch as any) || readSubscriberCreditBalance(clientMatch as any) > 0) && (
                        <div className="flex flex-wrap items-center gap-1.5 mt-1">
                          {hasGrace && (
                            <span className="px-2 py-0.5 rounded bg-cyan-950 border border-cyan-700 text-cyan-300 font-mono text-[10px] font-bold">
                              ⏳ Grace until {graceIso ? formatShortGraceDate(graceIso) : 'Active'}
                            </span>
                          )}
                          {isShifted && (
                            <span className="px-2 py-0.5 rounded bg-indigo-950 border border-indigo-700 text-indigo-300 font-mono text-[10px] font-bold">
                              ⏭ Shifted Next Month
                            </span>
                          )}
                          {readSubscriberScheduledPlan(clientMatch as any) && (
                            <span className="px-2 py-0.5 rounded bg-amber-950 border border-amber-700 text-amber-300 font-mono text-[10px] font-bold">
                              Next: {readSubscriberScheduledPlan(clientMatch as any)}
                            </span>
                          )}
                          {readSubscriberCreditBalance(clientMatch as any) > 0 && (
                            <span className="px-2 py-0.5 rounded bg-emerald-950 border border-emerald-700 text-emerald-300 font-mono text-[10px] font-bold">
                              Credit: {formatCurrency(readSubscriberCreditBalance(clientMatch as any), 0)}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="shrink-0">
                    {isPaid ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                        <span>PAID</span>
                      </span>
                    ) : isPartial ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-bold bg-amber-500/20 text-amber-400 border border-amber-500/30">
                        <Clock className="w-3.5 h-3.5 text-amber-400" />
                        <span>PARTIAL</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-bold bg-rose-500/20 text-rose-400 border border-rose-500/30">
                        <Clock className="w-3.5 h-3.5 text-rose-400" />
                        <span>DUE</span>
                      </span>
                    )}
                  </div>
                </div>

                {/* Row 2: Amount, Paid, Remaining Balance (highlighted), Due Date, Agent */}
                <div className="grid grid-cols-2 gap-2 p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-xs min-w-0">
                  <div className="min-w-0">
                    <span className="text-[11px] text-slate-400 block">Invoice Amount</span>
                    <span className="font-mono font-bold text-white text-sm">
                      {formatCurrency(totalAmount)}
                    </span>
                    {rowDiscount > 0 && (
                      <span className="block text-[10px] font-mono text-emerald-400/90 mt-0.5">
                        Base: Rs. {Math.round(rowBase).toLocaleString()} • Disc: -Rs.{' '}
                        {Math.round(rowDiscount).toLocaleString()}
                      </span>
                    )}
                  </div>
                  <div className="min-w-0 text-right">
                    <span className="text-[11px] text-slate-400 block">Paid</span>
                    <span className="font-mono font-semibold text-emerald-400 text-sm">
                      {formatCurrency(alreadyPaid)}
                    </span>
                  </div>
                  <div className="min-w-0 col-span-2 flex items-center justify-between pt-1.5 border-t border-slate-800/80">
                    <div>
                      <span className="font-semibold text-amber-300 block">Remaining Balance</span>
                      {rowPrevArrears > 0 && (
                        <span className="text-[10px] font-mono text-rose-400 font-semibold block">
                          Prev Due: +Rs. {rowPrevArrears.toLocaleString()} · Total Payable:{' '}
                          {formatCurrency(balanceDue + rowPrevArrears, 0)}
                        </span>
                      )}
                    </div>
                    <span
                      className={`font-mono font-bold text-sm ${
                        balanceDue > 0 ? 'text-amber-400' : 'text-emerald-400'
                      }`}
                    >
                      {formatCurrency(balanceDue)}
                    </span>
                  </div>
                  <div className="min-w-0 pt-1 border-t border-slate-800/80">
                    <span className="text-[11px] text-slate-400 block">Due / Paid Date</span>
                    <span className="font-mono text-slate-200 block">Due: {inv.due_date}</span>
                    {(isPaid || isPartial) && (inv.payment_date || inv.paid_at) && (
                      <div className="flex items-center gap-1.5 mt-0.5">
                        <span className="font-mono text-[11px] text-emerald-400">
                          Paid: {formatShortPktDate(inv.payment_date || inv.paid_at)}
                        </span>
                        {(perms.edit_delete_invoice || perms.collect_fee) && (
                          <button
                            type="button"
                            onClick={() => {
                              setQuickEditDateInvoice(inv);
                              setQuickDateInput(getInvoicePaymentDateKey(inv) || getTodayPktDateKey());
                              setQuickDateError(null);
                            }}
                            className="p-0.5 rounded text-cyan-400 hover:text-cyan-300 cursor-pointer"
                            title="Edit Payment Received Date"
                          >
                            <Calendar className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="min-w-0 pt-1 border-t border-slate-800/80 text-right">
                    <span className="text-[11px] text-slate-400 block">Agent</span>
                    <span className="text-slate-200 font-medium truncate block">
                      {inv.assigned_agent_name || 'Unassigned'}
                    </span>
                  </div>
                </div>

                {/* Row 3: Full-Width Action Buttons directly visible without scrolling */}
                <div className="flex flex-col gap-2 w-full min-w-0">
                  {balanceDue > 0 && displayStatus !== 'PAID' ? (
                    <>
                      {perms.collect_fee && (
                        <button
                          type="button"
                          onClick={() => handleOpenMarkPaid(inv)}
                          className="w-full py-2.5 px-3 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-xl text-sm flex items-center justify-center gap-1.5 transition active:scale-[0.99] shadow cursor-pointer"
                        >
                          <DollarSign className="w-4 h-4 shrink-0" />
                          <span>$ Add Payment</span>
                        </button>
                      )}
                      <div className="flex flex-wrap items-center gap-2 w-full min-w-0">
                        {(canUseGraceAndShift || perms.edit_delete_invoice) && (
                          <button
                            type="button"
                            disabled={shiftingInvoiceId === inv.id}
                            onClick={() => handleShiftInvoiceNextMonth(inv)}
                            className="flex-1 min-w-0 py-2 px-2.5 bg-indigo-950/70 hover:bg-indigo-900/80 text-indigo-300 border border-indigo-700/70 rounded-xl text-xs font-semibold flex items-center justify-center gap-1 transition cursor-pointer disabled:opacity-50"
                            title="Generate & add next month's bill (+1M)"
                          >
                            {shiftingInvoiceId === inv.id ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                            ) : (
                              <FastForward className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span className="truncate">
                              {shiftingInvoiceId === inv.id ? 'Adding...' : 'Shift +1M'}
                            </span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={sendingWaInvoiceId === inv.id}
                          onClick={() => handleSendInvoiceWhatsApp(inv)}
                          className="flex-1 min-w-0 py-2 px-3 bg-emerald-950/60 hover:bg-emerald-900/70 text-emerald-300 border border-emerald-700/60 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-60"
                        >
                          {sendingWaInvoiceId === inv.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                          ) : (
                            <Send className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span className="truncate">
                            {sendingWaInvoiceId === inv.id ? 'Sending...' : 'WA Invoice'}
                          </span>
                        </button>
                        {clientMatch && (perms.collect_fee || perms.edit_delete_invoice) && (
                          <button
                            type="button"
                            onClick={() => {
                              setChangePlanSecretProfile(inv.package_profile || inv.package_name || null);
                              setChangePlanSubscriber(clientMatch);
                            }}
                            className="p-2 bg-indigo-950/70 hover:bg-indigo-900/80 text-indigo-300 border border-indigo-700/70 rounded-xl transition cursor-pointer shrink-0"
                            title="Upgrade / Downgrade Plan (Mid-Cycle Pro-Rata)"
                          >
                            <Sliders className="w-4 h-4" />
                            <span className="sr-only">Upgrade or Downgrade Plan</span>
                          </button>
                        )}
                        {perms.edit_delete_invoice && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleOpenEditModal(inv)}
                              className="p-2 bg-slate-800 hover:bg-slate-700 text-cyan-400 border border-slate-700 rounded-xl transition cursor-pointer shrink-0"
                              title="Edit Invoice Details"
                            >
                              <Edit2 className="w-4 h-4" />
                              <span className="sr-only">Edit Invoice</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setDeleteInvoiceError(null);
                                setInvoiceToDelete(inv);
                              }}
                              className="p-2 bg-rose-950/80 hover:bg-rose-900 text-rose-300 border border-rose-800 rounded-xl transition cursor-pointer shrink-0"
                              title="Delete Invoice"
                            >
                              <Trash2 className="w-4 h-4" />
                              <span className="sr-only">Delete Invoice</span>
                            </button>
                          </>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2 w-full min-w-0">
                      {(canUseGraceAndShift || perms.edit_delete_invoice) && (
                        <button
                          type="button"
                          disabled={shiftingInvoiceId === inv.id}
                          onClick={() => handleShiftInvoiceNextMonth(inv)}
                          className="flex-1 min-w-0 py-2.5 px-2.5 bg-indigo-950/70 hover:bg-indigo-900/80 text-indigo-300 border border-indigo-700/70 rounded-xl text-xs font-semibold flex items-center justify-center gap-1 transition cursor-pointer disabled:opacity-50"
                          title="Generate & add next month's bill (+1M)"
                        >
                          {shiftingInvoiceId === inv.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                          ) : (
                            <FastForward className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span className="truncate">
                            {shiftingInvoiceId === inv.id ? 'Adding...' : 'Shift +1M'}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={sendingWaInvoiceId === inv.id}
                        onClick={() => handleSendInvoiceWhatsApp(inv)}
                        className="flex-1 min-w-0 py-2.5 px-3 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-xl text-xs flex items-center justify-center gap-1.5 transition cursor-pointer shadow disabled:opacity-60"
                      >
                        {sendingWaInvoiceId === inv.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                        ) : (
                          <Send className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span className="truncate">
                          {sendingWaInvoiceId === inv.id ? 'Sending...' : 'WA Receipt'}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenReceiptModal?.(inv)}
                        className="flex-1 min-w-0 py-2.5 px-3 bg-slate-800 hover:bg-slate-700 text-cyan-400 border border-slate-700 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer"
                      >
                        <Printer className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">Receipt</span>
                      </button>
                      {clientMatch && (perms.collect_fee || perms.edit_delete_invoice) && (
                        <button
                          type="button"
                          onClick={() => {
                            setChangePlanSecretProfile(inv.package_profile || inv.package_name || null);
                            setChangePlanSubscriber(clientMatch);
                          }}
                          className="p-2.5 bg-indigo-950/70 hover:bg-indigo-900/80 text-indigo-300 border border-indigo-700/70 rounded-xl transition cursor-pointer shrink-0"
                          title="Upgrade / Downgrade Plan (Mid-Cycle Pro-Rata)"
                        >
                          <Sliders className="w-4 h-4" />
                          <span className="sr-only">Upgrade or Downgrade Plan</span>
                        </button>
                      )}
                      {perms.edit_delete_invoice && (
                        <>
                          <button
                            type="button"
                            onClick={() => handleOpenEditModal(inv)}
                            className="p-2.5 bg-slate-800 hover:bg-slate-700 text-cyan-400 border border-slate-700 rounded-xl transition cursor-pointer shrink-0"
                            title="Edit Invoice Details"
                          >
                            <Edit2 className="w-4 h-4" />
                            <span className="sr-only">Edit Invoice</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setDeleteInvoiceError(null);
                              setInvoiceToDelete(inv);
                            }}
                            className="p-2.5 bg-rose-950/80 hover:bg-rose-900 text-rose-300 border border-rose-800 rounded-xl transition cursor-pointer shrink-0"
                            title="Delete Invoice"
                          >
                            <Trash2 className="w-4 h-4" />
                            <span className="sr-only">Delete Invoice</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Desktop Invoices Table (>= 768px) */}
      <div className="hidden md:block rounded-xl border border-slate-800 bg-[#111A2E] overflow-hidden shadow-lg">
        <div className="overflow-x-auto">
          <table className="hidden md:table w-full text-left text-xs text-slate-300 border-collapse">
            <thead className="bg-slate-900/90 text-[11px] uppercase tracking-wider text-slate-400 border-b border-slate-800">
              <tr>
                {canBulkReceive && (
                  <th className="py-2 px-2 w-8 text-center">
                    <input
                      type="checkbox"
                      checked={allUnpaidSelected}
                      disabled={selectableUnpaidInvoices.length === 0}
                      onChange={toggleSelectAllInvoices}
                      title="Select All Unpaid Invoices"
                      aria-label="Select All Unpaid Invoices"
                      className="w-3.5 h-3.5 rounded border-slate-600 bg-slate-900 text-emerald-500 focus:ring-emerald-500 cursor-pointer disabled:opacity-30"
                    />
                  </th>
                )}
                <th
                  className="py-2 px-2.5 whitespace-nowrap"
                  aria-sort={sortField === 'invoice_no' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
                >
                  <button
                    type="button"
                    onClick={() => handleSort('invoice_no')}
                    className={`group/sort inline-flex items-center uppercase tracking-wider cursor-pointer select-none transition-colors ${
                      sortField === 'invoice_no' ? 'text-cyan-300 font-bold' : 'text-slate-400 hover:text-cyan-300'
                    }`}
                  >
                    <span>Invoice #</span>
                    {renderSortIndicator('invoice_no')}
                  </button>
                </th>
                <th
                  className="py-2 px-2.5"
                  aria-sort={sortField === 'subscriber' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
                >
                  <button
                    type="button"
                    onClick={() => handleSort('subscriber')}
                    className={`group/sort inline-flex items-center uppercase tracking-wider cursor-pointer select-none transition-colors ${
                      sortField === 'subscriber' ? 'text-cyan-300 font-bold' : 'text-slate-400 hover:text-cyan-300'
                    }`}
                  >
                    <span>Subscriber</span>
                    {renderSortIndicator('subscriber')}
                  </button>
                </th>
                <th
                  className="py-2 px-2.5 whitespace-nowrap"
                  aria-sort={sortField === 'agent' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
                >
                  <button
                    type="button"
                    onClick={() => handleSort('agent')}
                    className={`group/sort inline-flex items-center uppercase tracking-wider cursor-pointer select-none transition-colors ${
                      sortField === 'agent' ? 'text-cyan-300 font-bold' : 'text-slate-400 hover:text-cyan-300'
                    }`}
                  >
                    <span>Agent</span>
                    {renderSortIndicator('agent')}
                  </button>
                </th>
                <th
                  className="py-2 px-2.5 whitespace-nowrap"
                  aria-sort={sortField === 'due_date' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
                >
                  <button
                    type="button"
                    onClick={() => handleSort('due_date')}
                    className={`group/sort inline-flex items-center uppercase tracking-wider cursor-pointer select-none transition-colors ${
                      sortField === 'due_date' ? 'text-cyan-300 font-bold' : 'text-slate-400 hover:text-cyan-300'
                    }`}
                  >
                    <span>Due / Paid Date</span>
                    {renderSortIndicator('due_date')}
                  </button>
                </th>
                <th
                  className="py-2 px-2.5 text-right whitespace-nowrap"
                  aria-sort={sortField === 'amount' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
                >
                  <button
                    type="button"
                    onClick={() => handleSort('amount')}
                    className={`group/sort inline-flex items-center justify-end ml-auto uppercase tracking-wider cursor-pointer select-none transition-colors ${
                      sortField === 'amount' ? 'text-cyan-300 font-bold' : 'text-slate-400 hover:text-cyan-300'
                    }`}
                  >
                    <span>Amount</span>
                    {renderSortIndicator('amount')}
                  </button>
                </th>
                <th
                  className="py-2 px-2 text-center whitespace-nowrap"
                  aria-sort={sortField === 'status' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
                >
                  <button
                    type="button"
                    onClick={() => handleSort('status')}
                    className={`group/sort inline-flex items-center justify-center mx-auto uppercase tracking-wider cursor-pointer select-none transition-colors ${
                      sortField === 'status' ? 'text-cyan-300 font-bold' : 'text-slate-400 hover:text-cyan-300'
                    }`}
                  >
                    <span>Status</span>
                    {renderSortIndicator('status')}
                  </button>
                </th>
                <th className="py-2 px-2.5 text-right whitespace-nowrap sticky right-0 z-10 bg-slate-900 border-l border-slate-800/80 shadow-[-6px_0_12px_-6px_rgba(0,0,0,0.65)]">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 font-sans">
              {sortedInvoices.length === 0 ? (
                <tr>
                  <td colSpan={canBulkReceive ? 8 : 7} className="py-10 text-center text-slate-500">
                    <FileText className="w-9 h-9 text-slate-600 mx-auto mb-2 opacity-50" />
                    <p className="text-sm font-semibold text-slate-400">No invoices found</p>
                    <p className="text-xs text-slate-500 mt-1">
                      Click &quot;+ Generate Invoice&quot; to create an invoice in Supabase PostgreSQL.
                    </p>
                  </td>
                </tr>
              ) : (
                sortedInvoices.map((inv) => {
                  const totalAmount = Number(inv.amount || 0);
                  const alreadyPaid = Number(inv.paid_amount || 0);
                  const balanceDue = Math.max(0, totalAmount - alreadyPaid);
                  const displayStatus = balanceDue === 0 ? 'PAID' : (inv.status || 'DUE').toUpperCase();
                  const isPartial = displayStatus === 'PARTIAL';
                  const isSelectable = balanceDue > 0 && displayStatus !== 'PAID';
                  const isChecked = Boolean(isSelectable && selectedInvoiceIds[inv.id]);
                  const clientMatch = clientByUsername[(inv.subscriber_username || '').trim().toLowerCase()] || null;
                  const explicitInvDiscount = Math.max(0, Number((inv as any).discount_amount) || 0);
                  const subProfileDiscount = clientMatch ? resolveSubscriberDiscountAmount(clientMatch) : 0;
                  const subProfileBase =
                    Number((clientMatch as any)?.commercial_rate) > 0
                      ? Number((clientMatch as any).commercial_rate)
                      : Number(clientMatch?.monthly_fee) || 0;
                  const rowDiscount =
                    explicitInvDiscount > 0
                      ? explicitInvDiscount
                      : subProfileDiscount > 0 &&
                          subProfileBase > 0 &&
                          Math.round(totalAmount) === Math.max(0, Math.round(subProfileBase - subProfileDiscount))
                        ? subProfileDiscount
                        : 0;
                  const rowBase =
                    Number((inv as any).base_amount) > 0
                      ? Number((inv as any).base_amount)
                      : rowDiscount > 0
                        ? totalAmount + rowDiscount
                        : totalAmount;
                  const isPaidRow = displayStatus === 'PAID' || balanceDue <= 0;
                  const hasGrace = !isPaidRow && hasSubscriberActiveGrace(clientMatch);
                  const graceIso = hasGrace ? getSubscriberGraceUntilIso(clientMatch) : null;
                  const isShifted = !isPaidRow && isSubscriberShiftedNextMonth(clientMatch, inv);
                  const rowUnameKey = (inv.subscriber_username || '').trim().toLowerCase();
                  const rowPrevArrears = !isPaidRow
                    ? computeSubscriberPreviousArrears({
                        subscriberUsername: inv.subscriber_username,
                        invoices: unpaidInvoicesByUsername[rowUnameKey] || [],
                        excludeInvoiceId: inv.id,
                        excludeInvoiceNo: inv.invoice_no,
                        targetDueDateYmd: inv.due_date,
                        targetCreatedAt: inv.created_at,
                      }).previousArrears
                    : 0;

                  return (
                    <tr
                      key={inv.id}
                      className={`group transition ${
                        isChecked ? 'bg-emerald-950/25 hover:bg-emerald-950/35' : 'hover:bg-slate-800/35'
                      }`}
                    >
                      {canBulkReceive && (
                        <td className="py-2 px-2 text-center">
                          {isSelectable ? (
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => toggleSelectOneInvoice(inv.id)}
                              aria-label={`Select invoice ${inv.invoice_no}`}
                              className="w-3.5 h-3.5 rounded border-slate-600 bg-slate-900 text-emerald-500 focus:ring-emerald-500 cursor-pointer"
                            />
                          ) : (
                            <Check className="w-3.5 h-3.5 text-emerald-600/60 mx-auto" />
                          )}
                        </td>
                      )}
                      <td className="py-2 px-2.5 font-mono font-semibold text-cyan-400 text-[11px] whitespace-nowrap">
                        {inv.invoice_no}
                      </td>
                      <td className="py-2 px-2.5 max-w-[195px]">
                        <div className="font-semibold text-white truncate" title={`@${inv.subscriber_username}`}>
                          @{inv.subscriber_username}
                        </div>
                        <div className="text-[10px] text-slate-400 truncate">
                          Day {inv.cycle_day || 'Auto'}
                          {(inv.package_profile || inv.package_name) && (
                            <span className="ml-1 font-mono text-cyan-400">
                              • {inv.package_profile || inv.package_name}
                            </span>
                          )}
                        </div>
                        {(hasGrace || isShifted || readSubscriberScheduledPlan(clientMatch as any) || readSubscriberCreditBalance(clientMatch as any) > 0) && (
                          <div className="flex flex-wrap items-center gap-1 mt-0.5">
                            {hasGrace && (
                              <span className="px-1 py-0.5 rounded bg-cyan-950 border border-cyan-700/80 text-cyan-300 font-mono text-[9px] font-bold">
                                Grace {graceIso ? formatShortGraceDate(graceIso) : 'Active'}
                              </span>
                            )}
                            {isShifted && (
                              <span className="px-1 py-0.5 rounded bg-indigo-950 border border-indigo-700/80 text-indigo-300 font-mono text-[9px] font-bold">
                                Shifted +1M
                              </span>
                            )}
                            {readSubscriberScheduledPlan(clientMatch as any) && (
                              <span className="px-1 py-0.5 rounded bg-amber-950 border border-amber-700/80 text-amber-300 font-mono text-[9px] font-bold">
                                Next: {readSubscriberScheduledPlan(clientMatch as any)}
                              </span>
                            )}
                            {readSubscriberCreditBalance(clientMatch as any) > 0 && (
                              <span className="px-1 py-0.5 rounded bg-emerald-950 border border-emerald-700/80 text-emerald-300 font-mono text-[9px] font-bold">
                                Credit: {formatCurrency(readSubscriberCreditBalance(clientMatch as any), 0)}
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-2.5 max-w-[125px]">
                        {inv.assigned_agent_name ? (
                          <span
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] bg-purple-950 text-purple-300 border border-purple-800 max-w-[115px]"
                            title={inv.assigned_agent_name}
                          >
                            <User className="w-3 h-3 shrink-0" />
                            <span className="truncate">{inv.assigned_agent_name}</span>
                          </span>
                        ) : (
                          <span className="text-slate-500 text-[11px] italic">Unassigned</span>
                        )}
                      </td>
                      <td className="py-2 px-2.5 text-slate-300 font-mono text-[11px] whitespace-nowrap">
                        <div>Due: {inv.due_date}</div>
                        {(isPaidRow || isPartial) && (inv.payment_date || inv.paid_at) && (
                          <div className="flex items-center gap-1 mt-0.5 text-[10px] text-emerald-400">
                            <span>Paid: {formatShortPktDate(inv.payment_date || inv.paid_at)}</span>
                            {(perms.edit_delete_invoice || perms.collect_fee) && (
                              <button
                                type="button"
                                onClick={() => {
                                  setQuickEditDateInvoice(inv);
                                  setQuickDateInput(
                                    getInvoicePaymentDateKey(inv) || getTodayPktDateKey()
                                  );
                                  setQuickDateError(null);
                                }}
                                className="p-0.5 rounded hover:bg-slate-800 text-cyan-400 hover:text-cyan-300 transition cursor-pointer"
                                title="Edit Payment Received Date"
                              >
                                <Calendar className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-2.5 text-right whitespace-nowrap">
                        <div className="font-mono font-bold text-white text-xs">
                          {formatCurrency(totalAmount)}
                        </div>
                        {rowDiscount > 0 && (
                          <div className="text-[10px] text-emerald-400/90 font-mono mt-0.5">
                            Base: Rs. {Math.round(rowBase).toLocaleString()} • Disc: -Rs.{' '}
                            {Math.round(rowDiscount).toLocaleString()}
                          </div>
                        )}
                        <div className="text-[10px] text-slate-400 font-mono mt-0.5">
                          {isPaidRow ? (
                            <span className="text-emerald-400/90">Settled</span>
                          ) : alreadyPaid > 0 ? (
                            <>
                              Paid {formatCurrency(alreadyPaid, 0)} · Bal {formatCurrency(balanceDue, 0)}
                            </>
                          ) : (
                            <>Bal: {formatCurrency(balanceDue, 0)}</>
                          )}
                        </div>
                        {!isPaidRow && rowPrevArrears > 0 && (
                          <div className="text-[10px] font-mono font-semibold text-rose-400 mt-0.5">
                            Prev Due: +Rs. {rowPrevArrears.toLocaleString()} · Total:{' '}
                            {formatCurrency(balanceDue + rowPrevArrears, 0)}
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-2 text-center whitespace-nowrap">
                        {displayStatus === 'PAID' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                            <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                            <span>PAID</span>
                          </span>
                        ) : displayStatus === 'PARTIAL' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-400 border border-amber-500/30">
                            <Clock className="w-3 h-3 text-amber-400" />
                            <span>PARTIAL</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-rose-500/20 text-rose-400 border border-rose-500/30">
                            <Clock className="w-3 h-3 text-rose-400" />
                            <span>DUE</span>
                          </span>
                        )}
                      </td>
                      <td
                        className={`py-2 px-2.5 text-right whitespace-nowrap sticky right-0 z-10 border-l border-[#D5DEE8] dark:border-slate-800/80 shadow-[-6px_0_12px_-6px_rgba(15,23,42,0.05)] dark:shadow-[-6px_0_12px_-6px_rgba(0,0,0,0.65)] ${
                          isChecked
                            ? 'bg-[#ECFDF5] group-hover:bg-[#D1FAE5] dark:bg-[#0D2322] dark:group-hover:bg-[#112C2A]'
                            : 'bg-[#F8FAFC] group-hover:bg-[#F1F5F9] dark:bg-[#111A2E] dark:group-hover:bg-[#18243E]'
                        }`}
                      >
                        <div className="flex items-center justify-end gap-1">
                          {balanceDue > 0 && displayStatus !== 'PAID' ? (
                            <>
                              {perms.collect_fee && (
                                <button
                                  type="button"
                                  onClick={() => handleOpenMarkPaid(inv)}
                                  className="px-2 py-1 bg-emerald-600 hover:bg-emerald-500 text-white font-bold rounded-md text-[11px] flex items-center gap-1 transition active:scale-95 shadow cursor-pointer"
                                  title="Record Payment & Credit Field Agent"
                                >
                                  <DollarSign className="w-3 h-3 shrink-0" />
                                  <span>{isPartial ? 'Add Pay' : 'Mark Paid'}</span>
                                </button>
                              )}
                              {(canUseGraceAndShift || perms.edit_delete_invoice) && (
                                <button
                                  type="button"
                                  disabled={shiftingInvoiceId === inv.id}
                                  onClick={() => handleShiftInvoiceNextMonth(inv)}
                                  className="px-2 py-1 rounded-md text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer disabled:opacity-50 border bg-indigo-950/80 hover:bg-indigo-900/90 text-indigo-300 border-indigo-700/70"
                                  title="Generate & add next month's bill (+1M) in PostgreSQL and auto-send via WhatsApp"
                                >
                                  {shiftingInvoiceId === inv.id ? (
                                    <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                                  ) : (
                                    <FastForward className="w-3 h-3 shrink-0" />
                                  )}
                                  <span>{shiftingInvoiceId === inv.id ? '...' : 'Shift +1M'}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={sendingWaInvoiceId === inv.id}
                                onClick={() => handleSendInvoiceWhatsApp(inv)}
                                className="px-1.5 py-1 bg-emerald-950/60 hover:bg-emerald-900/70 text-emerald-300 border border-emerald-700/60 rounded-md text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer disabled:opacity-60"
                                title="Send WhatsApp Invoice via Baileys Gateway"
                              >
                                {sendingWaInvoiceId === inv.id ? (
                                  <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                                ) : (
                                  <Send className="w-3 h-3 shrink-0" />
                                )}
                                <span>{sendingWaInvoiceId === inv.id ? '...' : 'WA'}</span>
                              </button>
                            </>
                          ) : (
                            <>
                              {(canUseGraceAndShift || perms.edit_delete_invoice) && (
                                <button
                                  type="button"
                                  disabled={shiftingInvoiceId === inv.id}
                                  onClick={() => handleShiftInvoiceNextMonth(inv)}
                                  className="px-2 py-1 rounded-md text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer disabled:opacity-50 border bg-indigo-950/80 hover:bg-indigo-900/90 text-indigo-300 border-indigo-700/70"
                                  title="Generate & add next month's bill (+1M) in PostgreSQL and auto-send via WhatsApp"
                                >
                                  {shiftingInvoiceId === inv.id ? (
                                    <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                                  ) : (
                                    <FastForward className="w-3 h-3 shrink-0" />
                                  )}
                                  <span>{shiftingInvoiceId === inv.id ? '...' : 'Shift +1M'}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={sendingWaInvoiceId === inv.id}
                                onClick={() => handleSendInvoiceWhatsApp(inv)}
                                className="px-1.5 py-1 bg-emerald-950/60 hover:bg-emerald-900/70 text-emerald-300 border border-emerald-700/60 rounded-md text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer disabled:opacity-60"
                                title="Send Instant WhatsApp Payment Receipt via Baileys Gateway"
                              >
                                {sendingWaInvoiceId === inv.id ? (
                                  <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                                ) : (
                                  <Send className="w-3 h-3 shrink-0" />
                                )}
                                <span>{sendingWaInvoiceId === inv.id ? '...' : 'WA'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => onOpenReceiptModal?.(inv)}
                                className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-cyan-400 hover:text-white border border-slate-700 rounded-md text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer"
                                title="View & Print Official Receipt"
                              >
                                <Printer className="w-3 h-3 shrink-0" />
                                <span>Receipt</span>
                              </button>
                            </>
                          )}

                          {/* Quick Upgrade / Downgrade Plan Button */}
                          {clientMatch && (perms.collect_fee || perms.edit_delete_invoice) && (
                            <button
                              type="button"
                              onClick={() => {
                                setChangePlanSecretProfile(inv.package_profile || inv.package_name || null);
                                setChangePlanSubscriber(clientMatch);
                              }}
                              className="px-2 py-1 bg-indigo-950/70 hover:bg-indigo-900/90 text-indigo-300 border border-indigo-700/70 rounded-md text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer"
                              title="Upgrade / Downgrade Plan (Mid-Cycle Pro-Rata)"
                            >
                              <Sliders className="w-3 h-3 shrink-0" />
                              <span>Plan</span>
                            </button>
                          )}

                          {/* Edit Invoice Button (RBAC edit_delete_invoice) */}
                          {perms.edit_delete_invoice && (
                            <button
                              type="button"
                              onClick={() => handleOpenEditModal(inv)}
                              className="p-1.5 bg-slate-800 hover:bg-slate-700 text-cyan-400 hover:text-white border border-slate-700 rounded-md text-xs transition cursor-pointer"
                              title="Edit Invoice Details"
                            >
                              <Edit2 className="w-3.5 h-3.5" />
                              <span className="sr-only">Edit Invoice</span>
                            </button>
                          )}

                          {/* Delete Invoice Button (RBAC edit_delete_invoice) */}
                          {perms.edit_delete_invoice && (
                            <button
                              type="button"
                              onClick={() => {
                                setDeleteInvoiceError(null);
                                setInvoiceToDelete(inv);
                              }}
                              className="p-1.5 bg-rose-950/80 hover:bg-rose-900 text-rose-300 hover:text-rose-100 border border-rose-800 rounded-md text-xs transition cursor-pointer"
                              title="Delete Invoice"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span className="sr-only">Delete Invoice</span>
                            </button>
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

      {/* Field Agents Cash Overview (Strictly Isolated per Master ISP / Dealer / Sub-Dealer) */}
      <div className="p-4 rounded-xl border border-slate-800 bg-[#111A2E]">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <Users className="w-4 h-4 text-purple-400 shrink-0" />
            <span>
              {resellerScope.isIsolated
                ? 'My Field Agent Cash Recovery & Payroll Status'
                : 'Field Agent Cash Recovery & Payroll Status (Live portal_users)'}
            </span>
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            {!resellerScope.isIsolated && allResellers.length > 0 && (
              <select
                value={staffOwnerFilter}
                onChange={(e) => setStaffOwnerFilter(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-slate-200 text-[11px] font-mono focus:outline-none focus:border-cyan-500"
                title="Filter Field Agents by Owner"
              >
                <option value="DIRECT_ISP">Master ISP Agents (Direct)</option>
                <option value="ALL">All Agents (Master + Resellers)</option>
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
              </select>
            )}
            <span className="text-[11px] font-mono text-slate-400">
              {scopedLiveFieldStaff.length} Active Staff
            </span>
            <button
              type="button"
              onClick={() => setIsAddFieldAgentModalOpen(true)}
              className="px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold text-xs flex items-center gap-1.5 transition cursor-pointer shadow-sm"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{resellerScope.isIsolated ? '+ Add My Field Agent' : '+ Add Field Agent'}</span>
            </button>
          </div>
        </div>
        {scopedLiveFieldStaff.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-400 bg-slate-900/50 rounded-lg border border-slate-800 space-y-3">
            <div className="font-mono text-slate-300">
              {resellerScope.isIsolated
                ? 'You have not added any Field Recovery Agents yet.'
                : 'No active field staff found for this selection.'}
            </div>
            <p className="text-[11px] text-slate-500 max-w-md mx-auto">
              {resellerScope.isIsolated
                ? 'Add your own field recovery agents to track their cash-in-hand, collections, and assign them to your subscriber invoices.'
                : 'Create a new field recovery agent or switch the owner filter above.'}
            </p>
            <div>
              <button
                type="button"
                onClick={() => setIsAddFieldAgentModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold text-xs transition cursor-pointer shadow-md shadow-cyan-950/40"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{resellerScope.isIsolated ? '+ Add My Field Agent' : '+ Add Field Agent'}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3">
            {scopedLiveFieldStaff.map((ag) => (
              <div key={ag.id} className="p-3.5 bg-slate-900/80 rounded-lg border border-slate-800 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold text-white text-sm truncate">{ag.name}</div>
                    <div className="text-[11px] text-slate-400 font-mono truncate">
                      @{ag.username} · {ag.assignedArea}
                    </div>
                  </div>
                  <span className="px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300 border border-slate-700 font-mono text-[10px] shrink-0">
                    {ag.role}
                  </span>
                </div>

                <div className="pt-2 border-t border-slate-800/80 space-y-1 font-mono text-[11px] tabular-nums">
                  <div className="flex justify-between">
                    <span className="text-slate-400">Cash in Hand:</span>
                    <span className="font-bold text-cyan-400">{formatCurrency(ag.cashInHand)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Advance Balance:</span>
                    <span className="text-amber-400">{formatCurrency(ag.advanceBalance)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Base Salary:</span>
                    <span className="text-white">{formatCurrency(ag.baseSalary)}</span>
                  </div>
                  <div className="flex justify-between pt-1 border-t border-slate-800/80 font-bold">
                    <span className="text-slate-300">Net Payable:</span>
                    <span className="text-emerald-400">{formatCurrency(ag.netPayable)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Modal: + Add Scoped Field Agent */}
      <AddScopedFieldAgentModal
        isOpen={isAddFieldAgentModalOpen}
        onClose={() => setIsAddFieldAgentModalOpen(false)}
        currentUser={currentUser}
        onSuccess={(created) => {
          setActionNotice(`Field Agent ${created.full_name} (@${created.username}) added to your team.`);
          setTimeout(() => setActionNotice(null), 6000);
          void fetchInvoices();
        }}
      />

      {/* Modal: + Generate Invoice */}
      <CreateInvoiceModal
        isOpen={isGenerateModalOpen}
        onClose={() => setIsGenerateModalOpen(false)}
        onSuccess={() => {
          setActionNotice('Invoice created successfully');
          fetchInvoices();
        }}
      />

      {/* Modal: Record Payment / Mark Paid (Portal to document.body for mobile viewport lock) */}
      {isMarkPaidModalOpen &&
        selectedInvoice &&
        typeof document !== 'undefined' &&
        (() => {
          const alreadyPaid = Number(selectedInvoice.paid_amount) || 0;
          const totalAmount = Number(selectedInvoice.amount) || 0;
          const remainingDue = Math.max(0, totalAmount - alreadyPaid);
          const enteredVal = Number(paymentReceivedInput) || 0;
          const projectedTotalPaid = alreadyPaid + enteredVal;
          const willBeFullyPaid = projectedTotalPaid >= totalAmount;

          return ReactDOM.createPortal(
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
                className="mobile-safe-modal overflow-y-auto overflow-x-hidden rounded-2xl p-4 box-border mx-auto bg-[#111A2E] border border-slate-700 shadow-2xl relative"
              >
                <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-800 w-full min-w-0">
                  <h2 className="text-base font-bold text-white flex items-center gap-2 min-w-0 truncate">
                    <DollarSign className="w-5 h-5 text-emerald-400 shrink-0" />
                    <span className="truncate">Record Payment &amp; Arrears</span>
                  </h2>
                  <button
                    type="button"
                    onClick={() => setIsMarkPaidModalOpen(false)}
                    className="text-slate-400 hover:text-white transition p-1 shrink-0 cursor-pointer"
                    aria-label="Close modal"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                <div className="space-y-3.5 mt-3.5 w-full min-w-0">
                  {/* Financial Summary */}
                  <div className="p-3 bg-slate-900 rounded-xl border border-slate-800 space-y-1.5 w-full min-w-0">
                    <div className="flex justify-between items-center gap-2 text-xs w-full min-w-0">
                      <span className="text-slate-400 shrink-0">Invoice No:</span>
                      <span className="text-cyan-400 font-mono font-bold truncate">
                        #{selectedInvoice.invoice_no}
                      </span>
                    </div>
                    <div className="flex justify-between items-center gap-2 text-xs w-full min-w-0">
                      <span className="text-slate-400 shrink-0">Subscriber:</span>
                      <span className="text-white font-semibold truncate">
                        @{selectedInvoice.subscriber_username}
                      </span>
                    </div>
                    <div className="pt-1.5 border-t border-slate-800/80 flex justify-between items-center gap-2 text-xs w-full min-w-0">
                      <span className="text-slate-400 shrink-0">Total Amount:</span>
                      <span className="text-white font-mono font-bold">
                        {formatCurrency(totalAmount)}
                      </span>
                    </div>
                    <div className="flex justify-between items-center gap-2 text-xs w-full min-w-0">
                      <span className="text-slate-400 shrink-0">Already Paid:</span>
                      <span className="text-emerald-400 font-mono font-semibold">
                        {formatCurrency(alreadyPaid)}
                      </span>
                    </div>
                    <div className="flex justify-between items-center gap-2 text-sm font-semibold w-full min-w-0">
                      <span className="text-amber-300 shrink-0">Remaining Due:</span>
                      <span className="text-amber-400 font-mono font-bold text-base">
                        {formatCurrency(remainingDue)}
                      </span>
                    </div>
                    {(() => {
                      const unameKey = (selectedInvoice.subscriber_username || '').trim().toLowerCase();
                      const modalPrevArrears = computeSubscriberPreviousArrears({
                        subscriberUsername: selectedInvoice.subscriber_username,
                        invoices: unpaidInvoicesByUsername[unameKey] || [],
                        excludeInvoiceId: selectedInvoice.id,
                        excludeInvoiceNo: selectedInvoice.invoice_no,
                        targetDueDateYmd: selectedInvoice.due_date,
                        targetCreatedAt: selectedInvoice.created_at,
                      }).previousArrears;
                      if (modalPrevArrears <= 0) return null;
                      return (
                        <div className="pt-1.5 border-t border-slate-800/80 space-y-1 text-xs">
                          <div className="flex justify-between items-center gap-2">
                            <span className="text-rose-300 shrink-0">Prior Unpaid Arrears:</span>
                            <span className="text-rose-400 font-mono font-semibold">
                              +Rs. {modalPrevArrears.toLocaleString()}
                            </span>
                          </div>
                          <div className="flex justify-between items-center gap-2 font-bold">
                            <span className="text-amber-200 shrink-0">Total Combined Balance:</span>
                            <span className="text-amber-300 font-mono">
                              {formatCurrency(remainingDue + modalPrevArrears)}
                            </span>
                          </div>
                        </div>
                      );
                    })()}
                  </div>

                  {/* Payment Input Field */}
                  <div className="w-full min-w-0">
                    <div className="flex flex-wrap justify-between items-center gap-1 mb-1 w-full min-w-0">
                      <label className="text-xs font-medium text-slate-300">
                        Payment Received (Rs.)
                      </label>
                      <button
                        type="button"
                        onClick={() => setPaymentReceivedInput(remainingDue)}
                        className="text-cyan-400 hover:text-cyan-300 text-xs underline cursor-pointer"
                      >
                        Fill Full ({formatCurrency(remainingDue)})
                      </button>
                    </div>
                    <div className="relative w-full min-w-0">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 font-mono text-sm">
                        Rs.
                      </span>
                      <input
                        type="number"
                        min="1"
                        step="any"
                        value={paymentReceivedInput}
                        onChange={(e) => setPaymentReceivedInput(e.target.value)}
                        placeholder={`Default: ${remainingDue}`}
                        className="w-full min-w-0 pl-10 pr-3 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-white font-mono text-base focus:outline-none focus:border-cyan-500"
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1 text-xs mt-1.5 px-0.5 w-full min-w-0">
                      <span className="text-slate-400">
                        Status:{' '}
                        <span
                          className={`font-bold ${
                            willBeFullyPaid ? 'text-emerald-400' : 'text-amber-400'
                          }`}
                        >
                          {willBeFullyPaid ? 'PAID (Settled)' : 'PARTIAL'}
                        </span>
                      </span>
                      {!willBeFullyPaid && (
                        <span className="text-amber-400 font-mono">
                          Arrears: {formatCurrency(Math.max(0, totalAmount - projectedTotalPaid))}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Collecting Agent Selection */}
                  <div className="w-full min-w-0">
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Collecting Field Agent (Credits Cash-in-Hand)
                    </label>
                    <select
                      value={collectingAgentId}
                      onChange={(e) => setCollectingAgentId(e.target.value)}
                      className="w-full min-w-0 px-3 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-base text-white focus:outline-none focus:border-cyan-500"
                    >
                      <option value="">{resellerScope.isIsolated ? '-- Direct Self / Counter Collection --' : '-- Direct NOC Collection --'}</option>
                      {scopedPortalAgents.map((ag) => (
                        <option key={ag.id} value={ag.id}>
                          {ag.full_name} ({ag.area || 'Field'})
                        </option>
                      ))}
                    </select>
                    <p className="text-[11px] text-slate-500 mt-1 leading-snug">
                      Credits agent&apos;s cash-in-hand by{' '}
                      <span className="text-emerald-400 font-mono font-bold">
                        {formatCurrency(Number(paymentReceivedInput) || 0)}
                      </span>
                      .
                    </p>
                  </div>

                  {/* Payment Method */}
                  <div className="w-full min-w-0">
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Payment Method
                    </label>
                    <select
                      value={paidPaymentMethod}
                      onChange={(e) => setPaidPaymentMethod(e.target.value)}
                      className="w-full min-w-0 px-3 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-base text-white focus:outline-none focus:border-cyan-500"
                    >
                      <option value="Cash Handover">Cash Handover</option>
                      <option value="JazzCash">JazzCash</option>
                      <option value="EasyPaisa">EasyPaisa</option>
                      <option value="Bank Transfer">Bank Transfer</option>
                    </select>
                  </div>

                  {/* Selectable Payment Received Date */}
                  <div className="w-full min-w-0">
                    <label className="block text-xs font-medium text-emerald-300 mb-1">
                      Payment Received Date (PKT)
                    </label>
                    <input
                      type="date"
                      required
                      value={paymentReceivedDate}
                      onChange={(e) => setPaymentReceivedDate(e.target.value)}
                      className="w-full min-w-0 px-3 py-2.5 bg-slate-900 border border-emerald-700/70 rounded-xl text-base text-emerald-200 font-mono focus:outline-none focus:border-emerald-500"
                    />
                    <p className="text-[11px] text-slate-400 mt-1">
                      Defaults to today (PKT). Change if payment was received on an earlier date.
                    </p>
                  </div>

                  {/* Live Exact +1 Calendar Month Expiry Preview Badge */}
                  {willBeFullyPaid &&
                    (() => {
                      const subKey = (selectedInvoice.subscriber_username || '')
                        .trim()
                        .toLowerCase();
                      const subRec = clientByUsername[subKey];
                      const subAnchor = resolveInstallationAnchorDay({
                        installationDate: (subRec as any)?.installation_date,
                        billingAnchorDay: (subRec as any)?.billing_anchor_day,
                        createdAt: (subRec as any)?.created_at,
                        expiryDate: subRec?.expiry_date || (subRec as any)?.next_billing_date,
                        fallbackDate: selectedInvoice.due_date || paymentReceivedDate,
                      });
                      const previewExp = previewNextCalendarMonthExpiry({
                        currentExpiryRaw:
                          subRec?.expiry_date || (subRec as any)?.next_billing_date || null,
                        referenceDate: paymentReceivedDate,
                        installationDate: (subRec as any)?.installation_date || null,
                        anchorDay: subAnchor,
                        months: 1,
                      });
                      return (
                        <div className="rounded-xl border border-cyan-500/40 bg-cyan-950/35 px-3 py-2.5 space-y-1">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="inline-flex items-center gap-1.5 text-xs font-bold font-mono text-cyan-200">
                              <Calendar className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                              <span>New Expiry Date: {previewExp.expiryYmd} (+1 Calendar Month)</span>
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-300 font-mono">
                            {previewExp.anchorSource === 'current_expiry'
                              ? `Extended +1M from active expiry (${previewExp.baseYmd})`
                              : `Activated +1M from payment date (${previewExp.baseYmd})`}
                          </p>
                        </div>
                      );
                    })()}

                  {willBeFullyPaid && (
                    <ResellerWalletGatePreview
                      subscriberUsername={selectedInvoice.subscriber_username}
                      profileName={
                        selectedInvoice.package_profile ||
                        selectedInvoice.package_name ||
                        clientByUsername[(selectedInvoice.subscriber_username || '').trim().toLowerCase()]
                          ?.original_package_profile ||
                        clientByUsername[(selectedInvoice.subscriber_username || '').trim().toLowerCase()]
                          ?.package_profile_name ||
                        clientByUsername[(selectedInvoice.subscriber_username || '').trim().toLowerCase()]
                          ?.package_speed ||
                        ''
                      }
                      actionLabel="renewal"
                      compact
                      onStatusChange={setMarkPaidWalletStatus}
                    />
                  )}

                  {markPaidError && (
                    <div className="rounded-xl border border-rose-500/70 bg-rose-950/90 px-3 py-2.5 text-xs font-semibold text-rose-200 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                      <span>{markPaidError}</span>
                    </div>
                  )}

                  <div className="flex flex-col gap-2 pt-3 border-t border-slate-800 w-full min-w-0">
                    <button
                      type="button"
                      onClick={handleConfirmMarkPaid}
                      disabled={
                        isSubmitting ||
                        Number(paymentReceivedInput) <= 0 ||
                        Boolean(willBeFullyPaid && markPaidWalletStatus?.blocked)
                      }
                      className="w-full min-w-0 py-3 px-4 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold rounded-xl text-base transition shadow-sm flex items-center justify-center gap-2 cursor-pointer"
                    >
                      {isSubmitting ? (
                        <>
                          <RefreshCw className="w-4 h-4 animate-spin shrink-0" />
                          <span>Recording Payment...</span>
                        </>
                      ) : willBeFullyPaid && markPaidWalletStatus?.blocked ? (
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
                      onClick={() => setIsMarkPaidModalOpen(false)}
                      className="w-full min-w-0 py-2.5 px-4 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-base font-medium transition cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            </div>,
            document.body
          );
        })()}

      {/* Modal: Edit Invoice */}
      {isEditModalOpen &&
        invoiceToEdit &&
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
              className="mobile-safe-modal overflow-y-auto overflow-x-hidden rounded-2xl p-4 box-border mx-auto bg-[#111A2E] border border-slate-700 shadow-2xl relative"
            >
              <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-800 w-full min-w-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="p-2 bg-indigo-950 border border-indigo-700/60 text-indigo-400 rounded-xl shrink-0">
                    <Edit2 className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-base font-bold text-white truncate">Edit Invoice Details</h2>
                    <p className="text-xs text-slate-400 font-mono truncate">
                      Invoice #{invoiceToEdit.invoice_no}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setIsEditModalOpen(false);
                    setInvoiceToEdit(null);
                  }}
                  className="text-slate-400 hover:text-white transition shrink-0"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleUpdateInvoice} className="space-y-3.5 mt-4 w-full min-w-0">
                <div className="w-full min-w-0">
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Subscriber Username
                  </label>
                  <input
                    type="text"
                    disabled
                    value={`@${invoiceToEdit.subscriber_username}`}
                    className="w-full min-w-0 px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-base text-slate-400 font-mono cursor-not-allowed"
                  />
                </div>

                <div className="w-full min-w-0">
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <label className="block text-xs font-medium text-slate-300">
                      Package Plan (Live MikroTik PPPoE Profile)
                    </label>
                    {isLoadingMkProfiles && (
                      <span className="text-[10px] font-mono text-cyan-400 animate-pulse">
                        Syncing RouterOS...
                      </span>
                    )}
                  </div>
                  <select
                    value={editPackageProfile}
                    onChange={(e) => {
                      const nextProf = e.target.value;
                      setEditPackageProfile(nextProf);
                      const matchedOpt = editModalPlanOptions.find(
                        (opt) => opt.profileName === nextProf
                      );
                      if (matchedOpt && matchedOpt.pricePkr > 0) {
                        setEditAmount(matchedOpt.pricePkr);
                      }
                    }}
                    className="w-full min-w-0 px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-sm text-white font-mono focus:outline-none focus:border-cyan-500"
                  >
                    {editModalPlanOptions.length === 0 ? (
                      <option value="">
                        {isLoadingMkProfiles
                          ? 'Loading live MikroTik profiles...'
                          : 'No live MikroTik profiles found'}
                      </option>
                    ) : (
                      editModalPlanOptions.map((opt) => (
                        <option key={opt.profileName} value={opt.profileName}>
                          {opt.profileName} ({formatCurrency(opt.pricePkr, 0)}/mo)
                          {opt.rateLimit ? ` • ${opt.rateLimit}` : ''}
                        </option>
                      ))
                    )}
                  </select>
                  {editDetectedMkProfile && (
                    <p className="text-[11px] font-mono text-cyan-300/90 mt-1">
                      MikroTik Secret Profile: <strong>{editDetectedMkProfile}</strong>
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 w-full min-w-0">
                  <div className="w-full min-w-0">
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Amount (PKR)
                    </label>
                    <input
                      type="number"
                      required
                      min="0"
                      step="50"
                      value={editAmount}
                      onChange={(e) => setEditAmount(Number(e.target.value))}
                      className="w-full min-w-0 px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-base text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>

                  <div className="w-full min-w-0">
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Billing Cycle Day
                    </label>
                    <input
                      type="number"
                      min="1"
                      max="31"
                      value={editCycleDay}
                      onChange={(e) => setEditCycleDay(Number(e.target.value))}
                      className="w-full min-w-0 px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-base text-white font-mono focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 w-full min-w-0">
                  <div className="w-full min-w-0">
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Due Date
                    </label>
                    <input
                      type="date"
                      required
                      value={editDueDate}
                      onChange={(e) => setEditDueDate(e.target.value)}
                      className="w-full min-w-0 px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-base text-white focus:outline-none focus:border-cyan-500"
                    />
                  </div>

                  <div className="w-full min-w-0">
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      Payment Status
                    </label>
                    <select
                      value={editStatus}
                      onChange={(e) => setEditStatus(e.target.value as any)}
                      className="w-full min-w-0 px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-base text-white focus:outline-none focus:border-cyan-500"
                    >
                      <option value="DUE">DUE</option>
                      <option value="PARTIAL">PARTIAL</option>
                      <option value="PAID">PAID</option>
                      <option value="OVERDUE">OVERDUE</option>
                    </select>
                  </div>
                </div>

                {(editStatus === 'PAID' || editStatus === 'PARTIAL') && (
                  <div className="w-full min-w-0">
                    <label className="block text-xs font-medium text-emerald-300 mb-1">
                      Payment Received Date (PKT)
                    </label>
                    <input
                      type="date"
                      required
                      value={editPaymentDate}
                      onChange={(e) => setEditPaymentDate(e.target.value)}
                      className="w-full min-w-0 px-3 py-2 bg-slate-900 border border-emerald-700/70 rounded-xl text-base text-emerald-200 font-mono focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                )}

                <div className="w-full min-w-0">
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Assigned Field Recovery Agent
                  </label>
                  <select
                    value={editAssignedAgentId}
                    onChange={(e) => setEditAssignedAgentId(e.target.value)}
                    className="w-full min-w-0 px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-base text-white focus:outline-none focus:border-cyan-500"
                  >
                    <option value="">-- Unassigned --</option>
                    {scopedPortalAgents.map((ag) => (
                      <option key={ag.id} value={ag.id}>
                        {ag.full_name} ({ag.area || 'Field'})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="w-full min-w-0">
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Notes
                  </label>
                  <textarea
                    rows={2}
                    value={editNotes}
                    onChange={(e) => setEditNotes(e.target.value)}
                    placeholder="Optional billing adjustment remark..."
                    className="w-full min-w-0 px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-sm text-white focus:outline-none focus:border-cyan-500"
                  />
                </div>

                {editStatus === 'PAID' && (
                  <ResellerWalletGatePreview
                    subscriberUsername={invoiceToEdit.subscriber_username}
                    profileName={
                      editPackageProfile ||
                      invoiceToEdit.package_profile ||
                      invoiceToEdit.package_name ||
                      ''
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

                <div className="flex flex-col gap-2 pt-3 border-t border-slate-800 w-full min-w-0">
                  <button
                    type="submit"
                    disabled={
                      isSubmitting ||
                      Boolean(editStatus === 'PAID' && editInvoiceWalletStatus?.blocked)
                    }
                    className="w-full min-w-0 py-2.5 px-4 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold rounded-xl text-base transition shadow-lg flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    {isSubmitting ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin" />
                        <span>Saving...</span>
                      </>
                    ) : editStatus === 'PAID' && editInvoiceWalletStatus?.blocked ? (
                      <>
                        <AlertTriangle className="w-4 h-4" />
                        <span>Wallet Payment Gate Blocked</span>
                      </>
                    ) : (
                      <span>Save Changes</span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setIsEditModalOpen(false);
                      setInvoiceToEdit(null);
                    }}
                    className="w-full min-w-0 py-2 px-4 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-base transition cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )}

      {/* Modal: Delete Invoice Confirmation */}
      {invoiceToDelete &&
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
              className="mobile-safe-modal overflow-y-auto overflow-x-hidden rounded-2xl p-4 box-border mx-auto bg-[#111A2E] border border-rose-800/80 shadow-2xl relative space-y-4"
            >
              <div className="flex items-center gap-3 w-full min-w-0">
                <div className="p-3 bg-rose-950/90 border border-rose-700 text-rose-400 rounded-xl shrink-0">
                  <Trash2 className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-base font-bold text-white">Delete Invoice?</h3>
                  <p className="text-xs text-rose-300 font-mono truncate">
                    Invoice #{invoiceToDelete.invoice_no}
                  </p>
                </div>
              </div>

              <p className="text-sm text-slate-300 leading-relaxed">
                Are you sure you want to permanently delete Invoice{' '}
                <strong className="text-white font-mono">#{invoiceToDelete.invoice_no}</strong> for{' '}
                <strong className="text-cyan-300">@{invoiceToDelete.subscriber_username}</strong> (
                {formatCurrency(Number(invoiceToDelete.amount) || 0)})?
              </p>

              {String(invoiceToDelete.status || '').toUpperCase() === 'PAID' && (
                <div className="p-3 rounded-xl bg-amber-950/35 border border-amber-700/60 text-xs text-amber-200 leading-relaxed flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span>
                    This invoice is currently <strong>PAID</strong>. Deleting it will automatically roll back{' '}
                    <strong className="text-white">@{invoiceToDelete.subscriber_username}</strong>&apos;s validity (
                    {(invoiceToDelete as any).previous_expiry_date
                      ? `back to ${(invoiceToDelete as any).previous_expiry_date}`
                      : '-1 calendar month'}
                    ), re-sync MikroTik expiry state, and void linked payment receipts.
                  </span>
                </div>
              )}

              {(() => {
                const linkedCount = paymentTransactions.filter(
                  (tx) => tx.invoice_id === invoiceToDelete.id
                ).length;
                if (linkedCount === 0) return null;
                return (
                  <label className="flex items-start gap-2.5 p-3 rounded-xl bg-rose-950/35 border border-rose-800/60 cursor-pointer text-xs">
                    <input
                      type="checkbox"
                      checked={deleteLinkedPayments}
                      onChange={(e) => setDeleteLinkedPayments(e.target.checked)}
                      className="mt-0.5 w-4 h-4 rounded bg-slate-900 border-slate-700 text-rose-600 cursor-pointer"
                    />
                    <span className="text-rose-200 leading-relaxed">
                      Also delete <strong>{linkedCount}</strong> linked receipt(s) from{' '}
                      <code className="text-cyan-300">payment_transactions</code> to keep balances accurate.
                    </span>
                  </label>
                );
              })()}

              {deleteInvoiceError && (
                <div className="rounded-xl border border-rose-500/70 bg-rose-950/90 px-3 py-2.5 text-xs font-semibold text-rose-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{deleteInvoiceError}</span>
                </div>
              )}

              <div className="flex flex-col gap-2 pt-3 border-t border-slate-800 w-full min-w-0">
                <button
                  type="button"
                  onClick={handleDeleteInvoice}
                  disabled={isSubmitting}
                  className="w-full min-w-0 py-2.5 px-4 bg-rose-600 hover:bg-rose-500 text-white font-bold rounded-xl text-base transition flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  {isSubmitting ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      <span>Deleting...</span>
                    </>
                  ) : (
                    <span>Delete Permanently</span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDeleteInvoiceError(null);
                    setInvoiceToDelete(null);
                  }}
                  className="w-full min-w-0 py-2 px-4 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-base font-semibold transition cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Bulk Receive Amount Confirmation Modal */}
      <BulkReceiveAmountModal
        isOpen={isBulkReceiveModalOpen}
        onClose={() => !isBulkReceiving && setIsBulkReceiveModalOpen(false)}
        title="Bulk Receive Invoice Payments"
        itemLabel="Invoices"
        previewRows={selectedInvoices.map((inv) => ({
          key: inv.id,
          username: inv.subscriber_username,
          label: `#${inv.invoice_no} (Due ${inv.due_date})`,
          amount: Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0)),
        }))}
        totalAmount={selectedInvoicesTotal}
        agents={bulkAgentOptions}
        isProcessing={isBulkReceiving}
        progressLabel={bulkReceiveProgress}
        onConfirm={handleConfirmBulkReceive}
      />

      {/* Quick Edit Payment Received Date Modal */}
      {quickEditDateInvoice &&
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
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!isValidYmdDate(quickDateInput)) {
                  setQuickDateError('Please choose a valid YYYY-MM-DD payment received date.');
                  return;
                }
                setIsSavingQuickDate(true);
                setQuickDateError(null);
                try {
                  await updatePaymentReceivedDateViaApi({
                    invoiceId: quickEditDateInvoice.id,
                    paymentDateYmd: quickDateInput,
                  });
                  const invNo = quickEditDateInvoice.invoice_no;
                  const savedYmd = quickDateInput;
                  setQuickEditDateInvoice(null);
                  await fetchInvoices();
                  setActionNotice(
                    `Payment received date for Invoice #${invNo} updated to ${savedYmd}.`
                  );
                  setTimeout(() => setActionNotice(null), 6000);
                } catch (err: any) {
                  setQuickDateError(err?.message || 'Failed to update payment received date.');
                } finally {
                  setIsSavingQuickDate(false);
                }
              }}
              style={{ width: '100%', maxWidth: '380px' }}
              className="rounded-2xl p-5 bg-[#111A2E] border border-slate-700 shadow-2xl space-y-4 text-xs"
            >
              <div className="flex items-start justify-between gap-2 pb-3 border-b border-slate-800">
                <div className="flex items-center gap-2.5">
                  <div className="p-2 rounded-xl bg-cyan-950 border border-cyan-700/60 text-cyan-400">
                    <Calendar className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-white">Edit Payment Received Date</h3>
                    <p className="text-[11px] font-mono text-slate-400">
                      #{quickEditDateInvoice.invoice_no} • @{quickEditDateInvoice.subscriber_username}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={isSavingQuickDate}
                  onClick={() => setQuickEditDateInvoice(null)}
                  className="text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {quickDateError && (
                <div className="p-2.5 rounded-lg bg-rose-950/90 border border-rose-700 text-rose-200 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                  <span>{quickDateError}</span>
                </div>
              )}

              <div>
                <label className="block text-slate-300 font-semibold mb-1.5">
                  Payment Received Date (PKT)
                </label>
                <input
                  type="date"
                  required
                  disabled={isSavingQuickDate}
                  value={quickDateInput}
                  onChange={(e) => setQuickDateInput(e.target.value)}
                  className="w-full px-3 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-sm font-mono text-white focus:outline-none focus:border-cyan-500"
                />
                <p className="text-[11px] text-slate-400 mt-1.5">
                  Updates invoice and receipt timestamps in PostgreSQL and syncs KPI totals &amp; reports immediately.
                </p>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  disabled={isSavingQuickDate}
                  onClick={() => setQuickEditDateInvoice(null)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingQuickDate}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  {isSavingQuickDate && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Save Date</span>
                </button>
              </div>
            </form>
          </div>,
          document.body
        )}

      {/* Upgrade / Downgrade Plan Modal */}
      <ChangePlanModal
        isOpen={Boolean(changePlanSubscriber)}
        onClose={() => {
          setChangePlanSubscriber(null);
          setChangePlanSecretProfile(null);
        }}
        subscriber={changePlanSubscriber}
        liveSecretProfile={changePlanSecretProfile}
        activeRouter={activeRouter}
        onSuccess={async (res) => {
          setActionNotice(res?.message || 'Subscriber package plan updated.');
          setTimeout(() => setActionNotice(null), 9000);
          await fetchInvoices();
        }}
      />

      {/* Payment Accounts & WhatsApp Billing Center Drawer */}
      <WhatsAppBillingCenter
        isOpen={isPaymentAccountsOpen}
        onClose={() => setIsPaymentAccountsOpen(false)}
        initialAccounts={paymentAccounts}
        initialConfig={whatsappConfig}
        onAccountsOrConfigChanged={(updatedAccounts, updatedConfig) => {
          setPaymentAccounts(updatedAccounts);
          setWhatsappConfig(updatedConfig);
        }}
      />

      {/* Non-Blocking Floating WhatsApp Dispatch Toast (Portal to document.body so always visible regardless of scroll) */}
      {waToast &&
        typeof document !== 'undefined' &&
        ReactDOM.createPortal(
          <div
            role="status"
            aria-live="polite"
            className={`fixed bottom-5 right-5 z-[9995] w-[calc(100vw-2.5rem)] max-w-md rounded-2xl border p-4 shadow-2xl backdrop-blur-md transition-all ${
              waToast.status === 'error'
                ? 'bg-slate-950/95 border-rose-500/70 text-rose-100 shadow-rose-950/40'
                : waToast.status === 'warning'
                ? 'bg-slate-950/95 border-amber-500/70 text-amber-100 shadow-amber-950/40'
                : waToast.status === 'sending'
                ? 'bg-slate-950/95 border-cyan-500/70 text-cyan-100 shadow-cyan-950/40'
                : 'bg-emerald-950/95 border-emerald-500/70 text-emerald-100 shadow-emerald-950/40'
            }`}
          >
            <div className="flex items-start gap-3">
              <div
                className={`mt-0.5 p-1.5 rounded-xl shrink-0 ${
                  waToast.status === 'error'
                    ? 'bg-rose-500/20 text-rose-400'
                    : waToast.status === 'warning'
                    ? 'bg-amber-500/20 text-amber-400'
                    : waToast.status === 'sending'
                    ? 'bg-cyan-500/20 text-cyan-400'
                    : 'bg-emerald-500/20 text-emerald-400'
                }`}
              >
                {waToast.status === 'sending' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : waToast.status === 'error' || waToast.status === 'warning' ? (
                  <AlertTriangle className="w-4 h-4" />
                ) : (
                  <CheckCircle2 className="w-4 h-4" />
                )}
              </div>

              <div className="flex-1 min-w-0 space-y-1">
                <p className="text-xs font-bold leading-snug text-white">{waToast.title}</p>
                {waToast.subtitle && (
                  <p
                    className={`text-[11px] leading-relaxed flex items-center gap-1.5 ${
                      waToast.status === 'error'
                        ? 'text-rose-200/90'
                        : waToast.status === 'warning'
                        ? 'text-amber-200/90 font-mono'
                        : waToast.status === 'sending'
                        ? 'text-cyan-200/90 font-mono'
                        : 'text-emerald-200/90 font-mono'
                    }`}
                  >
                    {waToast.status === 'sent' && <MessageCircle className="w-3 h-3 shrink-0" />}
                    <span className="break-words">{waToast.subtitle}</span>
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={() => {
                  if (waToastTimerRef.current) {
                    clearTimeout(waToastTimerRef.current);
                    waToastTimerRef.current = null;
                  }
                  setWaToast(null);
                }}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition cursor-pointer shrink-0"
                aria-label="Dismiss WhatsApp notification"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};

export default BillingView;
