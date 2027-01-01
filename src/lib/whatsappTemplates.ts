import { supabase, type WhatsAppEventType } from '../services/supabaseClient';
import { getActiveTenantProfile } from './tenantState';

export type EditableWhatsAppTemplateKey =
  | 'WELCOME_CREDENTIALS'
  | 'INVOICE_GENERATED'
  | 'PRE_EXPIRY_3D'
  | 'GRACE_PERIOD_3D'
  | 'AUTO_SUSPENSION'
  | 'PAYMENT_RECEIPT_CLIENT'
  | 'AGENT_PAYMENT_RECEIPT'
  | 'COMPLAINT_CREATED_CLIENT'
  | 'COMPLAINT_CREATED_GROUP'
  | 'COMPLAINT_RESOLVED_CLIENT'
  | 'OUTAGE_BROADCAST'
  | 'MAINTENANCE_NOTICE'
  | 'SERVICE_RESTORED';

export type WhatsAppTemplateDbId =
  | 'welcome_credentials'
  | 'billing_invoice'
  | 'expiry_reminder'
  | 'grace_period_notice'
  | 'auto_suspension'
  | 'payment_receipt'
  | 'agent_payment_receipt'
  | 'complaint_created_client'
  | 'complaint_created_group'
  | 'complaint_resolved_client'
  | 'outage_broadcast'
  | 'maintenance'
  | 'service_restored';

export interface WhatsAppTemplateRow {
  id: string;
  title: string;
  body: string;
  updated_at: string;
}

export interface WhatsAppTemplateMeta {
  id: WhatsAppTemplateDbId;
  title: string;
  updated_at: string;
  isPersisted: boolean;
}

export interface WhatsAppTemplateDefinition {
  key: EditableWhatsAppTemplateKey;
  dbId: WhatsAppTemplateDbId;
  index: number;
  title: string;
  shortTitle: string;
  recipientLabel: string;
  category: 'ONBOARDING' | 'BILLING' | 'COMPLAINTS' | 'OUTAGE';
  eventTypes: WhatsAppEventType[];
  defaultBody: string;
  description: string;
}

export interface TeamWorkGroupConfig {
  groupJid: string;
  groupName: string;
  inviteLink?: string;
}

export const WHATSAPP_TEMPLATES_STORAGE_KEY = 'youthnet_whatsapp_message_templates_v1';
export const WHATSAPP_TEAM_GROUP_STORAGE_KEY = 'youthnet_whatsapp_team_group_v1';
export const WHATSAPP_TEMPLATES_SETTINGS_KEY = 'whatsapp_message_templates';
export const WHATSAPP_TEAM_GROUP_SETTINGS_KEY = 'whatsapp_team_group_config';

export const WHATSAPP_TEMPLATES_MIGRATION_SQL = `CREATE TABLE IF NOT EXISTS public.whatsapp_templates (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.whatsapp_templates ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "allow_read_whatsapp_templates" ON public.whatsapp_templates;
CREATE POLICY "allow_read_whatsapp_templates" ON public.whatsapp_templates FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "allow_write_whatsapp_templates" ON public.whatsapp_templates;
CREATE POLICY "allow_write_whatsapp_templates" ON public.whatsapp_templates FOR INSERT TO anon, authenticated WITH CHECK (true);
DROP POLICY IF EXISTS "allow_update_whatsapp_templates" ON public.whatsapp_templates;
CREATE POLICY "allow_update_whatsapp_templates" ON public.whatsapp_templates FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);
GRANT ALL ON public.whatsapp_templates TO anon, authenticated, service_role;
NOTIFY pgrst, 'reload schema';`;

