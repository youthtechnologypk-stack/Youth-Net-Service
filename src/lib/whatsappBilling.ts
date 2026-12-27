import {
  PaymentAccountType,
  SupabaseInvoice,
  SupabasePaymentAccount,
  SupabasePortalUser,
  SupabaseWhatsappBillingConfig,
  computeNetBillingAmounts,
  resolveSubscriberDiscountAmount,
  supabase,
} from '../services/supabaseClient';
import { parseFlexibleDate } from './dateFilter';
import {
  resolveSubscriberAnniversaryNextDue,
} from './anniversaryBilling';
import { getActiveTenantProfile } from './tenantState';
import { computeSubscriberPreviousArrears } from './billingArrears';
import {
  extractMaterialChargesFromInvoice,
  resolvePackagePriceFromInvoice,
} from './materialCharges';

export const DEFAULT_SUPPORT_WHATSAPP = '+923234193599';
export const WHATSAPP_CONFIG_STORAGE_KEY = 'youthnet_whatsapp_billing_config';
export const WHATSAPP_CONFIG_UPDATED_EVENT = 'youthnet_whatsapp_config_updated';

export const PAYMENT_ACCOUNT_TYPES: Array<{ value: PaymentAccountType; label: string }> = [
  { value: 'BANK', label: 'Bank Account (IBAN)' },
  { value: 'JAZZCASH', label: 'JazzCash Mobile Wallet' },
  { value: 'EASYPAISA', label: 'EasyPaisa Mobile Wallet' },
  { value: 'RAST', label: 'Raast ID' },
];

let configTableUnavailable = false;

export function getDefaultWhatsappConfig(): SupabaseWhatsappBillingConfig {
  return {
    support_whatsapp: DEFAULT_SUPPORT_WHATSAPP,
    cloud_api_enabled: false,
    webhook_url: '',
    phone_number_id: '',
    auto_remind_days_before: 3,
  };
}

export function loadLocalWhatsappConfig(): SupabaseWhatsappBillingConfig {
  const fallback = getDefaultWhatsappConfig();
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(WHATSAPP_CONFIG_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return {
      ...fallback,
      ...parsed,
      support_whatsapp: (parsed?.support_whatsapp || '').trim() || DEFAULT_SUPPORT_WHATSAPP,
    };
  } catch {
    return fallback;
  }
}

export async function fetchWhatsappBillingConfig(): Promise<SupabaseWhatsappBillingConfig> {
  const local = loadLocalWhatsappConfig();
  if (configTableUnavailable) return local;

  try {
    const { data, error } = await supabase
      .from('whatsapp_billing_config')
      .select('*')
      .limit(1)
      .maybeSingle();

    if (error) {
      if (error.code === 'PGRST205' || error.message?.includes('schema cache')) {
        configTableUnavailable = true;
      }
      return local;
    }

    if (data) {
      const merged: SupabaseWhatsappBillingConfig = {
        ...local,
        ...(data as SupabaseWhatsappBillingConfig),
        support_whatsapp:
          ((data as any).support_whatsapp || '').trim() || DEFAULT_SUPPORT_WHATSAPP,
      };
      try {
        localStorage.setItem(WHATSAPP_CONFIG_STORAGE_KEY, JSON.stringify(merged));
      } catch {}
      return merged;
    }
  } catch {
    // Graceful fallback to local config
  }
  return local;
}

