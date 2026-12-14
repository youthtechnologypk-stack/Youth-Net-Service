export interface ArrearsInvoiceLike {
  id?: string | null;
  invoice_no?: string | null;
  subscriber_username?: string | null;
  amount?: number | string | null;
  net_amount?: number | string | null;
  paid_amount?: number | string | null;
  status?: string | null;
  due_date?: string | null;
  created_at?: string | null;
}

export interface PreviousArrearsItem {
  id?: string;
  invoice_no: string;
  due_date: string;
  remainingBalance: number;
}

export interface PreviousArrearsResult {
  previousArrears: number;
  priorInvoiceCount: number;
  priorInvoices: PreviousArrearsItem[];
}

export interface SubscriberPayableBreakdown {
  baseAmount: number;
  discountAmount: number;
  currentCycleNet: number;
  previousArrears: number;
  totalPayableWithArrears: number;
}

export function extractArrearsYmd(raw?: string | null): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const match = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) return '';
  const pktMs = parsed.getTime() + 5 * 3600_000;
  return new Date(pktMs).toISOString().slice(0, 10);
}

export function getInvoiceRemainingBalance(inv: ArrearsInvoiceLike): number {
  const status = String(inv?.status || '').trim().toUpperCase();
  if (status === 'PAID' || status === 'CANCELLED' || status === 'VOID' || status === 'SETTLED') {
    return 0;
  }
  const total = Math.max(0, Number(inv?.amount ?? inv?.net_amount ?? 0) || 0);
  const paid = Math.max(0, Number(inv?.paid_amount ?? 0) || 0);
  return Math.max(0, Math.round(total - paid));
}

/**
 * Computes prior unpaid/partial balance (previous month / prior cycle arrears)
 * for a subscriber without ever double-counting the target/current invoice or including
 * PAID or future-dated invoices.
 */
export function computeSubscriberPreviousArrears(params: {
  subscriberUsername?: string | null;
  invoices: ArrearsInvoiceLike[];
  excludeInvoiceId?: string | null;
  excludeInvoiceNo?: string | null;
  targetDueDateYmd?: string | null;
  targetCreatedAt?: string | null;
}): PreviousArrearsResult {
  const cleanUser = String(params.subscriberUsername || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();

  if (!cleanUser || !Array.isArray(params.invoices) || params.invoices.length === 0) {
    return { previousArrears: 0, priorInvoiceCount: 0, priorInvoices: [] };
  }

  const excludeId = params.excludeInvoiceId ? String(params.excludeInvoiceId).trim() : '';
  const excludeNo = params.excludeInvoiceNo
    ? String(params.excludeInvoiceNo).trim().toLowerCase()
    : '';
  const targetYmd = extractArrearsYmd(params.targetDueDateYmd);
  const targetCreated = String(params.targetCreatedAt || '').trim();

  const priorInvoices: PreviousArrearsItem[] = [];
  let previousArrears = 0;

  for (const inv of params.invoices) {
    if (!inv) continue;
    const invUser = String(inv.subscriber_username || '')
      .trim()
      .replace(/^@+/, '')
      .toLowerCase();
    if (!invUser || invUser !== cleanUser) continue;

    if (excludeId && inv.id && String(inv.id).trim() === excludeId) continue;
    if (
      excludeNo &&
      excludeNo !== 'upcoming-renewal' &&
      inv.invoice_no &&
      String(inv.invoice_no).trim().toLowerCase() === excludeNo
    ) {
      continue;
    }

    const remaining = getInvoiceRemainingBalance(inv);
    if (remaining <= 0) continue;

    const invDueYmd = extractArrearsYmd(inv.due_date);

    if (targetYmd) {
      if (invDueYmd) {
        if (invDueYmd > targetYmd) {
          // Future-cycle invoice is not prior arrears
          continue;
        }
        if (invDueYmd === targetYmd) {
          // Only count same-due-date invoice as prior if strictly created earlier
          const invCreated = String(inv.created_at || '').trim();
          if (!targetCreated || !invCreated || invCreated >= targetCreated) {
            continue;
          }
        }
      } else if (targetCreated && inv.created_at && String(inv.created_at) >= targetCreated) {
        continue;
      }
    }

    previousArrears += remaining;
    priorInvoices.push({
      id: inv.id ? String(inv.id) : undefined,
      invoice_no: String(inv.invoice_no || 'PRIOR-INV').trim(),
      due_date: invDueYmd || String(inv.due_date || ''),
      remainingBalance: remaining,
    });
  }

  priorInvoices.sort((a, b) => (a.due_date || '').localeCompare(b.due_date || ''));

  return {
    previousArrears: Math.max(0, Math.round(previousArrears)),
    priorInvoiceCount: priorInvoices.length,
    priorInvoices,
  };
}

export function computeSubscriberPayableBreakdown(params: {
  currentCycleNet: number;
  baseAmount?: number | null;
  discountAmount?: number | null;
  previousArrears?: number | null;
}): SubscriberPayableBreakdown {
  const currentCycleNet = Math.max(0, Math.round(Number(params.currentCycleNet || 0)));
  const discountAmount = Math.max(0, Math.round(Number(params.discountAmount || 0)));
  const baseAmount =
    Number(params.baseAmount) > 0
      ? Math.round(Number(params.baseAmount))
      : discountAmount > 0
        ? currentCycleNet + discountAmount
        : currentCycleNet;
  const previousArrears = Math.max(0, Math.round(Number(params.previousArrears || 0)));
  const totalPayableWithArrears = currentCycleNet + previousArrears;

  return {
    baseAmount,
    discountAmount,
    currentCycleNet,
    previousArrears,
    totalPayableWithArrears,
  };
}
