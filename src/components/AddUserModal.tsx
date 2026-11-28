import React, { useState, useEffect } from 'react';
import {
  X,
  Server,
  UserPlus,
  Lock,
  Key,
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Copy,
  Check,
  Globe,
  Radio,
  RefreshCw,
  Calendar,
  Clock,
  Hourglass,
  ShieldAlert,
  DollarSign,
} from 'lucide-react';
import { useISP } from '../context/ISPContext';
import { useSubscribers } from '../hooks/useSubscribers';
import { supabase, SupabasePortalUser } from '../services/supabaseClient';
import { createAgentCommission } from '../services/erpInventoryService';
import { getStoredUser } from '../lib/auth';
import {
  buildOwnershipStamp,
  checkAndDeductResellerWallet,
  filterFieldAgentsForUser,
  isResellerUser,
  refundResellerWallet,
  resolveActiveResellerIdForSubscriber,
  stampOwnershipOnPortalUserAndInvoices,
  WalletGatePreviewResult,
} from '../lib/resellerEngine';
import { ResellerWalletGatePreview } from './ResellerWalletGatePreview';
import { safeResponseJson } from '../lib/safeFetch';
import { saveUnifiedPortalUser } from '../lib/userRepository';
import { AreaNodeSelector } from './AreaNodeSelector';
import {
  fetchNetworkAreas,
  resolveAreaFromUsername,
  NetworkAreaNode,
  NETWORK_AREAS_UPDATED_EVENT,
} from '../lib/billingAndNetwork';
import { getBandwidthProfiles } from '../services/apiClient';
import {
  fetchMikrotikPppProfiles,
  provisionPppoeSecretRest,
  fetchMikrotikPppSecrets,
  fetchMikrotikLiveTelemetry,
} from '../services/mikrotikRestClient';
import {
  formatRouterOSSchedule,
  calculateRemainingTime,
  parseMikrotikComment,
} from '../services/mikrotikSubscriberSync';
import {
  formatPackagePlanOptionLabel,
  getCachedPackageTariffs,
  loadPackageTariffsFromSupabase,
  resolveMatchedMonthlyFeeForPackage,
} from '../lib/packageTariffs';
import { resolvePkrTariffForProfile } from '../lib/mikrotikProfileSync';

export type ValidityPreset = '2_hours' | '1_day' | '3_days' | '7_days' | '1_month' | 'custom';

const getTodayFormatted = () => new Date().toISOString().split('T')[0];

const calculateExpiry = (startDateStr: string, days: number): string => {
  const base = new Date(startDateStr);
  if (isNaN(base.getTime())) return startDateStr;
  base.setDate(base.getDate() + Number(days));
  return base.toISOString().split('T')[0];
};

interface AddUserModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (userData: any) => void;
}

interface DynamicProfile {
  id: string;
  name: string;
  localAddress?: string;
  remoteAddress?: string;
  rateLimit?: string;
}

