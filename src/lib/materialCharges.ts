import type { SupabaseClient } from '@supabase/supabase-js';

export interface MaterialLogRow {
  id?: string | null;
  subscriber_username?: string | null;
  item_name?: string | null;
  quantity?: number | string | null;
  unit_cost?: number | string | null;
  added_to_invoice?: boolean | null;
  invoice_id?: string | null;
  invoice_no?: string | null;
  created_at?: string | null;
}

export interface UnbilledMaterialSummary {
  totalAmount: number;
  items: MaterialLogRow[];
  itemIds: string[];
  summaryLabel: string;
}

export function computeMaterialLogRowCharge(row: MaterialLogRow): number {
  const qty = Number(row?.quantity);
  const unit = Number(row?.unit_cost);
  if (!Number.isFinite(qty) || !Number.isFinite(unit)) return 0;
  return Math.max(0, Math.round(qty * unit * 100) / 100);
}

/**
 * Determines whether a `subscriber_inventory_logs` row is pending / unbilled and should be
 * rolled into the next generated monthly invoice without risking double-charging already-billed rows.
 */
export function isUnbilledMaterialLog(row: MaterialLogRow): boolean {
  if (!row) return false;
  if (computeMaterialLogRowCharge(row) <= 0) return false;
  const linkedInvId = String(row.invoice_id || '').trim();
  const linkedInvNo = String(row.invoice_no || '').trim();
  if (linkedInvId || linkedInvNo) return false;
  // Legacy rows with added_to_invoice = true were already added to an unpaid invoice or INV-MAT-*
  if (row.added_to_invoice === true) return false;
  return true;
}

/**
 * Computes the unbilled pending material charges total and human-readable summary for a list of log rows.
 */
export function summarizeUnbilledMaterialLogs(rows: MaterialLogRow[]): UnbilledMaterialSummary {
  const eligible = (rows || []).filter(isUnbilledMaterialLog);
  let totalAmount = 0;
  const itemIds: string[] = [];
  const labelParts: string[] = [];

  for (const row of eligible) {
    const charge = computeMaterialLogRowCharge(row);
    if (charge <= 0) continue;
    totalAmount += charge;
    if (row.id) itemIds.push(String(row.id));
    const name = String(row.item_name || 'Material').trim();
    const qty = Number(row.quantity) || 1;
    labelParts.push(`${name}${qty > 1 ? ` x${qty}` : ''} (Rs. ${Math.round(charge).toLocaleString()})`);
  }

  return {
    totalAmount: Math.round(totalAmount * 100) / 100,
    items: eligible,
    itemIds,
    summaryLabel: labelParts.join(', '),
  };
}

/**
 * Extracts `material_charges` from an invoice record using the dedicated column if present,
 * falling back cleanly to structured `Material Charges: Rs. X` notes when the column is absent.
 */
export function extractMaterialChargesFromInvoice(inv?: Record<string, any> | null): number {
  if (!inv || typeof inv !== 'object') return 0;

  const colVal = Number(
    inv.material_charges ?? inv.materialCharges ?? inv.other_charges ?? inv.otherCharges ?? 0
  );
  if (Number.isFinite(colVal) && colVal > 0) {
    return Math.round(colVal * 100) / 100;
  }

  const notes = String(inv.notes || '');
  if (notes) {
    const match = notes.match(/Material\s+Charges?:\s*(?:Rs\.?|PKR)?\s*([\d,]+(?:\.\d{1,2})?)/i);
    if (match?.[1]) {
      const parsed = Number(match[1].replace(/,/g, ''));
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.round(parsed * 100) / 100;
      }
    }
  }

  return 0;
}

/**
 * Resolves the monthly package price portion of an invoice, ensuring `material_charges`
 * are never double-counted inside `Monthly Package` when displaying WhatsApp breakdowns.
 */
export function resolvePackagePriceFromInvoice(
  inv?: Record<string, any> | null,
  overrideTotal?: number | null,
  overrideMaterial?: number | null
): number {
  const mat =
    overrideMaterial !== undefined && overrideMaterial !== null
      ? Math.max(0, Math.round(Number(overrideMaterial) || 0))
      : Math.round(extractMaterialChargesFromInvoice(inv));
  const total =
    overrideTotal !== undefined && overrideTotal !== null
      ? Math.max(0, Math.round(Number(overrideTotal) || 0))
      : Math.max(0, Math.round(Number(inv?.amount ?? inv?.total_amount ?? inv?.net_amount ?? 0)));
  const discount = Math.max(0, Math.round(Number(inv?.discount_amount ?? 0)));
  const baseCol = Math.max(0, Math.round(Number(inv?.base_amount ?? 0)));

  if (baseCol > 0) {
    // If legacy row stored combined total in base_amount alongside material_charges, strip material
    if (mat > 0 && Math.abs(baseCol - total) < 1 && total > mat) {
      return Math.max(0, total - mat);
    }
    return baseCol;
  }

  if (mat > 0) {
    return Math.max(0, total - mat + discount);
  }

  return Math.max(0, total + discount);
}

/**
 * Appends or updates the structured `Material Charges: Rs. X` segment in invoice notes
 * so schemas without a `material_charges` column still preserve exact breakdown amounts.
 */
export function formatMaterialChargesNoteSegment(amount: number, summaryLabel?: string): string {
  const cleanAmt = Math.round(Math.max(0, Number(amount) || 0));
  if (cleanAmt <= 0) return '';
  const detail = String(summaryLabel || '').trim();
  return detail
    ? `Material Charges: Rs. ${cleanAmt.toLocaleString()} (${detail}).`
    : `Material Charges: Rs. ${cleanAmt.toLocaleString()}.`;
}