export const WHATSAPP_TEMPLATE_PLACEHOLDERS: Array<{
  token: string;
  label: string;
  sample: string;
}> = [
  { token: '{name}', label: 'Client Name', sample: 'Bilal Ahmed' },
  { token: '{client_name}', label: 'Client Name (Alias)', sample: 'Bilal Ahmed' },
  { token: '{pppoe_username}', label: 'PPPoE Username', sample: 'bilal_fiber' },
  { token: '{username}', label: 'Username (Alias)', sample: 'bilal_fiber' },
  { token: '{password}', label: 'Password', sample: 'Yn@4821' },
  { token: '{package}', label: 'Package', sample: '20Mbps-Fiber' },
  { token: '{amount}', label: 'Total Payable Amount (Rs.)', sample: 'Rs. 2,500' },
  { token: '{total_due}', label: 'Total Payable Incl. Arrears (Rs.)', sample: 'Rs. 2,500' },
  { token: '{current_bill}', label: 'Current Cycle Net Bill (Rs.)', sample: 'Rs. 2,500' },
  { token: '{prev_due}', label: 'Previous Unpaid Arrears (Rs.)', sample: 'Rs. 0' },
  { token: '{bill_amount}', label: 'Bill Amount (Total Rs.)', sample: 'Rs. 2,500' },
  { token: '{base_amount}', label: 'Package Base Rate (Rs.)', sample: 'Rs. 3,000' },
  { token: '{package_price}', label: 'Monthly Package Price (Rs.)', sample: 'Rs. 3,000' },
  { token: '{material_charges}', label: 'Material Charges (Rs.)', sample: 'Rs. 500' },
  { token: '{discount_amount}', label: 'Monthly Discount (Rs.)', sample: 'Rs. 500' },
  { token: '{due_date}', label: 'Due Date', sample: '2026-11-28' },
  { token: '{grace_date}', label: 'Grace End Date', sample: '2026-12-01' },
  { token: '{expiry_date}', label: 'Validity / Expiry', sample: '2026-12-26' },
  { token: '{area_or_group}', label: 'Area / Sector / Group', sample: 'Baza Mohallah' },
  { token: '{ETA}', label: 'Estimated Restoration (ETA)', sample: '2 hours' },
  { token: '{start_time}', label: 'Maintenance Start Time', sample: '12:00 AM' },
  { token: '{end_time}', label: 'Maintenance End Time', sample: '03:00 AM' },
  { token: '{ticket_id}', label: 'Ticket ID', sample: 'TKT-8842' },
  { token: '{issue}', label: 'Complaint Issue', sample: 'LOS Red Light on ONT' },
  { token: '{agent_name}', label: 'Recovery Agent', sample: 'Kamran Ali' },
  { token: '{company_name}', label: 'Company Name', sample: 'Youth Net Service' },
  { token: '{helpline}', label: 'Support Helpline', sample: '+923234193599' },
  { token: '{invoice_no}', label: 'Invoice #', sample: 'INV-202611-4821' },
  { token: '{area}', label: 'Area / Node', sample: 'Saddar Node' },
  { token: '{phone}', label: 'Client Phone', sample: '+923001234567' },
  { token: '{address}', label: 'Address', sample: 'House 14, Street 3, Saddar' },
  { token: '{agent_balance}', label: 'Agent Cash Balance', sample: 'Rs. 14,500' },
  { token: '{portal_url}', label: 'Portal Link', sample: 'https://portal.youthtechnology.pk' },
];

