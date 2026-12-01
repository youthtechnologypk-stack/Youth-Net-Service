import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Radio,
  KeyRound,
  Copy,
  Check,
  RefreshCw,
  Server,
  Link2,
  Wifi,
  WifiOff,
  Search,
  AlertTriangle,
  Database,
  CheckCircle2,
  Terminal,
} from 'lucide-react';
import {
  apiGenerateOltPairingCode,
  apiGetOltBridgeStatus,
  getOltBridgeReceiverUrl,
  OLT_BRIDGE_MIGRATION_SQL,
  type BridgedOltRecord,
  type BridgedOnuRecord,
  type OltBridgeStatusResponse,
} from '../lib/oltBridgeClient';
import { loadPersistedWhatsAppGatewayUrl } from '../lib/whatsappRouting';

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return 'Never';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return 'Never';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleString();
}

function getRxPowerStyle(rx?: number | null, status?: string): string {
  if (String(status || '').toUpperCase() !== 'ONLINE' || rx === null || rx === undefined) {
    return 'text-rose-400 bg-rose-950/60 border-rose-800/70';
  }
  if (rx <= -27) return 'text-rose-300 bg-rose-950/60 border-rose-800/70';
  if (rx <= -24) return 'text-amber-300 bg-amber-950/60 border-amber-800/70';
  return 'text-emerald-300 bg-emerald-950/60 border-emerald-800/70';
}

function formatMatchMethodLabel(method?: string | null): string {
  if (method === 'pppoe_username') return 'PPPoE ID';
  if (method === 'phone') return 'Phone';
  if (method === 'full_name') return 'Name';
  return 'Matched';
}

