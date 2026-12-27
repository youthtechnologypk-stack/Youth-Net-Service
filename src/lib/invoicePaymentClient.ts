import { buildPortalAuthHeaders } from './whatsappRouting';
import { supabase } from '../services/supabaseClient';
import {
  getTodayPktDateKey,
  isValidYmdDate,
  pktYmdToIsoTimestamp,
  toPktDateKey,
} from './dateFilter';
import { normalizePaymentTransactionMode } from './ledgerCanonical';
import {
  computeExactCalendarMonthRechargeExpiry,
  normalizeToYmd,
  resolveInstallationAnchorDay,
  subtractOneCalendarMonth,
} from './calendarMonth';
import { notifyExpensesLedgerUpdated } from './expensesLedgerClient';

const inFlightClientInvoicePay = new Set<string>();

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
  allowExtraPayment?: boolean;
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
  if (!input.invoiceId) {
    throw new Error('Missing invoice ID.');
  }
  if (inFlightClientInvoicePay.has(input.invoiceId)) {
    throw new Error('A payment for this invoice is already being processed. Please wait.');
  }
  inFlightClientInvoicePay.add(input.invoiceId);

  try {
    const effectiveAmountPaid = Number(input.amountPaid ?? input.amountPaidNow ?? 0);
    const effectiveCollectorId = input.collectedById ?? input.collectorId ?? null;
    const effectiveCollectorName = input.collectedByName ?? input.collectorName ?? null;
    const cleanYmd = isValidYmdDate(input.paymentDateYmd)
      ? input.paymentDateYmd.trim().slice(0, 10)
      : getTodayPktDateKey();
    const paidAtIso = pktYmdToIsoTimestamp(cleanYmd);
    const allowExtra = Boolean(input.allowExtraPayment);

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
          allow_extra_payment: allowExtra,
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
          notifyExpensesLedgerUpdated();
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
    const remainingBefore = Math.max(0, totalAmount - previousPaid);
    if (String(existing.status || '').toUpperCase() === 'PAID' && remainingBefore <= 0 && !allowExtra) {
      throw new Error(
        `Invoice #${existing.invoice_no} is already PAID (Rs. 0 balance remaining). Use Edit Payment to modify it or enable Extra Payment.`
      );
    }

    if (!allowExtra) {
      const { data: recentTxs } = await supabase
        .from('payment_transactions')
        .select('id, amount_paid, created_at')
        .eq('invoice_id', input.invoiceId)
        .order('created_at', { ascending: false })
        .limit(3);
      const nowMs = Date.now();
      const dup = (recentTxs || []).find((tx: any) => {
        const amt = Number(tx?.amount_paid || 0);
        const ms = tx?.created_at ? new Date(tx.created_at).getTime() : 0;
        return Math.abs(amt - effectiveAmountPaid) < 0.01 && ms > 0 && nowMs - ms <= 15_000;
      });
      if (dup) {
        throw new Error(
          `Duplicate payment blocked: Rs. ${effectiveAmountPaid} for Invoice #${existing.invoice_no} was already recorded moments ago.`
        );
      }
    }

    const newPaidTotal = previousPaid + effectiveAmountPaid;
    const remaining = totalAmount - newPaidTotal;
    const newStatus: 'PAID' | 'PARTIAL' = remaining <= 0 ? 'PAID' : 'PARTIAL';
    const finalPaidAmount = remaining <= 0 && !allowExtra ? totalAmount : newPaidTotal;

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
        invoiceDueDateRaw: existing.due_date || null,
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

    notifyExpensesLedgerUpdated();
    return {
      success: true,
      invoice: updatedInv || { ...existing, ...working },
      paymentTransaction: txData || null,
      paymentDate: cleanYmd,
      paidAt: paidAtIso,
    };
  } finally {
    inFlightClientInvoicePay.delete(input.invoiceId);
  }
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
          notifyExpensesLedgerUpdated();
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

    notifyExpensesLedgerUpdated();
    return { paymentDate: cleanYmd, paidAt: paidAtIso };
  }

  if (params.txId) {
    await updatePaymentTransactionViaApi({
      txId: params.txId,
      paymentDateYmd: cleanYmd,
    });
    return { paymentDate: cleanYmd, paidAt: paidAtIso };
  }

  throw new Error('Missing invoice or payment transaction identifier.');
}

export interface UpdatePaymentTransactionInput {
  txId: string;
  amountPaid?: number;
  paymentMode?: string;
  paymentDateYmd?: string;
  collectedById?: string | null;
  collectedByName?: string | null;
  notes?: string;
  expiryDateYmd?: string | null;
  editReason?: string;
}