export const DEFAULT_WHATSAPP_TEMPLATES: WhatsAppTemplateDefinition[] = [
  {
    key: 'WELCOME_CREDENTIALS',
    dbId: 'welcome_credentials',
    index: 1,
    title: '1. Welcome Account & Credentials',
    shortTitle: 'Welcome & Credentials',
    recipientLabel: 'New Subscriber / Portal User',
    category: 'ONBOARDING',
    eventTypes: ['PROVISION_WELCOME', 'PORTAL_CREDENTIALS'],
    description: 'Sent automatically when creating a new portal account or provisioning a PPPoE broadband user.',
    defaultBody: `*Welcome to {company_name}!*

Dear *{client_name}*,
Your account is now *ACTIVE*.

• *Username:* {username}
• *Password:* {password}
• *Package / Role:* {package}
• *Portal Link:* {portal_url}
• *Valid Until:* {expiry_date}

Please keep your credentials secure.
— *{company_name}*
Support Helpline: {helpline}`,
  },
  {
    key: 'INVOICE_GENERATED',
    dbId: 'billing_invoice',
    index: 2,
    title: '2. Monthly Invoice Generated (Pre-Expiry Bill)',
    shortTitle: 'Monthly Invoice (DUE)',
    recipientLabel: 'Client',
    category: 'BILLING',
    eventTypes: ['INVOICE_GENERATED'],
    description: 'Sent automatically 3 days before expiry or when a monthly DUE invoice is generated (package recharges +1 calendar month once Paid).',
    defaultBody: `*{company_name} — Monthly Bill Issued*

Dear *{client_name}* ({username}),
Your monthly broadband invoice has been generated.

• *Invoice #:* {invoice_no}
• *Package:* {package}
• *Monthly Package:* {package_price}
• *Total Payable:* {amount}
• *Due Date:* {due_date}

Kindly settle your bill on or before *{due_date}* to recharge your connection for *1 calendar month* and avoid automatic movement to the Expiry Pool.
— *{company_name}*
Support Helpline: {helpline}`,
  },
  {
    key: 'PRE_EXPIRY_3D',
    dbId: 'expiry_reminder',
    index: 3,
    title: '3. 3-Day Pre-Expiry Reminder',
    shortTitle: '3-Day Pre-Expiry',
    recipientLabel: 'Client',
    category: 'BILLING',
    eventTypes: ['PRE_EXPIRY_3D'],
    description: 'Sent automatically 3 days before a subscriber billing due date / expiry date.',
    defaultBody: `*{company_name} — Renewal Reminder*

Dear *{client_name}* ({username}),
Your internet package (*{package}*) is due for renewal soon.

• *Amount Due:* {amount}
• *Due / Expiry Date:* {due_date}

Kindly clear your bill before the due date to avoid automatic disconnection.
— *{company_name}*
Support Helpline: {helpline}`,
  },
  {
    key: 'GRACE_PERIOD_3D',
    dbId: 'grace_period_notice',
    index: 4,
    title: '4. Post-Due 3-Day Grace Period Notice',
    shortTitle: '3-Day Grace Period',
    recipientLabel: 'Client',
    category: 'BILLING',
    eventTypes: ['GRACE_PERIOD_3D'],
    description: 'Sent automatically when an unpaid invoice passes its Due Date, granting 3 extra grace days before PPPoE suspension.',
    defaultBody: `*{company_name} — 3-Day Grace Period Notice*

Dear *{client_name}* ({username}),
Your monthly bill due date (*{due_date}*) has passed and your invoice is still unpaid.

To prevent sudden disruption, we have granted you a *3-day extra grace period*.
• *Package:* {package}
• *Amount Due:* {amount}
• *Grace Period Ends:* {grace_date}

Please clear your dues before *{grace_date}* to avoid automatic service suspension.
— *{company_name}*
Support Helpline: {helpline}`,
  },
  {
    key: 'AUTO_SUSPENSION',
    dbId: 'auto_suspension',
    index: 5,
    title: '5. Auto-Suspension Notice',
    shortTitle: 'Auto-Suspension',
    recipientLabel: 'Client',
    category: 'BILLING',
    eventTypes: ['AUTO_SUSPENSION'],
    description: 'Sent automatically after the 3-day grace period expires and MikroTik PPPoE is isolated/disabled.',
    defaultBody: `*{company_name} — Service Temporarily Suspended*

Dear *{client_name}* ({username}),
Your broadband internet connection has been automatically suspended after the 3-day grace period due to unpaid dues.

• *Package:* {package}
• *Outstanding Due:* {amount}

Your connection will be *instantly restored* as soon as payment is received.
— *{company_name}*
Support Helpline: {helpline}`,
  },
  {
    key: 'PAYMENT_RECEIPT_CLIENT',
    dbId: 'payment_receipt',
    index: 6,
    title: '6. Paid Receipt & Monthly Recharge Confirmation (Client)',
    shortTitle: 'Paid Receipt (+1 Month)',
    recipientLabel: 'Client',
    category: 'BILLING',
    eventTypes: ['PAYMENT_RESTORED'],
    description: 'Sent automatically to the client whenever an invoice is marked PAID or a Manual Recharge extends validity by 1 calendar month.',
    defaultBody: `*{company_name} — Paid Receipt & Monthly Recharge Confirmed ✅*

Dear *{client_name}* ({username}),
Thank you! Your payment has been verified and your broadband package has been recharged for *1 calendar month* on your active speed profile.

• *Receipt / Invoice #:* {invoice_no}
• *Active Package:* {package}
• *Monthly Package:* {package_price}
• *Total Paid:* {amount}
• *Payment Method:* {payment_method}
• *Remaining Balance:* {remaining_balance}
• *Valid Until (+1 Month):* {expiry_date}

Thank you for staying connected with *{company_name}*!
Support Helpline: {helpline}`,
  },
  {
    key: 'AGENT_PAYMENT_RECEIPT',
    dbId: 'agent_payment_receipt',
    index: 7,
    title: '7. Agent Cash Collection Confirmation (Recovery Agent)',
    shortTitle: 'Agent Cash Confirmation',
    recipientLabel: 'Recovery Agent',
    category: 'BILLING',
    eventTypes: ['AGENT_PAYMENT_RECEIPT'],
    description: 'Sent simultaneously to the collecting Recovery Agent confirming subscriber payment and updated cash ledger balance.',
    defaultBody: `*{company_name} — Agent Collection Confirmed*

Dear *{agent_name}*,
Your payment collection has been recorded in the billing ledger.

• *Subscriber:* {client_name} ({username})
• *Invoice #:* {invoice_no}
• *Amount Collected:* {amount}
• *Payment Mode:* {payment_method}
• *Updated Cash-in-Hand Balance:* {agent_balance}

— *{company_name}* Accounts Desk`,
  },
  {
    key: 'COMPLAINT_CREATED_CLIENT',
    dbId: 'complaint_created_client',
    index: 8,
    title: '8. New Complaint Confirmation (Client)',
    shortTitle: 'Complaint Created (Client)',
    recipientLabel: 'Client',
    category: 'COMPLAINTS',
    eventTypes: ['COMPLAINT_CREATED_CLIENT'],
    description: 'Sent automatically to the client when a new support/fault complaint ticket is logged.',
    defaultBody: `*{company_name} — Support Ticket Registered*

Dear *{client_name}* ({username}),
We have received your complaint and assigned our technical support team to resolve it promptly.

• *Ticket ID:* {ticket_id}
• *Issue Reported:* {issue}
• *Area / Node:* {area}

We will notify you as soon as your connection is restored.
— *{company_name}*
Support Helpline: {helpline}`,
  },
  {
    key: 'COMPLAINT_CREATED_GROUP',
    dbId: 'complaint_created_group',
    index: 9,
    title: '9. New Complaint Dispatch Alert (Team Work Group)',
    shortTitle: 'Complaint Alert (Team Group)',
    recipientLabel: 'Team WhatsApp Work Group',
    category: 'COMPLAINTS',
    eventTypes: ['COMPLAINT_CREATED_GROUP'],
    description: 'Sent automatically to your configured Team WhatsApp Work Group with full subscriber details for immediate field dispatch.',
    defaultBody: `🚨 *NEW COMPLAINT DISPATCH — {ticket_id}*

• *Client Name:* {client_name}
• *PPPoE Username:* {username}
• *Coverage Area / Node:* {area}
• *Phone Number:* {phone}
• *Address:* {address}
• *Assigned Tech:* {agent_name}
• *Issue Details:* {issue}

Please attend urgently and mark Solved in the Field Portal once fixed.
— *{company_name}* NOC`,
  },
  {
    key: 'COMPLAINT_RESOLVED_CLIENT',
    dbId: 'complaint_resolved_client',
    index: 10,
    title: '10. Complaint Resolved Notice (Client)',
    shortTitle: 'Complaint Solved (Client)',
    recipientLabel: 'Client',
    category: 'COMPLAINTS',
    eventTypes: ['COMPLAINT_RESOLVED_CLIENT'],
    description: 'Sent automatically to the client when their complaint ticket is marked Solved / Resolved.',
    defaultBody: `*{company_name} — Complaint Resolved ✅*

Dear *{client_name}* ({username}),
Your support complaint has been marked *RESOLVED* by our technical team.

• *Ticket ID:* {ticket_id}
• *Issue:* {issue}
• *Resolved By:* {agent_name}

If you still experience any issue, please reply or call our support helpline.
— *{company_name}*
Support Helpline: {helpline}`,
  },
  {
    key: 'OUTAGE_BROADCAST',
    dbId: 'outage_broadcast',
    index: 11,
    title: '11. Fiber Cut / Outage Broadcast',
    shortTitle: 'Fiber Cut / Outage',
    recipientLabel: 'Affected Subscribers (Broadcast)',
    category: 'OUTAGE',
    eventTypes: [],
    description: 'Used in Outage Broadcast for fiber cuts and unplanned outages. Supports {area_or_group} and {ETA}.',
    defaultBody:
      'Dear Customer, there is currently a fiber cut / outage affecting {area_or_group}. Our technical team is working to restore service as soon as possible. Estimated restoration: {ETA}. Thank you for your patience. — Youth Net Service',
  },
  {
    key: 'MAINTENANCE_NOTICE',
    dbId: 'maintenance',
    index: 12,
    title: '12. Scheduled Maintenance Broadcast',
    shortTitle: 'Scheduled Maintenance',
    recipientLabel: 'Affected Subscribers (Broadcast)',
    category: 'OUTAGE',
    eventTypes: [],
    description: 'Used in Outage Broadcast for planned maintenance windows. Supports {area_or_group}, {start_time}, and {end_time}.',
    defaultBody:
      'Dear Customer, scheduled maintenance work will take place in {area_or_group} from {start_time} to {end_time}. Internet service may be temporarily interrupted. — Youth Net Service',
  },
  {
    key: 'SERVICE_RESTORED',
    dbId: 'service_restored',
    index: 13,
    title: '13. Service Restored Broadcast',
    shortTitle: 'Service Restored',
    recipientLabel: 'Affected Subscribers (Broadcast)',
    category: 'OUTAGE',
    eventTypes: [],
    description: 'Used in Outage Broadcast after an outage or maintenance window is resolved. Supports {area_or_group}.',
    defaultBody:
      'Dear Customer, the issue in {area_or_group} has been resolved and services are now restored. Please restart your router if needed. — Youth Net Service',
  },
];

