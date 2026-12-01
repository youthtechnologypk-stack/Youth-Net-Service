import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { verifyJwtToken } from './authMiddleware.ts';
import { sanitizeSlug } from './tenantUsersApi.ts';

const DEFAULT_TENANT_ID = 'youth-net';
const PAIRING_CODE_REGEX = /^[A-Z0-9]{2,6}-[A-Z0-9]{4,8}$/;
const MAX_OLTS_PER_SYNC = 32;
const MAX_ONUS_PER_OLT = 4096;

export interface BridgeSubscriberCandidate {
  id: string;
  table: 'portal_users' | 'subscribers';
  pppoe_username: string;
  full_name: string;
  phone: string;
  phone_last10: string;
}

export interface OnuMatchResult {
  subscriber: BridgeSubscriberCandidate;
  method: 'pppoe_username' | 'phone' | 'full_name';
}

// ============================================================================
// CRYPTOGRAPHIC PAIRING CODE GENERATOR & VALIDATOR
// ============================================================================

export function buildTenantPairingPrefix(companyName?: string | null, tenantId?: string | null): string {
  const words = String(companyName || '')
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (words.length >= 2) {
    const initials = words
      .slice(0, 3)
      .map((w) => w[0])
      .join('')
      .toUpperCase();
    if (initials.length >= 2) return initials;
  }
  const fallback = String(tenantId || companyName || 'YNS')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase()
    .slice(0, 3);
  return fallback.length >= 2 ? fallback : 'YNS';
}

export function generateBridgePairingCode(prefix = 'YNS'): string {
  const cleanPrefix =
    String(prefix || 'YNS')
      .replace(/[^A-Z0-9]/gi, '')
      .toUpperCase()
      .slice(0, 4) || 'YNS';
  // 6 cryptographically random digits (100000 - 999999)
  const digits = String(crypto.randomInt(100000, 1000000));
  return `${cleanPrefix}-${digits}`;
}