export const OltBridgePanel: React.FC = () => {
  const [statusData, setStatusData] = useState<OltBridgeStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<'code' | 'url' | 'sql' | null>(null);

  const [selectedBridgedOltId, setSelectedBridgedOltId] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [onuFilter, setOnuFilter] = useState<'ALL' | 'MATCHED' | 'UNMATCHED' | 'ONLINE' | 'LOS' | 'WEAK'>('ALL');
  const [receiverUrl, setReceiverUrl] = useState<string>(() => getOltBridgeReceiverUrl());

  const loadBridgeStatus = useCallback(async (silent = false) => {
    if (!silent) setRefreshing(true);
    try {
      const res = await apiGetOltBridgeStatus();
      if (!res.ok && !res.success) {
        const codeSuffix = res.code ? ` (code: ${res.code})` : '';
        setErrorMsg(`${res.error || 'Unable to load OLT Bridge telemetry.'}${codeSuffix}`);
      } else {
        setStatusData(res);
        setErrorMsg(null);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to reach OLT Bridge API.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        await loadPersistedWhatsAppGatewayUrl();
      } catch {
        // ignore
      }
      if (!active) return;
      setReceiverUrl(getOltBridgeReceiverUrl());
      await loadBridgeStatus(false);
    })();
    return () => {
      active = false;
    };
  }, [loadBridgeStatus]);

  useEffect(() => {
    if (statusData?.schemaMissing) return;
    const timer = window.setInterval(() => {
      void loadBridgeStatus(true);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [loadBridgeStatus, statusData?.schemaMissing]);

  const copyToClipboard = async (text: string, key: 'code' | 'url' | 'sql') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2200);
    } catch {
      setErrorMsg('Clipboard access blocked by browser. Please copy manually.');
    }
  };

  const handleGeneratePairing = async () => {
    if (statusData?.bridge?.pairing_code && !confirmRotate) {
      setConfirmRotate(true);
      return;
    }
    setConfirmRotate(false);
    setGenerating(true);
    setErrorMsg(null);
    try {
      const res = await apiGenerateOltPairingCode();
      const succeeded = Boolean(res.ok || res.success);
      if (!succeeded || !res.bridge) {
        if (res.schemaMissing) {
          setStatusData((prev) => ({
            ok: true,
            schemaMissing: true,
            olts: prev?.olts || [],
            onus: prev?.onus || [],
            stats: prev?.stats || { totalOlts: 0, totalOnus: 0, onlineOnus: 0, offlineOnus: 0, matchedUsers: 0 },
          }));
        }
        const codeSuffix = res.code ? ` (code: ${res.code})` : '';
        setErrorMsg(`${res.error || 'Failed to generate pairing code.'}${codeSuffix}`);
      } else {
        const newCode = res.pairingCode || res.bridge.pairing_code;
        setBannerMsg(`New 6-digit pairing code generated: ${newCode}`);
        window.setTimeout(() => setBannerMsg(null), 5000);
        await loadBridgeStatus(true);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to generate pairing code.');
    } finally {
      setGenerating(false);
    }
  };

  const bridge = statusData?.bridge || null;
  const bridgedOlts: BridgedOltRecord[] = statusData?.olts || [];
  const bridgedOnus: BridgedOnuRecord[] = statusData?.onus || [];
  const stats = statusData?.stats || {
    totalOlts: 0,
    totalOnus: 0,
    onlineOnus: 0,
    offlineOnus: 0,
    matchedUsers: 0,
  };

  const bridgeStatus = String(bridge?.status || 'PENDING').toUpperCase();
  const isOnline = bridgeStatus === 'ONLINE';
  const isStale = bridgeStatus === 'STALE';

  const filteredBridgedOnus = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return bridgedOnus.filter((onu) => {
      if (selectedBridgedOltId !== 'ALL' && onu.olt_id !== selectedBridgedOltId) return false;
      if (onuFilter === 'MATCHED' && !onu.matched_subscriber_id) return false;
      if (onuFilter === 'UNMATCHED' && onu.matched_subscriber_id) return false;
      if (onuFilter === 'ONLINE' && String(onu.status || '').toUpperCase() !== 'ONLINE') return false;
      if (onuFilter === 'LOS' && String(onu.status || '').toUpperCase() === 'ONLINE') return false;
      if (
        onuFilter === 'WEAK' &&
        (onu.rx_power_dbm === null || onu.rx_power_dbm === undefined || Number(onu.rx_power_dbm) > -25)
      ) {
        return false;
      }
      if (!q) return true;
      return (
        String(onu.description || '').toLowerCase().includes(q) ||
        String(onu.matched_username || '').toLowerCase().includes(q) ||
        String(onu.mac_or_serial || '').toLowerCase().includes(q) ||
        String(onu.pon_port || '').toLowerCase().includes(q) ||
        String(onu.olt_name || '').toLowerCase().includes(q) ||
        String(onu.onu_id || '').toLowerCase().includes(q)
      );
    });
  }, [bridgedOnus, selectedBridgedOltId, onuFilter, searchQuery]);

  const matchRatePct =
    stats.totalOnus > 0 ? Math.round((stats.matchedUsers / stats.totalOnus) * 100) : 0;

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg space-y-4">
      {/* Header Bar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start sm:items-center gap-3">
          <div className="p-2.5 rounded-xl bg-gradient-to-tr from-emerald-600 to-cyan-600 text-white shadow-lg shadow-emerald-500/20 shrink-0">
            <Radio className="w-5 h-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-bold text-white">
                Windows Zero-Reboot OLT Bridge
              </h3>
              {isOnline ? (
                <span className="inline-flex items-center gap-1.5 text-[10px] px-2.5 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-700 font-mono font-bold">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  BRIDGE ONLINE
                </span>
              ) : isStale ? (
                <span className="inline-flex items-center gap-1.5 text-[10px] px-2.5 py-0.5 rounded-full bg-amber-950 text-amber-300 border border-amber-700 font-mono font-bold">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
                  BRIDGE STALE
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-[10px] px-2.5 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700 font-mono font-bold">
                  <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                  {bridge?.pairing_code ? 'AWAITING AGENT SYNC' : 'NOT PAIRED YET'}
                </span>
              )}
              {bridge?.last_seen_at && (
                <span className="text-[11px] text-slate-400 font-mono">
                  Last heartbeat: {formatRelativeTime(bridge.last_seen_at)}
                  {bridge.agent_hostname ? ` (${bridge.agent_hostname})` : ''}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400 mt-0.5">
              Zero-reboot local Windows poller pushes live V-SOL V1600D / EPON / GPON optical power &amp; auto-links ONUs to MikroTik + TW Panel subscribers by description.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadBridgeStatus(false)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh Live Sync
          </button>

          {statusData?.canRotatePairing !== false && (
            <div className="flex items-center gap-1.5">
              {confirmRotate && (
                <button
                  type="button"
                  onClick={() => setConfirmRotate(false)}
                  className="px-2.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 font-medium"
                >
                  Cancel
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleGeneratePairing()}
                disabled={generating}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg font-semibold transition-colors disabled:opacity-50 ${
                  confirmRotate
                    ? 'bg-amber-600 hover:bg-amber-500 text-white'
                    : 'bg-cyan-600 hover:bg-cyan-500 text-white'
                }`}
              >
                <KeyRound className="w-3.5 h-3.5" />
                {generating
                  ? 'Generating...'
                  : confirmRotate
                  ? 'Confirm Rotate Code'
                  : bridge?.pairing_code
                  ? 'Rotate Pairing Code'
                  : 'Generate Pairing Code'}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Inline Feedback Banners */}
      {bannerMsg && (
        <div className="flex items-center gap-2 px-3.5 py-2.5 rounded-lg bg-emerald-950/70 border border-emerald-800 text-emerald-200">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
          <span>{bannerMsg}</span>
        </div>
      )}

      {errorMsg && (
        <div className="flex items-center gap-2 px-3.5 py-2.5 rounded-lg bg-rose-950/70 border border-rose-800 text-rose-200">
          <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Missing Schema Migration Callout */}
      {statusData?.schemaMissing && (
        <div className="rounded-xl bg-amber-950/50 border border-amber-700/70 p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <Database className="w-4 h-4 text-amber-400 mt-0.5 shrink-0" />
            <div>
              <p className="font-bold text-amber-200">
                Supabase OLT Bridge Tables Required
              </p>
              <p className="text-amber-300/90 mt-0.5">
                Run the OLT Bridge SQL migration in your Supabase SQL Editor to create <code className="font-mono text-amber-100">olt_bridges</code>, <code className="font-mono text-amber-100">olts</code>, <code className="font-mono text-amber-100">olt_onus</code> and subscriber optical columns.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void copyToClipboard(OLT_BRIDGE_MIGRATION_SQL, 'sql')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-semibold shrink-0"
          >
            {copiedKey === 'sql' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            {copiedKey === 'sql' ? 'SQL Copied!' : 'Copy Bridge SQL Migration'}
          </button>
        </div>
      )}

      {/* Pairing Code + Cloud Receiver Endpoint Setup Strip */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="rounded-xl bg-slate-950/80 border border-slate-800 p-3.5 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-wider font-semibold text-slate-400 flex items-center gap-1.5">
              <KeyRound className="w-3 h-3 text-cyan-400" />
              Tenant 6-Digit Pairing Code (<code className="text-slate-300">x-pairing-code</code>)
            </div>
            {loading ? (
              <div className="mt-1.5 text-sm font-mono text-slate-500">Loading pairing code...</div>
            ) : bridge?.pairing_code ? (
              <div className="mt-1 text-lg font-mono font-bold tracking-widest text-cyan-300">
                {bridge.pairing_code}
              </div>
            ) : (
              <div className="mt-1 text-xs text-slate-400">
                Click <span className="text-cyan-300 font-semibold">Generate Pairing Code</span> to pair your Windows OLT Bridge Agent.
              </div>
            )}
          </div>
          {bridge?.pairing_code && (
            <button
              type="button"
              onClick={() => void copyToClipboard(bridge.pairing_code, 'code')}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-200 border border-slate-700 font-semibold shrink-0"
            >
              {copiedKey === 'code' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedKey === 'code' ? 'Copied' : 'Copy Code'}
            </button>
          )}
        </div>

        <div className="rounded-xl bg-slate-950/80 border border-slate-800 p-3.5 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-wider font-semibold text-slate-400 flex items-center gap-1.5">
              <Terminal className="w-3 h-3 text-emerald-400" />
              Cloud Bridge Receiver Endpoint (POST / GET)
            </div>
            <div className="mt-1.5 text-xs font-mono text-emerald-300 truncate" title={receiverUrl}>
              {receiverUrl}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void copyToClipboard(receiverUrl, 'url')}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-200 border border-slate-700 font-semibold shrink-0"
          >
            {copiedKey === 'url' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            {copiedKey === 'url' ? 'Copied' : 'Copy URL'}
          </button>
        </div>
      </div>

      {/* Live Bridged KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-3">
          <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">Bridged OLTs</div>
          <div className="mt-1 text-xl font-bold font-mono text-white tabular-nums">{stats.totalOlts}</div>
          <div className="text-[11px] text-slate-500 mt-0.5">Multi-OLT Windows Poller</div>
        </div>
        <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-3">
          <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">Live Bridged ONUs</div>
          <div className="mt-1 text-xl font-bold font-mono text-cyan-300 tabular-nums">{stats.totalOnus}</div>
          <div className="text-[11px] text-slate-500 mt-0.5">Synced into olt_onus</div>
        </div>
        <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-3">
          <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">Online / LOS Offline</div>
          <div className="mt-1 text-xl font-bold font-mono tabular-nums">
            <span className="text-emerald-400">{stats.onlineOnus}</span>
            <span className="text-slate-600 mx-1">/</span>
            <span className="text-rose-400">{stats.offlineOnus}</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">Real-time optical link state</div>
        </div>
        <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-3">
          <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">Auto-Matched Users</div>
          <div className="mt-1 text-xl font-bold font-mono text-emerald-300 tabular-nums">
            {stats.matchedUsers}
            <span className="text-xs font-normal text-slate-400 ml-1.5">({matchRatePct}%)</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">PPPoE ID • Phone • Full Name</div>
        </div>
      </div>

      {/* Bridged Multi-OLT Switcher Cards */}
      {bridgedOlts.length > 0 && (
        <div className="space-y-2">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
            <Server className="w-3.5 h-3.5 text-cyan-400" />
            Synced OLT Chassis ({bridgedOlts.length})
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            <button
              type="button"
              onClick={() => setSelectedBridgedOltId('ALL')}
              className={`text-left p-3 rounded-xl border transition-all ${
                selectedBridgedOltId === 'ALL'
                  ? 'bg-cyan-950/50 border-cyan-500/70 text-white'
                  : 'bg-slate-950/60 border-slate-800 hover:border-slate-700 text-slate-300'
              }`}
            >
              <div className="font-bold text-xs">All Bridged OLTs</div>
              <div className="text-[11px] text-slate-400 mt-0.5 font-mono">
                {stats.onlineOnus} Online • {stats.offlineOnus} LOS
              </div>
            </button>
            {bridgedOlts.map((olt) => {
              const selected = selectedBridgedOltId === olt.id;
              return (
                <button
                  key={olt.id}
                  type="button"
                  onClick={() => setSelectedBridgedOltId(olt.id)}
                  className={`text-left p-3 rounded-xl border transition-all ${
                    selected
                      ? 'bg-cyan-950/50 border-cyan-500/70 text-white'
                      : 'bg-slate-950/60 border-slate-800 hover:border-slate-700 text-slate-300'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-xs truncate">{olt.name}</span>
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        olt.reachable ? 'bg-emerald-400' : 'bg-rose-400'
                      }`}
                    />
                  </div>
                  <div className="text-[10px] text-slate-400 font-mono mt-0.5 truncate">
                    {olt.ip_address || 'Local LAN'} • {olt.vendor || 'V-SOL'} {olt.model || ''}
                  </div>
                  <div className="flex items-center justify-between text-[11px] mt-1.5 font-mono">
                    <span>
                      <span className="text-emerald-400">{olt.online_onus}</span>
                      <span className="text-slate-500">/</span>
                      <span className="text-slate-200">{olt.total_onus}</span> ONUs
                    </span>
                    <span className="text-[10px] text-slate-500">{formatRelativeTime(olt.last_synced_at)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Live Bridged ONU Telemetry & Auto-Match Table */}
      {bridgedOnus.length > 0 && (
        <div className="space-y-3 pt-1">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-2.5">
            <div className="relative flex-1 max-w-md">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search OLT description, matched username, MAC/Serial, PON..."
                className="w-full pl-8 pr-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-cyan-500"
              />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'ALL', label: `All (${bridgedOnus.length})` },
                  { id: 'MATCHED', label: `Matched (${stats.matchedUsers})` },
                  { id: 'UNMATCHED', label: `Unmatched (${Math.max(0, stats.totalOnus - stats.matchedUsers)})` },
                  { id: 'ONLINE', label: 'Online' },
                  { id: 'LOS', label: 'Offline / LOS' },
                  { id: 'WEAK', label: 'Weak Rx (≤ -25)' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setOnuFilter(tab.id)}
                  className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border transition-colors ${
                    onuFilter === tab.id
                      ? 'bg-cyan-600 text-white border-cyan-500'
                      : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/60">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-950 text-[10px] uppercase tracking-wider text-slate-400">
                  <th className="px-3 py-2.5 font-semibold">OLT / PON / ONU</th>
                  <th className="px-3 py-2.5 font-semibold">MAC / Serial</th>
                  <th className="px-3 py-2.5 font-semibold">OLT Description</th>
                  <th className="px-3 py-2.5 font-semibold">Auto-Matched Subscriber</th>
                  <th className="px-3 py-2.5 font-semibold">Rx Power</th>
                  <th className="px-3 py-2.5 font-semibold">Distance</th>
                  <th className="px-3 py-2.5 font-semibold">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 text-xs">
                {filteredBridgedOnus.slice(0, 150).map((onu) => {
                  const onuOnline = String(onu.status || '').toUpperCase() === 'ONLINE';
                  return (
                    <tr key={onu.id} className="hover:bg-slate-900/70 transition-colors">
                      <td className="px-3 py-2.5 font-mono whitespace-nowrap">
                        <div className="text-slate-200 font-semibold">{onu.olt_name || 'OLT'}</div>
                        <div className="text-[11px] text-cyan-300">
                          {onu.pon_port} / ONU {onu.onu_id}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-300 whitespace-nowrap">
                        {onu.mac_or_serial || '—'}
                      </td>
                      <td className="px-3 py-2.5 text-slate-200 max-w-[220px] truncate" title={onu.description || ''}>
                        {onu.description || <span className="text-slate-500 italic">No description</span>}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        {onu.matched_subscriber_id ? (
                          <div className="inline-flex items-center gap-1.5">
                            <Link2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                            <span className="font-semibold text-emerald-300 font-mono">
                              {onu.matched_username || onu.matched_subscriber_id}
                            </span>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800/80">
                              {formatMatchMethodLabel(onu.match_method)}
                            </span>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-500">Unmatched</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded border font-mono text-[11px] font-bold tabular-nums ${getRxPowerStyle(
                            onu.rx_power_dbm,
                            onu.status
                          )}`}
                        >
                          {onu.rx_power_dbm !== null && onu.rx_power_dbm !== undefined
                            ? `${Number(onu.rx_power_dbm).toFixed(2)} dBm`
                            : 'N/A'}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-300 tabular-nums whitespace-nowrap">
                        {onu.distance_meters !== null && onu.distance_meters !== undefined
                          ? `${onu.distance_meters} m`
                          : '—'}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        {onuOnline ? (
                          <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-800 font-mono font-bold">
                            <Wifi className="w-3 h-3" />
                            ONLINE
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-rose-950 text-rose-300 border border-rose-800 font-mono font-bold">
                            <WifiOff className="w-3 h-3" />
                            OFFLINE_LOS
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {filteredBridgedOnus.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-4 py-6 text-center text-slate-400">
                      No bridged ONUs match the active filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            {filteredBridgedOnus.length > 150 && (
              <div className="px-3 py-2 text-[11px] text-slate-400 border-t border-slate-800 bg-slate-950">
                Showing first 150 of {filteredBridgedOnus.length} bridged ONUs — use search or OLT filter to narrow results.
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
