import type { SupabaseClient } from '@supabase/supabase-js';
import type { MaterialLogRow } from './materialCharges';

export interface ConsolidatedInvoiceItemDraft {
  invoice_id?: string;
  subscriber_id?: string | null;
  subscriber_username?: string | null;
  account_label?: string | null;
  item_type: 'monthly_package' | 'material_charge';
  description: string;
  amount: number;
  quantity?: number;
  unit_price?: number;
  source_table?: 'field_material_logs' | 'subscriber_inventory_logs' | 'manual' | string | null;
  source_id?: string | null;
}

export interface WhatsAppConsolidatedLineItem {
  itemType: 'monthly_package' | 'material_charge' | string;
  accountLabel?: string | null;
  username?: string | null;
  description?: string | null;
  amount: number;
}

export interface FieldMaterialBillingRow {
  id?: string | null;
  subscriber_id?: string | null;
  portal_user_id?: string | null;
  subscriber_username?: string | null;
  material_category?: string | null;
  item_name?: string | null;
  quantity?: number | string | null;
  unit?: string | null;
  unit_cost?: number | string | null;
  amount?: number | string | null;
  total_cost?: number | string | null;
  charge_amount?: number | string | null;
  remarks?: string | null;
  status?: string | null;
  billing_status?: string | null;
  is_billed?: boolean | null;
  added_to_invoice?: boolean | null;
  invoice_id?: string | null;
  billed_to_invoice_id?: string | null;
  invoice_no?: string | null;
  created_at?: string | null;
}

export interface GroupMaterialBundle {
  fieldMaterialLogs: FieldMaterialBillingRow[];
  fieldMaterialIds: string[];
  inventoryLogs: MaterialLogRow[];
  inventoryLogIds: string[];
  lineItems: ConsolidatedInvoiceItemDraft[];
  totalMaterialAmount: number;
  summaryLabel: string;
}

/**
 * Returns the canonical billing group key for an account:
 * uses `billing_group_id` when present, otherwise falls back to the single account's id/username.
 */
export function resolveBillingGroupKey(account?: Record<string, any> | null): string {
  const grp = String(account?.billing_group_id || '').trim();
  if (grp) return grp;
  const id = String(account?.id || '').trim();
  if (id) return `single:${id}`;
  const uname = String(account?.username || '').trim().toLowerCase();
  return uname ? `single:${uname}` : '';
}

export function resolveAccountLabel(account?: Record<string, any> | null): string {
  const raw = String(account?.account_label || account?.label || '').trim();
  return raw;
}

/**
 * Groups an array of `portal_users` accounts by `billing_group_id` (falling back to single account id if null).
 */
export function groupAccountsByBillingGroup<T extends Record<string, any>>(
  accounts: T[]
): Array<{ groupKey: string; billingGroupId: string | null; members: T[] }> {
  const map = new Map<string, { groupKey: string; billingGroupId: string | null; members: T[] }>();
  for (const acc of accounts || []) {
    if (!acc) continue;
    const grpIdRaw = String(acc.billing_group_id || '').trim() || null;
    const key = resolveBillingGroupKey(acc);
    if (!key) continue;
    const existing = map.get(key);
    if (existing) {
      existing.members.push(acc);
    } else {
      map.set(key, {
        groupKey: key,
        billingGroupId: grpIdRaw,
        members: [acc],
      });
    }
  }
  return Array.from(map.values());
}

/**
 * Computes the billable PKR amount for a `field_material_logs` row.
 * Supports explicit `amount` / `total_cost` / `charge_amount`, or `quantity * unit_cost`.
 */
export function computeFieldMaterialRowCharge(row: FieldMaterialBillingRow): number {
  const explicit = Number(row?.amount ?? row?.total_cost ?? row?.charge_amount ?? 0);
  if (Number.isFinite(explicit) && explicit > 0) {
    return Math.round(explicit * 100) / 100;
  }
  const qty = Number(row?.quantity ?? 0);
  const unitCost = Number(row?.unit_cost ?? 0);
  if (Number.isFinite(qty) && Number.isFinite(unitCost) && qty > 0 && unitCost > 0) {
    return Math.round(qty * unitCost * 100) / 100;
  }
  return 0;
}

