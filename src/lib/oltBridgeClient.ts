import { buildPortalAuthHeaders, getConfiguredWhatsAppGatewayUrl } from './whatsappRouting';
import { getActiveTenantId, getStoredSaasJwt } from './tenantState';

export interface OltBridgeRecord {
  id: string;
  tenant_id: string;
  pairing_code: string;
  status: 'PENDING' | 'ONLINE' | 'STALE' | 'OFFLINE' | string;
  agent_hostname?: string | null;
  agent_version?: string | null;
  last_seen_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface BridgedOltRecord {
  id: string;
  tenant_id: string;
  olt_key: string;
  name: string;
  ip_address?: string | null;
  vendor?: string | null;
  model?: string | null;
  reachable: boolean;
  total_onus: number;
  online_onus: number;
  offline_onus: number;
  last_synced_at: string;
}

export interface BridgedOnuRecord {
  id: string;
  tenant_id: string;
  olt_id: string;
  olt_name?: string | null;
  pon_port: string;
  onu_id: string;
  mac_or_serial?: string | null;
  description?: string | null;
  status: 'ONLINE' | 'OFFLINE_LOS' | string;
  rx_power_dbm?: number | null;
  distance_meters?: number | null;
  matched_subscriber_id?: string | null;
  matched_username?: string | null;
  match_method?: 'pppoe_username' | 'phone' | 'full_name' | string | null;
  updated_at: string;
}

export interface OltBridgeStatusResponse {
  ok: boolean;
  success?: boolean;
  schemaMissing?: boolean;
  tenantId?: string;
  pairingCode?: string | null;
  canRotatePairing?: boolean;
  bridge?: OltBridgeRecord | null;
  olts: BridgedOltRecord[];
  onus: BridgedOnuRecord[];
  stats: {
    totalOlts: number;
    totalOnus: number;
    onlineOnus: number;
    offlineOnus: number;
    matchedUsers: number;
  };
  error?: string;
  code?: string | null;
  details?: string | null;
}

export const OLT_BRIDGE_MIGRATION_SQL = `-- Universal Zero-Reboot OLT Bridge Tables & Subscriber Optical Columns
CREATE TABLE IF NOT EXISTS public.olt_bridges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL UNIQUE REFERENCES public.tenants(id) ON DELETE CASCADE,
  pairing_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'PENDING',
  agent_hostname TEXT,
  agent_version TEXT,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.olts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  olt_key TEXT NOT NULL,
  name TEXT NOT NULL,
  ip_address TEXT,
  vendor TEXT DEFAULT 'V-SOL',
  model TEXT DEFAULT 'V1600D',
  reachable BOOLEAN NOT NULL DEFAULT TRUE,
  total_onus INTEGER NOT NULL DEFAULT 0,
  online_onus INTEGER NOT NULL DEFAULT 0,
  offline_onus INTEGER NOT NULL DEFAULT 0,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, olt_key)
);

CREATE TABLE IF NOT EXISTS public.olt_onus (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  olt_id UUID NOT NULL REFERENCES public.olts(id) ON DELETE CASCADE,
  olt_name TEXT,
  pon_port TEXT NOT NULL,
  onu_id TEXT NOT NULL,
  mac_or_serial TEXT,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'ONLINE',
  rx_power_dbm NUMERIC(6, 2),
  distance_meters INTEGER,
  matched_subscriber_id TEXT,
  matched_username TEXT,
  match_method TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (olt_id, pon_port, onu_id)
);

ALTER TABLE public.portal_users
  ADD COLUMN IF NOT EXISTS onu_rx_power NUMERIC(6, 2),
  ADD COLUMN IF NOT EXISTS onu_status TEXT,
  ADD COLUMN IF NOT EXISTS onu_mac TEXT,
  ADD COLUMN IF NOT EXISTS onu_olt_port TEXT,
  ADD COLUMN IF NOT EXISTS onu_updated_at TIMESTAMPTZ;

ALTER TABLE public.olt_bridges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.olts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.olt_onus ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access olt_bridges" ON public.olt_bridges;
CREATE POLICY "Service role full access olt_bridges" ON public.olt_bridges FOR ALL USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access olts" ON public.olts;
CREATE POLICY "Service role full access olts" ON public.olts FOR ALL USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access olt_onus" ON public.olt_onus;
CREATE POLICY "Service role full access olt_onus" ON public.olt_onus FOR ALL USING (true) WITH CHECK (true);`;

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

export function getOltBridgeReceiverUrl(): string {
  const configuredGateway = getConfiguredWhatsAppGatewayUrl();
  if (configuredGateway && /^https?:\/\//i.test(configuredGateway)) {
    return `${configuredGateway.replace(/\/+$/, '')}/api/olt/bridge-sync`;
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}/api/olt/bridge-sync`;
  }
  return '/api/olt/bridge-sync';
}

function buildOltBridgeHeaders(extra?: HeadersInit): Record<string, string> {
  const headers: Record<string, string> = {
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

  // Treat HTTP 404 or non-JSON SPA HTML fallback (e.g. Netlify /* -> index.html) as unmatched route
  if (res.status === 404 || !isJson) {
    return { matched: false, status: res.status };
  }

  const data = (await res.json().catch(() => null)) as T | null;
  if (!data || typeof data !== 'object') {
    return { matched: false, status: res.status };
  }
  return { matched: true, status: res.status, data };
}

async function fetchBridgeApi<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = buildOltBridgeHeaders(init.headers);
  const configuredGateway = getConfiguredWhatsAppGatewayUrl();
  const gatewayUrl =
    configuredGateway && /^https?:\/\//i.test(configuredGateway)
      ? `${configuredGateway.replace(/\/+$/, '')}${path}`
      : null;

  // On static SPA hosts (Netlify/Vercel), call the configured Railway gateway first.
  // On integrated Node hosts, try same-origin first and fall back to configured gateway on 404/HTML/network error.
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
    error:
      lastStatus === 404
        ? `OLT Bridge route ${path} returned HTTP 404 on backend. Redeploy or restart your Railway server.`
        : lastError || `Unable to reach OLT Bridge API (${path}).`,
  } as unknown as T;
}

export async function apiGetOltBridgeStatus(): Promise<OltBridgeStatusResponse> {
  return fetchBridgeApi<OltBridgeStatusResponse>('/api/olt/bridge-status', { method: 'GET' });
}

export async function apiGenerateOltPairingCode(): Promise<{
  ok: boolean;
  success?: boolean;
  schemaMissing?: boolean;
  tenantId?: string;
  pairingCode?: string | null;
  bridge?: OltBridgeRecord | null;
  error?: string;
  code?: string | null;
  details?: string | null;
}> {
  return fetchBridgeApi('/api/olt/generate-pairing', {
    method: 'POST',
    body: JSON.stringify({ tenantId: getActiveTenantId() }),
  });
}
