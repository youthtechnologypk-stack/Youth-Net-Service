import { formatWhatsAppDigits, isValidWhatsAppPhone } from './whatsappRouting';

export type OutageTemplateKey =
  | 'fiber_cut'
  | 'scheduled_maintenance'
  | 'service_restored';

export interface OutageTemplateDefinition {
  key: OutageTemplateKey;
  label: string;
  shortLabel: string;
  text: string;
}

export const DEFAULT_OUTAGE_PREFIX_CHIPS: readonly string[] = [
  'eg',
  'fh',
  'bz',
  'dg',
  'lal',
];

export const DEFAULT_OUTAGE_AREA_SUGGESTIONS: readonly string[] = [
  'Baza Mohallah',
  'Hatha Al Farooq',
  'Digi Mohallah',
  'Lalkurti Basti',
];

export const OUTAGE_TEMPLATES: readonly OutageTemplateDefinition[] = [
  {
    key: 'fiber_cut',
    label: 'Fiber Cut / Outage',
    shortLabel: 'Fiber Cut / Outage',
    text: 'Dear Customer, there is currently a fiber cut / outage affecting {area_or_group}. Our technical team is working to restore service as soon as possible. Estimated restoration: {ETA}. Thank you for your patience. — Youth Net Service',
  },
  {
    key: 'scheduled_maintenance',
    label: 'Scheduled Maintenance',
    shortLabel: 'Scheduled Maintenance',
    text: 'Dear Customer, scheduled maintenance work will take place in {area_or_group} from {start_time} to {end_time}. Internet service may be temporarily interrupted. — Youth Net Service',
  },
  {
    key: 'service_restored',
    label: 'Service Restored',
    shortLabel: 'Service Restored',
    text: 'Dear Customer, the issue in {area_or_group} has been resolved and services are now restored. Please restart your router if needed. — Youth Net Service',
  },
];

export interface OutageTargetUserLike {
  id?: string | null;
  username?: string | null;
  full_name?: string | null;
  phone?: string | null;
  role?: string | null;
  status?: string | null;
  is_deleted?: boolean | null;
  deleted_at?: string | null;
  area?: string | null;
  assigned_area?: string | null;
  assignedArea?: string | null;
  area_node?: string | null;
  areaNode?: string | null;
  sector?: string | null;
  billing_group_id?: string | null;
  dealer_id?: string | null;
  sub_dealer_id?: string | null;
}

export interface OutageRecipient {
  id: string | null;
  username: string;
  fullName: string;
  rawPhone: string;
  normalizedPhone: string;
  area: string;
  billingGroupId: string | null;
  dealerId: string | null;
  subDealerId: string | null;
  mergedAccountCount: number;
}

export interface OutageAudienceResolution {
  totalClients: number;
  recipients: OutageRecipient[];
  uniquePhones: number;
  skippedCount: number;
  skippedMissingPhone: number;
  duplicateCount: number;
  targetLabel: string;
}

const EXCLUDED_NON_CLIENT_ROLES = new Set([
  'ADMIN',
  'SUPER_ADMIN',
  'OWNER',
  'MANAGER',
  'STAFF',
  'DEALER',
  'SUB_DEALER',
  'TECHNICIAN',
  'AGENT',
  'RECOVERY_AGENT',
  'ACCOUNTANT',
  'SUPPORT',
  'NOC',
]);

const INACTIVE_STATUSES = new Set([
  'DELETED',
  'ARCHIVED',
  'TERMINATED',
  'CANCELLED',
  'DISABLED',
  'SUSPENDED',
  'INACTIVE',
  'EXPIRED',
]);

export function normalizeOutagePhone(phone?: string | null): string | null {
  const raw = String(phone || '').trim();
  if (!raw) return null;
  if (!isValidWhatsAppPhone(raw)) return null;
  const digits = formatWhatsAppDigits(raw);
  if (!digits || digits.length < 10 || digits.length > 15) return null;
  // Reject repeated-digit placeholder numbers like 0000000000 or 923000000000 / 923111111111
  if (/^(\d)\1+$/.test(digits) || /^923(\d)\1{8}$/.test(digits)) return null;
  return digits;
}

