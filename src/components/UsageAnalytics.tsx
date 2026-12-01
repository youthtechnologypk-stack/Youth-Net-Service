import React, { useState, useMemo, useEffect } from 'react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ReferenceLine,
  ComposedChart,
  Bar,
  Line,
} from 'recharts';
import {
  Activity,
  User,
  ArrowUpRight,
  ArrowDownLeft,
  Zap,
  BarChart3,
  Sliders,
  TrendingUp,
  Clock,
  Radio,
  HardDrive,
  Gauge,
  Percent,
  Search,
  X,
  Filter,
  CheckCircle2,
  ChevronRight,
  Sparkles,
} from 'lucide-react';
import { useISP } from '../context/ISPContext';
import { useTheme } from '../context/ThemeContext';
import { ActiveSession, Customer } from '../types/isp';
import { fetchMikrotikInterfaceTrafficOnce } from '../lib/billingAndNetwork';
import { safeMikrotikFetch } from '../services/mikrotikRestClient';

interface LiveInterfaceItem {
  id: string;
  name: string;
  type: string;
  comment?: string;
  running?: boolean;
}

interface TrafficSample {
  time: string;
  rxMbps: number;
  txMbps: number;
}

export const UsageAnalytics: React.FC = () => {
  const { isDark } = useTheme();
  const {
    routers,
    selectedRouterId,
    bandwidthHistory,
    activeSessions,
    routerInterfaces,
    customers,
    packages,
    isTrafficStreaming,
    setIsTrafficStreaming,
  } = useISP();

  const currentRouter = useMemo(
    () => (routers || []).find((r) => r.id === selectedRouterId) || (routers || [])[0],
    [routers, selectedRouterId]
  );

  const [analyticsView, setAnalyticsView] = useState<'interface' | 'subscriber' | 'top_talkers'>('interface');
  const [liveInterfaces, setLiveInterfaces] = useState<LiveInterfaceItem[]>([]);
  const [selectedInterface, setSelectedInterface] = useState<string>('');
  const [liveInterfaceHistory, setLiveInterfaceHistory] = useState<TrafficSample[]>([]);
  const [timeRange, setTimeRange] = useState<'realtime' | '1h' | '24h' | '7d'>('realtime');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedSubscriberUsername, setSelectedSubscriberUsername] = useState<string>(
    activeSessions[0]?.username || ''
  );

  // 1. Dynamically fetch real interfaces from /api/mikrotik/interface via authenticated safeMikrotikFetch
  useEffect(() => {
    let isMounted = true;
    const loadInterfaces = async () => {
      try {
        const res = await safeMikrotikFetch('/api/mikrotik/interface', {}, currentRouter);
        if (!res.ok) return;
        const data = await res.json();
        if (!Array.isArray(data) || !isMounted) return;

        const parsed: LiveInterfaceItem[] = data
          .filter((item: any) => {
            const name = String(item?.name || '').trim();
            return Boolean(name) && !name.startsWith('<pppoe-');
          })
          .map((item: any, idx: number) => ({
            id: item['.id'] || `iface-${idx}`,
            name: String(item.name || '').trim(),
            type: String(item.type || 'ether'),
            comment: item.comment || undefined,
            running: item.running === 'true' || item.running === true,
          }));

        if (parsed.length > 0) {
          setLiveInterfaces(parsed);
          setSelectedInterface((prev) => {
            if (prev && parsed.some((p) => p.name === prev)) return prev;
            const configuredWan = currentRouter?.wanInterface
              ? parsed.find((p) => p.name.toLowerCase() === currentRouter.wanInterface!.toLowerCase())
              : undefined;
            const preferred =
              configuredWan ||
              parsed.find((p) => /wan|ether1|sfp/i.test(p.name) && p.running !== false) ||
              parsed.find((p) => /ether|sfp|bridge/i.test(p.name)) ||
              parsed[0];
            return preferred.name;
          });
        }
      } catch (err) {
        console.warn('Could not load /api/mikrotik/interface:', err);
      }
    };

    loadInterfaces();
    return () => {
      isMounted = false;
    };
  }, [currentRouter]);

  // Fallback interface list combining live /api/mikrotik/interface and context routerInterfaces
  const availableInterfaces = useMemo<LiveInterfaceItem[]>(() => {
    if (liveInterfaces.length > 0) return liveInterfaces;
    if (routerInterfaces && routerInterfaces.length > 0) {
      return routerInterfaces
        .filter((i) => i?.name && !i.name.startsWith('<pppoe-'))
        .map((i) => ({
          id: i.id,
          name: i.name,
          type: i.type,
          comment: i.comment,
        }));
    }
    return [
      { id: 'if-1', name: 'ether1-WAN', type: 'ether', comment: 'Primary Uplink' },
      { id: 'if-2', name: 'sfp-sfpplus1', type: 'ether', comment: '10G Fiber Trunk' },
      { id: 'if-3', name: 'bridge', type: 'bridge', comment: 'Local Bridge' },
    ];
  }, [liveInterfaces, routerInterfaces]);

  useEffect(() => {
    if (!selectedInterface && availableInterfaces.length > 0) {
      setSelectedInterface(availableInterfaces[0].name);
    }
  }, [availableInterfaces, selectedInterface]);

  // 2. Poll /api/mikrotik/interface/monitor-traffic via authenticated safeMikrotikFetch every 15 seconds (single in-flight lock)
  useEffect(() => {
    if (!selectedInterface || !isTrafficStreaming) return;
    let isMounted = true;
    let inFlight = false;

    // Reset series when switching port so graph clearly reflects new interface
    setLiveInterfaceHistory([]);

    const pollInterfaceTraffic = async () => {
      if (inFlight || (typeof document !== 'undefined' && document.hidden)) return;
      inFlight = true;
      try {
        const sample = await fetchMikrotikInterfaceTrafficOnce(selectedInterface, currentRouter);
        if (!isMounted) return;

        const nowStr = new Date().toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });

        if (sample.ok) {
          setLiveInterfaceHistory((prev) => {
            const next = [
              ...prev,
              {
                time: nowStr,
                rxMbps: sample.rxMbps,
                txMbps: sample.txMbps,
              },
            ];
            return next.slice(-30);
          });
        } else if (bandwidthHistory && bandwidthHistory.length > 0) {
          const last = bandwidthHistory[bandwidthHistory.length - 1];
          setLiveInterfaceHistory((prev) => {
            const next = [
              ...prev,
              {
                time: nowStr,
                rxMbps: Number(last?.rxMbps || 0),
                txMbps: Number(last?.txMbps || 0),
              },
            ];
            return next.slice(-30);
          });
        }
      } finally {
        inFlight = false;
      }
    };

    pollInterfaceTraffic();
    const timer = setInterval(pollInterfaceTraffic, 15000);

    return () => {
      isMounted = false;
      clearInterval(timer);
    };
  }, [selectedInterface, isTrafficStreaming, currentRouter?.id]);

  const effectiveHistory = useMemo(() => {
    if (liveInterfaceHistory.length > 0) return liveInterfaceHistory;
    return bandwidthHistory || [];
  }, [liveInterfaceHistory, bandwidthHistory]);

  // Selected session & matching customer & package
  const currentSession = activeSessions.find((s) => s.username === selectedSubscriberUsername) || activeSessions[0] || null;
  const currentCustomer = (currentSession ? customers.find((c) => c.pppoeUsername === currentSession.username) : null) || customers[0] || null;
  const currentPackage = (currentCustomer?.packageId ? packages.find((p) => p.id === currentCustomer.packageId) : null) || (currentSession?.profileName ? packages.find((p) => p.mikrotikProfile === currentSession.profileName) : null) || packages[0] || null;

  // Calculate 95th percentile and peak for interface
  const stats = useMemo(() => {
    const rxValues = effectiveHistory.map((d) => Number(d.rxMbps) || 0).sort((a, b) => a - b);
    const txValues = effectiveHistory.map((d) => Number(d.txMbps) || 0).sort((a, b) => a - b);
    const p95Index = rxValues.length > 0 ? Math.min(rxValues.length - 1, Math.floor(rxValues.length * 0.95)) : 0;
    const p95Rx = Number((rxValues[p95Index] || 0).toFixed(2));
    const p95Tx = Number((txValues[p95Index] || 0).toFixed(2));
    const peakRx = Number(Math.max(...effectiveHistory.map((d) => Number(d.rxMbps) || 0), 0).toFixed(2));
    const peakTx = Number(Math.max(...effectiveHistory.map((d) => Number(d.txMbps) || 0), 0).toFixed(2));
    const currentRx = Number((effectiveHistory[effectiveHistory.length - 1]?.rxMbps || 0).toFixed(2));
    const currentTx = Number((effectiveHistory[effectiveHistory.length - 1]?.txMbps || 0).toFixed(2));

    return { p95Rx, p95Tx, peakRx, peakTx, currentRx, currentTx };
  }, [effectiveHistory]);

  // Real interface chart data derived strictly from live bandwidth telemetry
  const interfaceChartData = useMemo(() => {
    return effectiveHistory.map((d) => ({
      time: d.time,
      rx: d.rxMbps,
      tx: d.txMbps,
      total: Number(((Number(d.rxMbps) || 0) + (Number(d.txMbps) || 0)).toFixed(2)),
    }));
  }, [effectiveHistory]);

  // Real data for the selected individual PPPoE subscriber session
  const subscriberChartData = useMemo(() => {
    if (!currentSession) return [];
    const pkgCapRx = currentPackage?.downloadSpeedMbps || 50;
    const nowStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    return [
      {
        time: nowStr,
        rxMbps: currentSession.rxRateMbps,
        txMbps: currentSession.txRateMbps,
        volumeMb: Number(((currentSession.bytesInMb + currentSession.bytesOutMb) || 0).toFixed(1)),
        capRx: pkgCapRx,
      },
    ];
  }, [currentSession, currentPackage]);

  // Top Talkers Ranking
  const topTalkersData = useMemo(() => {
    return (activeSessions || []).map((session) => {
      const cust = (customers || []).find((c) => c.pppoeUsername === session.username);
      const pkg = (packages || []).find((p) => p.mikrotikProfile === session.profileName);
      const totalRate = session.rxRateMbps + session.txRateMbps;
      const totalGb = Number(((session.bytesInMb + session.bytesOutMb) / 1024).toFixed(2));
      const cap = pkg?.downloadSpeedMbps || 50;
      const utilization = Math.min(100, Math.round((session.rxRateMbps / cap) * 100));

      return {
        username: session.username,
        name: cust?.name || session.customerName || session.username,
        ip: session.address,
        profile: session.profileName,
        rxRate: session.rxRateMbps,
        txRate: session.txRateMbps,
        totalRate: totalRate,
        totalGb: totalGb,
        utilization: utilization,
        cap: cap,
      };
    }).sort((a, b) => b.totalRate - a.totalRate);
  }, [activeSessions, customers, packages]);

  // Filtered sessions based on search query (username, name, IP, or profile)
  const filteredSessions = useMemo(() => {
    if (!searchQuery.trim()) return activeSessions;
    const q = searchQuery.toLowerCase().trim();
    return activeSessions.filter((s) => {
      const cust = customers.find((c) => c.pppoeUsername === s.username);
      return (
        s.username.toLowerCase().includes(q) ||
        (s.customerName && s.customerName.toLowerCase().includes(q)) ||
        (cust?.name && cust.name.toLowerCase().includes(q)) ||
        s.address.includes(q) ||
        s.profileName.toLowerCase().includes(q)
      );
    });
  }, [activeSessions, customers, searchQuery]);

  // Filtered Top Talkers based on search query
  const filteredTopTalkers = useMemo(() => {
    if (!searchQuery.trim()) return topTalkersData;
    const q = searchQuery.toLowerCase().trim();
    return topTalkersData.filter(
      (t) =>
        t.username.toLowerCase().includes(q) ||
        t.name.toLowerCase().includes(q) ||
        t.ip.includes(q) ||
        t.profile.toLowerCase().includes(q)
    );
  }, [topTalkersData, searchQuery]);

  // Synchronize selected subscriber if current selection doesn't match search query
  useEffect(() => {
    if (searchQuery.trim() && filteredSessions.length > 0) {
      const isCurrentInMatches = filteredSessions.some(
        (s) => s.username === selectedSubscriberUsername
      );
      if (!isCurrentInMatches) {
        setSelectedSubscriberUsername(filteredSessions[0].username);
      }
    }
  }, [searchQuery, filteredSessions, selectedSubscriberUsername]);

  // Custom Dark-NOC Glassmorphic Recharts Tooltip for Interface Chart
  const CustomInterfaceTooltip = ({ active, payload, label }: any) => {
    if (active && payload && payload.length) {
      return (
        <div className="bg-slate-950/90 backdrop-blur-xl border border-cyan-500/30 rounded-xl p-3 shadow-[0_8px_32px_rgba(6,182,212,0.18)] text-xs font-mono tabular-nums min-w-[220px]">
          <div className="text-slate-300 font-bold mb-1.5 pb-1 border-b border-slate-800/80 flex items-center justify-between gap-4">
            <span>{label}</span>
            <span className="text-cyan-400">{selectedInterface}</span>
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-4 text-emerald-400">
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-emerald-400 shadow-[0_0_8px_#10b981]" />
                Download (RX):
              </span>
              <span className="font-bold">{payload[0]?.value} Mbps</span>
            </div>
            <div className="flex items-center justify-between gap-4 text-cyan-400">
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-cyan-400 shadow-[0_0_8px_#06b6d4]" />
                Upload (TX):
              </span>
              <span className="font-bold">{payload[1]?.value} Mbps</span>
            </div>
            <div className="pt-1.5 mt-1 border-t border-slate-800/80 flex items-center justify-between gap-4 text-slate-300">
              <span>Aggregate:</span>
              <span className="font-bold text-white">
                {((payload[0]?.value || 0) + (payload[1]?.value || 0)).toFixed(1)} Mbps
              </span>
            </div>
          </div>
        </div>
      );
    }
    return null;
  };

  // Custom Dark Tooltip for Subscriber Chart
  const CustomSubscriberTooltip = ({ active, payload, label }: any) => {
    if (active && payload && payload.length) {
      const rx = payload[0]?.value || 0;
      const tx = payload[1]?.value || 0;
      const cap = currentPackage?.downloadSpeedMbps || 50;
      const pct = Math.round((rx / cap) * 100);

      return (
        <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 shadow-xl text-xs font-mono">
          <div className="text-slate-400 font-semibold mb-1 flex items-center justify-between gap-4">
            <span>{label}</span>
            <span className="text-indigo-400 font-sans">{currentCustomer?.name || currentSession?.username || 'Subscriber'}</span>
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-4 text-emerald-400">
              <span>Subscriber RX:</span>
              <span className="font-bold">{rx} Mbps</span>
            </div>
            <div className="flex items-center justify-between gap-4 text-cyan-400">
              <span>Subscriber TX:</span>
              <span className="font-bold">{tx} Mbps</span>
            </div>
            <div className="flex items-center justify-between gap-4 text-indigo-300">
              <span>Plan Speed Cap:</span>
              <span>{cap} Mbps</span>
            </div>
            <div className="pt-1 mt-1 border-t border-slate-800 flex items-center justify-between gap-4">
              <span className="text-slate-400">Profile Utilization:</span>
              <span className={`font-bold ${pct > 85 ? 'text-rose-400' : 'text-emerald-400'}`}>
                {pct}% of max
              </span>
            </div>
          </div>
        </div>
      );
    }
    return null;
  };

  return (
    <div className="bg-white dark:bg-[#0F172A]/90 backdrop-blur-xl border border-slate-300 dark:border-slate-800/90 rounded-2xl p-5 shadow-[0_1px_3px_rgba(15,23,42,0.06)] dark:shadow-[0_12px_40px_rgba(2,6,23,0.45)] space-y-5">
      {/* Top Banner & Mode Selector */}
      <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800/80">
        <div>
          <div className="flex items-center gap-2">
            <Activity className="w-5 h-5 text-cyan-400" />
            <h3 className="text-base font-bold text-white">Carrier Usage Analytics & Bandwidth Trends</h3>
            <span className="text-[10px] px-2 py-0.5 rounded bg-cyan-950 text-cyan-300 border border-cyan-800 font-mono">
              Recharts Telemetry
            </span>
          </div>
          <p className="text-xs text-slate-400">
            Real-time interface throughput, 95th-percentile billing metrics, and subscriber PPPoE historical profiles.
          </p>
        </div>

        {/* Right Controls: Search bar & View Switcher */}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 w-full lg:w-auto">
          {/* Search Option for Usage Analytics */}
          <div className="relative w-full sm:w-64">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 text-slate-400 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search subscriber, IP, plan profile..."
              className="w-full bg-slate-950 border border-slate-700/80 hover:border-cyan-500/50 focus:border-cyan-500 rounded-lg pl-8 pr-7 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-cyan-500/50 font-mono transition"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-2 text-slate-400 hover:text-white p-0.5 rounded transition cursor-pointer"
                title="Clear Search"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {/* View Switcher: Interface vs Subscriber vs Top Talkers */}
          <div className="flex bg-slate-950 p-1 rounded-lg border border-slate-800 shrink-0">
            <button
              onClick={() => setAnalyticsView('interface')}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition flex items-center gap-1.5 ${
                analyticsView === 'interface'
                  ? 'bg-[#3B66F5] text-white dark:bg-cyan-600 dark:text-slate-950 shadow-none dark:shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Activity className="w-3.5 h-3.5" />
              <span>Interface Throughput</span>
            </button>

            <button
              onClick={() => setAnalyticsView('subscriber')}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition flex items-center gap-1.5 ${
                analyticsView === 'subscriber'
                  ? 'bg-[#3B66F5] text-white dark:bg-indigo-600 dark:text-white shadow-none dark:shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <User className="w-3.5 h-3.5" />
              <span>Subscriber Session Trends</span>
            </button>

            <button
              onClick={() => setAnalyticsView('top_talkers')}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition flex items-center gap-1.5 ${
                analyticsView === 'top_talkers'
                  ? 'bg-[#3B66F5] text-white dark:bg-emerald-600 dark:text-slate-950 shadow-none dark:shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" />
              <span>Top Talkers</span>
            </button>
          </div>
        </div>
      </div>

      {/* Active Search Filter Banner */}
      {searchQuery.trim() && (
        <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-950/80 border border-cyan-800/60 px-3.5 py-2 rounded-xl text-xs font-mono animate-fade-in">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="w-2 h-2 rounded-full bg-cyan-400 animate-pulse" />
            <span className="text-slate-400">Search Filter:</span>
            <span className="text-cyan-300 font-bold bg-slate-900 px-2 py-0.5 rounded border border-slate-800">
              "{searchQuery}"
            </span>
            <span className="text-slate-500">
              ({filteredSessions.length} session{filteredSessions.length === 1 ? '' : 's'} matched)
            </span>
          </div>

          <div className="flex items-center gap-2">
            {analyticsView !== 'subscriber' && filteredSessions.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSelectedSubscriberUsername(filteredSessions[0].username);
                  setAnalyticsView('subscriber');
                }}
                className="text-[11px] text-cyan-400 hover:underline flex items-center gap-1 cursor-pointer font-bold"
              >
                <span>View "{filteredSessions[0].username}" trend chart &rarr;</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="text-[11px] text-slate-400 hover:text-rose-300 underline cursor-pointer"
            >
              Reset Filter
            </button>
          </div>
        </div>
      )}

      {/* VIEW 1: INTERFACE THROUGHPUT ANALYTICS */}
      {analyticsView === 'interface' && (
        <div className="space-y-4">
          {/* Sub-controls: Interface Selector & Timeframe */}
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2">
              <span className="text-slate-400 font-mono">Port / Interface:</span>
              <select
                value={selectedInterface}
                onChange={(e) => setSelectedInterface(e.target.value)}
                className="bg-slate-950 border border-slate-700 text-cyan-300 font-mono text-xs px-2.5 py-1.5 rounded-lg focus:outline-none focus:border-cyan-500"
              >
                {availableInterfaces.map((iface) => (
                  <option key={iface.id} value={iface.name}>
                    {iface.name} ({iface.type}{iface.comment ? ` - ${iface.comment}` : ''})
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-2">
              {/* Timeframe pill buttons */}
              <div className="flex bg-slate-950 p-1 rounded-lg border border-slate-800 text-[11px] font-mono">
                {[
                  { id: 'realtime', label: 'Live 30s' },
                  { id: '1h', label: '1 Hour' },
                  { id: '24h', label: '24 Hours' },
                  { id: '7d', label: '7 Days' },
                ].map((item) => (
                  <button
                    key={item.id}
                    onClick={() => setTimeRange(item.id as any)}
                    className={`px-2.5 py-1 rounded transition ${
                      timeRange === item.id
                        ? 'bg-slate-800 text-cyan-400 font-bold'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {timeRange === 'realtime' && (
                <button
                  onClick={() => setIsTrafficStreaming(!isTrafficStreaming)}
                  className={`px-2.5 py-1 text-xs rounded font-medium transition ${
                    isTrafficStreaming
                      ? 'bg-slate-800 text-cyan-400 border border-cyan-800/60'
                      : 'bg-amber-950 text-amber-300 border border-amber-800'
                  }`}
                >
                  {isTrafficStreaming ? 'Streaming ●' : 'Paused ||'}
                </button>
              )}
            </div>
          </div>

          {/* Metric KPI chips */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono">
            <div className="bg-slate-950/80 p-2.5 rounded-lg border border-slate-800">
              <span className="text-slate-400 block text-[11px]">Current Download (RX)</span>
              <span className="text-emerald-400 font-bold text-sm flex items-center gap-1 mt-0.5">
                <ArrowDownLeft className="w-3.5 h-3.5" />
                {stats.currentRx} Mbps
              </span>
            </div>

            <div className="bg-slate-950/80 p-2.5 rounded-lg border border-slate-800">
              <span className="text-slate-400 block text-[11px]">Current Upload (TX)</span>
              <span className="text-cyan-400 font-bold text-sm flex items-center gap-1 mt-0.5">
                <ArrowUpRight className="w-3.5 h-3.5" />
                {stats.currentTx} Mbps
              </span>
            </div>

            <div className="bg-slate-950/80 p-2.5 rounded-lg border border-slate-800">
              <span className="text-slate-400 block text-[11px]">95th Percentile Committed</span>
              <span className="text-indigo-300 font-bold text-sm mt-0.5 block">
                {stats.p95Rx} Mbps
              </span>
            </div>

            <div className="bg-slate-950/80 p-2.5 rounded-lg border border-slate-800">
              <span className="text-slate-400 block text-[11px]">Peak Throughput Observed</span>
              <span className="text-amber-400 font-bold text-sm mt-0.5 block">
                {stats.peakRx} Mbps
              </span>
            </div>
          </div>

          {/* Recharts Area Chart for Interface (Neon Cyan/Emerald NOC Glow) */}
          <div className="bg-slate-950/90 backdrop-blur-md rounded-xl p-4 border border-slate-800/80 shadow-inner h-[290px]">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart
                data={interfaceChartData}
                margin={{ top: 10, right: 12, left: -12, bottom: 0 }}
              >
                <defs>
                  <linearGradient id="colorRx" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#10b981" stopOpacity={0.48} />
                    <stop offset="65%" stopColor="#10b981" stopOpacity={0.12} />
                    <stop offset="100%" stopColor="#10b981" stopOpacity={0.0} />
                  </linearGradient>
                  <linearGradient id="colorTx" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#22d3ee" stopOpacity={0.45} />
                    <stop offset="65%" stopColor="#06b6d4" stopOpacity={0.12} />
                    <stop offset="100%" stopColor="#06b6d4" stopOpacity={0.0} />
                  </linearGradient>
                  <filter id="nocNeonGlow" x="-20%" y="-20%" width="140%" height="140%">
                    <feGaussianBlur stdDeviation="2.5" result="coloredBlur" />
                    <feMerge>
                      <feMergeNode in="coloredBlur" />
                      <feMergeNode in="SourceGraphic" />
                    </feMerge>
                  </filter>
                </defs>
                <CartesianGrid
                  stroke={isDark ? '#1e293b' : '#D5DEE8'}
                  strokeDasharray="3 3"
                  opacity={isDark ? 0.5 : 0.9}
                  vertical={false}
                />
                <XAxis
                  dataKey="time"
                  stroke={isDark ? '#64748b' : '#475569'}
                  fontSize={10}
                  tickLine={false}
                  axisLine={false}
                  fontFamily="monospace"
                />
                <YAxis
                  stroke={isDark ? '#64748b' : '#475569'}
                  fontSize={10}
                  tickLine={false}
                  axisLine={false}
                  fontFamily="monospace"
                  tickFormatter={(val) => `${val}M`}
                />
                <Tooltip
                  content={<CustomInterfaceTooltip />}
                  cursor={{ stroke: '#38bdf8', strokeWidth: 1, strokeDasharray: '4 4' }}
                />
                <Legend
                  verticalAlign="top"
                  align="right"
                  iconType="circle"
                  wrapperStyle={{ fontSize: '11px', fontFamily: 'monospace', paddingBottom: '8px' }}
                />
                <ReferenceLine
                  y={stats.p95Rx}
                  stroke="#818cf8"
                  strokeDasharray="4 4"
                  label={{
                    value: `95th %ile (${stats.p95Rx}M)`,
                    fill: '#a5b4fc',
                    fontSize: 10,
                    position: 'insideTopLeft',
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="rx"
                  name="Download (RX)"
                  stroke="#34d399"
                  strokeWidth={2.75}
                  fillOpacity={1}
                  fill="url(#colorRx)"
                  filter="url(#nocNeonGlow)"
                  activeDot={{ r: 5, fill: '#10b981', stroke: '#ecfdf5', strokeWidth: 2 }}
                  isAnimationActive={timeRange !== 'realtime'}
                />
                <Area
                  type="monotone"
                  dataKey="tx"
                  name="Upload (TX)"
                  stroke="#22d3ee"
                  strokeWidth={2.5}
                  fillOpacity={1}
                  fill="url(#colorTx)"
                  filter="url(#nocNeonGlow)"
                  activeDot={{ r: 5, fill: '#06b6d4', stroke: '#ecfeff', strokeWidth: 2 }}
                  isAnimationActive={timeRange !== 'realtime'}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {/* VIEW 2: INDIVIDUAL SUBSCRIBER PPPoE TRENDS */}
      {analyticsView === 'subscriber' && (
        <div className="space-y-4">
          {/* Subscriber Selector & Package Profile Header */}
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-slate-950 p-3 rounded-lg border border-slate-800 text-xs">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="text-slate-400 font-mono">Select PPPoE Session:</span>
              <select
                value={selectedSubscriberUsername}
                onChange={(e) => setSelectedSubscriberUsername(e.target.value)}
                className="bg-slate-900 border border-slate-700 text-cyan-300 font-mono text-xs px-3 py-1.5 rounded-md focus:outline-none focus:border-cyan-500 cursor-pointer"
              >
                {filteredSessions.map((session) => (
                  <option key={session.id} value={session.username}>
                    {session.username} - {session.customerName} ({session.profileName})
                  </option>
                ))}
              </select>
              {searchQuery.trim() && (
                <span className="text-[11px] text-cyan-400 font-mono">
                  ({filteredSessions.length} match{filteredSessions.length === 1 ? '' : 'es'})
                </span>
              )}
            </div>

            <div className="flex items-center gap-3 font-mono text-[11px]">
              <span className="text-slate-400">Assigned IP:</span>
              <span className="text-cyan-400">{currentSession?.address || currentCustomer?.assignedIp || 'N/A'}</span>
              <span className="text-slate-600">|</span>
              <span className="text-slate-400">ONT Signal:</span>
              <span className="text-emerald-400 font-bold">{currentCustomer?.ontSignalDbm ?? 'N/A'} dBm</span>
            </div>
          </div>

          {/* Quick Clickable Match Chips when filtering */}
          {searchQuery.trim() && filteredSessions.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap text-[11px] font-mono">
              <span className="text-slate-500">Quick Match Switch:</span>
              {filteredSessions.slice(0, 5).map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSelectedSubscriberUsername(s.username)}
                  className={`px-2 py-0.5 rounded-md border transition cursor-pointer ${
                    selectedSubscriberUsername === s.username
                      ? 'bg-cyan-600 text-slate-950 font-bold border-cyan-500 shadow-sm'
                      : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700'
                  }`}
                >
                  {s.username} ({s.address})
                </button>
              ))}
            </div>
          )}

          {/* Empty search state for subscriber trends */}
          {filteredSessions.length === 0 && (
            <div className="p-6 text-center bg-slate-950/70 border border-slate-800 rounded-xl space-y-2">
              <Search className="w-6 h-6 text-slate-600 mx-auto" />
              <p className="text-sm font-bold text-slate-300">
                No active PPPoE subscribers matched "{searchQuery}"
              </p>
              <p className="text-xs text-slate-500">
                Try searching by PPPoE username, subscriber name, or IP (192.168.8...)
              </p>
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="mt-2 px-3 py-1 bg-slate-800 hover:bg-slate-700 text-cyan-300 rounded text-xs font-mono font-bold cursor-pointer"
              >
                Clear Search Filter
              </button>
            </div>
          )}

          {/* Subscriber Telemetry Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono">
            <div className="bg-slate-950/80 p-2.5 rounded-lg border border-slate-800">
              <span className="text-slate-400 block text-[11px]">Subscribed Plan</span>
              <span className="text-white font-bold text-sm block mt-0.5">
                {currentPackage?.downloadSpeedMbps || 50} Mbps
              </span>
              <span className="text-[10px] text-slate-500">{currentPackage?.name || 'Standard Plan'}</span>
            </div>

            <div className="bg-slate-950/80 p-2.5 rounded-lg border border-slate-800">
              <span className="text-slate-400 block text-[11px]">Current Live RX Rate</span>
              <span className="text-emerald-400 font-bold text-sm block mt-0.5">
                {currentSession?.rxRateMbps || 0} Mbps
              </span>
              <span className="text-[10px] text-emerald-500/80">
                {Math.round(((currentSession?.rxRateMbps || 0) / (currentPackage?.downloadSpeedMbps || 50)) * 100)}% of plan
              </span>
            </div>

            <div className="bg-slate-950/80 p-2.5 rounded-lg border border-slate-800">
              <span className="text-slate-400 block text-[11px]">Current Live TX Rate</span>
              <span className="text-cyan-400 font-bold text-sm block mt-0.5">
                {currentSession?.txRateMbps || 0} Mbps
              </span>
              <span className="text-[10px] text-slate-500">Upstream rate</span>
            </div>

            <div className="bg-slate-950/80 p-2.5 rounded-lg border border-slate-800">
              <span className="text-slate-400 block text-[11px]">Session Data Transferred</span>
              <span className="text-indigo-300 font-bold text-sm block mt-0.5">
                {(((currentSession?.bytesInMb || 0) + (currentSession?.bytesOutMb || 0)) / 1024).toFixed(2)} GB
              </span>
              <span className="text-[10px] text-slate-500">Uptime: {currentSession?.uptime || 'N/A'}</span>
            </div>
          </div>

          {/* Recharts Composed Chart for Subscriber Session */}
          <div className="bg-slate-950 rounded-xl p-4 border border-slate-800/80 h-[280px]">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                data={subscriberChartData}
                margin={{ top: 10, right: 10, left: -15, bottom: 0 }}
              >
                <defs>
                  <linearGradient id="subRxGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10b981" stopOpacity={0.4} />
                    <stop offset="95%" stopColor="#10b981" stopOpacity={0.0} />
                  </linearGradient>
                  <linearGradient id="subTxGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#06b6d4" stopOpacity={0.4} />
                    <stop offset="95%" stopColor="#06b6d4" stopOpacity={0.0} />
                  </linearGradient>
                </defs>
                <CartesianGrid
                  stroke={isDark ? '#1e293b' : '#E2E8F0'}
                  strokeDasharray="3 3"
                  opacity={isDark ? 0.6 : 0.95}
                />
                <XAxis
                  dataKey="time"
                  stroke={isDark ? '#64748b' : '#475569'}
                  fontSize={10}
                  tickLine={false}
                  fontFamily="monospace"
                />
                <YAxis
                  stroke={isDark ? '#64748b' : '#475569'}
                  fontSize={10}
                  tickLine={false}
                  fontFamily="monospace"
                  tickFormatter={(val) => `${val}M`}
                />
                <Tooltip content={<CustomSubscriberTooltip />} />
                <Legend
                  verticalAlign="top"
                  align="right"
                  iconType="circle"
                  wrapperStyle={{ fontSize: '11px', fontFamily: 'monospace', paddingBottom: '8px' }}
                />
                <ReferenceLine
                  y={currentPackage?.downloadSpeedMbps || 50}
                  stroke="#f43f5e"
                  strokeDasharray="3 3"
                  label={{
                    value: `Plan Limit (${currentPackage?.downloadSpeedMbps || 50} Mbps)`,
                    fill: '#fda4af',
                    fontSize: 10,
                    position: 'insideTopLeft',
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="rxMbps"
                  name="Download Speed"
                  stroke="#10b981"
                  strokeWidth={2}
                  fill="url(#subRxGrad)"
                />
                <Line
                  type="monotone"
                  dataKey="txMbps"
                  name="Upload Speed"
                  stroke="#06b6d4"
                  strokeWidth={2}
                  dot={{ r: 2 }}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {/* VIEW 3: TOP TALKERS & BANDWIDTH CONSUMERS */}
      {analyticsView === 'top_talkers' && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 text-xs">
            <span className="text-slate-400">
              Real-time active PPPoE sessions sorted by highest instantaneous bandwidth consumption:
            </span>
            <div className="flex items-center gap-2 font-mono">
              <span className="text-cyan-400">
                {searchQuery.trim()
                  ? `Showing ${filteredTopTalkers.length} of ${topTalkersData.length} Sessions`
                  : `${topTalkersData.length} Active Sessions Analyzed`}
              </span>
              {searchQuery.trim() && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="text-slate-500 hover:text-white underline text-[11px] cursor-pointer"
                >
                  Clear filter
                </button>
              )}
            </div>
          </div>

          {filteredTopTalkers.length === 0 ? (
            <div className="p-8 text-center bg-slate-950/70 border border-slate-800 rounded-xl space-y-2 font-mono">
              <Search className="w-6 h-6 text-slate-600 mx-auto" />
              <p className="text-sm font-bold text-slate-300">
                No active talkers match "{searchQuery}"
              </p>
              <p className="text-xs text-slate-500">
                Try searching by username, customer name, assigned IP, or rate limit profile
              </p>
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="mt-2 px-3 py-1 bg-slate-800 hover:bg-slate-700 text-cyan-300 rounded text-xs font-mono font-bold cursor-pointer"
              >
                Clear Search Filter
              </button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs font-mono">
                <thead className="bg-slate-950 text-slate-400 uppercase tracking-wider text-[11px] border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-3">Subscriber &amp; Account</th>
                    <th className="py-2.5 px-3">Assigned IP</th>
                    <th className="py-2.5 px-3">Package Profile</th>
                    <th className="py-2.5 px-3">Live RX / TX</th>
                    <th className="py-2.5 px-3">Session Volume</th>
                    <th className="py-2.5 px-3">Line Utilization</th>
                    <th className="py-2.5 px-3 text-right">Trend Analysis</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800 text-slate-300">
                  {filteredTopTalkers.map((talker, idx) => (
                    <tr
                      key={talker.username}
                      onClick={() => {
                        setSelectedSubscriberUsername(talker.username);
                        setAnalyticsView('subscriber');
                      }}
                      className="hover:bg-slate-800/60 transition cursor-pointer group"
                      title="Click to inspect this subscriber's historical bandwidth chart"
                    >
                      <td className="py-2.5 px-3">
                        <div className="flex items-center gap-2">
                          <span className="w-5 h-5 rounded-full bg-slate-800 flex items-center justify-center text-[10px] text-cyan-300 font-bold group-hover:bg-cyan-950 transition">
                            #{idx + 1}
                          </span>
                          <div>
                            <div className="font-bold text-slate-100 group-hover:text-cyan-300 transition">
                              {talker.username}
                            </div>
                            <div className="text-[11px] text-slate-400 font-sans">{talker.name}</div>
                          </div>
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-cyan-300">{talker.ip}</td>
                      <td className="py-2.5 px-3 text-slate-400">{talker.profile}</td>
                      <td className="py-2.5 px-3">
                        <div className="flex items-center gap-1.5 font-bold">
                          <span className="text-emerald-400">{talker.rxRate}M</span>
                          <span className="text-slate-600">/</span>
                          <span className="text-cyan-400">{talker.txRate}M</span>
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-semibold text-indigo-300">
                        {talker.totalGb} GB
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="w-32">
                          <div className="flex justify-between text-[10px] text-slate-400 mb-0.5">
                            <span>{talker.utilization}%</span>
                            <span>Cap: {talker.cap}M</span>
                          </div>
                          <div className="w-full bg-slate-800 rounded-full h-1.5">
                            <div
                              className={`h-1.5 rounded-full ${
                                talker.utilization > 80
                                  ? 'bg-rose-500'
                                  : talker.utilization > 50
                                  ? 'bg-amber-400'
                                  : 'bg-emerald-400'
                              }`}
                              style={{ width: `${talker.utilization}%` }}
                            />
                          </div>
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <span className="inline-flex items-center gap-1 text-[11px] text-cyan-400 font-bold group-hover:underline">
                          <span>Inspect</span>
                          <ChevronRight className="w-3 h-3 group-hover:translate-x-0.5 transition" />
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