export const DEFAULT_TEMPLATE_MAP: Record<EditableWhatsAppTemplateKey, string> =
  DEFAULT_WHATSAPP_TEMPLATES.reduce((acc, def) => {
    acc[def.key] = def.defaultBody;
    return acc;
  }, {} as Record<EditableWhatsAppTemplateKey, string>);

export const TEMPLATE_KEY_TO_DB_ID: Record<EditableWhatsAppTemplateKey, WhatsAppTemplateDbId> =
  DEFAULT_WHATSAPP_TEMPLATES.reduce((acc, def) => {
    acc[def.key] = def.dbId;
    return acc;
  }, {} as Record<EditableWhatsAppTemplateKey, WhatsAppTemplateDbId>);

export const DB_ID_TO_TEMPLATE_KEY: Record<WhatsAppTemplateDbId, EditableWhatsAppTemplateKey> =
  DEFAULT_WHATSAPP_TEMPLATES.reduce((acc, def) => {
    acc[def.dbId] = def.key;
    return acc;
  }, {} as Record<WhatsAppTemplateDbId, EditableWhatsAppTemplateKey>);

export function getTemplateDefinition(
  keyOrDbId: string
): WhatsAppTemplateDefinition | null {
  const clean = String(keyOrDbId || '').trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  const upper = clean.toUpperCase();
  return (
    DEFAULT_WHATSAPP_TEMPLATES.find(
      (d) => d.key === upper || d.dbId === lower
    ) || null
  );
}

export function getTemplateDbId(keyOrDbId: string): WhatsAppTemplateDbId | null {
  return getTemplateDefinition(keyOrDbId)?.dbId || null;
}

export function getTemplateKeyFromDbId(
  idOrKey: string
): EditableWhatsAppTemplateKey | null {
  return getTemplateDefinition(idOrKey)?.key || null;
}

export function isMissingTemplatesTableError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || err.details || err || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    (msg.includes('whatsapp_templates') && msg.includes('schema cache'))
  );
}

export function formatTemplateSavedTime(iso?: string | null): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  try {
    return dt.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return dt.toISOString().slice(0, 16).replace('T', ' ');
  }
}

