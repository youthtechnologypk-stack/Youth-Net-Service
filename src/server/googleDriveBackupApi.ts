import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { verifyJwtToken } from './authMiddleware.ts';
import { sanitizeSlug } from './tenantUsersApi.ts';

const DEFAULT_TENANT_ID = 'youth-net';
const PKT_TIMEZONE = 'Asia/Karachi';
const DAILY_BACKUP_HOUR_PKT = 3;
const DAILY_BACKUP_MINUTE_PKT = 0;
const MAX_HISTORY_PER_TENANT = 50;

export interface DriveBackupCounts {
  portal_users: number;
  subscribers: number;
  invoices: number;
  payments: number;
  olts: number;
  olt_onus: number;
  packages: number;
  profiles: number;
  tenants: number;
}

export interface DriveBackupLogEntry {
  id: string;
  tenant_id: string;
  file_name: string;
  file_url: string | null;
  csv_url: string | null;
  created_at: string;
  trigger_type: 'manual' | 'scheduled';
  record_counts: DriveBackupCounts | null;
  total_records: number;
}

export interface DriveBackupRecord {
  tenantId: string;
  status: 'idle' | 'running' | 'success' | 'error';
  lastBackupAt: string | null;
  lastAttemptAt: string | null;
  lastTrigger: 'manual' | 'scheduled' | null;
  fileName: string | null;
  fileUrl: string | null;
  csvUrl: string | null;
  dateStr: string | null;
  counts: DriveBackupCounts | null;
  error: string | null;
}

const backupStateByTenant = new Map<string, DriveBackupRecord>();
const backupHistoryByTenant = new Map<string, DriveBackupLogEntry[]>();
const activeBackupLocks = new Set<string>();
let dailySchedulerHandle: ReturnType<typeof setInterval> | null = null;
let lastScheduledPktDateKey: string | null = null;

function computeTotalRecords(counts: DriveBackupCounts | null | undefined): number {
  if (!counts || typeof counts !== 'object') return 0;
  return (
    Number(counts.portal_users || 0) +
    Number(counts.invoices || 0) +
    Number(counts.payments || 0) +
    Number(counts.olts || 0) +
    Number(counts.olt_onus || 0) +
    Number(counts.packages || 0) +
    Number(counts.profiles || 0) +
    Number(counts.tenants || 0)
  );
}

function recordInMemoryBackupHistory(entry: DriveBackupLogEntry): void {
  const existing = backupHistoryByTenant.get(entry.tenant_id) || [];
  const filtered = existing.filter(
    (item) => item.id !== entry.id && !(item.file_name === entry.file_name && item.created_at === entry.created_at)
  );
  const next = [entry, ...filtered].slice(0, MAX_HISTORY_PER_TENANT);
  backupHistoryByTenant.set(entry.tenant_id, next);
}

function getDefaultBackupRecord(tenantId: string): DriveBackupRecord {
  return {
    tenantId,
    status: 'idle',
    lastBackupAt: null,
    lastAttemptAt: null,
    lastTrigger: null,
    fileName: null,
    fileUrl: null,
    csvUrl: null,
    dateStr: null,
    counts: null,
    error: null,
  };
}

function getTenantBackupRecord(tenantId: string): DriveBackupRecord {
  const existing = backupStateByTenant.get(tenantId);
  if (existing) return existing;
  const fresh = getDefaultBackupRecord(tenantId);
  backupStateByTenant.set(tenantId, fresh);
  return fresh;
}

function getPktDateParts(date = new Date()): {
  dateStr: string;
  hour: number;
  minute: number;
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: PKT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const map: Record<string, string> = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  const year = map.year || String(date.getUTCFullYear());
  const month = map.month || String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = map.day || String(date.getUTCDate()).padStart(2, '0');
  const hour = Number(map.hour ?? 0) % 24;
  const minute = Number(map.minute ?? 0);

  return {
    dateStr: `${year}-${month}-${day}`,
    hour,
    minute,
  };
}

