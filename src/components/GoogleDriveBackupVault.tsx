import React from 'react';
import {
  CloudUpload,
  Clock,
  Database,
  ExternalLink,
  FileJson,
  FileSpreadsheet,
  HardDrive,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import {
  isSafeExternalHttpsUrl,
  type DriveBackupCounts,
  type DriveBackupLogEntry,
} from '../lib/googleDriveBackupClient';

interface GoogleDriveBackupVaultProps {
  history: DriveBackupLogEntry[];
  isLoading: boolean;
  isBackingUp: boolean;
  configured: boolean;
  scheduleLabel?: string;
  onRefresh: () => void;
  onTriggerBackup: () => void;
}

function formatBackupDateTime(iso: string): { date: string; time: string } {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return { date: iso || '—', time: '' };
  }
  try {
    const date = new Intl.DateTimeFormat('en-PK', {
      timeZone: 'Asia/Karachi',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
    }).format(parsed);
    const time = new Intl.DateTimeFormat('en-PK', {
      timeZone: 'Asia/Karachi',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(parsed);
    return { date, time: `${time} PKT` };
  } catch {
    return {
      date: parsed.toLocaleDateString(),
      time: parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };
  }
}

function computeTotalCount(entry: DriveBackupLogEntry): number {
  if (typeof entry.total_records === 'number' && entry.total_records > 0) {
    return entry.total_records;
  }
  const c = entry.record_counts;
  if (!c) return 0;
  return (
    Number(c.portal_users || 0) +
    Number(c.invoices || 0) +
    Number(c.payments || 0) +
    Number(c.olts || 0) +
    Number(c.olt_onus || 0) +
    Number(c.packages || 0) +
    Number(c.profiles || 0) +
    Number(c.tenants || 0)
  );
}

function formatCountsBreakdown(counts: DriveBackupCounts | null): string {
  if (!counts) return 'Full tenant snapshot';
  const parts: string[] = [];
  if (counts.subscribers || counts.portal_users) {
    parts.push(`${counts.subscribers ?? counts.portal_users} subs`);
  }
  if (counts.invoices) parts.push(`${counts.invoices} inv`);
  if (counts.payments) parts.push(`${counts.payments} pay`);
  if (counts.olt_onus) parts.push(`${counts.olt_onus} ONUs`);
  else if (counts.olts) parts.push(`${counts.olts} OLTs`);
  return parts.length > 0 ? parts.join(' · ') : 'Full tenant snapshot';
}

export const GoogleDriveBackupVault: React.FC<GoogleDriveBackupVaultProps> = ({
  history,
  isLoading,
  isBackingUp,
  configured,
  scheduleLabel = 'Daily at 03:00 AM PKT (Asia/Karachi)',
  onRefresh,
  onTriggerBackup,
}) => {
  return (
    <section className="bg-[#F8FAFC] dark:bg-slate-900 border border-[#D5DEE8] dark:border-slate-800 rounded-xl shadow-[0_1px_2px_rgba(15,23,42,0.04)] overflow-hidden">
      {/* Vault Header */}
      <div className="px-4 py-3.5 border-b border-[#D5DEE8] dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="p-2 rounded-lg bg-[#EEF2FF] text-[#3730A3] border border-[#C7D2FE] dark:bg-indigo-950/70 dark:text-indigo-300 dark:border-indigo-800/70 shrink-0">
            <HardDrive className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-[#1E293B] dark:text-white tracking-tight">
                Google Drive Backup History
              </h3>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono bg-[#F1F5F9] text-[#475569] border border-[#CBD5E1] dark:bg-slate-950 dark:text-slate-400 dark:border-slate-800">
                <Clock className="w-2.5 h-2.5 text-[#64748B] dark:text-slate-500" />
                <span>{scheduleLabel}</span>
              </span>
            </div>
            <p className="text-[11px] text-[#64748B] dark:text-slate-400 mt-0.5">
              Immutable JSON snapshots + UTF-8 Subscribers CSV stored in your Google Drive Vault.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onTriggerBackup}
            disabled={isBackingUp}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#EEF2FF] hover:bg-[#E0E7FF] text-[#3730A3] border border-[#C7D2FE] dark:bg-indigo-950/60 dark:hover:bg-indigo-900/75 dark:border-indigo-700/70 dark:text-indigo-300 rounded-lg font-semibold text-xs transition cursor-pointer disabled:opacity-60"
          >
            {isBackingUp ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <CloudUpload className="w-3.5 h-3.5" />
            )}
            <span>{isBackingUp ? 'Backing up...' : 'Run Backup Now'}</span>
          </button>

          <button
            type="button"
            onClick={onRefresh}
            disabled={isLoading}
            className="p-1.5 bg-[#F1F5F9] hover:bg-[#E2E8F0] text-[#475569] border border-[#CBD5E1] dark:bg-slate-950 dark:hover:bg-slate-800 dark:border-slate-700 dark:text-slate-400 dark:hover:text-white rounded-lg transition cursor-pointer disabled:opacity-60"
            title="Refresh Backup History"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin text-[#3B66F5] dark:text-indigo-400' : ''}`} />
          </button>
        </div>
      </div>

      {/* Vault Table */}
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse min-w-[680px]">
          <thead>
            <tr className="bg-[#F1F5F9] dark:bg-slate-950/70 border-b border-[#D5DEE8] dark:border-slate-800 text-[10px] font-semibold uppercase tracking-wider text-[#475569] dark:text-slate-400">
              <th className="py-2.5 px-4">Date &amp; Time</th>
              <th className="py-2.5 px-4">Backup File Name</th>
              <th className="py-2.5 px-4">Type (Auto / Manual)</th>
              <th className="py-2.5 px-4">Records Exported</th>
              <th className="py-2.5 px-4 text-right">Drive Vault</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E2E8F0] dark:divide-slate-800/80 text-xs">
            {isLoading && history.length === 0 ? (
              <tr>
                <td colSpan={5} className="py-8 px-4 text-center text-[#64748B] dark:text-slate-400">
                  <div className="inline-flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin text-[#3B66F5] dark:text-indigo-400" />
                    <span>Loading Google Drive backup vault...</span>
                  </div>
                </td>
              </tr>
            ) : history.length === 0 ? (
              <tr>
                <td colSpan={5} className="py-8 px-4 text-center">
                  <div className="flex flex-col items-center justify-center gap-1.5 max-w-md mx-auto">
                    <Database className="w-5 h-5 text-[#94A3B8] dark:text-slate-600" />
                    <p className="text-xs font-semibold text-[#1E293B] dark:text-slate-200">
                      No Google Drive backups recorded yet
                    </p>
                    <p className="text-[11px] text-[#64748B] dark:text-slate-400 leading-relaxed">
                      {configured
                        ? 'Click "Backup to Google Drive" above for an immediate snapshot, or wait for the automatic 03:00 AM PKT daily export.'
                        : 'Set GDRIVE_BACKUP_WEBHOOK_URL and GDRIVE_BACKUP_SECRET on the backend server, then click "Backup to Google Drive" to save your first snapshot.'}
                    </p>
                  </div>
                </td>
              </tr>
            ) : (
              history.map((entry) => {
                const { date, time } = formatBackupDateTime(entry.created_at);
                const total = computeTotalCount(entry);
                const breakdown = formatCountsBreakdown(entry.record_counts);
                const isAuto = entry.trigger_type === 'scheduled';
                const hasValidDriveUrl = isSafeExternalHttpsUrl(entry.file_url);
                const hasValidCsvUrl = isSafeExternalHttpsUrl(entry.csv_url);

                return (
                  <tr
                    key={entry.id}
                    className="hover:bg-[#F1F5F9]/70 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    {/* Date & Time */}
                    <td className="py-3 px-4 whitespace-nowrap">
                      <div className="font-semibold text-[#1E293B] dark:text-slate-100">{date}</div>
                      {time && (
                        <div className="text-[11px] font-mono text-[#64748B] dark:text-slate-400">
                          {time}
                        </div>
                      )}
                    </td>

                    {/* Backup File Name */}
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-2 min-w-0">
                        <FileJson className="w-3.5 h-3.5 text-[#3730A3] dark:text-indigo-400 shrink-0" />
                        <span className="font-mono text-xs font-medium text-[#1E293B] dark:text-slate-200 truncate max-w-[260px]">
                          {entry.file_name}
                        </span>
                        {hasValidCsvUrl && (
                          <a
                            href={entry.csv_url!}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#ECFDF5] hover:bg-[#D1FAE5] text-[#065F46] border border-[#A7F3D0] dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70 text-[10px] font-semibold transition shrink-0"
                            title="Open Subscribers CSV in Google Drive"
                          >
                            <FileSpreadsheet className="w-2.5 h-2.5" />
                            <span>CSV</span>
                          </a>
                        )}
                      </div>
                    </td>

                    {/* Type (Auto / Manual) */}
                    <td className="py-3 px-4 whitespace-nowrap">
                      {isAuto ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#ECFDF5] text-[#065F46] border border-[#A7F3D0] dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                          <span>Auto</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#EEF2FF] text-[#3730A3] border border-[#C7D2FE] dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800/70">
                          <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 dark:bg-indigo-400" />
                          <span>Manual</span>
                        </span>
                      )}
                    </td>

                    {/* Records Exported */}
                    <td className="py-3 px-4 whitespace-nowrap">
                      <div className="font-mono font-semibold text-[#1E293B] dark:text-slate-100">
                        {total.toLocaleString()} records
                      </div>
                      <div className="text-[11px] text-[#64748B] dark:text-slate-400">
                        {breakdown}
                      </div>
                    </td>

                    {/* Open in Google Drive ↗ */}
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      {hasValidDriveUrl ? (
                        <a
                          href={entry.file_url!}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#EEF2FF] hover:bg-[#E0E7FF] text-[#3730A3] border border-[#C7D2FE] dark:bg-indigo-950/60 dark:hover:bg-indigo-900/75 dark:text-indigo-300 dark:border-indigo-700/70 text-xs font-semibold transition"
                        >
                          <span>Open in Google Drive ↗</span>
                        </a>
                      ) : (
                        <span
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#F1F5F9] text-[#64748B] border border-[#CBD5E1] dark:bg-slate-950 dark:text-slate-500 dark:border-slate-800 text-[11px] font-medium"
                          title="The webhook response did not include a direct Drive file URL for this snapshot"
                        >
                          <ExternalLink className="w-3 h-3 opacity-60" />
                          <span>Saved (No Link)</span>
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
};

export default GoogleDriveBackupVault;