export function sanitizePairingCode(raw?: string | null): string | null {
  const clean = String(raw || '').trim().toUpperCase();
  if (!clean || !PAIRING_CODE_REGEX.test(clean)) return null;
  return clean;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ============================================================================
// NORMALIZATION & SMART DESCRIPTION AUTO-MATCHER
// ============================================================================

export function extractLast10Digits(raw?: string | null): string {
  const digits = String(raw || '').replace(/[^\d]/g, '');
  if (digits.length < 10) return '';
  return digits.slice(-10);
}

export function normalizeOnuStatus(rawStatus?: string | null, rxPowerDbm?: number | null): 'ONLINE' | 'OFFLINE_LOS' {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (
    s === 'online' ||
    s === 'up' ||
    s === 'working' ||
    s === 'active' ||
    s === 'registered' ||
    s === '1'
  ) {
    if (typeof rxPowerDbm === 'number' && Number.isFinite(rxPowerDbm) && rxPowerDbm <= -40) {
      return 'OFFLINE_LOS';
    }
    return 'ONLINE';
  }
  if (
    s.includes('los') ||
    s.includes('off') ||
    s.includes('down') ||
    s.includes('dying') ||
    s.includes('fail') ||
    s === '0'
  ) {
    return 'OFFLINE_LOS';
  }
  return typeof rxPowerDbm === 'number' && Number.isFinite(rxPowerDbm) && rxPowerDbm > -38
    ? 'ONLINE'
    : 'OFFLINE_LOS';
}

export function formatOltPortLabel(oltName: string, ponPort: string, onuId: string): string {
  const cleanOlt = String(oltName || 'OLT').trim().slice(0, 40);
  const cleanPon = String(ponPort || 'PON 1').trim().slice(0, 32);
  const cleanOnu = String(onuId || '1').trim().replace(/^onu\s*#?\s*/i, '').slice(0, 24);
  return `${cleanOlt} ${cleanPon} / ONU ${cleanOnu}`.replace(/\s+/g, ' ').trim();
}

export function normalizeMatchText(raw?: string | null): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[_/\\|,:;()[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Smart Description Auto-Matcher (Hybrid MikroTik + Direct TW Panel Users):
 * Matches an OLT ONU description against subscriber `pppoe_username`, `phone` (last 10 digits),
 * or `full_name` (exact or strong partial token match).
 */
export function matchOnuDescriptionToSubscriber(
  rawDescription: string | null | undefined,
  subscribers: BridgeSubscriberCandidate[]
): OnuMatchResult | null {
  const raw = String(rawDescription || '').trim();
  if (!raw || raw.length < 2 || !Array.isArray(subscribers) || subscribers.length === 0) {
    return null;
  }

  const descLower = raw.toLowerCase();
  const descNormalized = normalizeMatchText(raw);
  const descTokens = descNormalized.split(' ').filter((t) => t.length >= 2);
  const descTokenSet = new Set(descTokens);
  const descDigitsMatches = raw.match(/\d[\d\s-]{8,16}\d/g) || [];
  const descPhoneCandidates = new Set<string>();
  const fullDescLast10 = extractLast10Digits(raw);
  if (fullDescLast10) descPhoneCandidates.add(fullDescLast10);
  for (const m of descDigitsMatches) {
    const last10 = extractLast10Digits(m);
    if (last10) descPhoneCandidates.add(last10);
  }

  // Priority 1: Exact or whole-token match on `pppoe_username`
  let bestUsernameMatch: { sub: BridgeSubscriberCandidate; score: number } | null = null;
  for (const sub of subscribers) {
    const uname = String(sub.pppoe_username || '').trim().toLowerCase();
    if (!uname || uname.length < 3) continue;
    const unameNorm = normalizeMatchText(uname);
    if (descLower === uname || descNormalized === unameNorm) {
      return { subscriber: sub, method: 'pppoe_username' };
    }
    if (descTokenSet.has(uname) || (unameNorm && descTokenSet.has(unameNorm))) {
      const score = uname.length * 10;
      if (!bestUsernameMatch || score > bestUsernameMatch.score) {
        bestUsernameMatch = { sub, score };
      }
      continue;
    }
    // Check bounded substring (e.g. "ahsan-ftth" or "tw_ahsan_12mb") for usernames >= 4 chars
    if (uname.length >= 4) {
      const escaped = uname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const boundaryRegex = new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i');
      if (boundaryRegex.test(descLower)) {
        const score = uname.length * 5;
        if (!bestUsernameMatch || score > bestUsernameMatch.score) {
          bestUsernameMatch = { sub, score };
        }
      }
    }
  }
  if (bestUsernameMatch) {
    return { subscriber: bestUsernameMatch.sub, method: 'pppoe_username' };
  }

  // Priority 2: Phone match on last 10 digits
  if (descPhoneCandidates.size > 0) {
    for (const sub of subscribers) {
      if (sub.phone_last10 && descPhoneCandidates.has(sub.phone_last10)) {
        return { subscriber: sub, method: 'phone' };
      }
    }
  }

  // Priority 3: `full_name` exact or partial token match
  let bestNameMatch: { sub: BridgeSubscriberCandidate; score: number } | null = null;
  for (const sub of subscribers) {
    const nameNorm = normalizeMatchText(sub.full_name);
    if (!nameNorm || nameNorm.length < 3) continue;
    if (descNormalized === nameNorm || descNormalized.includes(nameNorm)) {
      const score = 1000 + nameNorm.length;
      if (!bestNameMatch || score > bestNameMatch.score) {
        bestNameMatch = { sub, score };
      }
      continue;
    }
    const nameTokens = nameNorm.split(' ').filter((t) => t.length >= 3);
    if (nameTokens.length === 0) continue;
    let matchedTokens = 0;
    let matchedChars = 0;
    for (const nt of nameTokens) {
      if (descTokenSet.has(nt)) {
        matchedTokens += 1;
        matchedChars += nt.length;
      }
    }
    // Require either >= 2 matching tokens or full single-word name match (>= 4 chars)
    if (matchedTokens >= 2 || (nameTokens.length === 1 && matchedTokens === 1 && matchedChars >= 4)) {
      const ratio = matchedTokens / nameTokens.length;
      const score = Math.round(ratio * 100) + matchedTokens * 30 + matchedChars;
      if (!bestNameMatch || score > bestNameMatch.score) {
        bestNameMatch = { sub, score };
      }
    }
  }

  if (bestNameMatch) {
    return { subscriber: bestNameMatch.sub, method: 'full_name' };
  }

  return null;
}

// ============================================================================
// AUTHENTICATED PORTAL CALLER RESOLVER (for bridge-status & generate-pairing)
// ============================================================================

async function resolveBridgeCaller(
  req: Request,
  sb: SupabaseClient
): Promise<
  | {
      ok: true;
      tenantId: string;
      canRotatePairing: boolean;
      isSuperAdmin: boolean;
      username: string;
    }
  | { ok: false; status: number; error: string }
> {
  const rawAuth = String(req.headers['authorization'] || req.headers['x-portal-auth-token'] || '').trim();
  const bearerToken = rawAuth.startsWith('Bearer ') ? rawAuth.slice(7).trim() : '';
  const verifiedJwt = bearerToken ? verifyJwtToken(bearerToken) : null;

  const rawHeaderTenant = String(
    req.body?.tenantId || req.body?.tenant_id || req.query?.tenantId || req.headers['x-tenant-id'] || ''
  ).trim();
  let requestedTenant: string | null = null;
  if (rawHeaderTenant) {
    requestedTenant = sanitizeSlug(rawHeaderTenant);
    if (!requestedTenant) {
      return { ok: false, status: 400, error: 'Invalid tenantId / x-tenant-id format.' };
    }
  }

  let callerId = verifiedJwt?.userId
    ? String(verifiedJwt.userId)
    : String(req.headers['x-portal-user-id'] || '').trim();
  let callerUsername = verifiedJwt?.username
    ? String(verifiedJwt.username).trim().toLowerCase()
    : String(req.headers['x-portal-username'] || '').trim().toLowerCase();

  const pickTenantScope = (homeTenant: string, isSuper: boolean) => {
    if (!isSuper) return homeTenant;
    return requestedTenant || homeTenant;
  };

  // 1. Check `tenant_users`
  try {
    let tuRow: any = null;
    if (callerId) {
      const { data } = await sb
        .from('tenant_users')
        .select('id, tenant_id, username, role, is_active')
        .eq('id', callerId)
        .maybeSingle();
      tuRow = data;
    }
    if (!tuRow && callerUsername) {
      const { data } = await sb
        .from('tenant_users')
        .select('id, tenant_id, username, role, is_active')
        .ilike('username', callerUsername)
        .maybeSingle();
      tuRow = data;
    }
    if (tuRow) {
      if (tuRow.is_active === false) {
        return { ok: false, status: 403, error: 'Account disabled.' };
      }
      const role = String(tuRow.role || '').toUpperCase();
      const homeTenant = sanitizeSlug(tuRow.tenant_id) || DEFAULT_TENANT_ID;
      return {
        ok: true,
        tenantId: homeTenant,
        canRotatePairing: role === 'OWNER' || role === 'MANAGER',
        isSuperAdmin: false,
        username: String(tuRow.username),
      };
    }
  } catch {
    // tenant_users may not exist yet
  }

  // 2. Check `portal_users`
  try {
    let puRow: any = null;
    if (callerId) {
      const { data } = await sb
        .from('portal_users')
        .select('id, username, role, tenant_id, account_status')
        .eq('id', callerId)
        .maybeSingle();
      puRow = data;
    }
    if (!puRow && callerUsername) {
      const { data } = await sb
        .from('portal_users')
        .select('id, username, role, tenant_id, account_status')
        .ilike('username', callerUsername)
        .maybeSingle();
      puRow = data;
    }
    if (puRow) {
      if (String(puRow.account_status || 'ACTIVE').toUpperCase() === 'SUSPENDED') {
        return { ok: false, status: 403, error: 'Account suspended.' };
      }
      const role = String(puRow.role || '').toUpperCase();
      const homeTenant = sanitizeSlug(puRow.tenant_id) || DEFAULT_TENANT_ID;
      const uname = String(puRow.username || '').toLowerCase();
      const isSuper =
        role === 'SUPER_ADMIN' ||
        (role === 'ADMIN' && (uname === 'admin' || uname === 'superadmin') && homeTenant === DEFAULT_TENANT_ID);
      return {
        ok: true,
        tenantId: pickTenantScope(homeTenant, isSuper),
        canRotatePairing: isSuper || role === 'ADMIN' || role === 'MANAGER',
        isSuperAdmin: isSuper,
        username: String(puRow.username),
      };
    }
  } catch {
    // ignore
  }

  // 3. Verified signed JWT fallback
  if (verifiedJwt) {
    const role = String(verifiedJwt.role || '').toUpperCase();
    const tRole = String(verifiedJwt.tenantRole || '').toUpperCase();
    const homeTenant = sanitizeSlug(verifiedJwt.tenantId || verifiedJwt.tenant_id) || DEFAULT_TENANT_ID;
    const uname = String(verifiedJwt.username || '').toLowerCase();
    const isSuper =
      role === 'SUPER_ADMIN' ||
      tRole === 'SUPER_ADMIN' ||
      (role === 'ADMIN' && (uname === 'admin' || uname === 'superadmin') && homeTenant === DEFAULT_TENANT_ID);
    return {
      ok: true,
      tenantId: pickTenantScope(homeTenant, isSuper),
      canRotatePairing: isSuper || role === 'ADMIN' || role === 'MANAGER' || tRole === 'OWNER' || tRole === 'MANAGER',
      isSuperAdmin: isSuper,
      username: String(verifiedJwt.username || 'admin'),
    };
  }

  // 4. Header / active-tenant fallback (JWT -> x-tenant-id -> default 'youth-net')
  const claimedRole = String(req.headers['x-portal-role'] || '').trim().toUpperCase();
  const blockedLowPrivRoles = new Set(['CLIENT', 'SUBSCRIBER', 'AGENT', 'BILLING_AGENT', 'FIELD_TECH']);
  return {
    ok: true,
    tenantId: requestedTenant || DEFAULT_TENANT_ID,
    canRotatePairing: !claimedRole || !blockedLowPrivRoles.has(claimedRole),
    isSuperAdmin: claimedRole === 'SUPER_ADMIN',
    username: callerUsername || 'admin',
  };
}

export function isMissingBridgeTableError(err: any): boolean {
  const code = String(err?.code || '').trim().toUpperCase();
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === '42P01' ||
    msg.includes('relation "public.olt_bridges" does not exist') ||
    msg.includes('relation "olt_bridges" does not exist')
  );
}

function buildSupabaseErrorPayload(err: any, fallbackMessage: string) {
  return {
    ok: false,
    success: false,
    error: String(err?.message || fallbackMessage),
    code: err?.code ? String(err.code) : null,
    details: err?.details ? String(err.details) : null,
    hint: err?.hint ? String(err.hint) : null,
  };
}

async function loadTenantSubscribersForMatching(
  sb: SupabaseClient,
  tenantId: string
): Promise<BridgeSubscriberCandidate[]> {
  const candidates: BridgeSubscriberCandidate[] = [];
  const seenKeys = new Set<string>();

  const pushCandidate = (
    table: 'portal_users' | 'subscribers',
    row: Record<string, any>
  ) => {
    const id = String(row.id || '').trim();
    if (!id) return;
    const roleUpper = String(row.role || 'CLIENT').toUpperCase();
    // Skip internal admin/staff rows when matching subscriber ONUs
    if (table === 'portal_users' && roleUpper !== 'CLIENT' && roleUpper !== 'SUBSCRIBER') {
      return;
    }
    const rowTenant = row.tenant_id ? sanitizeSlug(row.tenant_id) : null;
    if (rowTenant ? rowTenant !== tenantId : tenantId !== DEFAULT_TENANT_ID) {
      return;
    }
    const uname = String(row.pppoe_username || row.username || '').trim();
    const fullName = String(row.full_name || row.name || '').trim();
    const phone = String(row.phone || row.phone_whatsapp || row.whatsapp_phone || '').trim();
    const key = `${table}:${id}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    candidates.push({
      id,
      table,
      pppoe_username: uname,
      full_name: fullName,
      phone,
      phone_last10: extractLast10Digits(phone),
    });
  };

  // 1. Query `portal_users` (primary subscriber directory in this portal)
  try {
    let res = await sb
      .from('portal_users')
      .select('id, username, full_name, phone, role, tenant_id')
      .eq('tenant_id', tenantId);
    if (res.error && String(res.error.code || '') === '42703') {
      res = await sb.from('portal_users').select('id, username, full_name, phone, role');
    }
    if (!res.error && Array.isArray(res.data)) {
      for (const row of res.data) pushCandidate('portal_users', row);
    }
    // Include legacy null-tenant rows strictly for default tenant
    if (tenantId === DEFAULT_TENANT_ID) {
      const legacyRes = await sb
        .from('portal_users')
        .select('id, username, full_name, phone, role, tenant_id')
        .is('tenant_id', null);
      if (!legacyRes.error && Array.isArray(legacyRes.data)) {
        for (const row of legacyRes.data) pushCandidate('portal_users', row);
      }
    }
  } catch {
    // ignore
  }

  // 2. Also query `subscribers` if that table exists in the deployment
  try {
    let subRes = await sb
      .from('subscribers')
      .select('id, pppoe_username, username, full_name, name, phone, phone_whatsapp, tenant_id')
      .eq('tenant_id', tenantId);
    if (subRes.error && String(subRes.error.code || '') === '42703') {
      subRes = await sb
        .from('subscribers')
        .select('id, pppoe_username, full_name, phone');
    }
    if (!subRes.error && Array.isArray(subRes.data)) {
      for (const row of subRes.data) pushCandidate('subscribers', row);
    }
  } catch {
    // table may not exist
  }

  return candidates;
}

// ============================================================================
// ROUTE REGISTRATION
// ============================================================================

export function registerOltBridgeApi(app: Express, sb: SupabaseClient): void {
  // 1. Friendly GET status probe for Windows Bridge Connectivity Check
  app.get('/api/olt/bridge-sync', (_req: Request, res: Response) => {
    return res.json({
      ok: true,
      message: 'YouthNet OLT Bridge Receiver Ready',
    });
  });

  // 2. Cloud Receiver: POST /api/olt/bridge-sync
  app.post('/api/olt/bridge-sync', async (req: Request, res: Response) => {
    try {
      const rawCode = String(
        req.headers['x-pairing-code'] || req.body?.pairingCode || req.body?.pairing_code || ''
      ).trim();
      const pairingCode = sanitizePairingCode(rawCode);
      if (!pairingCode) {
        return res.status(401).json({
          ok: false,
          error: 'Unauthorized: Missing or malformed x-pairing-code.',
        });
      }

      // Resolve authoritative tenant_id from `olt_bridges` using pairing code
      const { data: bridgeRow, error: bridgeErr } = await sb
        .from('olt_bridges')
        .select('*')
        .eq('pairing_code', pairingCode)
        .maybeSingle();

      if (bridgeErr) {
        if (isMissingBridgeTableError(bridgeErr)) {
          return res.status(503).json({
            ...buildSupabaseErrorPayload(
              bridgeErr,
              'Table public.olt_bridges does not exist yet. Run the OLT Bridge SQL migration in Supabase.'
            ),
            schemaMissing: true,
          });
        }
        return res.status(500).json(buildSupabaseErrorPayload(bridgeErr, 'Database lookup failed.'));
      }

      if (
        !bridgeRow ||
        !timingSafeStringEqual(String(bridgeRow.pairing_code || '').toUpperCase(), pairingCode)
      ) {
        return res.status(401).json({
          ok: false,
          success: false,
          error: 'Unauthorized: Invalid pairing code.',
        });
      }

      const tenantId = sanitizeSlug(bridgeRow.tenant_id) || DEFAULT_TENANT_ID;
      const nowIso = new Date().toISOString();

      // Update core bridge heartbeat (strictly core columns first so optional columns never block sync)
      await sb
        .from('olt_bridges')
        .update({
          status: 'ONLINE',
          last_seen_at: nowIso,
        })
        .eq('id', bridgeRow.id);

      // Best-effort update for optional agent metadata columns if present in schema
      if (req.body?.hostname || req.body?.agentVersion) {
        const optionalMeta: Record<string, any> = { updated_at: nowIso };
        if (req.body?.hostname) optionalMeta.agent_hostname = String(req.body.hostname).trim().slice(0, 120);
        if (req.body?.agentVersion) optionalMeta.agent_version = String(req.body.agentVersion).trim().slice(0, 40);
        try {
          await sb.from('olt_bridges').update(optionalMeta).eq('id', bridgeRow.id);
        } catch {
          // ignore if optional columns are absent
        }
      }

      const incomingOlts = Array.isArray(req.body?.olts)
        ? req.body.olts.slice(0, MAX_OLTS_PER_SYNC)
        : [];

      // Load all subscribers for this tenant for Smart Description Auto-Matching
      const subscribers = await loadTenantSubscribersForMatching(sb, tenantId);

      let totalOnus = 0;
      let matchedUsers = 0;
      let oltsSynced = 0;
      const matchedSubscriberIds = new Set<string>();
      const subscriberUpdates = new Map<
        string,
        {
          table: 'portal_users' | 'subscribers';
          id: string;
          onu_rx_power: number | null;
          onu_status: 'ONLINE' | 'OFFLINE_LOS';
          onu_mac: string | null;
          onu_olt_port: string;
        }
      >();

      for (let i = 0; i < incomingOlts.length; i++) {
        const rawOlt = incomingOlts[i];
        if (!rawOlt || typeof rawOlt !== 'object') continue;

        const oltName = String(rawOlt.name || rawOlt.oltName || `OLT ${i + 1}`).trim().slice(0, 100);
        const ipAddress = rawOlt.ip || rawOlt.ip_address || rawOlt.host
          ? String(rawOlt.ip || rawOlt.ip_address || rawOlt.host).trim().slice(0, 64)
          : null;
        const oltKey =
          sanitizeSlug(rawOlt.olt_key || rawOlt.id || ipAddress || oltName) || `olt-${i + 1}`;
        const reachable = rawOlt.reachable !== false;
        const rawOnus = Array.isArray(rawOlt.onus) ? rawOlt.onus.slice(0, MAX_ONUS_PER_OLT) : [];

        let computedOnline = 0;
        let computedOffline = 0;
        const normalizedOnus: Array<{
          pon_port: string;
          onu_id: string;
          mac_or_serial: string | null;
          description: string;
          status: 'ONLINE' | 'OFFLINE_LOS';
          rx_power_dbm: number | null;
          distance_meters: number | null;
          match: OnuMatchResult | null;
        }> = rawOnus
          .filter((o: any) => o && typeof o === 'object')
          .map((o: any, idx: number) => {
            const ponPort = String(o.pon_port || o.ponPort || o.pon || 'PON 1').trim().slice(0, 40);
            const onuId = String(o.onu_id ?? o.onuId ?? o.onuIndex ?? idx + 1).trim().slice(0, 32);
            const macOrSerial = o.mac_or_serial || o.mac || o.serial || o.macAddress
              ? String(o.mac_or_serial || o.mac || o.serial || o.macAddress).trim().slice(0, 64)
              : null;
            const description = o.description || o.desc || o.name
              ? String(o.description || o.desc || o.name).trim().slice(0, 160)
              : '';
            const rawRx = o.rx_power_dbm ?? o.rxPowerDbm ?? o.rxPower ?? o.rx_dbm;
            const rxNum =
              rawRx !== undefined && rawRx !== null && rawRx !== '' && Number.isFinite(Number(rawRx))
                ? Math.max(-60, Math.min(20, Number(Number(rawRx).toFixed(2))))
                : null;
            const rawDist = o.distance_meters ?? o.distanceMeters ?? o.distance;
            const distNum =
              rawDist !== undefined && rawDist !== null && rawDist !== '' && Number.isFinite(Number(rawDist))
                ? Math.max(0, Math.min(100000, Math.round(Number(rawDist))))
                : null;
            const status = normalizeOnuStatus(o.status, rxNum);
            if (status === 'ONLINE') computedOnline += 1;
            else computedOffline += 1;

            const match = description ? matchOnuDescriptionToSubscriber(description, subscribers) : null;
            return {
              pon_port: ponPort,
              onu_id: onuId,
              mac_or_serial: macOrSerial,
              description,
              status,
              rx_power_dbm: rxNum,
              distance_meters: distNum,
              match,
            };
          });

        const totalForOlt = Number.isFinite(Number(rawOlt.total_onus))
          ? Math.max(normalizedOnus.length, Math.round(Number(rawOlt.total_onus)))
          : normalizedOnus.length;
        const onlineForOlt =
          normalizedOnus.length > 0
            ? computedOnline
            : Number.isFinite(Number(rawOlt.online_onus))
            ? Math.max(0, Math.round(Number(rawOlt.online_onus)))
            : 0;
        const offlineForOlt =
          normalizedOnus.length > 0
            ? computedOffline
            : Number.isFinite(Number(rawOlt.offline_onus))
            ? Math.max(0, Math.round(Number(rawOlt.offline_onus)))
            : Math.max(0, totalForOlt - onlineForOlt);

        const { data: upsertedOlt, error: oltErr } = await sb
          .from('olts')
          .upsert(
            {
              tenant_id: tenantId,
              olt_key: oltKey,
              name: oltName,
              ip_address: ipAddress,
              vendor: String(rawOlt.vendor || 'V-SOL').trim().slice(0, 48),
              model: String(rawOlt.model || 'V1600D').trim().slice(0, 64),
              reachable,
              total_onus: totalForOlt,
              online_onus: onlineForOlt,
              offline_onus: offlineForOlt,
              last_synced_at: nowIso,
            },
            { onConflict: 'tenant_id,olt_key' }
          )
          .select('id, name')
          .single();

        if (oltErr || !upsertedOlt) {
          console.warn(`[OLT-Bridge] Failed to upsert OLT "${oltName}":`, oltErr?.message);
          continue;
        }
        oltsSynced += 1;

        if (normalizedOnus.length > 0) {
          const onuPayload = normalizedOnus.map((onu) => {
            if (onu.match) {
              const sub = onu.match.subscriber;
              matchedSubscriberIds.add(`${sub.table}:${sub.id}`);
              subscriberUpdates.set(`${sub.table}:${sub.id}`, {
                table: sub.table,
                id: sub.id,
                onu_rx_power: onu.rx_power_dbm,
                onu_status: onu.status,
                onu_mac: onu.mac_or_serial,
                onu_olt_port: formatOltPortLabel(oltName, onu.pon_port, onu.onu_id),
              });
            }
            return {
              tenant_id: tenantId,
              olt_id: upsertedOlt.id,
              olt_name: oltName,
              pon_port: onu.pon_port,
              onu_id: onu.onu_id,
              mac_or_serial: onu.mac_or_serial,
              description: onu.description || null,
              status: onu.status,
              rx_power_dbm: onu.rx_power_dbm,
              distance_meters: onu.distance_meters,
              matched_subscriber_id: onu.match ? onu.match.subscriber.id : null,
              matched_username: onu.match
                ? onu.match.subscriber.pppoe_username || onu.match.subscriber.full_name || null
                : null,
              match_method: onu.match ? onu.match.method : null,
              updated_at: nowIso,
            };
          });

          // Batch upsert ONUs in chunks of 250
          for (let c = 0; c < onuPayload.length; c += 250) {
            const chunk = onuPayload.slice(c, c + 250);
            const { error: onuErr } = await sb
              .from('olt_onus')
              .upsert(chunk, { onConflict: 'olt_id,pon_port,onu_id' });
            if (onuErr) {
              console.warn(`[OLT-Bridge] ONU upsert chunk error on "${oltName}":`, onuErr.message);
            }
          }
          totalOnus += normalizedOnus.length;
        }
      }

      // Persist live optical fields onto matched subscriber records (gracefully ignoring unmigrated columns)
      matchedUsers = matchedSubscriberIds.size;
      const updateEntries = Array.from(subscriberUpdates.values());
      for (const upd of updateEntries) {
        try {
          await sb
            .from(upd.table)
            .update({
              onu_rx_power: upd.onu_rx_power,
              onu_status: upd.onu_status,
              onu_mac: upd.onu_mac,
              onu_olt_port: upd.onu_olt_port,
              onu_updated_at: nowIso,
            })
            .eq('id', upd.id);
        } catch {
          // ignore if optional optical columns haven't been migrated yet
        }
      }

      return res.json({
        ok: true,
        success: true,
        tenantId,
        oltsSynced,
        matchedUsers,
        totalOnus,
        syncedAt: nowIso,
      });
    } catch (err: any) {
      return res.status(500).json(buildSupabaseErrorPayload(err, 'Failed to process OLT bridge sync payload.'));
    }
  });

  // 3. Tenant Bridge Status & Live OLT / ONU Telemetry: GET /api/olt/bridge-status
  app.get('/api/olt/bridge-status', async (req: Request, res: Response) => {
    try {
      const caller = await resolveBridgeCaller(req, sb);
      if (!caller.ok) {
        return res.status(caller.status).json({ ok: false, success: false, error: caller.error });
      }
      const tenantId = caller.tenantId || DEFAULT_TENANT_ID;

      const { data: bridgeRows, error: bridgeErr } = await sb
        .from('olt_bridges')
        .select('*')
        .eq('tenant_id', tenantId)
        .limit(1);

      if (bridgeErr) {
        if (isMissingBridgeTableError(bridgeErr)) {
          return res.json({
            ok: true,
            success: true,
            schemaMissing: true,
            tenantId,
            pairingCode: null,
            canRotatePairing: caller.canRotatePairing,
            bridge: null,
            olts: [],
            onus: [],
            stats: { totalOlts: 0, totalOnus: 0, onlineOnus: 0, offlineOnus: 0, matchedUsers: 0 },
          });
        }
        return res.status(500).json(buildSupabaseErrorPayload(bridgeErr, 'Failed to load OLT bridge status.'));
      }

      const bridgeRow = Array.isArray(bridgeRows) && bridgeRows.length > 0 ? bridgeRows[0] : null;

      const [oltsRes, onusRes] = await Promise.all([
        sb
          .from('olts')
          .select('*')
          .eq('tenant_id', tenantId)
          .order('name', { ascending: true }),
        sb
          .from('olt_onus')
          .select('*')
          .eq('tenant_id', tenantId)
          .order('updated_at', { ascending: false })
          .limit(2000),
      ]);

      const oltsList = !oltsRes.error && Array.isArray(oltsRes.data) ? oltsRes.data : [];
      const onusList = !onusRes.error && Array.isArray(onusRes.data) ? onusRes.data : [];

      // Mark bridge STALE visually if last_seen_at is older than 5 minutes
      let computedBridge = bridgeRow;
      if (bridgeRow && bridgeRow.last_seen_at) {
        const ageMs = Date.now() - Date.parse(bridgeRow.last_seen_at);
        if (Number.isFinite(ageMs) && ageMs > 5 * 60 * 1000 && bridgeRow.status === 'ONLINE') {
          computedBridge = { ...bridgeRow, status: 'STALE' };
        }
      }

      const onlineOnus = onusList.filter((o: any) => String(o.status || '').toUpperCase() === 'ONLINE').length;
      const offlineOnus = onusList.length - onlineOnus;
      const matchedUsers = onusList.filter((o: any) => Boolean(o.matched_subscriber_id)).length;

      return res.json({
        ok: true,
        success: true,
        tenantId,
        pairingCode: computedBridge?.pairing_code || null,
        canRotatePairing: caller.canRotatePairing,
        bridge: computedBridge || null,
        olts: oltsList,
        onus: onusList,
        stats: {
          totalOlts: oltsList.length,
          totalOnus: onusList.length,
          onlineOnus,
          offlineOnus,
          matchedUsers,
        },
      });
    } catch (err: any) {
      return res.status(500).json(buildSupabaseErrorPayload(err, 'Failed to load OLT bridge status.'));
    }
  });

  // 4. Generate / Rotate Tenant 6-Digit Pairing Code: POST /api/olt/generate-pairing
  app.post('/api/olt/generate-pairing', async (req: Request, res: Response) => {
    try {
      const caller = await resolveBridgeCaller(req, sb);
      if (!caller.ok) {
        return res.status(caller.status).json({ ok: false, success: false, error: caller.error });
      }
      if (!caller.canRotatePairing) {
        return res.status(403).json({
          ok: false,
          success: false,
          error: 'Forbidden: Only ISP Owner, Manager, or Super Admin can generate or rotate the OLT Bridge pairing code.',
        });
      }

      const tenantId = caller.tenantId || DEFAULT_TENANT_ID;
      let prefix = 'YNS';
      try {
        const { data: tenantRow } = await sb
          .from('tenants')
          .select('id, company_name')
          .eq('id', tenantId)
          .maybeSingle();
        prefix = buildTenantPairingPrefix(tenantRow?.company_name, tenantId);
      } catch {
        prefix = buildTenantPairingPrefix(null, tenantId);
      }

      // First check if a bridge row already exists for this tenant_id
      const { data: existingRows, error: lookupErr } = await sb
        .from('olt_bridges')
        .select('*')
        .eq('tenant_id', tenantId)
        .limit(1);

      if (lookupErr) {
        if (isMissingBridgeTableError(lookupErr)) {
          return res.status(503).json({
            ...buildSupabaseErrorPayload(
              lookupErr,
              'Table public.olt_bridges does not exist yet. Run the OLT Bridge SQL migration in Supabase.'
            ),
            schemaMissing: true,
          });
        }
        return res.status(500).json(buildSupabaseErrorPayload(lookupErr, 'Failed to query olt_bridges.'));
      }

      const existingBridge = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : null;

      let savedBridge: any = null;
      let lastErr: any = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        const pairingCode = generateBridgePairingCode(prefix);
        const query = existingBridge
          ? sb
              .from('olt_bridges')
              .update({
                pairing_code: pairingCode,
                status: 'PENDING',
              })
              .eq('id', existingBridge.id)
              .select('*')
              .single()
          : sb
              .from('olt_bridges')
              .insert({
                tenant_id: tenantId,
                pairing_code: pairingCode,
                status: 'PENDING',
              })
              .select('*')
              .single();

        const { data, error } = await query;

        if (!error && data) {
          savedBridge = data;
          break;
        }
        lastErr = error;
        if (String(error?.code || '') !== '23505') break; // only retry on pairing_code collision
      }

      if (!savedBridge) {
        if (isMissingBridgeTableError(lastErr)) {
          return res.status(503).json({
            ...buildSupabaseErrorPayload(
              lastErr,
              'Table public.olt_bridges does not exist yet. Run the OLT Bridge SQL migration in Supabase.'
            ),
            schemaMissing: true,
          });
        }
        return res.status(500).json(buildSupabaseErrorPayload(lastErr, 'Failed to generate pairing code.'));
      }

      return res.json({
        ok: true,
        success: true,
        tenantId,
        pairingCode: savedBridge.pairing_code,
        bridge: savedBridge,
      });
    } catch (err: any) {
      return res.status(500).json(buildSupabaseErrorPayload(err, 'Failed to generate pairing code.'));
    }
  });
}
