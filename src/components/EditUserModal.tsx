import React, { useState, useEffect } from 'react';
import {
  X,
  Edit,
  Shield,
  Smartphone,
  CheckCircle2,
  AlertCircle,
  Briefcase,
  Users,
  DollarSign,
  Link as LinkIcon,
  MapPin,
  Calendar,
  Wifi,
  RefreshCw,
} from 'lucide-react';
import { UserAccount, SystemRole } from '../types/auth';
import { useISP } from '../context/ISPContext';
import {
  resolveSubscriberDiscountAmount,
  supabase,
} from '../services/supabaseClient';
import { AreaNodeSelector } from './AreaNodeSelector';
import { fetchMikrotikPppSecrets } from '../services/mikrotikRestClient';
import { MikrotikPppSecret } from '../types/isp';
import {
  formatPackagePlanOptionLabel,
  lookupPackageTariffPrice,
  resolveMatchedMonthlyFeeForPackage,
} from '../lib/packageTariffs';
import {
  fetchLivePackageOptions,
  LiveMikrotikPlanOption,
} from '../lib/mikrotikProfileSync';
import {
  ADMIN_FULL_PERMISSIONS,
  CLIENT_NO_PERMISSIONS,
  StaffPermissions,
  getDefaultPermissionsForRole,
  resolveStaffPermissions,
} from '../lib/staffPermissions';
import { StaffPermissionsEditor } from './StaffPermissionsEditor';
import {
  BillingCycleMode,
  formatOrdinalDay,
  resolveSubscriberBillingCycle,
} from '../lib/anniversaryBilling';
import { isMissingTableOrColumnError } from '../lib/expiryUtils';

interface EditUserModalProps {
  isOpen: boolean;
  onClose: () => void;
  user: UserAccount | null;
  onSave: (updatedUser: UserAccount) => Promise<void>;
}

