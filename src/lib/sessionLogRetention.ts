import type { SupabaseClient } from '@supabase/supabase-js';

export const SESSION_LOG_RETENTION_DAYS = 31;
export const SESSION_LOG_RETENTION_MS = SESSION_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const SESSION_LOG_RETENTION_BANNER_TEXT =
  '31-Day Rolling Log Retention • Logs older than 31 days are auto-deleted';

// Throttle non-forced background client purges to once every 5 minutes per browser tab
const CLIENT_AUTO_PURGE_COOLDOWN_MS = 5 * 60 * 1000;
let lastClientAutoPurgeAtMs = 0;
let inFlightClientPurge: Promise<PurgeSessionLogsResult> | null = null;

export interface PurgeSessionLogsResult {
  success: boolean;
  deletedCount: number;
  cutoffIso: string;
  retentionDays: number;
  skipped?: boolean;
  error?: string;
}

/**
 * Returns the exact ISO-8601 UTC timestamp representing NOW - 31 days.
 */
export function getSessionLogCutoffIso(nowMs: number = Date.now()): string {
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(safeNow - SESSION_LOG_RETENTION_MS).toISOString();
}

/**
 * Resolves the most authoritative timestamp (epoch ms) for a session/connection log record.
 * Supports Supabase `subscriber_session_logs` columns (`recorded_at`, `disconnected_at`,
 * `connected_at`), alternate schemas (`created_at`, `session_start`, `logged_at`), and
 * local fallback history records (`disconnectTime`, `connectTime`, `connectedAt`, `disconnectedAt`).
 */
export function getSessionLogEffectiveTimestampMs(
  log: Record<string, any> | null | undefined
): number | null {
  if (!log || typeof log !== 'object') return null;
  const candidates = [
    log.recorded_at,
    log.disconnected_at,
    log.connected_at,
    log.created_at,
    log.session_start,
    log.logged_at,
    log.disconnectedAt,
    log.connectedAt,
    log.disconnectTime,
    log.connectTime,
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    const ms = new Date(candidate).getTime();
    if (Number.isFinite(ms) && ms > 0) {
      return ms;
    }
  }
  return null;
}

/**
 * Returns true if the session log falls strictly within the rolling 31-day window.
 */
export function isSessionLogWithinRetention(
  log: Record<string, any> | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!log) return false;
  const ts = getSessionLogEffectiveTimestampMs(log);
  if (ts === null) {
    // Only keep timestamp-less rows if explicitly marked ACTIVE right now
    const status = String(log.session_status || log.sessionStatus || '').toUpperCase();
    return status === 'ACTIVE';
  }
  const cutoffMs = (Number.isFinite(nowMs) ? nowMs : Date.now()) - SESSION_LOG_RETENTION_MS;
  return ts >= cutoffMs;
}

/**
 * Strictly filters any array of session/connection log records to the rolling 31-day window.
 */
export function filterSessionLogsWithinRetention<T extends Record<string, any>>(
  logs: T[] | null | undefined,
  nowMs: number = Date.now()
): T[] {
  if (!Array.isArray(logs) || logs.length === 0) return [];
  return logs.filter((entry) => isSessionLogWithinRetention(entry, nowMs));
}

/**
 * Resets the client-side auto-purge cooldown (useful for tests and manual force purges).
 */
export function resetClientPurgeThrottle(): void {
  lastClientAutoPurgeAtMs = 0;
}

/**
 * Automatically purges `subscriber_session_logs` older than 31 days directly via Supabase.
 * Non-forced calls are throttled to once every 5 minutes so frequent UI queries/sync cycles
 * remain lightweight while strictly enforcing the 31-day retention window.
 */
export async function purgeExpiredSessionLogsClient(
  supabaseClient: SupabaseClient,
  options: {
    force?: boolean;
    username?: string;
    nowMs?: number;
  } = {}
): Promise<PurgeSessionLogsResult> {
  const nowMs = options.nowMs ?? Date.now();
  const cutoffIso = getSessionLogCutoffIso(nowMs);
  const force = Boolean(options.force);
  const cleanUsername = String(options.username || '').trim();

  if (!force && lastClientAutoPurgeAtMs > 0 && nowMs - lastClientAutoPurgeAtMs < CLIENT_AUTO_PURGE_COOLDOWN_MS) {
    return {
      success: true,
      deletedCount: 0,
      cutoffIso,
      retentionDays: SESSION_LOG_RETENTION_DAYS,
      skipped: true,
    };
  }

  if (!force && inFlightClientPurge) {
    return inFlightClientPurge;
  }

  const runPurge = async (): Promise<PurgeSessionLogsResult> => {
    let totalDeleted = 0;
    const errors: string[] = [];

    try {
      // 1. Delete rows where recorded_at < NOW() - 31 days
      let primaryQuery = supabaseClient
        .from('subscriber_session_logs')
        .delete()
        .lt('recorded_at', cutoffIso);
      if (cleanUsername) {
        primaryQuery = primaryQuery.ilike('subscriber_username', cleanUsername);
      }
      const { data: primaryDeleted, error: primaryErr } = await primaryQuery.select('id');
      if (primaryErr) {
        errors.push(primaryErr.message);
      } else if (Array.isArray(primaryDeleted)) {
        totalDeleted += primaryDeleted.length;
      }

      // 2. Delete legacy rows where recorded_at IS NULL and connected_at < NOW() - 31 days
      let fallbackQuery = supabaseClient
        .from('subscriber_session_logs')
        .delete()
        .is('recorded_at', null)
        .lt('connected_at', cutoffIso);
      if (cleanUsername) {
        fallbackQuery = fallbackQuery.ilike('subscriber_username', cleanUsername);
      }
      const { data: fallbackDeleted, error: fallbackErr } = await fallbackQuery.select('id');
      if (!fallbackErr && Array.isArray(fallbackDeleted)) {
        totalDeleted += fallbackDeleted.length;
      }

      lastClientAutoPurgeAtMs = nowMs;

      return {
        success: errors.length === 0,
        deletedCount: totalDeleted,
        cutoffIso,
        retentionDays: SESSION_LOG_RETENTION_DAYS,
        ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
      };
    } catch (err: any) {
      return {
        success: false,
        deletedCount: totalDeleted,
        cutoffIso,
        retentionDays: SESSION_LOG_RETENTION_DAYS,
        error: err?.message || 'Failed to purge expired session logs',
      };
    }
  };

  if (force) {
    return runPurge();
  }

  inFlightClientPurge = runPurge().finally(() => {
    inFlightClientPurge = null;
  });
  return inFlightClientPurge;
}
