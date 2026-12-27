import React, { useState, useMemo, useEffect, useCallback } from 'react';
import {
  Calendar,
  DollarSign,
  CheckCircle2,
  Clock,
  AlertTriangle,
  Search,
  Filter,
  Plus,
  Edit3,
  Printer,
  RotateCw,
  X,
  User,
  ShieldCheck,
  Undo2,
  CreditCard,
  Building,
  Smartphone,
  ChevronRight,
  TrendingUp,
  Download,
  AlertCircle,
  Wifi,
  Cable,
  Wrench,
  Users,
  Briefcase,
  Layers,
  Send,
  Eye,
  Check,
  Trash2,
  FastForward,
  Timer,
} from 'lucide-react';
import { Invoice, PaymentMethod, InvoiceStatus, IspExpense, FieldAgent, BillingSubscriber, BillingLedgerEntry } from '../types/isp';
import { getStoredBillingLedger } from '../hooks/useSubscribers';
import { useISP } from '../context/ISPContext';
import { useCurrency } from '../context/CurrencyContext';
import { getStoredUser } from '../lib/auth';
import { SystemRole, UserAccount } from '../types/auth';
import { RecordPaymentModal } from './RecordPaymentModal';
import { ReceiptModal } from './ReceiptModal';
import { CreateInvoiceModal } from './CreateInvoiceModal';
import { GenerateInvoiceModal } from './GenerateInvoiceModal';
import { supabase, SupabaseInvoice, SupabasePortalUser } from '../services/supabaseClient';
import { DeleteConfirmDialog } from './DeleteConfirmDialog';
import { EditInvoiceModal } from './EditInvoiceModal';
import { AgentSalaryModal, SalaryModalMode } from './AgentSalaryModal';
import { ReceiveCashHandoverModal } from './ReceiveCashHandoverModal';
import { AddOrEditAgentModal } from './AddOrEditAgentModal';
import { RevenueTrendChart } from './RevenueTrendChart';
import { whatsappBusinessService, WhatsAppAuditRecord } from '../services/whatsappBusinessService';
import {
  restoreSubscriberOnInvoicePaid,
  rollbackSubscriberValidityOnInvoiceRevertOrDelete,
  safeUpdateInvoiceInSupabase,
  shiftBillToNextMonth,
} from '../lib/billingAndNetwork';
import { deleteInvoiceApi, updateInvoiceApi, type RollbackSummary } from '../lib/inventoryInvoiceSync';
import {
  computeExactCalendarMonthRechargeExpiry,
  resolveInstallationAnchorDay,
  resolveInvoiceDueDateFromInstallation,
} from '../lib/calendarMonth';
import { getTodayPktDateKey, toPktDateKey } from '../lib/dateFilter';
import {
  formatShortGraceDate,
  getSubscriberGraceUntilIso,
  hasSubscriberActiveGrace,
  isInvoiceOverdueOrGraceExpired,
  isSubscriberShiftedNextMonth,
} from '../lib/anniversaryBilling';

import {
  StaffPermissions,
  resolveStaffPermissions,
} from '../lib/staffPermissions';
import {
  isResellerUser,
  isVisibleToCurrentUser,
  resolveResellerScope,
} from '../lib/resellerEngine';
import {
  BillingSortField,
  SortDirection,
  sortBillingItems,
} from '../lib/invoiceSort';

export interface BillingManagementProps {
  onOpenReceiptModal?: (invoice: Invoice) => void;
  onOpenPaymentModal?: (invoice: Invoice) => void;
  currentRole?: SystemRole;
  currentUser?: UserAccount | null;
  staffPermissions?: StaffPermissions;
}