export const EditUserModal: React.FC<EditUserModalProps> = ({
  isOpen,
  onClose,
  user,
  onSave,
}) => {
  const {
    provisionedSecrets,
    routers,
    selectedRouterId,
    agents,
    packages,
    profilePriceMap,
    dynamicPppProfiles,
  } = useISP();

  const [liveSecrets, setLiveSecrets] = useState<MikrotikPppSecret[]>([]);
  const [isLoadingSecrets, setIsLoadingSecrets] = useState(false);
  const [livePackageOptions, setLivePackageOptions] = useState<LiveMikrotikPlanOption[]>([]);
  const [configuredTariffs, setConfiguredTariffs] = useState<Record<string, number>>({});
  const [isLoadingPackages, setIsLoadingPackages] = useState(false);

  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [role, setRole] = useState<SystemRole>('CLIENT');
  const [isActive, setIsActive] = useState(true);
  const [assignedArea, setAssignedArea] = useState('');
  const [cashLimit, setCashLimit] = useState<number>(50000);
  const [department, setDepartment] = useState('');
  const [linkedCustomerId, setLinkedCustomerId] = useState('');
  const [linkedAgentId, setLinkedAgentId] = useState('');
  const [billingCycleMode, setBillingCycleMode] = useState<BillingCycleMode>('rolling_31');
  const [billingCycleDay, setBillingCycleDay] = useState<number>(new Date().getDate());
  const [packageSpeed, setPackageSpeed] = useState<string>('');
  const [packageRate, setPackageRate] = useState<number>(0);
  const [discountAmount, setDiscountAmount] = useState<number>(0);
  const [staffPermissions, setStaffPermissions] = useState<StaffPermissions>(() =>
    getDefaultPermissionsForRole('AGENT')
  );

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadLivePackages = async (assignedName?: string) => {
    const currentRouter = routers.find((r) => r.id === selectedRouterId) || routers[0];
    setIsLoadingPackages(true);
    try {
      const res = await fetchLivePackageOptions({
        router: currentRouter,
        assignedProfileName: assignedName || packageSpeed || null,
        profilePriceMap,
        dynamicPppProfiles,
        packages,
      });
      setLivePackageOptions(res.options);
      setConfiguredTariffs(res.configuredTariffs);
    } catch (err) {
      console.warn('Could not load live PPPoE packages in edit modal:', err);
      setLivePackageOptions([]);
    } finally {
      setIsLoadingPackages(false);
    }
  };

  // Sync / fetch live MikroTik secrets & live PPPoE packages for the dropdowns
  useEffect(() => {
    if (!isOpen) return;

    if (provisionedSecrets && provisionedSecrets.length > 0) {
      setLiveSecrets(provisionedSecrets);
    }

    const currentRouter = routers.find((r) => r.id === selectedRouterId) || routers[0];
    if (currentRouter) {
      setIsLoadingSecrets(true);
      fetchMikrotikPppSecrets(currentRouter)
        .then((res) => {
          if (res.success && Array.isArray(res.secrets) && res.secrets.length > 0) {
            setLiveSecrets(res.secrets);
          }
        })
        .catch((err) => {
          console.warn('Could not fetch live secrets for edit modal:', err);
        })
        .finally(() => {
          setIsLoadingSecrets(false);
        });
    }

    if ((user?.role || role) === 'CLIENT') {
      void loadLivePackages(user?.package_speed || '');
    }
  }, [isOpen, provisionedSecrets, routers, selectedRouterId, user?.username]);

  useEffect(() => {
    if (user) {
      setFullName(user.fullName || user.displayName || '');
      setPhone(user.phone || '');
      setRole(user.role);
      setIsActive(user.isActive);
      setAssignedArea(user.assignedArea || 'Sector G-11');
      setCashLimit(user.cashLimit || 50000);
      setDepartment(user.department || 'NOC & Network Operations');
      setLinkedCustomerId(user.linkedCustomerId || '');
      setLinkedAgentId(user.linkedAgentId || '');
      setStaffPermissions(resolveStaffPermissions(user, user.role));
      setDiscountAmount(resolveSubscriberDiscountAmount(user as any));
      const initialPkg = String(user.package_speed || '').trim();
      setPackageSpeed(initialPkg);
      const fallbackPkgRate =
        Number(user.commercial_rate || user.monthly_fee || 0) > 0
          ? Number(user.commercial_rate || user.monthly_fee)
          : initialPkg
          ? lookupPackageTariffPrice(initialPkg, {
              ...(profilePriceMap || {}),
              ...configuredTariffs,
            }).pricePkr
          : 0;
      setPackageRate(fallbackPkgRate);
      setError(null);
      if (isOpen && user.role === 'CLIENT') {
        supabase
          .from('portal_users')
          .select('*')
          .ilike('username', user.username)
          .limit(1)
          .maybeSingle()
          .then(
            ({ data }) => {
              if (data) {
                const resolved = resolveSubscriberBillingCycle(data as any);
                setBillingCycleMode(resolved.mode);
                setBillingCycleDay(resolved.cycleDay);
                const row = data as Record<string, any>;
                const pkgLabel = String(
                  row.assigned_package_profile ||
                    row.original_package_profile ||
                    row.package_profile_name ||
                    row.package_name ||
                    row.package_speed ||
                    ''
                ).trim();
                if (pkgLabel) {
                  setPackageSpeed(pkgLabel);
                  void loadLivePackages(pkgLabel);
                }
                const resolvedRate =
                  Number(row.commercial_rate || row.monthly_fee || 0) > 0
                    ? Number(row.commercial_rate || row.monthly_fee)
                    : pkgLabel
                    ? lookupPackageTariffPrice(pkgLabel, {
                        ...(profilePriceMap || {}),
                        ...configuredTariffs,
                      }).pricePkr
                    : 0;
                setPackageRate(resolvedRate);
                setDiscountAmount(resolveSubscriberDiscountAmount(row));
              }
            },
            () => {}
          );
      }
    }
  }, [user, isOpen]);

  if (!isOpen || !user) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fullName.trim()) {
      setError('Full Name is required.');
      return;
    }

    setIsSubmitting(true);
    setError(null);

    const safeDiscountAmount = Math.max(0, Number(discountAmount) || 0);
    const safePackageRate = Math.max(0, Number(packageRate) || 0);
    const cleanPackageSpeed = String(packageSpeed || '').trim();

    const updated: UserAccount = {
      ...user,
      fullName: fullName.trim(),
      displayName: fullName.trim(),
      phone: phone.trim(),
      role,
      isActive,
      package_speed: role === 'CLIENT' ? (cleanPackageSpeed || user.package_speed) : user.package_speed,
      monthly_fee: role === 'CLIENT' ? safePackageRate : user.monthly_fee,
      commercial_rate: role === 'CLIENT' ? safePackageRate : user.commercial_rate,
      discount_amount: role === 'CLIENT' ? safeDiscountAmount : user.discount_amount,
      assignedArea: role === 'AGENT' ? assignedArea : undefined,
      cashLimit: role === 'AGENT' ? Number(cashLimit) : undefined,
      department: role === 'MANAGER' ? department : undefined,
      linkedCustomerId: role === 'CLIENT' ? (linkedCustomerId || undefined) : undefined,
      linkedAgentId: role === 'AGENT' ? (linkedAgentId || undefined) : undefined,
      can_access_gis_map:
        role === 'ADMIN' ? true : role === 'CLIENT' ? false : staffPermissions.gis_map !== 'none',
      gis_map_permission:
        role === 'ADMIN' ? 'edit' : role === 'CLIENT' ? 'none' : staffPermissions.gis_map,
      permissions:
        role === 'ADMIN'
          ? { ...ADMIN_FULL_PERMISSIONS }
          : role === 'CLIENT'
          ? { ...CLIENT_NO_PERMISSIONS, monthly_discount: safeDiscountAmount }
          : { ...staffPermissions },
    };

    try {
      await onSave(updated);

      // Persist CLIENT billing cycle settings, package profile, monthly_fee & discount_amount into portal_users (adaptive column fallback)
      if (role === 'CLIENT') {
        try {
          const safeCycleDay = Math.min(31, Math.max(1, Math.round(Number(billingCycleDay) || 1)));
          const anchorValue = billingCycleMode === 'rolling_31' ? 0 : safeCycleDay;
          const workingPatch: Record<string, any> = {
            ...(linkedCustomerId ? { area: assignedArea || 'Sector G-11' } : {}),
            ...(cleanPackageSpeed
              ? {
                  package_speed: cleanPackageSpeed,
                  package_name: cleanPackageSpeed,
                  package_profile_name: cleanPackageSpeed,
                  original_package_profile: cleanPackageSpeed,
                  assigned_package_profile: cleanPackageSpeed,
                }
              : {}),
            ...(safePackageRate > 0
              ? { monthly_fee: safePackageRate, commercial_rate: safePackageRate }
              : {}),
            discount_amount: safeDiscountAmount,
            billing_anchor_day: anchorValue,
            billing_cycle_mode: billingCycleMode,
            permissions: {
              ...CLIENT_NO_PERMISSIONS,
              billing_cycle_mode: billingCycleMode,
              billing_cycle_day: safeCycleDay,
              monthly_discount: safeDiscountAmount,
            },
          };

          for (let attempt = 0; attempt < 10; attempt++) {
            const { error: cycleErr } = await supabase
              .from('portal_users')
              .update(workingPatch)
              .ilike('username', user.username);
            if (!cycleErr) break;
            const msg = String(cycleErr.message || '');
            const colMatch =
              msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
              msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+/i);
            if (colMatch?.[1] && colMatch[1] in workingPatch) {
              delete workingPatch[colMatch[1]];
              if (Object.keys(workingPatch).length === 0) break;
              continue;
            }
            if (isMissingTableOrColumnError(cycleErr)) {
              delete workingPatch.discount_amount;
              delete workingPatch.billing_cycle_mode;
              delete workingPatch.assigned_package_profile;
              delete workingPatch.original_package_profile;
              delete workingPatch.package_profile_name;
              delete workingPatch.commercial_rate;
              continue;
            }
            break;
          }
        } catch (sbErr) {
          console.warn('Supabase update linked subscriber notice:', sbErr);
        }
      }

      onClose();
    } catch (err: any) {
      setError(err.message || 'Failed to update user.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto animate-fade-in font-sans">
      <div className={`w-[95vw] sm:w-full ${role === 'MANAGER' || role === 'AGENT' ? 'max-w-2xl' : 'max-w-lg'} max-h-[92vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-slate-900 border border-slate-800 shadow-2xl shadow-cyan-950/30 flex flex-col`}>
        {/* Header */}
        <div className="bg-slate-950/80 border-b border-slate-800 p-5 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-slate-800 border border-slate-700 text-cyan-400 rounded-xl">
              <Edit className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white tracking-tight">Edit User Profile</h3>
              <p className="text-xs text-slate-400 font-mono mt-0.5">
                Account ID: <strong className="text-cyan-400">@{user.username}</strong>
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-6 space-y-4 overflow-y-auto text-xs flex-1">
          {error && (
            <div className="p-3 bg-rose-950/80 border border-rose-800 rounded-xl text-rose-300 flex items-center gap-2 font-mono">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
              <span>{error}</span>
            </div>
          )}

          {/* Full Name & Phone */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-slate-300 font-medium block mb-1">Full Name *</label>
              <input
                type="text"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                required
                className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-slate-200 text-xs focus:outline-none focus:border-cyan-500"
              />
            </div>
            <div>
              <label className="text-slate-300 font-medium block mb-1">WhatsApp Phone *</label>
              <input
                type="text"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                required
                className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-slate-200 font-mono text-xs focus:outline-none focus:border-cyan-500"
              />
            </div>
          </div>

          {/* Role & Status */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-slate-300 font-medium block mb-1">Role</label>
              <select
                value={role}
                onChange={(e) => setRole(e.target.value as SystemRole)}
                disabled={user.username === 'admin'}
                className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-slate-200 text-xs focus:outline-none focus:border-cyan-500"
              >
                <option value="CLIENT">Client / Subscriber</option>
                <option value="AGENT">Field Agent</option>
                <option value="MANAGER">Operations Manager</option>
                {user.role === 'ADMIN' && <option value="ADMIN">Administrator</option>}
              </select>
            </div>
            <div>
              <label className="text-slate-300 font-medium block mb-1">Account Status</label>
              <select
                value={isActive ? 'true' : 'false'}
                onChange={(e) => setIsActive(e.target.value === 'true')}
                disabled={user.username === 'admin'}
                className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-slate-200 text-xs focus:outline-none focus:border-cyan-500"
              >
                <option value="true">Active (Normal Access)</option>
                <option value="false">Suspended (Access Revoked)</option>
              </select>
            </div>
          </div>

          {/* Role specific options */}
          {role === 'AGENT' && (
            <div className="bg-slate-950 p-3.5 rounded-xl border border-slate-800 space-y-3">
              <div className="text-cyan-400 font-bold flex items-center gap-1.5">
                <Briefcase className="w-3.5 h-3.5" />
                <span>Field Agent Settings</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                <AreaNodeSelector
                  label="Assigned Area / Child Node"
                  value={assignedArea}
                  onChange={setAssignedArea}
                  compact
                />
                <div>
                  <label className="text-slate-300 font-medium block mb-1">Cash Limit (PKR)</label>
                  <input
                    type="number"
                    value={cashLimit}
                    onChange={(e) => setCashLimit(Number(e.target.value))}
                    className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-slate-200 font-mono text-xs focus:outline-none focus:border-cyan-500"
                  />
                </div>
              </div>
            </div>
          )}

          {role === 'MANAGER' && (
            <div className="bg-slate-950 p-3.5 rounded-xl border border-slate-800 space-y-3">
              <div className="text-indigo-400 font-bold flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5" />
                <span>Manager Department</span>
              </div>
              <div>
                <label className="text-slate-300 font-medium block mb-1">Department</label>
                <input
                  type="text"
                  value={department}
                  onChange={(e) => setDepartment(e.target.value)}
                  className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-slate-200 text-xs focus:outline-none focus:border-cyan-500"
                />
              </div>
            </div>
          )}

          {(role === 'MANAGER' || role === 'AGENT') && (
            <div className="bg-slate-950 p-3.5 rounded-xl border border-slate-800">
              <StaffPermissionsEditor
                value={staffPermissions}
                onChange={setStaffPermissions}
                disabled={isSubmitting}
                compact
              />
            </div>
          )}

          {role === 'CLIENT' && (
            <div className="bg-slate-950 p-3.5 rounded-xl border border-slate-800 space-y-3">
              <div className="text-emerald-400 font-bold flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <LinkIcon className="w-3.5 h-3.5" />
                  <span>Linked Subscriber Profile</span>
                </div>
                {isLoadingSecrets && (
                  <span className="text-[10px] text-cyan-400 font-mono animate-pulse">
                    Querying RouterOS...
                  </span>
                )}
              </div>
              <select
                value={linkedCustomerId}
                onChange={(e) => setLinkedCustomerId(e.target.value)}
                className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-slate-200 font-mono text-xs focus:outline-none focus:border-cyan-500"
              >
                <option value="">
                  {isLoadingSecrets || liveSecrets.length === 0
                    ? '-- Select Live PPPoE Secret --'
                    : '-- No Linked PPPoE Secret --'}
                </option>
                {liveSecrets.map((secret) => {
                  const sName = secret.name;
                  const sProfile = secret.profile || 'default';
                  const sRemote = secret['remote-address'] || 'Dynamic IP';
                  return (
                    <option key={secret.id || sName} value={sName}>
                      {sName} &bull; {sProfile} &bull; {sRemote}
                    </option>
                  );
                })}
              </select>
              <p className="text-[11px] text-slate-500">
                Directly bound to live MikroTik RouterOS <code className="text-cyan-400 font-mono">/ppp/secret</code> credentials.
              </p>

              <div className="pt-3 border-t border-slate-800 space-y-2">
                <div className="text-cyan-400 font-bold flex items-center gap-1.5">
                  <Calendar className="w-3.5 h-3.5" />
                  <span>Monthly Billing Cycle</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setBillingCycleMode('fixed_day')}
                    className={`px-2.5 py-2 rounded-lg border text-left transition cursor-pointer ${
                      billingCycleMode === 'fixed_day'
                        ? 'bg-cyan-950/60 border-cyan-500 text-cyan-200 font-semibold'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-[11px]">Fixed Day of Month</div>
                    <div className="text-[10px] text-slate-400 font-normal">Day 1–31 monthly</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setBillingCycleMode('rolling_31')}
                    className={`px-2.5 py-2 rounded-lg border text-left transition cursor-pointer ${
                      billingCycleMode === 'rolling_31'
                        ? 'bg-cyan-950/60 border-cyan-500 text-cyan-200 font-semibold'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-[11px]">Calendar Month Cycle</div>
                    <div className="text-[10px] text-slate-400 font-normal">+1 calendar month per renewal</div>
                  </button>
                </div>
                {billingCycleMode === 'fixed_day' && (
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="text-[11px] text-slate-300">Cycle Day:</label>
                    <input
                      type="number"
                      min={1}
                      max={31}
                      value={billingCycleDay}
                      onChange={(e) =>
                        setBillingCycleDay(Math.min(31, Math.max(1, Number(e.target.value) || 1)))
                      }
                      className="w-16 px-2 py-1 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono text-center focus:outline-none focus:border-cyan-500"
                    />
                    {[1, 5, 10, 15, 25].map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => setBillingCycleDay(d)}
                        className={`px-2 py-1 rounded text-[10px] font-mono border cursor-pointer transition ${
                          billingCycleDay === d
                            ? 'bg-cyan-600 border-cyan-500 text-slate-950 font-bold'
                            : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-cyan-500'
                        }`}
                      >
                        {formatOrdinalDay(d)}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Live Package Plan + Monthly Rate & Per-Subscriber Discount */}
              <div className="pt-3 border-t border-slate-800 space-y-2.5">
                <div className="text-emerald-400 font-bold flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Wifi className="w-3.5 h-3.5" />
                    <span>Package Plan, Billing Rate &amp; Discount</span>
                  </div>
                  {isLoadingPackages && (
                    <span className="text-[10px] text-cyan-400 font-mono animate-pulse">
                      Loading live packages...
                    </span>
                  )}
                </div>

                <div>
                  <label className="text-slate-300 font-medium block mb-1">
                    Package Plan / PPPoE Profile
                  </label>
                  {isLoadingPackages && livePackageOptions.length === 0 ? (
                    <select
                      disabled
                      className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-cyan-300 font-mono text-xs opacity-75"
                    >
                      <option value="">Loading live packages...</option>
                    </select>
                  ) : livePackageOptions.length === 0 ? (
                    <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-900 border border-amber-800/50 text-amber-300 text-[11px]">
                      <span>
                        No live packages found on router or database
                        {packageSpeed ? ` (Current: ${packageSpeed})` : ''}
                      </span>
                      <button
                        type="button"
                        onClick={() => void loadLivePackages(packageSpeed)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 font-semibold border border-slate-700 cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <RefreshCw className="w-3 h-3" />
                        <span>Retry</span>
                      </button>
                    </div>
                  ) : (
                    <select
                      value={packageSpeed}
                      onChange={(e) => {
                        const nextProf = e.target.value;
                        setPackageSpeed(nextProf);
                        const selectedLabel =
                          e.target.options?.[e.target.selectedIndex]?.text || '';
                        const matchedOpt = livePackageOptions.find(
                          (o) => o.profileName === nextProf
                        );
                        const effectiveMap = {
                          ...(profilePriceMap || {}),
                          ...configuredTariffs,
                        };
                        const resolved = resolveMatchedMonthlyFeeForPackage({
                          profileName: nextProf,
                          optionLabel: selectedLabel,
                          tariffMap: effectiveMap,
                          matchedOptionPrice: matchedOpt?.pricePkr,
                        });
                        if (resolved.pricePkr > 0) {
                          setPackageRate(resolved.pricePkr);
                        }
                      }}
                      className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-cyan-200 font-mono text-xs focus:outline-none focus:border-cyan-500 cursor-pointer"
                    >
                      {!packageSpeed && (
                        <option value="">-- Select Live Package Plan --</option>
                      )}
                      {livePackageOptions.map((opt) => (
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
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-slate-300 font-medium block mb-1">
                      Package Rate (Rs.)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={packageRate}
                      onChange={(e) => setPackageRate(Math.max(0, Number(e.target.value) || 0))}
                      className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-emerald-300 font-mono font-bold tabular-nums text-xs focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div>
                    <label className="text-slate-300 font-medium block mb-1">
                      Monthly Discount (Rs.)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={discountAmount}
                      onChange={(e) => setDiscountAmount(Math.max(0, Number(e.target.value) || 0))}
                      placeholder="0"
                      className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-amber-300 font-mono font-bold tabular-nums text-xs focus:outline-none focus:border-amber-500"
                    />
                  </div>
                </div>
                <div className="px-3 py-2 rounded-xl bg-slate-900/90 border border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                  <span className="text-slate-300">
                    Package Rate:{' '}
                    <strong className="text-white">
                      Rs. {Math.max(0, Number(packageRate) || 0).toLocaleString()}
                    </strong>
                  </span>
                  <span className="text-slate-600">|</span>
                  <span className="text-amber-300">
                    Discount:{' '}
                    <strong>Rs. {Math.max(0, Number(discountAmount) || 0).toLocaleString()}</strong>
                  </span>
                  <span className="text-slate-600">|</span>
                  <span className="text-emerald-300 font-bold">
                    Final Net Billing:{' '}
                    <strong>
                      Rs.{' '}
                      {Math.max(
                        0,
                        (Number(packageRate) || 0) - Math.max(0, Number(discountAmount) || 0)
                      ).toLocaleString()}
                    </strong>
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* Action Buttons */}
          <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-800 shrink-0">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-medium transition cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-5 py-2 rounded-xl bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-slate-950 font-bold transition shadow-md shadow-cyan-950/40 cursor-pointer disabled:opacity-50"
            >
              {isSubmitting ? 'Saving Changes...' : 'Save Profile Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
