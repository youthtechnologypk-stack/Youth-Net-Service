import { buildPortalAuthHeaders } from './whatsappRouting';
import { supabase } from '../services/supabaseClient';
import { getTodayPktDateKey, isValidYmdDate, pktYmdToIsoTimestamp } from './dateFilter';
import { normalizePaymentTransactionMode } from './ledgerCanonical';
import {
  computeExactCalendarMonthRechargeExpiry,
  resolveInstallationAnchorDay,
} from './calendarMonth';

export interface RecordInvoicePaymentInput {
  invoiceId: string;
  invoiceNo?: string;
  subscriberUsername?: string;
  totalAmount?: number;
  previousPaidAmount?: number;
  amountPaid?: number;
  amountPaidNow?: number;
  paymentDateYmd: string;
  paymentMethod?: string;
  collectedById?: string | null;
  collectorId?: string | null;
  collectedByName?: string | null;
  collectorName?: string | null;
  notes?: string;
  cycleDay?: number;
  nextDueDateYmd?: string | null;
  previousExpiryDate?: string | null;
  previousStatus?: string | null;
}

/**
 * Persists an invoice payment (partial or full) with an explicit PKT Payment Received Date
 * via the authoritative backend API (`POST /api/invoices/:id/pay`) and falls back to
 * adaptive direct-Supabase mutations if the API server is unavailable (e.g. static build).
 */