export interface PaymentTransactionRollbackSummary {
  rolledBack?: boolean;
  updated?: boolean;
  restoredExpiryYmd?: string | null;
  restoredStatus?: string | null;
  mikrotikSynced?: boolean;
}

async function adjustAgentCashClientFallback(
  collectorId: string | null | undefined,
  delta: number
): Promise<void> {
  const cid = String(collectorId || '').trim();
  if (!cid || !Number.isFinite(delta) || Math.abs(delta) < 0.001) return;
  try {
    const { data: row } = await supabase
      .from('portal_users')
      .select('id, role, cash_in_hand')
      .eq('id', cid)
      .maybeSingle();
    if (row && String((row as any).role || '').toUpperCase() === 'AGENT') {
      const cur = Number((row as any).cash_in_hand) || 0;
      await supabase
        .from('portal_users')
        .update({ cash_in_hand: Math.max(0, cur + delta) })
        .eq('id', row.id);
    }
  } catch {}
}

/**
 * Full Edit for a single row in `payment_transactions` (amount, method, receipt date, collector, notes,
 * and optional subscriber expiry adjustment), recalculating the linked invoice and agent cash_in_hand.
 */
export async function updatePaymentTransactionViaApi(
  input: UpdatePaymentTransactionInput
): Promise<{
  success: boolean;
  data?: any;
  invoice?: any;
  rollback?: PaymentTransactionRollbackSummary | null;
}> {
  const txId = String(input.txId || '').trim();
  if (!txId) throw new Error('Missing payment transaction ID.');

  const body: Record<string, any> = {};
  if (input.amountPaid !== undefined) {
    const amt = Number(input.amountPaid);
    if (!Number.isFinite(amt) || amt <= 0) {
      throw new Error('Payment amount must be greater than 0.');
    }
    body.amount_paid = amt;
  }
  if (input.paymentMode !== undefined) {
    body.payment_mode = input.paymentMode;
    body.payment_method = input.paymentMode;
  }
  if (input.paymentDateYmd !== undefined) {
    const cleanDate = input.paymentDateYmd.trim().slice(0, 10);
    if (!isValidYmdDate(cleanDate)) {
      throw new Error('Valid Payment Received Date (YYYY-MM-DD) is required.');
    }
    body.payment_date = cleanDate;
  }
  if (input.collectedById !== undefined) body.collected_by_id = input.collectedById;
  if (input.collectedByName !== undefined) body.collected_by_name = input.collectedByName;
  if (input.notes !== undefined) body.notes = input.notes;
  if (input.expiryDateYmd !== undefined && input.expiryDateYmd !== null && String(input.expiryDateYmd).trim() !== '') {
    const cleanExp = String(input.expiryDateYmd).trim().slice(0, 10);
    if (!isValidYmdDate(cleanExp)) {
      throw new Error('Valid Expiry Date (YYYY-MM-DD) is required.');
    }
    body.expiry_date = cleanExp;
  }
  if (input.editReason) body.edit_reason = input.editReason;

  try {
    const res = await fetch(`/api/payment-transactions/${encodeURIComponent(txId)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...buildPortalAuthHeaders(),
      },
      body: JSON.stringify(body),
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      const json = await res.json();
      if (res.ok && json?.success) {
        notifyExpensesLedgerUpdated();
        return {
          success: true,
          data: json.data,
          invoice: json.invoice || null,
          rollback: json.rollback || null,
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

  // Fallback direct Supabase sync
  const { data: existingTx, error: fetchErr } = await supabase
    .from('payment_transactions')
    .select('*')
    .eq('id', txId)
    .maybeSingle();
  if (fetchErr || !existingTx) {
    throw new Error(fetchErr?.message || 'Payment transaction not found.');
  }

  const txPatch: Record<string, any> = {};
  if (body.amount_paid !== undefined) txPatch.amount_paid = body.amount_paid;
  if (body.payment_mode !== undefined) {
    txPatch.payment_mode = normalizePaymentTransactionMode(body.payment_mode);
  }
  if (body.payment_date !== undefined) {
    txPatch.payment_date = pktYmdToIsoTimestamp(body.payment_date);
  }
  if (body.collected_by_id !== undefined) txPatch.collected_by_id = body.collected_by_id;
  if (body.collected_by_name !== undefined) txPatch.collected_by_name = body.collected_by_name;
  if (body.notes !== undefined) txPatch.notes = body.notes;

  let updatedTx: any = existingTx;
  if (Object.keys(txPatch).length > 0) {
    const { data, error } = await supabase
      .from('payment_transactions')
      .update(txPatch)
      .eq('id', txId)
      .select('*')
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (data) updatedTx = data;
  }

  const oldAmt = Number(existingTx.amount_paid) || 0;
  const newAmt = body.amount_paid !== undefined ? Number(body.amount_paid) : oldAmt;
  const oldCid = existingTx.collected_by_id || null;
  const newCid = body.collected_by_id !== undefined ? body.collected_by_id : oldCid;
  if (oldCid && newCid && oldCid === newCid) {
    await adjustAgentCashClientFallback(oldCid, newAmt - oldAmt);
  } else {
    if (oldCid) await adjustAgentCashClientFallback(oldCid, -oldAmt);
    if (newCid) await adjustAgentCashClientFallback(newCid, newAmt);
  }

  let updatedInv: any = null;
  if (existingTx.invoice_id) {
    const { data: linkedInv } = await supabase
      .from('invoices')
      .select('*')
      .eq('id', existingTx.invoice_id)
      .maybeSingle();
    if (linkedInv) {
      const { data: siblings } = await supabase
        .from('payment_transactions')
        .select('id, amount_paid, payment_date, created_at')
        .eq('invoice_id', linkedInv.id);
      const list = Array.isArray(siblings) ? siblings : [updatedTx];
      const totalPaid = list.reduce((s, r: any) => s + (Number(r?.amount_paid) || 0), 0);
      const invAmt = Number(linkedInv.amount) || 0;
      const nextStatus =
        totalPaid >= invAmt && invAmt > 0 ? 'PAID' : totalPaid > 0 ? 'PARTIAL' : 'DUE';
      const sorted = [...list].sort((a: any, b: any) =>
        String(b?.payment_date || b?.created_at || '').localeCompare(
          String(a?.payment_date || a?.created_at || '')
        )
      );
      const latestYmd =
        body.payment_date ||
        toPktDateKey(sorted[0]?.payment_date || sorted[0]?.created_at) ||
        normalizeToYmd(linkedInv.payment_date);
      const { data: updInv } = await supabase
        .from('invoices')
        .update({
          paid_amount: totalPaid,
          status: nextStatus,
          ...(latestYmd ? { payment_date: latestYmd, paid_at: pktYmdToIsoTimestamp(latestYmd) } : {}),
        })
        .eq('id', linkedInv.id)
        .select('*')
        .maybeSingle();
      updatedInv = updInv || linkedInv;
    }
  }

  let rollbackSummary: PaymentTransactionRollbackSummary | null = null;
  const subUsername = String(existingTx.subscriber_username || '').trim().toLowerCase();
  if (body.expiry_date && subUsername) {
    const todayPkt = getTodayPktDateKey();
    const isExp = body.expiry_date < todayPkt;
    await supabase
      .from('portal_users')
      .update({
        expiry_date: `${body.expiry_date}T14:00:00+05:00`,
        next_billing_date: body.expiry_date,
        account_status: isExp ? 'EXPIRED' : 'ACTIVE',
        billing_status: isExp ? 'SUSPENDED_EXPIRED' : 'ACTIVE',
        is_suspended: isExp,
      })
      .ilike('username', subUsername);
    rollbackSummary = {
      rolledBack: true,
      restoredExpiryYmd: body.expiry_date,
      restoredStatus: isExp ? 'EXPIRED' : 'ACTIVE',
    };
  }

  notifyExpensesLedgerUpdated();
  return { success: true, data: updatedTx, invoice: updatedInv, rollback: rollbackSummary };
}

/**
 * Deletes a single `payment_transactions` row via `DELETE /api/payment-transactions/:id` (with
 * direct-Supabase fallback), recalculates the linked invoice, reconciles collector cash_in_hand,
 * and rolls back subscriber expiry_date whenever the invoice reverts or a duplicate payment had
 * double-extended validity.
 */
export async function deletePaymentTransactionViaApi(txId: string): Promise<{
  success: boolean;
  invoice?: any;
  rollback?: PaymentTransactionRollbackSummary | null;
}> {
  const cleanId = String(txId || '').trim();
  if (!cleanId) throw new Error('Missing payment transaction ID.');

  try {
    const res = await fetch(`/api/payment-transactions/${encodeURIComponent(cleanId)}`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        ...buildPortalAuthHeaders(),
      },
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      const json = await res.json();
      if (res.ok && json?.success) {
        notifyExpensesLedgerUpdated();
        return {
          success: true,
          invoice: json.invoice || null,
          rollback: json.rollback || null,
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

  // Fallback direct Supabase sync
  const { data: existingTx, error: fetchErr } = await supabase
    .from('payment_transactions')
    .select('*')
    .eq('id', cleanId)
    .maybeSingle();
  if (fetchErr || !existingTx) {
    throw new Error(fetchErr?.message || 'Payment transaction not found.');
  }

  const { error: delErr } = await supabase.from('payment_transactions').delete().eq('id', cleanId);
  if (delErr) throw new Error(delErr.message);

  const deletedAmt = Number(existingTx.amount_paid) || 0;
  if (existingTx.collected_by_id && deletedAmt > 0) {
    await adjustAgentCashClientFallback(existingTx.collected_by_id, -deletedAmt);
  }

  let updatedInv: any = null;
  let rollbackSummary: PaymentTransactionRollbackSummary | null = null;
  const cleanUser = String(existingTx.subscriber_username || '').trim().toLowerCase();

  if (existingTx.invoice_id) {
    const { data: linkedInv } = await supabase
      .from('invoices')
      .select('*')
      .eq('id', existingTx.invoice_id)
      .maybeSingle();
    if (linkedInv) {
      const { data: remTxs } = await supabase
        .from('payment_transactions')
        .select('id, amount_paid, payment_date, created_at')
        .eq('invoice_id', linkedInv.id);
      const remList = Array.isArray(remTxs) ? remTxs : [];
      const remPaid = remList.reduce((s, r: any) => s + (Number(r?.amount_paid) || 0), 0);
      const invAmt = Number(linkedInv.amount) || 0;
      const wasPaid = String(linkedInv.status || '').toUpperCase() === 'PAID';
      const nextStatus =
        remPaid >= invAmt && invAmt > 0 ? 'PAID' : remPaid > 0 ? 'PARTIAL' : 'DUE';
      const sorted = [...remList].sort((a: any, b: any) =>
        String(b?.payment_date || b?.created_at || '').localeCompare(
          String(a?.payment_date || a?.created_at || '')
        )
      );
      const latestYmd = sorted[0]
        ? toPktDateKey(sorted[0].payment_date || sorted[0].created_at)
        : null;

      const invPatch: Record<string, any> = {
        paid_amount: remPaid,
        status: nextStatus,
        payment_date: latestYmd,
        paid_at: latestYmd ? pktYmdToIsoTimestamp(latestYmd) : null,
      };

      if (cleanUser && wasPaid && nextStatus !== 'PAID') {
        const { data: subRow } = await supabase
          .from('portal_users')
          .select('id, installation_date, created_at, billing_anchor_day, expiry_date, next_billing_date')
          .ilike('username', cleanUser)
          .limit(1)
          .maybeSingle();
        const curExp = normalizeToYmd((subRow as any)?.expiry_date || (subRow as any)?.next_billing_date);
        const anchor = resolveInstallationAnchorDay({
          installationDate: (subRow as any)?.installation_date,
          billingAnchorDay: (subRow as any)?.billing_anchor_day || linkedInv.cycle_day,
          createdAt: (subRow as any)?.created_at,
          expiryDate: curExp || linkedInv.due_date,
        });
        const targetYmd =
          normalizeToYmd(linkedInv.previous_expiry_date) ||
          subtractOneCalendarMonth(curExp || normalizeToYmd(linkedInv.due_date) || getTodayPktDateKey(), anchor);
        const isExp = targetYmd < getTodayPktDateKey();
        if (subRow?.id) {
          await supabase
            .from('portal_users')
            .update({
              expiry_date: `${targetYmd}T14:00:00+05:00`,
              next_billing_date: targetYmd,
              account_status: isExp ? 'EXPIRED' : 'ACTIVE',
              billing_status: isExp ? 'SUSPENDED_EXPIRED' : 'ACTIVE',
              is_suspended: isExp,
            })
            .eq('id', subRow.id);
        }
        invPatch.previous_expiry_date = null;
        invPatch.previous_status = null;
        invPatch.next_due_date = null;
        invPatch.due_date = targetYmd;
        rollbackSummary = {
          rolledBack: Boolean(subRow?.id),
          restoredExpiryYmd: targetYmd,
          restoredStatus: isExp ? 'EXPIRED' : 'ACTIVE',
        };
      }

      const { data: updInv } = await supabase
        .from('invoices')
        .update(invPatch)
        .eq('id', linkedInv.id)
        .select('*')
        .maybeSingle();
      updatedInv = updInv || { ...linkedInv, ...invPatch };
    }
  }

  notifyExpensesLedgerUpdated();
  return { success: true, invoice: updatedInv, rollback: rollbackSummary };
}