export function isUnbilledFieldMaterialLog(row: FieldMaterialBillingRow): boolean {
  if (!row) return false;
  if (computeFieldMaterialRowCharge(row) <= 0) return false;
  if (row.is_billed === true || row.added_to_invoice === true) return false;
  const st = String(row.status || row.billing_status || '').trim().toUpperCase();
  if (st === 'BILLED' || st === 'INVOICED' || st === 'PAID' || st === 'CANCELLED') return false;
  const linkedInv = String(
    row.invoice_id || row.billed_to_invoice_id || row.invoice_no || ''
  ).trim();
  if (linkedInv) return false;
  // Must be associated with a subscriber account to be billed to a customer invoice
  const hasSubscriber =
    String(row.subscriber_username || '').trim() !== '' ||
    String(row.subscriber_id || '').trim() !== '' ||
    String(row.portal_user_id || '').trim() !== '';
  return hasSubscriber;
}

/**
 * Builds an `invoice_items` row for a subscriber's monthly broadband package.
 */
export function buildMonthlyPackageInvoiceItem(params: {
  account: Record<string, any>;
  packagePrice: number;
  packageName?: string | null;
  invoiceId?: string;
}): ConsolidatedInvoiceItemDraft {
  const uname = String(params.account?.username || '').trim().toLowerCase();
  const label = resolveAccountLabel(params.account);
  const pkg = String(params.packageName || params.account?.package_name || params.account?.package_speed || 'Monthly Package').trim();
  const cleanAmount = Math.max(0, Math.round((Number(params.packagePrice) || 0) * 100) / 100);
  const descPrefix = label ? `${label} (${uname})` : uname || 'Subscriber';
  return {
    ...(params.invoiceId ? { invoice_id: params.invoiceId } : {}),
    subscriber_id: params.account?.id ? String(params.account.id) : null,
    subscriber_username: uname || null,
    account_label: label || null,
    item_type: 'monthly_package',
    description: `${descPrefix} — ${pkg}`,
    amount: cleanAmount,
    quantity: 1,
    unit_price: cleanAmount,
    source_table: null,
    source_id: null,
  };
}

/**
 * Builds an `invoice_items` row for a billable `field_material_logs` entry.
 */
export function buildFieldMaterialInvoiceItem(
  log: FieldMaterialBillingRow,
  accountLabel?: string | null,
  invoiceId?: string
): ConsolidatedInvoiceItemDraft {
  const charge = computeFieldMaterialRowCharge(log);
  const qty = Math.max(1, Number(log.quantity) || 1);
  const unitLabel = String(log.unit || '').trim();
  const matName = String(log.material_category || log.item_name || 'Material Charge').trim();
  const uname = String(log.subscriber_username || '').trim().toLowerCase();
  const label = String(accountLabel || '').trim();
  const qtyPart = qty > 1 ? ` x${qty}${unitLabel ? ` ${unitLabel}` : ''}` : '';
  const whoPart = label ? ` [${label} - ${uname}]` : uname ? ` [${uname}]` : '';
  const remarkPart = log.remarks ? ` (${String(log.remarks).trim().slice(0, 80)})` : '';

  return {
    ...(invoiceId ? { invoice_id: invoiceId } : {}),
    subscriber_id: log.subscriber_id ? String(log.subscriber_id) : null,
    subscriber_username: uname || null,
    account_label: label || null,
    item_type: 'material_charge',
    description: `${matName}${qtyPart}${whoPart}${remarkPart}`,
    amount: charge,
    quantity: qty,
    unit_price: Math.round((charge / qty) * 100) / 100,
    source_table: 'field_material_logs',
    source_id: log.id ? String(log.id) : null,
  };
}

/**
 * Builds an `invoice_items` row for a billable `subscriber_inventory_logs` entry.
 */
