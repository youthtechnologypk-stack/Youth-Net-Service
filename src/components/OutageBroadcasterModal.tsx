import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import {
  X,
  Megaphone,
  Send,
  MapPin,
  Tag,
  Users,
  CheckCircle2,
  AlertTriangle,
  StopCircle,
  Clock,
  RefreshCw,
  FileText,
  ChevronDown,
  ChevronUp,
  Loader2,
  RotateCcw,
  Save,
} from 'lucide-react';
import { useISP } from '../context/ISPContext';
import { supabase } from '../services/supabaseClient';
import { fetchNetworkAreas } from '../lib/billingAndNetwork';
import { getStoredUser } from '../lib/auth';
import {
  buildPortalAuthHeaders,
  emitGlobalToast,
  safeWhatsAppApiFetch,
} from '../lib/whatsappRouting';
import {
  buildTargetLabel,
  DEFAULT_OUTAGE_PREFIX_CHIPS,
  estimateRemainingSeconds,
  formatRemainingDuration,
  mergeAvailableAreas,
  normalizePrefixToken,
  OUTAGE_TEMPLATES,
  parsePrefixInput,
  renderOutageTemplate,
  resolveOutageRecipients,
  type OutageTargetUserLike,
  type OutageTemplateKey,
} from '../lib/outageBroadcast';
import {
  formatTemplateSavedTime,
  loadWhatsAppTemplatesFromDb,
  upsertWhatsAppTemplateRowsDirect,
  type WhatsAppTemplateDbId,
  type WhatsAppTemplateRow,
} from '../lib/whatsappTemplates';

const OUTAGE_KEY_TO_DB_ID: Record<OutageTemplateKey, WhatsAppTemplateDbId> = {
  fiber_cut: 'outage_broadcast',
  scheduled_maintenance: 'maintenance',
  service_restored: 'service_restored',
};

interface OutageBroadcasterModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface OutageBroadcastJobSnapshot {
  id: string;
  ownerUserId: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  targetLabel: string;
  areas: string[];
  prefixes: string[];
  allActiveClients: boolean;
  message: string;
  totalClients: number;
  totalUnique: number;
  skippedCount: number;
  duplicateCount: number;
  sentCount: number;
  failedCount: number;
  processedCount: number;
  estimatedRemainingSec: number;
  currentPhone: string | null;
  startedAt: string;
  finishedAt: string | null;
  cancelRequested: boolean;
  lastDelayMs: number | null;
  recentErrors: Array<{ phone: string; username: string; error: string; at: string }>;
}