export async function saveWhatsappBillingConfig(
  nextConfig: SupabaseWhatsappBillingConfig
): Promise<{ savedTo: 'supabase' | 'local'; config: SupabaseWhatsappBillingConfig }> {
  const normalized: SupabaseWhatsappBillingConfig = {
    ...getDefaultWhatsappConfig(),
    ...nextConfig,
    support_whatsapp: (nextConfig.support_whatsapp || '').trim() || DEFAULT_SUPPORT_WHATSAPP,
    updated_at: new Date().toISOString(),
  };

  try {
    localStorage.setItem(WHATSAPP_CONFIG_STORAGE_KEY, JSON.stringify(normalized));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(WHATSAPP_CONFIG_UPDATED_EVENT, { detail: normalized }));
    }
  } catch {}

  if (!configTableUnavailable) {
    try {
      const payload = {
        support_whatsapp: normalized.support_whatsapp,
        cloud_api_enabled: Boolean(normalized.cloud_api_enabled),
        webhook_url: normalized.webhook_url || null,
        phone_number_id: normalized.phone_number_id || null,
        auto_remind_days_before: Number(normalized.auto_remind_days_before) || 3,
        updated_at: normalized.updated_at,
      };

      if (normalized.id) {
        const { error } = await supabase
          .from('whatsapp_billing_config')
          .update(payload)
          .eq('id', normalized.id);
        if (!error) return { savedTo: 'supabase', config: normalized };
      } else {
        const { data: existing } = await supabase
          .from('whatsapp_billing_config')
          .select('id')
          .limit(1)
          .maybeSingle();

        if (existing?.id) {
          const { error } = await supabase
            .from('whatsapp_billing_config')
            .update(payload)
            .eq('id', existing.id);
          if (!error) {
            const withId = { ...normalized, id: existing.id };
            localStorage.setItem(WHATSAPP_CONFIG_STORAGE_KEY, JSON.stringify(withId));
            return { savedTo: 'supabase', config: withId };
          }
        } else {
          const { data: inserted, error } = await supabase
            .from('whatsapp_billing_config')
            .insert([payload])
            .select()
            .maybeSingle();
          if (!error && inserted) {
            const withId = { ...normalized, ...(inserted as SupabaseWhatsappBillingConfig) };
            localStorage.setItem(WHATSAPP_CONFIG_STORAGE_KEY, JSON.stringify(withId));
            return { savedTo: 'supabase', config: withId };
          }
        }
      }
    } catch {
      // Fall back to local storage silently
    }
  }

  return { savedTo: 'local', config: normalized };
}

export async function fetchPaymentAccounts(): Promise<SupabasePaymentAccount[]> {
  try {
    const { data, error } = await supabase
      .from('payment_accounts')
      .select('*')
      .order('created_at', { ascending: true });

    if (error) {
      console.warn('fetchPaymentAccounts error:', error.message);
      return [];
    }
    return (data as SupabasePaymentAccount[]) || [];
  } catch (err) {
    console.error('fetchPaymentAccounts failed:', err);
    return [];
  }
}

/**
 * Formats Pakistani / international phone strings cleanly for https://wa.me/<digits>
 */
export function formatWhatsAppPhone(phone?: string | null): string {
  const digits = (phone || '').replace(/[^\d]/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) return digits.slice(2);
  if (digits.startsWith('03') && digits.length >= 11) return `92${digits.slice(1)}`;
  if (digits.startsWith('3') && digits.length === 10) return `92${digits}`;
  if (digits === '92') return '';
  return digits;
}

/**
 * Formats phone strings cleanly for tel:<number> URIs in Android Dialer / TWA wrappers
 */
export function formatTelPhone(phone?: string | null): string {
  const raw = (phone || '').trim();
  if (!raw) return '';
  const hasPlus = raw.startsWith('+');
  const digits = raw.replace(/[^\d]/g, '');
  if (!digits) return '';
  return hasPlus ? `+${digits}` : digits;
}

export function buildWhatsAppUrl(phone: string | null | undefined, messageText: string): string {
  const cleanPhone = formatWhatsAppPhone(phone);
  const encoded = encodeURIComponent(messageText);
  if (!messageText) {
    return cleanPhone ? `https://wa.me/${cleanPhone}` : 'https://wa.me/';
  }
  return cleanPhone
    ? `https://wa.me/${cleanPhone}?text=${encoded}`
    : `https://wa.me/?text=${encoded}`;
}

/**
 * Opens https://wa.me/... via a real external anchor click (target="_blank", rel="noopener noreferrer")
 * so Android TWA / Chrome Custom Tabs / APK wrappers trigger the OS App Link / Intent directly
 * into the native WhatsApp app instead of trapping a popup or getting blocked by window.open.
 */
export function openExternalWhatsAppUrl(url: string): void {
  if (typeof document === 'undefined' || !url) return;
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer external';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export function openWhatsAppLink(phone: string | null | undefined, messageText: string): void {
  const url = buildWhatsAppUrl(phone, messageText);
  openExternalWhatsAppUrl(url);
}

/**
 * Returns local calendar days remaining from today (0 = today, 1 = tomorrow, ..., -1 = yesterday).
 */