export function buildInventoryLogInvoiceItem(
  log: MaterialLogRow,
  accountLabel?: string | null,
  invoiceId?: string
): ConsolidatedInvoiceItemDraft {
  const qty = Math.max(1, Number(log.quantity) || 1);
  const unit = Math.max(0, Number(log.unit_cost) || 0);
  const charge = Math.round(qty * unit * 100) / 100;
  const matName = String(log.item_name || 'Material Charge').trim();
  const uname = String(log.subscriber_username || '').trim().toLowerCase();
  const label = String(accountLabel || '').trim();
  const qtyPart = qty > 1 ? ` x${qty}` : '';
  const whoPart = label ? ` [${label} - ${uname}]` : uname ? ` [${uname}]` : '';

  return {
    ...(invoiceId ? { invoice_id: invoiceId } : {}),
    subscriber_id: null,
    subscriber_username: uname || null,
    account_label: label || null,
    item_type: 'material_charge',
    description: `${matName}${qtyPart}${whoPart}`,
    amount: charge,
    quantity: qty,
    unit_price: unit,
    source_table: 'subscriber_inventory_logs',
    source_id: log.id ? String(log.id) : null,
  };
}

/**
 * Sums all `invoice_items.amount` values cleanly so `invoices.amount = sum(invoice_items.amount)`.
 */
export function sumInvoiceItemAmounts(items: Array<{ amount: number }>): number {
  const total = (items || []).reduce((sum, item) => sum + (Number(item?.amount) || 0), 0);
  return Math.max(0, Math.round(total * 100) / 100);
}

/**
 * Fetches unbilled billable `field_material_logs` keyed by BOTH lowercase `subscriber_username`
 * and `subscriber_id` (schema-safe: silently returns empty maps if table/columns aren't migrated yet).
 */
export async function fetchUnbilledFieldMaterialLogsIndex(
  db: SupabaseClient
): Promise<{
  byUsername: Map<string, FieldMaterialBillingRow[]>;
  bySubscriberId: Map<string, FieldMaterialBillingRow[]>;
}> {
  const byUsername = new Map<string, FieldMaterialBillingRow[]>();
  const bySubscriberId = new Map<string, FieldMaterialBillingRow[]>();

  try {
    const { data, error } = await db
      .from('field_material_logs')
      .select('*')
      .order('created_at', { ascending: true });

    if (error || !Array.isArray(data)) {
      return { byUsername, bySubscriberId };
    }

    for (const row of data as FieldMaterialBillingRow[]) {
      if (!isUnbilledFieldMaterialLog(row)) continue;
      const uname = String(row.subscriber_username || '').trim().toLowerCase();
      const sid = String(row.subscriber_id || '').trim();
      const pid = String(row.portal_user_id || '').trim();
      if (uname) {
        const list = byUsername.get(uname) || [];
        list.push(row);
        byUsername.set(uname, list);
      }
      if (sid) {
        const list = bySubscriberId.get(sid) || [];
        list.push(row);
        bySubscriberId.set(sid, list);
      }
      if (pid && pid !== sid) {
        const list = bySubscriberId.get(pid) || [];
        list.push(row);
        bySubscriberId.set(pid, list);
      }
    }
  } catch {
    // Non-fatal on unmigrated schemas
  }

  return { byUsername, bySubscriberId };
}

/**
 * Returns deduplicated unbilled `field_material_logs` entries and summed pending total for a single user.
 */
