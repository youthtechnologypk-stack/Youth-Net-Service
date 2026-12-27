import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  DEFAULT_TENANT_ID,
  getActiveTenantId,
  hasTableMissingTenantColumn,
  isMissingTenantIdColumnError,
  markTableMissingTenantColumn,
} from '../lib/tenantState';

const DEFAULT_SUPABASE_URL = 'https://qstqegwpibztpirncpga.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY = 'sb_publishable_Ce_QIF3wHFISjJtTiYGY-Q_qs6miPTU';

/**
 * Normalizes a Supabase URL from env vars (strips wrapping quotes, angle/square brackets,
 * or markdown link syntax like `[https://...](https://...)`) and validates HTTP(S) protocol.
 */
export function normalizeSupabaseUrl(raw: unknown, fallback = DEFAULT_SUPABASE_URL): string {
  const str = String(raw ?? '').trim();
  if (!str) return fallback;

  const mdLinkMatch = str.match(/\((https?:\/\/[^\s)]+)\)/i);
  const unwrapped = (
    mdLinkMatch
      ? mdLinkMatch[1]
      : str.replace(/^[\s"'`[\]<>()]+|[\s"'`[\]<>()]+$/g, '')
  ).trim();

  try {
    const parsed = new URL(unwrapped);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return unwrapped.replace(/\/+$/, '');
    }
  } catch {
    // Fall through to fallback
  }

  return fallback;
}

export const SUPABASE_URL = normalizeSupabaseUrl(
  typeof import.meta !== 'undefined' ? import.meta.env?.VITE_SUPABASE_URL : undefined,
  DEFAULT_SUPABASE_URL
);
export const SUPABASE_ANON_KEY =
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_ANON_KEY
    ? String(import.meta.env.VITE_SUPABASE_ANON_KEY).trim().replace(/^["']|["']$/g, '')
    : '') || DEFAULT_SUPABASE_ANON_KEY;

/**
 * Unscoped raw Supabase client used ONLY for:
 * - Global authentication lookup (`portal_users` login across all tenants)
 * - Super Admin `tenants` registry & cross-tenant SaaS analytics
 */
export const unscopedSupabase: SupabaseClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
  },
  realtime: {
    params: {
      eventsPerSecond: 10,
    },
  },
});

export const TENANT_SCOPED_TABLES = new Set<string>([
  'portal_users',
  'invoices',
  'package_tariffs',
  'olt_devices',
  'daily_expenses',
  'isp_expenses',
  'isp_commission_payouts',
  'field_material_logs',
  'client_session_logs',
  'subscriber_session_logs',
  'system_settings',
  'mikrotik_routers',
  'tickets',
  'payment_transactions',
  'recovery_ledger',
  'agent_cash_transactions',
  'agent_commissions',
  'inventory_items',
  'inventory_purchases',
  'inventory_sales',
  'vendors',
  'vendor_transactions',
  'whatsapp_logs',
  'app_settings',
  'payment_accounts',
  'expiry_audit_logs',
  'reseller_tariffs',
  'reseller_wallet_ledger',
  'gis_olts',
  'gis_nodes',
  'gis_cables',
  'fiber_nodes',
  'fiber_routes',
  'network_areas',
]);

interface RecordedCall {
  method: string;
  args: any[];
}

function stampPayloadWithTenant(
  table: string,
  payload: any,
  tenantId: string,
  includeTenantColumn: boolean
): any {
  const transformRow = (row: any) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const next: Record<string, any> = { ...row };
    if (includeTenantColumn && !next.tenant_id) {
      next.tenant_id = tenantId;
    }
    if (!includeTenantColumn && 'tenant_id' in next) {
      delete next.tenant_id;
    }
    // Isolate singleton 'global' system_settings key per non-default ISP tenant
    if (
      table === 'system_settings' &&
      tenantId !== DEFAULT_TENANT_ID &&
      next.id === 'global'
    ) {
      next.id = `global:${tenantId}`;
    }
    return next;
  };
  return Array.isArray(payload) ? payload.map(transformRow) : transformRow(payload);
}