export function mapEventTypeToTemplateKey(
  eventType: WhatsAppEventType | string
): EditableWhatsAppTemplateKey | null {
  switch (String(eventType || '').toUpperCase()) {
    case 'PROVISION_WELCOME':
    case 'PORTAL_CREDENTIALS':
      return 'WELCOME_CREDENTIALS';
    case 'INVOICE_GENERATED':
      return 'INVOICE_GENERATED';
    case 'PRE_EXPIRY_3D':
      return 'PRE_EXPIRY_3D';
    case 'GRACE_PERIOD_3D':
      return 'GRACE_PERIOD_3D';
    case 'AUTO_SUSPENSION':
      return 'AUTO_SUSPENSION';
    case 'PAYMENT_RESTORED':
      return 'PAYMENT_RECEIPT_CLIENT';
    case 'AGENT_PAYMENT_RECEIPT':
      return 'AGENT_PAYMENT_RECEIPT';
    case 'COMPLAINT_CREATED_CLIENT':
      return 'COMPLAINT_CREATED_CLIENT';
    case 'COMPLAINT_CREATED_GROUP':
      return 'COMPLAINT_CREATED_GROUP';
    case 'COMPLAINT_RESOLVED_CLIENT':
      return 'COMPLAINT_RESOLVED_CLIENT';
    default:
      return null;
  }
}

export interface TemplateRenderValues {
  name?: string | null;
  client_name?: string | null;
  pppoe_username?: string | null;
  username?: string | null;
  password?: string | null;
  package?: string | null;
  amount?: string | number | null;
  total_due?: string | number | null;
  current_bill?: string | number | null;
  prev_due?: string | number | null;
  bill_amount?: string | number | null;
  net_amount?: string | number | null;
  base_amount?: string | number | null;
  package_price?: string | number | null;
  material_charges?: string | number | null;
  discount_amount?: string | number | null;
  due_date?: string | null;
  grace_date?: string | null;
  expiry_date?: string | null;
  area_or_group?: string | null;
  eta?: string | null;
  start_time?: string | null;
  end_time?: string | null;
  ticket_id?: string | null;
  issue?: string | null;
  agent_name?: string | null;
  company_name?: string | null;
  helpline?: string | null;
  invoice_no?: string | null;
  area?: string | null;
  phone?: string | null;
  address?: string | null;
  agent_balance?: string | number | null;
  payment_method?: string | null;
  remaining_balance?: string | number | null;
  portal_url?: string | null;
}

function formatMoneyValue(val?: string | number | null): string {
  if (val === undefined || val === null || val === '') return 'Rs. 0';
  if (typeof val === 'number') {
    return `Rs. ${Math.round(val).toLocaleString()}`;
  }
  const s = String(val).trim();
  if (!s) return 'Rs. 0';
  if (/^rs\.?/i.test(s)) return s;
  const num = Number(s.replace(/,/g, ''));
  return Number.isFinite(num) ? `Rs. ${Math.round(num).toLocaleString()}` : s;
}

/**
 * Safely renders `{placeholder}` tokens without eval or dynamic RegExp compilation.
 * Supports both legacy aliases (`{client_name}`, `{username}`) and canonical aliases (`{name}`, `{pppoe_username}`, `{area_or_group}`, `{ETA}`).
 */
export function renderWhatsAppTemplate(
  templateText: string,
  values: TemplateRenderValues
): string {
  const tenant = getActiveTenantProfile();
  const resolvedClientName = String(
    values.client_name || values.name || values.username || values.pppoe_username || 'Valued Subscriber'
  ).trim();
  const resolvedUsername = String(
    values.pppoe_username || values.username || 'N/A'
  ).trim();
  const resolvedArea = String(
    values.area_or_group || values.area || 'Main Service Area'
  ).trim();

  const lookup: Record<string, string> = {
    name: resolvedClientName,
    client_name: resolvedClientName,
    pppoe_username: resolvedUsername,
    username: resolvedUsername,
    password: String(values.password || 'As configured').trim(),
    package: String(values.package || 'Fiber Broadband').trim(),
    amount: formatMoneyValue(values.amount ?? values.total_due ?? values.bill_amount ?? values.net_amount),
    total_due: formatMoneyValue(values.total_due ?? values.amount ?? values.bill_amount ?? values.net_amount),
    current_bill: formatMoneyValue(values.current_bill ?? values.net_amount ?? values.amount ?? values.bill_amount),
    prev_due: formatMoneyValue(values.prev_due ?? 0),
    bill_amount: formatMoneyValue(values.bill_amount ?? values.total_due ?? values.amount ?? values.net_amount),
    net_amount: formatMoneyValue(values.net_amount ?? values.current_bill ?? values.amount ?? values.bill_amount),
    base_amount: formatMoneyValue(values.base_amount ?? values.package_price ?? values.current_bill ?? values.amount),
    package_price: formatMoneyValue(values.package_price ?? values.base_amount ?? values.current_bill ?? values.amount),
    material_charges: formatMoneyValue(values.material_charges ?? 0),
    discount_amount: formatMoneyValue(values.discount_amount ?? 0),
    due_date: String(values.due_date || values.expiry_date || 'N/A').trim(),
    grace_date: String(values.grace_date || 'N/A').trim(),
    expiry_date: String(values.expiry_date || values.due_date || 'N/A').trim(),
    area_or_group: resolvedArea,
    eta: String(values.eta || '2 hours').trim(),
    start_time: String(values.start_time || '12:00 AM').trim(),
    end_time: String(values.end_time || '03:00 AM').trim(),
    ticket_id: String(values.ticket_id || 'TKT-NEW').trim(),
    issue: String(values.issue || 'Connectivity / Service Support').trim(),
    agent_name: String(values.agent_name || 'Field Support Team').trim(),
    company_name: String(values.company_name || tenant.company_name || 'Youth Net Service').trim(),
    helpline: String(values.helpline || tenant.helpline_phone || '+923234193599').trim(),
    invoice_no: String(values.invoice_no || 'N/A').trim(),
    area: resolvedArea,
    phone: String(values.phone || 'N/A').trim(),
    address: String(values.address || 'On file').trim(),
    agent_balance: formatMoneyValue(values.agent_balance),
    payment_method: String(values.payment_method || 'Cash').trim(),
    remaining_balance: formatMoneyValue(values.remaining_balance),
    portal_url: String(values.portal_url || '').trim() || 'Portal Login',
  };

  return String(templateText || '').replace(/\{([a-z_]+)\}/gi, (match, rawKey) => {
    const k = String(rawKey || '').toLowerCase();
    return k in lookup ? lookup[k] : match;
  });
}