function validateSafeHttpsUrl(raw?: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function validateConfiguredWebhookUrl(raw?: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    return {
      ok: false,
      error:
        'Google Drive backup webhook is not configured. Set GDRIVE_BACKUP_WEBHOOK_URL and GDRIVE_BACKUP_SECRET on the backend server.',
    };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return {
        ok: false,
        error: 'GDRIVE_BACKUP_WEBHOOK_URL must use https:// protocol.',
      };
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host === '169.254.169.254' ||
      host.startsWith('169.254.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return {
        ok: false,
        error: 'GDRIVE_BACKUP_WEBHOOK_URL cannot point to a private or loopback host.',
      };
    }
    return { ok: true, url: parsed.toString() };
  } catch {
    return {
      ok: false,
      error: 'GDRIVE_BACKUP_WEBHOOK_URL is not a valid URL.',
    };
  }
}

function resolveBackupCaller(req: Request): {
  tenantId: string;
  role: string;
  authenticated: boolean;
  authorized: boolean;
} {
  let tenantId = '';
  let role = '';
  let hasVerifiedJwt = false;

  const rawAuth = String(req.headers['authorization'] || req.headers['x-portal-auth-token'] || '').trim();
  if (rawAuth.startsWith('Bearer ')) {
    const verified = verifyJwtToken(rawAuth.slice(7).trim());
    if (verified) {
      hasVerifiedJwt = true;
      tenantId = sanitizeSlug(String(verified.tenantId || '')) || '';
      role = String(verified.role || '').trim().toUpperCase();
    }
  }

  const headerRole = String(req.headers['x-portal-role'] || '').trim().toUpperCase();
  const headerIdentity = String(
    req.headers['x-portal-user-id'] || req.headers['x-portal-username'] || ''
  ).trim();

  if (!hasVerifiedJwt) {
    role = headerRole;
  }

  if (!tenantId) {
    const fromBody =
      req.body && typeof req.body === 'object' ? String((req.body as any).tenantId || '') : '';
    const fromQuery = typeof req.query?.tenantId === 'string' ? req.query.tenantId : '';
    const fromHeader = String(req.headers['x-tenant-id'] || '');
    tenantId =
      sanitizeSlug(fromBody || fromQuery || fromHeader || DEFAULT_TENANT_ID) || DEFAULT_TENANT_ID;
  }

  const authenticated = hasVerifiedJwt || Boolean(headerRole && (headerIdentity || rawAuth.startsWith('Bearer ')));
  const allowedRoles = new Set(['ADMIN', 'SUPER_ADMIN', 'MANAGER', 'OWNER', 'ISP_ADMIN']);
  const blockedRoles = new Set(['CLIENT', 'AGENT', 'DEALER', 'SUB_DEALER', 'FIELD_TECH', 'BILLING_AGENT']);
  const authorized = authenticated && allowedRoles.has(role) && !blockedRoles.has(role);

  return { tenantId, role, authenticated, authorized };
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value).replace(/\r\n/g, ' ').replace(/[\r\n]/g, ' ');
  if (/[",]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

async function safeSelectTenantTable(
  sb: SupabaseClient,
  table: string,
  tenantId: string,
  options: { tenantColumn?: string; fallbackUnscopedForDefault?: boolean } = {}
): Promise<{ rows: Record<string, any>[]; missing: boolean }> {
  const tenantCol = options.tenantColumn || 'tenant_id';
  try {
    const { data, error } = await sb.from(table).select('*').eq(tenantCol, tenantId);
    if (!error && Array.isArray(data)) {
      return { rows: data as Record<string, any>[], missing: false };
    }
    const code = String(error?.code || '');
    const msg = String(error?.message || '').toLowerCase();

    // Table does not exist
    if (code === '42P01' || msg.includes('does not exist') || msg.includes('could not find the table')) {
      return { rows: [], missing: true };
    }

    // Column tenant_id does not exist on legacy table -> safe fallback for primary tenant
    if (
      (code === '42703' || msg.includes('column') || msg.includes(tenantCol)) &&
      (options.fallbackUnscopedForDefault !== false && tenantId === DEFAULT_TENANT_ID)
    ) {
      const retry = await sb.from(table).select('*');
      if (!retry.error && Array.isArray(retry.data)) {
        return { rows: retry.data as Record<string, any>[], missing: false };
      }
    }

    return { rows: [], missing: false };
  } catch {
    return { rows: [], missing: false };
  }
}

function buildSubscribersCsv(
  portalUsers: Record<string, any>[],
  invoices: Record<string, any>[],
  oltOnus: Record<string, any>[]
): { csv: string; subscriberCount: number } {
  // Lookup maps for Agent/Owner, Latest Invoice Expiry, and ONU Optical Signal
  const userById = new Map<string, Record<string, any>>();
  const userByUsername = new Map<string, Record<string, any>>();
  for (const u of portalUsers) {
    if (u?.id !== undefined && u?.id !== null) userById.set(String(u.id), u);
    const uname = String(u?.username || '').trim().toLowerCase();
    if (uname) userByUsername.set(uname, u);
  }

  const latestInvoiceByUsername = new Map<string, Record<string, any>>();
  for (const inv of invoices) {
    const uname = String(inv?.subscriber_username || inv?.username || '').trim().toLowerCase();
    if (!uname) continue;
    const prev = latestInvoiceByUsername.get(uname);
    const prevTime = prev ? new Date(prev.due_date || prev.created_at || 0).getTime() || 0 : -1;
    const currTime = new Date(inv.due_date || inv.created_at || 0).getTime() || 0;
    if (!prev || currTime >= prevTime) {
      latestInvoiceByUsername.set(uname, inv);
    }
  }

  const onuBySubscriberId = new Map<string, Record<string, any>>();
  const onuByUsername = new Map<string, Record<string, any>>();
  for (const onu of oltOnus) {
    if (onu?.matched_subscriber_id) {
      onuBySubscriberId.set(String(onu.matched_subscriber_id), onu);
    }
    const uname = String(onu?.matched_username || '').trim().toLowerCase();
    if (uname) onuByUsername.set(uname, onu);
  }

  const subscribers = portalUsers.filter((u) => {
    const role = String(u?.role || '').trim().toUpperCase();
    return role === 'CLIENT' || role === 'SUBSCRIBER' || (!role && Boolean(u?.pppoe_username));
  });

  const headers = [
    'Full Name',
    'PPPoE Username',
    'Phone',
    'Package',
    'Agent/Owner',
    'Expiry Date',
    'Status',
    'Optical Signal (dBm)',
  ];

  const lines: string[] = [headers.map(escapeCsvCell).join(',')];

  for (const sub of subscribers) {
    const fullName = String(sub.full_name || sub.fullName || sub.display_name || sub.username || '').trim();
    const pppoeUsername = String(sub.pppoe_username || sub.username || '').trim();
    const lowerUname = pppoeUsername.toLowerCase();
    const phone = String(sub.phone || sub.mobile || sub.whatsapp_phone || '').trim();
    const pkg = String(
      sub.package_profile ||
        sub.assigned_package_profile ||
        sub.package_name ||
        sub.package_profile_name ||
        sub.mikrotik_profile ||
        sub.profile ||
        sub.package_speed ||
        ''
    ).trim();

    // Resolve Agent / Owner display name
    let ownerLabel = String(sub.agent_name || sub.assigned_agent_name || sub.assigned_agent || '').trim();
    if (!ownerLabel) {
      const ownerIdCandidates = [sub.sub_dealer_id, sub.dealer_id, sub.agent_id, sub.created_by_id];
      for (const candidateId of ownerIdCandidates) {
        if (!candidateId) continue;
        const found = userById.get(String(candidateId)) || userByUsername.get(String(candidateId).toLowerCase());
        if (found) {
          ownerLabel = String(found.full_name || found.fullName || found.username || '').trim();
          break;
        }
      }
    }
    if (!ownerLabel) ownerLabel = 'Direct ISP';

    const latestInv = latestInvoiceByUsername.get(lowerUname);
    const expiryDate = String(
      sub.expiry_date ||
        sub.next_due_date ||
        sub.expires_at ||
        latestInv?.due_date ||
        ''
    ).trim();

    const status = String(
      sub.account_status ||
        sub.billing_status ||
        (sub.is_suspended === true || sub.is_active === false ? 'SUSPENDED' : 'ACTIVE')
    )
      .trim()
      .toUpperCase();

    const matchedOnu =
      (sub.id !== undefined && sub.id !== null ? onuBySubscriberId.get(String(sub.id)) : undefined) ||
      onuByUsername.get(lowerUname);

    const rawRx =
      sub.onu_rx_power !== null && sub.onu_rx_power !== undefined && sub.onu_rx_power !== ''
        ? sub.onu_rx_power
        : matchedOnu?.rx_power_dbm;

    let opticalSignal = '';
    if (rawRx !== null && rawRx !== undefined && rawRx !== '' && Number.isFinite(Number(rawRx))) {
      opticalSignal = `${Number(rawRx).toFixed(2)} dBm`;
    }

    lines.push(
      [fullName, pppoeUsername, phone, pkg, ownerLabel, expiryDate, status, opticalSignal]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  // UTF-8 BOM + CRLF/LF clean CSV
  return {
    csv: '\uFEFF' + lines.join('\n'),
    subscriberCount: subscribers.length,
  };
}

async function persistBackupAuditToSupabase(
  sb: SupabaseClient | null,
  record: DriveBackupRecord,
  logEntry: DriveBackupLogEntry
): Promise<void> {
  if (!sb) return;
  // 1. Primary persistence into backup_logs table (with graceful fallback if schema omits optional columns)
  try {
    const primaryInsert = await sb.from('backup_logs').insert([
      {
        id: logEntry.id,
        tenant_id: logEntry.tenant_id,
        file_name: logEntry.file_name,
        file_url: logEntry.file_url,
        csv_url: logEntry.csv_url,
        created_at: logEntry.created_at,
        trigger_type: logEntry.trigger_type,
        record_counts: logEntry.record_counts,
      },
    ]);
    if (primaryInsert.error) {
      const msg = String(primaryInsert.error.message || '').toLowerCase();
      if (msg.includes('column') && (msg.includes('csv_url') || msg.includes('tenant_id'))) {
        await sb.from('backup_logs').insert([
          {
            id: logEntry.id,
            file_name: logEntry.file_name,
            file_url: logEntry.file_url,
            created_at: logEntry.created_at,
            trigger_type: logEntry.trigger_type,
            record_counts: logEntry.record_counts,
          },
        ]);
      }
    }
  } catch {
    // backup_logs table may not exist yet; in-memory state + activity_logs fallback remain active
  }

  // 2. Secondary audit log in activity_logs if table exists (never fails backup)
  try {
    await sb.from('activity_logs').insert([
      {
        tenant_id: record.tenantId,
        action: 'GOOGLE_DRIVE_BACKUP',
        entity_type: 'database_snapshot',
        actor_username: record.lastTrigger === 'scheduled' ? 'system-scheduler' : 'admin',
        details: JSON.stringify({
          id: logEntry.id,
          status: record.status,
          fileName: record.fileName,
          fileUrl: record.fileUrl,
          csvUrl: record.csvUrl,
          dateStr: record.dateStr,
          counts: record.counts,
          trigger: record.lastTrigger,
          backedUpAt: record.lastBackupAt,
        }),
        created_at: record.lastBackupAt || new Date().toISOString(),
      },
    ]);
  } catch {
    // Table may not exist in all deployments; in-memory state remains authoritative
  }
}

function normalizeBackupLogRow(row: Record<string, any>, fallbackTenantId: string): DriveBackupLogEntry {
  const rawCounts =
    row.record_counts && typeof row.record_counts === 'object'
      ? (row.record_counts as DriveBackupCounts)
      : row.counts && typeof row.counts === 'object'
        ? (row.counts as DriveBackupCounts)
        : null;
  const triggerRaw = String(row.trigger_type || row.trigger || 'manual').toLowerCase();
  const trigger_type: 'manual' | 'scheduled' = triggerRaw === 'scheduled' || triggerRaw === 'auto' ? 'scheduled' : 'manual';
  return {
    id: String(row.id || crypto.randomUUID()),
    tenant_id: sanitizeSlug(String(row.tenant_id || fallbackTenantId)) || fallbackTenantId,
    file_name: String(row.file_name || row.fileName || 'database-backup.json'),
    file_url: validateSafeHttpsUrl(row.file_url || row.fileUrl),
    csv_url: validateSafeHttpsUrl(row.csv_url || row.csvUrl),
    created_at: String(row.created_at || row.backedUpAt || new Date().toISOString()),
    trigger_type,
    record_counts: rawCounts,
    total_records: computeTotalRecords(rawCounts),
  };
}

async function fetchBackupHistoryFromSupabase(
  sb: SupabaseClient | null,
  tenantId: string,
  limit = 25
): Promise<DriveBackupLogEntry[]> {
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const collected: DriveBackupLogEntry[] = [];

  if (sb) {
    let loadedFromBackupLogs = false;
    try {
      let queryRes = await sb
        .from('backup_logs')
        .select('*')
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false })
        .limit(safeLimit);

      if (queryRes.error) {
        const msg = String(queryRes.error.message || '').toLowerCase();
        const code = String(queryRes.error.code || '');
        if ((code === '42703' || msg.includes('tenant_id')) && tenantId === DEFAULT_TENANT_ID) {
          queryRes = await sb
            .from('backup_logs')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(safeLimit);
        }
      }

      if (!queryRes.error && Array.isArray(queryRes.data)) {
        loadedFromBackupLogs = true;
        for (const row of queryRes.data as Record<string, any>[]) {
          collected.push(normalizeBackupLogRow(row, tenantId));
        }
      }
    } catch {
      // Fallback below
    }

    if (!loadedFromBackupLogs || collected.length === 0) {
      try {
        const { data, error } = await sb
          .from('activity_logs')
          .select('id, details, created_at')
          .eq('tenant_id', tenantId)
          .eq('action', 'GOOGLE_DRIVE_BACKUP')
          .order('created_at', { ascending: false })
          .limit(safeLimit);

        if (!error && Array.isArray(data)) {
          for (const row of data as Record<string, any>[]) {
            let parsed: Record<string, any> = {};
            if (typeof row.details === 'string') {
              try {
                parsed = JSON.parse(row.details);
              } catch {
                parsed = {};
              }
            } else if (row.details && typeof row.details === 'object') {
              parsed = row.details;
            }
            collected.push(
              normalizeBackupLogRow(
                {
                  id: parsed.id || row.id,
                  tenant_id: tenantId,
                  file_name: parsed.fileName,
                  file_url: parsed.fileUrl,
                  csv_url: parsed.csvUrl,
                  created_at: parsed.backedUpAt || row.created_at,
                  trigger_type: parsed.trigger,
                  record_counts: parsed.counts,
                },
                tenantId
              )
            );
          }
        }
      } catch {
        // Ignore if activity_logs does not exist
      }
    }
  }

  // Merge with in-memory history and deduplicate
  const memEntries = backupHistoryByTenant.get(tenantId) || [];
  const mergedMap = new Map<string, DriveBackupLogEntry>();
  for (const item of [...memEntries, ...collected]) {
    const dedupeKey = item.id || `${item.file_name}|${item.created_at}`;
    if (!mergedMap.has(dedupeKey)) {
      mergedMap.set(dedupeKey, item);
    }
  }

  const merged = Array.from(mergedMap.values())
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice(0, safeLimit);

  if (merged.length > 0) {
    backupHistoryByTenant.set(tenantId, merged.slice(0, MAX_HISTORY_PER_TENANT));
    const current = getTenantBackupRecord(tenantId);
    if (!current.lastBackupAt) {
      const latest = merged[0];
      backupStateByTenant.set(tenantId, {
        tenantId,
        status: 'success',
        lastBackupAt: latest.created_at,
        lastAttemptAt: latest.created_at,
        lastTrigger: latest.trigger_type,
        fileName: latest.file_name,
        fileUrl: latest.file_url,
        csvUrl: latest.csv_url,
        dateStr: latest.created_at.slice(0, 10),
        counts: latest.record_counts,
        error: null,
      });
    }
  }

  return merged;
}

async function hydrateLastBackupFromSupabase(
  sb: SupabaseClient | null,
  tenantId: string
): Promise<DriveBackupRecord> {
  const current = getTenantBackupRecord(tenantId);
  if (current.lastBackupAt || !sb) return current;
  await fetchBackupHistoryFromSupabase(sb, tenantId, 10);
  return getTenantBackupRecord(tenantId);
}

export async function runGoogleDriveBackup(
  sb: SupabaseClient | null,
  tenantIdInput = DEFAULT_TENANT_ID,
  trigger: 'manual' | 'scheduled' = 'manual'
): Promise<{
  ok: boolean;
  success: boolean;
  statusCode: number;
  tenantId: string;
  dateStr: string;
  fileName: string;
  fileUrl: string | null;
  csvUrl: string | null;
  backedUpAt: string | null;
  trigger: 'manual' | 'scheduled';
  counts: DriveBackupCounts | null;
  backupLog?: DriveBackupLogEntry | null;
  error?: string;
}> {
  const tenantId = sanitizeSlug(tenantIdInput) || DEFAULT_TENANT_ID;
  const { dateStr } = getPktDateParts();
  const fileName = `${tenantId}-backup-${dateStr}.json`;

  if (!sb) {
    return {
      ok: false,
      success: false,
      statusCode: 500,
      tenantId,
      dateStr,
      fileName,
      fileUrl: null,
      csvUrl: null,
      backedUpAt: null,
      trigger,
      counts: null,
      error: 'Supabase client is not configured on the backend server. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.',
    };
  }

  const webhookValidation = validateConfiguredWebhookUrl(process.env.GDRIVE_BACKUP_WEBHOOK_URL);
  if (!webhookValidation.ok) {
    return {
      ok: false,
      success: false,
      statusCode: 400,
      tenantId,
      dateStr,
      fileName,
      fileUrl: null,
      csvUrl: null,
      backedUpAt: null,
      trigger,
      counts: null,
      error: webhookValidation.error,
    };
  }

  if (activeBackupLocks.has(tenantId)) {
    return {
      ok: false,
      success: false,
      statusCode: 409,
      tenantId,
      dateStr,
      fileName,
      fileUrl: null,
      csvUrl: null,
      backedUpAt: null,
      trigger,
      counts: null,
      error: 'A Google Drive backup is already in progress for this tenant. Please wait a moment.',
    };
  }

  activeBackupLocks.add(tenantId);
  const prevState = getTenantBackupRecord(tenantId);
  const startedAt = new Date().toISOString();
  backupStateByTenant.set(tenantId, {
    ...prevState,
    status: 'running',
    lastAttemptAt: startedAt,
    lastTrigger: trigger,
    error: null,
  });

  try {
    // Export full snapshots from Supabase tables in parallel
    const [
      portalUsersRes,
      invoicesRes,
      paymentsTableRes,
      paymentTxRes,
      oltsRes,
      oltOnusRes,
      packagesRes,
      profilesRes,
      tenantsRes,
    ] = await Promise.all([
      safeSelectTenantTable(sb, 'portal_users', tenantId),
      safeSelectTenantTable(sb, 'invoices', tenantId),
      safeSelectTenantTable(sb, 'payments', tenantId),
      safeSelectTenantTable(sb, 'payment_transactions', tenantId),
      safeSelectTenantTable(sb, 'olts', tenantId),
      safeSelectTenantTable(sb, 'olt_onus', tenantId),
      safeSelectTenantTable(sb, 'packages', tenantId),
      safeSelectTenantTable(sb, 'profiles', tenantId),
      safeSelectTenantTable(sb, 'tenants', tenantId, { tenantColumn: 'id' }),
    ]);

    const combinedPayments =
      paymentsTableRes.rows.length > 0 ? paymentsTableRes.rows : paymentTxRes.rows;

    const { csv: subscribersCsv, subscriberCount } = buildSubscribersCsv(
      portalUsersRes.rows,
      invoicesRes.rows,
      oltOnusRes.rows
    );

    const counts: DriveBackupCounts = {
      portal_users: portalUsersRes.rows.length,
      subscribers: subscriberCount,
      invoices: invoicesRes.rows.length,
      payments: combinedPayments.length,
      olts: oltsRes.rows.length,
      olt_onus: oltOnusRes.rows.length,
      packages: packagesRes.rows.length,
      profiles: profilesRes.rows.length,
      tenants: tenantsRes.rows.length,
    };

    const snapshotData = {
      exportedAt: startedAt,
      timezone: PKT_TIMEZONE,
      dateStr,
      tenantId,
      trigger,
      counts,
      portal_users: portalUsersRes.rows,
      invoices: invoicesRes.rows,
      payments: combinedPayments,
      payment_transactions: paymentTxRes.rows,
      olts: oltsRes.rows,
      olt_onus: oltOnusRes.rows,
      packages: packagesRes.rows,
      profiles: profilesRes.rows,
      tenants: tenantsRes.rows,
    };

    const webhookSecret = String(process.env.GDRIVE_BACKUP_SECRET || '').trim();
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), 45_000);

    let webhookRes: globalThis.Response;
    try {
      webhookRes = await fetch(webhookValidation.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain, */*',
        },
        redirect: 'follow',
        signal: controller.signal,
        body: JSON.stringify({
          secret: webhookSecret,
          dateStr,
          fileName,
          data: snapshotData,
          subscribersCsv,
        }),
      });
    } finally {
      clearTimeout(timeoutHandle);
    }

    const rawText = await webhookRes.text().catch(() => '');
    let parsedBody: Record<string, any> = {};
    try {
      const maybeJson = JSON.parse(rawText);
      if (maybeJson && typeof maybeJson === 'object') {
        parsedBody = maybeJson;
      }
    } catch {
      parsedBody = {};
    }

    if (!webhookRes.ok || parsedBody.ok === false || parsedBody.success === false) {
      const upstreamErr =
        String(parsedBody.error || parsedBody.message || '').trim() ||
        `Google Drive webhook returned HTTP ${webhookRes.status}`;
      const failedRecord: DriveBackupRecord = {
        ...prevState,
        tenantId,
        status: 'error',
        lastAttemptAt: new Date().toISOString(),
        lastTrigger: trigger,
        error: upstreamErr,
      };
      backupStateByTenant.set(tenantId, failedRecord);
      return {
        ok: false,
        success: false,
        statusCode: 502,
        tenantId,
        dateStr,
        fileName,
        fileUrl: null,
        csvUrl: null,
        backedUpAt: null,
        trigger,
        counts,
        error: upstreamErr,
      };
    }

    // Extract and strictly validate Drive link(s) from webhook response
    const rawFileId = String(parsedBody.fileId || parsedBody.jsonFileId || parsedBody.id || '').trim();
    const constructedFileUrl =
      rawFileId && /^[a-zA-Z0-9_-]{10,128}$/.test(rawFileId)
        ? `https://drive.google.com/file/d/${rawFileId}/view`
        : null;

    const fileUrl =
      validateSafeHttpsUrl(parsedBody.fileUrl) ||
      validateSafeHttpsUrl(parsedBody.webViewLink) ||
      validateSafeHttpsUrl(parsedBody.url) ||
      validateSafeHttpsUrl(parsedBody.driveUrl) ||
      validateSafeHttpsUrl(parsedBody.jsonUrl) ||
      validateSafeHttpsUrl(parsedBody.folderUrl) ||
      constructedFileUrl;

    const csvUrl =
      validateSafeHttpsUrl(parsedBody.csvUrl) ||
      validateSafeHttpsUrl(parsedBody.subscribersCsvUrl) ||
      null;

    const completedAt = new Date().toISOString();
    const resolvedFileName = String(parsedBody.fileName || fileName);
    const nextRecord: DriveBackupRecord = {
      tenantId,
      status: 'success',
      lastBackupAt: completedAt,
      lastAttemptAt: completedAt,
      lastTrigger: trigger,
      fileName: resolvedFileName,
      fileUrl,
      csvUrl,
      dateStr,
      counts,
      error: null,
    };

    const logEntry: DriveBackupLogEntry = {
      id: crypto.randomUUID(),
      tenant_id: tenantId,
      file_name: resolvedFileName,
      file_url: fileUrl,
      csv_url: csvUrl,
      created_at: completedAt,
      trigger_type: trigger,
      record_counts: counts,
      total_records: computeTotalRecords(counts),
    };

    backupStateByTenant.set(tenantId, nextRecord);
    recordInMemoryBackupHistory(logEntry);
    await persistBackupAuditToSupabase(sb, nextRecord, logEntry);

    return {
      ok: true,
      success: true,
      statusCode: 200,
      tenantId,
      dateStr,
      fileName: resolvedFileName,
      fileUrl: nextRecord.fileUrl,
      csvUrl: nextRecord.csvUrl,
      backedUpAt: completedAt,
      trigger,
      counts,
      backupLog: logEntry,
    };
  } catch (err: any) {
    const errMsg =
      err?.name === 'AbortError'
        ? 'Google Drive backup webhook timed out after 45 seconds.'
        : err?.message || 'Unexpected error during Google Drive backup.';
    backupStateByTenant.set(tenantId, {
      ...prevState,
      tenantId,
      status: 'error',
      lastAttemptAt: new Date().toISOString(),
      lastTrigger: trigger,
      error: errMsg,
    });
    return {
      ok: false,
      success: false,
      statusCode: 500,
      tenantId,
      dateStr,
      fileName,
      fileUrl: null,
      csvUrl: null,
      backedUpAt: null,
      trigger,
      counts: null,
      error: errMsg,
    };
  } finally {
    activeBackupLocks.delete(tenantId);
  }
}

export function startDailyPktBackupScheduler(sb: SupabaseClient | null): void {
  if (dailySchedulerHandle) return;

  const checkAndTrigger = () => {
    if (!process.env.GDRIVE_BACKUP_WEBHOOK_URL || !sb) return;
    const { dateStr, hour, minute } = getPktDateParts(new Date());
    if (
      hour === DAILY_BACKUP_HOUR_PKT &&
      minute === DAILY_BACKUP_MINUTE_PKT &&
      lastScheduledPktDateKey !== dateStr
    ) {
      lastScheduledPktDateKey = dateStr;
      console.log(
        `[Drive-Backup] Starting scheduled 03:00 AM PKT daily backup for tenant "${DEFAULT_TENANT_ID}" (${dateStr})...`
      );
      void runGoogleDriveBackup(sb, DEFAULT_TENANT_ID, 'scheduled').then((result) => {
        if (result.ok) {
          console.log(
            `[Drive-Backup] Scheduled daily backup completed: ${result.fileName} (${result.counts?.subscribers ?? 0} subscribers).`
          );
        } else {
          console.warn(`[Drive-Backup] Scheduled daily backup warning: ${result.error}`);
        }
      });
    }
  };

  dailySchedulerHandle = setInterval(checkAndTrigger, 60_000);
  dailySchedulerHandle.unref?.();
}

export function registerGoogleDriveBackupApi(app: Express, sb: SupabaseClient | null): void {
  startDailyPktBackupScheduler(sb);

  const handleGetStatus = async (req: Request, res: Response) => {
    const caller = resolveBackupCaller(req);
    if (!caller.authenticated) {
      return res.status(401).json({
        ok: false,
        error: 'Authentication required to access database backup status.',
      });
    }
    if (!caller.authorized) {
      return res.status(403).json({
        ok: false,
        error: 'Only ISP administrators and managers can access database backup status.',
      });
    }

    const record = await hydrateLastBackupFromSupabase(sb, caller.tenantId);
    const webhookConfigured = Boolean(String(process.env.GDRIVE_BACKUP_WEBHOOK_URL || '').trim());

    return res.json({
      ok: true,
      success: true,
      tenantId: caller.tenantId,
      configured: webhookConfigured,
      schedule: 'Daily at 03:00 AM PKT (Asia/Karachi)',
      backup: record,
    });
  };

  app.get('/api/backup/google-drive/status', handleGetStatus);
  app.get('/api/backup/status', handleGetStatus);

  const handleGetHistory = async (req: Request, res: Response) => {
    const caller = resolveBackupCaller(req);
    if (!caller.authenticated) {
      return res.status(401).json({
        ok: false,
        error: 'Authentication required to view Google Drive backup history.',
      });
    }
    if (!caller.authorized) {
      return res.status(403).json({
        ok: false,
        error: 'Only ISP administrators and managers can view Google Drive backup history.',
      });
    }

    const limitParam = Number(req.query?.limit || 25);
    const history = await fetchBackupHistoryFromSupabase(sb, caller.tenantId, limitParam);
    const webhookConfigured = Boolean(String(process.env.GDRIVE_BACKUP_WEBHOOK_URL || '').trim());

    return res.json({
      ok: true,
      success: true,
      tenantId: caller.tenantId,
      configured: webhookConfigured,
      schedule: 'Daily at 03:00 AM PKT (Asia/Karachi)',
      history,
      backups: history,
      latest: history[0] || null,
    });
  };

  app.get('/api/backup/history', handleGetHistory);
  app.get('/api/backup/google-drive/history', handleGetHistory);

  app.post('/api/backup/google-drive', async (req: Request, res: Response) => {
    const caller = resolveBackupCaller(req);
    if (!caller.authenticated) {
      return res.status(401).json({
        ok: false,
        success: false,
        error: 'Authentication required to trigger Google Drive database backups.',
      });
    }
    if (!caller.authorized) {
      return res.status(403).json({
        ok: false,
        success: false,
        error: 'Only ISP administrators and managers can trigger Google Drive database backups.',
      });
    }

    const result = await runGoogleDriveBackup(sb, caller.tenantId, 'manual');
    return res.status(result.statusCode).json({
      ok: result.ok,
      success: result.success,
      tenantId: result.tenantId,
      dateStr: result.dateStr,
      fileName: result.fileName,
      fileUrl: result.fileUrl,
      csvUrl: result.csvUrl,
      backedUpAt: result.backedUpAt,
      trigger: result.trigger,
      counts: result.counts,
      backupLog: result.backupLog || null,
      error: result.error,
    });
  });
}
