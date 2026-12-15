import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Activity,
  AlertTriangle,
  Users,
  CreditCard,
  ShieldAlert,
  Layers,
  CheckCircle2,
  Clock,
  Search,
  DollarSign,
  TrendingUp,
  Edit,
  Lock,
  RefreshCw,
  Power,
  MapPin,
  Server,
  Phone,
  Wrench,
  FileText,
  Copy,
  Check,
  Trash2,
  FileSpreadsheet,
  FileDown,
  Receipt,
  X,
} from 'lucide-react';
import { useISP } from '../context/ISPContext';
import { useCurrency } from '../context/CurrencyContext';
import { ComplaintTicket, Customer } from '../types/isp';
import { FeatureGate } from './FeatureGate';
import { useAuth } from '../context/AuthContext';
import { UserAccount } from '../types/auth';
import {
  supabase,
  SupabasePortalUser,
  SupabaseTicket,
  SupabaseInvoice,
  SupabasePaymentTransaction,
  SupabaseAgentCashTransaction,
  SupabaseRecoveryLedgerRow,
} from '../services/supabaseClient';
import {
  PARENT_FLEET_ROUTER,
  NETWORK_AREAS_UPDATED_EVENT,
  NetworkAreaNode,
  fetchNetworkAreas,
  resolveAreaFromUsername,
} from '../lib/billingAndNetwork';
import { AreaNodeSelector } from './AreaNodeSelector';
import { AreaNodeManagerModal } from './AreaNodeManagerModal';
import { formatTelPhone } from '../lib/whatsappBilling';
import { sessionSyncEngine } from '../services/sessionSyncEngine';
import { DateFilterToolbar } from './DateFilterToolbar';
import {
  DateFilterState,
  createDefaultDateFilter,
  describeDateFilter,
  matchesDateFilter,
} from '../lib/dateFilter';
import { safeMikrotikFetch } from '../services/mikrotikRestClient';
import { AgentProfileView } from './AgentProfileView';
import { EditLedgerEntryModal } from './EditLedgerEntryModal';
import { DeleteLedgerEntryModal } from './DeleteLedgerEntryModal';
import { EditTicketModal } from './EditTicketModal';
import {
  FieldAuditLedgerRow,
  buildFieldAuditLedgerRows,
  computeDatabaseLedgerTotals,
} from '../lib/ledgerAuditPersistence';
import { getCachedGlobalSystemSettings } from '../lib/systemSettings';
import {
  exportSettlementLedgerToExcel,
  exportSettlementLedgerToPdf,
  SettlementExportPayload,
} from '../lib/settlementLedgerExport';
import { LEDGER_AUDIT_MIGRATION_SQL } from '../lib/ledgerMigrationSql';
import {
  StaffPermissions,
  resolveStaffPermissions,
} from '../lib/staffPermissions';
import { DailyCashReportView } from './DailyCashReportView';

interface ManagerOperationsDashboardProps {
  onOpenTicketModal: () => void;
  onOpenOutageModal: () => void;
  onSelectCustomer?: (customer: Customer) => void;
  currentUser?: UserAccount;
  staffPermissions?: StaffPermissions;
}

interface LiveMikrotikSession {
  '.id'?: string;
  name?: string;
  address?: string;
  uptime?: string;
  profile?: string;
  'caller-id'?: string;
}

interface LiveMikrotikSecret {
  '.id'?: string;
  name?: string;
  profile?: string;
  comment?: string;
  disabled?: boolean | string;
  'remote-address'?: string;
}

type MergedOperationSubscriber = SupabasePortalUser & {
  isMikrotikOnly?: boolean;
  mikrotikProfile?: string;
};