function executeTenantScopedChain(
  rawClient: SupabaseClient,
  table: string,
  calls: RecordedCall[],
  tenantId: string,
  applyTenantScope: boolean
): Promise<any> {
  let builder: any = rawClient.from(table);
  let primaryOp: 'select' | 'insert' | 'upsert' | 'update' | 'delete' | null = null;
  let tenantFilterApplied = false;
  let hasExplicitOrFilter = false;

  for (const c of calls) {
    if (c.method === 'or') hasExplicitOrFilter = true;
  }

  for (const call of calls) {
    const { method, args } = call;
    if (!primaryOp && (method === 'select' || method === 'insert' || method === 'upsert' || method === 'update' || method === 'delete')) {
      primaryOp = method;
    }

    if (method === 'insert' || method === 'upsert') {
      const [payload, ...rest] = args;
      const stamped = stampPayloadWithTenant(table, payload, tenantId, applyTenantScope);
      builder = builder[method](stamped, ...rest);
      continue;
    }

    if (method === 'update') {
      const [payload, ...rest] = args;
      const cleaned =
        !applyTenantScope && payload && typeof payload === 'object' && 'tenant_id' in payload
          ? (() => {
              const copy = { ...payload };
              delete copy.tenant_id;
              return copy;
            })()
          : payload;
      builder = builder.update(cleaned, ...rest);
      if (applyTenantScope && !tenantFilterApplied) {
        tenantFilterApplied = true;
        builder =
          tenantId === DEFAULT_TENANT_ID && !hasExplicitOrFilter
            ? builder.or(`tenant_id.eq.${DEFAULT_TENANT_ID},tenant_id.is.null`)
            : builder.eq('tenant_id', tenantId);
      }
      continue;
    }

    if (method === 'delete') {
      builder = builder.delete(...args);
      if (applyTenantScope && !tenantFilterApplied) {
        tenantFilterApplied = true;
        builder =
          tenantId === DEFAULT_TENANT_ID && !hasExplicitOrFilter
            ? builder.or(`tenant_id.eq.${DEFAULT_TENANT_ID},tenant_id.is.null`)
            : builder.eq('tenant_id', tenantId);
      }
      continue;
    }

    if (method === 'select') {
      builder = builder.select(...args);
      if (applyTenantScope && primaryOp === 'select' && !tenantFilterApplied) {
        tenantFilterApplied = true;
        builder =
          tenantId === DEFAULT_TENANT_ID && !hasExplicitOrFilter
            ? builder.or(`tenant_id.eq.${DEFAULT_TENANT_ID},tenant_id.is.null`)
            : builder.eq('tenant_id', tenantId);
      }
      continue;
    }

    // Scope singleton `system_settings` id='global' for non-default tenants
    if (
      table === 'system_settings' &&
      tenantId !== DEFAULT_TENANT_ID &&
      method === 'eq' &&
      args[0] === 'id' &&
      args[1] === 'global'
    ) {
      builder = builder.eq('id', `global:${tenantId}`);
      continue;
    }

    builder = builder[method](...args);
  }

  return Promise.resolve(builder);
}

function createTenantQueryProxy(rawClient: SupabaseClient, table: string): any {
  const calls: RecordedCall[] = [];

  const run = async () => {
    const tenantId = getActiveTenantId();
    const shouldScope = !hasTableMissingTenantColumn(table);
    const result = await executeTenantScopedChain(rawClient, table, calls, tenantId, shouldScope);

    // Graceful backward compatibility if live DB has not applied the tenant_id SQL migration yet
    if (shouldScope && result?.error && isMissingTenantIdColumnError(result.error)) {
      markTableMissingTenantColumn(table);
      return executeTenantScopedChain(rawClient, table, calls, tenantId, false);
    }
    return result;
  };

  const proxy: any = new Proxy(
    {},
    {
      get(_target, prop: string | symbol) {
        if (prop === 'then') {
          return (onFulfilled?: any, onRejected?: any) => run().then(onFulfilled, onRejected);
        }
        if (prop === 'catch') {
          return (onRejected?: any) => run().catch(onRejected);
        }
        if (prop === 'finally') {
          return (onFinally?: any) => run().finally(onFinally);
        }
        return (...args: any[]) => {
          calls.push({ method: String(prop), args });
          return proxy;
        };
      },
    }
  );

  return proxy;
}

/**
 * Tenant-Guarded Supabase Client.
 * Automatically attaches `tenant_id` filtering on SELECT/UPDATE/DELETE and stamps `tenant_id`
 * on INSERT/UPSERT across all operational ISP tables.
 */