export function getSampleTemplateValues(overrides?: Partial<TemplateRenderValues>): TemplateRenderValues {
  const tenant = getActiveTenantProfile();
  return {
    name: 'Bilal Ahmed',
    client_name: 'Bilal Ahmed',
    pppoe_username: 'bilal_fiber',
    username: 'bilal_fiber',
    password: 'Yn@4821',
    package: '20Mbps-Fiber',
    amount: 2500,
    total_due: 2500,
    current_bill: 2500,
    base_amount: 2500,
    package_price: 2500,
    material_charges: 0,
    prev_due: 0,
    due_date: '2026-11-28',
    grace_date: '2026-12-01',
    expiry_date: '2026-12-26',
    area_or_group: 'Baza Mohallah',
    eta: '2 hours',
    start_time: '12:00 AM',
    end_time: '03:00 AM',
    ticket_id: 'TKT-8842',
    issue: 'LOS Red Light on ONT Router',
    agent_name: 'Kamran Ali',
    company_name: tenant.company_name || 'Youth Net Service',
    helpline: tenant.helpline_phone || '+923234193599',
    invoice_no: 'INV-202611-4821',
    area: 'Saddar Node',
    phone: '+923001234567',
    address: 'House 14, Street 3, Saddar',
    agent_balance: 14500,
    payment_method: 'Cash Handover',
    remaining_balance: 0,
    portal_url: typeof window !== 'undefined' ? window.location.origin : 'https://portal.youthtechnology.pk',
    ...(overrides || {}),
  };
}

function getScopedStorageKey(baseKey: string, portalUserId?: string | null): string {
  return portalUserId ? `${baseKey}:${portalUserId}` : baseKey;
}

export function getCachedWhatsAppTemplates(
  portalUserId?: string | null
): Record<EditableWhatsAppTemplateKey, string> {
  const merged: Record<EditableWhatsAppTemplateKey, string> = { ...DEFAULT_TEMPLATE_MAP };
  if (typeof window === 'undefined') return merged;

  const keysToRead = [WHATSAPP_TEMPLATES_STORAGE_KEY];
  if (portalUserId) keysToRead.push(getScopedStorageKey(WHATSAPP_TEMPLATES_STORAGE_KEY, portalUserId));

  for (const storageKey of keysToRead) {
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const def of DEFAULT_WHATSAPP_TEMPLATES) {
          if (typeof parsed[def.key] === 'string' && parsed[def.key].trim()) {
            merged[def.key] = parsed[def.key];
          }
        }
      }
    } catch {
      // ignore invalid JSON
    }
  }
  return merged;
}

export interface LoadWhatsAppTemplatesResult {
  templates: Record<EditableWhatsAppTemplateKey, string>;
  meta: Partial<Record<EditableWhatsAppTemplateKey, WhatsAppTemplateMeta>>;
  rows: WhatsAppTemplateRow[];
  loadedFromDb: boolean;
  tableMissing: boolean;
  error: string | null;
}

/**
 * Loads templates directly from Supabase `whatsapp_templates` table (keyed by `id`).
 * Only falls back to hardcoded default text for keys with no row in `whatsapp_templates` yet.
 */