export const AddUserModal: React.FC<AddUserModalProps> = ({ isOpen, onClose, onSuccess }) => {
  const {
    routers,
    selectedRouterId,
    packages,
    fetchCustomersFromDb,
    syncSelectedRouterNow,
    dynamicPppProfiles,
    bandwidthProfiles,
    profilePriceMap,
  } = useISP();
  const { provisionSubscriber } = useSubscribers();

  const [freshTariffMap, setFreshTariffMap] = useState<Record<string, number>>(() =>
    getCachedPackageTariffs()
  );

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

  const effectiveTariffMap = React.useMemo(
    () => ({ ...freshTariffMap, ...(profilePriceMap || {}) }),
    [freshTariffMap, profilePriceMap]
  );

  const [routerId, setRouterId] = useState(selectedRouterId || (routers[0]?.id || ''));
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('fiber1234');
  const [service, setService] = useState('pppoe');
  const [profile, setProfile] = useState('');
  const [monthlyFee, setMonthlyFee] = useState<number>(2000);
  const [assignedAgentId, setAssignedAgentId] = useState('');
  const [remoteIp, setRemoteIp] = useState('');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('+92 ');
  const [address, setAddress] = useState('');
  const [networkAreas, setNetworkAreas] = useState<NetworkAreaNode[]>([]);
  const [areaNode, setAreaNode] = useState('Baza Mohallah');
  const [ponPort, setPonPort] = useState('PON-01');
  const [feederLine, setFeederLine] = useState('Feeder-North-01');
  const [cnic, setCnic] = useState('');
  const [portalAgents, setPortalAgents] = useState<SupabasePortalUser[]>([]);
  const [referredByAgentId, setReferredByAgentId] = useState('');
  const [commissionAmount, setCommissionAmount] = useState('500');

  useEffect(() => {
    const loadAreas = () => {
      fetchNetworkAreas().then(setNetworkAreas).catch(() => {});
    };
    loadAreas();
    window.addEventListener(NETWORK_AREAS_UPDATED_EVENT, loadAreas);
    return () => window.removeEventListener(NETWORK_AREAS_UPDATED_EVENT, loadAreas);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const activeUser = getStoredUser();
    supabase
      .from('portal_users')
      .select('*')
      .order('full_name', { ascending: true })
      .then(({ data }) => {
        if (Array.isArray(data)) {
          const allRows = data as SupabasePortalUser[];
          const scoped = filterFieldAgentsForUser(allRows, activeUser, {
            allPortalUsers: allRows,
          });
          setPortalAgents(scoped);
          setAssignedAgentId((prev) =>
            prev && scoped.some((a) => a.id === prev) ? prev : ''
          );
        }
      });
  }, [isOpen]);

  const handleUsernameChange = (rawVal: string) => {
    const clean = rawVal.toLowerCase().replace(/[^a-z0-9_.-]/g, '');
    setUsername(clean);
    const matchedArea = resolveAreaFromUsername(clean, networkAreas);
    if (matchedArea) {
      setAreaNode(matchedArea);
    }
  };

  const handleProfileChange = (nextProf: string, selectedOptionLabel?: string) => {
    setProfile(nextProf);
    if (!nextProf) return;
    const fallbackTariff = resolvePkrTariffForProfile(nextProf, {
      profilePriceMap: effectiveTariffMap,
      packages,
    });
    const matched = resolveMatchedMonthlyFeeForPackage({
      profileName: nextProf,
      optionLabel: selectedOptionLabel,
      tariffMap: effectiveTariffMap,
      fallbackPrice: fallbackTariff.pricePkr,
    });
    if (matched.pricePkr > 0) {
      setMonthlyFee(matched.pricePkr);
    }
  };

  // Subscriber Package Lifecycle state with Router-Level Auto-Expiration
  const [creationDate, setCreationDate] = useState<string>(getTodayFormatted());
  const [validityPreset, setValidityPreset] = useState<ValidityPreset>('1_month');
  const [customDateTime, setCustomDateTime] = useState<string>(() => {
    const d = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}T${hh}:${min}`;
  });
  const [expiredPool, setExpiredPool] = useState<string>('EXPIRED-POOL');
  const [schedulerWarning, setSchedulerWarning] = useState<string | null>(null);

  // Compute exact target expiry Date object based on selected preset or custom datetime
  const targetExpiryDateObj = React.useMemo(() => {
    if (validityPreset === '2_hours') {
      return new Date(Date.now() + 2 * 60 * 60 * 1000);
    }
    if (validityPreset === '1_day') {
      return new Date(Date.now() + 24 * 60 * 60 * 1000);
    }
    if (validityPreset === '3_days') {
      return new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    }
    if (validityPreset === '7_days') {
      return new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    }
    if (validityPreset === '1_month') {
      return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    }
    if (validityPreset === 'custom') {
      const parsed = new Date(customDateTime);
      return isNaN(parsed.getTime()) ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) : parsed;
    }
    return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  }, [validityPreset, customDateTime]);

  // Accurate RouterOS v7 scheduler timing
  const scheduleInfo = React.useMemo(() => {
    return formatRouterOSSchedule(targetExpiryDateObj);
  }, [targetExpiryDateObj]);

  // Live remaining countdown info
  const remainingInfo = React.useMemo(() => {
    return calculateRemainingTime(targetExpiryDateObj);
  }, [targetExpiryDateObj]);

  // Human-readable validity label for storage
  const computedValidityLabel = React.useMemo(() => {
    switch (validityPreset) {
      case '2_hours': return '2 Hours';
      case '1_day': return '1 Day';
      case '3_days': return '3 Days';
      case '7_days': return '7 Days';
      case '1_month': return '1 Month (30 Days)';
      case 'custom': return `Custom (${scheduleInfo.readable})`;
      default: return '1 Month';
    }
  }, [validityPreset, scheduleInfo]);

  // Computed validity days for legacy compatibility
  const validityDays = React.useMemo(() => {
    if (validityPreset === '1_month') return 30;
    const diffDays = Math.round((targetExpiryDateObj.getTime() - Date.now()) / (1000 * 60 * 60 * 24));
    return Math.max(1, diffDays);
  }, [validityPreset, targetExpiryDateObj]);

  const expiryDate = scheduleInfo.readable.split(' ')[0];

  // State for dynamic profiles fetched from MikroTik
  const [profiles, setProfiles] = useState<DynamicProfile[]>([]);
  const [isLoadingProfiles, setIsLoadingProfiles] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  // Submission state
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [successData, setSuccessData] = useState<any | null>(null);
  const [copiedSuccess, setCopiedSuccess] = useState(false);
  const [walletGateStatus, setWalletGateStatus] = useState<WalletGatePreviewResult | null>(null);
  const activeLoggedInUser = React.useMemo(() => getStoredUser(), [isOpen]);
  const activeResellerOwnerId = React.useMemo(
    () => resolveActiveResellerIdForSubscriber(null, activeLoggedInUser),
    [activeLoggedInUser]
  );

  // Sync selected router
  useEffect(() => {
    if (selectedRouterId) {
      setRouterId(selectedRouterId);
    } else if (routers[0]) {
      setRouterId(routers[0].id);
    }
  }, [selectedRouterId, routers]);

  // Fetch dynamic profiles from target router
  useEffect(() => {
    if (!isOpen) {
      setSuccessData(null);
      setSubmissionError(null);
      return;
    }

    const loadProfiles = async () => {
      setIsLoadingProfiles(true);
      setProfileError(null);

      try {
        // 1. Check live bandwidth profiles in context first
        if (bandwidthProfiles && bandwidthProfiles.length > 0) {
          setProfiles(bandwidthProfiles as any);
          const defaultProf =
            bandwidthProfiles.find((p) => p.name === 'default' || p.name === 'default-encryption')?.name ||
            bandwidthProfiles[0].name;
          if (!profile || !bandwidthProfiles.some((p: any) => p.name === profile)) {
            handleProfileChange(defaultProf);
          }
          return;
        }

        const targetRouter = routers.find((r) => r.id === routerId) || routers[0];
        // 2. Fetch PPPoE Bandwidth profiles from GET /api/mikrotik/ppp/profile (RouterOS v7)
        if (targetRouter) {
          const restResult = await fetchMikrotikPppProfiles(targetRouter);
          if (restResult.success && Array.isArray(restResult.profiles) && restResult.profiles.length > 0) {
            setProfiles(restResult.profiles);
            const defaultProf =
              restResult.profiles.find((p: any) => p.name === 'default' || p.name === 'default-encryption')?.name ||
              restResult.profiles[0].name;
            if (!profile || !restResult.profiles.some((p: any) => p.name === profile)) {
              handleProfileChange(defaultProf);
            }
            return;
          }
        }

        // 3. Fallback to dynamicPppProfiles from context if available
        if (dynamicPppProfiles && dynamicPppProfiles.length > 0) {
          setProfiles(dynamicPppProfiles);
          const defaultProf =
            dynamicPppProfiles.find((p) => p.name === 'default' || p.name === 'default-encryption')?.name ||
            dynamicPppProfiles[0].name;
          if (!profile || !dynamicPppProfiles.some((p: any) => p.name === profile)) {
            handleProfileChange(defaultProf);
          }
          return;
        }

        const profileRes = await getBandwidthProfiles(targetRouter);
        if (profileRes.success && Array.isArray(profileRes.profiles) && profileRes.profiles.length > 0) {
          setProfiles(profileRes.profiles);
          if (!profile || !profileRes.profiles.some((p: any) => p.name === profile)) {
            handleProfileChange(profileRes.profiles[0].name);
          }
        } else {
          // Fallback to configured bandwidth profiles
          const fallbackList: DynamicProfile[] = packages.map((pkg) => ({
            id: pkg.id,
            name: pkg.mikrotikProfile,
            rateLimit: `${pkg.uploadSpeedMbps}M/${pkg.downloadSpeedMbps}M`,
          }));
          setProfiles(fallbackList);
          if (fallbackList[0] && !profile) {
            handleProfileChange(fallbackList[0].name);
          }
        }
      } catch (err: any) {
        // Fallback to packages
        const fallbackList: DynamicProfile[] = packages.map((pkg) => ({
          id: pkg.id,
          name: pkg.mikrotikProfile,
          rateLimit: `${pkg.uploadSpeedMbps}M/${pkg.downloadSpeedMbps}M`,
        }));
        setProfiles(fallbackList);
        if (fallbackList[0] && !profile) {
          handleProfileChange(fallbackList[0].name);
        }
      } finally {
        setIsLoadingProfiles(false);
      }
    };

    loadProfiles();
  }, [isOpen, routerId, packages, dynamicPppProfiles]);

  if (!isOpen) return null;

  const currentRouter = routers.find((r) => r.id === routerId) || routers[0];

  const handleCopySuccess = () => {
    if (!successData) return;
    const credsText = `=== NETPULSE PPPoE SUBSCRIBER CREDENTIALS ===\nSubscriber: ${fullName || username}\nUsername: ${successData.username}\nPassword: ${successData.password}\nService: ${service.toUpperCase()}\nProfile: ${profile}\nStatic IP: ${remoteIp || 'Dynamic DHCP Pool'}\nRouter BNG: ${currentRouter?.name} (${currentRouter?.ipAddress})\nStatus: ACTIVE & PROVISIONED`;
    navigator.clipboard.writeText(credsText);
    setCopiedSuccess(true);
    setTimeout(() => setCopiedSuccess(null as any), 2500);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username || !password) {
      setSubmissionError('Please provide both username and password.');
      return;
    }

    setIsSubmitting(true);
    setSubmissionError(null);
    setSchedulerWarning(null);

    // New subscribers start on the Expiry Pool (PENDING_RECHARGE) by default.
    // Reseller wallet deduction runs atomically on Mark Paid or Manual Recharge (+31 days).
    const chargedAmount = 0;
    const chargedResellerId: string | null = null;
    const loggedInUser = getStoredUser();

    try {
      const selectedAgent = portalAgents.find((a) => a.id === assignedAgentId) || null;
      const res = await provisionSubscriber({
        username: username.trim(),
        password: password.trim(),
        fullName: fullName.trim() || username.trim(),
        phone: phone.trim(),
        address: address.trim(),
        areaNode,
        ponPort,
        feederLine,
        cnic: cnic.trim(),
        profile: profile || 'default',
        monthlyFee: Number(monthlyFee) > 0 ? Math.round(Number(monthlyFee)) : undefined,
        service: service || 'pppoe',
        remoteIp: remoteIp.trim() || undefined,
        creationDate,
        validityDays,
        validityPreset,
        validityLabel: computedValidityLabel,
        targetExpiryDate: targetExpiryDateObj,
        expiryDate: scheduleInfo.startDate,
        expiredPool,
        routerId,
        assignedAgentId: selectedAgent?.id || undefined,
        assignedAgentName: selectedAgent?.full_name || selectedAgent?.username || undefined,
        sendWhatsApp: true,
      });

      if ((res as any)?.success === false) {
        throw new Error((res as any)?.error || 'MikroTik PPPoE provisioning failed.');
      }

      const ownershipStamp = buildOwnershipStamp(loggedInUser);
      if (
        ownershipStamp.dealer_id ||
        ownershipStamp.sub_dealer_id ||
        ownershipStamp.created_by_id
      ) {
        const cleanUname = username.trim().toLowerCase();
        await stampOwnershipOnPortalUserAndInvoices(cleanUname, ownershipStamp, {
          updateInvoices: true,
        });
      }

      // Standardize: Save new user to USERS_STORAGE_KEY ('youthnet_portal_users')
      try {
        saveUnifiedPortalUser({
          username: username.trim(),
          password: password.trim(),
          role: 'CLIENT',
          fullName: fullName.trim() || username.trim(),
          phone: phone.trim(),
          area: areaNode || 'Sector G-11',
        });
      } catch (err) {
        console.warn('Failed saving to USERS_STORAGE_KEY:', err);
      }

      // Persist agent referral commission to Supabase if selected
      const commAmtNum = Number(commissionAmount) || 0;
      const refAgent = portalAgents.find((a) => a.id === referredByAgentId);
      if (refAgent && commAmtNum > 0) {
        try {
          const cleanUname = username.trim().toLowerCase();
          const { data: subRow } = await supabase
            .from('portal_users')
            .select('id')
            .ilike('username', cleanUname)
            .maybeSingle();

          await createAgentCommission({
            agent_id: refAgent.id,
            agent_name: refAgent.full_name || refAgent.username,
            subscriber_id: subRow?.id || null,
            subscriber_username: cleanUname,
            client_name: fullName.trim() || cleanUname,
            package_name: profile || 'default',
            commission_amount: commAmtNum,
            notes: `New PPPoE connection referred by ${refAgent.full_name || refAgent.username}`,
          });
        } catch (commErr) {
          console.warn('Could not insert agent commission:', commErr);
        }
      }

      if (res.schedulerWarning) {
        setSchedulerWarning(res.schedulerWarning);
      }

      setSuccessData({
        username: username.trim(),
        password: password.trim(),
        service,
        profile,
        remoteAddress: remoteIp.trim(),
        invoiceNumber: res.invoice?.invoiceNumber,
        invoiceAmount: res.invoice?.totalAmount,
        portalAccountCreated: true,
        recurringBilled: true,
        schedulerRegistered: res.schedulerRegistered,
        schedulerWarning: res.schedulerWarning,
        expiryDateReadable: scheduleInfo.readable,
        scheduleStartDate: scheduleInfo.startDate,
        scheduleStartTime: scheduleInfo.startTime,
        validityLabel: computedValidityLabel,
      });

      if (syncSelectedRouterNow) {
        await syncSelectedRouterNow().catch(() => {});
      }
      if (fetchCustomersFromDb) {
        await fetchCustomersFromDb();
      }
      if (onSuccess) {
        onSuccess(res);
      }
    } catch (err: any) {
      let refundNotice = '';
      if (chargedAmount > 0 && chargedResellerId) {
        const refundRes = await refundResellerWallet({
          resellerId: chargedResellerId,
          amount: chargedAmount,
          profileName: profile || 'default',
          subscriberUsername: username.trim(),
          performedBy: loggedInUser?.fullName || loggedInUser?.username || 'System Auto-Refund',
          reason: `Auto-refund: MikroTik provisioning failed for @${username.trim().toLowerCase()} (${err?.message || 'Router error'})`,
        });
        refundNotice = refundRes.ok
          ? ` Wallet automatically refunded Rs. ${chargedAmount.toLocaleString()}.`
          : ` Refund warning: ${refundRes.error || 'Please reconcile wallet.'}`;
      }
      setSubmissionError(
        `${err?.message || 'An unexpected error occurred during provisioning.'}${refundNotice}`
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto animate-fade-in">
      <div className="w-[95vw] sm:w-full max-w-lg sm:max-w-xl max-h-[90vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-slate-900 border border-slate-800 shadow-2xl shadow-cyan-950/30 flex flex-col">
        {/* Modal Header */}
        <div className="bg-slate-950 p-5 border-b border-slate-800 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-cyan-950 border border-cyan-800 text-cyan-400 rounded-xl">
              <UserPlus className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <span>Provision New PPPoE Subscriber</span>
                <span className="text-[10px] px-2 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800 font-mono">
                  Live RouterOS API
                </span>
              </h3>
              <p className="text-xs text-slate-400 font-mono mt-0.5">
                Target BRAS: <span className="text-cyan-400 font-bold">{currentRouter?.name}</span> ({currentRouter?.ipAddress}:{currentRouter?.apiPort})
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1 rounded-lg transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Modal Content */}
        <div className="p-5 overflow-y-auto space-y-4 text-xs font-sans">
          {/* Success Banner Card */}
          {successData && (
            <div className="bg-emerald-950/80 border border-emerald-700 rounded-xl p-4 space-y-3 animate-fade-in">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2.5 text-emerald-300 font-bold">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                  <div>
                    <span className="block text-sm text-white">Account created! You can now log in with these credentials.</span>
                    <span className="text-[11px] font-normal text-emerald-300/80">PPPoE Secret &amp; Client Portal credentials saved to <code className="bg-emerald-900/60 px-1 py-0.5 rounded font-mono text-emerald-200">youthnet_portal_users</code></span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleCopySuccess}
                  className="px-2.5 py-1 rounded bg-emerald-900 hover:bg-emerald-800 text-emerald-200 text-xs font-mono flex items-center gap-1.5 transition cursor-pointer"
                >
                  {copiedSuccess ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedSuccess ? 'Copied' : 'Copy Credentials'}</span>
                </button>
              </div>

              <div className="bg-slate-950/90 rounded-lg p-3 font-mono text-[11px] space-y-1 border border-emerald-800/60">
                <div className="flex justify-between">
                  <span className="text-slate-400">Username:</span>
                  <span className="text-cyan-300 font-bold">{successData.username}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Password:</span>
                  <span className="text-amber-300 font-bold">{successData.password}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Bandwidth Profile:</span>
                  <span className="text-emerald-300">{successData.profile}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Target Router:</span>
                  <span className="text-slate-200">{currentRouter?.name} ({currentRouter?.ipAddress})</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Created Date:</span>
                  <span className="text-slate-200">{creationDate}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Validity:</span>
                  <span className="text-cyan-300 font-bold">{successData.validityLabel || `${validityDays} Days`}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Expiry Date &amp; Time:</span>
                  <span className="text-amber-300 font-bold">{successData.expiryDateReadable || expiryDate}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">RouterOS Auto-Expiry:</span>
                  <span className={successData.schedulerRegistered ? "text-emerald-300 font-bold" : "text-amber-400 font-bold"}>
                    {successData.schedulerRegistered ? `Active (/system/scheduler exp-${successData.username})` : 'Registered on Secret comment'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Expired Isolation Pool:</span>
                  <span className="text-rose-300 font-mono">{expiredPool || '16.16.16.0/24'}</span>
                </div>
                {successData.remoteAddress && (
                  <div className="flex justify-between">
                    <span className="text-slate-400">Static Remote IP:</span>
                    <span className="text-indigo-300">{successData.remoteAddress}</span>
                  </div>
                )}
                {successData.invoiceNumber && (
                  <div className="flex justify-between border-t border-slate-800/80 pt-1 mt-1">
                    <span className="text-slate-400">First Monthly Invoice:</span>
                    <span className="text-emerald-300 font-bold">{successData.invoiceNumber}</span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-slate-400">Portal Client Profile:</span>
                  <span className="text-cyan-300 font-bold">Auto-Created &amp; Linked (@{successData.username})</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Recurring Billing:</span>
                  <span className="text-emerald-300">Enrolled (1st of Month Cycle)</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Optical Infrastructure:</span>
                  <span className="text-indigo-300 font-mono">{ponPort} &bull; {feederLine}</span>
                </div>
              </div>

              <p className="text-[11px] text-emerald-300/80">
                Record committed to physical MikroTik <code className="bg-emerald-950 px-1 py-0.5 rounded font-mono">/ppp secret add</code>, auto-enrolled in recurring MRR billing, and portal credentials issued.
              </p>
            </div>
          )}

          {/* Submission Error Banner */}
          {submissionError && (
            <div className="p-3.5 bg-rose-950/80 border border-rose-700 rounded-xl flex items-start gap-3 text-xs text-rose-200">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <div>
                <strong className="text-white block">RouterOS Provisioning Failed:</strong>
                <p className="text-rose-300 font-mono text-[11px] mt-0.5">{submissionError}</p>
                <p className="text-rose-400/80 text-[10px] mt-1">
                  Ensure the router is reachable, the credentials are valid, and the username is not already registered in <code className="bg-rose-900/40 px-1 rounded">/ppp secret</code>.
                </p>
              </div>
            </div>
          )}

          {/* Non-Blocking Scheduler Warning Banner */}
          {schedulerWarning && (
            <div className="p-3.5 bg-amber-950/80 border border-amber-700 rounded-xl flex items-start gap-3 text-xs text-amber-200 animate-fade-in">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div>
                <strong className="text-white block">RouterOS Scheduler Notice:</strong>
                <p className="text-amber-300 font-mono text-[11px] mt-0.5">{schedulerWarning}</p>
                <p className="text-amber-400/80 text-[10px] mt-1">
                  The user was successfully created in <code className="bg-amber-900/40 px-1 rounded">/ppp/secret</code>. Expiration dates are safely stored on the router and handled by system sync.
                </p>
              </div>
            </div>
          )}

          {/* Form */}
          <form onSubmit={handleSubmit} className="space-y-4">
            {/* Target MikroTik Router Selector */}
            <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-slate-300 font-medium flex items-center gap-1.5">
                  <Server className="w-3.5 h-3.5 text-cyan-400" />
                  <span>Target MikroTik Router (BNG / BRAS)</span>
                </label>
                <span className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded ${
                  currentRouter?.status === 'online'
                    ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                    : 'bg-rose-950 text-rose-300 border border-rose-800'
                }`}>
                  {currentRouter?.status?.toUpperCase() || 'UNKNOWN'}
                </span>
              </div>
              <select
                value={routerId}
                onChange={(e) => setRouterId(e.target.value)}
                className="w-full bg-slate-900 border border-slate-700 text-slate-100 p-2 rounded-lg font-mono focus:outline-none focus:border-cyan-500"
              >
                {routers.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} &bull; {r.ipAddress}:{r.apiPort} [{r.status.toUpperCase()}]
                  </option>
                ))}
              </select>
            </div>

            {/* PPPoE Credentials Section */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-950/60 p-3.5 rounded-xl border border-slate-800">
              <div>
                <label className="block text-slate-300 mb-1 font-semibold flex items-center gap-1">
                  <Key className="w-3.5 h-3.5 text-cyan-400" />
                  <span>PPPoE Secret Username *</span>
                </label>
                <input
                  type="text"
                  required
                  placeholder="e.g. bz_ahmed, dgi_sana"
                  value={username}
                  onChange={(e) => handleUsernameChange(e.target.value)}
                  className="w-full bg-slate-900 border border-slate-700 text-cyan-300 font-mono p-2.5 rounded-lg focus:outline-none focus:border-cyan-500"
                />
                <span className="text-[10px] text-slate-500 font-mono mt-0.5 block">
                  Executed as: <code className="text-cyan-400">=name={username || '<user>'}</code>
                </span>
              </div>

              <div>
                <label className="block text-slate-300 mb-1 font-semibold flex items-center gap-1">
                  <Lock className="w-3.5 h-3.5 text-amber-400" />
                  <span>PPPoE Secret Password *</span>
                </label>
                <input
                  type="text"
                  required
                  placeholder="Secret password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full bg-slate-900 border border-slate-700 text-amber-300 font-mono p-2.5 rounded-lg focus:outline-none focus:border-cyan-500"
                />
                <span className="text-[10px] text-slate-500 font-mono mt-0.5 block">
                  Client authentication tunnel key
                </span>
              </div>
            </div>

            {/* Package Plan / MikroTik Profile + Auto-Matched Monthly Fee & Service */}
            <div className="space-y-3">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-slate-300 font-semibold flex items-center gap-1">
                    <span>Package Plan / MikroTik Profile *</span>
                    {isLoadingProfiles && <RefreshCw className="w-3 h-3 text-cyan-400 animate-spin" />}
                  </label>
                  <span className="text-[10px] text-cyan-400 font-mono">/ppp/profile/print</span>
                </div>
                <select
                  value={profile}
                  onChange={(e) => {
                    const selectedText = e.target.selectedOptions?.[0]?.text || '';
                    handleProfileChange(e.target.value, selectedText);
                  }}
                  required
                  className="w-full bg-slate-950 border border-slate-700 text-slate-100 p-2.5 rounded-lg font-mono text-xs focus:outline-none focus:border-cyan-500"
                >
                  {profiles.map((p: any) => {
                    const rateLimit = p['rate-limit'] || p.rateLimit || '';
                    const matchedFee = resolveMatchedMonthlyFeeForPackage({
                      profileName: p.name,
                      tariffMap: effectiveTariffMap,
                      fallbackPrice: resolvePkrTariffForProfile(p.name, {
                        profilePriceMap: effectiveTariffMap,
                        packages,
                      }).pricePkr,
                    }).pricePkr;
                    return (
                      <option key={p['.id'] || p.id || p.name} value={p.name}>
                        {formatPackagePlanOptionLabel(p.name, matchedFee, rateLimit)}
                      </option>
                    );
                  })}
                </select>
                {profileError && (
                  <span className="text-[10px] text-amber-400 block mt-1 font-mono">
                    {profileError}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-400 mb-1 flex items-center justify-between">
                    <span>Monthly Fee (Rs.) *</span>
                    <span className="text-[10px] text-emerald-400 font-mono">Auto-matched</span>
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={50}
                    required
                    value={monthlyFee}
                    onChange={(e) => setMonthlyFee(Math.max(0, Number(e.target.value) || 0))}
                    className="w-full bg-slate-950 border border-slate-700 text-emerald-300 font-bold font-mono p-2.5 rounded-lg focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">Service Type</label>
                  <select
                    value={service}
                    onChange={(e) => setService(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 text-slate-100 p-2.5 rounded-lg font-mono focus:outline-none focus:border-cyan-500"
                  >
                    <option value="pppoe">pppoe (Carrier Default)</option>
                    <option value="any">any</option>
                    <option value="l2tp">l2tp</option>
                    <option value="sstp">sstp</option>
                    <option value="ovpn">ovpn</option>
                  </select>
                </div>
              </div>
            </div>

            {/* Package Validity & Router-Level Auto-Expiration */}
            <div className="bg-slate-950/80 p-3.5 rounded-xl border border-slate-800 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-cyan-400" />
                  <span>Package Validity &amp; Router-Level Auto-Expiration</span>
                </span>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-cyan-950 text-cyan-300 border border-cyan-800">
                  /system/scheduler Automation
                </span>
              </div>

              {/* Creation Date */}
              <div>
                <label className="block text-slate-400 mb-1 text-[11px] flex items-center gap-1">
                  <Calendar className="w-3 h-3 text-cyan-400" />
                  <span>Creation Date</span>
                </label>
                <input
                  type="date"
                  required
                  value={creationDate}
                  onChange={(e) => setCreationDate(e.target.value)}
                  className="w-full bg-slate-900 border border-slate-700 text-slate-200 font-mono p-2 rounded-lg text-xs focus:outline-none focus:border-cyan-500"
                />
              </div>

              {/* 6 Validity Presets */}
              <div>
                <label className="block text-slate-400 mb-1.5 text-[11px] flex items-center justify-between">
                  <span className="flex items-center gap-1">
                    <Hourglass className="w-3 h-3 text-amber-400" />
                    <span>Package Validity Preset</span>
                  </span>
                  <span className="text-[10px] text-cyan-400 font-mono">
                    {computedValidityLabel}
                  </span>
                </label>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {[
                    { key: '2_hours', label: '2 Hours', hint: '+2 Hours' },
                    { key: '1_day', label: '1 Day', hint: '+24 Hours' },
                    { key: '3_days', label: '3 Days', hint: '+3 Days' },
                    { key: '7_days', label: '7 Days', hint: '+7 Days' },
                    { key: '1_month', label: '1 Month', hint: '+30 Days (Standard)' },
                    { key: 'custom', label: 'Custom Date & Time', hint: 'Pick exact date/time' },
                  ].map((preset) => {
                    const isSelected = validityPreset === preset.key;
                    return (
                      <button
                        type="button"
                        key={preset.key}
                        onClick={() => setValidityPreset(preset.key as ValidityPreset)}
                        className={`p-2 rounded-lg border text-left transition cursor-pointer ${
                          isSelected
                            ? 'bg-cyan-950/90 border-cyan-500 text-white shadow-md shadow-cyan-950/50 ring-1 ring-cyan-500/50'
                            : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                        }`}
                      >
                        <div className="font-bold text-xs flex items-center justify-between">
                          <span>{preset.label}</span>
                          {isSelected && (
                            <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-pulse" />
                          )}
                        </div>
                        <div className="text-[10px] text-slate-500 mt-0.5">{preset.hint}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Custom Date & Time Picker */}
              {validityPreset === 'custom' && (
                <div className="bg-slate-900/90 p-3 rounded-lg border border-cyan-800/80 space-y-1.5 animate-fade-in">
                  <label className="block text-slate-200 text-[11px] font-semibold flex items-center justify-between">
                    <span className="flex items-center gap-1.5">
                      <Calendar className="w-3.5 h-3.5 text-cyan-400" />
                      <span>Custom Expiry Date &amp; Time (Future)</span>
                    </span>
                    <span className="text-[10px] text-cyan-400 font-mono">24-hr format</span>
                  </label>
                  <input
                    type="datetime-local"
                    required
                    value={customDateTime}
                    onChange={(e) => setCustomDateTime(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 text-cyan-300 font-mono p-2 rounded-lg text-xs focus:outline-none focus:border-cyan-500"
                  />
                  <p className="text-[10px] text-slate-400">
                    RouterOS scheduler will execute exactly at this local date and time.
                  </p>
                </div>
              )}

              {/* Live Preview Badge */}
              <div className="bg-slate-900/90 rounded-lg p-3 border border-slate-800 space-y-2">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <Clock className="w-4 h-4 text-cyan-400 shrink-0" />
                    <span className="text-slate-300 font-medium text-xs">
                      Expires on: <span className="text-amber-300 font-bold font-mono">{scheduleInfo.readable}</span>
                    </span>
                  </div>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-bold font-mono border ${remainingInfo.badgeClass}`}>
                    ({remainingInfo.remainingText})
                  </span>
                </div>

                {/* RouterOS v7 Scheduler Parameters Preview */}
                <div className="bg-slate-950 p-2 rounded border border-slate-800/80 font-mono text-[10px] space-y-1 text-slate-400">
                  <div className="flex items-center justify-between text-slate-300">
                    <span className="text-slate-500">Scheduled Trigger:</span>
                    <span className="text-cyan-400">/system/scheduler add</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-[10px]">
                    <div>
                      <span className="text-slate-500">start-date:</span>{' '}
                      <span className="text-emerald-400 font-bold">{scheduleInfo.startDate}</span>
                    </div>
                    <div>
                      <span className="text-slate-500">start-time:</span>{' '}
                      <span className="text-emerald-400 font-bold">{scheduleInfo.startTime}</span>
                    </div>
                  </div>
                  <div className="truncate text-slate-400 text-[9px] pt-1 border-t border-slate-800">
                    <span className="text-slate-500">on-event:</span> /ppp secret set profile=&quot;expired_profile&quot;; /ppp active remove ...
                  </div>
                </div>
              </div>

              {/* Expired Profile / Isolation Pool Field */}
              <div className="pt-1">
                <label className="block text-slate-400 mb-1 text-[11px] flex items-center justify-between">
                  <span className="flex items-center gap-1">
                    <ShieldAlert className="w-3 h-3 text-rose-400" />
                    <span>Expired Profile / Isolation Pool</span>
                  </span>
                  <span className="text-[10px] text-slate-500 font-mono">Shifted on expiration</span>
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={expiredPool}
                    onChange={(e) => setExpiredPool(e.target.value)}
                    placeholder="e.g. EXPIRED-POOL or 16.16.16.0/24"
                    className="w-full bg-slate-900 border border-slate-700 text-rose-300 font-mono p-2 rounded-lg text-xs focus:outline-none focus:border-cyan-500"
                  />
                  <div className="flex items-center gap-1 text-[10px] text-slate-400 bg-slate-900/60 px-2 py-1.5 rounded-lg border border-slate-800">
                    <span className="w-1.5 h-1.5 rounded-full bg-rose-400 inline-block shrink-0" />
                    <span>Active session auto-kicked to enforce captive portal / 16.16.16.0/24</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Static IP & IP Pool Options */}
            <div>
              <label className="block text-slate-400 mb-1 flex items-center justify-between">
                <span>Remote IP / Static IP (Optional)</span>
                <span className="text-[10px] text-slate-500 font-mono">RouterOS =remote-address=</span>
              </label>
              <input
                type="text"
                placeholder="e.g. 10.50.14.88 (leave empty for dynamic IP pool allocation)"
                value={remoteIp}
                onChange={(e) => setRemoteIp(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 text-slate-100 font-mono p-2.5 rounded-lg focus:outline-none focus:border-cyan-500"
              />
            </div>

            {/* Customer Details & Comment */}
            <div className="border-t border-slate-800 pt-3 space-y-3">
              <h4 className="text-xs font-semibold text-slate-300">
                Subscriber Details (Synchronized to PostgreSQL customers table)
              </h4>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-400 mb-1">Full Name</label>
                  <input
                    type="text"
                    placeholder="e.g. Asad Ullah Khan"
                    value={fullName}
                    onChange={(e) => {
                      setFullName(e.target.value);
                      if (!username) {
                        handleUsernameChange(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''));
                      }
                    }}
                    className="w-full bg-slate-950 border border-slate-700 text-slate-100 p-2 rounded-lg focus:outline-none focus:border-cyan-500"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">Mobile / WhatsApp Number</label>
                  <input
                    type="text"
                    placeholder="+92 300 1234567"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 text-slate-100 font-mono p-2 rounded-lg focus:outline-none focus:border-cyan-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-400 mb-1">Physical Address</label>
                  <input
                    type="text"
                    placeholder="e.g. House 14, Street 9, Sector G-11/3"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 text-slate-100 p-2 rounded-lg focus:outline-none focus:border-cyan-500"
                  />
                </div>

                <AreaNodeSelector
                  label="Distribution Area / Child Node"
                  value={areaNode}
                  onChange={setAreaNode}
                  areas={networkAreas}
                  onAreasUpdated={setNetworkAreas}
                  compact
                />
              </div>

              {/* CNIC and Optical Linkage */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-slate-400 mb-1">National ID / CNIC</label>
                  <input
                    type="text"
                    placeholder="37405-1234567-1"
                    value={cnic}
                    onChange={(e) => setCnic(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 text-slate-100 font-mono p-2 rounded-lg focus:outline-none focus:border-cyan-500"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">OLT PON Port</label>
                  <select
                    value={ponPort}
                    onChange={(e) => setPonPort(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 text-cyan-300 font-mono p-2 rounded-lg focus:outline-none focus:border-cyan-500"
                  >
                    <option value="PON-01">PON-01 (Feeder 1-16)</option>
                    <option value="PON-02">PON-02 (Feeder 17-32)</option>
                    <option value="PON-03">PON-03 (Feeder 33-48)</option>
                    <option value="PON-04">PON-04 (Feeder 49-64)</option>
                    <option value="PON-05">PON-05 (North Splitter)</option>
                    <option value="PON-06">PON-06 (Commercial Hub)</option>
                    <option value="PON-07">PON-07 (West Sector)</option>
                    <option value="PON-08">PON-08 (Backup Ring)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-slate-400 mb-1">Feeder Line Cable</label>
                  <input
                    type="text"
                    placeholder="e.g. Feeder-North-01"
                    value={feederLine}
                    onChange={(e) => setFeederLine(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-700 text-slate-100 font-mono p-2 rounded-lg focus:outline-none focus:border-cyan-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-slate-400 mb-1">Assigned Field Recovery &amp; Support Agent</label>
                <select
                  value={assignedAgentId}
                  onChange={(e) => setAssignedAgentId(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 text-slate-100 p-2 rounded-lg focus:outline-none focus:border-cyan-500 font-sans"
                >
                  <option value="">-- Unassigned / Direct --</option>
                  {portalAgents.map((ag) => (
                    <option key={ag.id} value={ag.id}>
                      {ag.full_name} ({ag.area || 'Field'})
                    </option>
                  ))}
                </select>
              </div>

              {/* Field Agent New-Connection Commission Tracker */}
              <div className="bg-slate-950/90 border border-slate-800 rounded-xl p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-slate-200 font-semibold flex items-center gap-1.5 text-xs">
                    <DollarSign className="w-3.5 h-3.5 text-emerald-400" />
                    <span>New Connection Commission (Optional)</span>
                  </span>
                  <span className="text-[10px] font-mono text-slate-400">
                    Supabase UNPAID Entry
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-slate-400 mb-1">
                      Connection Referred / Brought By Agent
                    </label>
                    <select
                      value={referredByAgentId}
                      onChange={(e) => setReferredByAgentId(e.target.value)}
                      className="w-full bg-slate-900 border border-slate-700 text-slate-100 p-2 rounded-lg focus:outline-none focus:border-cyan-500 font-sans"
                    >
                      <option value="">None / Direct Walk-in</option>
                      {portalAgents.map((ag) => (
                        <option key={ag.id} value={ag.id}>
                          {ag.full_name} (@{ag.username}) · {ag.area || 'Field'}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-slate-400 mb-1">
                      Commission Amount (Rs.)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="50"
                      disabled={!referredByAgentId}
                      placeholder="e.g. 500"
                      value={commissionAmount}
                      onChange={(e) => setCommissionAmount(e.target.value)}
                      className="w-full bg-slate-900 border border-slate-700 text-emerald-300 font-mono tabular-nums p-2 rounded-lg focus:outline-none focus:border-cyan-500 disabled:opacity-40"
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Live Reseller Prepaid Wallet Gate Preview */}
            {activeResellerOwnerId && (
              <ResellerWalletGatePreview
                resellerId={activeResellerOwnerId}
                profileName={profile}
                actionLabel="provisioning"
                onStatusChange={setWalletGateStatus}
              />
            )}

            {/* Action Buttons */}
            <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-800">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 font-medium transition cursor-pointer"
              >
                {successData ? 'Close' : 'Cancel'}
              </button>

              <button
                type="submit"
                disabled={isSubmitting || Boolean(activeResellerOwnerId && walletGateStatus?.blocked)}
                className="px-5 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold transition flex items-center gap-2 shadow-lg shadow-cyan-950/40 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin text-slate-950" />
                    <span>Executing /ppp/secret/add...</span>
                  </>
                ) : activeResellerOwnerId && walletGateStatus?.blocked ? (
                  <>
                    <ShieldAlert className="w-4 h-4" />
                    <span>Wallet Payment Gate Blocked</span>
                  </>
                ) : (
                  <>
                    <UserPlus className="w-4 h-4" />
                    <span>Provision on MikroTik Router</span>
                  </>
                )}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