export function computeDaysUntilDate(dateStr?: string | null): number | null {
  const parsed = parseFlexibleDate(dateStr);
  if (!parsed) return null;
  const targetMidnight = new Date(
    parsed.getFullYear(),
    parsed.getMonth(),
    parsed.getDate(),
    0,
    0,
    0,
    0
  ).getTime();

  const now = new Date();
  const todayMidnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    0,
    0,
    0,
    0
  ).getTime();

  return Math.round((targetMidnight - todayMidnight) / 86_400_000);
}

export function formatPaymentAccountsBulletList(
  accounts: SupabasePaymentAccount[]
): string {
  const activeAccounts = (accounts || []).filter((a) => a.is_active !== false);
  if (activeAccounts.length === 0) {
    return '• Please contact NOC Support for online bank/wallet account details.';
  }
  return activeAccounts
    .map(
      (acc) =>
        `• *${acc.provider_name}:* ${acc.account_number_or_iban} (Title: ${acc.account_title})`
    )
    .join('\n');
}

export function buildPreExpiryReminderMessage(params: {
  fullName: string;
  username: string;
  packageSpeed: string;
  daysRemaining: number;
  expiryDate: string;
  invoiceNo: string;
  amountDue: number;
  baseAmount?: number;
  materialCharges?: number;
  discountAmount?: number;
  previousArrears?: number;
  activePaymentAccounts: SupabasePaymentAccount[];
  supportWhatsapp?: string | null;
}): string {
  const tenant = getActiveTenantProfile();
  const brandName = tenant.company_name || 'Youth Net Service';
  const supportNo =
    (params.supportWhatsapp || '').trim() || tenant.helpline_phone || DEFAULT_SUPPORT_WHATSAPP;
  const accountsBlock = formatPaymentAccountsBulletList(params.activePaymentAccounts);
  const netPayable = Math.max(0, Math.round(Number(params.amountDue || 0)));
  const prevArrears = Math.max(0, Math.round(Number(params.previousArrears || 0)));
  const totalPayable = netPayable + prevArrears;
  const discountAmt = Math.max(0, Math.round(Number(params.discountAmount || 0)));
  const materialAmt = Math.max(0, Math.round(Number(params.materialCharges || 0)));
  const baseAmt =
    Number(params.baseAmount) > 0
      ? materialAmt > 0 && Math.abs(Number(params.baseAmount) - netPayable) < 1 && netPayable > materialAmt
        ? Math.max(0, netPayable - materialAmt)
        : Math.round(Number(params.baseAmount))
      : materialAmt > 0
        ? Math.max(0, netPayable - materialAmt + discountAmt)
        : discountAmt > 0
          ? netPayable + discountAmt
          : netPayable;

  const amountLines: string[] = [];
  if (materialAmt > 0) {
    amountLines.push(`*Monthly Package:* Rs. ${baseAmt.toLocaleString()}`);
    amountLines.push(`*Material Charges:* Rs. ${materialAmt.toLocaleString()}`);
    if (discountAmt > 0) {
      amountLines.push(`*Discount:* -Rs. ${discountAmt.toLocaleString()}`);
    }
    if (prevArrears > 0) {
      amountLines.push(`*Previous Balance:* Rs. ${prevArrears.toLocaleString()}`);
    }
    amountLines.push(`*Total Payable:* Rs. ${totalPayable.toLocaleString()}`);
  } else {
    let breakdownLine = '';
    if (prevArrears > 0 && discountAmt > 0) {
      breakdownLine = `\n*Billing Breakdown:* Package: Rs. ${baseAmt.toLocaleString()} - Discount: Rs. ${discountAmt.toLocaleString()} = Current Bill: Rs. ${netPayable.toLocaleString()} | Prev Balance: Rs. ${prevArrears.toLocaleString()} | Total Payable: Rs. ${totalPayable.toLocaleString()}`;
    } else if (prevArrears > 0) {
      breakdownLine = `\n*Billing Breakdown:* Current Bill: Rs. ${netPayable.toLocaleString()} | Prev Balance: Rs. ${prevArrears.toLocaleString()} | Total Payable: Rs. ${totalPayable.toLocaleString()}`;
    } else if (discountAmt > 0) {
      breakdownLine = `\n*Billing Breakdown:* Package: Rs. ${baseAmt.toLocaleString()} | Discount: Rs. ${discountAmt.toLocaleString()} | Net Payable: Rs. ${netPayable.toLocaleString()}`;
    }
    amountLines.push(`*Total Payable:* Rs. ${totalPayable.toLocaleString()}${breakdownLine}`);
  }

  return `*${brandName.toUpperCase()} — Billing & Expiry Reminder* 🌐
Dear *${params.fullName}* (\`${params.username}\`),
Your *${params.packageSpeed}* internet package will expire in *${params.daysRemaining} day(s)* on *${params.expiryDate}*.

*Invoice #:* ${params.invoiceNo}
${amountLines.join('\n')}

*Online Payment Accounts:*
${accountsBlock}

Please share payment screenshot on *${supportNo}* after transfer to avoid service interruption.
— *${brandName} NOC* (\`${supportNo}\`)`;
}