export async function loadWhatsAppTemplatesFromDb(): Promise<LoadWhatsAppTemplatesResult> {
  const merged: Record<EditableWhatsAppTemplateKey, string> = { ...DEFAULT_TEMPLATE_MAP };
  const meta: Partial<Record<EditableWhatsAppTemplateKey, WhatsAppTemplateMeta>> = {};

  try {
    const { data, error } = await supabase
      .from('whatsapp_templates')
      .select('id, title, body, updated_at');

    if (error) {
      return {
        templates: merged,
        meta,
        rows: [],
        loadedFromDb: false,
        tableMissing: isMissingTemplatesTableError(error),
        error: error.message || 'Failed to load templates from whatsapp_templates table.',
      };
    }

    const rows = (Array.isArray(data) ? data : []) as WhatsAppTemplateRow[];
    for (const row of rows) {
      const def = getTemplateDefinition(row.id);
      if (!def) continue;
      if (typeof row.body === 'string' && row.body.trim()) {
        merged[def.key] = row.body;
        meta[def.key] = {
          id: def.dbId,
          title: row.title || def.title,
          updated_at: row.updated_at || '',
          isPersisted: true,
        };
      }
    }

    return {
      templates: merged,
      meta,
      rows,
      loadedFromDb: true,
      tableMissing: false,
      error: null,
    };
  } catch (err: any) {
    return {
      templates: merged,
      meta,
      rows: [],
      loadedFromDb: false,
      tableMissing: isMissingTemplatesTableError(err),
      error: err?.message || 'Unable to query whatsapp_templates from Supabase.',
    };
  }
}

export async function loadPersistedWhatsAppTemplates(
  _portalUserId?: string | null
): Promise<Record<EditableWhatsAppTemplateKey, string>> {
  const res = await loadWhatsAppTemplatesFromDb();
  return res.templates;
}

export interface SaveTemplateRowsResult {
  ok: boolean;
  savedRows: WhatsAppTemplateRow[];
  tableMissing: boolean;
  error: string | null;
}

export function formatExactSupabaseError(err: any, fallback = 'Supabase request failed'): string {
  if (!err) return fallback;
  if (typeof err === 'string') return err;
  const parts: string[] = [];
  if (err.message) parts.push(String(err.message));
  if (err.code) parts.push(`code=${String(err.code)}`);
  if (err.details) parts.push(`details=${String(err.details)}`);
  if (err.hint) parts.push(`hint=${String(err.hint)}`);
  return parts.length > 0 ? parts.join(' | ') : fallback;
}

/**
 * Directly upserts one or more template rows into Supabase `whatsapp_templates` (`onConflict: 'id'`).
 * Never fakes success: logs and returns the exact Supabase error whenever the upsert fails.
 */
export async function upsertWhatsAppTemplateRowsDirect(
  entries: Array<{ id: string; title: string; body: string }>
): Promise<SaveTemplateRowsResult> {
  if (!entries.length) {
    return { ok: false, savedRows: [], tableMissing: false, error: 'No templates provided to save.' };
  }

  const nowIso = new Date().toISOString();
  const payload: WhatsAppTemplateRow[] = entries.map((e) => ({
    id: String(e.id).trim(),
    title: String(e.title || e.id).trim().slice(0, 200),
    body: String(e.body || '').slice(0, 4000),
    updated_at: nowIso,
  }));

  for (const row of payload) {
    if (!row.id) {
      return { ok: false, savedRows: [], tableMissing: false, error: 'Template id is required.' };
    }
    if (!row.body.trim()) {
      return {
        ok: false,
        savedRows: [],
        tableMissing: false,
        error: `Template "${row.title}" cannot be empty.`,
      };
    }
  }

  try {
    const { data, error } = await supabase
      .from('whatsapp_templates')
      .upsert(
        payload.map(({ id, title, body, updated_at }) => ({
          id,
          title,
          body,
          updated_at,
        })),
        { onConflict: 'id' }
      )
      .select('id, title, body, updated_at');

    if (error) {
      const exactError = formatExactSupabaseError(error, 'Supabase upsert into whatsapp_templates failed.');
      console.error('[whatsapp_templates] Direct upsert failed:', exactError, error);
      return {
        ok: false,
        savedRows: [],
        tableMissing: isMissingTemplatesTableError(error),
        error: exactError,
      };
    }

    const savedRows = (Array.isArray(data) ? data : payload) as WhatsAppTemplateRow[];
    return { ok: true, savedRows, tableMissing: false, error: null };
  } catch (err: any) {
    const exactError = formatExactSupabaseError(err, 'Unexpected error saving to whatsapp_templates.');
    console.error('[whatsapp_templates] Direct upsert threw:', exactError, err);
    return {
      ok: false,
      savedRows: [],
      tableMissing: isMissingTemplatesTableError(err),
      error: exactError,
    };
  }
}

export async function savePersistedWhatsAppTemplates(
  templates: Partial<Record<EditableWhatsAppTemplateKey, string>>,
  _portalUserId?: string | null,
  _isMasterAdmin = false
): Promise<{
  ok: boolean;
  savedToSupabase: boolean;
  savedRows: WhatsAppTemplateRow[];
  templates: Record<EditableWhatsAppTemplateKey, string>;
  tableMissing: boolean;
  error: string | null;
}> {
  const entries: Array<{ id: string; title: string; body: string }> = [];
  const next: Record<EditableWhatsAppTemplateKey, string> = { ...DEFAULT_TEMPLATE_MAP };

  for (const def of DEFAULT_WHATSAPP_TEMPLATES) {
    const val = templates[def.key];
    if (typeof val === 'string' && val.trim()) {
      const clean = val.slice(0, 4000);
      next[def.key] = clean;
      entries.push({ id: def.dbId, title: def.title, body: clean });
    }
  }

  const res = await upsertWhatsAppTemplateRowsDirect(entries);
  if (!res.ok) {
    return {
      ok: false,
      savedToSupabase: false,
      savedRows: [],
      templates: next,
      tableMissing: res.tableMissing,
      error: res.error,
    };
  }

  for (const row of res.savedRows) {
    const key = getTemplateKeyFromDbId(row.id);
    if (key) next[key] = row.body;
  }

  return {
    ok: true,
    savedToSupabase: true,
    savedRows: res.savedRows,
    templates: next,
    tableMissing: false,
    error: null,
  };
}