export function getUnbilledFieldMaterialsForUser(
  user: { id?: string | null; username?: string | null; pppoe_username?: string | null },
  index: {
    byUsername: Map<string, FieldMaterialBillingRow[]>;
    bySubscriberId: Map<string, FieldMaterialBillingRow[]>;
  }
): { items: FieldMaterialBillingRow[]; total: number } {
  const seen = new Set<string>();
  const items: FieldMaterialBillingRow[] = [];

  const pushUnique = (rows?: FieldMaterialBillingRow[]) => {
    if (!rows || rows.length === 0) return;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const key = r.id
        ? `id:${r.id}`
        : `sig:${r.created_at || ''}|${r.material_category || r.item_name || ''}|${computeFieldMaterialRowCharge(r)}|${r.remarks || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(r);
    }
  };

  const uid = String(user?.id || '').trim();
  const uname = String(user?.username || '').trim().toLowerCase();
  const pppoe = String(user?.pppoe_username || '').trim().toLowerCase();

  if (uid) pushUnique(index.bySubscriberId.get(uid));
  if (uname) pushUnique(index.byUsername.get(uname));
  if (pppoe && pppoe !== uname) pushUnique(index.byUsername.get(pppoe));

  items.sort((a, b) => {
    const ta = new Date(a.created_at || 0).getTime() || 0;
    const tb = new Date(b.created_at || 0).getTime() || 0;
    return tb - ta;
  });

  const total = Math.round(
    items.reduce((sum, row) => sum + computeFieldMaterialRowCharge(row), 0)
  );
  return { items, total };
}

/**
 * Collects all unbilled `field_material_logs` and `subscriber_inventory_logs` belonging to ANY
 * account in a billing group, deduplicating by row ID.
 */
export function collectUnbilledMaterialsForGroup(params: {
  members: Array<Record<string, any>>;
  fieldLogsIndex: {
    byUsername: Map<string, FieldMaterialBillingRow[]>;
    bySubscriberId: Map<string, FieldMaterialBillingRow[]>;
  };
  inventoryLogsByUsername?: Map<string, { items: MaterialLogRow[] }>;
}): GroupMaterialBundle {
  const seenFieldIds = new Set<string>();
  const seenInvIds = new Set<string>();
  const fieldMaterialLogs: FieldMaterialBillingRow[] = [];
  const inventoryLogs: MaterialLogRow[] = [];
  const lineItems: ConsolidatedInvoiceItemDraft[] = [];
  const summaryParts: string[] = [];

  for (const member of params.members || []) {
    const uname = String(member?.username || '').trim().toLowerCase();
    const sid = String(member?.id || '').trim();
    const label = resolveAccountLabel(member);

    const matchedField: FieldMaterialBillingRow[] = [
      ...(uname ? params.fieldLogsIndex.byUsername.get(uname) || [] : []),
      ...(sid ? params.fieldLogsIndex.bySubscriberId.get(sid) || [] : []),
    ];
    for (const row of matchedField) {
      const key = String(row.id || `${uname}-${row.material_category}-${row.created_at}`);
      if (seenFieldIds.has(key)) continue;
      seenFieldIds.add(key);
      const charge = computeFieldMaterialRowCharge(row);
      if (charge <= 0) continue;
      fieldMaterialLogs.push(row);
      lineItems.push(buildFieldMaterialInvoiceItem(row, label));
      summaryParts.push(
        `${String(row.material_category || row.item_name || 'Material').trim()} (Rs. ${Math.round(charge).toLocaleString()})`
      );
    }

    if (uname && params.inventoryLogsByUsername) {
      const invEntry = params.inventoryLogsByUsername.get(uname);
      for (const row of invEntry?.items || []) {
        const key = String(row.id || `${uname}-${row.item_name}-${row.created_at}`);
        if (seenInvIds.has(key)) continue;
        seenInvIds.add(key);
        const item = buildInventoryLogInvoiceItem(row, label);
        if (item.amount <= 0) continue;
        inventoryLogs.push(row);
        lineItems.push(item);
        summaryParts.push(
          `${String(row.item_name || 'Material').trim()} (Rs. ${Math.round(item.amount).toLocaleString()})`
        );
      }
    }
  }

  return {
    fieldMaterialLogs,
    fieldMaterialIds: fieldMaterialLogs.map((r) => String(r.id || '')).filter(Boolean),
    inventoryLogs,
    inventoryLogIds: inventoryLogs.map((r) => String(r.id || '')).filter(Boolean),
    lineItems,
    totalMaterialAmount: sumInvoiceItemAmounts(lineItems),
    summaryLabel: summaryParts.join(', '),
  };
}

/**
 * Marks `field_material_logs` rows as billed & linked to `invoice_id` / `invoice_no` (schema-safe).
 */
export async function markFieldMaterialLogsAsBilled(
  db: SupabaseClient,
  itemIds: string[],
  invoiceRef: { invoiceId?: string | null; invoiceNo?: string | null }
): Promise<{ updatedCount: number; error?: string | null }> {
  const cleanIds = Array.from(new Set((itemIds || []).map((id) => String(id || '').trim()).filter(Boolean)));
  if (cleanIds.length === 0) return { updatedCount: 0, error: null };

  const patch: Record<string, any> = {
    is_billed: true,
    ...(invoiceRef.invoiceId
      ? { invoice_id: invoiceRef.invoiceId, billed_to_invoice_id: invoiceRef.invoiceId }
      : {}),
    ...(invoiceRef.invoiceNo ? { invoice_no: invoiceRef.invoiceNo } : {}),
  };

  let lastError: string | null = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const { error } = await db
      .from('field_material_logs')
      .update(patch)
      .in('id', cleanIds);

    if (!error) {
      return { updatedCount: cleanIds.length, error: null };
    }
    lastError = error.message || 'Failed to mark field_material_logs as billed';
    const match =
      lastError.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
      lastError.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+/i);
    if (match?.[1] && match[1] in patch) {
      delete patch[match[1]];
      if (Object.keys(patch).length === 0) {
        return { updatedCount: 0, error: null };
      }
      continue;
    }
    break;
  }

  return { updatedCount: 0, error: lastError };
}

/**
 * Inserts rows into `public.invoice_items` safely, stripping optional columns if needed
 * and failing gracefully if `invoice_items` table has not been created yet.
 */
export async function insertInvoiceItemsSafe(
  db: SupabaseClient,
  invoiceId: string,
  items: ConsolidatedInvoiceItemDraft[]
): Promise<{ data: any[]; error: any; tableMissing?: boolean }> {
  if (!invoiceId || !Array.isArray(items) || items.length === 0) {
    return { data: [], error: null };
  }

  let working = items.map((item) => ({
    invoice_id: invoiceId,
    subscriber_id: item.subscriber_id || null,
    subscriber_username: item.subscriber_username || null,
    account_label: item.account_label || null,
    item_type: item.item_type,
    description: item.description,
    amount: Math.round((Number(item.amount) || 0) * 100) / 100,
    quantity: item.quantity ?? 1,
    unit_price: item.unit_price ?? Math.round((Number(item.amount) || 0) * 100) / 100,
    source_table: item.source_table || null,
    source_id: item.source_id || null,
  }));

  let lastError: any = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    const { data, error } = await db.from('invoice_items').insert(working).select();
    if (!error) {
      return { data: Array.isArray(data) ? data : [], error: null };
    }
    lastError = error;
    const msg = String(error.message || '');
    if (
      /relation .*invoice_items.* does not exist/i.test(msg) ||
      /Could not find the table ['"].*invoice_items['"]/i.test(msg)
    ) {
      return { data: [], error: null, tableMissing: true };
    }
    const match =
      msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
      msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+/i);
    const missingCol = match?.[1];
    if (
      missingCol &&
      ['subscriber_id', 'subscriber_username', 'account_label', 'quantity', 'unit_price', 'source_table', 'source_id'].includes(missingCol)
    ) {
      working = working.map((row) => {
        const copy: Record<string, any> = { ...row };
        delete copy[missingCol];
        return copy;
      }) as typeof working;
      continue;
    }
    break;
  }

  return { data: [], error: lastError };
}

/**
 * Fetches `invoice_items` for a given invoice ID (schema-safe: returns `[]` if table is missing).
 */
export async function fetchInvoiceItemsForInvoice(
  db: SupabaseClient,
  invoiceId?: string | null
): Promise<WhatsAppConsolidatedLineItem[]> {
  const cleanId = String(invoiceId || '').trim();
  if (!cleanId) return [];
  try {
    const { data, error } = await db
      .from('invoice_items')
      .select('*')
      .eq('invoice_id', cleanId)
      .order('created_at', { ascending: true });
    if (error || !Array.isArray(data)) return [];
    return data.map((row: any) => ({
      itemType: String(row.item_type || 'monthly_package'),
      accountLabel: row.account_label || null,
      username: row.subscriber_username || null,
      description: row.description || null,
      amount: Math.round((Number(row.amount) || 0) * 100) / 100,
    }));
  } catch {
    return [];
  }
}

/**
 * Serializes consolidated account/item breakdown into a readable `invoices.notes` tag
 * so WhatsApp messages and group restores still work even before `invoice_items` is migrated.
 */
export function formatConsolidatedItemsNoteTag(items: ConsolidatedInvoiceItemDraft[]): string {
  const parts = (items || [])
    .filter((i) => Number(i.amount) > 0)
    .map((i) => {
      if (i.item_type === 'monthly_package') {
        const lbl = i.account_label ? `${i.account_label} ` : '';
        return `${lbl}@${i.subscriber_username || 'account'}: Rs. ${Math.round(Number(i.amount)).toLocaleString()}`;
      }
      return `Mat: ${i.description}: Rs. ${Math.round(Number(i.amount)).toLocaleString()}`;
    });
  return parts.length > 0 ? `Consolidated Breakdown: ${parts.join(' | ')}.` : '';
}

/**
 * Extracts all unique subscriber usernames covered by an invoice's `monthly_package` line items.
 */
export function extractPackageUsernamesFromInvoiceItems(
  items: WhatsAppConsolidatedLineItem[],
  fallbackUsername?: string | null
): string[] {
  const set = new Set<string>();
  for (const item of items || []) {
    if (String(item.itemType || '').toLowerCase() !== 'monthly_package') continue;
    const uname = String(item.username || '').trim().toLowerCase();
    if (uname) {
      set.add(uname);
      continue;
    }
    const descMatch = String(item.description || '').match(/\(([a-zA-Z0-9._-]+)\)/);
    if (descMatch?.[1]) {
      set.add(descMatch[1].trim().toLowerCase());
    }
  }
  const fb = String(fallbackUsername || '').trim().toLowerCase();
  if (set.size === 0 && fb) set.add(fb);
  return Array.from(set);
}

/**
 * Formats consolidated line items for a SINGLE WhatsApp invoice or payment receipt message.
 */
export function formatConsolidatedItemsForWhatsApp(params: {
  items: WhatsAppConsolidatedLineItem[];
  totalAmount: number;
  totalLabel: 'Total Payable' | 'Total Paid';
  materialChargesOverride?: number;
}): string {
  const pkgItems = (params.items || []).filter(
    (i) => String(i.itemType || '').toLowerCase() === 'monthly_package'
  );
  const matItems = (params.items || []).filter(
    (i) => String(i.itemType || '').toLowerCase() === 'material_charge'
  );

  const lines: string[] = [];
  for (const item of pkgItems) {
    const label = String(item.accountLabel || '').trim();
    const uname = String(item.username || '').trim();
    const heading =
      label && uname
        ? `${label} (@${uname})`
        : label || (uname ? `@${uname}` : String(item.description || 'Monthly Package'));
    lines.push(`• *${heading}:* Rs. ${Math.round(Number(item.amount) || 0).toLocaleString()}`);
  }

  const matTotal =
    matItems.length > 0
      ? Math.round(matItems.reduce((sum, i) => sum + (Number(i.amount) || 0), 0))
      : Math.max(0, Math.round(Number(params.materialChargesOverride || 0)));

  if (matTotal > 0) {
    lines.push(`• *Material Charges:* Rs. ${matTotal.toLocaleString()}`);
    for (const m of matItems) {
      const desc = String(m.description || 'Material').trim();
      lines.push(`  - ${desc}: Rs. ${Math.round(Number(m.amount) || 0).toLocaleString()}`);
    }
  }

  lines.push(`• *${params.totalLabel}:* Rs. ${Math.max(0, Math.round(Number(params.totalAmount) || 0)).toLocaleString()}`);
  return lines.join('\n');
}