export function buildInstantPaymentReceiptMessage(params: {
  fullName: string;
  username: string;
  invoiceNo: string;
  amountPaid: number;
  totalAmount: number;
  baseAmount?: number;
  materialCharges?: number;
  remainingBalance: number;
  paymentMethod?: string | null;
  collectorName?: string | null;
  nextExpiryDate?: string | null;
  activePaymentAccounts: SupabasePaymentAccount[];
  supportWhatsapp?: string | null;
}): string {
  const tenant = getActiveTenantProfile();
  const brandName = tenant.company_name || 'Youth Net Service';
  const supportNo =
    (params.supportWhatsapp || '').trim() || tenant.helpline_phone || DEFAULT_SUPPORT_WHATSAPP;
  const isSettled = params.remainingBalance <= 0;
  const statusLabel = isSettled ? 'PAID IN FULL (ACTIVE)' : 'PARTIAL PAYMENT RECEIVED';
  const accountsBlock = formatPaymentAccountsBulletList(params.activePaymentAccounts);
  const materialAmt = Math.max(0, Math.round(Number(params.materialCharges || 0)));
  const totalAmt = Math.max(0, Math.round(Number(params.totalAmount || 0)));
  const pkgPrice =
    Number(params.baseAmount) > 0
      ? materialAmt > 0 && Math.abs(Number(params.baseAmount) - totalAmt) < 1 && totalAmt > materialAmt
        ? Math.max(0, totalAmt - materialAmt)
        : Math.round(Number(params.baseAmount))
      : Math.max(0, totalAmt - materialAmt);

  const renewalOrBalanceSection = isSettled
    ? `*Next Expiry (+1 Month):* ${params.nextExpiryDate || 'Extended +1 Calendar Month'}`
    : `*Remaining Balance:* Rs. ${Number(params.remainingBalance || 0).toLocaleString()}

*Online Payment Accounts (For Remaining Balance):*
${accountsBlock}`;

  const materialBreakdownLines =
    materialAmt > 0
      ? `*Monthly Package:* Rs. ${pkgPrice.toLocaleString()}\n*Material Charges:* Rs. ${materialAmt.toLocaleString()}\n`
      : '';

  return `*${brandName.toUpperCase()} — Official Payment Receipt* ✅
Dear *${params.fullName}* (\`${params.username}\`),
Thank you! Your broadband payment has been recorded.

*Invoice #:* ${params.invoiceNo}
${materialBreakdownLines}*Total Paid:* Rs. ${Number(params.amountPaid || 0).toLocaleString()}
*Total Billed:* Rs. ${totalAmt.toLocaleString()}
*Status:* ${statusLabel}
*Method:* ${params.paymentMethod || 'Cash Handover'}
*Collector:* ${params.collectorName || `${brandName} NOC`}
${renewalOrBalanceSection}

For billing queries or screenshots, contact WhatsApp *${supportNo}*.
— *${brandName} NOC* (\`${supportNo}\`)`;
}

export interface PreExpiryReminderItem {
  key: string;
  username: string;
  fullName: string;
  phone: string;
  area: string;
  packageSpeed: string;
  expiryDate: string;
  daysRemaining: number;
  invoiceId?: string;
  invoiceNo: string;
  /** Current cycle net payable amount */
  amountDue: number;
  baseAmount: number;
  materialCharges?: number;
  discountAmount: number;
  /** Sum of prior unpaid/partial invoices before this cycle */
  previousArrears: number;
  /** Current cycle net + previousArrears */
  totalPayableWithArrears: number;
  accountStatus: string;
}