export const OutageBroadcasterModal: React.FC<OutageBroadcasterModalProps> = ({
  isOpen,
  onClose,
}) => {
  const { complaints, broadcastAreaOutage } = useISP();

  // Audience data loaded from Supabase
  const [portalUsers, setPortalUsers] = useState<OutageTargetUserLike[]>([]);
  const [availableAreas, setAvailableAreas] = useState<string[]>([]);
  const [loadingAudience, setLoadingAudience] = useState(false);
  const [audienceError, setAudienceError] = useState<string | null>(null);

  // Target selection state
  const [allActiveClients, setAllActiveClients] = useState(false);
  const [selectedAreas, setSelectedAreas] = useState<string[]>([]);
  const [selectedPrefixes, setSelectedPrefixes] = useState<string[]>([]);
  const [prefixInput, setPrefixInput] = useState('');

  // Template & message state (loaded from Supabase `whatsapp_templates`)
  const [savedTemplateBodies, setSavedTemplateBodies] = useState<
    Partial<Record<OutageTemplateKey, string>>
  >({});
  const [savedTemplateUpdatedAt, setSavedTemplateUpdatedAt] = useState<
    Partial<Record<OutageTemplateKey, string>>
  >({});
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [confirmingResetTemplate, setConfirmingResetTemplate] = useState(false);
  const [templateStatusBanner, setTemplateStatusBanner] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [activeTemplate, setActiveTemplate] = useState<OutageTemplateKey>('fiber_cut');
  const [customAreaLabel, setCustomAreaLabel] = useState('');
  const [etaValue, setEtaValue] = useState('2 hours');
  const [startTimeValue, setStartTimeValue] = useState('12:00 AM');
  const [endTimeValue, setEndTimeValue] = useState('03:00 AM');
  const [messageBody, setMessageBody] = useState<string>(() =>
    renderOutageTemplate(OUTAGE_TEMPLATES[0].text, {
      areaOrGroup: 'your area',
      eta: '2 hours',
      startTime: '12:00 AM',
      endTime: '03:00 AM',
    })
  );
  const [messageEditedManually, setMessageEditedManually] = useState(false);

  // Optional NOC incident linkage
  const [logNocIncident, setLogNocIncident] = useState(false);
  const [incidentTitle, setIncidentTitle] = useState('');
  const [severity, setSeverity] = useState<'minor' | 'major' | 'critical'>('critical');
  const [estimatedHours, setEstimatedHours] = useState(2);
  const [ponPort, setPonPort] = useState('ALL-PORTS');
  const [selectedTicketIds, setSelectedTicketIds] = useState<string[]>([]);
  const [showErrors, setShowErrors] = useState(false);

  // Backend queue state
  const [activeJob, setActiveJob] = useState<OutageBroadcastJobSnapshot | null>(null);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const openTickets = useMemo(() => {
    return complaints.filter((t) => t.status !== 'resolved' && t.status !== 'closed');
  }, [complaints]);

  const effectiveAreaOrGroup = useMemo(() => {
    const manual = customAreaLabel.trim();
    if (manual) return manual;
    if (allActiveClients) return 'all active areas';
    if (selectedAreas.length > 0) return selectedAreas.join(', ');
    if (selectedPrefixes.length > 0) return `Zone (${selectedPrefixes.join(', ').toUpperCase()})`;
    return 'your area';
  }, [customAreaLabel, allActiveClients, selectedAreas, selectedPrefixes]);

  const getTemplateSourceText = useCallback(
    (key: OutageTemplateKey): string => {
      const saved = savedTemplateBodies[key];
      if (typeof saved === 'string' && saved.trim()) return saved;
      const tpl = OUTAGE_TEMPLATES.find((t) => t.key === key) || OUTAGE_TEMPLATES[0];
      return tpl.text;
    },
    [savedTemplateBodies]
  );

  // Keep template text synced only while user hasn't manually edited the message box
  useEffect(() => {
    if (messageEditedManually) return;
    const sourceText = getTemplateSourceText(activeTemplate);
    setMessageBody(
      renderOutageTemplate(sourceText, {
        areaOrGroup: effectiveAreaOrGroup,
        eta: etaValue,
        startTime: startTimeValue,
        endTime: endTimeValue,
      })
    );
  }, [
    activeTemplate,
    effectiveAreaOrGroup,
    etaValue,
    startTimeValue,
    endTimeValue,
    messageEditedManually,
    getTemplateSourceText,
  ]);

  const loadAudienceData = useCallback(async () => {
    setLoadingAudience(true);
    setAudienceError(null);
    try {
      const currentUser = getStoredUser();
      const roleUpper = String(currentUser?.role || '').toUpperCase();
      const tierUpper = String(currentUser?.tier_level || '').toUpperCase();
      const isDealer = tierUpper === 'DEALER' || roleUpper === 'DEALER';
      const isSubDealer = tierUpper === 'SUB_DEALER' || roleUpper === 'SUB_DEALER';

      const [usersRes, areasRes] = await Promise.all([
        supabase.from('portal_users').select('*'),
        fetchNetworkAreas(),
      ]);

      if (usersRes.error) {
        throw new Error(usersRes.error.message || 'Failed to load subscribers');
      }

      const rawRows = (Array.isArray(usersRes.data) ? usersRes.data : []) as OutageTargetUserLike[];
      const scopedRows =
        isSubDealer && currentUser?.id
          ? rawRows.filter((u) => String(u.sub_dealer_id || '') === String(currentUser.id))
          : isDealer && currentUser?.id
          ? rawRows.filter((u) => String(u.dealer_id || '') === String(currentUser.id))
          : rawRows;

      setPortalUsers(scopedRows);
      setAvailableAreas(mergeAvailableAreas(areasRes || [], scopedRows));
    } catch (err: any) {
      setAudienceError(err?.message || 'Unable to load subscriber list from database.');
    } finally {
      setLoadingAudience(false);
    }
  }, []);

  const fetchJobStatus = useCallback(async (jobId?: string) => {
    const query = jobId ? `?jobId=${encodeURIComponent(jobId)}` : '';
    const res = await safeWhatsAppApiFetch<{ ok: boolean; job: OutageBroadcastJobSnapshot | null }>(
      `/api/whatsapp/outage-broadcast/status${query}`,
      {
        method: 'GET',
        headers: buildPortalAuthHeaders(),
      }
    );
    if (res.ok && res.data?.ok) {
      setActiveJob(res.data.job || null);
      return res.data.job || null;
    }
    return null;
  }, []);

  const loadSavedOutageTemplates = useCallback(async () => {
    const applyRows = (rows: WhatsAppTemplateRow[]) => {
      const nextBodies: Partial<Record<OutageTemplateKey, string>> = {};
      const nextUpdated: Partial<Record<OutageTemplateKey, string>> = {};
      for (const row of rows) {
        const id = String(row.id || '').toLowerCase();
        if (id === 'outage_broadcast' && row.body?.trim()) {
          nextBodies.fiber_cut = row.body;
          nextUpdated.fiber_cut = row.updated_at || '';
        } else if (id === 'maintenance' && row.body?.trim()) {
          nextBodies.scheduled_maintenance = row.body;
          nextUpdated.scheduled_maintenance = row.updated_at || '';
        } else if (id === 'service_restored' && row.body?.trim()) {
          nextBodies.service_restored = row.body;
          nextUpdated.service_restored = row.updated_at || '';
        }
      }
      setSavedTemplateBodies(nextBodies);
      setSavedTemplateUpdatedAt(nextUpdated);
    };

    const apiRes = await safeWhatsAppApiFetch<{
      success?: boolean;
      templateRows?: WhatsAppTemplateRow[];
      dbError?: string | null;
    }>('/api/whatsapp/templates', {
      method: 'GET',
      headers: buildPortalAuthHeaders(),
    });
    if (apiRes.ok && apiRes.data?.success && !apiRes.data.dbError) {
      applyRows(Array.isArray(apiRes.data.templateRows) ? apiRes.data.templateRows : []);
      return;
    }

    const dbRes = await loadWhatsAppTemplatesFromDb();
    if (dbRes.loadedFromDb) {
      applyRows(dbRes.rows);
    } else if (dbRes.error) {
      setTemplateStatusBanner({
        type: 'error',
        text: `Could not load saved templates: ${dbRes.error}`,
      });
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }
    setSubmitError(null);
    setTemplateStatusBanner(null);
    setConfirmingResetTemplate(false);
    void loadAudienceData();
    void loadSavedOutageTemplates();
    void fetchJobStatus();
  }, [isOpen, loadAudienceData, loadSavedOutageTemplates, fetchJobStatus]);

  // Poll backend queue every 1.5s while a broadcast job is actively running
  useEffect(() => {
    if (!isOpen || !activeJob || activeJob.status !== 'running') {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }

    pollTimerRef.current = window.setInterval(() => {
      void fetchJobStatus(activeJob.id);
    }, 1500);

    return () => {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [isOpen, activeJob?.id, activeJob?.status, fetchJobStatus]);

  const audiencePreview = useMemo(() => {
    return resolveOutageRecipients({
      users: portalUsers,
      areas: selectedAreas,
      prefixes: selectedPrefixes,
      allActiveClients,
    });
  }, [portalUsers, selectedAreas, selectedPrefixes, allActiveClients]);

  if (!isOpen) return null;

  const isRunning = activeJob?.status === 'running';
  const targetSummaryLabel = buildTargetLabel({
    allActiveClients,
    areas: selectedAreas,
    prefixes: selectedPrefixes,
  });

  const handleToggleArea = (area: string) => {
    setAllActiveClients(false);
    setSelectedAreas((prev) =>
      prev.includes(area) ? prev.filter((a) => a !== area) : [...prev, area]
    );
  };

  const handleTogglePrefix = (rawPrefix: string) => {
    const clean = normalizePrefixToken(rawPrefix);
    if (!clean) return;
    setAllActiveClients(false);
    setSelectedPrefixes((prev) =>
      prev.includes(clean) ? prev.filter((p) => p !== clean) : [...prev, clean]
    );
  };

  const handleAddPrefixFromInput = () => {
    const tokens = parsePrefixInput(prefixInput);
    if (tokens.length === 0) return;
    setAllActiveClients(false);
    setSelectedPrefixes((prev) => Array.from(new Set([...prev, ...tokens])));
    setPrefixInput('');
  };

  const handleSelectTemplate = (key: OutageTemplateKey) => {
    const sourceText = getTemplateSourceText(key);
    setActiveTemplate(key);
    setConfirmingResetTemplate(false);
    setTemplateStatusBanner(null);
    setMessageEditedManually(false);
    setMessageBody(
      renderOutageTemplate(sourceText, {
        areaOrGroup: effectiveAreaOrGroup,
        eta: etaValue,
        startTime: startTimeValue,
        endTime: endTimeValue,
      })
    );
  };

  const handleSaveCurrentOutageTemplate = async () => {
    const tplDef = OUTAGE_TEMPLATES.find((t) => t.key === activeTemplate) || OUTAGE_TEMPLATES[0];
    const dbId = OUTAGE_KEY_TO_DB_ID[activeTemplate];
    const cleanBody = messageBody.trim();
    if (!cleanBody) {
      setTemplateStatusBanner({ type: 'error', text: 'Template message cannot be empty.' });
      return;
    }

    setSavingTemplate(true);
    setTemplateStatusBanner(null);
    try {
      const apiRes = await safeWhatsAppApiFetch<{
        ok?: boolean;
        success?: boolean;
        savedRows?: WhatsAppTemplateRow[];
        error?: string;
      }>('/api/whatsapp/templates', {
        method: 'POST',
        headers: buildPortalAuthHeaders(),
        body: JSON.stringify({ id: dbId, title: tplDef.label, body: cleanBody }),
      });

      let savedRow: WhatsAppTemplateRow | null = null;
      if (!apiRes.isGatewayUnreachable) {
        if (!apiRes.ok || !apiRes.data?.ok) {
          const errMsg =
            apiRes.data?.error ||
            apiRes.error ||
            `HTTP ${apiRes.httpStatus}: Failed to save template in Supabase.`;
          console.error(`[OutageBroadcaster] Failed saving template "${dbId}":`, errMsg, {
            httpStatus: apiRes.httpStatus,
            response: apiRes.data,
          });
          setTemplateStatusBanner({ type: 'error', text: `Save failed: ${errMsg}` });
          emitGlobalToast(`Save failed: ${errMsg}`, 'error');
          return;
        }
        savedRow = apiRes.data.savedRows?.[0] || {
          id: dbId,
          title: tplDef.label,
          body: cleanBody,
          updated_at: new Date().toISOString(),
        };
      } else {
        const directRes = await upsertWhatsAppTemplateRowsDirect([
          { id: dbId, title: tplDef.label, body: cleanBody },
        ]);
        if (!directRes.ok) {
          const errMsg = directRes.error || 'Failed to save template in Supabase.';
          console.error(`[OutageBroadcaster] Direct upsert failed for "${dbId}":`, errMsg);
          setTemplateStatusBanner({ type: 'error', text: `Save failed: ${errMsg}` });
          emitGlobalToast(`Save failed: ${errMsg}`, 'error');
          return;
        }
        savedRow = directRes.savedRows[0];
      }

      if (savedRow) {
        setSavedTemplateBodies((prev) => ({ ...prev, [activeTemplate]: savedRow!.body }));
        setSavedTemplateUpdatedAt((prev) => ({ ...prev, [activeTemplate]: savedRow!.updated_at }));
        setMessageBody(savedRow.body);
        const savedLabel = `Saved • Last updated ${formatTemplateSavedTime(savedRow.updated_at)}`;
        setTemplateStatusBanner({ type: 'success', text: `${tplDef.shortLabel} — ${savedLabel}` });
        emitGlobalToast(`${tplDef.shortLabel} template saved (${savedLabel})`, 'success');
      }
    } finally {
      setSavingTemplate(false);
    }
  };

  const handleConfirmResetOutageTemplate = () => {
    const tplDef = OUTAGE_TEMPLATES.find((t) => t.key === activeTemplate) || OUTAGE_TEMPLATES[0];
    setConfirmingResetTemplate(false);
    setMessageEditedManually(true);
    setMessageBody(
      renderOutageTemplate(tplDef.text, {
        areaOrGroup: effectiveAreaOrGroup,
        eta: etaValue,
        startTime: startTimeValue,
        endTime: endTimeValue,
      })
    );
    setTemplateStatusBanner({
      type: 'success',
      text: `Restored "${tplDef.shortLabel}" to default text. Click "Save Template" to persist it in Supabase.`,
    });
  };

  const handleToggleTicket = (ticketId: string) => {
    setSelectedTicketIds((prev) =>
      prev.includes(ticketId) ? prev.filter((id) => id !== ticketId) : [...prev, ticketId]
    );
  };

  const handleStartBroadcast = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);

    if (isRunning) {
      setSubmitError('A broadcast queue is already running. Cancel it before starting another.');
      return;
    }

    if (!allActiveClients && selectedAreas.length === 0 && selectedPrefixes.length === 0) {
      setSubmitError('Select at least one Area, Username Prefix, or All Active Clients.');
      return;
    }

    if (audiencePreview.uniquePhones === 0) {
      setSubmitError('No valid WhatsApp recipients matched your current selection.');
      return;
    }

    const trimmedMsg = messageBody.trim();
    if (!trimmedMsg) {
      setSubmitError('Alert message cannot be empty.');
      return;
    }

    setStarting(true);
    try {
      const res = await safeWhatsAppApiFetch<{
        ok: boolean;
        job?: OutageBroadcastJobSnapshot;
        error?: string;
      }>('/api/whatsapp/outage-broadcast/start', {
        method: 'POST',
        headers: buildPortalAuthHeaders(),
        body: JSON.stringify({
          areas: selectedAreas,
          prefixes: selectedPrefixes,
          allActiveClients,
          message: trimmedMsg,
          templateId: OUTAGE_KEY_TO_DB_ID[activeTemplate],
          messageEditedManually,
          templateVars: {
            areaOrGroup: effectiveAreaOrGroup,
            eta: etaValue,
            startTime: startTimeValue,
            endTime: endTimeValue,
          },
        }),
      });

      if (res.isGatewayUnreachable) {
        setSubmitError(res.error || 'WhatsApp backend server is unreachable.');
        return;
      }

      if (!res.ok || !res.data?.ok) {
        if (res.data?.job) {
          setActiveJob(res.data.job);
        }
        setSubmitError(res.data?.error || res.error || 'Failed to start outage broadcast.');
        return;
      }

      if (res.data.job) {
        setActiveJob(res.data.job);
      }

      if (logNocIncident) {
        broadcastAreaOutage(
          selectedAreas.join(', ') || targetSummaryLabel,
          incidentTitle.trim() || `${effectiveAreaOrGroup} Outage Alert`,
          trimmedMsg,
          severity,
          Math.max(1, Number(estimatedHours) || 2),
          ponPort,
          selectedTicketIds.length > 0 ? selectedTicketIds : undefined
        );
      }

      emitGlobalToast(
        `Outage broadcast queued for ${res.data.job?.totalUnique ?? audiencePreview.uniquePhones} unique WhatsApp numbers.`,
        'success'
      );
    } catch (err: any) {
      setSubmitError(err?.message || 'Unexpected error while starting outage broadcast.');
    } finally {
      setStarting(false);
    }
  };

  const handleCancelBroadcast = async () => {
    if (!activeJob || activeJob.status !== 'running') return;
    setCancelling(true);
    try {
      const res = await safeWhatsAppApiFetch<{
        ok: boolean;
        job?: OutageBroadcastJobSnapshot;
        error?: string;
      }>('/api/whatsapp/outage-broadcast/cancel', {
        method: 'POST',
        headers: buildPortalAuthHeaders(),
        body: JSON.stringify({ jobId: activeJob.id }),
      });
      if (res.ok && res.data?.job) {
        setActiveJob(res.data.job);
        emitGlobalToast('Stop signal sent — remaining queued messages cancelled.', 'warning');
      } else {
        setSubmitError(res.data?.error || res.error || 'Unable to cancel broadcast.');
      }
    } finally {
      setCancelling(false);
    }
  };

  const progressPercent =
    activeJob && activeJob.totalUnique > 0
      ? Math.min(100, Math.round((activeJob.processedCount / activeJob.totalUnique) * 100))
      : 0;

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto animate-fade-in">
      <div className="w-[95vw] sm:w-full max-w-2xl max-h-[92vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-slate-900 border border-slate-800 shadow-2xl flex flex-col">
        {/* Modal Header */}
        <div className="bg-rose-950 p-4 sm:p-5 border-b border-rose-900 flex items-center justify-between shrink-0 sticky top-0 z-10">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-rose-600 text-white rounded-xl shrink-0">
              <Megaphone className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white flex flex-wrap items-center gap-2">
                <span>Outage Broadcast</span>
                <span className="text-[10px] px-2 py-0.5 rounded bg-rose-900 text-rose-200 border border-rose-700 font-mono">
                  2–4s Safe Queue
                </span>
              </h3>
              <p className="text-xs text-rose-200">
                Targeted WhatsApp outage, fiber cut &amp; maintenance alerts &bull; Multi-account deduplicated
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-rose-300 hover:text-white p-1.5 rounded-lg transition cursor-pointer"
            title="Close (active broadcasts continue on the server)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleStartBroadcast} className="p-4 sm:p-5 space-y-4 text-xs font-sans">
          {/* Active / Recent Backend Queue Monitor */}
          {activeJob && (
            <div
              className={`rounded-xl border p-3.5 space-y-2.5 ${
                activeJob.status === 'running'
                  ? 'bg-cyan-950/40 border-cyan-800/80'
                  : activeJob.status === 'completed'
                  ? 'bg-emerald-950/40 border-emerald-800/80'
                  : activeJob.status === 'cancelled'
                  ? 'bg-amber-950/40 border-amber-800/80'
                  : 'bg-rose-950/40 border-rose-800/80'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-semibold text-white">
                  {activeJob.status === 'running' ? (
                    <Loader2 className="w-4 h-4 text-cyan-400 animate-spin" />
                  ) : activeJob.status === 'completed' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-400" />
                  )}
                  <span className="uppercase tracking-wide text-[11px]">
                    {activeJob.status === 'running'
                      ? 'Broadcast Running on Server'
                      : activeJob.status === 'completed'
                      ? 'Broadcast Completed'
                      : activeJob.status === 'cancelled'
                      ? 'Broadcast Cancelled'
                      : 'Broadcast Stopped With Error'}
                  </span>
                </div>
                <span className="text-[11px] font-mono text-slate-300">
                  Sent <strong className="text-emerald-300">{activeJob.sentCount}</strong> /{' '}
                  <strong>{activeJob.totalUnique}</strong> &bull; Failed:{' '}
                  <strong className={activeJob.failedCount > 0 ? 'text-rose-400' : 'text-slate-300'}>
                    {activeJob.failedCount}
                  </strong>
                </span>
              </div>

              <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all duration-500 ${
                    activeJob.status === 'completed'
                      ? 'bg-emerald-500'
                      : activeJob.status === 'cancelled'
                      ? 'bg-amber-500'
                      : activeJob.status === 'failed'
                      ? 'bg-rose-500'
                      : 'bg-cyan-500'
                  }`}
                  style={{ width: `${progressPercent}%` }}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-300">
                <span className="truncate max-w-[65%]">
                  Target: <strong className="text-white">{activeJob.targetLabel}</strong>
                  {activeJob.currentPhone && activeJob.status === 'running' && (
                    <span className="text-cyan-300 font-mono ml-2">Sending to {activeJob.currentPhone}</span>
                  )}
                </span>
                {activeJob.status === 'running' && (
                  <span className="flex items-center gap-1 font-mono text-cyan-200">
                    <Clock className="w-3 h-3" />
                    ~{formatRemainingDuration(activeJob.estimatedRemainingSec)} left
                  </span>
                )}
              </div>

              {activeJob.status === 'running' && (
                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-[10px] text-slate-400">
                    Closing this window or tab will NOT stop the backend queue.
                  </span>
                  <button
                    type="button"
                    onClick={handleCancelBroadcast}
                    disabled={cancelling || activeJob.cancelRequested}
                    className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-white font-semibold flex items-center gap-1.5 cursor-pointer transition"
                  >
                    <StopCircle className="w-3.5 h-3.5" />
                    <span>
                      {cancelling || activeJob.cancelRequested
                        ? 'Stopping...'
                        : 'Cancel / Stop Broadcast'}
                    </span>
                  </button>
                </div>
              )}

              {activeJob.recentErrors.length > 0 && (
                <div className="pt-1 border-t border-slate-800/80">
                  <button
                    type="button"
                    onClick={() => setShowErrors((prev) => !prev)}
                    className="text-[10px] text-rose-300 hover:text-rose-200 flex items-center gap-1 cursor-pointer"
                  >
                    {showErrors ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                    <span>View recent delivery errors ({activeJob.recentErrors.length})</span>
                  </button>
                  {showErrors && (
                    <div className="mt-1.5 max-h-24 overflow-y-auto space-y-1 text-[10px] font-mono text-rose-200 bg-slate-950/60 p-2 rounded-lg">
                      {activeJob.recentErrors.map((err, idx) => (
                        <div key={`${err.phone}-${idx}`} className="truncate">
                          {err.phone} {err.username ? `(@${err.username})` : ''}: {err.error}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Target Selection Section */}
          <div className="bg-slate-950/60 border border-slate-800 rounded-xl p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-slate-200 font-semibold">
                <Users className="w-3.5 h-3.5 text-rose-400" />
                <span>Target Subscribers</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setAllActiveClients((prev) => {
                      const next = !prev;
                      if (next) {
                        setSelectedAreas([]);
                        setSelectedPrefixes([]);
                      }
                      return next;
                    });
                  }}
                  className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition cursor-pointer ${
                    allActiveClients
                      ? 'bg-rose-600 border-rose-500 text-white'
                      : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-slate-500'
                  }`}
                >
                  All Active Clients
                </button>
                <button
                  type="button"
                  onClick={() => void loadAudienceData()}
                  disabled={loadingAudience}
                  className="p-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-400 hover:text-white cursor-pointer"
                  title="Refresh subscriber list"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingAudience ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>

            {audienceError && (
              <div className="text-[11px] text-amber-300 bg-amber-950/40 border border-amber-800/60 rounded-lg px-2.5 py-1.5">
                {audienceError}
              </div>
            )}

            {/* Mode A: By Area / Sector */}
            <div className="space-y-1.5">
              <label className="text-[11px] text-slate-400 flex items-center gap-1.5">
                <MapPin className="w-3 h-3 text-cyan-400" />
                <span>Mode A — By Area / Sector (multi-select)</span>
              </label>
              <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto pr-1">
                {availableAreas.map((area) => {
                  const active = !allActiveClients && selectedAreas.includes(area);
                  return (
                    <button
                      key={area}
                      type="button"
                      onClick={() => handleToggleArea(area)}
                      className={`px-2.5 py-1 rounded-md border text-[11px] transition cursor-pointer ${
                        active
                          ? 'bg-cyan-600/25 border-cyan-500 text-cyan-200 font-semibold'
                          : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-600'
                      }`}
                    >
                      {area}
                    </button>
                  );
                })}
                {availableAreas.length === 0 && !loadingAudience && (
                  <span className="text-[11px] text-slate-500 italic">No areas loaded yet.</span>
                )}
              </div>
            </div>

            {/* Mode B: By Username Prefix */}
            <div className="space-y-1.5 pt-1 border-t border-slate-800/70">
              <label className="text-[11px] text-slate-400 flex items-center gap-1.5">
                <Tag className="w-3 h-3 text-amber-400" />
                <span>Mode B — By Username Prefix (area code, startsWith)</span>
              </label>
              <div className="flex flex-wrap items-center gap-1.5">
                {Array.from(new Set([...DEFAULT_OUTAGE_PREFIX_CHIPS, ...selectedPrefixes])).map(
                  (prefix) => {
                    const active = !allActiveClients && selectedPrefixes.includes(prefix);
                    return (
                      <button
                        key={prefix}
                        type="button"
                        onClick={() => handleTogglePrefix(prefix)}
                        className={`px-2.5 py-1 rounded-md border text-[11px] font-mono transition cursor-pointer ${
                          active
                            ? 'bg-amber-500/20 border-amber-400 text-amber-200 font-semibold'
                            : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-600'
                        }`}
                      >
                        {prefix}*
                      </button>
                    );
                  }
                )}
              </div>
              <div className="flex gap-2 pt-1">
                <input
                  type="text"
                  value={prefixInput}
                  onChange={(e) => setPrefixInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddPrefixFromInput();
                    }
                  }}
                  placeholder="Add custom prefixes (e.g. eg, fh, bz)"
                  className="flex-1 bg-slate-900 border border-slate-700 text-slate-100 px-2.5 py-1.5 rounded-lg font-mono text-[11px] focus:outline-none focus:border-amber-500"
                />
                <button
                  type="button"
                  onClick={handleAddPrefixFromInput}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-semibold cursor-pointer"
                >
                  Add
                </button>
              </div>
            </div>

            {/* Live Preview Bar */}
            <div className="bg-slate-900 border border-slate-700/80 rounded-lg px-3 py-2 flex flex-col gap-1">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="text-slate-200 font-medium">
                  <strong className="text-white font-mono">{audiencePreview.totalClients}</strong>{' '}
                  clients selected &bull;{' '}
                  <strong className="text-emerald-400 font-mono">
                    {audiencePreview.uniquePhones}
                  </strong>{' '}
                  unique WhatsApp numbers &bull;{' '}
                  <strong className="text-amber-400 font-mono">
                    {audiencePreview.skippedCount}
                  </strong>{' '}
                  skipped (missing/invalid phone)
                </span>
                {audiencePreview.uniquePhones > 0 && (
                  <span className="text-[10px] font-mono text-slate-400 flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    Est. ~{formatRemainingDuration(estimateRemainingSeconds(audiencePreview.uniquePhones))}
                  </span>
                )}
              </div>
              {audiencePreview.duplicateCount > 0 && (
                <span className="text-[10px] text-cyan-300">
                  {audiencePreview.duplicateCount} duplicate account(s) sharing the same phone or billing group merged into 1 alert each.
                </span>
              )}
              {!allActiveClients && selectedAreas.length > 0 && selectedPrefixes.length > 0 && (
                <span className="text-[10px] text-slate-400">
                  Combined mode: targeting clients matching selected areas OR username prefixes.
                </span>
              )}
            </div>
          </div>

          {/* Quick Alert Templates & Message Editor */}
          <div className="bg-slate-950/60 border border-slate-800 rounded-xl p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-slate-200 font-semibold flex items-center gap-1.5">
                  <FileText className="w-3.5 h-3.5 text-rose-400" />
                  <span>Alert Template &amp; Message</span>
                </span>
                {savedTemplateUpdatedAt[activeTemplate] && (
                  <span className="text-[10px] px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 font-medium">
                    Saved &bull; Last updated {formatTemplateSavedTime(savedTemplateUpdatedAt[activeTemplate])}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setConfirmingResetTemplate(true)}
                  className="px-2 py-1 rounded-md bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 text-[10px] font-semibold flex items-center gap-1 cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveCurrentOutageTemplate()}
                  disabled={savingTemplate}
                  className="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                >
                  {savingTemplate ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Save className="w-3 h-3" />
                  )}
                  <span>Save Template</span>
                </button>
              </div>
            </div>

            {templateStatusBanner && (
              <div
                className={`px-2.5 py-1.5 rounded-lg border text-[11px] flex items-center gap-1.5 ${
                  templateStatusBanner.type === 'success'
                    ? 'bg-emerald-950/40 border-emerald-800/70 text-emerald-200'
                    : 'bg-rose-950/40 border-rose-800/70 text-rose-200'
                }`}
              >
                {templateStatusBanner.type === 'success' ? (
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>{templateStatusBanner.text}</span>
              </div>
            )}

            {confirmingResetTemplate && (
              <div className="px-2.5 py-2 rounded-lg border border-amber-600/50 bg-amber-950/40 flex flex-wrap items-center justify-between gap-2 text-[11px] text-amber-200">
                <span>Restore this template to its original default text?</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setConfirmingResetTemplate(false)}
                    className="px-2 py-0.5 rounded bg-slate-800 text-slate-200 font-semibold cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmResetOutageTemplate}
                    className="px-2 py-0.5 rounded bg-amber-500 text-slate-950 font-bold cursor-pointer"
                  >
                    Confirm Reset
                  </button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {OUTAGE_TEMPLATES.map((tpl) => {
                const active = activeTemplate === tpl.key && !messageEditedManually;
                return (
                  <button
                    key={tpl.key}
                    type="button"
                    onClick={() => handleSelectTemplate(tpl.key)}
                    className={`px-2.5 py-2 rounded-lg border text-[11px] font-semibold transition cursor-pointer ${
                      active
                        ? 'bg-rose-600/20 border-rose-500 text-rose-200'
                        : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    {tpl.shortLabel}
                  </button>
                );
              })}
            </div>

            {/* Template Variables */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[10px] text-slate-400 mb-1">
                  Area / Group Label ({'{area_or_group}'})
                </label>
                <input
                  type="text"
                  value={customAreaLabel}
                  onChange={(e) => {
                    setCustomAreaLabel(e.target.value);
                    setMessageEditedManually(false);
                  }}
                  placeholder={effectiveAreaOrGroup}
                  className="w-full bg-slate-900 border border-slate-700 text-slate-100 px-2.5 py-1.5 rounded-lg text-[11px] focus:outline-none focus:border-rose-500"
                />
              </div>

              {activeTemplate === 'fiber_cut' && (
                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">
                    Estimated Restoration ({'{ETA}'})
                  </label>
                  <input
                    type="text"
                    value={etaValue}
                    onChange={(e) => {
                      setEtaValue(e.target.value);
                      setMessageEditedManually(false);
                    }}
                    placeholder="e.g. 2 hours / 5:00 PM"
                    className="w-full bg-slate-900 border border-slate-700 text-slate-100 px-2.5 py-1.5 rounded-lg text-[11px] focus:outline-none focus:border-rose-500"
                  />
                </div>
              )}

              {activeTemplate === 'scheduled_maintenance' && (
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-1">
                      Start Time
                    </label>
                    <input
                      type="text"
                      value={startTimeValue}
                      onChange={(e) => {
                        setStartTimeValue(e.target.value);
                        setMessageEditedManually(false);
                      }}
                      className="w-full bg-slate-900 border border-slate-700 text-slate-100 px-2.5 py-1.5 rounded-lg text-[11px] focus:outline-none focus:border-rose-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-1">
                      End Time
                    </label>
                    <input
                      type="text"
                      value={endTimeValue}
                      onChange={(e) => {
                        setEndTimeValue(e.target.value);
                        setMessageEditedManually(false);
                      }}
                      className="w-full bg-slate-900 border border-slate-700 text-slate-100 px-2.5 py-1.5 rounded-lg text-[11px] focus:outline-none focus:border-rose-500"
                    />
                  </div>
                </div>
              )}
            </div>

            <div>
              <label className="block text-[10px] text-slate-400 mb-1">
                WhatsApp Message Body *
              </label>
              <textarea
                rows={4}
                required
                value={messageBody}
                onChange={(e) => {
                  setMessageBody(e.target.value);
                  setMessageEditedManually(true);
                }}
                maxLength={3000}
                className="w-full bg-slate-900 border border-slate-700 text-slate-100 p-2.5 rounded-lg text-xs leading-relaxed focus:outline-none focus:border-rose-500"
              />
              <div className="flex justify-between text-[10px] text-slate-500 mt-1">
                <span>Logged to whatsapp_logs as outage_broadcast with delivery status.</span>
                <span className="font-mono">{messageBody.length}/3000</span>
              </div>
            </div>
          </div>

          {/* Optional NOC Incident Banner & Ticket Linkage */}
          <div className="bg-slate-950/40 border border-slate-800/80 rounded-xl p-3 space-y-2.5">
            <label className="flex items-center justify-between cursor-pointer">
              <span className="text-[11px] text-slate-300 font-semibold">
                Also register NOC Outage Banner &amp; link active SLA tickets
              </span>
              <input
                type="checkbox"
                checked={logNocIncident}
                onChange={(e) => setLogNocIncident(e.target.checked)}
                className="rounded border-slate-700 text-rose-600 focus:ring-0"
              />
            </label>

            {logNocIncident && (
              <div className="space-y-2.5 pt-2 border-t border-slate-800">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <input
                    type="text"
                    value={incidentTitle}
                    onChange={(e) => setIncidentTitle(e.target.value)}
                    placeholder="Incident headline"
                    className="sm:col-span-2 bg-slate-900 border border-slate-700 text-slate-100 px-2.5 py-1.5 rounded-lg text-[11px]"
                  />
                  <select
                    value={severity}
                    onChange={(e) => setSeverity(e.target.value as any)}
                    className="bg-slate-900 border border-slate-700 text-slate-100 px-2 py-1.5 rounded-lg text-[11px]"
                  >
                    <option value="critical">Critical</option>
                    <option value="major">Major</option>
                    <option value="minor">Minor</option>
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="number"
                    min={1}
                    max={48}
                    value={estimatedHours}
                    onChange={(e) => setEstimatedHours(parseInt(e.target.value, 10) || 2)}
                    className="bg-slate-900 border border-slate-700 text-slate-100 px-2.5 py-1.5 rounded-lg text-[11px] font-mono"
                    placeholder="ETA hours"
                  />
                  <input
                    type="text"
                    value={ponPort}
                    onChange={(e) => setPonPort(e.target.value)}
                    className="bg-slate-900 border border-slate-700 text-slate-100 px-2.5 py-1.5 rounded-lg text-[11px] font-mono"
                    placeholder="PON Port (e.g. ALL-PORTS)"
                  />
                </div>

                {openTickets.length > 0 && (
                  <div className="max-h-28 overflow-y-auto divide-y divide-slate-800/60 bg-slate-900/60 rounded-lg border border-slate-800 p-1">
                    {openTickets.map((t) => {
                      const isChecked = selectedTicketIds.includes(t.id);
                      return (
                        <label
                          key={t.id}
                          className="flex items-center justify-between p-1.5 rounded cursor-pointer hover:bg-slate-800/60"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => handleToggleTicket(t.id)}
                              className="rounded border-slate-700 text-rose-600 focus:ring-0"
                            />
                            <span className="font-mono font-bold text-[10px] text-cyan-300 shrink-0">
                              {t.ticketNumber}
                            </span>
                            <span className="text-[10px] text-slate-300 truncate">{t.title}</span>
                          </div>
                          <span className="text-[10px] text-slate-500 ml-2 shrink-0">
                            {t.areaNode}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {submitError && (
            <div className="rounded-lg bg-rose-950/60 border border-rose-800 text-rose-200 px-3 py-2 text-[11px] flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{submitError}</span>
            </div>
          )}

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 pt-2 border-t border-slate-800">
            <span className="text-[10px] text-slate-400">
              Sequential backend delivery with 2–4s randomized delay between alerts.
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg bg-slate-800 text-slate-300 hover:bg-slate-700 transition cursor-pointer"
              >
                Close
              </button>
              <button
                type="submit"
                disabled={starting || isRunning || audiencePreview.uniquePhones === 0}
                className="px-5 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold transition flex items-center gap-1.5 shadow-lg shadow-rose-950/40 cursor-pointer"
              >
                {starting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
                <span>
                  {starting
                    ? 'Starting Queue...'
                    : `Queue Alert (${audiencePreview.uniquePhones})`}
                </span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