export async function recordInvoicePaymentViaApi(input: RecordInvoicePaymentInput): Promise<{
  success: boolean;
  invoice?: any;
  paymentTransaction?: any;
  paymentDate: string;
  paidAt: string;
}> {
  const effectiveAmountPaid = Number(input.amountPaid ?? input.amountPaidNow ?? 0);
  const effectiveCollectorId = input.collectedById ?? input.collectorId ?? null;
  const effectiveCollectorName = input.collectedByName ?? input.collectorName ?? null;
  const cleanYmd = isValidYmdDate(input.paymentDateYmd)
    ? input.paymentDateYmd.trim().slice(0, 10)
    : getTodayPktDateKey();
  const paidAtIso = pktYmdToIsoTimestamp(cleanYmd);

  try {
    const res = await fetch(`/api/invoices/${encodeURIComponent(input.invoiceId)}/pay`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...buildPortalAuthHeaders(),
      },
      body: JSON.stringify({
        amount_paid: effectiveAmountPaid,
        payment_date: cleanYmd,
        payment_method: input.paymentMethod || 'Cash Handover',
        collected_by_id: effectiveCollectorId,
        collected_by_name: effectiveCollectorName || undefined,
        notes: input.notes || undefined,
        cycle_day: input.cycleDay,
        ...(input.nextDueDateYmd && isValidYmdDate(input.nextDueDateYmd)
          ? { next_due_date: input.nextDueDateYmd.trim().slice(0, 10) }
          : {}),
        ...(input.previousExpiryDate && isValidYmdDate(input.previousExpiryDate)
          ? { previous_expiry_date: input.previousExpiryDate.trim().slice(0, 10) }
          : {}),
        ...(input.previousStatus ? { previous_status: String(input.previousStatus).trim().toUpperCase() } : {}),
      }),
    });
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
      const json = await res.json();
      if (res.ok && json?.success) {
        return {
          success: true,
          invoice: json.data?.invoice,
          paymentTransaction: json.data?.paymentTransaction,
          paymentDate: cleanYmd,
          paidAt: paidAtIso,
        };
      }
      if (res.status >= 400 && res.status < 500 && json?.error && res.status !== 404 && res.status !== 405) {
        throw new Error(json.error);
      }
    }
  } catch (err: any) {
    if (err?.message && !String(err.message).toLowerCase().includes('fetch')) {
      throw err;
    }
  }

  // Fallback direct Supabase sync if Express endpoint isn't mounted
  const { data: existing, error: fetchErr } = await supabase
    .from('invoices')
    .select('*')
    .eq('id', input.invoiceId)
    .maybeSingle();

  if (fetchErr || !existing) {
    throw new Error(fetchErr?.message || 'Invoice not found.');
  }

  const totalAmount = Number(existing.amount) || 0;
  const previousPaid = Number(existing.paid_amount) || 0;
  const newPaidTotal = previousPaid + effectiveAmountPaid;
  const remaining = totalAmount - newPaidTotal;
  const newStatus: 'PAID' | 'PARTIAL' = remaining <= 0 ? 'PAID' : 'PARTIAL';
  const finalPaidAmount = remaining <= 0 ? totalAmount : newPaidTotal;

  let resolvedNextDueYmd: string | null =
    input.nextDueDateYmd && isValidYmdDate(input.nextDueDateYmd)
      ? input.nextDueDateYmd.trim().slice(0, 10)
      : null;

  if (newStatus === 'PAID' && !resolvedNextDueYmd) {
    const uname = String(input.subscriberUsername || existing.subscriber_username || '')
      .trim()
      .toLowerCase();
    const { data: subRow } = uname
      ? await supabase
          .from('portal_users')
          .select('installation_date, created_at, billing_anchor_day, expiry_date, next_billing_date')
          .ilike('username', uname)
          .limit(1)
          .maybeSingle()
      : { data: null };
    const anchorDay = resolveInstallationAnchorDay({
      installationDate: (subRow as any)?.installation_date,
      billingAnchorDay: (subRow as any)?.billing_anchor_day || existing.cycle_day,
      createdAt: (subRow as any)?.created_at,
      expiryDate: (subRow as any)?.expiry_date || (subRow as any)?.next_billing_date || existing.due_date,
      fallbackDate: cleanYmd,
    });
    resolvedNextDueYmd = computeExactCalendarMonthRechargeExpiry({
      currentExpiryRaw: (subRow as any)?.expiry_date || (subRow as any)?.next_billing_date || null,
      referenceDate: cleanYmd,
      installationDate: (subRow as any)?.installation_date || null,
      anchorDay,
      months: 1,
    }).expiryYmd;
  }

  const cleanPrevExpiry =
    input.previousExpiryDate && isValidYmdDate(input.previousExpiryDate)
      ? input.previousExpiryDate.trim().slice(0, 10)
      : existing.previous_expiry_date || null;
  const cleanPrevStatus = input.previousStatus
    ? String(input.previousStatus).trim().toUpperCase()
    : existing.previous_status || null;

  const working: Record<string, any> = {
    status: newStatus,
    paid_amount: finalPaidAmount,
    payment_date: cleanYmd,
    paid_at: paidAtIso,
    ...(input.cycleDay ? { cycle_day: input.cycleDay } : {}),
    ...(newStatus === 'PAID'
      ? {
          shifted_to_next_month: false,
          ...(resolvedNextDueYmd
            ? { due_date: resolvedNextDueYmd, next_due_date: resolvedNextDueYmd }
            : {}),
          ...(cleanPrevExpiry ? { previous_expiry_date: cleanPrevExpiry } : {}),
          ...(cleanPrevStatus ? { previous_status: cleanPrevStatus } : {}),
        }
      : {}),
  };

  let updatedInv: any = null;
  for (let i = 0; i < 8; i++) {
    const { data, error } = await supabase
      .from('invoices')
      .update(working)
      .eq('id', input.invoiceId)
      .select('*')
      .maybeSingle();
    if (!error) {
      updatedInv = data;
      break;
    }
    const msg = String(error.message || '');
    if (msg.includes('previous_expiry_date') && 'previous_expiry_date' in working) {
      delete working.previous_expiry_date;
      continue;
    }
    if (msg.includes('previous_status') && 'previous_status' in working) {
      delete working.previous_status;
      continue;
    }
    if (msg.includes('next_due_date') && 'next_due_date' in working) {
      delete working.next_due_date;
      continue;
    }
    if (msg.includes('payment_date') && 'payment_date' in working) {
      delete working.payment_date;
      continue;
    }
    if (msg.includes('shifted_to_next_month') && 'shifted_to_next_month' in working) {
      delete working.shifted_to_next_month;
      continue;
    }
    throw new Error(error.message);
  }

  const { data: txData } = await supabase
    .from('payment_transactions')
    .insert([
      {
        invoice_id: input.invoiceId,
        subscriber_username: existing.subscriber_username,
        collected_by_id: effectiveCollectorId,
        collected_by_name: effectiveCollectorName || 'Billing Desk',
        amount_paid: effectiveAmountPaid,
        payment_mode: normalizePaymentTransactionMode(input.paymentMethod),
        payment_date: paidAtIso,
        notes: input.notes || `Payment recorded on ${cleanYmd} (${input.paymentMethod || 'Cash Handover'})`,
      },
    ])
    .select('*')
    .maybeSingle();

  return {
    success: true,
    invoice: updatedInv || { ...existing, ...working },
    paymentTransaction: txData || null,
    paymentDate: cleanYmd,
    paidAt: paidAtIso,
  };
}