export function normalizeUsernameForPrefix(username?: string | null): string {
  return String(username || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
}

export function normalizePrefixToken(prefix?: string | null): string {
  return String(prefix || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
}

export function getUserAreaLabel(user: OutageTargetUserLike): string {
  return String(
    user.area ||
      user.assigned_area ||
      user.assignedArea ||
      user.area_node ||
      user.areaNode ||
      user.sector ||
      ''
  ).trim();
}

export function isClientAccountForOutage(user: OutageTargetUserLike): boolean {
  if (!user) return false;
  if (user.is_deleted === true || Boolean(user.deleted_at)) return false;
  const statusUpper = String(user.status || '').trim().toUpperCase();
  if (statusUpper === 'DELETED' || statusUpper === 'ARCHIVED') return false;
  const roleUpper = String(user.role || 'CLIENT').trim().toUpperCase();
  if (EXCLUDED_NON_CLIENT_ROLES.has(roleUpper)) return false;
  return true;
}

export function isActiveClientStatus(user: OutageTargetUserLike): boolean {
  const statusUpper = String(user.status || '').trim().toUpperCase();
  if (!statusUpper) return true;
  return !INACTIVE_STATUSES.has(statusUpper);
}

export function parsePrefixInput(raw: string): string[] {
  const tokens = String(raw || '')
    .split(/[\s,;]+/)
    .map((t) => normalizePrefixToken(t))
    .filter(Boolean);
  return Array.from(new Set(tokens));
}

export function buildTargetLabel(params: {
  allActiveClients?: boolean;
  areas?: string[];
  prefixes?: string[];
}): string {
  if (params.allActiveClients) {
    return 'All Active Clients';
  }
  const cleanAreas = (params.areas || []).map((a) => String(a || '').trim()).filter(Boolean);
  const cleanPrefixes = (params.prefixes || []).map((p) => normalizePrefixToken(p)).filter(Boolean);
  const parts: string[] = [];
  if (cleanAreas.length > 0) {
    parts.push(`Area: ${cleanAreas.join(', ')}`);
  }
  if (cleanPrefixes.length > 0) {
    parts.push(`Prefix: ${cleanPrefixes.join(', ')}`);
  }
  return parts.length > 0 ? parts.join(' | ') : 'Selected Area';
}

export function resolveOutageRecipients(params: {
  users: OutageTargetUserLike[];
  areas?: string[];
  prefixes?: string[];
  allActiveClients?: boolean;
}): OutageAudienceResolution {
  const allActive = Boolean(params.allActiveClients);
  const areaList = Array.from(
    new Set((params.areas || []).map((a) => String(a || '').trim()).filter(Boolean))
  );
  const areaSetLower = new Set(areaList.map((a) => a.toLowerCase()));
  const prefixList = Array.from(
    new Set((params.prefixes || []).map((p) => normalizePrefixToken(p)).filter(Boolean))
  );

  const hasFilters = areaSetLower.size > 0 || prefixList.length > 0;
  const targetLabel = buildTargetLabel({
    allActiveClients: allActive,
    areas: areaList,
    prefixes: prefixList,
  });

  if (!allActive && !hasFilters) {
    return {
      totalClients: 0,
      recipients: [],
      uniquePhones: 0,
      skippedCount: 0,
      skippedMissingPhone: 0,
      duplicateCount: 0,
      targetLabel,
    };
  }

  const matchedUsers = (params.users || []).filter((user) => {
    if (!isClientAccountForOutage(user)) return false;
    if (allActive) {
      return isActiveClientStatus(user);
    }

    const userAreaLower = getUserAreaLabel(user).toLowerCase();
    const userNameNorm = normalizeUsernameForPrefix(user.username);

    const matchesArea = areaSetLower.size > 0 && Boolean(userAreaLower) && areaSetLower.has(userAreaLower);
    const matchesPrefix =
      prefixList.length > 0 &&
      Boolean(userNameNorm) &&
      prefixList.some((p) => userNameNorm.startsWith(p));

    // When both Area and Prefix are specified, combine as union so mixing e.g.
    // "Baza Mohallah" + "eg" targets both groups instead of returning 0 matches.
    return matchesArea || matchesPrefix;
  });

  const seenPhones = new Map<string, OutageRecipient>();
  const seenBillingGroups = new Map<string, OutageRecipient>();
  const recipients: OutageRecipient[] = [];
  let skippedMissingPhone = 0;
  let duplicateCount = 0;

  for (const user of matchedUsers) {
    const billingGroupId = String(user.billing_group_id || '').trim() || null;
    if (billingGroupId && seenBillingGroups.has(billingGroupId)) {
      const existing = seenBillingGroups.get(billingGroupId)!;
      existing.mergedAccountCount += 1;
      duplicateCount += 1;
      continue;
    }

    const normalizedPhone = normalizeOutagePhone(user.phone);
    if (!normalizedPhone) {
      skippedMissingPhone += 1;
      continue;
    }

    if (seenPhones.has(normalizedPhone)) {
      const existing = seenPhones.get(normalizedPhone)!;
      existing.mergedAccountCount += 1;
      duplicateCount += 1;
      if (billingGroupId && !seenBillingGroups.has(billingGroupId)) {
        seenBillingGroups.set(billingGroupId, existing);
      }
      continue;
    }

    const recipient: OutageRecipient = {
      id: user.id ? String(user.id) : null,
      username: normalizeUsernameForPrefix(user.username),
      fullName: String(user.full_name || user.username || 'Subscriber').trim(),
      rawPhone: String(user.phone || '').trim(),
      normalizedPhone,
      area: getUserAreaLabel(user),
      billingGroupId,
      dealerId: user.dealer_id ? String(user.dealer_id) : null,
      subDealerId: user.sub_dealer_id ? String(user.sub_dealer_id) : null,
      mergedAccountCount: 1,
    };

    seenPhones.set(normalizedPhone, recipient);
    if (billingGroupId) {
      seenBillingGroups.set(billingGroupId, recipient);
    }
    recipients.push(recipient);
  }

  return {
    totalClients: matchedUsers.length,
    recipients,
    uniquePhones: recipients.length,
    skippedCount: skippedMissingPhone,
    skippedMissingPhone,
    duplicateCount,
    targetLabel,
  };
}

export function renderOutageTemplate(
  templateText: string,
  vars: {
    areaOrGroup?: string | null;
    eta?: string | null;
    startTime?: string | null;
    endTime?: string | null;
  }
): string {
  const areaVal = String(vars.areaOrGroup || '').trim() || 'your area';
  const etaVal = String(vars.eta || '').trim() || '2 hours';
  const startVal = String(vars.startTime || '').trim() || '12:00 AM';
  const endVal = String(vars.endTime || '').trim() || '03:00 AM';

  return String(templateText || '')
    .replace(/\{area_or_group\}/gi, areaVal)
    .replace(/\{eta\}/gi, etaVal)
    .replace(/\{start_time\}/gi, startVal)
    .replace(/\{end_time\}/gi, endVal);
}

/**
 * Randomized delay between 2000ms and 4000ms inclusive for safe sequential WhatsApp delivery.
 */
export function computeRandomBroadcastDelayMs(rng: () => number = Math.random): number {
  const min = 2000;
  const max = 4000;
  const r = Math.min(0.999999, Math.max(0, rng()));
  return min + Math.floor(r * (max - min + 1));
}

/**
 * Average 3 seconds per remaining message (midpoint of 2-4s randomized queue delay).
 */
export function estimateRemainingSeconds(remainingCount: number): number {
  const count = Math.max(0, Math.floor(Number(remainingCount) || 0));
  return count * 3;
}

export function formatRemainingDuration(seconds: number): string {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total <= 0) return '0s';
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function mergeAvailableAreas(
  networkAreas: Array<{ area_name?: string | null; name?: string | null }>,
  users: OutageTargetUserLike[]
): string[] {
  const map = new Map<string, string>();
  const add = (raw?: string | null) => {
    const clean = String(raw || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!map.has(key)) map.set(key, clean);
  };
  for (const suggested of DEFAULT_OUTAGE_AREA_SUGGESTIONS) {
    add(suggested);
  }
  for (const node of networkAreas || []) {
    add(node.area_name || node.name);
  }
  for (const user of users || []) {
    if (!isClientAccountForOutage(user)) continue;
    add(getUserAreaLabel(user));
  }
  return Array.from(map.values()).sort((a, b) => a.localeCompare(b));
}