/**
 * Merges a new material charge total into an existing invoice's `notes` string
 * by replacing any previous `Material Charges: Rs. ...` line instead of duplicating it.
 */
export function upsertMaterialChargesInNotes(
  existingNotes: string | null | undefined,
  totalMaterialAmount: number,
  detailToAppend?: string
): string {
  const cleanAmt = Math.round(Math.max(0, Number(totalMaterialAmount) || 0));
  const baseNotes = String(existingNotes || '')
    .replace(/\s*Material\s+Charges?:\s*(?:Rs\.?|PKR)?\s*[\d,]+(?:\.\d{1,2})?(?:\s*\([^)]*\))?\.?/gi, '')
    .trim();
  if (cleanAmt <= 0) return baseNotes;
  const segment = formatMaterialChargesNoteSegment(cleanAmt, detailToAppend);
  return baseNotes ? `${baseNotes} ${segment}` : segment;
}

/**
 * Fetches unbilled pending material logs for a single subscriber username (schema-safe).
 */
export async function fetchUnbilledMaterialChargesForSubscriber(
  db: SupabaseClient,
  subscriberUsername: string
): Promise<UnbilledMaterialSummary> {
  const cleanUser = String(subscriberUsername || '').trim().toLowerCase();
  if (!cleanUser) {
    return { totalAmount: 0, items: [], itemIds: [], summaryLabel: '' };
  }

  try {
    const { data, error } = await db
      .from('subscriber_inventory_logs')
      .select('*')
      .ilike('subscriber_username', cleanUser)
      .order('created_at', { ascending: true });

    if (error || !Array.isArray(data)) {
      return { totalAmount: 0, items: [], itemIds: [], summaryLabel: '' };
    }
    return summarizeUnbilledMaterialLogs(data as MaterialLogRow[]);
  } catch {
    return { totalAmount: 0, items: [], itemIds: [], summaryLabel: '' };
  }
}

/**
 * Fetches unbilled pending material logs for all subscribers grouped by lowercase username (schema-safe).
 */
export async function fetchUnbilledMaterialChargesMap(
  db: SupabaseClient
): Promise<Map<string, UnbilledMaterialSummary>> {
  const map = new Map<string, UnbilledMaterialSummary>();
  try {
    const { data, error } = await db
      .from('subscriber_inventory_logs')
      .select('*')
      .order('created_at', { ascending: true });

    if (error || !Array.isArray(data)) return map;

    const grouped = new Map<string, MaterialLogRow[]>();
    for (const row of data as MaterialLogRow[]) {
      const uname = String(row?.subscriber_username || '').trim().toLowerCase();
      if (!uname) continue;
      if (!isUnbilledMaterialLog(row)) continue;
      const list = grouped.get(uname) || [];
      list.push(row);
      grouped.set(uname, list);
    }

    for (const [uname, rows] of grouped.entries()) {
      const summary = summarizeUnbilledMaterialLogs(rows);
      if (summary.totalAmount > 0) {
        map.set(uname, summary);
      }
    }
  } catch {
    // Non-fatal: table may not exist in older schemas
  }
  return map;
}

/**
 * Marks `subscriber_inventory_logs` rows as billed and links them to the generated invoice (`invoice_id` / `invoice_no`),
 * adaptively stripping optional columns if the live PostgreSQL table hasn't migrated `invoice_id`/`invoice_no` yet.
 */
export async function markMaterialLogsAsBilled(
  db: SupabaseClient,
  itemIds: string[],
  invoiceRef: { invoiceId?: string | null; invoiceNo?: string | null }
): Promise<{ updatedCount: number; error?: string | null }> {
  const cleanIds = Array.from(new Set((itemIds || []).map((id) => String(id || '').trim()).filter(Boolean)));
  if (cleanIds.length === 0) return { updatedCount: 0, error: null };

  const patch: Record<string, any> = {
    added_to_invoice: true,
    ...(invoiceRef.invoiceId ? { invoice_id: invoiceRef.invoiceId } : {}),
    ...(invoiceRef.invoiceNo ? { invoice_no: invoiceRef.invoiceNo } : {}),
  };

  let lastError: string | null = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const { error } = await db
      .from('subscriber_inventory_logs')
      .update(patch)
      .in('id', cleanIds);

    if (!error) {
      return { updatedCount: cleanIds.length, error: null };
    }

    lastError = error.message || 'Failed to mark material logs billed';
    const match =
      lastError.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
      lastError.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+/i);
    if (match?.[1] && match[1] !== 'added_to_invoice' && match[1] in patch) {
      delete patch[match[1]];
      continue;
    }
    break;
  }

  return { updatedCount: 0, error: lastError };
}

/**
 * Inserts a new `subscriber_inventory_logs` row already linked/billed to an invoice (schema-safe).
 */
export async function insertMaterialLogAdaptive(
  db: SupabaseClient,
  payload: Record<string, any>
): Promise<{ data: any; error: any }> {
  const working: Record<string, any> = { ...payload };
  let lastError: any = null;

  for (let attempt = 0; attempt < 5; attempt++) {
    const { data, error } = await db
      .from('subscriber_inventory_logs')
      .insert([working])
      .select()
      .maybeSingle();

    if (!error) {
      return { data, error: null };
    }
    lastError = error;
    const msg = String(error.message || '');
    const match =
      msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
      msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+/i);
    if (match?.[1] && match[1] in working && (match[1] === 'invoice_id' || match[1] === 'invoice_no')) {
      delete working[match[1]];
      continue;
    }
    break;
  }

  return { data: null, error: lastError };
}