export const ManagerOperationsDashboard: React.FC<ManagerOperationsDashboardProps> = ({
  onOpenTicketModal,
  onOpenOutageModal,
  currentUser,
  staffPermissions,
}) => {
  const {
    outages,
    onus,
    updateOutage,
    resolveOutage,
  } = useISP();
  const { formatCurrency } = useCurrency();
  const { currentUser: authUser } = useAuth();

  const activeManager = currentUser || authUser;
  const isMasterAdmin = String(activeManager?.role || '').trim().toUpperCase() === 'ADMIN';
  const perms = useMemo(
    () => staffPermissions || resolveStaffPermissions(activeManager),
    [staffPermissions, activeManager]
  );
  const managerName = activeManager?.fullName || 'NOC Operations Manager';
  const managerUsername = activeManager?.username || 'manager';
  const managerArea = activeManager?.area || 'All Coverage Sectors';
  const hasSpecificSector = Boolean(
    managerArea &&
      managerArea !== 'All Federal Sectors' &&
      managerArea !== 'All Coverage Sectors' &&
      managerArea !== 'Central NOC Core'
  );

  // Live Supabase + MikroTik state (zero static/mock fallbacks)
  const [subscribers, setSubscribers] = useState<SupabasePortalUser[]>([]);
  const [agents, setAgents] = useState<SupabasePortalUser[]>([]);
  const [tickets, setTickets] = useState<SupabaseTicket[]>([]);
  const [invoices, setInvoices] = useState<SupabaseInvoice[]>([]);
  const [paymentTxns, setPaymentTxns] = useState<SupabasePaymentTransaction[]>([]);
  const [cashLedger, setCashLedger] = useState<SupabaseAgentCashTransaction[]>([]);
  const [recoveryLedgerRows, setRecoveryLedgerRows] = useState<SupabaseRecoveryLedgerRow[]>([]);
  const [networkAreas, setNetworkAreas] = useState<NetworkAreaNode[]>([]);
  const [liveSessions, setLiveSessions] = useState<LiveMikrotikSession[]>([]);
  const [mikrotikSecrets, setMikrotikSecrets] = useState<LiveMikrotikSecret[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);

  // Always default to ALL ("All Sectors — Saddar Fleet Router") for ADMIN & MANAGER
  const [sectorFilter, setSectorFilter] = useState<string>('ALL');

  const [activeSubTab, setActiveSubTab] = useState<
    'tickets' | 'subscribers' | 'agent_cash' | 'daily_cash' | 'outages' | 'olt_telemetry'
  >('tickets');
  const [ticketFilter, setTicketFilter] = useState<'all' | 'open' | 'critical'>('all');
  const [searchSubscriber, setSearchSubscriber] = useState('');
  const [subPage, setSubPage] = useState(1);
  const [showAllSubscribers, setShowAllSubscribers] = useState(false);
  const [selectedAgentLedger, setSelectedAgentLedger] = useState<SupabasePortalUser | null>(null);
  const [dateFilter, setDateFilter] = useState<DateFilterState>(() => createDefaultDateFilter('month'));
  const [isAreaManagerOpen, setIsAreaManagerOpen] = useState<boolean>(false);
  const [toastNotice, setToastNotice] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const [kickingUsername, setKickingUsername] = useState<string | null>(null);
  const [approvingAgentId, setApprovingAgentId] = useState<string | null>(null);

  // Verified Field Agent Audit Ledger edit/delete modal state
  const [editingLedgerEntry, setEditingLedgerEntry] = useState<FieldAuditLedgerRow | null>(null);
  const [deletingLedgerEntry, setDeletingLedgerEntry] = useState<FieldAuditLedgerRow | null>(null);
  const [ledgerAgentFilter, setLedgerAgentFilter] = useState<string>('ALL');
  const [ledgerSearch, setLedgerSearch] = useState<string>('');
  const [ledgerSchemaNotice, setLedgerSchemaNotice] = useState<boolean>(false);
  const [copiedLedgerSql, setCopiedLedgerSql] = useState<boolean>(false);

  // Edit subscriber state (persisted to Supabase portal_users)
  const [editingSubscriber, setEditingSubscriber] = useState<MergedOperationSubscriber | null>(null);
  const [editPhone, setEditPhone] = useState('');
  const [editAddress, setEditAddress] = useState('');
  const [editArea, setEditArea] = useState('');
  const [isSavingSub, setIsSavingSub] = useState(false);

  // Complaint edit/delete modal state
  const { deleteComplaintTicket } = useISP();
  const [editingTicket, setEditingTicket] = useState<ComplaintTicket | null>(null);
  const [deletingTicket, setDeletingTicket] = useState<SupabaseTicket | null>(null);
  const [isDeletingTicket, setIsDeletingTicket] = useState(false);

  const showToast = (msg: string, type: 'success' | 'error' = 'success') => {
    setToastNotice({ text: msg, type });
    setTimeout(() => {
      setToastNotice((prev) => (prev?.text === msg ? null : prev));
    }, 5500);
  };

  const fetchOperationsData = useCallback(async (showSpinner = false) => {
    if (showSpinner) setIsRefreshing(true);
    try {
      const [
        usersRes,
        ticketsRes,
        invoicesRes,
        paymentsRes,
        ledgerRes,
        recoveryRes,
        areasList,
        sessionsRes,
        secretsRes,
      ] = await Promise.all([
        supabase.from('portal_users').select('*').order('full_name', { ascending: true }),
        supabase.from('tickets').select('*').order('created_at', { ascending: false }),
        supabase.from('invoices').select('*').order('created_at', { ascending: false }),
        supabase.from('payment_transactions').select('*').order('payment_date', { ascending: false }),
        supabase.from('agent_cash_transactions').select('*').order('created_at', { ascending: false }),
        supabase.from('recovery_ledger').select('*').order('collected_at', { ascending: false }),
        fetchNetworkAreas(),
        safeMikrotikFetch('/api/mikrotik/ppp/active').then((r) => (r.ok ? r.json() : [])).catch(() => []),
        safeMikrotikFetch('/api/mikrotik/ppp/secret').then((r) => (r.ok ? r.json() : [])).catch(() => []),
      ]);

      if (Array.isArray(usersRes.data)) {
        const allUsers = usersRes.data as SupabasePortalUser[];
        setSubscribers(allUsers.filter((u) => (u?.role || '').toUpperCase() === 'CLIENT'));
        setAgents(allUsers.filter((u) => (u?.role || '').toUpperCase() === 'AGENT'));
      }
      if (Array.isArray(ticketsRes.data)) {
        const seenTicketIds = new Set<string>();
        const uniqueTickets = (ticketsRes.data as SupabaseTicket[]).filter((t) => {
          if (!t?.id || seenTicketIds.has(t.id)) return false;
          seenTicketIds.add(t.id);
          return true;
        });
        setTickets(uniqueTickets);
      }
      if (Array.isArray(invoicesRes.data)) {
        setInvoices(invoicesRes.data as SupabaseInvoice[]);
      }
      if (Array.isArray(paymentsRes.data)) {
        setPaymentTxns(paymentsRes.data as SupabasePaymentTransaction[]);
      }
      if (Array.isArray(ledgerRes.data)) {
        setCashLedger(ledgerRes.data as SupabaseAgentCashTransaction[]);
      }
      if (Array.isArray(recoveryRes.data)) {
        setRecoveryLedgerRows(recoveryRes.data as SupabaseRecoveryLedgerRow[]);
      }
      if (Array.isArray(areasList)) {
        setNetworkAreas(areasList);
      }
      if (Array.isArray(sessionsRes)) {
        setLiveSessions(sessionsRes as LiveMikrotikSession[]);
      }
      if (Array.isArray(secretsRes)) {
        setMikrotikSecrets(secretsRes as LiveMikrotikSecret[]);
      }
    } catch (err) {
      console.warn('Operations dashboard sync notice:', err);
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchOperationsData();

    // Realtime Supabase subscriptions for zero-stale operational dispatch
    const ch = supabase
      .channel('public:ops_dispatch_live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tickets' }, (payload) => {
        if (payload.eventType === 'INSERT' && payload.new) {
          const newTicket = payload.new as SupabaseTicket;
          setTickets((prev) =>
            prev.some((t) => t.id === newTicket.id) ? prev : [newTicket, ...prev]
          );
        } else if (payload.eventType === 'UPDATE' && payload.new) {
          const updatedTicket = payload.new as SupabaseTicket;
          setTickets((prev) =>
            prev.map((t) => (t.id === updatedTicket.id ? updatedTicket : t))
          );
        } else if (payload.eventType === 'DELETE' && payload.old) {
          const deletedId = (payload.old as any).id;
          setTickets((prev) => prev.filter((t) => t.id !== deletedId));
        } else {
          fetchOperationsData();
        }
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'portal_users' }, () => {
        fetchOperationsData();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'invoices' }, () => {
        fetchOperationsData();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payment_transactions' }, () => {
        fetchOperationsData();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'agent_cash_transactions' }, () => {
        fetchOperationsData();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'network_areas' }, () => {
        fetchOperationsData();
      })
      .subscribe();

    const handleAreasUpdated = () => {
      fetchNetworkAreas().then(setNetworkAreas).catch(() => {});
    };
    window.addEventListener(NETWORK_AREAS_UPDATED_EVENT, handleAreasUpdated);

    const pollTimer = setInterval(() => {
      safeMikrotikFetch('/api/mikrotik/ppp/active')
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (Array.isArray(data)) setLiveSessions(data as LiveMikrotikSession[]);
        })
        .catch(() => {});
    }, 10000);

    return () => {
      supabase.removeChannel(ch);
      window.removeEventListener(NETWORK_AREAS_UPDATED_EVENT, handleAreasUpdated);
      clearInterval(pollTimer);
    };
  }, [fetchOperationsData]);

  const cleanSector = (sectorFilter || '').toLowerCase();
  const cleanSearchSub = (searchSubscriber || '').toLowerCase();

  // Map active MikroTik sessions by lowercase username
  const liveSessionByUsername = useMemo(() => {
    const map: Record<string, LiveMikrotikSession> = {};
    for (const s of liveSessions) {
      const uname = (s?.name || '').trim().toLowerCase();
      if (uname) map[uname] = s;
    }
    return map;
  }, [liveSessions]);

  // Merge Supabase CLIENT records + MikroTik /ppp/secret + /ppp/active into unified subscriber directory
  const mergedSubscribers = useMemo<MergedOperationSubscriber[]>(() => {
    const byUsername = new Map<string, MergedOperationSubscriber>();

    for (const sub of subscribers) {
      const uname = (sub?.username || '').trim();
      if (!uname) continue;
      const key = uname.toLowerCase();
      const detectedArea = resolveAreaFromUsername(uname, networkAreas);
      const areaVal =
        sub.area && sub.area.trim() && sub.area !== 'Unassigned'
          ? sub.area
          : detectedArea || 'Saddar Core';

      byUsername.set(key, {
        ...sub,
        area: areaVal,
        isMikrotikOnly: false,
      });
    }

    for (const sec of mikrotikSecrets) {
      const uname = (sec?.name || '').trim();
      if (!uname) continue;
      const key = uname.toLowerCase();
      const isDisabled = sec.disabled === true || sec.disabled === 'true';
      const existing = byUsername.get(key);

      if (existing) {
        existing.mikrotikProfile = sec.profile || existing.package_speed || 'default';
      } else {
        const detectedArea = resolveAreaFromUsername(uname, networkAreas) || 'Saddar Core';
        byUsername.set(key, {
          id: sec['.id'] || `mt-sec-${key}`,
          username: uname,
          full_name: sec.comment && sec.comment.trim() ? sec.comment.trim() : uname,
          role: 'CLIENT',
          area: detectedArea,
          phone: '',
          address: sec['remote-address'] || '',
          package_speed: sec.profile || 'default',
          mikrotikProfile: sec.profile || 'default',
          account_status: isDisabled ? 'SUSPENDED' : 'ACTIVE',
          isMikrotikOnly: true,
        });
      }
    }

    for (const act of liveSessions) {
      const uname = (act?.name || '').trim();
      if (!uname) continue;
      const key = uname.toLowerCase();
      if (!byUsername.has(key)) {
        const detectedArea = resolveAreaFromUsername(uname, networkAreas) || 'Saddar Core';
        byUsername.set(key, {
          id: act['.id'] || `mt-act-${key}`,
          username: uname,
          full_name: uname,
          role: 'CLIENT',
          area: detectedArea,
          phone: '',
          address: act.address || '',
          package_speed: act.profile || 'default',
          mikrotikProfile: act.profile || 'default',
          account_status: 'ACTIVE',
          isMikrotikOnly: true,
        });
      }
    }

    return Array.from(byUsername.values()).sort((a, b) =>
      (a.full_name || a.username || '').localeCompare(b.full_name || b.username || '')
    );
  }, [subscribers, mikrotikSecrets, liveSessions, networkAreas]);

  // Map subscriber directory by lowercase username for enriching tickets & balances
  const subscriberMap = useMemo(() => {
    const map: Record<string, MergedOperationSubscriber> = {};
    for (const sub of mergedSubscribers) {
      const uname = (sub?.username || '').trim().toLowerCase();
      if (uname) map[uname] = sub;
    }
    return map;
  }, [mergedSubscribers]);

  // Compute unpaid balance due per subscriber strictly from Supabase invoices
  const dueBalanceByUsername = useMemo(() => {
    const map: Record<string, number> = {};
    for (const inv of invoices) {
      const uname = (inv?.subscriber_username || '').trim().toLowerCase();
      if (!uname) continue;
      const status = (inv?.status || '').toUpperCase();
      if (status === 'PAID') continue;
      const rem = Math.max(0, (Number(inv?.amount) || 0) - (Number(inv?.paid_amount) || 0));
      map[uname] = (map[uname] || 0) + rem;
    }
    return map;
  }, [invoices]);

  // Date-filtered transactions, tickets, and ledger rows
  const dateFilteredTickets = useMemo(() => {
    return (tickets || []).filter((t) => matchesDateFilter(t.created_at, dateFilter));
  }, [tickets, dateFilter]);

  const dateFilteredPayments = useMemo(() => {
    return (paymentTxns || []).filter((tx) =>
      matchesDateFilter(tx.payment_date || tx.created_at, dateFilter)
    );
  }, [paymentTxns, dateFilter]);

  const dateFilteredInvoices = useMemo(() => {
    return (invoices || []).filter((inv) =>
      matchesDateFilter([inv.created_at, inv.due_date, inv.paid_at], dateFilter)
    );
  }, [invoices, dateFilter]);

  const dateFilteredCashLedger = useMemo(() => {
    return (cashLedger || []).filter((row) => matchesDateFilter(row.created_at, dateFilter));
  }, [cashLedger, dateFilter]);

  // Compute cumulative Cash-in-Hand + period-filtered recovery & handover totals per agent
  const agentFinancials = useMemo(() => {
    const map: Record<
      string,
      {
        cashInHand: number;
        collectedInPeriod: number;
        handedOverInPeriod: number;
        openTickets: number;
      }
    > = {};

    for (const ag of agents) {
      map[ag.id] = {
        cashInHand: 0,
        collectedInPeriod: 0,
        handedOverInPeriod: 0,
        openTickets: 0,
      };
    }

    const findMatchingAgent = (id?: string | null, name?: string | null) => {
      if (id) {
        const byId = agents.find((ag) => ag.id === id);
        if (byId) return byId;
      }
      const cleanName = (name || '').trim().toLowerCase();
      if (!cleanName) return undefined;
      return agents.find((ag) => {
        const agFull = (ag.full_name || '').trim().toLowerCase();
        const agUser = (ag.username || '').trim().toLowerCase();
        return (
          (agFull && (cleanName === agFull || cleanName.includes(agFull) || agFull.includes(cleanName))) ||
          (agUser && (cleanName === agUser || cleanName.includes(agUser)))
        );
      });
    };

    // Cumulative vault math (true pending Cash in Hand)
    const totalCollectedByAgent: Record<string, number> = {};
    const recordedInvoiceIdsAll = new Set<string>();

    for (const tx of paymentTxns) {
      if (tx.invoice_id) recordedInvoiceIdsAll.add(tx.invoice_id);
      const matchedAgent = findMatchingAgent(tx.collected_by_id, tx.collected_by_name);
      if (!matchedAgent) continue;
      totalCollectedByAgent[matchedAgent.id] =
        (totalCollectedByAgent[matchedAgent.id] || 0) + (Number(tx.amount_paid) || 0);
    }

    for (const inv of invoices) {
      const paidAmt = Number(inv.paid_amount) || 0;
      if (paidAmt <= 0 || recordedInvoiceIdsAll.has(inv.id)) continue;
      const matchedAgent = findMatchingAgent(inv.assigned_agent_id, inv.assigned_agent_name);
      if (!matchedAgent) continue;
      totalCollectedByAgent[matchedAgent.id] =
        (totalCollectedByAgent[matchedAgent.id] || 0) + paidAmt;
    }

    const totalHandoverByAgent: Record<string, number> = {};
    for (const row of cashLedger) {
      const agId = row?.agent_id;
      if (!agId || !map[agId]) continue;
      const amt = Number(row?.amount) || 0;
      const t = (row?.transaction_type || '').toUpperCase();
      if (t === 'CASH_HANDOVER' || t === 'HANDOVER') {
        totalHandoverByAgent[agId] = (totalHandoverByAgent[agId] || 0) + amt;
      }
    }

    // Period-filtered recovery & handovers
    const recordedPeriodInvoiceIds = new Set<string>();
    for (const tx of dateFilteredPayments) {
      if (tx.invoice_id) recordedPeriodInvoiceIds.add(tx.invoice_id);
      const matchedAgent = findMatchingAgent(tx.collected_by_id, tx.collected_by_name);
      if (!matchedAgent) continue;
      map[matchedAgent.id].collectedInPeriod += Number(tx.amount_paid) || 0;
    }

    for (const inv of dateFilteredInvoices) {
      const paidAmt = Number(inv.paid_amount) || 0;
      if (paidAmt <= 0 || recordedPeriodInvoiceIds.has(inv.id)) continue;
      const matchedAgent = findMatchingAgent(inv.assigned_agent_id, inv.assigned_agent_name);
      if (!matchedAgent) continue;
      map[matchedAgent.id].collectedInPeriod += paidAmt;
    }

    for (const row of dateFilteredCashLedger) {
      const agId = row?.agent_id;
      if (!agId || !map[agId]) continue;
      const amt = Number(row?.amount) || 0;
      const t = (row?.transaction_type || '').toUpperCase();
      if (t === 'CASH_HANDOVER' || t === 'HANDOVER') {
        map[agId].handedOverInPeriod += amt;
      }
    }

    for (const ag of agents) {
      map[ag.id].cashInHand = Math.max(
        0,
        (totalCollectedByAgent[ag.id] || 0) - (totalHandoverByAgent[ag.id] || 0)
      );
    }

    for (const t of dateFilteredTickets) {
      const st = (t?.status || '').toUpperCase();
      if (st !== 'RESOLVED' && t?.assigned_agent_id && map[t.assigned_agent_id]) {
        map[t.assigned_agent_id].openTickets += 1;
      }
    }

    return map;
  }, [
    agents,
    paymentTxns,
    invoices,
    cashLedger,
    dateFilteredPayments,
    dateFilteredInvoices,
    dateFilteredCashLedger,
    dateFilteredTickets,
  ]);

  // Sector-scoped + period-filtered datasets
  const scopedOutages = (outages || []).filter((o) =>
    sectorFilter === 'ALL' ? true : (o?.areaNode || '').toLowerCase().includes(cleanSector)
  );

  const scopedTickets = dateFilteredTickets.filter((t) => {
    if (sectorFilter === 'ALL') return true;
    const sub = subscriberMap[(t?.subscriber_username || '').toLowerCase()];
    const subArea = sub?.area || '';
    const subAddr = sub?.address || '';
    return (
      subArea.toLowerCase().includes(cleanSector) ||
      subAddr.toLowerCase().includes(cleanSector)
    );
  });

  const scopedSubscribers = mergedSubscribers.filter((s) =>
    sectorFilter === 'ALL' ? true : (s?.area || '').toLowerCase().includes(cleanSector)
  );

  const scopedAgents = agents.filter((a) =>
    sectorFilter === 'ALL' ? true : (a?.area || '').toLowerCase().includes(cleanSector)
  );

  const activeOutages = scopedOutages.filter((o) => (o?.status || '').toLowerCase() !== 'resolved');
  const openTickets = scopedTickets.filter((t) => (t?.status || '').toUpperCase() !== 'RESOLVED');

  const totalAgentCashInHand = scopedAgents.reduce(
    (acc, a) => acc + Math.max(0, agentFinancials[a.id]?.cashInHand || 0),
    0
  );
  const totalCollectedInPeriod = scopedAgents.reduce(
    (acc, a) => acc + (agentFinancials[a.id]?.collectedInPeriod || 0),
    0
  );

  const filteredTickets = scopedTickets.filter((t) => {
    const statusUpper = (t?.status || '').toUpperCase();
    const priorityUpper = (t?.priority || '').toUpperCase();
    const isResolved = statusUpper === 'RESOLVED';
    if (ticketFilter === 'open') return !isResolved;
    if (ticketFilter === 'critical') return priorityUpper === 'CRITICAL' && !isResolved;
    return true;
  });

  const filteredSubscribers = scopedSubscribers.filter(
    (s) =>
      !cleanSearchSub ||
      (s?.full_name || '').toLowerCase().includes(cleanSearchSub) ||
      (s?.username || '').toLowerCase().includes(cleanSearchSub) ||
      (s?.area || '').toLowerCase().includes(cleanSearchSub) ||
      (s?.phone || '').includes(searchSubscriber || '')
  );

  const pageSize = 50;
  const totalSubPages = Math.max(1, Math.ceil(filteredSubscribers.length / pageSize));
  const clampedSubPage = Math.min(subPage, totalSubPages);
  const displayedSubscribers = showAllSubscribers
    ? filteredSubscribers
    : filteredSubscribers.slice((clampedSubPage - 1) * pageSize, clampedSubPage * pageSize);

  // Real Supabase Ticket Assignment
  const handleAssignTicket = async (ticket: SupabaseTicket, agentId: string) => {
    const targetAgent = agents.find((a) => a.id === agentId);
    const { error } = await supabase
      .from('tickets')
      .update({
        assigned_agent_id: agentId || null,
        assigned_agent_name: targetAgent ? targetAgent.full_name : null,
      })
      .eq('id', ticket.id);

    if (error) {
      showToast(`Failed to assign ticket: ${error.message}`);
      return;
    }
    showToast(
      targetAgent
        ? `Ticket ${ticket.ticket_no} assigned to ${targetAgent.full_name}.`
        : `Ticket ${ticket.ticket_no} unassigned.`
    );
    await fetchOperationsData();
  };

  // Real Supabase Ticket Resolution
  const handleResolveTicket = async (ticket: SupabaseTicket) => {
    const { error } = await supabase
      .from('tickets')
      .update({
        status: 'RESOLVED',
      })
      .eq('id', ticket.id);

    if (error) {
      showToast(`Failed to resolve ticket: ${error.message}`);
      return;
    }
    showToast(`Ticket ${ticket.ticket_no} marked RESOLVED in Supabase.`);
    await fetchOperationsData();
  };

  // Real MikroTik Active Session Kick
  const handleKickUserSession = async (sub: SupabasePortalUser) => {
    const uname = (sub?.username || '').trim();
    if (!uname) return;

    setKickingUsername(uname);
    try {
      const lookupRes = await safeMikrotikFetch(
        `/api/mikrotik/ppp/active?name=${encodeURIComponent(uname)}`
      );
      const activeList = lookupRes.ok ? await lookupRes.json() : [];
      const match = Array.isArray(activeList)
        ? activeList.find((s: any) => (s?.name || '').toLowerCase() === uname.toLowerCase())
        : null;

      if (!match || !match['.id']) {
        showToast(`No active online session found on RouterOS for @${uname}.`);
        return;
      }

      await sessionSyncEngine.finalizeSessionKick(uname, {
        id: match['.id'],
        username: uname,
        address: match.address,
        callerId: match['caller-id'],
        uptime: match.uptime,
      });

      const removeRes = await safeMikrotikFetch('/api/mikrotik/ppp/active/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ '.id': match['.id'], numbers: match['.id'] }),
      });

      if (!removeRes.ok) {
        showToast(`RouterOS failed to kick @${uname}.`);
        return;
      }

      showToast(`Terminated active PPPoE session for @${uname} on RouterOS.`);
      await fetchOperationsData();
    } catch (err: any) {
      showToast(`Kick error: ${err?.message || 'Router unreachable'}`);
    } finally {
      setKickingUsername(null);
    }
  };

  // Real Supabase Cash Handover Approval (writes CASH_HANDOVER entry to agent_cash_transactions & zeroes cash_in_hand)
  const handleApproveHandover = async (agent: SupabasePortalUser, amount: number) => {
    if (amount <= 0) return;
    setApprovingAgentId(agent.id);
    try {
      const { data: insertedRow, error } = await supabase
        .from('agent_cash_transactions')
        .insert([
          {
            agent_id: agent.id,
            agent_name: agent.full_name,
            transaction_type: 'CASH_HANDOVER',
            amount: Number(amount),
            received_by: `${managerName} (@${managerUsername})`,
            notes: `Approved cash vault handover by ${managerName}`,
            created_at: new Date().toISOString(),
          },
        ])
        .select()
        .single();

      if (error || !insertedRow) {
        showToast(`Handover error: ${error?.message || 'Blocked by RLS policy'}`, 'error');
        return;
      }

      const { error: updErr } = await supabase
        .from('portal_users')
        .update({ cash_in_hand: 0 })
        .eq('id', agent.id)
        .select('id')
        .single();

      if (updErr) {
        showToast(`Handover recorded, but agent vault reset failed: ${updErr.message}`, 'error');
      } else {
        showToast(`✅ Approved cash handover of ${formatCurrency(amount)} from ${agent.full_name}.`, 'success');
      }
      await fetchOperationsData(true);
    } finally {
      setApprovingAgentId(null);
    }
  };

  // Real Supabase Subscriber Edit (supports updating existing portal_users or syncing MikroTik-only user into Supabase)
  const handleSaveSubscriberEdit = async () => {
    if (!editingSubscriber) return;
    setIsSavingSub(true);
    try {
      let errorMsg: string | null = null;
      if (editingSubscriber.isMikrotikOnly) {
        const { data, error } = await supabase
          .from('portal_users')
          .insert([
            {
              username: editingSubscriber.username,
              full_name: editingSubscriber.full_name || editingSubscriber.username,
              role: 'CLIENT',
              phone: editPhone.trim(),
              address: editAddress.trim(),
              area: editArea.trim() || 'Saddar Core',
              package_speed: editingSubscriber.mikrotikProfile || editingSubscriber.package_speed || 'default',
              account_status: editingSubscriber.account_status || 'ACTIVE',
            },
          ])
          .select('id')
          .single();
        if (error) errorMsg = error.message;
        else if (!data) errorMsg = 'Supabase insert blocked by RLS policy.';
      } else {
        const { data, error } = await supabase
          .from('portal_users')
          .update({
            phone: editPhone.trim(),
            address: editAddress.trim(),
            area: editArea.trim(),
          })
          .eq('id', editingSubscriber.id)
          .select('id')
          .single();
        if (error) errorMsg = error.message;
        else if (!data) errorMsg = 'Supabase update blocked by RLS policy.';
      }

      if (errorMsg) {
        showToast(`Failed to update subscriber: ${errorMsg}`, 'error');
        return;
      }

      showToast(`Updated subscriber profile for ${editingSubscriber.full_name} in Supabase.`, 'success');
      setEditingSubscriber(null);
      await fetchOperationsData(true);
    } finally {
      setIsSavingSub(false);
    }
  };

  const unifiedAuditLedger = useMemo(() => {
    const allRows = buildFieldAuditLedgerRows({
      recoveryLedgerRows,
      paymentTxns,
      cashLedger,
      invoices,
      agents,
    });
    const q = ledgerSearch.trim().toLowerCase();
    return allRows.filter((row) => {
      if (!matchesDateFilter(row.collectedAt, dateFilter)) return false;
      if (ledgerAgentFilter !== 'ALL' && row.agentId !== ledgerAgentFilter) return false;
      if (q) {
        const matchesQ =
          (row.agentName || '').toLowerCase().includes(q) ||
          (row.subscriberUsername || '').toLowerCase().includes(q) ||
          (row.invoiceNo || '').toLowerCase().includes(q) ||
          (row.paymentMethod || '').toLowerCase().includes(q) ||
          (row.remarks || '').toLowerCase().includes(q);
        if (!matchesQ) return false;
      }
      return true;
    });
  }, [recoveryLedgerRows, paymentTxns, cashLedger, invoices, agents, dateFilter, ledgerAgentFilter, ledgerSearch]);

  const buildManagerLedgerExportPayload = useCallback((): SettlementExportPayload => {
    const settings = getCachedGlobalSystemSettings();
    const companyName = settings.companyDisplayName || settings.ispName || 'Youth Net Service';
    const selectedAg =
      ledgerAgentFilter !== 'ALL' ? agents.find((a) => a.id === ledgerAgentFilter) : undefined;

    const totalCollectionsPeriod = unifiedAuditLedger
      .filter((r) => r.entryType === 'COLLECTION')
      .reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    const totalHandedOverPeriod = unifiedAuditLedger
      .filter((r) => ['CASH_HANDOVER', 'HANDOVER'].includes(String(r.entryType || '').toUpperCase()))
      .reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    const totalAdvanceTakenPeriod = unifiedAuditLedger
      .filter((r) => String(r.entryType || '').toUpperCase() === 'ADVANCE_TAKEN')
      .reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

    const netCashForScope = selectedAg
      ? Math.max(0, agentFinancials[selectedAg.id]?.cashInHand || 0)
      : totalAgentCashInHand;

    return {
      companyName,
      supportHelpline: settings.supportHelpline,
      tab: 'unified',
      tabTitle: 'Handover & Settlement Audit Ledger',
      agentName: selectedAg ? selectedAg.full_name || selectedAg.username : 'All Field Agents',
      agentUsername: selectedAg?.username,
      agentPhone: selectedAg?.phone || undefined,
      agentArea: selectedAg?.area || (sectorFilter !== 'ALL' ? sectorFilter : 'All Sectors'),
      dateFilter,
      generatedAt: new Date(),
      summary: {
        totalCollections: totalCollectionsPeriod,
        totalCashHandedOver: totalHandedOverPeriod,
        totalAdvanceTaken: totalAdvanceTakenPeriod,
        totalCommissions: 0,
        netCashInHand: netCashForScope,
      },
      rows: unifiedAuditLedger.map((r) => ({
        timestamp: r.collectedAt || '',
        transactionType: r.entryType || 'CASH_HANDOVER',
        amount: Number(r.amount) || 0,
        receivedByOrParty: r.subscriberUsername
          ? `@${r.subscriberUsername} (${r.paymentMethod})`
          : `${r.agentName} -> ${r.paymentMethod || 'Admin'}`,
        auditNotes: r.remarks || '—',
      })),
    };
  }, [
    ledgerAgentFilter,
    agents,
    unifiedAuditLedger,
    agentFinancials,
    totalAgentCashInHand,
    sectorFilter,
    dateFilter,
  ]);

  const handleExportManagerExcel = () => {
    try {
      const filename = exportSettlementLedgerToExcel(buildManagerLedgerExportPayload());
      showToast(`Exported Excel spreadsheet: ${filename}`, 'success');
    } catch (err: any) {
      showToast(`Excel export failed: ${err?.message || 'Unexpected error'}`, 'error');
    }
  };

  const handleExportManagerPdf = () => {
    try {
      const filename = exportSettlementLedgerToPdf(buildManagerLedgerExportPayload());
      showToast(`Exported PDF audit statement: ${filename}`, 'success');
    } catch (err: any) {
      showToast(`PDF export failed: ${err?.message || 'Unexpected error'}`, 'error');
    }
  };

  const databaseLedgerTotals = useMemo(
    () =>
      computeDatabaseLedgerTotals({
        invoices: dateFilteredInvoices,
        paymentTxns: dateFilteredPayments,
        cashLedger: dateFilteredCashLedger,
        recoveryLedgerRows,
      }),
    [dateFilteredInvoices, dateFilteredPayments, dateFilteredCashLedger, recoveryLedgerRows]
  );

  const handleCopyLedgerSql = async () => {
    try {
      await navigator.clipboard.writeText(LEDGER_AUDIT_MIGRATION_SQL);
      setCopiedLedgerSql(true);
      setTimeout(() => setCopiedLedgerSql(false), 3000);
      showToast('Copied Ledger RLS & Audit SQL migration to clipboard.', 'success');
    } catch {
      showToast('Copy failed — open supabase/migrations/20261114_ledger_audit_rls.sql.', 'error');
    }
  };

  const validOnus = (onus || []).filter((o) => typeof o?.rxPowerDbm === 'number');
  const averageRxDbm =
    validOnus.length > 0
      ? (validOnus.reduce((s, o) => s + (o.rxPowerDbm || 0), 0) / validOnus.length).toFixed(1)
      : null;

  if (selectedAgentLedger) {
    return (
      <AgentProfileView
        agentId={selectedAgentLedger.id}
        username={selectedAgentLedger.username}
        onBack={() => {
          setSelectedAgentLedger(null);
          fetchOperationsData(true);
        }}
      />
    );
  }

  return (
    <div className="space-y-6 text-xs font-sans max-w-7xl mx-auto">
      {/* Toast Alert */}
      {toastNotice && (
        <div
          className={`p-3.5 rounded-xl border text-xs font-mono flex items-center gap-2 animate-fadeIn shadow-lg ${
            toastNotice.type === 'error'
              ? 'bg-rose-950/95 border-rose-600 text-rose-200'
              : 'bg-emerald-950/90 border-emerald-600 text-emerald-200'
          }`}
        >
          {toastNotice.type === 'error' ? (
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          ) : (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          )}
          <span>{toastNotice.text}</span>
        </div>
      )}

      {/* Top Operations Header */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg flex flex-col gap-4">
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-gradient-to-tr from-indigo-600 to-cyan-600 text-white shadow-lg shadow-indigo-500/20">
              <Activity className="w-5 h-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-bold text-white">NOC Operations &amp; Dispatch Control</h2>
                <span className="px-2 py-0.5 rounded bg-indigo-950 border border-indigo-800 text-indigo-300 font-mono text-[10px] font-bold">
                  LIVE TELEMETRY &bull; {managerName} (@{managerUsername})
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400 mt-1">
                <span className="flex items-center gap-1 font-mono text-cyan-400 font-bold">
                  <Server className="w-3 h-3 text-cyan-400 shrink-0" />
                  <span>Parent Fleet: {PARENT_FLEET_ROUTER}</span>
                </span>
                <span>&bull;</span>
                <span>Live Supabase tickets, technician dispatch, and RouterOS v7 active sessions ({liveSessions.length} online).</span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Sector / Child Area Node Filter */}
            <div className="flex items-center gap-1.5 bg-slate-950 border border-slate-800 px-2.5 py-1.5 rounded-lg">
              <MapPin className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
              <select
                value={sectorFilter}
                onChange={(e) => {
                  setSectorFilter(e.target.value);
                  setSubPage(1);
                }}
                className="bg-transparent text-slate-200 text-xs font-mono focus:outline-none cursor-pointer"
              >
                <option value="ALL" className="bg-slate-900">
                  All Sectors — Saddar Fleet Router ({networkAreas.length} Nodes)
                </option>
                {hasSpecificSector &&
                  !networkAreas.some((a) => a.area_name.toLowerCase() === managerArea.toLowerCase()) && (
                    <option value={managerArea} className="bg-slate-900">
                      My Sector: {managerArea}
                    </option>
                  )}
                {networkAreas.map((area) => (
                  <option key={area.id || area.area_name} value={area.area_name} className="bg-slate-900">
                    {area.area_name} {area.prefix_code ? `[${area.prefix_code}]` : ''}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={() => setIsAreaManagerOpen(true)}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-slate-700 font-mono text-xs flex items-center gap-1.5 transition cursor-pointer"
            >
              <MapPin className="w-3.5 h-3.5 text-emerald-400" />
              <span>Manage Areas</span>
            </button>

            <button
              type="button"
              onClick={() => fetchOperationsData(true)}
              disabled={isRefreshing}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 font-mono text-xs flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
              <span>Sync Live</span>
            </button>
          </div>
        </div>

        {/* Navigation Subtabs */}
        <div className="flex flex-wrap items-center gap-1.5 bg-slate-950 p-1.5 rounded-xl border border-slate-800 font-mono text-xs">
          <button
            onClick={() => setActiveSubTab('tickets')}
            className={`px-3 py-1.5 rounded-lg font-bold transition flex items-center gap-1.5 cursor-pointer ${
              activeSubTab === 'tickets'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            <span>SLA Tickets &amp; Dispatch ({openTickets.length})</span>
          </button>
          <button
            onClick={() => setActiveSubTab('subscribers')}
            className={`px-3 py-1.5 rounded-lg font-bold transition flex items-center gap-1.5 cursor-pointer ${
              activeSubTab === 'subscribers'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            <span>Subscribers ({scopedSubscribers.length})</span>
          </button>
          <button
            onClick={() => setActiveSubTab('agent_cash')}
            className={`px-3 py-1.5 rounded-lg font-bold transition flex items-center gap-1.5 cursor-pointer ${
              activeSubTab === 'agent_cash'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <DollarSign className="w-3.5 h-3.5" />
            <span>Agent Cash ({formatCurrency(totalAgentCashInHand)})</span>
          </button>
          <button
            onClick={() => setActiveSubTab('daily_cash')}
            className={`px-3 py-1.5 rounded-lg font-bold transition flex items-center gap-1.5 cursor-pointer ${
              activeSubTab === 'daily_cash'
                ? 'bg-cyan-600 text-slate-950 shadow'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Receipt className="w-3.5 h-3.5" />
            <span>Daily Cash &amp; Expenses</span>
          </button>
          <button
            onClick={() => setActiveSubTab('outages')}
            className={`px-3 py-1.5 rounded-lg font-bold transition flex items-center gap-1.5 cursor-pointer ${
              activeSubTab === 'outages'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <ShieldAlert className="w-3.5 h-3.5" />
            <span>Fiber Outages ({activeOutages.length})</span>
          </button>
          <button
            onClick={() => setActiveSubTab('olt_telemetry')}
            className={`px-3 py-1.5 rounded-lg font-bold transition flex items-center gap-1.5 cursor-pointer ${
              activeSubTab === 'olt_telemetry'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Layers className="w-3.5 h-3.5 text-cyan-400" />
            <span>OLT Telemetry ({validOnus.length})</span>
          </button>
        </div>
      </div>

      {/* Month-Wise & Custom Date Range Filter Toolbar */}
      {activeSubTab !== 'daily_cash' && (
        <DateFilterToolbar
          value={dateFilter}
          onChange={setDateFilter}
          totalCount={activeSubTab === 'agent_cash' ? cashLedger.length + paymentTxns.length : tickets.length}
          filteredCount={activeSubTab === 'agent_cash' ? unifiedAuditLedger.length : scopedTickets.length}
          recordLabel={activeSubTab === 'agent_cash' ? 'ledger entries' : 'tickets'}
          extraActions={
            activeSubTab === 'agent_cash' ? (
              <>
                <button
                  type="button"
                  onClick={handleExportManagerExcel}
                  className="px-3 py-1.5 rounded-lg bg-emerald-950/60 hover:bg-emerald-900/75 text-emerald-300 border border-emerald-700/80 font-semibold text-xs flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap shrink-0"
                  title="Download filtered Field Agent Settlement Ledger as Excel (.xlsx)"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Export Excel</span>
                </button>
                <button
                  type="button"
                  onClick={handleExportManagerPdf}
                  className="px-3 py-1.5 rounded-lg bg-rose-950/60 hover:bg-rose-900/75 text-rose-300 border border-rose-700/80 font-semibold text-xs flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap shrink-0"
                  title="Download printable A4 PDF audit statement"
                >
                  <FileDown className="w-3.5 h-3.5 text-rose-400" />
                  <span>Export PDF</span>
                </button>
              </>
            ) : undefined
          }
        />
      )}

      {/* Live KPI Status Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="bg-slate-900/90 border border-slate-800 p-4 rounded-xl">
          <span className="text-slate-400 text-[10px] uppercase font-mono block">Online PPPoE Sessions</span>
          <div className="text-xl font-bold font-mono tabular-nums text-emerald-400 mt-1 flex items-center justify-between">
            <span>{liveSessions.length}</span>
            <Activity className="w-4 h-4 text-emerald-500" />
          </div>
          <span className="text-[10px] text-slate-500 mt-0.5 block">
            of {scopedSubscribers.length} registered subscribers
          </span>
        </div>

        <div className="bg-slate-900/90 border border-slate-800 p-4 rounded-xl">
          <span className="text-slate-400 text-[10px] uppercase font-mono block">Pending SLA Tickets</span>
          <div className="text-xl font-bold font-mono tabular-nums text-amber-400 mt-1 flex items-center justify-between">
            <span>{openTickets.length}</span>
            <Clock className="w-4 h-4 text-amber-500" />
          </div>
          <span className="text-[10px] text-slate-500 mt-0.5 block">
            {scopedTickets.length} in {describeDateFilter(dateFilter)}
          </span>
        </div>

        <FeatureGate
          feature="manager_view_billing_revenue"
          role={activeManager?.role === 'ADMIN' ? 'ADMIN' : 'MANAGER'}
          fallback={
            <div className="bg-slate-900/90 border border-slate-800 p-4 rounded-xl opacity-60">
              <span className="text-slate-400 text-[10px] uppercase font-mono block">Agent Cash In Hand</span>
              <div className="text-sm font-bold font-mono text-slate-500 mt-2 flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-amber-400" />
                <span>Restricted by Admin</span>
              </div>
              <span className="text-[10px] text-slate-600 mt-1 block">Revenue hidden</span>
            </div>
          }
        >
          <div className="bg-slate-900/90 border border-slate-800 p-4 rounded-xl">
            <span className="text-slate-400 text-[10px] uppercase font-mono block">Agent Cash In Hand</span>
            <div className="text-xl font-bold font-mono tabular-nums text-cyan-300 mt-1 flex items-center justify-between">
              <span>{formatCurrency(totalAgentCashInHand)}</span>
              <CreditCard className="w-4 h-4 text-cyan-400" />
            </div>
            <span className="text-[10px] text-slate-500 mt-0.5 block">
              {scopedAgents.length} Field Agents Tracked
            </span>
          </div>
        </FeatureGate>

        <FeatureGate
          feature="manager_view_billing_revenue"
          role={activeManager?.role === 'ADMIN' ? 'ADMIN' : 'MANAGER'}
          fallback={
            <div className="bg-slate-900/90 border border-slate-800 p-4 rounded-xl opacity-60">
              <span className="text-slate-400 text-[10px] uppercase font-mono block">Recovery ({describeDateFilter(dateFilter)})</span>
              <div className="text-sm font-bold font-mono text-slate-500 mt-2 flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-amber-400" />
                <span>Restricted by Admin</span>
              </div>
              <span className="text-[10px] text-slate-600 mt-1 block">Revenue hidden</span>
            </div>
          }
        >
          <div className="bg-slate-900/90 border border-slate-800 p-4 rounded-xl">
            <span className="text-slate-400 text-[10px] uppercase font-mono block">
              Recovery ({describeDateFilter(dateFilter)})
            </span>
            <div className="text-xl font-bold font-mono tabular-nums text-emerald-400 mt-1 flex items-center justify-between">
              <span>{formatCurrency(totalCollectedInPeriod)}</span>
              <TrendingUp className="w-4 h-4 text-emerald-400" />
            </div>
            <span className="text-[10px] text-slate-500 mt-0.5 block">Live Supabase ledger recoveries</span>
          </div>
        </FeatureGate>
      </div>

      {/* Live Technician Workload Strip */}
      {scopedAgents.length > 0 && (
        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-mono uppercase tracking-wider text-slate-400 font-bold flex items-center gap-1.5">
              <Wrench className="w-3.5 h-3.5 text-cyan-400" />
              <span>Live Technician &amp; Field Agent Workload</span>
            </span>
            <span className="text-[10px] font-mono text-slate-500">
              {scopedAgents.length} Active Staff
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            {scopedAgents.map((ag) => {
              const stats = agentFinancials[ag.id] || {
                openTickets: 0,
                cashInHand: 0,
                collectedInPeriod: 0,
                handedOverInPeriod: 0,
              };
              return (
                <div
                  key={ag.id}
                  className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 flex items-center gap-3 text-xs font-mono"
                >
                  <div>
                    <span className="font-bold text-white font-sans block">{ag.full_name}</span>
                    <span className="text-[10px] text-slate-400">{ag.area || 'Unassigned Area'}</span>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                      stats.openTickets > 0
                        ? 'bg-amber-950 text-amber-300 border border-amber-800'
                        : 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                    }`}
                  >
                    {stats.openTickets} Open
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Subtab 1: Live Supabase Tickets & Dispatch */}
      {activeSubTab === 'tickets' && (
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="font-bold text-white text-sm">Subscriber Complaint SLA &amp; Dispatch</h3>
              <p className="text-slate-400 text-xs">
                Real-time Supabase ticket queue. Assign field technicians and mark resolved tickets.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => setTicketFilter('all')}
                className={`px-2.5 py-1 rounded font-mono font-bold cursor-pointer ${
                  ticketFilter === 'all' ? 'bg-indigo-600 text-white' : 'bg-slate-950 text-slate-400'
                }`}
              >
                All ({scopedTickets.length})
              </button>
              <button
                onClick={() => setTicketFilter('open')}
                className={`px-2.5 py-1 rounded font-mono font-bold cursor-pointer ${
                  ticketFilter === 'open' ? 'bg-indigo-600 text-white' : 'bg-slate-950 text-slate-400'
                }`}
              >
                Open ({openTickets.length})
              </button>
              <button
                onClick={() => setTicketFilter('critical')}
                className={`px-2.5 py-1 rounded font-mono font-bold cursor-pointer ${
                  ticketFilter === 'critical' ? 'bg-rose-600 text-white' : 'bg-slate-950 text-slate-400'
                }`}
              >
                Critical
              </button>

              <FeatureGate
                feature="manager_tickets_create_assign"
                role={activeManager?.role === 'ADMIN' ? 'ADMIN' : 'MANAGER'}
                mode="disable"
              >
                <button
                  onClick={onOpenTicketModal}
                  className="bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold px-3 py-1 rounded-lg transition cursor-pointer"
                >
                  + New Ticket
                </button>
              </FeatureGate>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2.5 px-3">Ticket #</th>
                  <th className="py-2.5 px-3">Subscriber</th>
                  <th className="py-2.5 px-3">Issue Details</th>
                  <th className="py-2.5 px-3">Priority</th>
                  <th className="py-2.5 px-3">Assigned Technician</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {isLoading ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-500">
                      Loading live dispatch tickets...
                    </td>
                  </tr>
                ) : filteredTickets.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-500">
                      No tickets match the current filter.
                    </td>
                  </tr>
                ) : (
                  filteredTickets.map((ticket) => {
                    const sub = subscriberMap[(ticket.subscriber_username || '').toLowerCase()];
                    const phone = sub?.phone || '';
                    const stUpper = (ticket.status || 'OPEN').toUpperCase();
                    const prioUpper = (ticket.priority || 'MEDIUM').toUpperCase();
                    const isResolved = stUpper === 'RESOLVED';

                    return (
                      <tr key={ticket.id} className="hover:bg-slate-800/30">
                        <td className="py-2.5 px-3 font-bold text-cyan-400">{ticket.ticket_no}</td>
                        <td className="py-2.5 px-3 font-sans">
                          <div className="font-bold text-white">
                            {sub?.full_name || `@${ticket.subscriber_username}`}
                          </div>
                          <div className="text-[10px] text-slate-400 font-mono flex items-center gap-2">
                            <span>@{ticket.subscriber_username}</span>
                            {phone && (
                              <a href={`tel:${formatTelPhone(phone)}`} className="text-cyan-400 hover:underline flex items-center gap-0.5">
                                <Phone className="w-2.5 h-2.5" />
                                {phone}
                              </a>
                            )}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-slate-300">
                          <div className="max-w-[240px] truncate">{ticket.issue}</div>
                          {sub?.area && (
                            <div className="text-[10px] text-slate-500">{sub.area}</div>
                          )}
                        </td>
                        <td className="py-2.5 px-3">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                              prioUpper === 'CRITICAL'
                                ? 'bg-rose-950 text-rose-300 border border-rose-800'
                                : prioUpper === 'HIGH'
                                ? 'bg-amber-950 text-amber-300 border border-amber-800'
                                : 'bg-slate-800 text-slate-300'
                            }`}
                          >
                            {prioUpper}
                          </span>
                        </td>
                        <td className="py-2.5 px-3">
                          <FeatureGate
                            feature="manager_tickets_create_assign"
                            role={activeManager?.role === 'ADMIN' ? 'ADMIN' : 'MANAGER'}
                            mode="disable"
                          >
                            <select
                              value={ticket.assigned_agent_id || ''}
                              onChange={(e) => handleAssignTicket(ticket, e.target.value)}
                              className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-slate-200 text-xs focus:outline-none focus:border-cyan-500"
                            >
                              <option value="">Unassigned</option>
                              {agents.map((a) => (
                                <option key={a.id} value={a.id}>
                                  {a.full_name} ({a.area || 'Field'})
                                </option>
                              ))}
                            </select>
                          </FeatureGate>
                        </td>
                        <td className="py-2.5 px-3">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                              isResolved
                                ? 'bg-emerald-950 text-emerald-300'
                                : 'bg-amber-950 text-amber-300'
                            }`}
                          >
                            {stUpper}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                const rawIssue = String(ticket.issue || '').trim();
                                const catMatch = rawIssue.match(/^\[([A-Z0-9_]+)\]\s*(.*)$/i);
                                const parsedCat = catMatch?.[1]?.toLowerCase() || '';
                                const validCats = new Set(['fiber_cut', 'no_internet', 'slow_speed', 'router_issue', 'billing_issue']);
                                const body = catMatch ? catMatch[2] : rawIssue;
                                const colIdx = body.indexOf(':');
                                setEditingTicket({
                                  id: ticket.id,
                                  ticketNumber: ticket.ticket_no,
                                  customerId: ticket.subscriber_username,
                                  customerName: ticket.subscriber_username,
                                  pppoeUsername: ticket.subscriber_username,
                                  customerPhone: phone || '',
                                  customerAddress: sub?.address || '',
                                  areaNode: sub?.area || 'Main Node',
                                  category: (validCats.has(parsedCat) ? parsedCat : 'router_issue') as ComplaintTicket['category'],
                                  priority: (ticket.priority || 'medium').toLowerCase() as ComplaintTicket['priority'],
                                  status:
                                    stUpper === 'RESOLVED'
                                      ? 'resolved'
                                      : stUpper === 'IN_PROGRESS'
                                        ? 'in_progress'
                                        : 'open',
                                  title: colIdx > 0 ? body.slice(0, colIdx).trim() : body,
                                  description: colIdx > 0 ? body.slice(colIdx + 1).trim() : body,
                                  assignedAgentId: ticket.assigned_agent_id || undefined,
                                  assignedAgentName: ticket.assigned_agent_name || undefined,
                                  slaTargetHours: 4,
                                  createdAt: ticket.created_at || new Date().toISOString(),
                                  slaDeadline: new Date().toISOString(),
                                  routerId: 'router-ccr2004-core',
                                });
                              }}
                              className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 transition cursor-pointer inline-flex items-center gap-1"
                              title="Edit Ticket"
                            >
                              <Edit className="w-3 h-3" />
                              <span>Edit</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeletingTicket(ticket)}
                              className="px-2 py-1 rounded bg-rose-950/70 hover:bg-rose-900 text-rose-300 border border-rose-800/80 transition cursor-pointer inline-flex items-center gap-1"
                              title="Delete Ticket"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>Delete</span>
                            </button>
                            {!isResolved && (
                              <button
                                onClick={() => handleResolveTicket(ticket)}
                                className="px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold transition cursor-pointer"
                              >
                                Resolve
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
      )}

      {/* Subtab 2: Live Supabase Subscribers & MikroTik Sessions */}
      {activeSubTab === 'subscribers' && (
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="font-bold text-white text-sm">Subscriber Directory &amp; Live Sessions</h3>
              <p className="text-slate-400 text-xs">
                Live Supabase subscriber accounts synced with active MikroTik RouterOS sessions.
              </p>
            </div>
            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2.5" />
              <input
                type="text"
                value={searchSubscriber}
                onChange={(e) => {
                  setSearchSubscriber(e.target.value);
                  setSubPage(1);
                }}
                placeholder="Search name, PPPoE user, area..."
                className="w-full bg-slate-950 border border-slate-700 rounded-lg pl-8 pr-3 py-1.5 text-xs text-white focus:outline-none focus:border-cyan-500 font-mono"
              />
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2.5 px-3">Subscriber</th>
                  <th className="py-2.5 px-3">PPPoE User</th>
                  <th className="py-2.5 px-3">Active IP / Uptime</th>
                  <th className="py-2.5 px-3">Area Node</th>
                  <th className="py-2.5 px-3">Balance Due</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3 text-right">Control Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {displayedSubscribers.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-500">
                      No subscribers match this search or sector filter.
                    </td>
                  </tr>
                ) : (
                  displayedSubscribers.map((sub) => {
                    const subKey = (sub?.username || '').trim().toLowerCase();
                    const liveSess = liveSessionByUsername[subKey];
                    const isOnline = Boolean(liveSess);
                    const dueBal = dueBalanceByUsername[subKey] || 0;
                    const acctStatus = (sub?.account_status || 'ACTIVE').toUpperCase();

                    return (
                      <tr key={sub.id} className="hover:bg-slate-800/30">
                        <td className="py-2 px-3 font-sans">
                          <div className="font-bold text-white">{sub.full_name}</div>
                          {sub.phone && (
                            <a href={`tel:${formatTelPhone(sub.phone)}`} className="text-[10px] text-cyan-400 hover:underline font-mono">
                              {sub.phone}
                            </a>
                          )}
                        </td>
                        <td className="py-2 px-3 text-cyan-400">{sub.username}</td>
                        <td className="py-2 px-3 text-slate-300">
                          {liveSess ? (
                            <div>
                              <span className="text-emerald-300">{liveSess.address || 'Connected'}</span>
                              {liveSess.uptime && (
                                <span className="text-[10px] text-slate-500 block">{liveSess.uptime}</span>
                              )}
                            </div>
                          ) : (
                            <span className="text-slate-500">Offline</span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-slate-400">{sub.area || 'Unassigned'}</td>
                        <td className="py-2 px-3 font-bold">
                          <span className={dueBal > 0 ? 'text-rose-400' : 'text-emerald-400'}>
                            {formatCurrency(dueBal)}
                          </span>
                        </td>
                        <td className="py-2 px-3">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                              isOnline
                                ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                                : acctStatus === 'EXPIRED' || acctStatus === 'SUSPENDED'
                                ? 'bg-rose-950 text-rose-300 border border-rose-800'
                                : 'bg-slate-800 text-slate-400'
                            }`}
                          >
                            {isOnline ? 'ONLINE' : acctStatus}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            <FeatureGate
                              feature="manager_edit_subscribers"
                              role={activeManager?.role === 'ADMIN' ? 'ADMIN' : 'MANAGER'}
                              mode="disable"
                            >
                              <button
                                onClick={() => {
                                  setEditingSubscriber(sub);
                                  setEditPhone(sub.phone || '');
                                  setEditAddress(sub.address || '');
                                  setEditArea(sub.area || '');
                                }}
                                className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 text-[11px] font-sans font-bold flex items-center gap-1 transition cursor-pointer"
                                title="Edit Subscriber Profile"
                              >
                                <Edit className="w-3 h-3" />
                                <span>Edit</span>
                              </button>
                            </FeatureGate>

                            <FeatureGate
                              feature="manager_routeros_active_kick"
                              role={activeManager?.role === 'ADMIN' ? 'ADMIN' : 'MANAGER'}
                              mode="disable"
                            >
                              <button
                                onClick={() => handleKickUserSession(sub)}
                                disabled={kickingUsername === sub.username || !isOnline}
                                className="px-2 py-1 rounded bg-rose-950/80 hover:bg-rose-900 disabled:opacity-40 text-rose-300 border border-rose-800 text-[11px] font-sans font-bold flex items-center gap-1 transition cursor-pointer"
                                title="Force Disconnect PPPoE Session on RouterOS"
                              >
                                <Power className="w-3 h-3" />
                                <span>{kickingUsername === sub.username ? 'Kicking...' : 'Kick'}</span>
                              </button>
                            </FeatureGate>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {filteredSubscribers.length > pageSize && (
            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-800 font-mono text-xs">
              <span className="text-slate-400">
                Showing {displayedSubscribers.length} of {filteredSubscribers.length} subscribers
              </span>
              <div className="flex items-center gap-2">
                {!showAllSubscribers && (
                  <>
                    <button
                      type="button"
                      onClick={() => setSubPage((p) => Math.max(1, p - 1))}
                      disabled={clampedSubPage <= 1}
                      className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 cursor-pointer"
                    >
                      Prev
                    </button>
                    <span className="text-slate-400">
                      Page {clampedSubPage} / {totalSubPages}
                    </span>
                    <button
                      type="button"
                      onClick={() => setSubPage((p) => Math.min(totalSubPages, p + 1))}
                      disabled={clampedSubPage >= totalSubPages}
                      className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 cursor-pointer"
                    >
                      Next
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setShowAllSubscribers((v) => !v)}
                  className="px-2.5 py-1 rounded bg-cyan-950 hover:bg-cyan-900 text-cyan-300 border border-cyan-800 font-bold cursor-pointer"
                >
                  {showAllSubscribers ? 'Paginate (50/page)' : `Show All (${filteredSubscribers.length})`}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Subtab 3: Live Supabase Agent Cash Recovery */}
      {activeSubTab === 'agent_cash' && (
        <FeatureGate
          feature="manager_view_billing_revenue"
          role={activeManager?.role === 'ADMIN' ? 'ADMIN' : 'MANAGER'}
          mode="banner"
          disabledMessage="Detailed revenue, collection figures, and agent cash handovers are hidden for this role by Administrator policy."
        >
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg space-y-4">
            <div>
              <h3 className="font-bold text-white text-sm">Field Agent Cash Recovery Status</h3>
              <p className="text-slate-400 text-xs">
                Live balance computed directly from Supabase <code className="text-cyan-400">payment_transactions</code> &amp; <code className="text-cyan-400">agent_cash_transactions</code>.
              </p>
            </div>

            {scopedAgents.length === 0 ? (
              <div className="py-8 text-center text-slate-500 font-mono text-xs">
                No field agents found for this area filter.
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                {scopedAgents.map((agent) => {
                  const fin = agentFinancials[agent.id] || {
                    cashInHand: 0,
                    collectedInPeriod: 0,
                    handedOverInPeriod: 0,
                    openTickets: 0,
                  };
                  return (
                    <div key={agent.id} className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-white text-sm font-sans">{agent.full_name}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-cyan-950 text-cyan-300 font-mono">
                          {agent.area || 'Field'}
                        </span>
                      </div>
                      <div className="flex justify-between font-mono text-xs tabular-nums pt-1 border-t border-slate-800">
                        <span className="text-slate-400">Cash in Hand (Vault):</span>
                        <span className="text-cyan-300 font-bold">{formatCurrency(Math.max(0, fin.cashInHand))}</span>
                      </div>
                      <div className="flex justify-between font-mono text-xs tabular-nums">
                        <span className="text-slate-400">Collected ({describeDateFilter(dateFilter)}):</span>
                        <span className="text-emerald-400 font-bold">{formatCurrency(fin.collectedInPeriod)}</span>
                      </div>
                      <div className="flex justify-between font-mono text-xs tabular-nums">
                        <span className="text-slate-400">Handed Over ({describeDateFilter(dateFilter)}):</span>
                        <span className="text-purple-300 font-bold">{formatCurrency(fin.handedOverInPeriod)}</span>
                      </div>
                      <div className="flex justify-between font-mono text-xs text-slate-500">
                        <span>Phone:</span>
                        <span>{agent.phone || 'Not set'}</span>
                      </div>

                      <div className="flex items-center gap-2 pt-2">
                        <button
                          type="button"
                          onClick={() => setSelectedAgentLedger(agent)}
                          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 font-bold text-xs transition cursor-pointer whitespace-nowrap"
                        >
                          360&deg; Ledger
                        </button>

                        <FeatureGate
                          feature="manager_manual_cash_approval"
                          role={activeManager?.role === 'ADMIN' ? 'ADMIN' : 'MANAGER'}
                          mode="disable"
                        >
                          <button
                            onClick={() => handleApproveHandover(agent, fin.cashInHand)}
                            disabled={fin.cashInHand <= 0 || approvingAgentId === agent.id}
                            className="flex-1 py-1.5 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-slate-950 font-bold text-xs flex items-center justify-center gap-1.5 transition cursor-pointer"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>
                              {approvingAgentId === agent.id ? 'Recording...' : 'Approve Handover'}
                            </span>
                          </button>
                        </FeatureGate>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Field Agent Audit Ledger Table (Verified PostgreSQL Persistence + Edit Modal) */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-800 pb-3">
              <div>
                <h3 className="font-bold text-white text-sm flex items-center gap-2">
                  <FileText className="w-4 h-4 text-cyan-400 shrink-0" />
                  <span>Field Agent Audit Ledger ({unifiedAuditLedger.length})</span>
                </h3>
                <p className="text-slate-400 text-xs mt-0.5">
                  Every edit executes a verified Supabase <code className="text-cyan-400">.update().eq(&#39;id&#39;).select()</code> commit and re-fetches fresh totals from PostgreSQL.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                <div className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800">
                  <span className="text-slate-400">Cash in Hand: </span>
                  <strong className="text-cyan-300 tabular-nums">
                    {formatCurrency(totalAgentCashInHand)}
                  </strong>
                </div>
                <div className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800">
                  <span className="text-slate-400">Total Collected: </span>
                  <strong className="text-emerald-400 tabular-nums">
                    {formatCurrency(databaseLedgerTotals.totalCollected)}
                  </strong>
                </div>
                <div className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800">
                  <span className="text-slate-400">Billed MRR: </span>
                  <strong className="text-amber-300 tabular-nums">
                    {formatCurrency(databaseLedgerTotals.billedRevenueMrr)}
                  </strong>
                </div>
              </div>
            </div>

            {ledgerSchemaNotice && (
              <div className="p-3 rounded-xl bg-amber-950/50 border border-amber-700 text-amber-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <span>
                  Dedicated audit columns (<code className="text-white">previous_amount</code>, <code className="text-white">edited_by</code>, <code className="text-white">edited_at</code>) are missing in PostgreSQL — audit trail was persisted inside <code className="text-white">notes</code>. Run migration SQL for dedicated columns.
                </span>
                <button
                  type="button"
                  onClick={handleCopyLedgerSql}
                  className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold inline-flex items-center gap-1.5 transition cursor-pointer shrink-0"
                >
                  {copiedLedgerSql ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedLedgerSql ? 'Copied SQL' : 'Copy RLS & Audit SQL'}</span>
                </button>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={ledgerSearch}
                  onChange={(e) => setLedgerSearch(e.target.value)}
                  placeholder="Search agent, subscriber, invoice #, or remarks..."
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg pl-8 pr-3 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500 font-mono"
                />
              </div>

              <select
                value={ledgerAgentFilter}
                onChange={(e) => setLedgerAgentFilter(e.target.value)}
                className="bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-200 font-mono focus:outline-none focus:border-cyan-500 cursor-pointer"
              >
                <option value="ALL">All Field Agents</option>
                {agents.map((ag) => (
                  <option key={ag.id} value={ag.id}>
                    {ag.full_name} (@{ag.username})
                  </option>
                ))}
              </select>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left font-mono text-xs tabular-nums">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400 text-[11px] uppercase">
                    <th className="py-2.5 px-3">Date / Time</th>
                    <th className="py-2.5 px-3">Type / Source</th>
                    <th className="py-2.5 px-3 font-sans">Subscriber / Ref</th>
                    <th className="py-2.5 px-3 font-sans">Field Agent</th>
                    <th className="py-2.5 px-3">Method / Channel</th>
                    <th className="py-2.5 px-3 text-right">Amount</th>
                    <th className="py-2.5 px-3 font-sans">Remarks &amp; Audit</th>
                    <th className="py-2.5 px-3 text-right font-sans">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {unifiedAuditLedger.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-8 text-center text-slate-500 font-sans">
                        No Field Agent Audit Ledger entries match the selected filters.
                      </td>
                    </tr>
                  ) : (
                    unifiedAuditLedger.map((row) => (
                      <tr key={row.uid} className="hover:bg-slate-950/60 transition">
                        <td className="py-2.5 px-3 text-slate-400 whitespace-nowrap">
                          {row.collectedAt ? new Date(row.collectedAt).toLocaleString() : '—'}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                              row.entryType === 'COLLECTION'
                                ? 'bg-emerald-950 border-emerald-700 text-emerald-300'
                                : row.entryType === 'CASH_HANDOVER'
                                ? 'bg-cyan-950 border-cyan-700 text-cyan-300'
                                : 'bg-amber-950 border-amber-700 text-amber-300'
                            }`}
                          >
                            {row.entryType.replace(/_/g, ' ')}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 font-sans">
                          {row.subscriberUsername ? (
                            <div className="font-bold text-cyan-300 font-mono">
                              @{row.subscriberUsername}
                            </div>
                          ) : (
                            <div className="text-slate-300">Vault / Staff Entry</div>
                          )}
                          {row.invoiceNo && (
                            <div className="text-[10px] font-mono text-slate-500">
                              #{row.invoiceNo}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 font-sans text-white font-semibold">
                          {row.agentName}
                        </td>
                        <td className="py-2.5 px-3 text-slate-300">
                          {row.paymentMethod}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          <div className="font-bold text-emerald-400">
                            {formatCurrency(row.amount)}
                          </div>
                          {row.previousAmount !== null && row.previousAmount !== undefined && (
                            <div className="text-[10px] text-amber-300">
                              Prev: {formatCurrency(row.previousAmount)}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 font-sans max-w-xs">
                          <div className="text-slate-300 truncate">{row.remarks || '—'}</div>
                          {row.editedBy && (
                            <div className="text-[10px] font-mono text-cyan-400 truncate">
                              Edited by {row.editedBy}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setEditingLedgerEntry(row)}
                              className="px-2.5 py-1 rounded-lg bg-blue-950/70 hover:bg-blue-900/80 text-blue-300 border border-blue-800/80 font-semibold text-xs inline-flex items-center gap-1 transition cursor-pointer"
                            >
                              <Edit className="w-3 h-3" />
                              <span>Edit</span>
                            </button>
                            {isMasterAdmin && (
                              <button
                                type="button"
                                onClick={() => setDeletingLedgerEntry(row)}
                                className="px-2.5 py-1 rounded-lg bg-rose-950/70 hover:bg-rose-900/80 text-rose-300 border border-rose-800/80 font-semibold text-xs inline-flex items-center gap-1 transition cursor-pointer"
                                title="Delete ledger entry (Master Admin)"
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>Delete</span>
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </FeatureGate>
      )}

      {/* Subtab 4: Outages & Fiber Breaks */}
      {activeSubTab === 'outages' && (
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="font-bold text-white text-sm">Fiber Outage Incidents &amp; Splice Teams</h3>
              <p className="text-slate-400 text-xs">
                Acknowledge line fractures, assign emergency field teams, and trigger restoration.
              </p>
            </div>
            {perms.outage_broadcast && (
              <button
                onClick={onOpenOutageModal}
                className="bg-rose-600 hover:bg-rose-500 text-white font-bold px-3 py-1.5 rounded-lg text-xs flex items-center gap-1.5 transition cursor-pointer"
              >
                <AlertTriangle className="w-3.5 h-3.5" />
                <span>Broadcast Outage Alert</span>
              </button>
            )}
          </div>

          <div className="space-y-3">
            {scopedOutages.length === 0 ? (
              <div className="py-8 text-center text-slate-500 font-mono text-xs bg-slate-950 border border-slate-800 rounded-xl">
                No active fiber outages recorded. All child area nodes under {PARENT_FLEET_ROUTER} are healthy.
              </div>
            ) : (
              scopedOutages.map((outage) => {
                const areaSubCount = subscribers.filter(
                  (s) => (s?.area || '').toLowerCase() === (outage?.areaNode || '').toLowerCase()
                ).length;

                return (
                  <div
                    key={outage.id}
                    className="bg-slate-950 border border-slate-800 rounded-xl p-4 flex flex-col md:flex-row items-start md:items-center justify-between gap-3"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span
                          className={`px-2 py-0.5 rounded font-mono font-bold text-[10px] uppercase ${
                            outage.status === 'active'
                              ? 'bg-rose-950 text-rose-300 border border-rose-800'
                              : outage.status === 'splicing' || outage.status === 'testing'
                              ? 'bg-amber-950 text-amber-300 border border-amber-800'
                              : 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                          }`}
                        >
                          {outage.status}
                        </span>
                        <span className="font-bold text-white">{outage.areaNode}</span>
                        <span className="text-slate-500 text-[10px] font-mono">
                          ({areaSubCount || outage.affectedCustomersCount || 0} Subscribers Impacted)
                        </span>
                      </div>
                      <p className="text-slate-400 text-xs">{outage.cause || 'Physical optical trunk fracture detected.'}</p>
                      <div className="flex items-center gap-3 text-[10px] font-mono text-slate-500">
                        <span>Started: {new Date(outage.startTime).toLocaleTimeString()}</span>
                        <span>&bull;</span>
                        <span>
                          Title: <strong className="text-cyan-400">{outage.title}</strong>
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      {outage.status === 'active' && (
                        <button
                          onClick={() => updateOutage(outage.id, { status: 'splicing' })}
                          className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-slate-950 font-bold font-mono transition cursor-pointer"
                        >
                          Acknowledge &amp; Dispatch
                        </button>
                      )}
                      {outage.status !== 'resolved' && (
                        <button
                          onClick={() => resolveOutage(outage.id, 'Resolved by NOC Operations Manager')}
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold font-mono transition cursor-pointer"
                        >
                          Mark Resolved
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

      {/* Subtab 5: OLT Optical Telemetry (Strict real data / clean empty state) */}
      {activeSubTab === 'olt_telemetry' && (
        <FeatureGate
          feature="manager_olt_optical_telemetry"
          role={activeManager?.role === 'ADMIN' ? 'ADMIN' : 'MANAGER'}
          mode="banner"
          disabledMessage="OLT Optical Telemetry and GPON port diagnostics are disabled for this role by Administrator policy."
        >
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-bold text-white text-sm">VSOL OLT Optical Port Telemetry &amp; Signal Levels</h3>
                <p className="text-slate-400 text-xs">
                  GPON PON port optical status and active ONU attenuation.
                </p>
              </div>
              <span
                className={`px-2.5 py-1 rounded text-[11px] font-mono font-bold border ${
                  validOnus.length > 0
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                    : 'bg-slate-950 text-slate-400 border-slate-800'
                }`}
              >
                {validOnus.length > 0 ? 'SNMP v2c Online' : 'No OLT Polled'}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 font-mono">
              <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 space-y-1">
                <span className="text-[10px] text-slate-400 uppercase block">Total ONUs Tracked</span>
                <span className="text-2xl font-bold text-cyan-400">{validOnus.length} ONUs</span>
                <span className="text-[10px] text-slate-500 block">Live GPON PON Ports</span>
              </div>
              <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 space-y-1">
                <span className="text-[10px] text-slate-400 uppercase block">Average Rx Power</span>
                <span className="text-2xl font-bold text-emerald-400">
                  {averageRxDbm ? `${averageRxDbm} dBm` : 'N/A'}
                </span>
                <span className="text-[10px] text-slate-500 block">Optimal Range (-14 to -24 dBm)</span>
              </div>
              <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 space-y-1">
                <span className="text-[10px] text-slate-400 uppercase block">Degraded / Critical Signals</span>
                <span className="text-2xl font-bold text-amber-400">
                  {validOnus.filter((o) => (o.rxPowerDbm || 0) < -25).length} ONUs
                </span>
                <span className="text-[10px] text-slate-500 block">High Attenuation Alerts</span>
              </div>
            </div>

            {validOnus.length === 0 ? (
              <div className="py-8 text-center text-slate-500 font-mono text-xs bg-slate-950 border border-slate-800 rounded-xl">
                No VSOL OLT ONU telemetry devices connected yet. Configure an OLT in VSOL OLT Studio to view live optical dBm signals.
              </div>
            ) : (
              <div className="overflow-x-auto pt-2">
                <table className="w-full text-left font-mono text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400">
                      <th className="py-2 px-3">ONU Device</th>
                      <th className="py-2 px-3">Subscriber</th>
                      <th className="py-2 px-3">PON Port</th>
                      <th className="py-2 px-3">Rx Power (dBm)</th>
                      <th className="py-2 px-3">Optical Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {validOnus.map((onu) => {
                      const rx = onu.rxPowerDbm || 0;
                      const isGood = rx > -24 && rx < -14;
                      const isWarn = rx <= -24 && rx >= -27;

                      return (
                        <tr key={onu.id} className="hover:bg-slate-800/30">
                          <td className="py-2 px-3 font-bold text-white">{onu.model}</td>
                          <td className="py-2 px-3 text-cyan-400 font-sans">{onu.customerName}</td>
                          <td className="py-2 px-3 text-slate-300">PON {onu.ponPort || '1/1'}</td>
                          <td className="py-2 px-3 font-bold">
                            <span
                              className={
                                isGood
                                  ? 'text-emerald-400'
                                  : isWarn
                                  ? 'text-amber-400'
                                  : 'text-rose-400'
                              }
                            >
                              {rx.toFixed(1)} dBm
                            </span>
                          </td>
                          <td className="py-2 px-3">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                isGood
                                  ? 'bg-emerald-950 text-emerald-300'
                                  : isWarn
                                  ? 'bg-amber-950 text-amber-300'
                                  : 'bg-rose-950 text-rose-300'
                              }`}
                            >
                              {isGood ? 'OPTIMAL' : isWarn ? 'WARNING' : 'CRITICAL'}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </FeatureGate>
      )}

      {/* Subtab 6: Daily Payment, Expense & Collection Report */}
      {activeSubTab === 'daily_cash' && (
        <DailyCashReportView
          currentUser={activeManager}
          currentRole={isMasterAdmin ? 'ADMIN' : 'MANAGER'}
        />
      )}

      {/* Edit Subscriber Modal (Persisted to Supabase portal_users + AreaNodeSelector) */}
      {editingSubscriber && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto">
          <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-slate-900 border border-slate-800 p-4 sm:p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <h3 className="font-bold text-white text-sm">
                Edit Subscriber: {editingSubscriber.full_name} (@{editingSubscriber.username})
              </h3>
              <button
                onClick={() => setEditingSubscriber(null)}
                className="text-slate-400 hover:text-white text-lg cursor-pointer"
              >
                &times;
              </button>
            </div>

            <div className="space-y-3 font-mono">
              <div>
                <label className="block text-slate-400 text-[11px] mb-1">Contact Phone</label>
                <input
                  type="text"
                  value={editPhone}
                  onChange={(e) => setEditPhone(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-white text-xs focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div>
                <label className="block text-slate-400 text-[11px] mb-1">Physical Address</label>
                <input
                  type="text"
                  value={editAddress}
                  onChange={(e) => setEditAddress(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-white text-xs focus:outline-none focus:border-cyan-500"
                />
              </div>

              <AreaNodeSelector
                value={editArea}
                onChange={setEditArea}
                areas={networkAreas}
                onAreasUpdated={setNetworkAreas}
                label="Area / Child Node"
              />
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-800">
              <button
                onClick={() => setEditingSubscriber(null)}
                className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 font-bold hover:bg-slate-700 transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveSubscriberEdit}
                disabled={isSavingSub}
                className="px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold transition cursor-pointer disabled:opacity-50"
              >
                {isSavingSub ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </div>
        </div>
      )}

      <EditLedgerEntryModal
        entry={editingLedgerEntry}
        agents={agents}
        editedBy={`${managerName} (@${managerUsername})`}
        onClose={() => setEditingLedgerEntry(null)}
        onErrorToast={(errMsg) => showToast(`❌ ${errMsg}`, 'error')}
        onVerifiedSuccess={async (result) => {
          if (result.auditColumnsMissingInSchema) {
            setLedgerSchemaNotice(true);
          }
          await fetchOperationsData(true);
          showToast('Ledger entry updated & agent cash balance recalculated.', 'success');
        }}
      />

      <DeleteLedgerEntryModal
        entry={deletingLedgerEntry}
        actorRole={activeManager?.role || ''}
        onClose={() => setDeletingLedgerEntry(null)}
        onErrorToast={(errMsg) => showToast(`❌ ${errMsg}`, 'error')}
        onVerifiedDelete={async (_result, deletedEntry) => {
          if (deletedEntry.sourceTable === 'agent_cash_transactions') {
            setCashLedger((prev) => prev.filter((item) => String(item.id) !== deletedEntry.recordId));
          } else if (deletedEntry.sourceTable === 'payment_transactions') {
            setPaymentTxns((prev) => prev.filter((item) => String(item.id) !== deletedEntry.recordId));
          } else if (deletedEntry.sourceTable === 'recovery_ledger') {
            setRecoveryLedgerRows((prev) => prev.filter((item) => String(item.id) !== deletedEntry.recordId));
          }
          await fetchOperationsData(true);
          showToast('Ledger entry deleted & agent cash balance recalculated.', 'success');
        }}
      />

      <AreaNodeManagerModal
        isOpen={isAreaManagerOpen}
        onClose={() => setIsAreaManagerOpen(false)}
        onAreasUpdated={(updated) => {
          setNetworkAreas(updated);
          fetchOperationsData();
        }}
      />

      <EditTicketModal
        ticket={editingTicket}
        isOpen={Boolean(editingTicket)}
        onClose={() => setEditingTicket(null)}
        onTicketUpdated={() => {
          fetchOperationsData();
          showToast('Complaint ticket updated cleanly.', 'success');
        }}
      />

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
                    setTickets((prev) => prev.filter((t) => t.id !== deletingTicket.id));
                    setDeletingTicket(null);
                    showToast(`Complaint ${deletingTicket.ticket_no} deleted.`, 'success');
                  } catch (err: any) {
                    showToast(err?.message || 'Failed to delete complaint.', 'error');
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
    </div>
  );
};