export const supabase: SupabaseClient = new Proxy(unscopedSupabase, {
  get(target, prop, receiver) {
    if (prop === 'from') {
      return (table: string) => {
        const cleanTable = String(table || '').trim().toLowerCase();
        if (TENANT_SCOPED_TABLES.has(cleanTable)) {
          return createTenantQueryProxy(target, cleanTable);
        }
        return target.from(table);
      };
    }
    const value = Reflect.get(target, prop, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

export interface SupabasePortalUser {
  id: string;
  tenant_id?: string | null;
  username: string;
  password?: string;
  billing_group_id?: string | null;
  account_label?: string | null;
  role: 'SUPER_ADMIN' | 'ADMIN' | 'MANAGER' | 'AGENT' | 'CLIENT' | 'DEALER' | 'SUB_DEALER';
  full_name: string;
  phone: string;
  area: string;
  cnic?: string | null;
  address?: string | null;
  base_salary?: number;
  cash_in_hand?: number;
  advance_balance?: number;
  account_status?: 'ACTIVE' | 'EXPIRED' | 'SUSPENDED';
  package_speed?: string | null;
  package_volume_gb?: number | null;
  monthly_fee?: number | null;
  commercial_rate?: number | null;
  package_rate?: number | null;
  scheduled_plan?: string | null;
  credit_balance?: number | null;
  discount_amount?: number | null;
  onu_device_model?: string | null;
  onu_mac?: string | null;
  onu_pon_serial?: string | null;
  fiber_box_location?: string | null;
  drop_wire_meters?: number | null;
  patch_cord_qty?: number | null;
  installation_date?: string | null;
  billing_day?: number | null;
  billing_anchor_day?: number | null;
  billing_cycle_mode?: 'fixed_day' | 'rolling_31' | string | null;
  next_billing_date?: string | null;
  expiry_date?: string | null;
  commission_rate?: number | null;
  package_name?: string | null;
  package_profile_name?: string | null;
  original_package_profile?: string | null;
  billing_status?: 'ACTIVE' | 'REMINDER_SENT' | 'GRACE_PERIOD' | 'SUSPENDED_EXPIRED' | string | null;
  is_suspended?: boolean | null;
  shifted_to_next_month?: boolean | null;
  grace_until?: string | null;
  grace_ends_at?: string | null;
  last_reminder_cycle?: string | null;
  suspended_at?: string | null;
  last_restored_at?: string | null;
  can_access_gis_map?: boolean | null;
  gis_map_permission?: 'none' | 'view' | 'edit' | string | null;
  permissions?: Record<string, any> | null;
  tier_level?: 'MASTER' | 'DEALER' | 'SUB_DEALER' | string | null;
  parent_dealer_id?: string | null;
  dealer_id?: string | null;
  sub_dealer_id?: string | null;
  created_by_id?: string | null;
  wallet_balance?: number | null;
  credit_limit?: number | null;
  bandwidth_pool_cap_mbps?: number | null;
  assigned_pool_mbps?: number | null;
  max_active_users?: number | null;
  can_create_subdealers?: boolean | null;
  company_name?: string | null;
  whatsapp_status?: 'DISCONNECTED' | 'CONNECTING' | 'QR_READY' | 'CONNECTED' | string | null;
  whatsapp_phone?: string | null;
  whatsapp_auto_send?: boolean | null;
  whatsapp_support_phone?: string | null;
  allow_subdealer_whatsapp?: boolean | null;
  created_at?: string;
}

export type WhatsAppEventType =
  | 'PROVISION_WELCOME'
  | 'PORTAL_CREDENTIALS'
  | 'INVOICE_GENERATED'
  | 'PRE_EXPIRY_3D'
  | 'GRACE_PERIOD_3D'
  | 'AUTO_SUSPENSION'
  | 'PAYMENT_RESTORED'
  | 'AGENT_PAYMENT_RECEIPT'
  | 'COMPLAINT_CREATED_CLIENT'
  | 'COMPLAINT_CREATED_GROUP'
  | 'COMPLAINT_ASSIGNED_AGENT'
  | 'COMPLAINT_RESOLVED_CLIENT'
  | 'CUSTOM_MESSAGE'
  | 'MANUAL_TEST';

export interface SupabaseWhatsappLog {
  id: string;
  sender_portal_user_id?: string | null;
  sender_company_name: string;
  sender_phone?: string | null;
  sender_tier?: string | null;
  subscriber_id?: string | null;
  subscriber_username?: string | null;
  recipient_phone: string;
  dealer_id?: string | null;
  sub_dealer_id?: string | null;
  event_type: WhatsAppEventType | string;
  message_body: string;
  status: 'SENT' | 'FAILED' | 'SKIPPED' | string;
  error_message?: string | null;
  created_at: string;
}

export interface SupabaseResellerTariff {
  id: string;
  reseller_id: string;
  profile_name: string;
  wholesale_price: number;
  retail_price: number;
  updated_by?: string | null;
  updated_at?: string;
  created_at?: string;
}

export type ResellerWalletTxType =
  | 'RECHARGE'
  | 'SUBDEALER_TRANSFER'
  | 'USER_ACTIVATION'
  | 'RENEWAL_DEDUCTION'
  | 'REFUND'
  | 'ADJUSTMENT';

export interface SupabaseResellerWalletLedger {
  id: string;
  reseller_id: string;
  reseller_name?: string | null;
  reseller_username?: string | null;
  tx_type: ResellerWalletTxType;
  amount: number;
  balance_before?: number | null;
  balance_after: number;
  subscriber_username?: string | null;
  profile_name?: string | null;
  counterparty_reseller_id?: string | null;
  performed_by?: string | null;
  notes?: string | null;
  created_at?: string;
}

export interface SupabaseInvoice {
  id: string;
  invoice_no: string;
  subscriber_id?: string | null;
  subscriber_username: string;
  billing_group_id?: string | null;
  dealer_id?: string | null;
  sub_dealer_id?: string | null;
  created_by_id?: string | null;
  assigned_agent_id?: string | null;
  assigned_agent_name?: string | null;
  package_profile?: string | null;
  package_name?: string | null;
  amount: number;
  base_amount?: number | null;
  material_charges?: number | null;
  discount_amount?: number | null;
  net_amount?: number | null;
  auto_generated?: boolean | null;
  paid_amount?: number;
  status: 'DUE' | 'PARTIAL' | 'PAID' | 'OVERDUE' | 'UNPAID';
  due_date: string;
  next_due_date?: string | null;
  previous_expiry_date?: string | null;
  previous_status?: string | null;
  billing_month?: string | null;
  cycle_day: number;
  shifted_to_next_month?: boolean | null;
  notes?: string | null;
  payment_date?: string | null;
  paid_at?: string | null;
  created_at?: string;
}

export interface SupabaseInvoiceItem {
  id?: string;
  invoice_id: string;
  subscriber_id?: string | null;
  subscriber_username?: string | null;
  account_label?: string | null;
  item_type: 'monthly_package' | 'material_charge' | string;
  description: string;
  amount: number;
  quantity?: number | null;
  unit_price?: number | null;
  source_table?: string | null;
  source_id?: string | null;
  created_at?: string;
}

export const DISCOUNT_AND_AUTOBILLING_MIGRATION_SQL = `-- Per-Subscriber Monthly Discount, Consolidated Billing Groups, Invoice Items & Automated Pre-Expiry Billing Schema Migration
ALTER TABLE public.portal_users
  ADD COLUMN IF NOT EXISTS discount_amount NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS billing_group_id TEXT,
  ADD COLUMN IF NOT EXISTS account_label TEXT;

CREATE INDEX IF NOT EXISTS idx_portal_users_billing_group_id
  ON public.portal_users (billing_group_id);

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS billing_group_id TEXT,
  ADD COLUMN IF NOT EXISTS billing_month TEXT,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS base_amount NUMERIC,
  ADD COLUMN IF NOT EXISTS material_charges NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discount_amount NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS net_amount NUMERIC,
  ADD COLUMN IF NOT EXISTS auto_generated BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS shifted_to_next_month BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS payment_date DATE,
  ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS next_due_date DATE,
  ADD COLUMN IF NOT EXISTS previous_expiry_date DATE,
  ADD COLUMN IF NOT EXISTS previous_status TEXT;

CREATE TABLE IF NOT EXISTS public.invoice_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  subscriber_id UUID,
  subscriber_username TEXT,
  account_label TEXT,
  item_type TEXT NOT NULL CHECK (item_type IN ('monthly_package', 'material_charge')),
  description TEXT NOT NULL,
  amount NUMERIC NOT NULL DEFAULT 0,
  quantity NUMERIC DEFAULT 1,
  unit_price NUMERIC,
  source_table TEXT,
  source_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice_id
  ON public.invoice_items (invoice_id);
CREATE INDEX IF NOT EXISTS idx_invoice_items_subscriber_username
  ON public.invoice_items (subscriber_username);

ALTER TABLE public.invoice_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "allow_all_invoice_items" ON public.invoice_items;
CREATE POLICY "allow_all_invoice_items"
  ON public.invoice_items FOR ALL TO anon, authenticated
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.invoice_items TO anon, authenticated, service_role;

ALTER TABLE public.subscriber_inventory_logs
  ADD COLUMN IF NOT EXISTS invoice_id UUID,
  ADD COLUMN IF NOT EXISTS invoice_no TEXT;

ALTER TABLE public.field_material_logs
  ADD COLUMN IF NOT EXISTS subscriber_id UUID,
  ADD COLUMN IF NOT EXISTS subscriber_username TEXT,
  ADD COLUMN IF NOT EXISTS unit_cost NUMERIC,
  ADD COLUMN IF NOT EXISTS amount NUMERIC,
  ADD COLUMN IF NOT EXISTS is_billed BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS invoice_id UUID,
  ADD COLUMN IF NOT EXISTS billed_to_invoice_id UUID,
  ADD COLUMN IF NOT EXISTS invoice_no TEXT;

NOTIFY pgrst, 'reload schema';`;

export function resolveSubscriberDiscountAmount(subscriber?: Record<string, any> | null): number {
  if (!subscriber || typeof subscriber !== 'object') return 0;
  const raw =
    subscriber.discount_amount ??
    subscriber.permissions?.monthly_discount ??
    0;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.round(num * 100) / 100 : 0;
}

export function computeNetBillingAmounts(baseRateInput: number, discountInput: number): {
  baseAmount: number;
  discountAmount: number;
  netAmount: number;
} {
  const baseAmount = Math.max(0, Number.isFinite(Number(baseRateInput)) ? Number(baseRateInput) : 0);
  const rawDiscount = Math.max(0, Number.isFinite(Number(discountInput)) ? Number(discountInput) : 0);
  const discountAmount = Math.min(baseAmount, rawDiscount);
  const netAmount = Math.max(0, baseAmount - rawDiscount);
  return { baseAmount, discountAmount: rawDiscount, netAmount };
}

export interface SupabasePaymentTransaction {
  id?: string;
  invoice_id: string;
  subscriber_username: string;
  collected_by_id?: string | null;
  collected_by_name?: string | null;
  amount_paid: number;
  payment_mode?: string;
  payment_method?: string;
  payment_date?: string;
  notes?: string;
  previous_amount?: number | null;
  edited_by?: string | null;
  edited_at?: string | null;
  edit_reason?: string | null;
  created_at?: string;
}

export interface SupabaseRecoveryLedgerRow {
  id: string;
  invoice_id?: string | null;
  subscriber_username?: string | null;
  agent_id?: string | null;
  agent_name?: string | null;
  amount: number;
  payment_method: string;
  collected_at: string;
  remarks?: string | null;
  previous_amount?: number | null;
  edited_by?: string | null;
  edited_at?: string | null;
  edit_reason?: string | null;
  created_at?: string;
}

export interface SupabaseTicket {
  id: string;
  ticket_no: string;
  subscriber_username: string;
  assigned_agent_id?: string | null;
  assigned_agent_name?: string | null;
  issue: string;
  priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  status: 'OPEN' | 'RESOLVED';
  created_at?: string;
}

export interface SupabaseSubscriberInventoryLog {
  id?: string;
  subscriber_username: string;
  item_name: string;
  quantity: number;
  unit_cost: number;
  added_to_invoice?: boolean;
  invoice_id?: string | null;
  invoice_no?: string | null;
  installed_by_agent_name?: string | null;
  created_at?: string;
}

export interface SupabaseSubscriberSessionLog {
  id?: string;
  subscriber_username: string;
  session_id?: string | null;
  ip_address?: string | null;
  mac_address?: string | null;
  uptime_duration?: string | null;
  uptime_seconds?: number | null;
  bytes_in: number;
  bytes_out: number;
  session_status?: 'ACTIVE' | 'DISCONNECTED' | 'RECONNECTED' | 'KICKED' | string | null;
  disconnect_reason?: string | null;
  connected_at?: string | null;
  recorded_at?: string;
  disconnected_at?: string | null;
}

export interface SupabaseAgentCashTransaction {
  id?: string;
  agent_id: string;
  agent_name?: string | null;
  agent_username?: string | null;
  amount: number;
  transaction_type: 'CASH_HANDOVER' | 'ADVANCE_TAKEN' | 'ADVANCE_RETURN' | 'SALARY_PAYOUT' | string;
  received_by?: string | null;
  notes?: string | null;
  previous_amount?: number | null;
  edited_by?: string | null;
  edited_at?: string | null;
  edit_reason?: string | null;
  created_at?: string;
}

export interface SupabaseUpstreamCapacityConfig {
  id: string;
  provider_name: string;
  total_dedicated_mbps: number;
  contention_ratio: number;
  warning_threshold_pct: number;
  critical_threshold_pct: number;
  wan_interface_name: string;
  updated_at?: string;
}

export type IspExpenseCategory =
  | 'UPSTREAM_BANDWIDTH'
  | 'FIBER_HARDWARE'
  | 'POWER_SOLAR_UPS'
  | 'FIELD_MAINTENANCE'
  | 'OFFICE_RENT_UTILS'
  | 'AGENT_COMMISSION'
  | 'OTHER';

export type IspExpensePaymentMethod =
  | 'BANK_TRANSFER'
  | 'CASH'
  | 'JAZZCASH_EASYPAISA';

export interface SupabaseIspExpense {
  id?: string;
  tenant_id?: string | null;
  expense_category: IspExpenseCategory | string;
  category?: string | null;
  title: string;
  vendor_or_payee?: string | null;
  amount: number;
  payment_method: IspExpensePaymentMethod | string;
  expense_date: string;
  notes?: string | null;
  recorded_by?: string | null;
  created_at?: string;
}

export interface SupabaseIspCommissionPayout {
  id?: string;
  tenant_id?: string | null;
  agent_name: string;
  agent_username?: string | null;
  amount: number;
  status: 'PAID' | 'UNPAID' | string;
  payout_date: string;
  notes?: string | null;
  created_at?: string;
}

export type PaymentAccountType = 'BANK' | 'JAZZCASH' | 'EASYPAISA' | 'RAST';

export interface SupabasePaymentAccount {
  id: string;
  account_type: PaymentAccountType | string;
  provider_name: string;
  account_title: string;
  account_number_or_iban: string;
  is_active: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface SupabaseWhatsappBillingConfig {
  id?: string;
  company_name?: string | null;
  support_whatsapp: string;
  cloud_api_enabled?: boolean;
  webhook_url?: string | null;
  phone_number_id?: string | null;
  auto_remind_days_before?: number;
  bot_enabled?: boolean;
  webhook_verify_token?: string | null;
  ai_bot_system_prompt?: string | null;
  api_gateway_url?: string | null;
  api_token?: string | null;
  auto_api_enabled?: boolean;
  updated_at?: string;
}

export interface SupabaseWhatsappBotSession {
  id: string;
  sender_phone: string;
  subscriber_username?: string | null;
  conversation_state?: string | null;
  last_message_in?: string | null;
  last_bot_reply?: string | null;
  created_ticket_no?: string | null;
  updated_at?: string;
}

export type ExpirySuspensionMode = 'EXPIRED_PROFILE' | 'DISABLE_SECRET';
export type SubscriberBillingStatus =
  | 'ACTIVE'
  | 'REMINDER_SENT'
  | 'GRACE_PERIOD'
  | 'SUSPENDED_EXPIRED';

export interface SupabaseIspBillingSettings {
  id: number;
  expiry_ppp_profile: string;
  suspension_mode: ExpirySuspensionMode | string;
  grace_hours: number;
  cutoff_time_pkt: string;
  jazzcash_title?: string | null;
  jazzcash_number?: string | null;
  easypaisa_title?: string | null;
  easypaisa_number?: string | null;
  bank_name?: string | null;
  bank_account_title?: string | null;
  bank_iban?: string | null;
  google_maps_api_key?: string | null;
  updated_at?: string;
}

export type ExpiryAuditActionType =
  | 'REMINDER_3D'
  | 'ENTERED_GRACE'
  | 'SUSPENDED_16_POOL'
  | 'DISABLED_SECRET'
  | 'RESTORED_ON_PAYMENT'
  | 'GRACE_EXTENDED'
  | 'GRACE_REMOVED'
  | 'SHIFTED_NEXT_MONTH';

export type ExpiryTriggeredBy = 'CRON_2PM' | 'ADMIN' | 'AGENT_PAYMENT_SYNC';

export interface SupabaseExpiryAuditLog {
  id?: string;
  subscriber_id?: string | null;
  username: string;
  action_type: ExpiryAuditActionType | string;
  previous_profile?: string | null;
  applied_profile?: string | null;
  triggered_by: ExpiryTriggeredBy | string;
  notes?: string | null;
  created_at?: string;
}

export interface SupabaseWhatsappReminderLog {
  id?: string;
  subscriber_id?: string | null;
  username: string;
  phone?: string | null;
  message_body: string;
  amount_due: number;
  expiry_date?: string | null;
  status: 'QUEUED' | 'SENT' | 'FAILED' | string;
  created_at?: string;
}

export type GisNodeType = 'OLT' | 'DIST_NODE' | 'FOSC_JOINT' | 'FDB_FAT';
export type GisSplitterCategory = 'NONE' | 'PLC_EQUAL' | 'FBT_RATIO';
export type GisSplitterType =
  | 'none'
  | '1:2'
  | '1:4'
  | '1:8'
  | '1:16'
  | '1:32'
  | '90:10'
  | '85:15'
  | '80:20'
  | '70:30'
  | '60:40'
  | '50:50';
export type GisCoreStatus =
  | 'Feed / Splitter'
  | 'Through / Pass'
  | 'Free / Dark'
  | 'Dead / High Loss';
export type GisCoreUsageType =
  | 'SPLITTER_FEED'
  | 'PASS_THROUGH_AREA'
  | 'FREE_SPARE'
  | 'DEAD_FAULT';
export type GisSpliceStatus = 'Straight Splice' | 'Cross Splice' | 'Cut / Dead';
export type GisPortStatus = 'ACTIVE' | 'FREE' | 'FAULTY';
export type SplitterUtilizationType =
  | 'CLIENT_ONT'
  | 'DOWNSTREAM_AREA_FEED'
  | 'CASCADED_SPLITTER'
  | 'FREE_PORT'
  | 'FAULTY';

export interface GisLatLng {
  lat: number;
  lng: number;
}

export interface GisSpliceEntry {
  coreIn: number;
  coreOut: number;
  status: GisSpliceStatus;
  note?: string;
}

export type GisCoreLedgerStatus = 'ACTIVE' | 'SPARE' | 'RESERVED' | 'FAULTY';
export type GisCableTypeCode = 'DROP' | '2C' | '4C' | '6C' | '8C' | '12C' | '24C' | '48C';

export interface GisCoreEntry {
  coreNumber: number;
  tubeNumber: number;
  tubeColorName: string;
  tubeColorHex: string;
  coreColorName: string;
  coreColorHex: string;
  status: GisCoreStatus;
  core_status?: GisCoreLedgerStatus;
  usage_type?: GisCoreUsageType;
  origin_olt_id?: string | null;
  origin_pon_port_id?: string | null;
  origin_olt_label?: string;
  source_signal?: string;
  assigned_splitter_node_id?: string | null;
  forwarded_to_area?: string;
  destination_target?: string;
  optical_power_dbm?: string;
  remarks?: string;
  destinationNote?: string;
  assignedNodeId?: string | null;
}

export type OltPonMode = 'GPON' | 'EPON';
export type OltSfpClass = 'B+' | 'C+' | 'C++' | 'C+++' | 'CUSTOM';
export type OltPonPortStatus = 'ACTIVE' | 'SPARE' | 'FAULT';

export interface SupabaseGisOlt {
  id: string;
  name: string;
  vendor_model?: string | null;
  pon_mode: OltPonMode;
  total_pon_ports: 2 | 4 | 8 | 16;
  mgmt_ip?: string | null;
  area_name?: string | null;
  lat?: number | null;
  lng?: number | null;
  status: 'ONLINE' | 'OFFLINE';
  notes?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface SupabaseGisOltPonPort {
  id: string;
  olt_id: string;
  port_number: number;
  port_label?: string | null;
  sfp_class: OltSfpClass;
  tx_power_dbm: number;
  max_onu_limit: number;
  active_onus: number;
  status: OltPonPortStatus;
  updated_at?: string;
}

export interface GisEquipmentHistoryEntry {
  id: string;
  timestamp: string;
  actor: string;
  previous_type: GisNodeType | string;
  previous_label: string;
  previous_ports: number;
  previous_splitter: string;
  new_type: GisNodeType | string;
  new_label: string;
  new_ports: number;
  new_splitter: string;
  reason: string;
  deducted_inventory_item?: string | null;
  returned_inventory_item?: string | null;
  summary: string;
}

export type InternalSplitterInputType = 'INCOMING_CORE' | 'INTERNAL_SPLITTER_LEG';
export type InternalSplitterLegStatus =
  | 'FREE'
  | 'SUBSCRIBER_DROP'
  | 'INTERNAL_CASCADE'
  | 'OUTGOING_CABLE_FEED'
  | 'FAULTY';

export interface InternalSplitterLeg {
  legNumber: number;
  legLabel: string;
  status: InternalSplitterLegStatus;
  subscriber_id?: string | null;
  subscriber_username?: string | null;
  client_label?: string | null;
  target_splitter_id?: string | null;
  target_cable_id?: string | null;
  target_core_number?: number | null;
  target_node_name?: string | null;
  drop_distance_m?: number;
  calculated_output_dbm?: number | null;
}

export interface InternalSplitterUnit {
  id: string;
  label: string;
  splitter_type: GisSplitterType;
  input_source_type: InternalSplitterInputType;
  incoming_cable_id?: string | null;
  incoming_core_number?: number | null;
  parent_splitter_id?: string | null;
  parent_splitter_leg?: number | null;
  calculated_input_dbm?: number | null;
  calculated_output_dbm?: number | null;
  calculated_thru_dbm?: number | null;
  legs: InternalSplitterLeg[];
}

export type CoreSpliceAction =
  | 'FEED_INTERNAL_SPLITTER'
  | 'PASS_THROUGH_JOINT'
  | 'RESERVED_LOCKED'
  | 'SPARE_DARK';

export interface EnclosureCoreSpliceEntry {
  id: string;
  incoming_cable_id: string;
  incoming_core_number: number;
  action: CoreSpliceAction;
  source_olt_id?: string | null;
  source_pon_port_id?: string | null;
  source_pon_label?: string | null;
  source_tx_dbm?: number | null;
  locked_reserved?: boolean;
  forwarded_to_node_id?: string | null;
  forwarded_to_area?: string | null;
  target_splitter_id?: string | null;
  outgoing_cable_id?: string | null;
  outgoing_core_number?: number | null;
  splice_loss_db?: number;
  note?: string;
  calculated_in_dbm?: number | null;
  calculated_out_dbm?: number | null;
}

export interface SupabaseGisNode {
  id: string;
  node_type: GisNodeType;
  olt_id?: string | null;
  pon_port_id?: string | null;
  name: string;
  area_name?: string | null;
  lat: number;
  lng: number;
  tx_power_dbm: number;
  splitter_category?: GisSplitterCategory;
  splitter_type: GisSplitterType;
  total_ports: number;
  box_capacity?: number;
  feed_cable_id?: string | null;
  feed_core_number?: number | null;
  feed_core_pair?: string | null;
  calculated_input_dbm?: number | null;
  calculated_output_dbm?: number | null;
  calculated_ont_rx_dbm?: number | null;
  tray_capacity: number;
  loss_per_splice: number;
  splice_tray_json: GisSpliceEntry[];
  internal_splitters?: InternalSplitterUnit[];
  core_splices?: EnclosureCoreSpliceEntry[];
  equipment_history?: GisEquipmentHistoryEntry[];
  notes?: string | null;
  updated_by?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface SupabaseGisCable {
  id: string;
  name?: string | null;
  source_node_id: string;
  target_node_id: string;
  source_olt_id?: string | null;
  source_pon_port_id?: string | null;
  cable_type?: GisCableTypeCode | string;
  cable_cores: 1 | 2 | 4 | 6 | 8 | 12 | 24 | 48;
  distance_meters: number;
  route_coordinates_json: GisLatLng[];
  cores_tia598_json: GisCoreEntry[];
  cores_allocation_json?: GisCoreEntry[];
  notes?: string | null;
  updated_by?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface SupabaseFiberNode {
  id: string;
  node_type: 'OLT' | 'FDB' | 'FAT' | 'JOINT_CLOSURE' | 'POLE';
  name: string;
  lat: number;
  lng: number;
  pon_ports: number;
  box_capacity?: number;
  optical_power_dbm?: number | null;
  address_note?: string | null;
  internal_splitters?: InternalSplitterUnit[];
  core_splices?: EnclosureCoreSpliceEntry[];
  equipment_history?: GisEquipmentHistoryEntry[];
  created_at?: string;
}

export interface SupabaseFiberRoute {
  id: string;
  cable_name: string;
  cable_type: GisCableTypeCode | string;
  core_count: number;
  length_meters: number;
  start_node_id: string;
  start_node_name: string;
  end_node_id: string;
  end_node_name: string;
  waypoints: GisLatLng[];
  core_allocations: GisCoreEntry[];
  notes?: string | null;
  updated_at?: string;
}

export interface SupabaseGisFdbPort {
  id: string;
  fdb_node_id: string;
  port_number: number;
  subscriber_id?: string | null;
  subscriber_username?: string | null;
  client_label?: string | null;
  drop_cable_meters: number;
  rx_power_dbm?: number | null;
  status: GisPortStatus;
  updated_at?: string;
}

export interface SupabaseGisSplitterOutput {
  id: string;
  node_id: string;
  port_number: number;
  leg_label?: string | null;
  utilization_type: SplitterUtilizationType;
  subscriber_id?: string | null;
  subscriber_username?: string | null;
  client_name_manual?: string | null;
  target_area_or_node?: string | null;
  drop_distance_m: number;
  estimated_rx_dbm?: number | null;
  updated_at?: string;
}

// ============================================================================
// ERP UPGRADE: FIELD AGENT COMMISSIONS, HARDWARE INVENTORY & VENDOR LEDGER
// ============================================================================
export type AgentCommissionStatus = 'UNPAID' | 'PAID';

export interface SupabaseAgentCommission {
  id: string;
  agent_id: string;
  agent_name: string;
  subscriber_id?: string | null;
  subscriber_username: string;
  client_name: string;
  package_name: string;
  commission_amount: number;
  status: AgentCommissionStatus;
  paid_at?: string | null;
  ledger_entry_id?: string | null;
  notes?: string | null;
  created_at?: string;
}

export type InventoryItemCategory =
  | 'ROUTER_ONT'
  | 'PATCH_CORD'
  | 'FDB_SPLITTER'
  | 'CAT6_CABLE'
  | 'FIBER_CABLE'
  | 'ACCESSORY';

export interface SupabaseInventoryItem {
  id: string;
  item_name: string;
  category: InventoryItemCategory | string;
  unit: string;
  avg_purchase_cost: number;
  default_sale_price: number;
  stock_qty: number;
  low_stock_alert: number;
  updated_at?: string;
}

export interface SupabaseVendor {
  id: string;
  vendor_name: string;
  company_name?: string | null;
  phone?: string | null;
  total_purchased: number;
  total_paid: number;
  balance_payable: number;
  created_at?: string;
}

export type VendorTransactionType = 'PURCHASE_BILL' | 'PAYMENT_PAID' | 'ADJUSTMENT';

export interface SupabaseVendorTransaction {
  id: string;
  vendor_id: string;
  tx_type: VendorTransactionType | string;
  amount: number;
  reference_note?: string | null;
  tx_date: string;
}

export type InventoryPurchasePaymentStatus = 'PAID' | 'CREDIT_PAYABLE' | 'PARTIAL';

export interface SupabaseInventoryPurchase {
  id: string;
  item_id: string;
  item_name: string;
  vendor_id?: string | null;
  vendor_name?: string | null;
  qty: number;
  unit_cost: number;
  total_cost: number;
  payment_status: InventoryPurchasePaymentStatus;
  amount_paid: number;
  purchase_date: string;
  notes?: string | null;
}

export type InventorySalePaymentStatus = 'PAID' | 'UNPAID_BILLED';

export interface SupabaseInventorySale {
  id: string;
  item_id: string;
  item_name: string;
  subscriber_username?: string | null;
  customer_name?: string | null;
  sold_by_agent?: string | null;
  qty: number;
  unit_cost_snapshot: number;
  unit_sale_price: number;
  total_sale: number;
  net_profit: number;
  payment_status: InventorySalePaymentStatus;
  sale_date: string;
  notes?: string | null;
}