export const BillingManagement: React.FC<BillingManagementProps> = ({
  onOpenReceiptModal,
  onOpenPaymentModal,
  currentRole,
  currentUser,
  staffPermissions,
}) => {
  const {
    invoices,
    customers,
    packages,
    billingSubscribers,
    agents,
    expenses,
    cashHandovers,
    confirmCashHandover,
    salaryTransactions,
    runMonthlyBillingCron,
    runOverdueScanCron,
    addExpense,
    updateInvoice,
    deleteInvoice,
    whatsAppLogs,
  } = useISP();
  const { formatCurrency, currencySymbol, currencyCode } = useCurrency();

  // Determine current user & granular RBAC rights
  const activeUser = currentUser || getStoredUser();
  const role = currentRole || activeUser?.role || 'ADMIN';
  const isAdmin = role === 'ADMIN';
  const isResellerSession =
    isResellerUser(activeUser) || role === 'DEALER' || role === 'SUB_DEALER';
  const perms = useMemo(
    () => staffPermissions || resolveStaffPermissions(activeUser, role),
    [staffPermissions, activeUser, role]
  );

  // Sub-tabs: Invoices, Recurring MRR, Ledger History, Agents, Expenses, WhatsApp
  const [activeTab, setActiveTab] = useState<'invoices' | 'recurring' | 'ledger' | 'agents' | 'expenses' | 'whatsapp'>('invoices');
  const [recurringSearch, setRecurringSearch] = useState<string>('');
  const [ledgerSearch, setLedgerSearch] = useState<string>('');

  useEffect(() => {
    if (isResellerSession && (activeTab === 'agents' || activeTab === 'expenses')) {
      setActiveTab('invoices');
    }
  }, [isResellerSession, activeTab]);

  // Filter states
  const [filterStatus, setFilterStatus] = useState<string>('all'); // 'all' | 'unpaid' | 'paid' | 'overdue'
  const [dueDateFilter, setDueDateFilter] = useState<'all' | 'today' | 'this_week' | 'overdue'>('all');
  const [paymentStartDate, setPaymentStartDate] = useState<string>('');
  const [paymentEndDate, setPaymentEndDate] = useState<string>('');
  const [selectedMonth, setSelectedMonth] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isCronRunning, setIsCronRunning] = useState<boolean>(false);

  // Modals state
  const [recordModalInvoice, setRecordModalInvoice] = useState<Invoice | null>(null);
  const [isRecordPaymentOpen, setIsRecordPaymentOpen] = useState<boolean>(false);
  const [receiptModalInvoice, setReceiptModalInvoice] = useState<Invoice | null>(null);
  const [isReceiptModalOpen, setIsReceiptModalOpen] = useState<boolean>(false);
  const [invoiceToRevert, setInvoiceToRevert] = useState<Invoice | null>(null);
  const [isRevertModalOpen, setIsRevertModalOpen] = useState<boolean>(false);
  const [selectedInvoiceToEdit, setSelectedInvoiceToEdit] = useState<Invoice | null>(null);
  const [isEditModalOpen, setIsEditModalOpen] = useState<boolean>(false);
  const [isCreateInvoiceModalOpen, setIsCreateInvoiceModalOpen] = useState<boolean>(false);
  const [isGenerateInvoiceOpen, setIsGenerateInvoiceOpen] = useState<boolean>(false);
  const [invoiceToDelete, setInvoiceToDelete] = useState<Invoice | null>(null);
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState<boolean>(false);

  const handleConfirmDeleteInvoice = async () => {
    if (!perms.edit_delete_invoice) return;
    if (!invoiceToDelete) return;
    const targetInv = invoiceToDelete;
    const custNameKey = (targetInv?.customerName || '').toLowerCase();
    const linkedCust =
      customerMap.get(targetInv?.customerId) || (custNameKey ? customerMap.get(custNameKey) : undefined);
    const portalSub = resolvePortalClientForInvoice(targetInv);
    const targetUsername = (
      linkedCust?.pppoeUsername ||
      portalSub?.username ||
      (targetInv?.customerName && !targetInv.customerName.includes(' ') ? targetInv.customerName : '')
    )
      .trim()
      .toLowerCase();

    let rollback: RollbackSummary | undefined;
    try {
      const { data: sbInv } = await supabase
        .from('invoices')
        .select('*')
        .or(`id.eq.${targetInv.id},invoice_no.eq.${targetInv.invoiceNumber}`)
        .limit(1)
        .maybeSingle();

      if (sbInv?.id) {
        const res = await deleteInvoiceApi(String(sbInv.id), { deleteLinkedPayments: true });
        rollback = res.rollback;
      } else if (targetInv.status === 'paid' && targetUsername) {
        rollback = await rollbackSubscriberValidityOnInvoiceRevertOrDelete({
          invoice: {
            id: targetInv.id,
            invoice_no: targetInv.invoiceNumber,
            subscriber_username: targetUsername,
            status: 'PAID',
            due_date: targetInv.dueDate,
          },
          mode: 'delete',
          deleteLinkedPayments: true,
        });
      }
    } catch (err: any) {
      setStudioNotice({
        type: 'error',
        text: err?.message || `Failed to roll back / delete invoice #${targetInv.invoiceNumber}.`,
      });
    }

    deleteInvoice(targetInv.id);
    try {
      const raw = localStorage.getItem('youthnet_invoices');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const updated = parsed.filter((i: Invoice) => i.id !== targetInv.id);
          localStorage.setItem('youthnet_invoices', JSON.stringify(updated));
        }
      }
    } catch {}

    if (rollback?.rolledBack) {
      setStudioNotice({
        type: 'success',
        text: rollback.restoredExpiryYmd
          ? `Invoice deleted & subscriber validity rolled back to ${rollback.restoredExpiryYmd}.`
          : `Invoice #${targetInv.invoiceNumber} deleted & subscriber status rolled back to ${rollback.restoredStatus || 'EXPIRED'}.`,
      });
      void fetchPortalClients();
    } else {
      setStudioNotice({
        type: 'success',
        text: `Invoice #${targetInv.invoiceNumber} deleted successfully.`,
      });
    }
    setIsDeleteModalOpen(false);
    setInvoiceToDelete(null);
  };

  // Field Agent & Salary Modals state
  const [selectedAgentForSalary, setSelectedAgentForSalary] = useState<FieldAgent | null>(null);
  const [salaryModalMode, setSalaryModalMode] = useState<SalaryModalMode>('disburse_advance');
  const [isSalaryModalOpen, setIsSalaryModalOpen] = useState<boolean>(false);
  const [isReceiveCashModalOpen, setIsReceiveCashModalOpen] = useState<boolean>(false);
  const [receiveCashDefaultAgentId, setReceiveCashDefaultAgentId] = useState<string | undefined>(undefined);
  const [isAddOrEditAgentModalOpen, setIsAddOrEditAgentModalOpen] = useState<boolean>(false);
  const [selectedAgentToManage, setSelectedAgentToManage] = useState<FieldAgent | null>(null);

  // Expense modal state
  const [showAddExpenseModal, setShowAddExpenseModal] = useState<boolean>(false);
  const [newExpTitle, setNewExpTitle] = useState<string>('');
  const [newExpAmount, setNewExpAmount] = useState<string>('');
  const [newExpCategory, setNewExpCategory] = useState<IspExpense['category']>('upstream_transit');
  const [newExpPaidTo, setNewExpPaidTo] = useState<string>('');

  // WhatsApp Business Cloud API inspection & filter state
  const [selectedAuditRecord, setSelectedAuditRecord] = useState<WhatsAppAuditRecord | null>(null);
  const [waCategoryFilter, setWaCategoryFilter] = useState<string>('all');

  // Live portal_users records for Grace / Suspension / Shifted-Next-Month + Reseller Isolation
  const [allPortalUsers, setAllPortalUsers] = useState<SupabasePortalUser[]>([]);
  const [portalClients, setPortalClients] = useState<SupabasePortalUser[]>([]);
  const [isScopeReady, setIsScopeReady] = useState<boolean>(!isResellerSession);
  const [shiftingInvoiceId, setShiftingInvoiceId] = useState<string | null>(null);
  const [studioNotice, setStudioNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [sortField, setSortField] = useState<BillingSortField | null>(null);
  const [sortDirection, setSortDirection] = useState<SortDirection>('asc');

  const fetchPortalClients = useCallback(async () => {
    try {
      const { data } = await supabase.from('portal_users').select('*');
      if (Array.isArray(data)) {
        const rows = data as SupabasePortalUser[];
        setAllPortalUsers(rows);
        setPortalClients(rows.filter((u) => (u.role || '').toUpperCase() === 'CLIENT'));
      }
    } catch {
      // keep existing state on transient error
    } finally {
      setIsScopeReady(true);
    }
  }, []);

  useEffect(() => {
    setIsScopeReady(!isResellerSession);
    void fetchPortalClients();

    const ch = supabase
      .channel('billing_mgmt_portal_users_scope')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'portal_users' }, () => {
        void fetchPortalClients();
      })
      .subscribe();

    return () => {
      supabase.removeChannel(ch);
    };
  }, [fetchPortalClients, isResellerSession]);

  const resellerScope = useMemo(
    () => resolveResellerScope(activeUser, allPortalUsers),
    [activeUser, allPortalUsers]
  );

  // Customer map for rapid PPPoE lookup
  const customerMap = useMemo(() => {
    const map = new Map<string, (typeof customers)[0]>();
    customers.forEach((c) => {
      map.set(c.id, c);
      map.set(c.name.toLowerCase(), c);
      if (c.pppoeUsername) {
        map.set(c.pppoeUsername.toLowerCase(), c);
      }
    });
    return map;
  }, [customers]);

  const portalClientByKey = useMemo(() => {
    const map = new Map<string, SupabasePortalUser>();
    portalClients.forEach((u) => {
      if (u.id) map.set(String(u.id), u);
      if (u.username) map.set(u.username.trim().toLowerCase(), u);
      if (u.full_name) map.set(u.full_name.trim().toLowerCase(), u);
    });
    return map;
  }, [portalClients]);

  const resolvePortalClientForInvoice = useCallback(
    (inv: Invoice): SupabasePortalUser | null => {
      const custNameLower = (inv?.customerName || '').trim().toLowerCase();
      const linkedCust =
        customerMap.get(inv?.customerId) || (custNameLower ? customerMap.get(custNameLower) : undefined);
      const pppoeKey = (linkedCust?.pppoeUsername || '').trim().toLowerCase();
      return (
        portalClientByKey.get(inv?.customerId) ||
        (pppoeKey ? portalClientByKey.get(pppoeKey) : undefined) ||
        (custNameLower ? portalClientByKey.get(custNameLower) : undefined) ||
        null
      );
    },
    [customerMap, portalClientByKey]
  );

  const isStudioInvoiceOverdue = useCallback(
    (inv: Invoice): boolean => {
      const sub = resolvePortalClientForInvoice(inv);
      const st = inv.status === 'paid' ? 'PAID' : inv.status === 'cancelled' ? 'CANCELLED' : inv.status === 'overdue' ? 'OVERDUE' : 'DUE';
      return isInvoiceOverdueOrGraceExpired({
        status: st,
        amount: inv.totalAmount,
        paidAmount: inv.status === 'paid' ? inv.totalAmount : 0,
        dueDate: inv.dueDate,
        shiftedToNextMonth: inv.shiftedToNextMonth,
        subscriber: sub,
      });
    },
    [resolvePortalClientForInvoice]
  );

  const isStudioInvoiceGraceAssigned = useCallback(
    (inv: Invoice): boolean => {
      if (inv.status === 'paid' || inv.status === 'cancelled') return false;
      const sub = resolvePortalClientForInvoice(inv);
      return hasSubscriberActiveGrace(sub);
    },
    [resolvePortalClientForInvoice]
  );

  // Strict Multi-Tenant Scoped Invoices (Fail-Closed for Dealers & Sub-Dealers)
  const scopedInvoices = useMemo(() => {
    if (!isResellerSession) return invoices || [];
    if (!isScopeReady) return [];

    return (invoices || []).filter((inv) => {
      const portalSub = resolvePortalClientForInvoice(inv);
      const custNameLower = (inv?.customerName || '').trim().toLowerCase();
      const linkedCust =
        customerMap.get(inv?.customerId) || (custNameLower ? customerMap.get(custNameLower) : undefined);
      const inferredUsername =
        (inv as any)?.subscriber_username ||
        portalSub?.username ||
        linkedCust?.pppoeUsername ||
        '';

      return isVisibleToCurrentUser(
        {
          dealer_id: (inv as any)?.dealer_id ?? portalSub?.dealer_id ?? null,
          sub_dealer_id: (inv as any)?.sub_dealer_id ?? portalSub?.sub_dealer_id ?? null,
          created_by_id: (inv as any)?.created_by_id ?? portalSub?.created_by_id ?? null,
          subscriber_username: inferredUsername,
          username: inferredUsername,
        },
        activeUser,
        {
          childSubDealerIds: resellerScope.allowedResellerIds,
          allowedSubscriberUsernames: resellerScope.allowedSubscriberUsernames,
        }
      );
    });
  }, [
    isResellerSession,
    isScopeReady,
    invoices,
    resolvePortalClientForInvoice,
    customerMap,
    activeUser,
    resellerScope,
  ]);

  const scopedCustomers = useMemo(() => {
    if (!isResellerSession) return customers || [];
    if (!isScopeReady) return [];
    const allowedSet = resellerScope.allowedSubscriberUsernames;
    if (!allowedSet) return [];
    return (customers || []).filter((c) => {
      const uname = (c.pppoeUsername || c.name || '').trim().toLowerCase();
      return Boolean(uname && allowedSet.has(uname));
    });
  }, [isResellerSession, isScopeReady, customers, resellerScope]);

  const scopedAllowedPhones = useMemo(() => {
    const phones = new Set<string>();
    if (!isResellerSession || !isScopeReady) return phones;
    const allowedSet = resellerScope.allowedSubscriberUsernames;
    if (!allowedSet) return phones;
    portalClients.forEach((u) => {
      const uname = (u.username || '').trim().toLowerCase();
      if (uname && allowedSet.has(uname) && u.phone) {
        const digits = String(u.phone).replace(/\D/g, '');
        if (digits.length >= 7) phones.add(digits.slice(-10));
      }
    });
    return phones;
  }, [isResellerSession, isScopeReady, portalClients, resellerScope]);

  const scopedWhatsAppLogs = useMemo(() => {
    if (!isResellerSession) return whatsAppLogs || [];
    if (!isScopeReady) return [];
    const allowedSet = resellerScope.allowedSubscriberUsernames;
    if (!allowedSet) return [];
    return (whatsAppLogs || []).filter((log) => {
      const nameLower = (log.recipientName || '').trim().toLowerCase();
      if (nameLower && allowedSet.has(nameLower)) return true;
      const digits = String(log.recipientPhone || '').replace(/\D/g, '');
      if (digits.length >= 7 && scopedAllowedPhones.has(digits.slice(-10))) return true;
      return false;
    });
  }, [isResellerSession, isScopeReady, whatsAppLogs, resellerScope, scopedAllowedPhones]);

  // Available unique billing cycle months
  const availableMonths = useMemo(() => {
    const monthsSet = new Set<string>();
    monthsSet.add('October 2026');
    monthsSet.add('September 2026');
    monthsSet.add('August 2026');
    scopedInvoices.forEach((inv) => {
      if (inv.billingMonth) {
        monthsSet.add(inv.billingMonth.trim());
      }
    });
    return Array.from(monthsSet);
  }, [scopedInvoices]);

  // Helper date checking
  const isToday = (dateStr?: string) => {
    if (!dateStr) return false;
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return false;
    const now = new Date();
    return (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    );
  };

  const isThisWeek = (dateStr?: string) => {
    if (!dateStr) return false;
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return false;
    const now = new Date();
    // within 7 days
    const diffDays = Math.ceil((d.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
    return diffDays >= -1 && diffDays <= 7;
  };

  // Instant Audit Summary Calculations (Strictly Scoped for Dealers & Sub-Dealers)
  const auditSummary = useMemo(() => {
    // 1. Total Due Outstanding (unpaid + overdue)
    const dueInvoices = scopedInvoices.filter((i) => i.status === 'unpaid' || i.status === 'overdue');
    const totalDueCount = dueInvoices.length;
    const totalDueAmount = dueInvoices.reduce((sum, i) => sum + i.totalAmount, 0);

    // 2. Fees Collected Today (Payment Received Date = Today)
    const collectedTodayInvoices = scopedInvoices.filter(
      (i) => i.status === 'paid' && isToday(i.paidAt)
    );
    const feesCollectedTodayCount = collectedTodayInvoices.length;
    const feesCollectedTodayAmount = collectedTodayInvoices.reduce(
      (sum, i) => sum + i.totalAmount,
      0
    );

    // 3. Overdue / Grace Expired Defaulters Count (consistent with Expiry & Grace rules)
    const overdueInvoices = scopedInvoices.filter((i) => isStudioInvoiceOverdue(i));
    const overdueDefaultersCount = overdueInvoices.length;
    const overdueDefaultersAmount = overdueInvoices.reduce((sum, i) => sum + i.totalAmount, 0);

    // 3b. Grace Period Assigned Count
    const graceAssignedCount = scopedInvoices.filter((i) => isStudioInvoiceGraceAssigned(i)).length;

    // 4. Paid invoices total
    const paidInvoices = scopedInvoices.filter((i) => i.status === 'paid');
    const totalPaidAmount = paidInvoices.reduce((sum, i) => sum + i.totalAmount, 0);

    // 5. Total Billed
    const totalBilledAmount = scopedInvoices.reduce((sum, i) => sum + i.totalAmount, 0);

    return {
      totalDueCount,
      totalDueAmount,
      feesCollectedTodayCount,
      feesCollectedTodayAmount,
      overdueDefaultersCount,
      overdueDefaultersAmount,
      graceAssignedCount,
      totalPaidAmount,
      totalBilledAmount,
      paidCount: paidInvoices.length,
      unpaidCount: scopedInvoices.filter((i) => i.status === 'unpaid').length,
      allCount: scopedInvoices.length,
    };
  }, [scopedInvoices, isStudioInvoiceOverdue, isStudioInvoiceGraceAssigned]);

  // Unified MRR Subscribers (strictly scoped for Dealers & Sub-Dealers)
  const mrrSubscribers = useMemo(() => {
    if (isResellerSession && !isScopeReady) return [];
    const allowedSet = resellerScope.allowedSubscriberUsernames;
    if (isResellerSession && !allowedSet) return [];
    const list: BillingSubscriber[] = [];
    const seen = new Set<string>();

    (billingSubscribers || []).forEach((b) => {
      const u = (b.username || '').trim().toLowerCase();
      if (!u || seen.has(u)) return;
      if (isResellerSession && !allowedSet?.has(u)) return;
      seen.add(u);
      list.push(b);
    });

    (scopedCustomers || []).forEach((c) => {
      const u = (c.pppoeUsername || c.name || c.id).trim().toLowerCase();
      if (!u || seen.has(u)) return;
      if (isResellerSession && !allowedSet?.has(u)) return;
      seen.add(u);
      const pkg = packages?.find((p) => p.id === c.packageId || p.mikrotikProfile === c.packageId);
      const installYmd = c.installationDate ? String(c.installationDate).slice(0, 10) : null;
      const subAnchorDay = resolveInstallationAnchorDay({
        installationDate: installYmd,
        expiryDate: c.expiryDate,
        fallbackDate: getTodayPktDateKey(),
      });
      const computedNextBilling =
        (c.expiryDate ? String(c.expiryDate).slice(0, 10) : '') ||
        resolveInvoiceDueDateFromInstallation({
          installationDate: installYmd,
          expiryDate: c.expiryDate,
          referenceDate: getTodayPktDateKey(),
        });
      list.push({
        id: `bill-${u}`,
        username: c.pppoeUsername || u,
        fullName: c.name || u,
        phone: c.phone || '',
        address: c.address || '',
        areaNode: c.areaNode || 'General',
        ponPort: (c as any).ponPort || 'PON-01',
        feederLine: (c as any).feederLine || 'Feeder-North-01',
        cnic: (c as any).cnic || '',
        profile: pkg?.mikrotikProfile || 'default',
        packagePriceMonthly: pkg?.priceMonthly || 2500,
        billingDay: subAnchorDay,
        nextBillingDate: computedNextBilling,
        status: 'active',
        lastInvoiceNumber: `INV-NOV2026-${u.toUpperCase()}`,
        balanceDue: c.balanceDue || 0,
        createdAt: c.installationDate || getTodayPktDateKey(),
      });
    });

    return list;
  }, [billingSubscribers, scopedCustomers, packages, isResellerSession, isScopeReady, resellerScope]);

  const totalMRR = useMemo(() => {
    return mrrSubscribers.reduce((sum, s) => sum + (s.packagePriceMonthly || 0), 0);
  }, [mrrSubscribers]);

  const ledgerEntries = useMemo(() => {
    const raw = getStoredBillingLedger();
    if (!isResellerSession) return raw;
    if (!isScopeReady) return [];
    const allowedSet = resellerScope.allowedSubscriberUsernames;
    if (!allowedSet) return [];
    return (raw || []).filter((l) => {
      const uname = (l?.subscriberUsername || '').trim().toLowerCase();
      return Boolean(uname && allowedSet.has(uname));
    });
  }, [scopedInvoices, activeTab, isResellerSession, isScopeReady, resellerScope]);

  const filteredMrrSubscribers = useMemo(() => {
    if (!recurringSearch.trim()) return mrrSubscribers || [];
    const q = recurringSearch.toLowerCase();
    return (mrrSubscribers || []).filter(
      (s) =>
        (s?.username || '').toLowerCase().includes(q) ||
        (s?.fullName || '').toLowerCase().includes(q) ||
        (s?.phone || '').toLowerCase().includes(q) ||
        (s?.profile || '').toLowerCase().includes(q) ||
        (s?.ponPort || '').toLowerCase().includes(q)
    );
  }, [mrrSubscribers, recurringSearch]);

  const filteredLedgerEntries = useMemo(() => {
    if (!ledgerSearch.trim()) return ledgerEntries || [];
    const q = ledgerSearch.toLowerCase();
    return (ledgerEntries || []).filter(
      (l) =>
        (l?.subscriberUsername || '').toLowerCase().includes(q) ||
        (l?.subscriberName || '').toLowerCase().includes(q) ||
        (l?.referenceNumber || '').toLowerCase().includes(q) ||
        (l?.description || '').toLowerCase().includes(q)
    );
  }, [ledgerEntries, ledgerSearch]);

  // Filtered invoices according to all active criteria
  const filteredInvoices = useMemo(() => {
    return (scopedInvoices || []).filter((inv) => {
      // 1. Billing Cycle Month filter
      if (
        selectedMonth !== 'all' &&
        inv?.billingMonth &&
        (inv.billingMonth || '').trim().toLowerCase() !== (selectedMonth || '').trim().toLowerCase()
      ) {
        return false;
      }

      // 2. Status Filter
      const invStatus = (inv?.status || '').toLowerCase();
      if (filterStatus === 'unpaid' && invStatus !== 'unpaid') return false;
      if (filterStatus === 'paid' && invStatus !== 'paid') return false;
      if (filterStatus === 'overdue' && !isStudioInvoiceOverdue(inv)) return false;
      if (filterStatus === 'grace' && !isStudioInvoiceGraceAssigned(inv)) return false;

      // 3. Invoice Due Date filter
      if (dueDateFilter === 'today') {
        const todayStr = new Date().toISOString().slice(0, 10);
        if (inv?.dueDate !== todayStr) return false;
      } else if (dueDateFilter === 'this_week') {
        if (!inv?.dueDate || !isThisWeek(inv.dueDate)) return false;
      } else if (dueDateFilter === 'overdue') {
        if (!isStudioInvoiceOverdue(inv)) return false;
      }

      // 4. Payment Arrival Date Range filter
      if (paymentStartDate) {
        if (!inv?.paidAt) return false;
        const paidDatePart = inv.paidAt.slice(0, 10);
        if (paidDatePart < paymentStartDate) return false;
      }
      if (paymentEndDate) {
        if (!inv?.paidAt) return false;
        const paidDatePart = inv.paidAt.slice(0, 10);
        if (paidDatePart > paymentEndDate) return false;
      }

      // 5. Search Query (invoice number, customer name, PPPoE username, phone)
      if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase().trim();
        const custNameKey = (inv?.customerName || '').toLowerCase();
        const cust = customerMap.get(inv?.customerId) || (custNameKey ? customerMap.get(custNameKey) : undefined);
        const portalSub = resolvePortalClientForInvoice(inv);
        const pppoeUser = (cust?.pppoeUsername || portalSub?.username || '').toLowerCase();
        const matchesInv = (inv?.invoiceNumber || (inv as any)?.invoice_no || '').toLowerCase().includes(query);
        const matchesName = (inv?.customerName || (inv as any)?.subscriber_username || '').toLowerCase().includes(query);
        const matchesPhone = (inv?.customerPhone || portalSub?.phone || '').includes(query);
        const matchesPppoe = pppoeUser.includes(query);

        if (!matchesInv && !matchesName && !matchesPhone && !matchesPppoe) {
          return false;
        }
      }

      return true;
    });
  }, [
    scopedInvoices,
    selectedMonth,
    filterStatus,
    dueDateFilter,
    paymentStartDate,
    paymentEndDate,
    searchQuery,
    customerMap,
    isStudioInvoiceOverdue,
    isStudioInvoiceGraceAssigned,
    resolvePortalClientForInvoice,
  ]);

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
      const portalSub = resolvePortalClientForInvoice(inv);
      const custNameKey = (inv?.customerName || '').toLowerCase();
      const cust = customerMap.get(inv?.customerId) || (custNameKey ? customerMap.get(custNameKey) : undefined);
      return {
        invoiceNo: String(inv?.invoiceNumber || (inv as any)?.invoice_no || ''),
        subscriber: String(inv?.customerName || cust?.pppoeUsername || portalSub?.username || ''),
        agent: String((inv as any)?.assigned_agent_name || (inv as any)?.agentName || ''),
        dueDate: inv?.dueDate || (inv as any)?.due_date,
        amount: Number(inv?.totalAmount ?? (inv as any)?.amount ?? 0),
        status: String(inv?.status || 'unpaid').toUpperCase(),
        isOverdue: isStudioInvoiceOverdue(inv),
      };
    });
  }, [filteredInvoices, sortField, sortDirection, customerMap, isStudioInvoiceOverdue, resolvePortalClientForInvoice]);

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

  // Formatter helpers
  const formatDateTimeDisplay = (isoString?: string) => {
    if (!isoString) return '-';
    try {
      const d = new Date(isoString);
      if (isNaN(d.getTime())) return isoString;
      return d.toLocaleDateString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      });
    } catch {
      return isoString;
    }
  };

  const formatDateDisplay = (dateString?: string) => {
    if (!dateString) return '-';
    try {
      const d = new Date(dateString);
      if (isNaN(d.getTime())) return dateString;
      return d.toLocaleDateString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });
    } catch {
      return dateString;
    }
  };

  // Payment method badge renderer
  const renderPaymentMethodBadge = (method?: PaymentMethod | string) => {
    if (!method) {
      return <span className="text-slate-500 font-mono text-[11px]">-</span>;
    }

    const clean = method.toLowerCase();
    if (clean === 'agent_cash' || clean === 'cash') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-950 text-emerald-300 border border-emerald-800">
          <DollarSign className="w-3 h-3 text-emerald-400" />
          <span>Cash</span>
        </span>
      );
    }
    if (clean === 'easypaisa') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-900/60 text-emerald-200 border border-emerald-700">
          <Smartphone className="w-3 h-3 text-emerald-400" />
          <span>EasyPaisa</span>
        </span>
      );
    }
    if (clean === 'jazzcash') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-rose-950 text-rose-300 border border-rose-800">
          <Smartphone className="w-3 h-3 text-rose-400" />
          <span>JazzCash</span>
        </span>
      );
    }
    if (clean === 'bank_transfer') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-indigo-950 text-indigo-300 border border-indigo-800">
          <Building className="w-3 h-3 text-indigo-400" />
          <span>Bank Transfer</span>
        </span>
      );
    }
    if (clean === 'online_gateway') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-cyan-950 text-cyan-300 border border-cyan-800">
          <CreditCard className="w-3 h-3 text-cyan-400" />
          <span>Online Gateway</span>
        </span>
      );
    }

    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-800 text-slate-300 border border-slate-700">
        <span>{method}</span>
      </span>
    );
  };

  // Quick Action Handlers
  const handleOpenMarkPaid = (inv: Invoice) => {
    if (!perms.collect_fee) return;
    setRecordModalInvoice(inv);
    setIsRecordPaymentOpen(true);
  };

  const handlePaymentRecorded = (
    invoice: Invoice,
    details: {
      paidAt: string;
      amount: number;
      paymentMethod: PaymentMethod | string;
      collectorName: string;
      reference?: string;
      sendWhatsAppReceipt?: boolean;
    }
  ) => {
    if (!perms.collect_fee) return;
    const rcptNumber = `RCPT-${invoice.invoiceNumber.replace('INV-', '')}-${Date.now().toString().slice(-4)}`;

    const custNameKey = (invoice?.customerName || '').toLowerCase();
    const linkedCust = customerMap.get(invoice?.customerId) || (custNameKey ? customerMap.get(custNameKey) : undefined);
    const portalSub = resolvePortalClientForInvoice(invoice);
    const targetUsername =
      linkedCust?.pppoeUsername ||
      portalSub?.username ||
      (invoice?.customerName && !invoice.customerName.includes(' ') ? invoice.customerName : '');
    const cleanPaidYmd = toPktDateKey(details.paidAt) || getTodayPktDateKey();
    const installAnchorDay = resolveInstallationAnchorDay({
      installationDate: portalSub?.installation_date || linkedCust?.installationDate,
      billingAnchorDay: portalSub?.billing_anchor_day,
      createdAt: portalSub?.created_at,
      expiryDate: portalSub?.expiry_date || (portalSub as any)?.next_billing_date || linkedCust?.expiryDate,
      fallbackDate: invoice.dueDate || cleanPaidYmd,
    });
    const expectedPaidExact = computeExactCalendarMonthRechargeExpiry({
      invoiceDueDateRaw: invoice.dueDate || null,
      currentExpiryRaw: portalSub?.expiry_date || (portalSub as any)?.next_billing_date || linkedCust?.expiryDate || null,
      referenceDate: cleanPaidYmd,
      installationDate: portalSub?.installation_date || linkedCust?.installationDate || null,
      anchorDay: installAnchorDay,
      months: 1,
    });

    updateInvoice(invoice.id, {
      status: 'paid',
      paidAt: details.paidAt,
      dueDate: expectedPaidExact.expiryYmd,
      totalAmount: details.amount,
      paymentMethod: details.paymentMethod,
      agentName: details.collectorName,
      receiptNumber: rcptNumber,
      shiftedToNextMonth: false,
      whatsappNoticeSent: Boolean(details.sendWhatsAppReceipt),
      whatsappNoticeTimestamp: details.sendWhatsAppReceipt ? new Date().toISOString() : undefined,
    });

    if (details.sendWhatsAppReceipt) {
      whatsappBusinessService
        .sendAutomatedPaymentReceipt({
          customerName: invoice?.customerName || 'Subscriber',
          customerPhone: invoice?.customerPhone || linkedCust?.phone || portalSub?.phone || '+92 300 0000000',
          invoiceNumber: invoice.invoiceNumber,
          receiptNumber: rcptNumber,
          amountPaid: details.amount,
          paymentMethod: String(details.paymentMethod),
          paidDate: details.paidAt,
          planName: invoice.packageName,
          pppoeUsername: targetUsername || undefined,
          collectorName: details.collectorName,
          currencySymbol,
        })
        .catch((err) => console.warn('WhatsApp Business payment receipt dispatch error:', err));
    }

    // Direct Supabase PostgreSQL update + auto-restore subscriber & clear shifted flag
    const rawPreExp =
      portalSub?.expiry_date || (portalSub as any)?.next_billing_date || linkedCust?.expiryDate || null;
    const prePaidExpirySnap =
      rawPreExp && /^\d{4}-\d{2}-\d{2}/.test(String(rawPreExp).trim())
        ? String(rawPreExp).trim().slice(0, 10)
        : null;
    const prePaidStatusSnap = portalSub
      ? String(
          portalSub.account_status ||
            (portalSub.is_suspended || portalSub.billing_status === 'SUSPENDED_EXPIRED'
              ? 'EXPIRED'
              : 'ACTIVE')
        )
          .trim()
          .toUpperCase()
      : null;

    try {
      void safeUpdateInvoiceInSupabase(
        { id: invoice.id, invoiceNo: invoice.invoiceNumber },
        {
          status: 'PAID',
          paid_amount: details.amount,
          payment_date: cleanPaidYmd,
          paid_at: details.paidAt || new Date().toISOString(),
          due_date: expectedPaidExact.expiryYmd,
          next_due_date: expectedPaidExact.expiryYmd,
          ...(prePaidExpirySnap ? { previous_expiry_date: prePaidExpirySnap } : {}),
          ...(prePaidStatusSnap ? { previous_status: prePaidStatusSnap } : {}),
          cycle_day: expectedPaidExact.billingDay,
          payment_method: String(details.paymentMethod || 'CASH').toUpperCase(),
          shifted_to_next_month: false,
        }
      ).then(() => {
        if (targetUsername) {
          void restoreSubscriberOnInvoicePaid(targetUsername, {
            triggeredBy: 'ADMIN',
            invoiceNo: invoice.invoiceNumber,
            invoiceDueDate: invoice.dueDate || null,
            paymentDate: cleanPaidYmd,
            paymentMethod: String(details.paymentMethod || 'CASH'),
            amountPaid: details.amount,
            notes: `NOC Studio payment recorded for Invoice #${invoice.invoiceNumber}`,
          }).then((restoreRes) => {
            if (
              (restoreRes?.newExpiryIso && restoreRes.newExpiryIso !== expectedPaidExact.expiryYmd) ||
              (restoreRes?.previousExpiryDate && restoreRes.previousExpiryDate !== prePaidExpirySnap)
            ) {
              if (restoreRes?.newExpiryIso) {
                updateInvoice(invoice.id, { dueDate: restoreRes.newExpiryIso });
              }
              void safeUpdateInvoiceInSupabase(
                { id: invoice.id, invoiceNo: invoice.invoiceNumber },
                {
                  ...(restoreRes?.newExpiryIso
                    ? {
                        due_date: restoreRes.newExpiryIso,
                        next_due_date: restoreRes.newExpiryIso,
                        cycle_day: installAnchorDay || expectedPaidExact.billingDay,
                      }
                    : {}),
                  ...(restoreRes?.previousExpiryDate
                    ? { previous_expiry_date: restoreRes.previousExpiryDate }
                    : {}),
                  ...(restoreRes?.previousStatus
                    ? { previous_status: restoreRes.previousStatus }
                    : {}),
                }
              );
            }
            void fetchPortalClients();
          });
        } else {
          void fetchPortalClients();
        }
      });

      // If collector is an agent, credit cash_in_hand in portal_users
      if (details.collectorName) {
        const shortCollector = details.collectorName.split(' ')[0].toLowerCase();
        supabase
          .from('portal_users')
          .select('id, cash_in_hand')
          .or(`username.ilike.%${shortCollector}%,full_name.ilike.%${shortCollector}%`)
          .maybeSingle()
          .then(({ data: agentRow }) => {
            if (agentRow) {
              const currentCash = Number(agentRow.cash_in_hand) || 0;
              supabase
                .from('portal_users')
                .update({ cash_in_hand: currentCash + details.amount })
                .eq('id', agentRow.id);
            }
          });
      }
    } catch (e) {
      console.warn('Supabase handlePaymentRecorded notice:', e);
    }

    setIsRecordPaymentOpen(false);
    setRecordModalInvoice(null);
  };

  // Shift Bill to Next Month handler (advances due date + subscriber cycle +1 calendar month & exempts from expiry)
  const handleShiftInvoiceNextMonth = async (inv: Invoice) => {
    const custNameKey = (inv?.customerName || '').trim().toLowerCase();
    const linkedCust = customerMap.get(inv?.customerId) || (custNameKey ? customerMap.get(custNameKey) : undefined);
    const portalSub = resolvePortalClientForInvoice(inv);
    const uname = (
      linkedCust?.pppoeUsername ||
      portalSub?.username ||
      inv.customerName ||
      inv.customerId ||
      ''
    )
      .trim()
      .toLowerCase();

    if (!perms.grace_and_shift) return;
    if (!uname) return;

    setShiftingInvoiceId(inv.id);
    setStudioNotice(null);
    try {
      const dueDay = resolveInstallationAnchorDay({
        installationDate: portalSub?.installation_date || linkedCust?.installationDate,
        billingAnchorDay: portalSub?.billing_anchor_day,
        createdAt: portalSub?.created_at,
        expiryDate: portalSub?.expiry_date || (portalSub as any)?.next_billing_date,
        fallbackDate: inv.dueDate || getTodayPktDateKey(),
      });
      const targetInvoiceRow: SupabaseInvoice = {
        id: inv.id,
        invoice_no: inv.invoiceNumber,
        subscriber_id: portalSub?.id || null,
        subscriber_username: uname,
        amount: inv.totalAmount,
        paid_amount: 0,
        status: inv.status === 'overdue' ? 'OVERDUE' : 'DUE',
        due_date: inv.dueDate || getTodayPktDateKey(),
        cycle_day: dueDay,
        shifted_to_next_month: Boolean(inv.shiftedToNextMonth),
      };

      const res = await shiftBillToNextMonth({
        username: uname,
        subscriberId: portalSub?.id || null,
        targetInvoice: targetInvoiceRow,
      });

      updateInvoice(inv.id, {
        dueDate: res.nextDueDate,
        status: 'unpaid',
        shiftedToNextMonth: true,
      });

      await fetchPortalClients();
      setStudioNotice({
        type: 'success',
        text: `Shifted @${uname} (#${inv.invoiceNumber}) to ${res.nextDueDate} (+1 calendar month). Exempt from expiry pool${
          res.restoredMikrotik ? ` & restored MikroTik "${res.appliedProfile}"` : ''
        }.`,
      });
    } catch (err: any) {
      setStudioNotice({
        type: 'error',
        text: err?.message || `Failed to shift invoice #${inv.invoiceNumber} to next month.`,
      });
    } finally {
      setShiftingInvoiceId(null);
    }
  };

  // Revert action (Admin only)
  const handleOpenRevert = (inv: Invoice) => {
    setInvoiceToRevert(inv);
    setIsRevertModalOpen(true);
  };

  const handleConfirmRevert = async () => {
    if (!invoiceToRevert) return;
    const targetInv = invoiceToRevert;
    const custNameKey = (targetInv?.customerName || '').toLowerCase();
    const linkedCust =
      customerMap.get(targetInv?.customerId) || (custNameKey ? customerMap.get(custNameKey) : undefined);
    const portalSub = resolvePortalClientForInvoice(targetInv);
    const targetUsername = (
      linkedCust?.pppoeUsername ||
      portalSub?.username ||
      (targetInv?.customerName && !targetInv.customerName.includes(' ') ? targetInv.customerName : '')
    )
      .trim()
      .toLowerCase();

    // Determine whether to set to overdue or unpaid based on restored/current due date
    const todayYmd = getTodayPktDateKey();
    let rollback: RollbackSummary | undefined;

    try {
      const { data: sbInv } = await supabase
        .from('invoices')
        .select('*')
        .or(`id.eq.${targetInv.id},invoice_no.eq.${targetInv.invoiceNumber}`)
        .limit(1)
        .maybeSingle();

      if (sbInv?.id) {
        const dueYmd = (sbInv.previous_expiry_date || sbInv.due_date || targetInv.dueDate || todayYmd).slice(0, 10);
        const safeDueYmd = /^\d{4}-\d{2}-\d{2}$/.test(dueYmd) ? dueYmd : todayYmd;
        const isPastDue = Boolean(safeDueYmd < todayYmd);
        const res = await updateInvoiceApi(String(sbInv.id), {
          amount: Number(sbInv.amount ?? targetInv.totalAmount ?? 0),
          due_date: safeDueYmd,
          status: isPastDue ? 'OVERDUE' : 'DUE',
          paid_amount: 0,
          payment_date: null,
          paid_at: null,
          previous_expiry_date: null,
          previous_status: null,
          next_due_date: null,
          shifted_to_next_month: false,
        });
        rollback = res.rollback;
      } else if (targetUsername) {
        rollback = await rollbackSubscriberValidityOnInvoiceRevertOrDelete({
          invoice: {
            id: targetInv.id,
            invoice_no: targetInv.invoiceNumber,
            subscriber_username: targetUsername,
            status: 'PAID',
            due_date: targetInv.dueDate,
          },
          mode: 'revert',
          deleteLinkedPayments: true,
        });
      }
    } catch (err: any) {
      setStudioNotice({
        type: 'error',
        text: err?.message || `Failed to revert invoice #${targetInv.invoiceNumber}.`,
      });
    }

    const effectiveDueYmd = (rollback?.restoredExpiryYmd || targetInv.dueDate || '').slice(0, 10);
    const isPastDue = Boolean(effectiveDueYmd && effectiveDueYmd < todayYmd);
    const newStatus: InvoiceStatus = isPastDue ? 'overdue' : 'unpaid';

    updateInvoice(targetInv.id, {
      status: newStatus,
      ...(rollback?.restoredExpiryYmd ? { dueDate: rollback.restoredExpiryYmd } : {}),
      paidAt: undefined,
      paymentMethod: undefined,
      receiptNumber: undefined,
    });

    if (rollback?.rolledBack) {
      setStudioNotice({
        type: 'success',
        text: rollback.restoredExpiryYmd
          ? `Invoice #${targetInv.invoiceNumber} reverted to DUE & subscriber validity rolled back to ${rollback.restoredExpiryYmd}.`
          : `Invoice #${targetInv.invoiceNumber} reverted to DUE & subscriber status rolled back to ${rollback.restoredStatus || 'EXPIRED'}.`,
      });
      void fetchPortalClients();
    } else {
      setStudioNotice({
        type: 'success',
        text: `Invoice #${targetInv.invoiceNumber} reverted to ${newStatus.toUpperCase()}.`,
      });
    }

    setIsRevertModalOpen(false);
    setInvoiceToRevert(null);
  };

  // Receipt modal handler
  const handleViewReceipt = (inv: Invoice) => {
    if (onOpenReceiptModal) {
      onOpenReceiptModal(inv);
    } else {
      setReceiptModalInvoice(inv);
      setIsReceiptModalOpen(true);
    }
  };

  // CRON simulations
  const handleRunBilling = async () => {
    setIsCronRunning(true);
    await runMonthlyBillingCron();
    setTimeout(() => setIsCronRunning(false), 600);
  };

  const handleRunOverdue = async () => {
    setIsCronRunning(true);
    await runOverdueScanCron();
    setTimeout(() => setIsCronRunning(false), 600);
  };

  // Add Expense handler
  const handleCreateExpense = (e: React.FormEvent) => {
    e.preventDefault();
    if (!perms.expenses_ledger) return;
    if (!newExpTitle || !newExpAmount) return;

    addExpense({
      title: newExpTitle,
      amount: parseFloat(newExpAmount),
      category: newExpCategory,
      date: new Date().toISOString().split('T')[0],
      paidTo: newExpPaidTo || 'Vendor Escrow',
      paymentMode: 'bank_transfer',
      receiptReference: `EXP-REF-${Date.now().toString().slice(-5)}`,
    });

    setNewExpTitle('');
    setNewExpAmount('');
    setShowAddExpenseModal(false);
  };

  return (
    <div className="space-y-6">
      {studioNotice && (
        <div
          className={`flex items-center justify-between gap-3 px-4 py-3 rounded-xl border text-xs font-medium ${
            studioNotice.type === 'success'
              ? 'bg-emerald-950/60 border-emerald-700 text-emerald-200'
              : 'bg-rose-950/60 border-rose-700 text-rose-200'
          }`}
        >
          <span>{studioNotice.text}</span>
          <button
            type="button"
            onClick={() => setStudioNotice(null)}
            className="text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 4 INSTANT AUDIT SUMMARY TILES */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Tile 1: Total Due Outstanding */}
        <div className="bg-slate-900 border border-slate-800 hover:border-amber-700/50 p-4 rounded-xl shadow-lg relative overflow-hidden transition group">
          <div className="absolute top-0 right-0 w-24 h-24 bg-amber-500/5 rounded-full blur-2xl pointer-events-none" />
          <div className="flex items-center justify-between">
            <span className="text-slate-400 text-xs font-mono uppercase tracking-wider flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-amber-400" />
              <span>Total Due Outstanding</span>
            </span>
            <span className="px-2 py-0.5 rounded-full bg-amber-950 text-amber-300 border border-amber-800 text-[10px] font-bold font-mono">
              {auditSummary.totalDueCount} Invoices
            </span>
          </div>
          <div className="mt-2 text-2xl font-bold font-mono text-amber-400 tracking-tight">
            {formatCurrency(auditSummary.totalDueAmount)}
          </div>
          <div className="mt-2 flex items-center justify-between text-[11px] text-slate-400 border-t border-slate-800/80 pt-2 font-sans">
            <span>
              {auditSummary.unpaidCount} regular due &bull; {auditSummary.overdueDefaultersCount} overdue
            </span>
            <button
              onClick={() => {
                setFilterStatus('unpaid');
                setDueDateFilter('all');
              }}
              className="text-amber-400 hover:text-amber-300 font-semibold font-mono text-[10px] flex items-center gap-0.5"
            >
              Filter Dues &rarr;
            </button>
          </div>
        </div>

        {/* Tile 2: Fees Collected Today */}
        <div className="bg-slate-900 border border-slate-800 hover:border-emerald-700/50 p-4 rounded-xl shadow-lg relative overflow-hidden transition group">
          <div className="absolute top-0 right-0 w-24 h-24 bg-emerald-500/5 rounded-full blur-2xl pointer-events-none" />
          <div className="flex items-center justify-between">
            <span className="text-slate-400 text-xs font-mono uppercase tracking-wider flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
              <span>Fees Collected Today</span>
            </span>
            <span className="px-2 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-800 text-[10px] font-bold font-mono flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              {auditSummary.feesCollectedTodayCount} Today
            </span>
          </div>
          <div className="mt-2 text-2xl font-bold font-mono text-emerald-400 tracking-tight">
            {formatCurrency(auditSummary.feesCollectedTodayAmount)}
          </div>
          <div className="mt-2 flex items-center justify-between text-[11px] text-slate-400 border-t border-slate-800/80 pt-2 font-sans">
            <span>Verified arrival date: {formatDateDisplay(new Date().toISOString())}</span>
            <button
              onClick={() => {
                setFilterStatus('paid');
                const todayStr = new Date().toISOString().slice(0, 10);
                setPaymentStartDate(todayStr);
                setPaymentEndDate(todayStr);
              }}
              className="text-emerald-400 hover:text-emerald-300 font-semibold font-mono text-[10px] flex items-center gap-0.5"
            >
              View Today &rarr;
            </button>
          </div>
        </div>

        {/* Tile 3: Overdue Defaulters Count */}
        <div className="bg-slate-900 border border-slate-800 hover:border-rose-700/50 p-4 rounded-xl shadow-lg relative overflow-hidden transition group">
          <div className="absolute top-0 right-0 w-24 h-24 bg-rose-500/5 rounded-full blur-2xl pointer-events-none" />
          <div className="flex items-center justify-between">
            <span className="text-slate-400 text-xs font-mono uppercase tracking-wider flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 text-rose-400" />
              <span>Overdue Defaulters</span>
            </span>
            <span className="px-2 py-0.5 rounded-full bg-rose-950 text-rose-300 border border-rose-800 text-[10px] font-bold font-mono">
              {auditSummary.overdueDefaultersCount} Accounts
            </span>
          </div>
          <div className="mt-2 text-2xl font-bold font-mono text-rose-400 tracking-tight">
            {formatCurrency(auditSummary.overdueDefaultersAmount)}
          </div>
          <div className="mt-2 flex items-center justify-between text-[11px] text-slate-400 border-t border-slate-800/80 pt-2 font-sans">
            <span>Walled garden isolation candidate</span>
            <button
              onClick={() => {
                setFilterStatus('overdue');
                setDueDateFilter('overdue');
              }}
              className="text-rose-400 hover:text-rose-300 font-semibold font-mono text-[10px] flex items-center gap-0.5"
            >
              Isolate &rarr;
            </button>
          </div>
        </div>

        {/* Tile 4: Total Period Revenue & Recovery Rate */}
        <div className="bg-slate-900 border border-slate-800 hover:border-cyan-700/50 p-4 rounded-xl shadow-lg relative overflow-hidden transition group">
          <div className="absolute top-0 right-0 w-24 h-24 bg-cyan-500/5 rounded-full blur-2xl pointer-events-none" />
          <div className="flex items-center justify-between">
            <span className="text-slate-400 text-xs font-mono uppercase tracking-wider flex items-center gap-1.5">
              <TrendingUp className="w-3.5 h-3.5 text-cyan-400" />
              <span>Cleared Revenue</span>
            </span>
            <span className="px-2 py-0.5 rounded-full bg-cyan-950 text-cyan-300 border border-cyan-800 text-[10px] font-bold font-mono">
              {auditSummary.paidCount} / {auditSummary.allCount} Paid
            </span>
          </div>
          <div className="mt-2 text-2xl font-bold font-mono text-white tracking-tight">
            {formatCurrency(auditSummary.totalPaidAmount)}
          </div>
          <div className="mt-2 flex items-center justify-between text-[11px] text-slate-400 border-t border-slate-800/80 pt-2 font-sans">
            <span>
              Recovery Rate:{' '}
              <strong className="text-emerald-400 font-mono">
                {Math.round((auditSummary.totalPaidAmount / (auditSummary.totalBilledAmount || 1)) * 100)}%
              </strong>
            </span>
            <button
              onClick={() => {
                setFilterStatus('paid');
                setPaymentStartDate('');
                setPaymentEndDate('');
              }}
              className="text-cyan-400 hover:text-cyan-300 font-semibold font-mono text-[10px] flex items-center gap-0.5"
            >
              All Paid &rarr;
            </button>
          </div>
        </div>
      </div>

      {/* SUB-TABS NAVIGATION & ACTIONS */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-slate-900 border border-slate-800 p-2.5 rounded-xl shadow-md">
        <div className="flex items-center gap-1.5 w-full sm:w-auto overflow-x-auto pb-1 sm:pb-0">
          <button
            onClick={() => setActiveTab('invoices')}
            className={`px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 transition cursor-pointer shrink-0 border ${
              activeTab === 'invoices'
                ? 'bg-sky-600 text-white border-sky-600 font-bold shadow-sm dark:bg-sky-500/20 dark:text-sky-300 dark:border-sky-400/60 dark:shadow-[0_0_15px_rgba(56,189,248,0.18)]'
                : 'text-slate-700 hover:text-slate-900 hover:bg-slate-100 border-transparent dark:text-slate-300 dark:hover:text-white dark:hover:bg-slate-800'
            }`}
          >
            <CreditCard className="w-4 h-4" />
            <span>Billing Invoices</span>
            <span
              className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                activeTab === 'invoices' ? 'bg-white/20 text-white dark:bg-sky-500/30 dark:text-sky-200' : 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              {scopedInvoices.length}
            </span>
          </button>

          <button
            onClick={() => setActiveTab('recurring')}
            className={`px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 transition cursor-pointer shrink-0 border ${
              activeTab === 'recurring'
                ? 'bg-sky-600 text-white border-sky-600 font-bold shadow-sm dark:bg-sky-500/20 dark:text-sky-300 dark:border-sky-400/60 dark:shadow-[0_0_15px_rgba(56,189,248,0.18)]'
                : 'text-slate-700 hover:text-slate-900 hover:bg-slate-100 border-transparent dark:text-slate-300 dark:hover:text-white dark:hover:bg-slate-800'
            }`}
          >
            <TrendingUp className="w-4 h-4" />
            <span>Recurring MRR Subscribers</span>
            <span
              className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                activeTab === 'recurring' ? 'bg-white/20 text-white dark:bg-sky-500/30 dark:text-sky-200' : 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              {mrrSubscribers.length}
            </span>
          </button>

          <button
            onClick={() => setActiveTab('ledger')}
            className={`px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 transition cursor-pointer shrink-0 border ${
              activeTab === 'ledger'
                ? 'bg-sky-600 text-white border-sky-600 font-bold shadow-sm dark:bg-sky-500/20 dark:text-sky-300 dark:border-sky-400/60 dark:shadow-[0_0_15px_rgba(56,189,248,0.18)]'
                : 'text-slate-700 hover:text-slate-900 hover:bg-slate-100 border-transparent dark:text-slate-300 dark:hover:text-white dark:hover:bg-slate-800'
            }`}
          >
            <Layers className="w-4 h-4" />
            <span>Ledger History</span>
            <span
              className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                activeTab === 'ledger' ? 'bg-white/20 text-white dark:bg-sky-500/30 dark:text-sky-200' : 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              {ledgerEntries.length}
            </span>
          </button>

          {!isResellerSession && (
            <button
              onClick={() => setActiveTab('agents')}
              className={`px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 transition cursor-pointer shrink-0 border ${
                activeTab === 'agents'
                  ? 'bg-sky-600 text-white border-sky-600 font-bold shadow-sm dark:bg-sky-500/20 dark:text-sky-300 dark:border-sky-400/60 dark:shadow-[0_0_15px_rgba(56,189,248,0.18)]'
                  : 'text-slate-700 hover:text-slate-900 hover:bg-slate-100 border-transparent dark:text-slate-300 dark:hover:text-white dark:hover:bg-slate-800'
              }`}
            >
              <Users className="w-4 h-4" />
              <span>Field Agents &amp; Cash Recovery</span>
              <span
                className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                  activeTab === 'agents' ? 'bg-white/20 text-white dark:bg-sky-500/30 dark:text-sky-200' : 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {agents.length}
              </span>
            </button>
          )}

          {!isResellerSession && perms.expenses_ledger && (
            <button
              onClick={() => setActiveTab('expenses')}
              className={`px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 transition cursor-pointer shrink-0 border ${
                activeTab === 'expenses'
                  ? 'bg-sky-600 text-white border-sky-600 font-bold shadow-sm dark:bg-sky-500/20 dark:text-sky-300 dark:border-sky-400/60 dark:shadow-[0_0_15px_rgba(56,189,248,0.18)]'
                  : 'text-slate-700 hover:text-slate-900 hover:bg-slate-100 border-transparent dark:text-slate-300 dark:hover:text-white dark:hover:bg-slate-800'
              }`}
            >
              <Briefcase className="w-4 h-4" />
              <span>ISP Expenses</span>
              <span
                className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                  activeTab === 'expenses' ? 'bg-white/20 text-white dark:bg-sky-500/30 dark:text-sky-200' : 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {expenses.length}
              </span>
            </button>
          )}

          <button
            onClick={() => setActiveTab('whatsapp')}
            className={`px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 transition cursor-pointer shrink-0 border ${
              activeTab === 'whatsapp'
                ? 'bg-sky-600 text-white border-sky-600 font-bold shadow-sm dark:bg-sky-500/20 dark:text-sky-300 dark:border-sky-400/60 dark:shadow-[0_0_15px_rgba(56,189,248,0.18)]'
                : 'text-slate-700 hover:text-slate-900 hover:bg-slate-100 border-transparent dark:text-slate-300 dark:hover:text-white dark:hover:bg-slate-800'
            }`}
          >
            <Send className="w-4 h-4" />
            <span>WhatsApp Billing Dispatch</span>
            <span
              className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                activeTab === 'whatsapp' ? 'bg-white/20 text-white dark:bg-sky-500/30 dark:text-sky-200' : 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              {scopedWhatsAppLogs.length}
            </span>
          </button>
        </div>

        {/* Global CRON Simulations (Admin / Master ISP Staff Only) */}
        <div className="flex items-center gap-2 ml-auto">
          {!isResellerSession && (
            <>
              <button
                onClick={handleRunBilling}
                disabled={isCronRunning}
                className="flex items-center gap-1.5 bg-indigo-950 hover:bg-indigo-900 text-indigo-300 border border-indigo-800 text-xs font-semibold px-3 py-1.5 rounded-lg transition disabled:opacity-50"
                title="Trigger automated 1st-of-month invoice generation for all active subscribers"
              >
                <RotateCw className={`w-3.5 h-3.5 ${isCronRunning ? 'animate-spin' : ''}`} />
                <span className="hidden md:inline">Run Invoicing CRON</span>
              </button>

              <button
                onClick={handleRunOverdue}
                disabled={isCronRunning}
                className="flex items-center gap-1.5 bg-amber-950 hover:bg-amber-900 text-amber-300 border border-amber-800 text-xs font-semibold px-3 py-1.5 rounded-lg transition disabled:opacity-50"
                title="Scan past due invoices and switch subscribers to walled-garden pool"
              >
                <Clock className="w-3.5 h-3.5" />
                <span className="hidden md:inline">Overdue Scan</span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => setIsGenerateInvoiceOpen(true)}
            className="bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold text-xs px-3.5 py-1.5 rounded-lg transition flex items-center gap-1.5 shadow-md shadow-emerald-950/40 active:scale-95 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>+ Generate Invoice</span>
          </button>
        </div>
      </div>

      {/* TAB 1: INVOICES LEDGER WITH DYNAMIC FILTERS & REVENUE TREND */}
      {activeTab === 'invoices' && (
        <div className="space-y-5">
          {/* 30-Day Revenue Trend Analysis (Collected vs. Projected Fees) */}
          <RevenueTrendChart
            invoices={scopedInvoices}
            customers={scopedCustomers}
            isIsolatedReseller={isResellerSession}
          />

          {/* TOP FILTER TOOLBAR */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 shadow-lg space-y-4">
            {/* ROW 1: Status Filter Pills & Month Selector */}
            <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4">
              {/* STATUS FILTER PILLS */}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-bold text-slate-400 uppercase tracking-wider font-mono mr-1">
                  Status:
                </span>

                {/* 1. All Invoices */}
                <button
                  type="button"
                  onClick={() => setFilterStatus('all')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition flex items-center gap-2 cursor-pointer ${
                    filterStatus === 'all'
                      ? 'bg-slate-200 text-slate-950 shadow-md font-bold'
                      : 'bg-slate-950 text-slate-400 hover:text-white border border-slate-800'
                  }`}
                >
                  <span>All Invoices</span>
                  <span
                    className={`px-1.5 py-0.2 rounded font-mono text-[10px] font-bold ${
                      filterStatus === 'all' ? 'bg-slate-400 text-slate-900' : 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    {auditSummary.allCount}
                  </span>
                </button>

                {/* 2. Due / Unpaid (Amber/Yellow badge) */}
                <button
                  type="button"
                  onClick={() => setFilterStatus('unpaid')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition flex items-center gap-2 cursor-pointer ${
                    filterStatus === 'unpaid'
                      ? 'bg-amber-500 text-slate-950 shadow-md font-bold ring-2 ring-amber-400/50'
                      : 'bg-amber-950/50 text-amber-300 hover:bg-amber-900/60 border border-amber-800/80'
                  }`}
                >
                  <Clock className="w-3.5 h-3.5" />
                  <span>Due / Unpaid</span>
                  <span
                    className={`px-1.5 py-0.2 rounded font-mono text-[10px] font-bold ${
                      filterStatus === 'unpaid' ? 'bg-amber-700 text-amber-100' : 'bg-amber-900 text-amber-200'
                    }`}
                  >
                    {auditSummary.unpaidCount}
                  </span>
                </button>

                {/* 3. Paid / Cleared (Green badge) */}
                <button
                  type="button"
                  onClick={() => setFilterStatus('paid')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition flex items-center gap-2 cursor-pointer ${
                    filterStatus === 'paid'
                      ? 'bg-emerald-500 text-slate-950 shadow-md font-bold ring-2 ring-emerald-400/50'
                      : 'bg-emerald-950/50 text-emerald-300 hover:bg-emerald-900/60 border border-emerald-800/80'
                  }`}
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Paid / Cleared</span>
                  <span
                    className={`px-1.5 py-0.2 rounded font-mono text-[10px] font-bold ${
                      filterStatus === 'paid' ? 'bg-emerald-700 text-emerald-100' : 'bg-emerald-900 text-emerald-200'
                    }`}
                  >
                    {auditSummary.paidCount}
                  </span>
                </button>

                {/* 4. Overdue / Grace Expired (Red badge) */}
                <button
                  type="button"
                  onClick={() => setFilterStatus('overdue')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition flex items-center gap-2 cursor-pointer ${
                    filterStatus === 'overdue'
                      ? 'bg-rose-500 text-slate-950 shadow-md font-bold ring-2 ring-rose-400/50'
                      : 'bg-rose-950/50 text-rose-300 hover:bg-rose-900/60 border border-rose-800/80'
                  }`}
                >
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>Overdue / Grace Expired</span>
                  <span
                    className={`px-1.5 py-0.2 rounded font-mono text-[10px] font-bold ${
                      filterStatus === 'overdue' ? 'bg-rose-700 text-rose-100' : 'bg-rose-900 text-rose-200'
                    }`}
                  >
                    {auditSummary.overdueDefaultersCount}
                  </span>
                </button>

                {/* 5. Grace Period Assigned (Indigo/Amber badge) */}
                <button
                  type="button"
                  onClick={() => setFilterStatus('grace')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition flex items-center gap-2 cursor-pointer ${
                    filterStatus === 'grace'
                      ? 'bg-indigo-500 text-white shadow-md font-bold ring-2 ring-indigo-400/50'
                      : 'bg-indigo-950/50 text-indigo-300 hover:bg-indigo-900/60 border border-indigo-800/80'
                  }`}
                >
                  <Timer className="w-3.5 h-3.5" />
                  <span>Grace Period Assigned</span>
                  <span
                    className={`px-1.5 py-0.2 rounded font-mono text-[10px] font-bold ${
                      filterStatus === 'grace' ? 'bg-indigo-700 text-indigo-100' : 'bg-indigo-900 text-indigo-200'
                    }`}
                  >
                    {auditSummary.graceAssignedCount}
                  </span>
                </button>
              </div>

              {/* BILLING CYCLE MONTH SELECTOR */}
              <div className="flex items-center gap-2 w-full lg:w-auto">
                <span className="text-xs font-bold text-slate-400 font-mono uppercase tracking-wider whitespace-nowrap">
                  Billing Cycle:
                </span>
                <select
                  value={selectedMonth}
                  onChange={(e) => setSelectedMonth(e.target.value)}
                  className="bg-slate-950 border border-slate-700 text-slate-200 text-xs px-3 py-1.5 rounded-lg focus:outline-none focus:border-cyan-500 font-mono w-full sm:w-auto cursor-pointer"
                >
                  <option value="all">All Billing Cycles</option>
                  {availableMonths.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* ROW 2: DATE FILTERS & SEARCH TOOLBAR */}
            <div className="pt-3 border-t border-slate-800 flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-3 text-xs">
              {/* Left: Date Filters Group */}
              <div className="flex flex-wrap items-center gap-3">
                {/* INVOICE DUE DATE FILTER */}
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-400 font-mono text-[11px] whitespace-nowrap">Due Date:</span>
                  <select
                    value={dueDateFilter}
                    onChange={(e) => setDueDateFilter(e.target.value as any)}
                    className="bg-slate-950 border border-slate-700 text-slate-300 text-xs px-2.5 py-1.5 rounded-lg focus:outline-none focus:border-cyan-500 font-mono cursor-pointer"
                  >
                    <option value="all">All Due Dates</option>
                    <option value="today">Due Today</option>
                    <option value="this_week">Due This Week</option>
                    <option value="overdue">Overdue Only</option>
                  </select>
                </div>

                {/* PAYMENT ARRIVAL DATE RANGE */}
                <div className="flex items-center gap-1.5 bg-slate-950/80 p-1 rounded-lg border border-slate-800">
                  <Calendar className="w-3.5 h-3.5 text-cyan-400 ml-1.5 shrink-0" />
                  <span className="text-slate-400 font-mono text-[11px] whitespace-nowrap">Payment Arrival:</span>
                  <input
                    type="date"
                    value={paymentStartDate}
                    onChange={(e) => setPaymentStartDate(e.target.value)}
                    title="From payment arrival date"
                    className="bg-slate-900 border border-slate-700 text-slate-200 text-[11px] px-2 py-1 rounded focus:outline-none focus:border-cyan-500 font-mono"
                  />
                  <span className="text-slate-500 font-mono text-[11px]">to</span>
                  <input
                    type="date"
                    value={paymentEndDate}
                    onChange={(e) => setPaymentEndDate(e.target.value)}
                    title="To payment arrival date"
                    className="bg-slate-900 border border-slate-700 text-slate-200 text-[11px] px-2 py-1 rounded focus:outline-none focus:border-cyan-500 font-mono"
                  />
                  {(paymentStartDate || paymentEndDate) && (
                    <button
                      onClick={() => {
                        setPaymentStartDate('');
                        setPaymentEndDate('');
                      }}
                      className="text-slate-400 hover:text-rose-400 p-1 transition cursor-pointer"
                      title="Clear Payment Date Range"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* Right: Search Input & Action Button */}
              <div className="flex items-center gap-2 w-full lg:w-auto">
                <div className="relative flex-1 lg:w-72">
                  <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-slate-400 pointer-events-none" />
                  <input
                    type="text"
                    placeholder="Search invoice, subscriber, @username..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 text-slate-200 pl-8 pr-8 py-1.5 rounded-lg text-xs focus:outline-none focus:border-cyan-500 font-mono placeholder:text-slate-500"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      className="absolute right-2.5 top-2 text-slate-400 hover:text-white"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setIsGenerateInvoiceOpen(true)}
                  className="bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold text-xs px-3.5 py-1.5 rounded-lg transition flex items-center gap-1.5 shadow-md shadow-emerald-950/40 whitespace-nowrap active:scale-95 cursor-pointer shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>+ Generate Invoice</span>
                </button>
              </div>
            </div>

            {/* Active Filters Summary Bar */}
            {(filterStatus !== 'all' ||
              dueDateFilter !== 'all' ||
              paymentStartDate ||
              paymentEndDate ||
              selectedMonth !== 'all' ||
              searchQuery) && (
              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800/80 text-[11px] font-mono">
                <span className="text-slate-500">Active Filters:</span>
                {filterStatus !== 'all' && (
                  <span className="px-2 py-0.5 rounded bg-cyan-950 text-cyan-300 border border-cyan-800 flex items-center gap-1">
                    Status: {filterStatus}
                    <button onClick={() => setFilterStatus('all')} className="hover:text-white">
                      &times;
                    </button>
                  </span>
                )}
                {dueDateFilter !== 'all' && (
                  <span className="px-2 py-0.5 rounded bg-indigo-950 text-indigo-300 border border-indigo-800 flex items-center gap-1">
                    Due: {dueDateFilter}
                    <button onClick={() => setDueDateFilter('all')} className="hover:text-white">
                      &times;
                    </button>
                  </span>
                )}
                {(paymentStartDate || paymentEndDate) && (
                  <span className="px-2 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800 flex items-center gap-1">
                    Arrival: {paymentStartDate || 'Any'} &rarr; {paymentEndDate || 'Any'}
                    <button
                      onClick={() => {
                        setPaymentStartDate('');
                        setPaymentEndDate('');
                      }}
                      className="hover:text-white"
                    >
                      &times;
                    </button>
                  </span>
                )}
                {selectedMonth !== 'all' && (
                  <span className="px-2 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-800 flex items-center gap-1">
                    Cycle: {selectedMonth}
                    <button onClick={() => setSelectedMonth('all')} className="hover:text-white">
                      &times;
                    </button>
                  </span>
                )}
                {searchQuery && (
                  <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700 flex items-center gap-1">
                    Query: "{searchQuery}"
                    <button onClick={() => setSearchQuery('')} className="hover:text-white">
                      &times;
                    </button>
                  </span>
                )}
                <button
                  onClick={() => {
                    setFilterStatus('all');
                    setDueDateFilter('all');
                    setPaymentStartDate('');
                    setPaymentEndDate('');
                    setSelectedMonth('all');
                    setSearchQuery('');
                  }}
                  className="text-rose-400 hover:text-rose-300 underline ml-auto text-[10px]"
                >
                  Reset All Filters
                </button>
              </div>
            )}
          </div>

          {/* DEDICATED BILLING LEDGER TABLE */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-xl">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs font-mono">
                <thead className="bg-slate-950 text-slate-400 uppercase tracking-wider text-[11px] border-b border-slate-800">
                  <tr>
                    <th
                      className="py-3 px-4"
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
                    {/* Dedicated Column 1: Subscriber (Name & PPPoE Username) */}
                    <th
                      className="py-3 px-4"
                      aria-sort={sortField === 'subscriber' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
                    >
                      <button
                        type="button"
                        onClick={() => handleSort('subscriber')}
                        className={`group/sort inline-flex items-center uppercase tracking-wider cursor-pointer select-none transition-colors ${
                          sortField === 'subscriber' ? 'text-cyan-300 font-bold' : 'text-slate-400 hover:text-cyan-300'
                        }`}
                      >
                        <span>Subscriber &amp; PPPoE</span>
                        {renderSortIndicator('subscriber')}
                      </button>
                    </th>
                    {/* Dedicated Column 2: Bill Amount / Due Balance (PKR) */}
                    <th
                      className="py-3 px-4"
                      aria-sort={sortField === 'amount' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
                    >
                      <button
                        type="button"
                        onClick={() => handleSort('amount')}
                        className={`group/sort inline-flex items-center uppercase tracking-wider cursor-pointer select-none transition-colors ${
                          sortField === 'amount' ? 'text-cyan-300 font-bold' : 'text-slate-400 hover:text-cyan-300'
                        }`}
                      >
                        <span>Bill Amount / Balance</span>
                        {renderSortIndicator('amount')}
                      </button>
                    </th>
                    {/* Dedicated Column 3: Invoice Due Date */}
                    <th
                      className="py-3 px-4"
                      aria-sort={sortField === 'due_date' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
                    >
                      <button
                        type="button"
                        onClick={() => handleSort('due_date')}
                        className={`group/sort inline-flex items-center uppercase tracking-wider cursor-pointer select-none transition-colors ${
                          sortField === 'due_date' ? 'text-cyan-300 font-bold' : 'text-slate-400 hover:text-cyan-300'
                        }`}
                      >
                        <span>Invoice Due Date</span>
                        {renderSortIndicator('due_date')}
                      </button>
                    </th>
                    {/* Dedicated Column 4: Payment Received Date */}
                    <th className="py-3 px-4">Payment Received Date</th>
                    {/* Dedicated Column 5: Payment Method */}
                    <th className="py-3 px-4">Payment Method</th>
                    {/* Dedicated Column 6: Fee Status Badge */}
                    <th
                      className="py-3 px-4"
                      aria-sort={sortField === 'status' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
                    >
                      <button
                        type="button"
                        onClick={() => handleSort('status')}
                        className={`group/sort inline-flex items-center uppercase tracking-wider cursor-pointer select-none transition-colors ${
                          sortField === 'status' ? 'text-cyan-300 font-bold' : 'text-slate-400 hover:text-cyan-300'
                        }`}
                      >
                        <span>Fee Status</span>
                        {renderSortIndicator('status')}
                      </button>
                    </th>
                    {/* Dedicated Column 7: Quick Actions */}
                    <th className="py-3 px-4 text-right">Quick Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800 text-slate-300">
                  {sortedInvoices.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-12 text-center text-slate-500 font-sans">
                        <AlertCircle className="w-8 h-8 text-slate-600 mx-auto mb-2" />
                        <span className="font-bold text-slate-300 block text-sm">
                          {scopedInvoices.length === 0
                            ? "No invoices generated yet. Click '+ Generate Invoice' to create one."
                            : "No Invoices Found"}
                        </span>
                        {scopedInvoices.length === 0 ? (
                          <div className="mt-3">
                            <button
                              type="button"
                              onClick={() => setIsGenerateInvoiceOpen(true)}
                              className="inline-flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold text-xs px-4 py-2 rounded-lg transition shadow-md shadow-emerald-950/40 active:scale-95 cursor-pointer"
                            >
                              <Plus className="w-4 h-4" />
                              <span>+ Generate Invoice</span>
                            </button>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-500">
                            Try adjusting the fee status pills, date ranges, or search filters.
                          </span>
                        )}
                      </td>
                    </tr>
                  ) : (
                    sortedInvoices.map((inv) => {
                      const custNameLower = (inv?.customerName || '').toLowerCase();
                      const linkedCustomer =
                        customerMap.get(inv?.customerId) ||
                        (custNameLower ? customerMap.get(custNameLower) : undefined);
                      const portalSub = resolvePortalClientForInvoice(inv);
                      const pppoeUsername = linkedCustomer?.pppoeUsername || portalSub?.username || inv?.customerId || 'N/A';
                      const isOverdueRow = inv.status !== 'paid' && isStudioInvoiceOverdue(inv);
                      const graceUntilIso = getSubscriberGraceUntilIso(portalSub);
                      const hasActiveGrace = inv.status !== 'paid' && hasSubscriberActiveGrace(portalSub);
                      const isShiftedNext = isSubscriberShiftedNextMonth(portalSub, {
                        shifted_to_next_month: inv.shiftedToNextMonth,
                      });

                      return (
                        <tr key={inv.id} className="hover:bg-slate-800/60 transition group">
                          {/* Invoice # */}
                          <td className="py-3 px-4 font-bold text-white whitespace-nowrap">
                            <span className="text-cyan-400 font-mono">{inv.invoiceNumber}</span>
                            <span className="text-[10px] text-slate-500 block font-sans">
                              {inv.billingMonth}
                            </span>
                          </td>

                          {/* Column 1: Subscriber (Name & PPPoE Username) */}
                          <td className="py-3 px-4">
                            <div className="font-bold text-slate-100 font-sans">{inv.customerName}</div>
                            <div className="flex items-center gap-1.5 mt-0.5">
                              <span className="px-1.5 py-0.2 rounded bg-cyan-950/80 text-cyan-300 border border-cyan-800/60 font-mono text-[10px] font-semibold">
                                @{pppoeUsername}
                              </span>
                              <span className="text-[10px] text-slate-400 font-sans">
                                {inv.customerPhone || portalSub?.phone || ''}
                              </span>
                            </div>
                            <div className="text-[10px] text-slate-500 font-sans mt-0.5">
                              Pkg: <span className="text-slate-300">{inv.packageName}</span>
                            </div>
                          </td>

                          {/* Column 2: Bill Amount / Due Balance (PKR) */}
                          <td className="py-3 px-4 whitespace-nowrap">
                            <div className="font-bold text-sm text-cyan-300">
                              {formatCurrency(inv.totalAmount)}
                            </div>
                            <div className="text-[10px] text-slate-400 font-sans mt-0.5">
                              Base: {formatCurrency(inv.baseAmount)} + Tax: {formatCurrency(inv.taxAmount)}
                            </div>
                            {linkedCustomer && linkedCustomer.balanceDue > 0 && inv.status !== 'paid' && (
                              <div className="text-[10px] text-amber-400/90 font-mono">
                                Total Acct Due: {formatCurrency(linkedCustomer.balanceDue)}
                              </div>
                            )}
                          </td>

                          {/* Column 3: Invoice Due Date */}
                          <td className="py-3 px-4 whitespace-nowrap font-sans">
                            <div
                              className={`font-semibold flex items-center gap-1 ${
                                isOverdueRow ? 'text-rose-400' : 'text-slate-200'
                              }`}
                            >
                              <Calendar className="w-3 h-3 text-slate-400" />
                              <span>{formatDateDisplay(inv.dueDate)}</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1 mt-1">
                              {hasActiveGrace && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-indigo-950 text-indigo-300 border border-indigo-700 text-[9px] font-mono">
                                  ⏳ Grace until {graceUntilIso ? formatShortGraceDate(graceUntilIso) : 'Active'}
                                </span>
                              )}
                              {isShiftedNext && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-cyan-950 text-cyan-300 border border-cyan-700 text-[9px] font-mono">
                                  ⏭ Shifted Next Month
                                </span>
                              )}
                              {isOverdueRow && !hasActiveGrace && (
                                <span className="inline-block px-1.5 py-0.2 rounded bg-rose-950 text-rose-300 border border-rose-800 text-[9px] font-mono uppercase">
                                  Grace Expired
                                </span>
                              )}
                            </div>
                          </td>

                          {/* Column 4: Payment Received Date */}
                          <td className="py-3 px-4 whitespace-nowrap font-mono">
                            {inv.status === 'paid' && inv.paidAt ? (
                              <div>
                                <span className="text-emerald-300 font-semibold flex items-center gap-1 font-sans text-xs">
                                  <Clock className="w-3 h-3 text-emerald-400 shrink-0" />
                                  <span>{formatDateTimeDisplay(inv.paidAt)}</span>
                                </span>
                                {inv.agentName && (
                                  <span className="text-[10px] text-slate-400 block font-sans">
                                    by: {inv.agentName}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-500 text-xs font-mono">-</span>
                            )}
                          </td>

                          {/* Column 5: Payment Method */}
                          <td className="py-3 px-4 whitespace-nowrap">
                            {inv.status === 'paid' ? (
                              renderPaymentMethodBadge(inv.paymentMethod)
                            ) : (
                              <span className="text-slate-500 text-xs font-mono">-</span>
                            )}
                          </td>

                          {/* Column 6: Fee Status Badge */}
                          <td className="py-3 px-4 whitespace-nowrap font-sans">
                            {inv.status === 'paid' ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-bold uppercase bg-emerald-950 text-emerald-300 border border-emerald-800 shadow-sm">
                                <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                                <span>Paid</span>
                              </span>
                            ) : isOverdueRow ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-bold uppercase bg-rose-950 text-rose-300 border border-rose-800 shadow-sm">
                                <AlertTriangle className="w-3 h-3 text-rose-400" />
                                <span>Overdue</span>
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-bold uppercase bg-amber-950 text-amber-300 border border-amber-800 shadow-sm">
                                <Clock className="w-3 h-3 text-amber-400" />
                                <span>Due</span>
                              </span>
                            )}
                          </td>

                          {/* Column 7: Quick Actions */}
                          <td className="py-3 px-4 text-right whitespace-nowrap font-sans">
                            <div className="flex items-center justify-end gap-1.5">
                              {/* 1-CLICK MARK AS PAID + SHIFT NEXT MO (For Due & Overdue) */}
                              {inv.status !== 'paid' ? (
                                <>
                                  {perms.grace_and_shift && (
                                    <button
                                      type="button"
                                      onClick={() => void handleShiftInvoiceNextMonth(inv)}
                                      disabled={shiftingInvoiceId === inv.id}
                                      className="bg-cyan-950 hover:bg-cyan-900 text-cyan-300 border border-cyan-700 font-semibold px-2.5 py-1.5 rounded-lg text-xs transition flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                      title="Shift Bill & Cycle to Next Month (+1 Calendar Month & Exempt from Expiry)"
                                    >
                                      {shiftingInvoiceId === inv.id ? (
                                        <RotateCw className="w-3.5 h-3.5 animate-spin" />
                                      ) : (
                                        <FastForward className="w-3.5 h-3.5" />
                                      )}
                                      <span>Shift Next Mo</span>
                                    </button>
                                  )}
                                  {perms.collect_fee && (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenMarkPaid(inv)}
                                      className="bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold px-3 py-1.5 rounded-lg text-xs transition shadow-md shadow-emerald-950/40 flex items-center gap-1 active:scale-95 cursor-pointer"
                                      title="1-Click Mark as Paid & Record Fee Receipt"
                                    >
                                      <CheckCircle2 className="w-3.5 h-3.5 text-slate-950" />
                                      <span>Mark Paid</span>
                                    </button>
                                  )}
                                </>
                              ) : (
                                <>
                                  {/* RECEIPT BUTTON */}
                                  <button
                                    type="button"
                                    onClick={() => handleViewReceipt(inv)}
                                    className="bg-slate-800 hover:bg-slate-700 text-cyan-400 hover:text-white border border-slate-700 px-2.5 py-1.5 rounded-lg text-xs flex items-center gap-1 transition cursor-pointer"
                                    title="View & Print Official Receipt"
                                  >
                                    <Printer className="w-3.5 h-3.5" />
                                    <span>Receipt</span>
                                  </button>

                                  {/* MARK AS DUE / REVERT (Admin only) */}
                                  {isAdmin && (
                                    <button
                                      type="button"
                                      onClick={() => handleOpenRevert(inv)}
                                      className="bg-slate-800/80 hover:bg-rose-950 text-slate-400 hover:text-rose-300 border border-slate-700 hover:border-rose-800 px-2 py-1.5 rounded-lg text-xs flex items-center gap-1 transition cursor-pointer"
                                      title="Mark as Due / Revert Payment Entry (Admin only)"
                                    >
                                      <Undo2 className="w-3.5 h-3.5" />
                                      <span className="hidden sm:inline">Revert</span>
                                    </button>
                                  )}
                                </>
                              )}

                              {/* EDIT INVOICE */}
                              {perms.edit_delete_invoice && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedInvoiceToEdit(inv);
                                    setIsEditModalOpen(true);
                                  }}
                                  className="bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 p-1.5 rounded-lg text-xs transition cursor-pointer"
                                  title="Edit Line Items or Package Details"
                                >
                                  <Edit3 className="w-3.5 h-3.5 text-slate-400" />
                                </button>
                              )}

                              {/* DELETE INVOICE */}
                              {perms.edit_delete_invoice && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setInvoiceToDelete(inv);
                                    setIsDeleteModalOpen(true);
                                  }}
                                  className="bg-slate-800 hover:bg-rose-950 text-slate-400 hover:text-rose-400 border border-slate-700 hover:border-rose-800/80 p-1.5 rounded-lg text-xs transition cursor-pointer"
                                  title="Delete Invoice from Ledger"
                                >
                                  <Trash2 className="w-3.5 h-3.5 text-slate-400 hover:text-rose-400" />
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

            {/* Table Footer with Summary Count */}
            <div className="bg-slate-950 p-3 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400 font-mono">
              <div>
                Showing <strong className="text-white">{filteredInvoices.length}</strong> of{' '}
                <strong className="text-white">{scopedInvoices.length}</strong> invoices
              </div>
              <div className="flex items-center gap-3">
                <span>
                  Filtered Sum:{' '}
                  <strong className="text-cyan-400">
                    {formatCurrency(filteredInvoices.reduce((sum, i) => sum + i.totalAmount, 0))}
                  </strong>
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB: RECURRING SUBSCRIBERS & MONTHLY RECURRING REVENUE (MRR) */}
      {activeTab === 'recurring' && (
        <div className="space-y-5 animate-fade-in">
          {/* Top MRR Metric Summary Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl shadow-lg relative overflow-hidden">
              <div className="flex items-center justify-between text-slate-400 text-xs font-mono uppercase">
                <span className="flex items-center gap-1.5">
                  <TrendingUp className="w-3.5 h-3.5 text-cyan-400" />
                  <span>Monthly Recurring Revenue (MRR)</span>
                </span>
                <span className="px-2 py-0.5 rounded-full bg-cyan-950 text-cyan-300 border border-cyan-800 text-[10px] font-bold">
                  Live
                </span>
              </div>
              <div className="mt-2 text-2xl font-bold font-mono text-cyan-400 tracking-tight">
                {formatCurrency(totalMRR)}
              </div>
              <p className="mt-1 text-[11px] text-slate-500 font-sans">
                Projected gross revenue from active recurring subscribers
              </p>
            </div>

            <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl shadow-lg relative overflow-hidden">
              <div className="flex items-center justify-between text-slate-400 text-xs font-mono uppercase">
                <span className="flex items-center gap-1.5">
                  <Users className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Enrolled In MRR Cycle</span>
                </span>
                <span className="px-2 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-800 text-[10px] font-bold">
                  {mrrSubscribers.length} Accounts
                </span>
              </div>
              <div className="mt-2 text-2xl font-bold font-mono text-emerald-400 tracking-tight">
                {mrrSubscribers.length}
              </div>
              <p className="mt-1 text-[11px] text-slate-500 font-sans">
                Subscribers billed automatically on 1st of each calendar month
              </p>
            </div>

            <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl shadow-lg relative overflow-hidden">
              <div className="flex items-center justify-between text-slate-400 text-xs font-mono uppercase">
                <span className="flex items-center gap-1.5">
                  <DollarSign className="w-3.5 h-3.5 text-amber-400" />
                  <span>Average Revenue Per User (ARPU)</span>
                </span>
              </div>
              <div className="mt-2 text-2xl font-bold font-mono text-amber-400 tracking-tight">
                {formatCurrency(mrrSubscribers.length > 0 ? Math.round(totalMRR / mrrSubscribers.length) : 0)}
              </div>
              <p className="mt-1 text-[11px] text-slate-500 font-sans">
                Average monthly billing package across customer base
              </p>
            </div>

            <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl shadow-lg relative overflow-hidden">
              <div className="flex items-center justify-between text-slate-400 text-xs font-mono uppercase">
                <span className="flex items-center gap-1.5">
                  <Calendar className="w-3.5 h-3.5 text-indigo-400" />
                  <span>Next Automated CRON Cycle</span>
                </span>
              </div>
              <div className="mt-2 text-xl font-bold font-mono text-indigo-300 tracking-tight">
                1st of Next Month
              </div>
              <p className="mt-1 text-[11px] text-slate-500 font-sans">
                Auto-generates <code className="text-cyan-400">INV-[MONTH]-[USER]</code> &amp; sends WhatsApp notice
              </p>
            </div>
          </div>

          {/* Search Toolbar */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 shadow-lg flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="relative w-full sm:w-96">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Search by username, full name, phone, plan, or PON port..."
                value={recurringSearch}
                onChange={(e) => setRecurringSearch(e.target.value)}
                className="w-full bg-slate-950 border border-slate-800 text-slate-100 pl-9 pr-4 py-2 rounded-lg text-xs font-mono focus:outline-none focus:border-cyan-500"
              />
            </div>
            <div className="text-xs text-slate-400 font-mono self-end sm:self-auto">
              Active Recurring Records: <strong className="text-cyan-300 font-bold">{filteredMrrSubscribers.length}</strong>
            </div>
          </div>

          {/* Table */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-lg">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs font-mono">
                <thead className="bg-slate-950 text-slate-400 uppercase tracking-wider text-[11px] border-b border-slate-800">
                  <tr>
                    <th className="py-3 px-4">Subscriber</th>
                    <th className="py-3 px-4">Bandwidth Plan</th>
                    <th className="py-3 px-4">PON / Feeder</th>
                    <th className="py-3 px-4">Billing Day</th>
                    <th className="py-3 px-4">Next Billing Date</th>
                    <th className="py-3 px-4">Last Invoice</th>
                    <th className="py-3 px-4 text-right">Monthly MRR</th>
                    <th className="py-3 px-4 text-center">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800 text-slate-300">
                  {filteredMrrSubscribers.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-12 text-center text-slate-500">
                        No recurring subscribers found matching query.
                      </td>
                    </tr>
                  ) : (
                    filteredMrrSubscribers.map((sub) => (
                      <tr key={sub.id} className="hover:bg-slate-800/50 transition">
                        <td className="py-3 px-4">
                          <div className="font-bold text-white flex items-center gap-1.5">
                            <span className="text-cyan-400 font-mono">@{sub.username}</span>
                          </div>
                          <div className="text-[11px] text-slate-400 font-sans">{sub.fullName}</div>
                          {sub.phone && <div className="text-[10px] text-slate-500">{sub.phone}</div>}
                        </td>
                        <td className="py-3 px-4">
                          <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-800 text-slate-200 font-mono text-[11px]">
                            {sub.profile}
                          </span>
                        </td>
                        <td className="py-3 px-4">
                          <div className="text-indigo-300 font-mono text-[11px]">{sub.ponPort || 'PON-01'}</div>
                          {sub.feederLine && <div className="text-slate-500 text-[10px]">{sub.feederLine}</div>}
                        </td>
                        <td className="py-3 px-4 text-slate-300 font-mono">
                          Day {sub.billingDay}
                        </td>
                        <td className="py-3 px-4 text-amber-300 font-mono">
                          {sub.nextBillingDate || '-'}
                        </td>
                        <td className="py-3 px-4 font-mono text-[11px]">
                          {sub.lastInvoiceNumber ? (
                            <span className="text-cyan-400">{sub.lastInvoiceNumber}</span>
                          ) : (
                            <span className="text-slate-500">-</span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right font-bold text-emerald-400 font-mono">
                          {formatCurrency(sub.packagePriceMonthly)}
                        </td>
                        <td className="py-3 px-4 text-center">
                          <span className="px-2 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-800 text-[10px] font-bold">
                            RECURRING
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <div className="bg-slate-950 p-3 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400 font-mono">
              <div>
                Showing <strong className="text-white">{filteredMrrSubscribers.length}</strong> of{' '}
                <strong className="text-white">{mrrSubscribers.length}</strong> subscribers
              </div>
              <div>
                Total Monthly Recurring Revenue:{' '}
                <strong className="text-cyan-400 font-bold">{formatCurrency(totalMRR)}/month</strong>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB: SUBSCRIBER LEDGER HISTORY */}
      {activeTab === 'ledger' && (
        <div className="space-y-5 animate-fade-in">
          {/* Top Ledger Stats */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl shadow-lg">
              <span className="text-slate-400 text-xs font-mono uppercase flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-cyan-400" />
                <span>Total Ledger Transactions</span>
              </span>
              <div className="mt-2 text-2xl font-bold font-mono text-cyan-400">
                {ledgerEntries.length} Records
              </div>
              <p className="mt-1 text-[11px] text-slate-500 font-sans">
                Audit trail recorded in youthnet_billing_ledger
              </p>
            </div>

            <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl shadow-lg">
              <span className="text-slate-400 text-xs font-mono uppercase flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-amber-400" />
                <span>Total Debits / Invoiced</span>
              </span>
              <div className="mt-2 text-2xl font-bold font-mono text-amber-400">
                {formatCurrency(ledgerEntries.reduce((s, e) => s + (e.debit || 0), 0))}
              </div>
              <p className="mt-1 text-[11px] text-slate-500 font-sans">
                Gross receivables billed across all customer accounts
              </p>
            </div>

            <div className="bg-slate-900 border border-slate-800 p-4 rounded-xl shadow-lg">
              <span className="text-slate-400 text-xs font-mono uppercase flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>Total Credits / Payments</span>
              </span>
              <div className="mt-2 text-2xl font-bold font-mono text-emerald-400">
                {formatCurrency(ledgerEntries.reduce((s, e) => s + (e.credit || 0), 0))}
              </div>
              <p className="mt-1 text-[11px] text-slate-500 font-sans">
                Verified collections and payment credits received
              </p>
            </div>
          </div>

          {/* Search Toolbar */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 shadow-lg flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="relative w-full sm:w-96">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Search ledger by subscriber, reference #, description..."
                value={ledgerSearch}
                onChange={(e) => setLedgerSearch(e.target.value)}
                className="w-full bg-slate-950 border border-slate-800 text-slate-100 pl-9 pr-4 py-2 rounded-lg text-xs font-mono focus:outline-none focus:border-cyan-500"
              />
            </div>
            <div className="text-xs text-slate-400 font-mono self-end sm:self-auto">
              Transactions: <strong className="text-cyan-300 font-bold">{filteredLedgerEntries.length}</strong>
            </div>
          </div>

          {/* Table */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-lg">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs font-mono">
                <thead className="bg-slate-950 text-slate-400 uppercase tracking-wider text-[11px] border-b border-slate-800">
                  <tr>
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-4">Subscriber</th>
                    <th className="py-3 px-4">Transaction Type</th>
                    <th className="py-3 px-4">Reference #</th>
                    <th className="py-3 px-4">Description</th>
                    <th className="py-3 px-4 text-right">Debit (+)</th>
                    <th className="py-3 px-4 text-right">Credit (-)</th>
                    <th className="py-3 px-4 text-right">Balance</th>
                    <th className="py-3 px-4">Recorded By</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800 text-slate-300">
                  {filteredLedgerEntries.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="py-12 text-center text-slate-500">
                        No ledger transactions recorded yet. When a subscriber is provisioned or an invoice is generated, ledger entries will appear here.
                      </td>
                    </tr>
                  ) : (
                    filteredLedgerEntries.map((entry) => (
                      <tr key={entry.id} className="hover:bg-slate-800/50 transition">
                        <td className="py-3 px-4 text-slate-400 font-mono whitespace-nowrap">
                          {entry.date}
                        </td>
                        <td className="py-3 px-4">
                          <span className="text-cyan-400 font-bold font-mono">@{entry.subscriberUsername}</span>
                          <div className="text-[11px] text-slate-400 font-sans">{entry.subscriberName}</div>
                        </td>
                        <td className="py-3 px-4">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                            entry.type === 'invoice_issued'
                              ? 'bg-amber-950 text-amber-300 border border-amber-800'
                              : entry.type === 'payment_received' || entry.type === 'advance_collected'
                              ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                              : 'bg-slate-800 text-slate-300'
                          }`}>
                            {entry.type.replace('_', ' ')}
                          </span>
                        </td>
                        <td className="py-3 px-4 font-mono font-bold text-white whitespace-nowrap">
                          {entry.referenceNumber}
                        </td>
                        <td className="py-3 px-4 font-sans text-slate-300 max-w-xs truncate">
                          {entry.description}
                        </td>
                        <td className="py-3 px-4 text-right font-bold text-amber-400 font-mono">
                          {entry.debit > 0 ? formatCurrency(entry.debit) : '-'}
                        </td>
                        <td className="py-3 px-4 text-right font-bold text-emerald-400 font-mono">
                          {entry.credit > 0 ? formatCurrency(entry.credit) : '-'}
                        </td>
                        <td className="py-3 px-4 text-right font-bold text-cyan-300 font-mono">
                          {formatCurrency(entry.balanceAfter)}
                        </td>
                        <td className="py-3 px-4 text-slate-400 text-[11px] whitespace-nowrap">
                          {entry.recordedBy}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <div className="bg-slate-950 p-3 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400 font-mono">
              <div>
                Showing <strong className="text-white">{filteredLedgerEntries.length}</strong> ledger records
              </div>
              <div className="flex items-center gap-4">
                <span>
                  Total Debits: <strong className="text-amber-400">{formatCurrency(ledgerEntries.reduce((s, e) => s + (e.debit || 0), 0))}</strong>
                </span>
                <span>
                  Total Credits: <strong className="text-emerald-400">{formatCurrency(ledgerEntries.reduce((s, e) => s + (e.credit || 0), 0))}</strong>
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: FIELD AGENT RECOVERY & SALARIES */}
      {activeTab === 'agents' && (
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 bg-slate-900 border border-slate-800 p-4 rounded-xl shadow-lg">
            <div>
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <span>Field Recovery &amp; Area Support Team</span>
                <span className="text-xs px-2.5 py-0.5 rounded-full bg-cyan-950 text-cyan-300 border border-cyan-800 font-mono font-semibold">
                  {agents.length} Enrolled Agents
                </span>
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Onboard field personnel, monitor physical cash in hand, and disburse salary advances.
              </p>
            </div>
            <button
              onClick={() => {
                setSelectedAgentToManage(null);
                setIsAddOrEditAgentModalOpen(true);
              }}
              className="bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold text-xs px-4 py-2 rounded-lg transition flex items-center gap-1.5 shadow-lg shadow-emerald-950/40 shrink-0 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>+ Add New Agent</span>
            </button>
          </div>

          {/* Agent Cards */}
          {agents.length === 0 ? (
            <div className="bg-slate-900 border border-slate-800 rounded-xl p-8 text-center text-slate-400 text-xs font-mono">
              No active field staff found in Supabase <code className="text-cyan-400">portal_users</code>. Enroll an Agent/Technician above to track recovery &amp; payroll.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
              {agents.map((agent) => {
                const outstandingAdvance = Math.max(0, agent.advanceSalaryTaken - agent.advanceSalaryReturned);
                const netSalary = Math.max(0, agent.baseSalary - outstandingAdvance);

                return (
                  <div
                    key={agent.id}
                    className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg space-y-4 hover:border-slate-700 transition"
                  >
                    <div className="flex items-start justify-between">
                      <div>
                        <h4 className="font-bold text-white text-base">{agent.name}</h4>
                        <div className="text-xs text-slate-400 font-mono">{agent.phone || 'No phone on file'}</div>
                        <span className="inline-block mt-1 text-[10px] bg-slate-800 text-slate-300 px-2 py-0.5 rounded font-mono">
                          {agent.assignedArea || 'Field Sector'}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`text-[10px] font-semibold px-2 py-0.5 rounded uppercase ${
                            agent.status === 'active' || agent.status === 'on_field'
                              ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                              : 'bg-rose-950 text-rose-300 border border-rose-800'
                          }`}
                        >
                          {agent.status}
                        </span>
                        <button
                          onClick={() => {
                            setSelectedAgentToManage(agent);
                            setIsAddOrEditAgentModalOpen(true);
                          }}
                          className="p-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-cyan-300 border border-slate-700 transition cursor-pointer"
                          title="Edit Agent Profile & Salary"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    <div className="bg-slate-950 p-3 rounded-lg border border-slate-800/80 space-y-1.5 font-mono text-xs">
                      <div className="flex justify-between">
                        <span className="text-slate-400">Cash in Hand:</span>
                        <strong className="text-cyan-400 font-bold">
                          {formatCurrency(agent.cashInHand || 0)}
                        </strong>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-400">Base Salary:</span>
                        <span className="text-white">{formatCurrency(agent.baseSalary || 0)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-400">Advance Balance:</span>
                        <span className="text-amber-400">{formatCurrency(outstandingAdvance)}</span>
                      </div>
                      <div className="flex justify-between pt-1 border-t border-slate-800 font-bold">
                        <span className="text-slate-300">Net Payable:</span>
                        <span className="text-emerald-400">{formatCurrency(netSalary)}</span>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2 pt-1 font-sans">
                      {perms.collect_fee && (
                        <button
                          onClick={() => {
                            setReceiveCashDefaultAgentId(agent.id);
                            setIsReceiveCashModalOpen(true);
                          }}
                          className="bg-cyan-950 hover:bg-cyan-900 text-cyan-300 border border-cyan-800 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition"
                        >
                          Receive Cash
                        </button>
                      )}
                      {perms.expenses_ledger && (
                        <button
                          onClick={() => {
                            setSelectedAgentForSalary(agent);
                            setSalaryModalMode('disburse_advance');
                            setIsSalaryModalOpen(true);
                          }}
                          className="bg-amber-950 hover:bg-amber-900 text-amber-300 border border-amber-800 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition"
                        >
                          Disburse Advance
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: ISP EXPENSES */}
      {activeTab === 'expenses' && perms.expenses_ledger && (
        <div className="space-y-4">
          <div className="flex items-center justify-between bg-slate-900 border border-slate-800 p-4 rounded-xl shadow-lg">
            <div>
              <h3 className="text-base font-bold text-white">ISP Operational Expenditures</h3>
              <p className="text-xs text-slate-400">
                Track upstream transit, power generator fuel, fiber splicing tools, and building rent.
              </p>
            </div>
            <button
              onClick={() => setShowAddExpenseModal(true)}
              className="bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold text-xs px-3.5 py-2 rounded-lg transition flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" />
              <span>+ Record Expense</span>
            </button>
          </div>

          <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-lg">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs font-mono">
                <thead className="bg-slate-950 text-slate-400 uppercase tracking-wider text-[11px] border-b border-slate-800">
                  <tr>
                    <th className="py-3 px-4">Title</th>
                    <th className="py-3 px-4">Category</th>
                    <th className="py-3 px-4">Paid To</th>
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-4 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800 text-slate-300">
                  {expenses.map((exp) => (
                    <tr key={exp.id} className="hover:bg-slate-800/50">
                      <td className="py-3 px-4 font-bold text-white">{exp.title}</td>
                      <td className="py-3 px-4 uppercase text-slate-400">{exp.category.replace('_', ' ')}</td>
                      <td className="py-3 px-4">{exp.paidTo}</td>
                      <td className="py-3 px-4 text-slate-400">{exp.date}</td>
                      <td className="py-3 px-4 text-right font-bold text-rose-400">
                        {formatCurrency(exp.amount)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: WHATSAPP CLOUD API DISPATCH LOGS */}
      {activeTab === 'whatsapp' && (
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg space-y-5">
          {/* Top Cloud API Gateway Status Banner */}
          <div className="bg-gradient-to-r from-emerald-950/80 via-slate-950 to-emerald-950/80 border border-emerald-800/60 rounded-xl p-4 flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="p-2.5 bg-emerald-900/60 border border-emerald-700/60 text-emerald-400 rounded-xl">
                <Smartphone className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-bold text-white">Meta WhatsApp Business Cloud API</h3>
                  <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-950 text-emerald-300 border border-emerald-700">
                    Graph API v19.0 (Simulated)
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400 font-mono mt-1">
                  <span>WABA ID: <strong className="text-slate-200">394820194820192</strong></span>
                  <span>•</span>
                  <span>Phone Number ID: <strong className="text-slate-200">109283749281726</strong></span>
                  <span>•</span>
                  <span className="text-emerald-400 flex items-center gap-1 font-semibold">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span>
                    Webhook Webhooks Active
                  </span>
                </div>
              </div>
            </div>

            {/* Quick Metrics */}
            <div className="flex items-center gap-3">
              <div className="bg-slate-900/80 border border-slate-800 rounded-lg px-3 py-1.5 text-center">
                <span className="text-[10px] text-slate-400 block">Total Dispatches</span>
                <span className="text-sm font-bold text-white font-mono">{scopedWhatsAppLogs.length}</span>
              </div>
              <div className="bg-slate-900/80 border border-slate-800 rounded-lg px-3 py-1.5 text-center">
                <span className="text-[10px] text-slate-400 block">Read Rate</span>
                <span className="text-sm font-bold text-cyan-400 font-mono">
                  {scopedWhatsAppLogs.length > 0
                    ? `${Math.round((scopedWhatsAppLogs.filter((l) => l.status === 'read').length / scopedWhatsAppLogs.length) * 100)}%`
                    : '100%'}
                </span>
              </div>
            </div>
          </div>

          {/* Filter Pills */}
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-400 font-medium">Filter Workflows:</span>
              {(['all', 'payment_receipt', 'outage_alert', 'ticket_update'] as const).map((cat) => (
                <button
                  key={cat}
                  onClick={() => setWaCategoryFilter(cat)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium transition cursor-pointer ${
                    waCategoryFilter === cat
                      ? 'bg-emerald-600 text-white font-bold'
                      : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                  }`}
                >
                  {cat === 'all'
                    ? 'All Messages'
                    : cat === 'payment_receipt'
                    ? 'Payment Receipts'
                    : cat === 'outage_alert'
                    ? 'Area Outages'
                    : 'Ticket SLA Updates'}
                </button>
              ))}
            </div>

            <span className="text-xs text-slate-500 font-mono">
              Showing {scopedWhatsAppLogs.filter((l) => waCategoryFilter === 'all' || l.type === waCategoryFilter).length} logs
            </span>
          </div>

          {/* Logs List */}
          <div className="divide-y divide-slate-800/80 border border-slate-800 rounded-xl overflow-hidden font-sans text-xs">
            {scopedWhatsAppLogs.filter((l) => waCategoryFilter === 'all' || l.type === waCategoryFilter).length === 0 ? (
              <div className="p-8 text-center text-slate-500">
                <Smartphone className="w-8 h-8 mx-auto text-slate-600 mb-2 opacity-50" />
                <p className="text-sm font-medium">No WhatsApp Business API dispatches recorded yet</p>
                <p className="text-xs text-slate-600 mt-1">
                  Automated receipts and outage broadcasts will appear here in real-time.
                </p>
              </div>
            ) : (
              scopedWhatsAppLogs
                .filter((l) => waCategoryFilter === 'all' || l.type === waCategoryFilter)
                .map((log) => {
                  const auditRecords = whatsappBusinessService.getAuditLogs();
                  const matchedAudit = auditRecords.find((a) => a.id === log.id || a.recipientPhone === log.recipientPhone);

                  return (
                    <div
                      key={log.id}
                      className="p-4 bg-slate-950/70 hover:bg-slate-800/40 transition flex flex-col md:flex-row items-start md:items-center justify-between gap-3"
                    >
                      <div className="space-y-1.5 flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-white font-bold text-sm">{log.recipientName}</span>
                          <span className="text-slate-400 font-mono text-xs">{log.recipientPhone}</span>
                          <span className="px-2 py-0.5 rounded font-mono text-[10px] font-semibold bg-slate-800 text-slate-300 border border-slate-700">
                            Template: {log.templateName}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase border ${
                              log.type === 'payment_receipt'
                                ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                                : log.type === 'outage_alert'
                                ? 'bg-rose-950 text-rose-300 border-rose-800'
                                : 'bg-indigo-950 text-indigo-300 border-indigo-800'
                            }`}
                          >
                            {log.type.replace('_', ' ')}
                          </span>
                        </div>

                        {/* Preformatted text preview */}
                        <div className="text-xs text-slate-300 bg-slate-900/90 border border-slate-800/80 p-2.5 rounded-lg whitespace-pre-line line-clamp-3 font-mono text-[11px]">
                          {log.messageBody}
                        </div>
                      </div>

                      <div className="flex md:flex-col items-center md:items-end justify-between w-full md:w-auto gap-2 shrink-0">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase flex items-center gap-1 border ${
                              log.status === 'read'
                                ? 'bg-cyan-950 text-cyan-300 border-cyan-800'
                                : log.status === 'delivered'
                                ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                                : 'bg-slate-800 text-slate-300 border-slate-700'
                            }`}
                          >
                            {log.status === 'read' ? '✓✓ Read' : log.status === 'delivered' ? '✓✓ Delivered' : '✓ Sent'}
                          </span>
                        </div>

                        <span className="text-[10px] text-slate-500 font-mono block">
                          {formatDateTimeDisplay(log.timestamp)}
                        </span>

                        {matchedAudit && (
                          <button
                            type="button"
                            onClick={() => setSelectedAuditRecord(matchedAudit)}
                            className="mt-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] font-mono font-medium flex items-center gap-1 border border-slate-700 cursor-pointer"
                          >
                            <Eye className="w-3 h-3 text-emerald-400" />
                            <span>Inspect Payload</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
            )}
          </div>
        </div>
      )}

      {/* MODAL 1: RECORD PAYMENT MODAL */}
      <RecordPaymentModal
        isOpen={isRecordPaymentOpen}
        onClose={() => {
          setIsRecordPaymentOpen(false);
          setRecordModalInvoice(null);
        }}
        invoice={recordModalInvoice}
        onPaymentRecorded={handlePaymentRecorded}
      />

      {/* MODAL 2: REVERT PAYMENT CONFIRMATION (Admin Only) */}
      {isRevertModalOpen && invoiceToRevert && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto">
          <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-slate-900 border border-rose-800/80 p-4 sm:p-6 shadow-2xl space-y-4 text-xs font-sans">
            <div className="flex items-center gap-3">
              <div className="p-2.5 bg-rose-950 border border-rose-800 rounded-xl text-rose-400">
                <AlertTriangle className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-base font-bold text-white">Revert Invoice to Due?</h3>
                <span className="text-slate-400 text-xs">Admin Ledger Correction Action</span>
              </div>
            </div>

            <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 space-y-1.5 font-mono text-xs">
              <div className="flex justify-between">
                <span className="text-slate-400">Invoice Ref:</span>
                <strong className="text-cyan-400">{invoiceToRevert.invoiceNumber}</strong>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Subscriber:</span>
                <span className="text-white font-bold">{invoiceToRevert.customerName}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Amount to Reinstate:</span>
                <span className="text-amber-400 font-bold">{formatCurrency(invoiceToRevert.totalAmount)}</span>
              </div>
            </div>

            <p className="text-slate-300 text-xs leading-relaxed">
              This action will mark the invoice status back to{' '}
              <strong className="text-amber-400 font-mono">DUE</strong>, void linked payment receipts,
              roll back the subscriber&apos;s expiry &amp; MikroTik active/expired status to its pre-payment state,
              and reinstate the customer&apos;s outstanding balance in the ledger.
            </p>

            <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-800">
              <button
                type="button"
                onClick={() => {
                  setIsRevertModalOpen(false);
                  setInvoiceToRevert(null);
                }}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmRevert}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold transition flex items-center gap-1.5 cursor-pointer shadow-lg shadow-rose-950/50"
              >
                <Undo2 className="w-4 h-4" />
                <span>Confirm Revert to Due</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 3: RECEIPT MODAL */}
      <ReceiptModal
        invoice={receiptModalInvoice}
        onClose={() => {
          setIsReceiptModalOpen(false);
          setReceiptModalInvoice(null);
        }}
      />

      {/* MODAL 4: GENERATE INVOICE MODAL (Dynamic MikroTik Subscribers) */}
      <GenerateInvoiceModal
        isOpen={isGenerateInvoiceOpen || isCreateInvoiceModalOpen}
        currentUser={activeUser}
        onClose={() => {
          setIsGenerateInvoiceOpen(false);
          setIsCreateInvoiceModalOpen(false);
        }}
      />

      {/* MODAL: DELETE INVOICE CONFIRMATION */}
      <DeleteConfirmDialog
        isOpen={isDeleteModalOpen}
        onClose={() => {
          setIsDeleteModalOpen(false);
          setInvoiceToDelete(null);
        }}
        onConfirm={handleConfirmDeleteInvoice}
        title="Delete Billing Invoice"
        itemName={invoiceToDelete ? `${invoiceToDelete.invoiceNumber} (${invoiceToDelete.customerName})` : ''}
        itemType="item"
        description={
          invoiceToDelete?.status === 'paid'
            ? 'This invoice is PAID. Deleting it will permanently remove the invoice, void linked payment receipts, and automatically roll back the subscriber validity & MikroTik status.'
            : 'This will permanently delete this invoice record from persistent storage and the billing ledger.'
        }
        confirmText="Delete Invoice"
        cleanupSteps={[
          'Remove invoice record from database and local ledger',
          'Roll back subscriber expiry & MikroTik status if PAID, and void linked receipts',
          'Recalculate Total Received, Daily Cash Report, and Profit Ledger immediately',
        ]}
      />

      {/* MODAL 5: EDIT INVOICE MODAL */}
      <EditInvoiceModal
        invoice={selectedInvoiceToEdit}
        isOpen={isEditModalOpen}
        onClose={() => {
          setIsEditModalOpen(false);
          setSelectedInvoiceToEdit(null);
        }}
      />

      {/* MODAL 6: AGENT SALARY MODAL */}
      <AgentSalaryModal
        isOpen={isSalaryModalOpen}
        onClose={() => {
          setIsSalaryModalOpen(false);
          setSelectedAgentForSalary(null);
        }}
        agent={selectedAgentForSalary}
        mode={salaryModalMode}
      />

      {/* MODAL 7: RECEIVE CASH MODAL */}
      <ReceiveCashHandoverModal
        isOpen={isReceiveCashModalOpen}
        onClose={() => {
          setIsReceiveCashModalOpen(false);
          setReceiveCashDefaultAgentId(undefined);
        }}
        defaultAgentId={receiveCashDefaultAgentId}
      />

      {/* MODAL 8: ADD/EDIT AGENT MODAL */}
      <AddOrEditAgentModal
        isOpen={isAddOrEditAgentModalOpen}
        onClose={() => {
          setIsAddOrEditAgentModalOpen(false);
          setSelectedAgentToManage(null);
        }}
        agentToEdit={selectedAgentToManage}
      />

      {/* MODAL 9: ADD EXPENSE MODAL */}
      {showAddExpenseModal && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto">
          <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-slate-900 border border-slate-800 p-4 sm:p-6 shadow-2xl space-y-4 text-xs font-sans">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <Briefcase className="w-5 h-5 text-indigo-400" />
                <span>Record Operational Expense</span>
              </h3>
              <button
                onClick={() => setShowAddExpenseModal(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateExpense} className="space-y-3 font-mono">
              <div>
                <label className="block text-slate-400 text-[11px] mb-1">Expense Title *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. 100 Liters Generator Diesel"
                  value={newExpTitle}
                  onChange={(e) => setNewExpTitle(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white text-xs font-sans"
                />
              </div>

              <div>
                <label className="block text-slate-400 text-[11px] mb-1">
                  Amount ({currencySymbol}) *
                </label>
                <input
                  type="number"
                  step="any"
                  required
                  placeholder="0.00"
                  value={newExpAmount}
                  onChange={(e) => setNewExpAmount(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white text-xs"
                />
              </div>

              <div>
                <label className="block text-slate-400 text-[11px] mb-1">Category</label>
                <select
                  value={newExpCategory}
                  onChange={(e) => setNewExpCategory(e.target.value as any)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white text-xs cursor-pointer"
                >
                  <option value="upstream_transit">Upstream IP Transit</option>
                  <option value="power_fuel">Generator Fuel &amp; Power</option>
                  <option value="fiber_maintenance">Fiber Splicing &amp; Tools</option>
                  <option value="staff_lunch">Staff Catering &amp; Logistics</option>
                  <option value="office_rent">Office / Tower Rent</option>
                  <option value="other">Miscellaneous</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-400 text-[11px] mb-1">Paid To / Vendor</label>
                <input
                  type="text"
                  placeholder="e.g. Shell Petrol Pump G-11"
                  value={newExpPaidTo}
                  onChange={(e) => setNewExpPaidTo(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white text-xs font-sans"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowAddExpenseModal(false)}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 font-bold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold"
                >
                  Save Expense
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 5: WHATSAPP BUSINESS CLOUD API INSPECT MODAL */}
      {selectedAuditRecord && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto">
          <div className="w-[95vw] sm:w-full max-w-lg sm:max-w-2xl max-h-[90vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-slate-900 border border-slate-800 p-4 sm:p-6 shadow-2xl space-y-4 text-xs font-sans">
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-emerald-950 border border-emerald-700/60 rounded-xl text-emerald-400">
                  <Smartphone className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-base font-bold text-white">Meta WhatsApp Cloud API Payload Inspector</h3>
                    <span className="px-2 py-0.5 rounded font-mono text-[10px] font-bold bg-emerald-950 text-emerald-300 border border-emerald-700">
                      v19.0
                    </span>
                  </div>
                  <p className="text-slate-400 text-xs mt-0.5 font-mono">
                    WAMID: <span className="text-slate-200">{selectedAuditRecord.wamid}</span>
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedAuditRecord(null)}
                className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* HTTP Request Details */}
            <div className="space-y-3 font-mono text-[11px]">
              <div>
                <span className="text-slate-400 text-[10px] uppercase tracking-wider block mb-1">
                  HTTP Request Target
                </span>
                <div className="bg-slate-950 p-2.5 rounded-lg border border-slate-800 text-emerald-400 flex items-center gap-2">
                  <span className="px-1.5 py-0.5 bg-emerald-900/60 text-emerald-300 text-[10px] font-bold rounded">
                    POST
                  </span>
                  <span>https://graph.facebook.com/v19.0/109283749281726/messages</span>
                </div>
              </div>

              {/* JSON Request Payload */}
              <div>
                <span className="text-slate-400 text-[10px] uppercase tracking-wider block mb-1">
                  Request JSON Payload (Template Schema)
                </span>
                <div className="bg-slate-950 p-3 rounded-lg border border-slate-800 overflow-x-hidden max-h-48 text-slate-300 text-[10px] font-mono leading-relaxed">
                  <pre className="w-full max-w-full whitespace-pre-wrap break-all">{JSON.stringify(selectedAuditRecord.rawPayload, null, 2)}</pre>
                </div>
              </div>

              {/* Cloud API Response */}
              <div>
                <span className="text-slate-400 text-[10px] uppercase tracking-wider block mb-1">
                  Meta Graph API Response (200 OK)
                </span>
                <div className="bg-slate-950 p-3 rounded-lg border border-slate-800 overflow-x-hidden max-h-36 text-emerald-300 text-[10px] font-mono leading-relaxed">
                  <pre className="w-full max-w-full whitespace-pre-wrap break-all">{JSON.stringify(selectedAuditRecord.rawResponse, null, 2)}</pre>
                </div>
              </div>

              {/* Delivery Callback Timeline */}
              <div className="bg-slate-950 p-3 rounded-lg border border-slate-800 font-sans">
                <span className="text-slate-400 text-[10px] uppercase font-mono tracking-wider block mb-2">
                  Webhook Delivery Status Lifecycle
                </span>
                <div className="grid grid-cols-3 gap-2 text-center text-[10px]">
                  <div className="p-2 rounded bg-slate-900 border border-slate-800">
                    <span className="text-slate-400 block">HTTP Dispatched</span>
                    <span className="text-emerald-400 font-bold">✓ Accepted</span>
                  </div>
                  <div className="p-2 rounded bg-slate-900 border border-slate-800">
                    <span className="text-slate-400 block">Carrier Handset</span>
                    <span className="text-emerald-400 font-bold">✓✓ Delivered</span>
                  </div>
                  <div className="p-2 rounded bg-slate-900 border border-slate-800">
                    <span className="text-slate-400 block">Subscriber Read</span>
                    <span className="text-cyan-400 font-bold">✓✓ Blue Tick Read</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="flex justify-end pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setSelectedAuditRecord(null)}
                className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-white font-medium text-xs cursor-pointer"
              >
                Close Inspector
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default BillingManagement;