export function getCachedTeamWorkGroupConfig(portalUserId?: string | null): TeamWorkGroupConfig {
  const empty: TeamWorkGroupConfig = { groupJid: '', groupName: '', inviteLink: '' };
  if (typeof window === 'undefined') return empty;

  const keysToRead = [WHATSAPP_TEAM_GROUP_STORAGE_KEY];
  if (portalUserId) keysToRead.push(getScopedStorageKey(WHATSAPP_TEAM_GROUP_STORAGE_KEY, portalUserId));

  let result = { ...empty };
  for (const storageKey of keysToRead) {
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        result = {
          groupJid: String(parsed.groupJid || result.groupJid || '').trim(),
          groupName: String(parsed.groupName || result.groupName || '').trim(),
          inviteLink: String(parsed.inviteLink || result.inviteLink || '').trim(),
        };
      }
    } catch {
      // ignore
    }
  }
  return result;
}

export async function loadPersistedTeamWorkGroupConfig(
  portalUserId?: string | null
): Promise<TeamWorkGroupConfig> {
  let result = getCachedTeamWorkGroupConfig(portalUserId);
  try {
    const keys = [WHATSAPP_TEAM_GROUP_SETTINGS_KEY];
    if (portalUserId) keys.push(`${WHATSAPP_TEAM_GROUP_SETTINGS_KEY}:${portalUserId}`);
    const { data, error } = await supabase
      .from('app_settings')
      .select('key, value')
      .in('key', keys);

    if (!error && Array.isArray(data)) {
      const globalRow = data.find((r: any) => r.key === WHATSAPP_TEAM_GROUP_SETTINGS_KEY);
      const scopedRow = portalUserId
        ? data.find((r: any) => r.key === `${WHATSAPP_TEAM_GROUP_SETTINGS_KEY}:${portalUserId}`)
        : null;

      for (const row of [globalRow, scopedRow]) {
        if (!row?.value) continue;
        try {
          const parsed = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
          if (parsed && typeof parsed === 'object') {
            result = {
              groupJid: String(parsed.groupJid || result.groupJid || '').trim(),
              groupName: String(parsed.groupName || result.groupName || '').trim(),
              inviteLink: String(parsed.inviteLink || result.inviteLink || '').trim(),
            };
          }
        } catch {
          // ignore
        }
      }

      if (typeof window !== 'undefined' && (result.groupJid || result.groupName)) {
        try {
          window.localStorage.setItem(
            getScopedStorageKey(WHATSAPP_TEAM_GROUP_STORAGE_KEY, portalUserId),
            JSON.stringify(result)
          );
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
  return result;
}

export async function savePersistedTeamWorkGroupConfig(
  config: TeamWorkGroupConfig,
  portalUserId?: string | null,
  isMasterAdmin = false
): Promise<{ ok: boolean; savedToSupabase: boolean; config: TeamWorkGroupConfig; error?: string }> {
  const clean: TeamWorkGroupConfig = {
    groupJid: String(config.groupJid || '').trim().slice(0, 120),
    groupName: String(config.groupName || '').trim().slice(0, 140),
    inviteLink: String(config.inviteLink || '').trim().slice(0, 260),
  };

  if (typeof window !== 'undefined') {
    try {
      const serialized = JSON.stringify(clean);
      window.localStorage.setItem(
        getScopedStorageKey(WHATSAPP_TEAM_GROUP_STORAGE_KEY, portalUserId),
        serialized
      );
      if (isMasterAdmin || !portalUserId) {
        window.localStorage.setItem(WHATSAPP_TEAM_GROUP_STORAGE_KEY, serialized);
      }
    } catch {
      // ignore
    }
  }

  let savedToSupabase = false;
  let errorMsg: string | undefined;
  try {
    const rows: Array<{ key: string; value: string; updated_at: string }> = [];
    const nowIso = new Date().toISOString();
    const serialized = JSON.stringify(clean);
    if (isMasterAdmin || !portalUserId) {
      rows.push({ key: WHATSAPP_TEAM_GROUP_SETTINGS_KEY, value: serialized, updated_at: nowIso });
    }
    if (portalUserId) {
      rows.push({
        key: `${WHATSAPP_TEAM_GROUP_SETTINGS_KEY}:${portalUserId}`,
        value: serialized,
        updated_at: nowIso,
      });
    }
    const { error } = await supabase.from('app_settings').upsert(rows, { onConflict: 'key' });
    if (!error) {
      savedToSupabase = true;
    } else {
      errorMsg = error.message;
    }
  } catch (err: any) {
    errorMsg = err?.message;
  }

  return { ok: savedToSupabase, savedToSupabase, config: clean, error: errorMsg };
}