/**
 * Updates ONLY the Payment Received Date of an already settled/partial invoice (or linked payment transaction),
 * syncing both `invoices` (`payment_date`, `paid_at`) and `payment_transactions` (`payment_date`).
 */
export async function updatePaymentReceivedDateViaApi(params: {
  invoiceId?: string | null;
  txId?: string | null;
  paymentDateYmd: string;
}): Promise<{ paymentDate: string; paidAt: string }> {
  const cleanYmd = params.paymentDateYmd.trim().slice(0, 10);
  if (!isValidYmdDate(cleanYmd)) {
    throw new Error('Please choose a valid date (YYYY-MM-DD).');
  }
  const paidAtIso = pktYmdToIsoTimestamp(cleanYmd);

  if (params.invoiceId) {
    try {
      const res = await fetch(`/api/invoices/${encodeURIComponent(params.invoiceId)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...buildPortalAuthHeaders(),
        },
        body: JSON.stringify({
          payment_date: cleanYmd,
          paid_at: paidAtIso,
          update_linked_payments: true,
        }),
      });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('application/json')) {
        const json = await res.json();
        if (res.ok && json?.success) {
          return { paymentDate: cleanYmd, paidAt: paidAtIso };
        }
        if (res.status >= 400 && res.status < 500 && json?.error && res.status !== 404 && res.status !== 405) {
          throw new Error(json.error);
        }
      }
    } catch (err: any) {
      if (err?.message && !String(err.message).toLowerCase().includes('fetch')) {
        throw err;
      }
    }

    // Fallback direct Supabase sync
    await supabase
      .from('invoices')
      .update({ payment_date: cleanYmd, paid_at: paidAtIso })
      .eq('id', params.invoiceId);

    await supabase
      .from('payment_transactions')
      .update({ payment_date: paidAtIso })
      .eq('invoice_id', params.invoiceId);

    return { paymentDate: cleanYmd, paidAt: paidAtIso };
  }

  if (params.txId) {
    try {
      const res = await fetch(`/api/payment-transactions/${encodeURIComponent(params.txId)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...buildPortalAuthHeaders(),
        },
        body: JSON.stringify({ payment_date: cleanYmd }),
      });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('application/json')) {
        const json = await res.json();
        if (res.ok && json?.success) {
          return { paymentDate: cleanYmd, paidAt: paidAtIso };
        }
        if (res.status >= 400 && res.status < 500 && json?.error && res.status !== 404 && res.status !== 405) {
          throw new Error(json.error);
        }
      }
    } catch (err: any) {
      if (err?.message && !String(err.message).toLowerCase().includes('fetch')) {
        throw err;
      }
    }

    await supabase
      .from('payment_transactions')
      .update({ payment_date: paidAtIso })
      .eq('id', params.txId);

    return { paymentDate: cleanYmd, paidAt: paidAtIso };
  }

  throw new Error('Missing invoice or payment transaction identifier.');
}
