import { buildPortalAuthHeaders, getConfiguredWhatsAppGatewayUrl } from './whatsappRouting';
import { getActiveTenantId, getStoredSaasJwt } from './tenantState';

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

export interface DriveBackupStatusResponse {
  ok: boolean;
  success?: boolean;
  tenantId?: string;
  configured?: boolean;
  schedule?: string;
  backup?: DriveBackupRecord;
  error?: string;
}

export interface DriveBackupLogEntry {
  id: string;
  tenant_id: string;
  file_name: string;
  file_url: string | null;
  csv_url?: string | null;
  created_at: string;
  trigger_type: 'manual' | 'scheduled';
  record_counts: DriveBackupCounts | null;
  total_records?: number;
}

export interface DriveBackupHistoryResponse {
  ok: boolean;
  success?: boolean;
  tenantId?: string;
  configured?: boolean;
  schedule?: string;
  history?: DriveBackupLogEntry[];
  backups?: DriveBackupLogEntry[];
  latest?: DriveBackupLogEntry | null;
  error?: string;
}

export interface TriggerDriveBackupResponse {
  ok: boolean;
  success?: boolean;
  tenantId?: string;
  dateStr?: string;
  fileName?: string;
  fileUrl?: string | null;
  csvUrl?: string | null;
  backedUpAt?: string | null;
  trigger?: 'manual' | 'scheduled';
  counts?: DriveBackupCounts | null;
  backupLog?: DriveBackupLogEntry | null;
  error?: string;
}

export function isSafeExternalHttpsUrl(raw?: string | null): boolean {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isStaticHostingOrigin(): boolean {
  if (typeof window === 'undefined') return false;
  const host = String(window.location?.hostname || '').toLowerCase();
  return (
    host.endsWith('.netlify.app') ||
    host.endsWith('.vercel.app') ||
    host.endsWith('.pages.dev') ||
    host.endsWith('.github.io')
  );
}

function buildBackupHeaders(extra?: HeadersInit): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...buildPortalAuthHeaders(),
    'x-tenant-id': getActiveTenantId(),
  };
  const saasJwt = getStoredSaasJwt();
  if (saasJwt) {
    headers['Authorization'] = `Bearer ${saasJwt}`;
  }
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    Object.assign(headers, extra as Record<string, string>);
  }
  return headers;
}

async function tryJsonFetch<T>(
  url: string,
  init: RequestInit,
  headers: Record<string, string>
): Promise<{ matched: boolean; status: number; data?: T }> {
  const res = await fetch(url, { ...init, headers });
  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  const isJson = contentType.includes('application/json');

  if (res.status === 404 || !isJson) {
    return { matched: false, status: res.status };
  }

  const data = (await res.json().catch(() => null)) as T | null;
  if (!data || typeof data !== 'object') {
    return { matched: false, status: res.status };
  }
  return { matched: true, status: res.status, data };
}

async function fetchBackupApi<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = buildBackupHeaders(init.headers);
  const configuredGateway = getConfiguredWhatsAppGatewayUrl();
  const gatewayUrl =
    configuredGateway && /^https?:\/\//i.test(configuredGateway)
      ? `${configuredGateway.replace(/\/+$/, '')}${path}`
      : null;

  const candidates: string[] = [];
  if (gatewayUrl && isStaticHostingOrigin()) {
    candidates.push(gatewayUrl, path);
  } else if (gatewayUrl) {
    candidates.push(path, gatewayUrl);
  } else {
    candidates.push(path);
  }

  let lastStatus = 0;
  let lastError: string | null = null;
  for (const url of candidates) {
    try {
      const attempt = await tryJsonFetch<T>(url, init, headers);
      if (attempt.matched && attempt.data) {
        return attempt.data;
      }
      lastStatus = attempt.status;
    } catch (err: any) {
      lastError = err?.message || 'Network error';
    }
  }

  return {
    ok: false,
    success: false,
    error:
      lastStatus === 404
        ? `Backup endpoint ${path} returned HTTP 404 on backend. Redeploy or restart your gateway server.`
        : lastError || `Unable to reach Backup API (${path}).`,
  } as unknown as T;
}

export async function apiGetGoogleDriveBackupStatus(): Promise<DriveBackupStatusResponse> {
  return fetchBackupApi<DriveBackupStatusResponse>('/api/backup/google-drive/status', {
    method: 'GET',
  });
}

export async function apiGetGoogleDriveBackupHistory(limit = 25): Promise<DriveBackupHistoryResponse> {
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  return fetchBackupApi<DriveBackupHistoryResponse>(`/api/backup/history?limit=${safeLimit}`, {
    method: 'GET',
  });
}

export async function apiTriggerGoogleDriveBackup(): Promise<TriggerDriveBackupResponse> {
  return fetchBackupApi<TriggerDriveBackupResponse>('/api/backup/google-drive', {
    method: 'POST',
    body: JSON.stringify({ tenantId: getActiveTenantId() }),
  });
}