/**
 * Builds the 3-day pre-expiry reminder queue (0 <= daysRemaining <= 3)
 * by combining active portal_users subscribers and unpaid invoices,
 * while accurately carrying forward any prior unpaid/partial arrears.
 */
export function buildPreExpiryReminderQueue(params: {
  subscribers: SupabasePortalUser[];
  invoices: SupabaseInvoice[];
  maxDays?: number;
}): PreExpiryReminderItem[] {
  const { subscribers, invoices, maxDays = 3 } = params;
  const subByUsername: Record<string, SupabasePortalUser> = {};
  for (const sub of subscribers || []) {
    const uname = (sub.username || '').trim().toLowerCase();
    if (uname) subByUsername[uname] = sub;
  }

  // Group all unpaid/partial invoices per subscriber
  const unpaidListByUsername: Record<string, SupabaseInvoice[]> = {};
  for (const inv of invoices || []) {
    const uname = (inv.subscriber_username || '').trim().toLowerCase();
    if (!uname) continue;
    const total = Number(inv.amount) || 0;
    const paid = Number(inv.paid_amount) || 0;
    const balance = Math.max(0, total - paid);
    const status = (inv.status || '').toUpperCase();
    if (status === 'PAID' || status === 'CANCELLED' || balance <= 0) continue;

    if (!unpaidListByUsername[uname]) unpaidListByUsername[uname] = [];
    unpaidListByUsername[uname].push(inv);
  }

  for (const list of Object.values(unpaidListByUsername)) {
    list.sort((a, b) => String(a.due_date || '').localeCompare(String(b.due_date || '')));
  }

  const seenUsers = new Set<string>();
  const queue: PreExpiryReminderItem[] = [];

  for (const sub of subscribers || []) {
    if (sub.role !== 'CLIENT') continue;
    const uname = (sub.username || '').trim().toLowerCase();
    if (!uname || seenUsers.has(uname)) continue;
    seenUsers.add(uname);

    const statusUpper = (sub.account_status || 'ACTIVE').toUpperCase();
    const userUnpaidList = unpaidListByUsername[uname] || [];

    // Prefer an unpaid invoice whose due date falls in the [0, maxDays] reminder window
    // so overdue prior-month invoices don't hide an active subscriber's current cycle reminder.
    const windowUnpaidInv = userUnpaidList.find((inv) => {
      const d = computeDaysUntilDate(inv.due_date);
      return d !== null && d >= 0 && d <= maxDays;
    });

    if (statusUpper !== 'ACTIVE' && !windowUnpaidInv) continue;

    const userInvoices = (invoices || []).filter(
      (i) => String(i.subscriber_username || '').trim().toLowerCase() === uname
    );
    const { nextBillingDate } = resolveSubscriberAnniversaryNextDue(sub, userInvoices);
    const targetDate = windowUnpaidInv?.due_date || nextBillingDate;
    const daysRemaining = computeDaysUntilDate(targetDate);
    if (daysRemaining === null || daysRemaining < 0 || daysRemaining > maxDays) continue;

    const subBase =
      Number((sub as any).commercial_rate) > 0
        ? Number((sub as any).commercial_rate)
        : Number(sub.monthly_fee) || 0;
    const subDiscount = resolveSubscriberDiscountAmount(sub);

    let amountDue = 0;
    let baseAmount = subBase;
    let materialCharges = 0;
    let discountAmount = 0;

    if (windowUnpaidInv) {
      amountDue = Math.max(
        0,
        (Number(windowUnpaidInv.amount) || 0) - (Number(windowUnpaidInv.paid_amount) || 0)
      );
      materialCharges = Math.round(extractMaterialChargesFromInvoice(windowUnpaidInv as any));
      const invDiscount = Math.max(0, Number((windowUnpaidInv as any).discount_amount) || 0);
      if (invDiscount > 0) {
        discountAmount = invDiscount;
        baseAmount = resolvePackagePriceFromInvoice(
          windowUnpaidInv as any,
          Number(windowUnpaidInv.amount) || 0,
          materialCharges
        );
      } else if (
        subDiscount > 0 &&
        subBase > 0 &&
        materialCharges === 0 &&
        Math.round(Number(windowUnpaidInv.amount) || 0) === Math.max(0, Math.round(subBase - subDiscount))
      ) {
        discountAmount = subDiscount;
        baseAmount = subBase;
      } else {
        discountAmount = 0;
        baseAmount = resolvePackagePriceFromInvoice(
          windowUnpaidInv as any,
          Number(windowUnpaidInv.amount) || 0,
          materialCharges
        );
      }
    } else {
      const calc = computeNetBillingAmounts(subBase, subDiscount);
      amountDue = calc.netAmount;
      baseAmount = calc.baseAmount;
      discountAmount = calc.discountAmount;
    }

    const { previousArrears } = computeSubscriberPreviousArrears({
      subscriberUsername: uname,
      invoices: userUnpaidList,
      excludeInvoiceId: windowUnpaidInv?.id,
      excludeInvoiceNo: windowUnpaidInv?.invoice_no,
      targetDueDateYmd: targetDate,
      targetCreatedAt: windowUnpaidInv?.created_at,
    });
    const totalPayableWithArrears = Math.max(0, Math.round(amountDue + previousArrears));

    queue.push({
      key: `sub-${sub.id}-${uname}`,
      username: sub.username,
      fullName: sub.full_name || sub.username,
      phone: sub.phone || '',
      area: sub.area || 'Central Zone',
      packageSpeed: sub.package_speed || sub.package_profile_name || 'Fiber Broadband',
      expiryDate: targetDate || '',
      daysRemaining,
      invoiceId: windowUnpaidInv?.id,
      invoiceNo: windowUnpaidInv?.invoice_no || 'UPCOMING-RENEWAL',
      amountDue,
      baseAmount,
      materialCharges: materialCharges > 0 ? materialCharges : undefined,
      discountAmount,
      previousArrears,
      totalPayableWithArrears,
      accountStatus: statusUpper,
    });
  }

  // Also check unpaid invoices whose subscriber might not be in the subscribers slice
  for (const [uname, invList] of Object.entries(unpaidListByUsername)) {
    if (seenUsers.has(uname)) continue;
    const inv = invList.find((item) => {
      const d = computeDaysUntilDate(item.due_date);
      return d !== null && d >= 0 && d <= maxDays;
    });
    if (!inv) continue;
    const daysRemaining = computeDaysUntilDate(inv.due_date);
    if (daysRemaining === null || daysRemaining < 0 || daysRemaining > maxDays) continue;
    const sub = subByUsername[uname];
    const amountDue = Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0));
    const invDiscount = Math.max(0, Number((inv as any).discount_amount) || 0);
    const invMaterialCharges = Math.round(extractMaterialChargesFromInvoice(inv as any));
    const invBase = resolvePackagePriceFromInvoice(
      inv as any,
      Number(inv.amount) || 0,
      invMaterialCharges
    );

    const { previousArrears } = computeSubscriberPreviousArrears({
      subscriberUsername: uname,
      invoices: invList,
      excludeInvoiceId: inv.id,
      excludeInvoiceNo: inv.invoice_no,
      targetDueDateYmd: inv.due_date,
      targetCreatedAt: inv.created_at,
    });

    queue.push({
      key: `inv-${inv.id}`,
      username: inv.subscriber_username,
      fullName: sub?.full_name || inv.subscriber_username,
      phone: sub?.phone || '',
      area: sub?.area || 'Central Zone',
      packageSpeed: sub?.package_speed || 'Fiber Broadband',
      expiryDate: inv.due_date,
      daysRemaining,
      invoiceId: inv.id,
      invoiceNo: inv.invoice_no,
      amountDue,
      baseAmount: invBase,
      materialCharges: invMaterialCharges > 0 ? invMaterialCharges : undefined,
      discountAmount: invDiscount,
      previousArrears,
      totalPayableWithArrears: Math.max(0, Math.round(amountDue + previousArrears)),
      accountStatus: (sub?.account_status || 'ACTIVE').toUpperCase(),
    });
  }

  return queue.sort((a, b) => a.daysRemaining - b.daysRemaining);
}
