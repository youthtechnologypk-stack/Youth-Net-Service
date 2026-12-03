/**
 * Standalone Multi-Session (Multi-Tenant) Baileys WhatsApp Gateway Server
 *
 * Persists all Admin, Dealer, and Sub-Dealer WhatsApp auth credentials and
 * Signal keys directly in Supabase PostgreSQL (`whatsapp_auth_sessions`) so
 * ephemeral deployments (Railway, Render, Docker) never lose linked sessions.
 *
 * Run with:
 *   node baileys-server.js
 *
 * Environment variables (.env):
 *   WA_GATEWAY_PORT=3001           (or PORT=3001)
 *   SUPABASE_URL=https://xxx.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY=xxx  (required for backend persistence & RLS bypass)
 *   ALLOWED_ORIGINS=*              (optional comma-separated origins, defaults to *)
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import QRCode from 'qrcode';
import pino from 'pino';
import { createClient } from '@supabase/supabase-js';
import * as baileys from '@whiskeysockets/baileys';

dotenv.config();

const makeWASocket =
  baileys.default?.default ?? baileys.default ?? baileys.makeWASocket;
const initAuthCreds = baileys.initAuthCreds;
const BufferJSON = baileys.BufferJSON;
const proto = baileys.proto;
const DisconnectReason = baileys.DisconnectReason ?? {
  loggedOut: 401,
  restartRequired: 515,
};
const fetchLatestBaileysVersion = baileys.fetchLatestBaileysVersion;
const fetchLatestWaWebVersion = baileys.fetchLatestWaWebVersion;
const DEFAULT_CONNECTION_CONFIG = baileys.DEFAULT_CONNECTION_CONFIG;

const RECONNECT_BACKOFF_MS = [2000, 5000, 10000];
const PORT = Number(process.env.WA_GATEWAY_PORT || process.env.PORT || 3001);
const DEFAULT_MASTER_COMPANY_NAME = 'Youth Net Service';
const DEFAULT_TENANT_ID = 'youth-net';
const TENANT_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}$/;
const SAAS_JWT_SECRET =
  String(process.env.SAAS_JWT_SECRET || '').trim() ||
  crypto.randomBytes(32).toString('hex');
const SAAS_JWT_TTL_SECONDS = 24 * 60 * 60;
const WHATSAPP_AUTH_SESSIONS_TABLE = 'whatsapp_auth_sessions';
const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;
const SESSION_LOG_RETENTION_DAYS = 31;
const SESSION_LOG_RETENTION_MS = SESSION_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const SESSION_LOG_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

const WHATSAPP_AUTH_SESSIONS_DDL = `CREATE TABLE IF NOT EXISTS public.whatsapp_auth_sessions (
  tenant_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  key_data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, key_id)
);
CREATE INDEX IF NOT EXISTS idx_whatsapp_auth_sessions_tenant_id
  ON public.whatsapp_auth_sessions (tenant_id);
CREATE INDEX IF NOT EXISTS idx_whatsapp_auth_sessions_creds_lookup
  ON public.whatsapp_auth_sessions (key_id, tenant_id);
ALTER TABLE public.whatsapp_auth_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.whatsapp_auth_sessions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.whatsapp_auth_sessions TO service_role;`;

const SUPABASE_URL = String(
  process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    'https://qstqegwpibztpirncpga.supabase.co'
).trim();
const SUPABASE_SERVICE_ROLE_KEY = String(
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || ''
).trim();
const SUPABASE_KEY = String(
  SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY || ''
).trim();

const supabase =
  SUPABASE_URL && SUPABASE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : null;

if (!supabase) {
  console.warn(
    `[Baileys-Gateway] SUPABASE_URL is set to ${SUPABASE_URL}, but SUPABASE_SERVICE_ROLE_KEY is not set in environment. Set SUPABASE_SERVICE_ROLE_KEY to enable persistent PostgreSQL WhatsApp sessions, multi-tenant lookups, and delivery logs.`
  );
} else if (!SUPABASE_SERVICE_ROLE_KEY) {
  console.warn(
    '[Baileys-Gateway] WARNING: SUPABASE_SERVICE_ROLE_KEY is not set (falling back to anon key). Set SUPABASE_SERVICE_ROLE_KEY on Railway so backend writes to whatsapp_auth_sessions succeed under RLS.'
  );
}

// ============================================================================
// TENANT ID VALIDATION & PHONE FORMATTING HELPERS
// ============================================================================

function sanitizePortalUserId(rawId) {
  const clean = String(rawId || '').trim();
  if (!clean || !SESSION_ID_PATTERN.test(clean)) return null;
  return clean;
}

function sanitizeTenantId(rawId) {
  const clean = String(rawId || '').trim().toLowerCase();
  if (!clean || !TENANT_SLUG_PATTERN.test(clean)) return null;
  return clean;
}

function doesRowBelongToTenant(row, tenantId) {
  const activeTenant = sanitizeTenantId(tenantId) || DEFAULT_TENANT_ID;
  const rowTenant = row?.tenant_id ? sanitizeTenantId(row.tenant_id) : null;
  if (!rowTenant) {
    // Legacy rows without tenant_id belong strictly to the default tenant
    return activeTenant === DEFAULT_TENANT_ID;
  }
  return rowTenant === activeTenant;
}

function isSuperAdminRecord(u) {
  if (!u) return false;
  const role = String(u.role || '').trim().toUpperCase();
  if (role === 'SUPER_ADMIN') return true;
  const uname = String(u.username || '').trim().toLowerCase();
  const rowTenant = u.tenant_id ? sanitizeTenantId(u.tenant_id) : DEFAULT_TENANT_ID;
  return role === 'ADMIN' && (uname === 'admin' || uname === 'superadmin') && rowTenant === DEFAULT_TENANT_ID;
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const padded = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

function signSaasJwt(payload) {
  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const bodyB64 = base64UrlEncode(
    JSON.stringify({
      ...payload,
      iat: nowSec,
      exp: nowSec + SAAS_JWT_TTL_SECONDS,
    })
  );
  const sig = crypto
    .createHmac('sha256', SAAS_JWT_SECRET)
    .update(`${headerB64}.${bodyB64}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${headerB64}.${bodyB64}.${sig}`;
}

function verifySaasJwt(token) {
  try {
    const parts = String(token || '').trim().split('.');
    if (parts.length !== 3) return null;
    const [headerB64, bodyB64, sigB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', SAAS_JWT_SECRET)
      .update(`${headerB64}.${bodyB64}`)
      .digest('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    const a = Buffer.from(sigB64);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const parsed = JSON.parse(base64UrlDecode(bodyB64));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.exp && Number(parsed.exp) < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function formatWhatsAppDigits(rawPhone) {
  let digits = String(rawPhone || '').replace(/[^\d]/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('03') && digits.length === 11) {
    digits = `92${digits.slice(1)}`;
  } else if (digits.startsWith('3') && digits.length === 10) {
    digits = `92${digits}`;
  } else if (digits.startsWith('0') && digits.length >= 10 && digits.length <= 12) {
    digits = `92${digits.slice(1)}`;
  }
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
}

function formatWhatsAppJid(rawRecipient) {
  const clean = String(rawRecipient || '').trim();
  if (!clean) return null;
  // Preserve @g.us group JIDs and @s.whatsapp.net user JIDs exact as-is (do NOT strip digits or append @s.whatsapp.net)
  if (/^[0-9-]{6,40}@g\.us$/i.test(clean)) {
    return clean.toLowerCase();
  }
  if (/^[0-9]{10,15}@s\.whatsapp\.net$/i.test(clean)) {
    return clean.toLowerCase();
  }
  const digits = formatWhatsAppDigits(clean);
  return digits ? `${digits}@s.whatsapp.net` : null;
}

function getEffectiveTier(u) {
  if (!u) return 'OTHER';
  const tier = String(u.tier_level || '').trim().toUpperCase();
  const role = String(u.role || '').trim().toUpperCase();
  if (tier === 'SUB_DEALER' || role === 'SUB_DEALER') return 'SUB_DEALER';
  if (tier === 'DEALER' || role === 'DEALER') return 'DEALER';
  if (role === 'SUPER_ADMIN' || role === 'ADMIN' || tier === 'MASTER' || tier === 'ADMIN') return 'ADMIN';
  return 'OTHER';
}

function canSubDealerUseOwnWhatsApp(subDealer, parentDealer) {
  if (!subDealer) return false;
  if (subDealer.allow_subdealer_whatsapp === true) return true;
  if (subDealer.allow_subdealer_whatsapp === false) return false;
  if (parentDealer && parentDealer.allow_subdealer_whatsapp === true) return true;
  return false;
}

function resolveDisplayCompanyName(u, fallback = DEFAULT_MASTER_COMPANY_NAME) {
  const custom = String(u?.company_name || '').trim();
  if (custom) return custom;
  if (getEffectiveTier(u) === 'ADMIN') return DEFAULT_MASTER_COMPANY_NAME;
  return String(u?.full_name || '').trim() || fallback;
}

const WHATSAPP_TEMPLATES_SETTINGS_KEY = 'whatsapp_message_templates';
const WHATSAPP_TEAM_GROUP_SETTINGS_KEY = 'whatsapp_team_group_config';

const DEFAULT_TEMPLATE_MAP = {
  WELCOME_CREDENTIALS: `*Welcome to {company_name}!*\n\nDear *{client_name}*,\nYour account is now *ACTIVE*.\n\n• *Username:* {username}\n• *Password:* {password}\n• *Package / Role:* {package}\n• *Portal Link:* {portal_url}\n• *Valid Until:* {expiry_date}\n\nPlease keep your credentials secure.\n— *{company_name}*\nSupport Helpline: {helpline}`,
  INVOICE_GENERATED: `*{company_name} — Monthly Bill Issued*\n\nDear *{client_name}* ({username}),\nYour monthly broadband invoice has been generated.\n\n• *Invoice #:* {invoice_no}\n• *Package:* {package}\n• *Amount Due:* {amount}\n• *Due Date:* {due_date}\n\nKindly settle your bill on or before *{due_date}* to recharge your connection for *31 days* and avoid automatic movement to the Expiry Pool.\n— *{company_name}*\nSupport Helpline: {helpline}`,
  PRE_EXPIRY_3D: `*{company_name} — Renewal Reminder*\n\nDear *{client_name}* ({username}),\nYour internet package (*{package}*) is due for renewal soon.\n\n• *Amount Due:* {amount}\n• *Due / Expiry Date:* {due_date}\n\nKindly clear your bill before the due date to avoid automatic disconnection.\n— *{company_name}*\nSupport Helpline: {helpline}`,
  GRACE_PERIOD_3D: `*{company_name} — 3-Day Grace Period Notice*\n\nDear *{client_name}* ({username}),\nYour monthly bill due date (*{due_date}*) has passed and your invoice is still unpaid.\n\nTo prevent sudden disruption, we have granted you a *3-day extra grace period*.\n• *Package:* {package}\n• *Amount Due:* {amount}\n• *Grace Period Ends:* {grace_date}\n\nPlease clear your dues before *{grace_date}* to avoid automatic service suspension.\n— *{company_name}*\nSupport Helpline: {helpline}`,
  AUTO_SUSPENSION: `*{company_name} — Service Temporarily Suspended*\n\nDear *{client_name}* ({username}),\nYour broadband internet connection has been automatically suspended after the 3-day grace period due to unpaid dues.\n\n• *Package:* {package}\n• *Outstanding Due:* {amount}\n\nYour connection will be *instantly restored* as soon as payment is received.\n— *{company_name}*\nSupport Helpline: {helpline}`,
  PAYMENT_RECEIPT_CLIENT: `*{company_name} — Paid Receipt & 31-Day Recharge Confirmed ✅*\n\nDear *{client_name}* ({username}),\nThank you! Your payment has been verified and your broadband package has been recharged for *31 days* on your active speed profile.\n\n• *Receipt / Invoice #:* {invoice_no}\n• *Active Package:* {package}\n• *Amount Paid:* {amount}\n• *Payment Method:* {payment_method}\n• *Remaining Balance:* {remaining_balance}\n• *Valid Until (+31 Days):* {expiry_date}\n\nThank you for staying connected with *{company_name}*!\nSupport Helpline: {helpline}`,
  AGENT_PAYMENT_RECEIPT: `*{company_name} — Agent Collection Confirmed*\n\nDear *{agent_name}*,\nYour payment collection has been recorded in the billing ledger.\n\n• *Subscriber:* {client_name} ({username})\n• *Invoice #:* {invoice_no}\n• *Amount Collected:* {amount}\n• *Payment Mode:* {payment_method}\n• *Updated Cash-in-Hand Balance:* {agent_balance}\n\n— *{company_name}* Accounts Desk`,
  COMPLAINT_CREATED_CLIENT: `*{company_name} — Support Ticket Registered*\n\nDear *{client_name}* ({username}),\nWe have received your complaint and assigned our technical support team to resolve it promptly.\n\n• *Ticket ID:* {ticket_id}\n• *Issue Reported:* {issue}\n• *Area / Node:* {area}\n\nWe will notify you as soon as your connection is restored.\n— *{company_name}*\nSupport Helpline: {helpline}`,
  COMPLAINT_CREATED_GROUP: `🚨 *NEW COMPLAINT DISPATCH — {ticket_id}*\n\n• *Client Name:* {client_name}\n• *PPPoE Username:* {username}\n• *Coverage Area / Node:* {area}\n• *Phone Number:* {phone}\n• *Address:* {address}\n• *Assigned Tech:* {agent_name}\n• *Issue Details:* {issue}\n\nPlease attend urgently and mark Solved in the Field Portal once fixed.\n— *{company_name}* NOC`,
  COMPLAINT_ASSIGNED_AGENT: `🛠️ *ASSIGNED TICKET ALERT — {ticket_id}*\n\nDear *{agent_name}*,\nA new subscriber complaint has been assigned to you:\n\n• *Ticket ID:* {ticket_id}\n• *Client Name:* {client_name} ({username})\n• *Client Phone:* {phone}\n• *Area / Node:* {area}\n• *Address:* {address}\n• *Issue Details:* {issue}\n\nPlease contact the subscriber and resolve promptly.\n— *{company_name}* NOC`,
  COMPLAINT_RESOLVED_CLIENT: `*{company_name} — Complaint Resolved ✅*\n\nDear *{client_name}* ({username}),\nYour support complaint has been marked *RESOLVED* by our technical team.\n\n• *Ticket ID:* {ticket_id}\n• *Issue:* {issue}\n• *Resolved By:* {agent_name}\n\nIf you still experience any issue, please reply or call our support helpline.\n— *{company_name}*\nSupport Helpline: {helpline}`,
};

function mapEventTypeToTemplateKey(eventType) {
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
    case 'COMPLAINT_ASSIGNED_AGENT':
      return 'COMPLAINT_ASSIGNED_AGENT';
    case 'COMPLAINT_RESOLVED_CLIENT':
      return 'COMPLAINT_RESOLVED_CLIENT';
    default:
      return null;
  }
}

function formatWhatsAppGroupJid(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return null;
  if (/^[0-9-]{6,40}@g\.us$/i.test(clean)) return clean.toLowerCase();
  return null;
}

function formatMoneyValue(val) {
  if (val === undefined || val === null || val === '') return 'Rs. 0';
  if (typeof val === 'number') return `Rs. ${Math.round(val).toLocaleString()}`;
  const s = String(val).trim();
  if (!s) return 'Rs. 0';
  if (/^rs\.?/i.test(s)) return s;
  const num = Number(s.replace(/,/g, ''));
  return Number.isFinite(num) ? `Rs. ${Math.round(num).toLocaleString()}` : s;
}

function renderTemplateText(templateText, values) {
  return String(templateText || '').replace(/\{([a-z_]+)\}/gi, (match, rawKey) => {
    const k = String(rawKey || '').toLowerCase();
    return k in values ? values[k] : match;
  });
}

const settingsCache = {
  loadedAt: 0,
  globalTemplates: {},
  scopedTemplates: new Map(),
  globalTeamGroup: null,
  scopedTeamGroups: new Map(),
};

async function loadAppSettingsCache() {
  if (!supabase) return;
  if (Date.now() - settingsCache.loadedAt < 30_000) return;
  try {
    const [appRes, sysRes] = await Promise.all([
      supabase
        .from('app_settings')
        .select('key, value')
        .or(`key.like.${WHATSAPP_TEMPLATES_SETTINGS_KEY}%,key.like.${WHATSAPP_TEAM_GROUP_SETTINGS_KEY}%`),
      supabase.from('system_settings').select('id, config').eq('id', 'global').maybeSingle(),
    ]);
    const globalTemplates = {};
    const scopedTemplates = new Map();
    let globalTeamGroup = null;
    const scopedTeamGroups = new Map();

    // Hydrate fallback Team Work Group from system_settings.config first
    if (!sysRes.error && sysRes.data?.config && typeof sysRes.data.config === 'object') {
      const cfg = sysRes.data.config;
      const sysJid = String(
        cfg.team_work_group_jid || cfg.teamWhatsAppGroupJid || cfg.team_whatsapp_group_jid || ''
      ).trim();
      const sysName = String(
        cfg.team_work_group_name || cfg.teamWhatsAppGroupName || cfg.team_whatsapp_group_name || ''
      ).trim();
      if (sysJid) {
        globalTeamGroup = { groupJid: sysJid, groupName: sysName, inviteLink: '' };
      }
    }

    if (!appRes.error && Array.isArray(appRes.data)) {
      for (const row of appRes.data) {
        const key = String(row.key || '').trim();
        if (!key || !row.value) continue;
        let parsed;
        try {
          parsed = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== 'object') continue;
        if (key === WHATSAPP_TEMPLATES_SETTINGS_KEY) {
          Object.assign(globalTemplates, parsed);
        } else if (key.startsWith(`${WHATSAPP_TEMPLATES_SETTINGS_KEY}:`)) {
          scopedTemplates.set(key.slice(`${WHATSAPP_TEMPLATES_SETTINGS_KEY}:`.length), parsed);
        } else if (key === WHATSAPP_TEAM_GROUP_SETTINGS_KEY) {
          const jid = String(parsed.groupJid || '').trim();
          if (jid || !globalTeamGroup) {
            globalTeamGroup = {
              groupJid: jid,
              groupName: String(parsed.groupName || '').trim(),
              inviteLink: String(parsed.inviteLink || '').trim(),
            };
          }
        } else if (key.startsWith(`${WHATSAPP_TEAM_GROUP_SETTINGS_KEY}:`)) {
          scopedTeamGroups.set(key.slice(`${WHATSAPP_TEAM_GROUP_SETTINGS_KEY}:`.length), {
            groupJid: String(parsed.groupJid || '').trim(),
            groupName: String(parsed.groupName || '').trim(),
            inviteLink: String(parsed.inviteLink || '').trim(),
          });
        }
      }
    }
    settingsCache.loadedAt = Date.now();
    settingsCache.globalTemplates = globalTemplates;
    settingsCache.scopedTemplates = scopedTemplates;
    settingsCache.globalTeamGroup = globalTeamGroup;
    settingsCache.scopedTeamGroups = scopedTeamGroups;
  } catch {
    settingsCache.loadedAt = Date.now();
  }
}

function buildAutomatedMessage(eventType, vars = {}) {
  const company = String(vars.companyName || DEFAULT_MASTER_COMPANY_NAME).trim();
  const clientName = String(vars.subscriberName || vars.username || 'Valued Subscriber').trim();
  const uname = String(vars.username || '').trim();
  const supportPhone = String(vars.supportPhone || '+923234193599').trim();
  const supportLine = vars.supportPhone ? `\nSupport Helpline: ${vars.supportPhone}` : '';
  const activeAccounts = Array.isArray(vars.paymentAccounts)
    ? vars.paymentAccounts.filter((a) => a && a.is_active !== false)
    : [];
  const paymentBlock =
    activeAccounts.length > 0
      ? `\n\n*Payment Methods:*\n${activeAccounts
          .map((acc) => `• *${acc.provider_name}:* ${acc.account_number_or_iban} (${acc.account_title})`)
          .join('\n')}`
      : '';

  const baseAmountNum = Math.max(0, Math.round(Number(vars.baseAmount ?? 0)));
  const discountAmountNum = Math.max(0, Math.round(Number(vars.discountAmount ?? 0)));
  const rawPrimaryAmount =
    eventType === 'PAYMENT_RESTORED' || eventType === 'AGENT_PAYMENT_RECEIPT'
      ? Math.round(Number(vars.amountPaid ?? vars.totalAmount ?? vars.amountDue ?? 0))
      : Math.round(Number(vars.amountDue ?? vars.totalAmount ?? vars.monthlyFee ?? 0));
  const primaryAmount =
    eventType === 'PAYMENT_RESTORED' || eventType === 'AGENT_PAYMENT_RECEIPT'
      ? rawPrimaryAmount
      : baseAmountNum > 0 && discountAmountNum > 0 && rawPrimaryAmount === baseAmountNum
        ? Math.max(0, baseAmountNum - discountAmountNum)
        : rawPrimaryAmount;
  const effectiveBaseAmount =
    baseAmountNum > 0
      ? baseAmountNum
      : discountAmountNum > 0
        ? primaryAmount + discountAmountNum
        : primaryAmount;

  const renderValues = {
    client_name: clientName,
    username: uname || 'N/A',
    password: vars.password || 'As configured',
    package: vars.packageName || vars.accountRole || 'Fiber Broadband',
    amount: formatMoneyValue(primaryAmount),
    bill_amount: formatMoneyValue(primaryAmount),
    net_amount: formatMoneyValue(primaryAmount),
    base_amount: formatMoneyValue(effectiveBaseAmount),
    discount_amount: formatMoneyValue(discountAmountNum),
    due_date: vars.dueDate || vars.expiryDate || 'Current Cycle',
    grace_date: vars.graceDate || vars.dueDate || 'Within 3 days',
    expiry_date: vars.expiryDate || vars.dueDate || 'Active',
    ticket_id: vars.ticketId || 'TKT-NEW',
    issue: vars.issue || vars.customNote || 'Technical / Connectivity Support',
    agent_name: vars.agentName || 'Field Support Team',
    company_name: company,
    helpline: supportPhone,
    invoice_no: vars.invoiceNo || 'N/A',
    area: vars.area || 'Main Service Area',
    phone: vars.phone || 'N/A',
    address: vars.address || 'On file',
    agent_balance: formatMoneyValue(vars.agentBalance ?? 0),
    payment_method: vars.paymentMethod || 'Cash',
    remaining_balance: formatMoneyValue(Math.max(0, Math.round(Number(vars.remainingBalance ?? 0)))),
    portal_url: vars.portalUrl || 'Portal Login',
  };

  if (eventType === 'CUSTOM_MESSAGE') {
    const rawCustom = String(vars.customMessage || vars.customNote || '').trim();
    if (rawCustom) return renderTemplateText(rawCustom, renderValues);
  }

  const tplKey = mapEventTypeToTemplateKey(eventType);
  if (tplKey) {
    const customText = vars.customTemplates?.[tplKey];
    const tplBody =
      typeof customText === 'string' && customText.trim()
        ? customText
        : DEFAULT_TEMPLATE_MAP[tplKey];
    let rendered = renderTemplateText(tplBody, renderValues);
    if (
      discountAmountNum > 0 &&
      (eventType === 'INVOICE_GENERATED' ||
        eventType === 'PRE_EXPIRY_3D' ||
        eventType === 'GRACE_PERIOD_3D') &&
      !rendered.includes('Discount:')
    ) {
      rendered += `\n• *Billing Breakdown:* Package: Rs. ${effectiveBaseAmount.toLocaleString()} | Discount: Rs. ${discountAmountNum.toLocaleString()} | Net Payable: Rs. ${primaryAmount.toLocaleString()}`;
    }
    const prevUnpaid = Math.max(0, Math.round(Number(vars.previousUnpaidBalance || 0)));
    if (eventType === 'INVOICE_GENERATED' && prevUnpaid > 0) {
      const combinedDue = Math.round(primaryAmount + prevUnpaid);
      rendered += `\n\n⚠️ *Previous Unpaid Balance:* Rs. ${prevUnpaid.toLocaleString()}\n• *Total Combined Payable:* Rs. ${combinedDue.toLocaleString()}`;
    }
    const anchoredDue = String(vars.anchoredDueDate || '').trim();
    const validTill = String(vars.expiryDate || '').trim();
    if (
      eventType === 'PAYMENT_RESTORED' &&
      anchoredDue &&
      validTill &&
      !rendered.includes('Recharged from Due Date')
    ) {
      rendered += `\n• *Billing Cycle:* Recharged from Due Date ${anchoredDue} -> Valid till ${validTill}`;
    }
    const shouldAppendPaymentBlock =
      (eventType === 'INVOICE_GENERATED' ||
        eventType === 'PRE_EXPIRY_3D' ||
        eventType === 'GRACE_PERIOD_3D' ||
        eventType === 'AUTO_SUSPENSION') &&
      Boolean(paymentBlock) &&
      !rendered.includes('*Payment Methods:*');
    return shouldAppendPaymentBlock ? `${rendered}${paymentBlock}` : rendered;
  }

  return (
    `*${company} — WhatsApp Gateway Active*\n\n` +
    `${vars.customNote || vars.customMessage || 'Automated multi-tenant Baileys WhatsApp Gateway is connected and ready.'}\n\n` +
    `— *${company}*` +
    supportLine
  );
}

// ============================================================================
// SUPABASE POSTGRESQL AUTH STATE PERSISTENCE (whatsapp_auth_sessions)
// ============================================================================

function serializeAuthData(value) {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
}

function deserializeAuthData(raw) {
  if (raw === null || raw === undefined) return null;
  const serialized = typeof raw === 'string' ? raw : JSON.stringify(raw);
  return JSON.parse(serialized, BufferJSON.reviver);
}

/**
 * Persists Baileys `creds` and Signal `keys` in Supabase PostgreSQL
 * (`whatsapp_auth_sessions` with PK `(tenant_id, key_id)`).
 */
async function useSupabaseAuthState(supabaseClient, tenantId) {
  if (!supabaseClient) {
    throw new Error(
      'Supabase client is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.'
    );
  }
  const safeTenantId = sanitizePortalUserId(tenantId);
  if (!safeTenantId) {
    throw new Error('Invalid tenantId for WhatsApp auth state.');
  }

  let writeQueue = Promise.resolve();
  const enqueueWrite = (task) => {
    writeQueue = writeQueue
      .catch(() => {})
      .then(task);
    return writeQueue;
  };

  const readData = async (keyId) => {
    const { data, error } = await supabaseClient
      .from(WHATSAPP_AUTH_SESSIONS_TABLE)
      .select('key_data')
      .eq('tenant_id', safeTenantId)
      .eq('key_id', keyId)
      .maybeSingle();

    if (error) {
      console.error(
        `[Baileys-Auth] Failed reading key "${keyId}" for tenant ${safeTenantId}:`,
        error.message
      );
      return null;
    }
    if (!data || data.key_data === null || data.key_data === undefined) {
      return null;
    }
    try {
      return deserializeAuthData(data.key_data);
    } catch (err) {
      console.error(
        `[Baileys-Auth] Failed deserializing key "${keyId}" for tenant ${safeTenantId}:`,
        err?.message
      );
      return null;
    }
  };

  const writeBatch = async (rows) => {
    if (!rows.length) return;
    const chunkSize = 100;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const chunk = rows.slice(i, i + chunkSize);
      const { error } = await supabaseClient
        .from(WHATSAPP_AUTH_SESSIONS_TABLE)
        .upsert(chunk, { onConflict: 'tenant_id,key_id' });
      if (error) {
        console.error(
          `[Baileys-Auth] Failed upserting ${chunk.length} auth key(s) for tenant ${safeTenantId}:`,
          error.message
        );
        throw new Error(`Supabase auth write failed: ${error.message}`);
      }
    }
  };

  const removeBatch = async (keyIds) => {
    if (!keyIds.length) return;
    const chunkSize = 100;
    for (let i = 0; i < keyIds.length; i += chunkSize) {
      const chunk = keyIds.slice(i, i + chunkSize);
      const { error } = await supabaseClient
        .from(WHATSAPP_AUTH_SESSIONS_TABLE)
        .delete()
        .eq('tenant_id', safeTenantId)
        .in('key_id', chunk);
      if (error) {
        console.error(
          `[Baileys-Auth] Failed deleting ${chunk.length} auth key(s) for tenant ${safeTenantId}:`,
          error.message
        );
      }
    }
  };

  const existingCreds = await readData('creds');
  const creds = existingCreds || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const result = {};
          if (!Array.isArray(ids) || ids.length === 0) return result;

          const keyIdToRawId = new Map();
          const keyIds = [];
          for (const id of ids) {
            const keyId = `${type}-${id}`;
            keyIdToRawId.set(keyId, id);
            keyIds.push(keyId);
          }

          const chunkSize = 200;
          for (let i = 0; i < keyIds.length; i += chunkSize) {
            const chunk = keyIds.slice(i, i + chunkSize);
            const { data, error } = await supabaseClient
              .from(WHATSAPP_AUTH_SESSIONS_TABLE)
              .select('key_id, key_data')
              .eq('tenant_id', safeTenantId)
              .in('key_id', chunk);

            if (error) {
              console.error(
                `[Baileys-Auth] Failed reading "${type}" keys for tenant ${safeTenantId}:`,
                error.message
              );
              continue;
            }

            if (Array.isArray(data)) {
              for (const row of data) {
                const rawId = keyIdToRawId.get(row.key_id);
                if (rawId === undefined) continue;
                try {
                  let value = deserializeAuthData(row.key_data);
                  if (
                    type === 'app-state-sync-key' &&
                    value &&
                    proto?.Message?.AppStateSyncKeyData?.fromObject
                  ) {
                    value = proto.Message.AppStateSyncKeyData.fromObject(value);
                  }
                  if (value !== null && value !== undefined) {
                    result[rawId] = value;
                  }
                } catch (err) {
                  console.error(
                    `[Baileys-Auth] Corrupt key "${row.key_id}" for tenant ${safeTenantId}:`,
                    err?.message
                  );
                }
              }
            }
          }

          return result;
        },
        set: async (data) => {
          const nowIso = new Date().toISOString();
          const rowsToUpsert = [];
          const keysToDelete = [];

          for (const category of Object.keys(data || {})) {
            const entries = data[category] || {};
            for (const id of Object.keys(entries)) {
              const value = entries[id];
              const keyId = `${category}-${id}`;
              if (value !== null && value !== undefined) {
                rowsToUpsert.push({
                  tenant_id: safeTenantId,
                  key_id: keyId,
                  key_data: serializeAuthData(value),
                  updated_at: nowIso,
                });
              } else {
                keysToDelete.push(keyId);
              }
            }
          }

          await enqueueWrite(async () => {
            if (rowsToUpsert.length > 0) {
              await writeBatch(rowsToUpsert);
            }
            if (keysToDelete.length > 0) {
              await removeBatch(keysToDelete);
            }
          });
        },
      },
    },
    saveCreds: async () => {
      const nowIso = new Date().toISOString();
      const row = {
        tenant_id: safeTenantId,
        key_id: 'creds',
        key_data: serializeAuthData(creds),
        updated_at: nowIso,
      };
      await enqueueWrite(() => writeBatch([row]));
    },
    flushWrites: async () => {
      await writeQueue.catch(() => {});
    },
  };
}

async function loadTenantAuthState(safeTenantId) {
  if (!supabase || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(
      'Supabase PostgreSQL persistence requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in environment variables.'
    );
  }
  const tableReady = await ensureAuthSessionsTable();
  if (!tableReady) {
    throw new Error(
      `Supabase table public.${WHATSAPP_AUTH_SESSIONS_TABLE} is not accessible. Create it in Supabase SQL Editor and verify SUPABASE_SERVICE_ROLE_KEY.`
    );
  }
  const res = await useSupabaseAuthState(supabase, safeTenantId);
  return { ...res, storageMode: 'supabase-postgresql' };
}

function wipeLocalAuthDirsForTenant(safeTenantId) {
  const safeId = sanitizePortalUserId(safeTenantId);
  if (!safeId) return;
  const candidateRoots = [
    path.resolve(process.cwd(), 'wa_auth'),
    path.resolve(process.cwd(), 'baileys_auth'),
  ];
  for (const root of candidateRoots) {
    const target = path.resolve(root, `session_${safeId}`);
    if (!target.startsWith(root + path.sep)) continue;
    try {
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
      if (fs.existsSync(root)) {
        fs.mkdirSync(target, { recursive: true });
      }
    } catch {
      // ignore local fs cleanup error when running stateless/read-only
    }
  }
}

async function deleteTenantAuthState(supabaseClient, tenantId) {
  const safeTenantId = sanitizePortalUserId(tenantId);
  if (!safeTenantId) return;

  wipeLocalAuthDirsForTenant(safeTenantId);

  if (!supabaseClient) return;

  const { error } = await supabaseClient
    .from(WHATSAPP_AUTH_SESSIONS_TABLE)
    .delete()
    .eq('tenant_id', safeTenantId);
  if (error) {
    console.error(
      `[Baileys-Auth] Failed clearing auth rows for tenant ${safeTenantId}:`,
      error.message
    );
  }
}

async function hasPersistedTenantCreds(supabaseClient, tenantId) {
  const safeTenantId = sanitizePortalUserId(tenantId);
  if (!safeTenantId || !supabaseClient) return { exists: false, registered: false };

  const { data, error } = await supabaseClient
    .from(WHATSAPP_AUTH_SESSIONS_TABLE)
    .select('tenant_id, key_data')
    .eq('tenant_id', safeTenantId)
    .eq('key_id', 'creds')
    .maybeSingle();
  if (error || !data?.tenant_id) return { exists: false, registered: false };

  let registered = false;
  try {
    const parsed = deserializeAuthData(data.key_data);
    registered = Boolean(parsed?.registered || parsed?.me?.id);
  } catch {
    registered = false;
  }
  return { exists: true, registered };
}

async function listPersistedTenantIds(supabaseClient) {
  if (!supabaseClient) return [];
  const tenantSet = new Set();

  // Primary lookup: every linked tenant stores a 'creds' row in whatsapp_auth_sessions
  const { data: credsRows, error: credsErr } = await supabaseClient
    .from(WHATSAPP_AUTH_SESSIONS_TABLE)
    .select('tenant_id')
    .eq('key_id', 'creds');

  if (credsErr) {
    console.error(
      `[Baileys-Gateway] Unable to query ${WHATSAPP_AUTH_SESSIONS_TABLE}: ${credsErr.message}`
    );
    if (/relation .* does not exist|does not exist|schema cache/i.test(credsErr.message)) {
      console.warn(
        `[Baileys-Gateway] Run this SQL once in Supabase SQL Editor to create the session table:\n${WHATSAPP_AUTH_SESSIONS_DDL}`
      );
    }
    return [];
  }

  for (const row of credsRows || []) {
    const safeId = sanitizePortalUserId(row?.tenant_id);
    if (safeId) tenantSet.add(safeId);
  }

  // Fallback distinct scan in case any tenant rows exist beyond creds lookup
  if (tenantSet.size === 0) {
    const { data: allRows } = await supabaseClient
      .from(WHATSAPP_AUTH_SESSIONS_TABLE)
      .select('tenant_id')
      .limit(5000);
    for (const row of allRows || []) {
      const safeId = sanitizePortalUserId(row?.tenant_id);
      if (safeId) tenantSet.add(safeId);
    }
  }

  return Array.from(tenantSet);
}

async function ensureAuthSessionsTable() {
  if (!supabase) return false;
  const { error } = await supabase
    .from(WHATSAPP_AUTH_SESSIONS_TABLE)
    .select('tenant_id')
    .limit(1);

  if (!error) return true;

  // If direct PostgreSQL DATABASE_URL is also provided (e.g. Railway / Supabase Pooler), auto-bootstrap the table
  if (
    process.env.DATABASE_URL &&
    /relation .* does not exist|does not exist|schema cache/i.test(error.message)
  ) {
    try {
      const pgMod = await import('pg');
      const Pool = pgMod.default?.Pool ?? pgMod.Pool;
      const pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: { rejectUnauthorized: false },
      });
      await pool.query(WHATSAPP_AUTH_SESSIONS_DDL);
      await pool.end();
      console.log(
        `[Baileys-Gateway] Auto-created PostgreSQL table public.${WHATSAPP_AUTH_SESSIONS_TABLE}.`
      );
      return true;
    } catch (pgErr) {
      console.warn(
        `[Baileys-Gateway] Auto-DDL via DATABASE_URL failed: ${pgErr?.message}`
      );
    }
  }

  console.warn(
    `[Baileys-Gateway] Table public.${WHATSAPP_AUTH_SESSIONS_TABLE} check returned: ${error.message}`
  );
  if (/relation .* does not exist|does not exist|schema cache/i.test(error.message)) {
    console.warn(
      `[Baileys-Gateway] Please run the migration SQL once in Supabase SQL Editor:\n${WHATSAPP_AUTH_SESSIONS_DDL}`
    );
  }
  return false;
}

// ============================================================================
// MULTI-SESSION BAILEYS SOCKET ENGINE
// ============================================================================

const sockets = new Map(); // sessionKey -> WASocket
const states = new Map(); // sessionKey -> { portalUserId, sessionKey, status, qrDataUrl, phone, lastError, updatedAt, reconnectAttempts, restart515Attempts }
const pendingQrWaiters = new Map(); // sessionKey -> Array<() => void>
const reconnectTimers = new Map(); // sessionKey -> Timeout
const activeFlushCallbacks = new Map(); // sessionKey -> () => Promise<void>
const manualLogoutInProgress = new Set(); // sessionKey
let isShuttingDown = false;
const memoryLogs = [];
const dedupeKeys = new Set();

function normalizePairingPhoneNumber(rawPhone) {
  let digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 11 && digits.startsWith('03')) {
    digits = `92${digits.slice(1)}`;
  } else if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  if (digits.length < 10 || digits.length > 15 || digits.startsWith('0')) {
    return null;
  }
  return digits;
}

function formatEightDigitPairingCode(rawCode) {
  const clean = String(rawCode || '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
  if (clean.length === 8) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean || String(rawCode || '').trim();
}

async function resolveLiveWaWebVersion() {
  if (typeof fetchLatestWaWebVersion === 'function') {
    try {
      const res = await fetchLatestWaWebVersion({});
      if (
        Array.isArray(res?.version) &&
        res.version.length === 3 &&
        Number(res.version[1]) >= 3000
      ) {
        return {
          version: [Number(res.version[0]), Number(res.version[1]), Number(res.version[2])],
          source: 'fetchLatestWaWebVersion',
        };
      }
    } catch (err) {
      console.warn('[Baileys-Gateway] fetchLatestWaWebVersion warning:', err?.message);
    }
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const resp = await fetch(
      'https://web.whatsapp.com/check-update?version=2.3000.0&platform=web',
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      }
    ).finally(() => clearTimeout(timeout));
    if (resp.ok) {
      const data = await resp.json().catch(() => null);
      const parts = String(data?.currentVersion || '')
        .split('.')
        .map((n) => Number(n));
      if (
        parts.length === 3 &&
        parts.every((n) => Number.isFinite(n) && n > 0) &&
        parts[1] >= 3000
      ) {
        return {
          version: [parts[0], parts[1], parts[2]],
          source: 'web.whatsapp.com/check-update',
        };
      }
    }
  } catch (err) {
    console.warn('[Baileys-Gateway] web.whatsapp.com/check-update warning:', err?.message);
  }

  if (typeof fetchLatestBaileysVersion === 'function') {
    try {
      const res = await fetchLatestBaileysVersion();
      if (
        Array.isArray(res?.version) &&
        res.version.length === 3 &&
        Number(res.version[1]) >= 3000
      ) {
        return {
          version: [Number(res.version[0]), Number(res.version[1]), Number(res.version[2])],
          source: 'fetchLatestBaileysVersion',
        };
      }
    } catch (err) {
      console.warn('[Baileys-Gateway] fetchLatestBaileysVersion warning:', err?.message);
    }
  }

  const pkgDefault = DEFAULT_CONNECTION_CONFIG?.version;
  if (Array.isArray(pkgDefault) && pkgDefault.length === 3) {
    return {
      version: [Number(pkgDefault[0]), Number(pkgDefault[1]), Number(pkgDefault[2])],
      source: 'DEFAULT_CONNECTION_CONFIG',
    };
  }

  throw new Error('Unable to resolve current WhatsApp Web protocol version.');
}

function getOrCreateState(portalUserId) {
  const safeId = sanitizePortalUserId(portalUserId);
  if (!safeId) throw new Error('Invalid portalUserId.');
  const sessionKey = `session_${safeId}`;
  if (!states.has(sessionKey)) {
    states.set(sessionKey, {
      portalUserId: safeId,
      sessionKey,
      status: 'DISCONNECTED',
      qrDataUrl: null,
      pairingCode: null,
      pairingPhone: null,
      phone: null,
      waVersion: null,
      lastError: null,
      lastDisconnectCode: null,
      lastDisconnectReason: null,
      updatedAt: new Date().toISOString(),
      reconnectAttempts: 0,
      restart515Attempts: 0,
      handshakeResetAttempts: 0,
    });
  }
  return states.get(sessionKey);
}

function clearPendingReconnect(sessionKey) {
  const timer = reconnectTimers.get(sessionKey);
  if (timer) {
    clearTimeout(timer);
    reconnectTimers.delete(sessionKey);
  }
}

function notifyQrWaiters(sessionKey) {
  const list = pendingQrWaiters.get(sessionKey);
  if (list && list.length > 0) {
    pendingQrWaiters.delete(sessionKey);
    for (const fn of list) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }
}

async function syncUserStatusInSupabase(portalUserId, status, phone) {
  if (!supabase) return;
  try {
    const patch = { whatsapp_status: status };
    if (phone !== undefined) patch.whatsapp_phone = phone;
    await supabase.from('portal_users').update(patch).eq('id', portalUserId);
  } catch {
    // ignore if columns not migrated yet
  }
}

async function startBaileysSession(portalUserId, waitMs = 12000, options = {}) {
  const safeId = sanitizePortalUserId(portalUserId);
  if (!safeId) throw new Error('Invalid portalUserId.');

  const sessionKey = `session_${safeId}`;
  const state = getOrCreateState(safeId);
  const { forceReconnect = false, pairingPhoneNumber = null } = options;
  const cleanPairingPhone = pairingPhoneNumber
    ? normalizePairingPhoneNumber(pairingPhoneNumber)
    : null;

  if (!forceReconnect && !cleanPairingPhone && state.status === 'CONNECTED' && sockets.has(sessionKey)) {
    return { ...state };
  }
  if (!forceReconnect && !cleanPairingPhone && state.status === 'QR_READY' && state.qrDataUrl && sockets.has(sessionKey)) {
    return { ...state };
  }

  manualLogoutInProgress.delete(sessionKey);
  clearPendingReconnect(sessionKey);

  // Clean up any stale socket before opening a new one
  const existingSock = sockets.get(sessionKey);
  if (existingSock) {
    sockets.delete(sessionKey);
    try {
      existingSock.ev.removeAllListeners('connection.update');
      existingSock.ev.removeAllListeners('creds.update');
      existingSock.ws?.close?.();
      existingSock.end(undefined);
    } catch {
      // ignore
    }
  }

  state.status = 'CONNECTING';
  state.qrDataUrl = null;
  state.pairingCode = null;
  state.pairingPhone = cleanPairingPhone;
  state.lastError = null;
  state.updatedAt = new Date().toISOString();

  const {
    state: authState,
    saveCreds,
    flushWrites,
    storageMode,
  } = await loadTenantAuthState(safeId);

  const { version, source: versionSource } = await resolveLiveWaWebVersion();
  state.waVersion = version;
  console.log(
    `[Baileys-Gateway] Tenant ${safeId} using live WA Web version ${JSON.stringify(version)} (source=${versionSource}, auth=${storageMode})`
  );

  const sock = makeWASocket({
    version,
    auth: authState,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async () => undefined,
    keepAliveIntervalMs: 25000,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
  });

  // Close any socket that may have raced while awaiting auth state
  const racedSock = sockets.get(sessionKey);
  if (racedSock && racedSock !== sock) {
    try {
      racedSock.ev.removeAllListeners('connection.update');
      racedSock.ev.removeAllListeners('creds.update');
      racedSock.ws?.close?.();
      racedSock.end(undefined);
    } catch {
      // ignore
    }
  }
  sockets.set(sessionKey, sock);

  let pendingCredsSave = Promise.resolve();
  activeFlushCallbacks.set(sessionKey, async () => {
    await pendingCredsSave.catch(() => {});
    await flushWrites().catch(() => {});
  });

  sock.ev.on('creds.update', () => {
    pendingCredsSave = pendingCredsSave
      .catch(() => {})
      .then(() => saveCreds())
      .catch((err) => {
        console.error(
          `[Baileys-Gateway] Failed saving creds (${storageMode}) for tenant ${safeId}:`,
          err?.message
        );
      });
  });

  let pairingCodeRequested = false;
  let pairingFallbackTimer = null;
  const clearPairingTimer = () => {
    if (pairingFallbackTimer) {
      clearTimeout(pairingFallbackTimer);
      pairingFallbackTimer = null;
    }
  };

  const triggerPairingCodeRequest = async () => {
    if (!cleanPairingPhone || pairingCodeRequested) return;
    if (sockets.get(sessionKey) !== sock) return;
    if (sock.authState?.creds?.registered) return;
    pairingCodeRequested = true;
    clearPairingTimer();
    try {
      const rawCode = await sock.requestPairingCode(cleanPairingPhone);
      const formatted = formatEightDigitPairingCode(rawCode);
      console.log(
        `[Baileys-Gateway] Generated 8-digit pairing code for tenant ${safeId} (phone=${cleanPairingPhone})`
      );
      state.pairingCode = formatted;
      state.pairingPhone = cleanPairingPhone;
      state.status = 'QR_READY';
      state.lastError = null;
      state.updatedAt = new Date().toISOString();
      notifyQrWaiters(sessionKey);
    } catch (pairErr) {
      const msg = pairErr?.message || 'Failed to request 8-digit pairing code from WhatsApp.';
      console.error(`[Baileys-Gateway] requestPairingCode failed for tenant ${safeId}:`, msg);
      state.lastError = msg;
      state.lastDisconnectReason = msg;
      state.updatedAt = new Date().toISOString();
      notifyQrWaiters(sessionKey);
    }
  };

  if (cleanPairingPhone && !authState?.creds?.registered) {
    pairingFallbackTimer = setTimeout(() => {
      triggerPairingCodeRequest().catch(() => {});
    }, 2500);
  }

  sock.ev.on('connection.update', async (update) => {
    // Ignore events from superseded sockets
    if (sockets.get(sessionKey) !== sock) return;

    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      if (cleanPairingPhone && !sock.authState?.creds?.registered) {
        triggerPairingCodeRequest().catch(() => {});
      }
      try {
        const dataUrl = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
        state.qrDataUrl = dataUrl;
        state.status = 'QR_READY';
        state.lastError = null;
        state.handshakeResetAttempts = 0;
        state.updatedAt = new Date().toISOString();
        if (!cleanPairingPhone) {
          notifyQrWaiters(sessionKey);
        }
      } catch (qrErr) {
        state.lastError = qrErr?.message || 'Failed to render QR code';
      }
    }

    if (connection === 'open') {
      clearPairingTimer();
      const rawJid = sock.user?.id || '';
      const phoneDigits = rawJid.split(':')[0]?.split('@')[0] || null;
      state.status = 'CONNECTED';
      state.qrDataUrl = null;
      state.pairingCode = null;
      state.pairingPhone = null;
      state.phone = phoneDigits ? `+${phoneDigits}` : null;
      state.lastError = null;
      state.lastDisconnectCode = null;
      state.lastDisconnectReason = null;
      state.reconnectAttempts = 0;
      state.restart515Attempts = 0;
      state.handshakeResetAttempts = 0;
      state.updatedAt = new Date().toISOString();
      await syncUserStatusInSupabase(safeId, 'CONNECTED', state.phone);
      notifyQrWaiters(sessionKey);
      console.log(
        `[Baileys-Gateway] Connected tenant ${safeId} (${state.phone || 'active'}) [${storageMode}]`
      );
    }

    if (connection === 'close') {
      clearPairingTimer();
      const rawStatusCode =
        lastDisconnect?.error?.output?.statusCode ??
        lastDisconnect?.error?.statusCode ??
        null;
      const statusCode = typeof rawStatusCode === 'number' ? rawStatusCode : null;
      const rawReason =
        String(lastDisconnect?.error?.message || '').trim() ||
        `Connection closed (code ${statusCode ?? 'unknown'})`;
      const loggedOut =
        statusCode === DisconnectReason.loggedOut || statusCode === 401;
      const handshakeRejected = statusCode === 405;
      const restartRequired =
        statusCode === DisconnectReason.restartRequired || statusCode === 515;

      state.lastDisconnectCode = statusCode;
      state.lastDisconnectReason = rawReason;
      sockets.delete(sessionKey);

      // If process is shutting down for a Railway restart/redeploy, preserve all auth rows cleanly
      if (isShuttingDown) {
        clearPendingReconnect(sessionKey);
        return;
      }

      // If this close was triggered by an explicit logout/reset call, do not auto-reconnect here
      if (manualLogoutInProgress.has(sessionKey)) {
        manualLogoutInProgress.delete(sessionKey);
        return;
      }

      // On 405 (handshake rejection) or 401 (loggedOut): wipe stale auth state and STOP auto-retrying
      // Wait cleanly for the user to click "Refresh QR" or "Get 8-Digit Pairing Code"
      if (handshakeRejected || loggedOut) {
        clearPendingReconnect(sessionKey);
        activeFlushCallbacks.delete(sessionKey);
        state.status = 'DISCONNECTED';
        state.qrDataUrl = null;
        state.pairingCode = null;
        state.pairingPhone = null;
        state.phone = null;
        state.reconnectAttempts = 0;
        state.restart515Attempts = 0;
        state.handshakeResetAttempts = 0;

        state.lastError = handshakeRejected
          ? `WhatsApp handshake rejected (Code 405: ${rawReason}). Stale session cleared — click "Refresh QR" or use "Get 8-Digit Pairing Code".`
          : `Device unlinked / logged out from WhatsApp (Code 401: ${rawReason}). Stale session cleared — click "Refresh QR" or use "Get 8-Digit Pairing Code".`;
        state.updatedAt = new Date().toISOString();

        console.log(
          `[Baileys-Gateway] Tenant ${safeId} closed with code ${statusCode} (${rawReason}) — wiped ${WHATSAPP_AUTH_SESSIONS_TABLE} and local auth dir; paused auto-retry.`
        );
        await deleteTenantAuthState(supabase, safeId);
        await syncUserStatusInSupabase(safeId, 'DISCONNECTED', null);
        notifyQrWaiters(sessionKey);
        return;
      }

      // Flush any pending creds/Signal key writes to Supabase BEFORE reconnecting (NEVER delete session rows)
      try {
        await pendingCredsSave;
        await flushWrites();
      } catch {
        // ignore flush error before reconnect retry
      }

      // Handle WhatsApp QR / pairing-code handoff (515 restartRequired):
      // Preserve whatsapp_auth_sessions and reconnect within 1 second
      if (restartRequired) {
        state.qrDataUrl = null;
        state.pairingCode = null;
        state.status = 'CONNECTING';
        state.lastError = null;
        state.updatedAt = new Date().toISOString();
        state.restart515Attempts = (state.restart515Attempts || 0) + 1;

        const delayMs =
          state.restart515Attempts <= 3
            ? 800
            : RECONNECT_BACKOFF_MS[
                Math.min(state.restart515Attempts - 4, RECONNECT_BACKOFF_MS.length - 1)
              ];
        console.log(
          `[Baileys-Gateway] Restart required (515) for tenant ${safeId} (attempt ${state.restart515Attempts}) — credentials preserved in Supabase; reconnecting in ${delayMs}ms...`
        );
        clearPendingReconnect(sessionKey);
        const timer = setTimeout(() => {
          reconnectTimers.delete(sessionKey);
          if (!isShuttingDown && !sockets.has(sessionKey) && !manualLogoutInProgress.has(sessionKey)) {
            startBaileysSession(safeId, 0, { forceReconnect: true }).catch((err) => {
              console.warn(
                `[Baileys-Gateway] 515 reconnect failed for tenant ${safeId}:`,
                err?.message
              );
            });
          }
        }, delayMs);
        reconnectTimers.set(sessionKey, timer);
        return;
      }

      // Any other non-401/405 disconnect: auto-reconnect ONLY for already-linked sessions
      const persisted = await hasPersistedTenantCreds(supabase, safeId);
      const isLinkedSession = Boolean(
        persisted.registered || state.phone || authState?.creds?.registered || authState?.creds?.me?.id
      );

      if (!isLinkedSession) {
        state.status = 'DISCONNECTED';
        state.qrDataUrl = null;
        state.pairingCode = null;
        state.lastError = statusCode
          ? `WhatsApp disconnected (code ${statusCode}): ${rawReason}`
          : `Pairing closed (${rawReason}). Click Refresh QR or use 8-Digit Pairing Code.`;
        state.updatedAt = new Date().toISOString();
        notifyQrWaiters(sessionKey);
        return;
      }

      const backoffIndex = Math.min(state.reconnectAttempts, RECONNECT_BACKOFF_MS.length - 1);
      const delayMs = RECONNECT_BACKOFF_MS[backoffIndex];
      state.reconnectAttempts += 1;
      state.status = 'CONNECTING';
      state.qrDataUrl = null;
      state.lastError = `Connection closed (code ${statusCode ?? 'network'}: ${rawReason}) — reconnecting in ${delayMs / 1000}s...`;
      state.updatedAt = new Date().toISOString();
      notifyQrWaiters(sessionKey);

      console.log(
        `[Baileys-Gateway] Tenant ${safeId} closed (statusCode=${statusCode ?? 'unknown'}, reason=${rawReason}) — preserving Supabase session; auto-reconnecting in ${delayMs / 1000}s (attempt ${state.reconnectAttempts})...`
      );

      clearPendingReconnect(sessionKey);
      const timer = setTimeout(() => {
        reconnectTimers.delete(sessionKey);
        if (isShuttingDown || sockets.has(sessionKey) || manualLogoutInProgress.has(sessionKey)) {
          return;
        }
        startBaileysSession(safeId, 0, { forceReconnect: true }).catch((err) => {
          console.warn(
            `[Baileys-Gateway] Exponential backoff reconnect failed for tenant ${safeId}:`,
            err?.message
          );
        });
      }, delayMs);
      reconnectTimers.set(sessionKey, timer);
    }
  });

  if (waitMs > 0 && state.status === 'CONNECTING') {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      const list = pendingQrWaiters.get(sessionKey) || [];
      list.push(() => {
        clearTimeout(timer);
        resolve();
      });
      pendingQrWaiters.set(sessionKey, list);
    });
  }

  return { ...state };
}

async function resetBaileysSession(portalUserId, waitMs = 12000, options = {}) {
  const safeId = sanitizePortalUserId(portalUserId);
  if (!safeId) throw new Error('Invalid portalUserId.');
  const sessionKey = `session_${safeId}`;
  const state = getOrCreateState(safeId);

  manualLogoutInProgress.add(sessionKey);
  clearPendingReconnect(sessionKey);
  activeFlushCallbacks.delete(sessionKey);

  try {
    const sock = sockets.get(sessionKey);
    if (sock) {
      sockets.delete(sessionKey);
      try {
        sock.ev.removeAllListeners('connection.update');
        sock.ev.removeAllListeners('creds.update');
      } catch {
        // ignore
      }
      try {
        sock.ws?.close?.();
      } catch {
        // ignore
      }
      try {
        sock.end(undefined);
      } catch {
        // ignore
      }
    }

    await deleteTenantAuthState(supabase, safeId);
  } finally {
    manualLogoutInProgress.delete(sessionKey);
  }

  state.status = 'DISCONNECTED';
  state.qrDataUrl = null;
  state.pairingCode = null;
  state.pairingPhone = null;
  state.phone = null;
  state.lastError = null;
  state.lastDisconnectCode = null;
  state.lastDisconnectReason = null;
  state.reconnectAttempts = 0;
  state.restart515Attempts = 0;
  state.handshakeResetAttempts = 0;
  state.updatedAt = new Date().toISOString();
  await syncUserStatusInSupabase(safeId, 'CONNECTING', null);

  console.log(`[Baileys-Gateway] Reset session for tenant ${safeId} — cleared stale auth and starting fresh socket...`);
  return startBaileysSession(safeId, waitMs, {
    forceReconnect: true,
    pairingPhoneNumber: options.pairingPhoneNumber || null,
  });
}

async function requestBaileysPairingCode(portalUserId, rawPhoneNumber) {
  const safeId = sanitizePortalUserId(portalUserId);
  if (!safeId) throw new Error('Invalid portalUserId.');
  const cleanPhone = normalizePairingPhoneNumber(rawPhoneNumber);
  if (!cleanPhone) {
    throw new Error(
      'Enter a valid WhatsApp phone number with country code and no "+" (e.g. 923234193599).'
    );
  }
  const session = await resetBaileysSession(safeId, 12000, {
    pairingPhoneNumber: cleanPhone,
  });
  return {
    ok: Boolean(session.pairingCode),
    pairingCode: session.pairingCode || null,
    rawCode: session.pairingCode ? session.pairingCode.replace(/-/g, '') : null,
    phoneNumber: cleanPhone,
    session,
    error:
      session.pairingCode
        ? undefined
        : session.lastError ||
          session.lastDisconnectReason ||
          'Could not obtain an 8-digit pairing code from WhatsApp. Please try again.',
  };
}

async function logoutBaileysSession(portalUserId) {
  const safeId = sanitizePortalUserId(portalUserId);
  if (!safeId) throw new Error('Invalid portalUserId.');
  const sessionKey = `session_${safeId}`;
  const state = getOrCreateState(safeId);

  manualLogoutInProgress.add(sessionKey);
  clearPendingReconnect(sessionKey);

  try {
    const sock = sockets.get(sessionKey);
    if (sock) {
      sockets.delete(sessionKey);
      try {
        sock.ev.removeAllListeners('connection.update');
        sock.ev.removeAllListeners('creds.update');
      } catch {
        // ignore
      }
      try {
        await sock.logout();
      } catch {
        try {
          sock.end(undefined);
        } catch {
          // ignore
        }
      }
    }

    await deleteTenantAuthState(supabase, safeId);
  } finally {
    manualLogoutInProgress.delete(sessionKey);
  }

  state.status = 'DISCONNECTED';
  state.qrDataUrl = null;
  state.phone = null;
  state.lastError = null;
  state.reconnectAttempts = 0;
  state.restart515Attempts = 0;
  state.updatedAt = new Date().toISOString();
  await syncUserStatusInSupabase(safeId, 'DISCONNECTED', null);
  notifyQrWaiters(sessionKey);
  return { ...state };
}

function getConnectedUserIds() {
  const set = new Set();
  for (const [key, st] of states.entries()) {
    if (st.status === 'CONNECTED' && sockets.has(key)) {
      set.add(st.portalUserId);
    }
  }
  return set;
}

function resolveSenderHierarchy(subscriber, allPortalUsers) {
  const connected = getConnectedUserIds();
  const byId = new Map();
  for (const u of allPortalUsers) {
    if (u?.id) byId.set(String(u.id), u);
  }

  const subDealer = subscriber?.sub_dealer_id ? byId.get(String(subscriber.sub_dealer_id)) || null : null;
  const effDealerId = subscriber?.dealer_id || subDealer?.parent_dealer_id || null;
  const dealer = effDealerId ? byId.get(String(effDealerId)) || null : null;
  const admins = allPortalUsers.filter((u) => getEffectiveTier(u) === 'ADMIN');
  const masterAdmin = admins.find((a) => connected.has(String(a.id))) || admins[0] || null;

  if (subDealer && canSubDealerUseOwnWhatsApp(subDealer, dealer) && connected.has(String(subDealer.id))) {
    return {
      senderUser: subDealer,
      senderPortalUserId: String(subDealer.id),
      senderTier: 'SUB_DEALER',
      companyName: resolveDisplayCompanyName(subDealer),
      supportPhone: String(subDealer.whatsapp_support_phone || subDealer.whatsapp_phone || subDealer.phone || '').trim(),
      senderPhone: states.get(`session_${subDealer.id}`)?.phone || subDealer.whatsapp_phone || null,
      isConnected: true,
      autoSendEnabled: subDealer.whatsapp_auto_send !== false,
    };
  }

  if (dealer && connected.has(String(dealer.id))) {
    return {
      senderUser: dealer,
      senderPortalUserId: String(dealer.id),
      senderTier: 'DEALER',
      companyName: resolveDisplayCompanyName(dealer),
      supportPhone: String(dealer.whatsapp_support_phone || dealer.whatsapp_phone || dealer.phone || '').trim(),
      senderPhone: states.get(`session_${dealer.id}`)?.phone || dealer.whatsapp_phone || null,
      isConnected: true,
      autoSendEnabled: dealer.whatsapp_auto_send !== false,
    };
  }

  const adminId = masterAdmin?.id ? String(masterAdmin.id) : null;
  return {
    senderUser: masterAdmin,
    senderPortalUserId: adminId,
    senderTier: 'ADMIN',
    companyName: resolveDisplayCompanyName(masterAdmin, DEFAULT_MASTER_COMPANY_NAME),
    supportPhone: String(masterAdmin?.whatsapp_support_phone || masterAdmin?.whatsapp_phone || masterAdmin?.phone || '').trim(),
    senderPhone: (adminId && states.get(`session_${adminId}`)?.phone) || masterAdmin?.whatsapp_phone || null,
    isConnected: Boolean(adminId && connected.has(adminId)),
    autoSendEnabled: masterAdmin ? masterAdmin.whatsapp_auto_send !== false : true,
  };
}

async function logDelivery(entry) {
  const row = {
    id: `mem-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    created_at: new Date().toISOString(),
    ...entry,
  };
  memoryLogs.unshift(row);
  if (memoryLogs.length > 300) memoryLogs.length = 300;

  if (supabase) {
    try {
      const { error } = await supabase.from('whatsapp_logs').insert([entry]);
      if (error && /tenant_id/i.test(String(error.message || '')) && 'tenant_id' in entry) {
        const { tenant_id: _ignored, ...fallbackEntry } = entry;
        await supabase.from('whatsapp_logs').insert([fallbackEntry]);
      }
    } catch {
      // keep in-memory ring buffer fallback if whatsapp_logs table is not created yet
    }
  }
}

async function sendAutomatedMessage({
  subscriber,
  subscriberUsername,
  eventType,
  messageVars = {},
  to = null,
  groupJid = null,
  customMessage = null,
  forceSenderPortalUserId,
  manualTrigger = false,
  tenantId = DEFAULT_TENANT_ID,
}) {
  const activeTenantId = sanitizeTenantId(tenantId || subscriber?.tenant_id) || DEFAULT_TENANT_ID;
  let allUsers = [];
  let paymentAccounts = [];
  let tenantCompanyName = DEFAULT_MASTER_COMPANY_NAME;
  let tenantHelpline = '';
  if (supabase) {
    try {
      const { data: usersData, error: usersErr } = await supabase.from('portal_users').select('*');
      if (!usersErr && Array.isArray(usersData)) {
        allUsers = usersData.filter((u) => doesRowBelongToTenant(u, activeTenantId));
      }
    } catch {
      // keep empty fallback if portal_users lookup fails
    }

    try {
      const { data: accountsData, error: accountsErr } = await supabase
        .from('payment_accounts')
        .select('*')
        .eq('is_active', true);
      if (!accountsErr && Array.isArray(accountsData)) {
        paymentAccounts = accountsData.filter((a) => doesRowBelongToTenant(a, activeTenantId));
      }
    } catch {
      // ignore if payment_accounts table is missing
    }

    try {
      const { data: tenantData, error: tenantErr } = await supabase
        .from('tenants')
        .select('company_name, helpline_phone')
        .eq('id', activeTenantId)
        .maybeSingle();
      if (!tenantErr && tenantData) {
        if (tenantData.company_name) {
          tenantCompanyName = String(tenantData.company_name).trim() || DEFAULT_MASTER_COMPANY_NAME;
        }
        if (tenantData.helpline_phone) {
          tenantHelpline = String(tenantData.helpline_phone).trim();
        }
      }
    } catch {
      // ignore if tenants table is missing or unavailable
    }
  }

  let resolvedSub = subscriber ? { ...subscriber } : null;
  const normalizedSubUsername = String(
    subscriberUsername || resolvedSub?.username || messageVars?.username || ''
  )
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();

  if (normalizedSubUsername && allUsers.length > 0) {
    const matched =
      allUsers.find(
        (u) =>
          String(u.username || '')
            .trim()
            .replace(/^@+/, '')
            .toLowerCase() === normalizedSubUsername
      ) || null;
    if (matched) {
      resolvedSub = {
        ...matched,
        ...(resolvedSub || {}),
        id: matched.id,
        username: matched.username,
        full_name: resolvedSub?.full_name || matched.full_name,
        phone: resolvedSub?.phone || matched.phone,
        dealer_id: resolvedSub?.dealer_id ?? matched.dealer_id ?? null,
        sub_dealer_id: resolvedSub?.sub_dealer_id ?? matched.sub_dealer_id ?? null,
      };
    }
  }

  let sender;
  if (forceSenderPortalUserId) {
    const forced = allUsers.find((u) => String(u.id) === String(forceSenderPortalUserId)) || null;
    const connected = getConnectedUserIds().has(String(forceSenderPortalUserId));
    const tier = getEffectiveTier(forced);
    sender = {
      senderUser: forced,
      senderPortalUserId: String(forceSenderPortalUserId),
      senderTier: tier === 'OTHER' ? 'ADMIN' : tier,
      companyName: resolveDisplayCompanyName(forced, tenantCompanyName),
      supportPhone:
        String(forced?.whatsapp_support_phone || forced?.whatsapp_phone || forced?.phone || '').trim() ||
        tenantHelpline,
      senderPhone: states.get(`session_${forceSenderPortalUserId}`)?.phone || forced?.whatsapp_phone || null,
      isConnected: connected,
      autoSendEnabled: true,
    };
  } else {
    sender = resolveSenderHierarchy(resolvedSub, allUsers);
    if (sender.senderTier === 'ADMIN' && tenantCompanyName && (!sender.senderUser?.company_name || sender.companyName === DEFAULT_MASTER_COMPANY_NAME)) {
      sender.companyName = tenantCompanyName;
    }
    if (!sender.supportPhone && tenantHelpline) {
      sender.supportPhone = tenantHelpline;
    }
  }

  await loadAppSettingsCache();
  const customTemplates = {
    ...settingsCache.globalTemplates,
    ...(sender.senderPortalUserId ? settingsCache.scopedTemplates.get(String(sender.senderPortalUserId)) || {} : {}),
  };
  const teamGroupCfg =
    (sender.senderPortalUserId && settingsCache.scopedTeamGroups.get(String(sender.senderPortalUserId))) ||
    settingsCache.globalTeamGroup ||
    null;

  const rawPhone = messageVars.phone || resolvedSub?.phone || '';
  const explicitTarget = String(to || groupJid || '').trim();
  const explicitTargetIsGroup = Boolean(formatWhatsAppGroupJid(explicitTarget));

  let jid = null;
  let recipientDigits = formatWhatsAppDigits(rawPhone) || String(rawPhone || 'unknown');

  if (explicitTargetIsGroup || groupJid || eventType === 'COMPLAINT_CREATED_GROUP') {
    const candidateGroup = explicitTargetIsGroup
      ? explicitTarget
      : groupJid || teamGroupCfg?.groupJid || '';
    jid = formatWhatsAppGroupJid(candidateGroup);
    recipientDigits = jid
      ? teamGroupCfg?.groupName && teamGroupCfg?.groupJid?.toLowerCase() === jid
        ? `${teamGroupCfg.groupName} (${jid})`
        : jid
      : candidateGroup || 'UNCONFIGURED_TEAM_GROUP';
  } else if (explicitTarget) {
    // Preserve @g.us or @s.whatsapp.net exact as-is; format plain numbers (+923... / 03...) into 923...@s.whatsapp.net
    jid = formatWhatsAppJid(explicitTarget);
    recipientDigits = jid || explicitTarget;
  } else {
    jid = formatWhatsAppJid(rawPhone);
    recipientDigits = jid || formatWhatsAppDigits(rawPhone) || String(rawPhone || 'unknown');
  }

  const resolvedSubDiscount =
    messageVars.discountAmount !== undefined && messageVars.discountAmount !== null
      ? Math.max(0, Number(messageVars.discountAmount) || 0)
      : resolvedSub
        ? Math.max(
            0,
            Number(
              resolvedSub.discount_amount ?? resolvedSub.permissions?.monthly_discount ?? 0
            ) || 0
          )
        : 0;
  const resolvedSubBase =
    messageVars.baseAmount !== undefined && messageVars.baseAmount !== null
      ? Math.max(0, Number(messageVars.baseAmount) || 0)
      : Number(resolvedSub?.commercial_rate) > 0
        ? Number(resolvedSub.commercial_rate)
        : Number(resolvedSub?.monthly_fee) > 0
          ? Number(resolvedSub.monthly_fee)
          : undefined;

  const messageBody = buildAutomatedMessage(eventType, {
    ...messageVars,
    baseAmount: resolvedSubBase,
    discountAmount: resolvedSubDiscount,
    companyName: sender.companyName,
    supportPhone: messageVars.supportPhone || sender.supportPhone,
    subscriberName: messageVars.subscriberName || resolvedSub?.full_name || subscriberUsername,
    username: messageVars.username || resolvedSub?.username || subscriberUsername,
    phone: rawPhone,
    customMessage: customMessage || messageVars.customMessage,
    customTemplates,
    paymentAccounts:
      Array.isArray(messageVars.paymentAccounts) && messageVars.paymentAccounts.length > 0
        ? messageVars.paymentAccounts
        : paymentAccounts,
  });

  const loggedMessageBody =
    eventType === 'PORTAL_CREDENTIALS' || eventType === 'PROVISION_WELCOME'
      ? messageBody.replace(/(\*(?:PPPoE\s+)?Password:\*\s*)(.+)/gi, '$1••••••••')
      : messageBody;

  if (
    !manualTrigger &&
    !sender.autoSendEnabled &&
    eventType !== 'MANUAL_TEST' &&
    eventType !== 'CUSTOM_MESSAGE' &&
    eventType !== 'PORTAL_CREDENTIALS'
  ) {
    await logDelivery({
      tenant_id: activeTenantId,
      sender_portal_user_id: sender.senderPortalUserId,
      sender_company_name: sender.companyName,
      sender_phone: sender.senderPhone,
      sender_tier: sender.senderTier,
      subscriber_id: resolvedSub?.id || null,
      subscriber_username: resolvedSub?.username || subscriberUsername || null,
      recipient_phone: recipientDigits,
      dealer_id: resolvedSub?.dealer_id || null,
      sub_dealer_id: resolvedSub?.sub_dealer_id || null,
      event_type: eventType,
      message_body: loggedMessageBody,
      status: 'SKIPPED',
      error_message: 'Auto-send master switch is OFF for resolved sender.',
    });
    return {
      success: false,
      ok: false,
      status: 'SKIPPED',
      senderCompanyName: sender.companyName,
      skippedReason: 'Auto-send is turned OFF.',
    };
  }

  if (!jid) {
    const errMsg =
      eventType === 'COMPLAINT_CREATED_GROUP' || groupJid
        ? 'Team WhatsApp Work Group JID is not configured. Select your Team Group in WhatsApp & Branding.'
        : 'Missing or invalid subscriber WhatsApp phone number.';
    await logDelivery({
      tenant_id: activeTenantId,
      sender_portal_user_id: sender.senderPortalUserId,
      sender_company_name: sender.companyName,
      sender_phone: sender.senderPhone,
      sender_tier: sender.senderTier,
      subscriber_id: resolvedSub?.id || null,
      subscriber_username: resolvedSub?.username || normalizedSubUsername || null,
      recipient_phone: recipientDigits,
      dealer_id: resolvedSub?.dealer_id || null,
      sub_dealer_id: resolvedSub?.sub_dealer_id || null,
      event_type: eventType,
      message_body: loggedMessageBody,
      status: 'FAILED',
      error_message: errMsg,
    });
    return {
      success: false,
      ok: false,
      status: 'FAILED',
      senderCompanyName: sender.companyName,
      error: errMsg,
    };
  }

  const sock = sender.senderPortalUserId ? sockets.get(`session_${sender.senderPortalUserId}`) : null;
  if (!sender.isConnected || !sock) {
    await logDelivery({
      tenant_id: activeTenantId,
      sender_portal_user_id: sender.senderPortalUserId,
      sender_company_name: sender.companyName,
      sender_phone: sender.senderPhone,
      sender_tier: sender.senderTier,
      subscriber_id: resolvedSub?.id || null,
      subscriber_username: resolvedSub?.username || normalizedSubUsername || null,
      recipient_phone: recipientDigits,
      dealer_id: resolvedSub?.dealer_id || null,
      sub_dealer_id: resolvedSub?.sub_dealer_id || null,
      event_type: eventType,
      message_body: loggedMessageBody,
      status: 'FAILED',
      error_message: `No connected Baileys WhatsApp session available for ${sender.companyName}.`,
    });
    return {
      success: false,
      ok: false,
      status: 'FAILED',
      senderCompanyName: sender.companyName,
      error: `WhatsApp session not connected for ${sender.companyName}. Pair your WhatsApp QR first.`,
    };
  }

  try {
    await sock.sendMessage(jid, { text: messageBody });
    await logDelivery({
      tenant_id: activeTenantId,
      sender_portal_user_id: sender.senderPortalUserId,
      sender_company_name: sender.companyName,
      sender_phone: sender.senderPhone,
      sender_tier: sender.senderTier,
      subscriber_id: resolvedSub?.id || null,
      subscriber_username: resolvedSub?.username || normalizedSubUsername || null,
      recipient_phone: recipientDigits,
      dealer_id: resolvedSub?.dealer_id || null,
      sub_dealer_id: resolvedSub?.sub_dealer_id || null,
      event_type: eventType,
      message_body: loggedMessageBody,
      status: 'SENT',
      error_message: null,
    });
    return {
      success: true,
      ok: true,
      status: 'SENT',
      jid,
      senderCompanyName: sender.companyName,
      senderPhone: sender.senderPhone,
    };
  } catch (err) {
    const errMsg = err?.message || 'WhatsApp socket send failed';
    await logDelivery({
      tenant_id: activeTenantId,
      sender_portal_user_id: sender.senderPortalUserId,
      sender_company_name: sender.companyName,
      sender_phone: sender.senderPhone,
      sender_tier: sender.senderTier,
      subscriber_id: resolvedSub?.id || null,
      subscriber_username: resolvedSub?.username || normalizedSubUsername || null,
      recipient_phone: recipientDigits,
      dealer_id: resolvedSub?.dealer_id || null,
      sub_dealer_id: resolvedSub?.sub_dealer_id || null,
      event_type: eventType,
      message_body: loggedMessageBody,
      status: 'FAILED',
      error_message: errMsg,
    });
    return {
      success: false,
      ok: false,
      status: 'FAILED',
      senderCompanyName: sender.companyName,
      error: errMsg,
    };
  }
}

// ============================================================================
// AUTHENTICATION & TENANT SCOPE RESOLUTION
// ============================================================================

async function resolveActor(req) {
  const jwtPayload = req.saasJwtPayload || null;
  const callerId = String(jwtPayload?.userId || req.headers['x-portal-user-id'] || '').trim();
  const callerUsername = String(jwtPayload?.username || req.headers['x-portal-username'] || '')
    .trim()
    .toLowerCase();

  let rawUsers = [];
  if (supabase) {
    const { data } = await supabase.from('portal_users').select('*');
    if (Array.isArray(data)) rawUsers = data;
  }

  let actor = null;
  if (rawUsers.length > 0) {
    actor =
      rawUsers.find((u) => callerId && String(u.id) === callerId) ||
      rawUsers.find((u) => callerUsername && String(u.username || '').trim().toLowerCase() === callerUsername) ||
      null;
  }

  if (!actor || !actor.id) {
    return {
      ok: false,
      statusCode: 401,
      error: 'Authentication required. Please log into the ISP portal first.',
      actor: null,
      allUsers: [],
      tenantId: req.tenantId || DEFAULT_TENANT_ID,
      isSuperAdmin: false,
      effectiveTier: 'OTHER',
      canPairOwnWhatsapp: false,
    };
  }

  const superAdmin = isSuperAdminRecord(actor);
  const actorTenantId = sanitizeTenantId(actor.tenant_id) || DEFAULT_TENANT_ID;
  const requestedTenantId = sanitizeTenantId(req.tenantId) || actorTenantId;

  // Enforce strict tenant isolation: non-super-admins cannot query/act on another ISP tenant
  if (!superAdmin && requestedTenantId !== actorTenantId) {
    return {
      ok: false,
      statusCode: 403,
      error: 'Cross-tenant access denied. Request tenant_id does not match your ISP organization.',
      actor: null,
      allUsers: [],
      tenantId: actorTenantId,
      isSuperAdmin: false,
      effectiveTier: 'OTHER',
      canPairOwnWhatsapp: false,
    };
  }

  const activeTenantId = superAdmin ? requestedTenantId : actorTenantId;
  const allUsers = rawUsers.filter((u) => doesRowBelongToTenant(u, activeTenantId));

  const effectiveTier = getEffectiveTier(actor);
  let canPairOwnWhatsapp = effectiveTier === 'ADMIN' || effectiveTier === 'DEALER';
  if (effectiveTier === 'SUB_DEALER') {
    const parentDealer = actor.parent_dealer_id
      ? allUsers.find((u) => String(u.id) === String(actor.parent_dealer_id)) || null
      : null;
    canPairOwnWhatsapp = canSubDealerUseOwnWhatsApp(actor, parentDealer);
  }

  return {
    ok: true,
    actor,
    allUsers,
    tenantId: activeTenantId,
    isSuperAdmin: superAdmin,
    effectiveTier,
    canPairOwnWhatsapp,
  };
}

// ============================================================================
// EXPRESS SERVER + CORS + MULTI-TENANT GUARD MIDDLEWARE + ROUTES
// ============================================================================

const app = express();

// Open CORS middleware for all routes including OPTIONS preflight requests
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-tenant-id, x-pairing-code, x-tenant-company, x-portal-user-id, x-portal-username, x-portal-role, x-portal-tier, x-portal-parent-dealer-id, x-portal-auth-token'
  );
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  return next();
});
app.use(express.json({ limit: '5mb' }));

// Strict Multi-Tenant Guard Middleware: validates x-tenant-id & verified Bearer JWT tenant claim
function tenantGuardMiddleware(req, res, next) {
  const authHeader = String(req.headers['authorization'] || '').trim();
  let jwtPayload = null;
  if (/^Bearer\s+/i.test(authHeader)) {
    const rawToken = authHeader.replace(/^Bearer\s+/i, '').trim();
    const verified = verifySaasJwt(rawToken);
    if (verified) {
      jwtPayload = verified;
    }
  }
  req.saasJwtPayload = jwtPayload;

  const rawHeaderTenant = req.headers['x-tenant-id'];
  let headerTenantId = null;
  if (rawHeaderTenant !== undefined && String(rawHeaderTenant).trim() !== '') {
    headerTenantId = sanitizeTenantId(rawHeaderTenant);
    if (!headerTenantId) {
      return res.status(400).json({
        success: false,
        error: 'Invalid x-tenant-id header format.',
      });
    }
  }

  const jwtTenantId = jwtPayload?.tenant_id ? sanitizeTenantId(jwtPayload.tenant_id) : null;
  const jwtRole = String(jwtPayload?.role || '').toUpperCase();
  const jwtIsSuperAdmin = jwtRole === 'SUPER_ADMIN' || (jwtRole === 'ADMIN' && jwtTenantId === DEFAULT_TENANT_ID && String(jwtPayload?.username || '').toLowerCase() === 'admin');

  // Trust verified JWT tenant_id unless a verified SUPER_ADMIN is explicitly impersonating via validated x-tenant-id
  if (jwtTenantId) {
    req.tenantId = jwtIsSuperAdmin && headerTenantId ? headerTenantId : jwtTenantId;
  } else {
    req.tenantId = headerTenantId || DEFAULT_TENANT_ID;
  }
  return next();
}

app.use(tenantGuardMiddleware);

// 0. Signed Multi-Tenant JWT Exchange Endpoint
app.post('/api/auth/tenant-token', async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ success: false, error: 'Database client not configured.' });
    }
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '').trim();
    if (!username || !password) {
      return res.status(400).json({ success: false, error: 'Username and password are required.' });
    }

    const { data: user, error } = await supabase
      .from('portal_users')
      .select('id, username, role, tenant_id, account_status')
      .ilike('username', username)
      .eq('password', password)
      .maybeSingle();

    if (error || !user) {
      return res.status(401).json({ success: false, error: 'Invalid credentials.' });
    }

    const resolvedTenantId = sanitizeTenantId(user.tenant_id) || DEFAULT_TENANT_ID;
    const superAdmin = isSuperAdminRecord(user);

    // Verify tenant SaaS subscription status for non-super-admins
    if (!superAdmin) {
      let tenantRow = null;
      try {
        const { data, error: tenantErr } = await supabase
          .from('tenants')
          .select('subscription_status, expiry_date')
          .eq('id', resolvedTenantId)
          .maybeSingle();
        if (!tenantErr && data) {
          tenantRow = data;
        }
      } catch {
        tenantRow = null;
      }
      if (tenantRow) {
        const st = String(tenantRow.subscription_status || 'ACTIVE').toUpperCase();
        const expMs = tenantRow.expiry_date ? Date.parse(tenantRow.expiry_date) : NaN;
        if (st === 'SUSPENDED' || (Number.isFinite(expMs) && expMs < Date.now())) {
          return res.status(403).json({
            success: false,
            error: 'SaaS Subscription Expired / Suspended — Contact Platform Administrator to Renew.',
          });
        }
      }
    }

    const token = signSaasJwt({
      userId: String(user.id),
      username: String(user.username),
      role: String(user.role || 'CLIENT').toUpperCase(),
      tenant_id: resolvedTenantId,
    });

    return res.json({
      success: true,
      token,
      tenant_id: resolvedTenantId,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'Failed to issue tenant session token.',
    });
  }
});

// 1. General Gateway & OLT Bridge Health Check
app.get('/api/health', (_req, res) => {
  return res.json({ ok: true, service: 'YouthNet Gateway & OLT Bridge' });
});

// 1B. WhatsApp Gateway Health Check
app.get('/api/whatsapp/health', (req, res) => {
  const connectedCount = getConnectedUserIds().size;
  res.json({
    success: true,
    ok: true,
    service: 'YouthNet Gateway & OLT Bridge',
    status: 'online',
    engine: 'baileys-standalone-multi-session',
    multiTenantGuard: true,
    tenantId: req.tenantId || DEFAULT_TENANT_ID,
    authStorage: supabase ? 'supabase-postgresql' : 'unconfigured',
    authTable: WHATSAPP_AUTH_SESSIONS_TABLE,
    activeSessionsCount: states.size,
    connectedSessionsCount: connectedCount,
    supabaseConfigured: Boolean(supabase),
    serviceRoleConfigured: Boolean(SUPABASE_SERVICE_ROLE_KEY),
    timestamp: new Date().toISOString(),
  });
});

// 2. Session Status + Branding + Tenant Overview (exposed on both /api/whatsapp/status & /api/whatsapp/session/status)
async function handleGetSessionStatus(req, res) {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, error: ctx.error });
    }

    const runtime = getOrCreateState(String(ctx.actor.id));
    const visibleTenants = ctx.allUsers
      .filter((u) => {
        const tier = getEffectiveTier(u);
        if (tier === 'OTHER') return false;
        if (ctx.effectiveTier === 'ADMIN') return true;
        if (ctx.effectiveTier === 'DEALER') {
          return String(u.id) === String(ctx.actor.id) || String(u.parent_dealer_id || '') === String(ctx.actor.id);
        }
        return String(u.id) === String(ctx.actor.id);
      })
      .map((u) => {
        const tier = getEffectiveTier(u);
        const st = states.get(`session_${u.id}`);
        return {
          portalUserId: String(u.id),
          username: u.username,
          fullName: u.full_name,
          tier,
          companyName: resolveDisplayCompanyName(u),
          status: st?.status || 'DISCONNECTED',
          phone: st?.phone || u.whatsapp_phone || null,
          autoSend: u.whatsapp_auto_send !== false,
          allowSubdealerWhatsapp: Boolean(u.allow_subdealer_whatsapp),
        };
      });

    const missingColumns =
      ctx.actor.company_name === undefined &&
      ctx.actor.whatsapp_status === undefined &&
      ctx.actor.allow_subdealer_whatsapp === undefined;

    const normalizedStatus = String(runtime.status || 'DISCONNECTED').toLowerCase();

    return res.json({
      success: true,
      status: normalizedStatus,
      qrDataUrl: runtime.qrDataUrl || null,
      pairingCode: runtime.pairingCode || null,
      pairingPhone: runtime.pairingPhone || null,
      waVersion: runtime.waVersion || null,
      phone: runtime.phone || ctx.actor.whatsapp_phone || null,
      statusCode: runtime.lastDisconnectCode ?? null,
      lastDisconnectCode: runtime.lastDisconnectCode ?? null,
      lastDisconnectReason: runtime.lastDisconnectReason ?? null,
      lastError: runtime.lastError ?? null,
      portalUserId: String(ctx.actor.id),
      effectiveTier: ctx.effectiveTier,
      canPairOwnWhatsapp: ctx.canPairOwnWhatsapp,
      session: {
        ...runtime,
        phone: runtime.phone || ctx.actor.whatsapp_phone || null,
      },
      branding: {
        companyName: resolveDisplayCompanyName(ctx.actor),
        supportPhone: String(ctx.actor.whatsapp_support_phone || ctx.actor.phone || ''),
        autoSend: ctx.actor.whatsapp_auto_send !== false,
      },
      tenantSessions: visibleTenants,
      schemaWarning: missingColumns,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to read session status.' });
  }
}

app.get('/api/whatsapp/status', handleGetSessionStatus);
app.get('/api/whatsapp/session/status', handleGetSessionStatus);

// 3. Start Session & Generate Live QR Data URL (supports optional { forceReset: true })
async function handleStartSessionRoute(req, res) {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, error: ctx.error });
    }
    if (!ctx.canPairOwnWhatsapp) {
      return res.status(403).json({
        success: false,
        error:
          'Own WhatsApp pairing is disabled for this Sub-Dealer. Ask your Parent Dealer or Master ISP Admin to enable "Allow Sub-Dealer Own WhatsApp".',
      });
    }

    const requestedId = String(req.body?.portalUserId || '').trim();
    let targetId = String(ctx.actor.id);
    if (requestedId && requestedId !== targetId) {
      if (ctx.effectiveTier === 'ADMIN') {
        const safe = sanitizePortalUserId(requestedId);
        if (!safe) return res.status(400).json({ success: false, error: 'Invalid portalUserId.' });
        targetId = safe;
      } else {
        return res.status(403).json({ success: false, error: 'You can only pair your own WhatsApp session.' });
      }
    }

    const forceReset = Boolean(req.body?.forceReset || req.body?.reset);
    const forceReconnect = Boolean(req.body?.forceReconnect);
    const session = forceReset
      ? await resetBaileysSession(targetId, 12000)
      : await startBaileysSession(targetId, 12000, { forceReconnect });

    return res.json({
      success: true,
      qrDataUrl: session.qrDataUrl || null,
      pairingCode: session.pairingCode || null,
      waVersion: session.waVersion || null,
      status: session.status,
      statusCode: session.lastDisconnectCode ?? null,
      lastDisconnectCode: session.lastDisconnectCode ?? null,
      lastDisconnectReason: session.lastDisconnectReason ?? null,
      lastError: session.lastError ?? null,
      session,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to start WhatsApp session.' });
  }
}

app.post('/api/whatsapp/session/start', handleStartSessionRoute);
app.post('/api/whatsapp/connect', handleStartSessionRoute);

// 3B. Reset Session (close hanging socket, wipe stale auth state, and initialize fresh QR)
async function handleResetSessionRoute(req, res) {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, error: ctx.error });
    }
    if (!ctx.canPairOwnWhatsapp) {
      return res.status(403).json({
        success: false,
        error:
          'Own WhatsApp pairing is disabled for this Sub-Dealer. Ask your Parent Dealer or Master ISP Admin to enable "Allow Sub-Dealer Own WhatsApp".',
      });
    }

    const requestedId = String(req.body?.portalUserId || '').trim();
    let targetId = String(ctx.actor.id);
    if (requestedId && requestedId !== targetId) {
      if (ctx.effectiveTier === 'ADMIN') {
        const safe = sanitizePortalUserId(requestedId);
        if (!safe) return res.status(400).json({ success: false, error: 'Invalid portalUserId.' });
        targetId = safe;
      } else {
        return res.status(403).json({ success: false, error: 'You can only reset your own WhatsApp session.' });
      }
    }

    const session = await resetBaileysSession(targetId, 12000);
    return res.json({
      success: true,
      reset: true,
      qrDataUrl: session.qrDataUrl || null,
      pairingCode: session.pairingCode || null,
      waVersion: session.waVersion || null,
      status: session.status,
      statusCode: session.lastDisconnectCode ?? null,
      lastDisconnectCode: session.lastDisconnectCode ?? null,
      lastDisconnectReason: session.lastDisconnectReason ?? null,
      lastError: session.lastError ?? null,
      session,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to reset WhatsApp session.' });
  }
}

app.post('/api/whatsapp/reset-session', handleResetSessionRoute);
app.post('/api/whatsapp/session/reset', handleResetSessionRoute);

// 3C. 8-Digit Phone Number Pairing Code (alternative to QR scanning)
async function handleRequestPairingCodeRoute(req, res) {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, error: ctx.error });
    }
    if (!ctx.canPairOwnWhatsapp) {
      return res.status(403).json({
        success: false,
        error:
          'Own WhatsApp pairing is disabled for this Sub-Dealer. Ask your Parent Dealer or Master ISP Admin to enable "Allow Sub-Dealer Own WhatsApp".',
      });
    }

    const requestedId = String(req.body?.portalUserId || '').trim();
    let targetId = String(ctx.actor.id);
    if (requestedId && requestedId !== targetId) {
      if (ctx.effectiveTier === 'ADMIN') {
        const safe = sanitizePortalUserId(requestedId);
        if (!safe) return res.status(400).json({ success: false, error: 'Invalid portalUserId.' });
        targetId = safe;
      } else {
        return res.status(403).json({ success: false, error: 'You can only pair your own WhatsApp session.' });
      }
    }

    const rawPhone = String(req.body?.phoneNumber || req.body?.phone || '').trim();
    if (!rawPhone) {
      return res.status(400).json({
        success: false,
        error: 'Phone number is required (e.g. 923234193599 without +).',
      });
    }

    const result = await requestBaileysPairingCode(targetId, rawPhone);
    if (!result.ok || !result.pairingCode) {
      return res.status(502).json({
        success: false,
        error: result.error || 'Failed to obtain 8-digit pairing code from WhatsApp.',
        phoneNumber: result.phoneNumber,
        status: result.session.status,
        statusCode: result.session.lastDisconnectCode ?? null,
        lastDisconnectCode: result.session.lastDisconnectCode ?? null,
        lastDisconnectReason: result.session.lastDisconnectReason ?? null,
        lastError: result.session.lastError ?? null,
        waVersion: result.session.waVersion ?? null,
        session: result.session,
      });
    }

    return res.json({
      success: true,
      pairingCode: result.pairingCode,
      code: result.pairingCode,
      rawCode: result.rawCode,
      phoneNumber: result.phoneNumber,
      status: result.session.status,
      waVersion: result.session.waVersion ?? null,
      session: result.session,
    });
  } catch (err) {
    const status = /valid WhatsApp phone/i.test(String(err?.message || '')) ? 400 : 500;
    return res.status(status).json({
      success: false,
      error: err?.message || 'Failed to request 8-digit WhatsApp pairing code.',
    });
  }
}

app.post('/api/whatsapp/pair-code', handleRequestPairingCodeRoute);
app.post('/api/whatsapp/session/pair-code', handleRequestPairingCodeRoute);

// 4. Logout / Disconnect Session
app.post('/api/whatsapp/session/logout', async (req, res) => {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, error: ctx.error });
    }

    const requestedId = String(req.body?.portalUserId || '').trim();
    let targetId = String(ctx.actor.id);
    if (requestedId && requestedId !== targetId) {
      if (ctx.effectiveTier === 'ADMIN') {
        const safe = sanitizePortalUserId(requestedId);
        if (!safe) return res.status(400).json({ success: false, error: 'Invalid portalUserId.' });
        targetId = safe;
      } else {
        return res.status(403).json({ success: false, error: 'You can only disconnect your own WhatsApp session.' });
      }
    }

    const session = await logoutBaileysSession(targetId);
    return res.json({ success: true, status: session.status, session });
  } catch (err) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to logout WhatsApp session.' });
  }
});

// 5. Save Company Branding & Auto-Send Switch
app.post('/api/whatsapp/branding', async (req, res) => {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, error: ctx.error });
    }
    if (ctx.effectiveTier === 'OTHER') {
      return res.status(403).json({ success: false, error: 'Only Admin, Dealers, and Sub-Dealers can update branding.' });
    }
    if (!supabase) {
      return res.status(500).json({ success: false, error: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured on Baileys server.' });
    }

    const companyName = String(req.body?.companyName ?? '').trim().slice(0, 100);
    const supportPhone = String(req.body?.supportPhone ?? '').trim().slice(0, 40);
    const autoSend = req.body?.autoSend !== undefined ? Boolean(req.body.autoSend) : true;

    const patch = {
      company_name: companyName || (ctx.effectiveTier === 'ADMIN' ? DEFAULT_MASTER_COMPANY_NAME : ctx.actor.full_name),
      whatsapp_auto_send: autoSend,
      whatsapp_support_phone: supportPhone || null,
    };

    const stripped = [];
    let lastError = null;
    for (let i = 0; i < 5; i++) {
      if (Object.keys(patch).length === 0) break;
      const { error } = await supabase.from('portal_users').update(patch).eq('id', ctx.actor.id);
      if (!error) {
        lastError = null;
        break;
      }
      lastError = error;
      const m =
        String(error.message || '').match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
        String(error.message || '').match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+/i);
      if (m?.[1] && m[1] in patch) {
        stripped.push(m[1]);
        delete patch[m[1]];
        continue;
      }
      break;
    }

    if (lastError) {
      return res.status(500).json({ success: false, error: lastError.message });
    }

    return res.json({
      success: true,
      schemaWarning: stripped.length > 0,
      branding: {
        companyName: companyName || DEFAULT_MASTER_COMPANY_NAME,
        supportPhone,
        autoSend,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to save branding.' });
  }
});

// 5B. Fetch Connected WhatsApp Groups (for Team Work Group selector)
app.get('/api/whatsapp/groups', async (req, res) => {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, groups: [], error: ctx.error });
    }

    // Build tenant-safe candidate session IDs in strict priority order:
    // 1. Optional ?portalUserId (Master Admin only, sanitized)
    // 2. Actor's own connected session
    // 3. Parent Dealer's connected session (for Sub-Dealers)
    // 4. Connected Master Admin session (hierarchical fallback)
    const candidateIds = [];
    const requestedId = sanitizePortalUserId(String(req.query?.portalUserId || '').trim());
    if (requestedId && ctx.effectiveTier === 'ADMIN') {
      candidateIds.push(requestedId);
    }

    const actorSafeId = sanitizePortalUserId(ctx.actor.id);
    if (actorSafeId) candidateIds.push(actorSafeId);

    if (ctx.effectiveTier === 'SUB_DEALER' && ctx.actor.parent_dealer_id) {
      const parentId = sanitizePortalUserId(ctx.actor.parent_dealer_id);
      if (parentId) candidateIds.push(parentId);
    }

    const adminUsers = (ctx.allUsers || []).filter((u) => getEffectiveTier(u) === 'ADMIN');
    for (const adm of adminUsers) {
      const admId = sanitizePortalUserId(adm.id);
      if (admId) candidateIds.push(admId);
    }

    const seen = new Set();
    let sock = null;
    let resolvedSessionOwnerId = null;

    for (const cid of candidateIds) {
      if (!cid || seen.has(cid)) continue;
      seen.add(cid);
      const sessionKey = `session_${cid}`;
      const candidateSock = sockets.get(sessionKey);
      const candidateState = states.get(sessionKey);
      if (candidateSock && candidateState?.status === 'CONNECTED') {
        sock = candidateSock;
        resolvedSessionOwnerId = cid;
        break;
      }
    }

    if (!sock) {
      return res.status(400).json({
        success: false,
        groups: [],
        error: 'WhatsApp session is not connected. Pair your WhatsApp via QR first to fetch groups.',
      });
    }

    const participating = await sock.groupFetchAllParticipating();
    const groups = Object.values(participating || {})
      .map((group) => ({
        id: String(group?.id || '').trim(),
        subject: String(group?.subject || 'Unnamed Group').trim(),
        participantsCount: Array.isArray(group?.participants) ? group.participants.length : 0,
      }))
      .filter((group) => Boolean(formatWhatsAppGroupJid(group.id)))
      .sort((a, b) => a.subject.localeCompare(b.subject));

    return res.json({
      success: true,
      groups,
      count: groups.length,
      sessionOwnerId: resolvedSessionOwnerId,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      groups: [],
      error: err?.message || 'Failed to fetch WhatsApp groups.',
    });
  }
});

// 5C. Load & Save Editable Message Templates + Team Work Group Config
app.get('/api/whatsapp/templates', async (req, res) => {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, error: ctx.error });
    }
    await loadAppSettingsCache();
    const actorId = String(ctx.actor.id);
    const templates = {
      ...DEFAULT_TEMPLATE_MAP,
      ...settingsCache.globalTemplates,
      ...(settingsCache.scopedTemplates.get(actorId) || {}),
    };
    const teamGroup =
      settingsCache.scopedTeamGroups.get(actorId) ||
      settingsCache.globalTeamGroup || { groupJid: '', groupName: '', inviteLink: '' };
    return res.json({ success: true, templates, teamGroup });
  } catch (err) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load templates.' });
  }
});

app.post('/api/whatsapp/templates', async (req, res) => {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, error: ctx.error });
    }
    const body = req.body || {};
    const nowIso = new Date().toISOString();
    const rows = [];
    const actorId = String(ctx.actor.id);
    const isAdmin = ctx.effectiveTier === 'ADMIN';

    if (body.templates && typeof body.templates === 'object') {
      const sanitized = {};
      for (const k of Object.keys(DEFAULT_TEMPLATE_MAP)) {
        const val = body.templates[k];
        if (typeof val === 'string' && val.trim()) sanitized[k] = val.slice(0, 3000);
      }
      const serialized = JSON.stringify(sanitized);
      if (isAdmin) rows.push({ key: WHATSAPP_TEMPLATES_SETTINGS_KEY, value: serialized, updated_at: nowIso });
      rows.push({ key: `${WHATSAPP_TEMPLATES_SETTINGS_KEY}:${actorId}`, value: serialized, updated_at: nowIso });
    }

    if (body.teamGroup && typeof body.teamGroup === 'object') {
      const cleanGroup = {
        groupJid: String(body.teamGroup.groupJid || '').trim().slice(0, 120),
        groupName: String(body.teamGroup.groupName || '').trim().slice(0, 140),
        inviteLink: String(body.teamGroup.inviteLink || '').trim().slice(0, 260),
      };
      const serialized = JSON.stringify(cleanGroup);
      if (isAdmin) rows.push({ key: WHATSAPP_TEAM_GROUP_SETTINGS_KEY, value: serialized, updated_at: nowIso });
      rows.push({ key: `${WHATSAPP_TEAM_GROUP_SETTINGS_KEY}:${actorId}`, value: serialized, updated_at: nowIso });
    }

    if (supabase && rows.length > 0) {
      await supabase.from('app_settings').upsert(rows, { onConflict: 'key' });
      settingsCache.loadedAt = 0;
    }

    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to save templates.' });
  }
});

// 6. Zero-Click Automated Send (Sub-Dealer -> Dealer -> Master Admin Routing)
async function handleWhatsAppSend(req, res) {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ ok: false, status: 'FAILED', error: ctx.error });
    }

    const body = req.body || {};
    const validEvents = new Set([
      'PROVISION_WELCOME',
      'PORTAL_CREDENTIALS',
      'INVOICE_GENERATED',
      'PRE_EXPIRY_3D',
      'GRACE_PERIOD_3D',
      'AUTO_SUSPENSION',
      'PAYMENT_RESTORED',
      'AGENT_PAYMENT_RECEIPT',
      'COMPLAINT_CREATED_CLIENT',
      'COMPLAINT_CREATED_GROUP',
      'COMPLAINT_ASSIGNED_AGENT',
      'COMPLAINT_RESOLVED_CLIENT',
      'CUSTOM_MESSAGE',
      'MANUAL_TEST',
    ]);
    let eventType = String(body.eventType || '').trim().toUpperCase();
    if (!eventType) {
      if (body.password || body.portalUrl || body.messageVars?.password || body.messageVars?.portalUrl) {
        eventType = 'PORTAL_CREDENTIALS';
      } else if (body.customMessage) {
        eventType = 'CUSTOM_MESSAGE';
      } else if (body.message || body.messageVars?.customNote) {
        eventType = 'MANUAL_TEST';
      }
    }
    if (!validEvents.has(eventType)) {
      return res.status(400).json({ ok: false, status: 'FAILED', error: 'Unsupported WhatsApp eventType.' });
    }

    const subscriberUsername = body.subscriberUsername
      ? String(body.subscriberUsername).trim().replace(/^@+/, '').toLowerCase()
      : body.username
      ? String(body.username).trim().replace(/^@+/, '').toLowerCase()
      : undefined;

    const rawTo = String(body.to || body.recipient || body.agentPhone || '').trim();
    const rawGroupJid = String(body.groupJid || '').trim();
    const resolvedGroupJid =
      formatWhatsAppGroupJid(rawGroupJid) || formatWhatsAppGroupJid(rawTo) || rawGroupJid || null;

    const mergedMessageVars = {
      ...(body.messageVars || {}),
      ...(body.phone && !body.messageVars?.phone ? { phone: String(body.phone).trim() } : {}),
      ...(body.message && !body.messageVars?.customNote ? { customNote: String(body.message).slice(0, 2500) } : {}),
      ...(body.customMessage && !body.messageVars?.customMessage
        ? { customMessage: String(body.customMessage).slice(0, 3000) }
        : {}),
    };

    const isNewAccountEvent = eventType === 'PROVISION_WELCOME' || eventType === 'PORTAL_CREDENTIALS';
    const isDirectBroadcast =
      eventType === 'MANUAL_TEST' ||
      (eventType === 'CUSTOM_MESSAGE' && !subscriberUsername) ||
      eventType === 'COMPLAINT_CREATED_GROUP' ||
      eventType === 'COMPLAINT_ASSIGNED_AGENT';
    let effectiveSubscriber = body.subscriber || null;

    // Enforce multi-tenant scope for Dealers & Sub-Dealers
    if (ctx.effectiveTier === 'DEALER' || ctx.effectiveTier === 'SUB_DEALER') {
      if (!isDirectBroadcast) {
        const subRow =
          ctx.allUsers.find(
            (u) => subscriberUsername && String(u.username || '').trim().toLowerCase() === subscriberUsername
          ) || body.subscriber || null;
        const ownsSub =
          ctx.effectiveTier === 'SUB_DEALER'
            ? String(subRow?.sub_dealer_id || '') === String(ctx.actor.id) ||
              (isNewAccountEvent && !subRow?.dealer_id && !subRow?.sub_dealer_id)
            : String(subRow?.dealer_id || '') === String(ctx.actor.id) ||
              (isNewAccountEvent && !subRow?.dealer_id && !subRow?.sub_dealer_id) ||
              ctx.allUsers.some(
                (sd) =>
                  String(sd.parent_dealer_id || '') === String(ctx.actor.id) &&
                  String(sd.id) === String(subRow?.sub_dealer_id || '')
              );
        if (!ownsSub) {
          return res.status(403).json({
            ok: false,
            status: 'FAILED',
            error: 'Access Denied: Subscriber is outside your Dealer/Sub-Dealer scope.',
          });
        }
        if (isNewAccountEvent) {
          effectiveSubscriber = {
            ...(body.subscriber || {}),
            username: subscriberUsername || body.subscriber?.username || null,
            phone: mergedMessageVars.phone || body.subscriber?.phone || null,
            sub_dealer_id: ctx.effectiveTier === 'SUB_DEALER' ? String(ctx.actor.id) : body.subscriber?.sub_dealer_id || null,
            dealer_id:
              ctx.effectiveTier === 'DEALER'
                ? String(ctx.actor.id)
                : ctx.actor.parent_dealer_id || body.subscriber?.dealer_id || null,
          };
        }
      }
    }

    const result = await sendAutomatedMessage({
      subscriber: effectiveSubscriber,
      subscriberUsername,
      eventType,
      messageVars: mergedMessageVars,
      to: rawTo || null,
      groupJid: resolvedGroupJid,
      customMessage: body.customMessage ? String(body.customMessage).slice(0, 3000) : null,
      manualTrigger: Boolean(body.manualTrigger) || eventType === 'CUSTOM_MESSAGE',
      forceSenderPortalUserId: eventType === 'MANUAL_TEST' ? String(ctx.actor.id) : undefined,
      tenantId: ctx.tenantId || req.tenantId || DEFAULT_TENANT_ID,
    });

    return res.json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, status: 'FAILED', error: err?.message || 'Send failed.' });
  }
}

app.post('/api/whatsapp/send', handleWhatsAppSend);
app.post('/api/whatsapp/send-auto', handleWhatsAppSend);

// 7. Scoped Delivery Logs
app.get('/api/whatsapp/logs', async (req, res) => {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, error: ctx.error });
    }

    const limit = Math.min(250, Math.max(10, Number(req.query.limit) || 120));
    let rows = [];
    let tableMissing = false;

    if (supabase) {
      const { data, error } = await supabase
        .from('whatsapp_logs')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) {
        tableMissing = true;
        rows = [...memoryLogs];
      } else {
        rows = data || [];
      }
    } else {
      rows = [...memoryLogs];
    }

    const scoped = rows.filter((log) => {
      if (!doesRowBelongToTenant(log, ctx.tenantId)) return false;
      if (ctx.effectiveTier === 'ADMIN') return true;
      if (ctx.effectiveTier === 'SUB_DEALER') {
        return (
          String(log.sub_dealer_id || '') === String(ctx.actor.id) ||
          String(log.sender_portal_user_id || '') === String(ctx.actor.id)
        );
      }
      if (ctx.effectiveTier === 'DEALER') {
        return (
          String(log.dealer_id || '') === String(ctx.actor.id) ||
          String(log.sender_portal_user_id || '') === String(ctx.actor.id)
        );
      }
      return false;
    });

    return res.json({ success: true, logs: scoped.slice(0, limit), tableMissing });
  } catch (err) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to fetch logs.' });
  }
});

// 8. Automated 3-Day Pre-Expiry Auto-Billing & Discounted WhatsApp Invoice Delivery
const STANDALONE_AUTO_BILLING_INTERVAL_MS = 6 * 60 * 60 * 1000; // Every 6 hours
const STANDALONE_AUTO_BILLING_BOOT_DELAY_MS = 15_000; // 15 seconds after startup
let preExpiryBootTimerHandle = null;
const standaloneAutoBillingStatus = {
  cronActive: true,
  daysBeforeExpiry: 3,
  intervalHours: 6,
  timezone: 'Asia/Karachi',
  lastRunAt: null,
  lastTrigger: null,
  lastScanned: 0,
  lastInvoicesGenerated: 0,
  lastWhatsappSent: 0,
  lastSkippedExisting: 0,
  lastFailed: 0,
  lastTotalBilled: 0,
  nextScheduledRunAt: null,
};

function getStandalonePktTodayYmd(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Karachi',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    if (map.year && map.month && map.day) return `${map.year}-${map.month}-${map.day}`;
  } catch {
    // fallback below
  }
  return now.toISOString().slice(0, 10);
}

function standaloneYmdToUtcMs(ymd) {
  const clean = String(ymd || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return null;
  const [y, m, d] = clean.split('-').map(Number);
  if (!y || !m || !d) return null;
  return Date.UTC(y, m - 1, d);
}

function resolveStandaloneUpcomingDueYmd(sub, todayYmd, todayUtcMs) {
  const direct = String(sub.expiry_date || sub.next_billing_date || '').trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(direct)) return direct;
  const rawDay = Number(sub.billing_day ?? sub.billing_anchor_day ?? 0);
  if (!Number.isFinite(rawDay) || rawDay < 1 || rawDay > 31) return null;
  const [ty, tm] = todayYmd.split('-').map(Number);
  const daysThis = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
  const cThis = `${ty}-${String(tm).padStart(2, '0')}-${String(Math.min(Math.round(rawDay), daysThis)).padStart(2, '0')}`;
  const cThisMs = standaloneYmdToUtcMs(cThis);
  if (cThisMs !== null && cThisMs >= todayUtcMs - 3 * 86_400_000) return cThis;
  const nextM = new Date(Date.UTC(ty, tm, 1));
  const ny = nextM.getUTCFullYear();
  const nm = nextM.getUTCMonth() + 1;
  const daysNext = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(Math.round(rawDay), daysNext)).padStart(2, '0')}`;
}

function resolveStandalonePackageRate(pkgName) {
  const s = String(pkgName || '').toUpperCase();
  if (s.includes('100')) return 5000;
  if (s.includes('50')) return 3500;
  if (s.includes('30')) return 3000;
  if (s.includes('20')) return 2500;
  if (s.includes('15')) return 2000;
  if (s.includes('10')) return 1500;
  return 2000;
}

async function safeInsertDueInvoiceStandalone(payload) {
  const working = { ...payload };
  const optionalCols = new Set([
    'tenant_id',
    'package_profile',
    'package_name',
    'base_amount',
    'discount_amount',
    'net_amount',
    'auto_generated',
    'shifted_to_next_month',
    'sub_dealer_id',
    'dealer_id',
    'created_by_id',
  ]);
  for (let attempt = 0; attempt < 12; attempt++) {
    const { data, error } = await supabase.from('invoices').insert([working]).select().maybeSingle();
    if (!error) return { data, error: null };
    const msg = String(error.message || error.details || '');
    const m =
      msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
      msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+(?:of relation|does not exist)/i);
    if (m?.[1] && m[1] in working && optionalCols.has(m[1])) {
      delete working[m[1]];
      continue;
    }
    return { data, error };
  }
  return { data: null, error: new Error('Failed to insert invoice') };
}

async function runPreExpirySweep(actorCtx = null, daysBeforeExpiry = 3, trigger = 'manual') {
  if (!supabase) {
    return {
      scanned: 0,
      invoicesGenerated: 0,
      sent: 0,
      whatsappSent: 0,
      skipped: 0,
      skippedExisting: 0,
      failed: 0,
      totalBilled: 0,
      daysBeforeExpiry: 3,
      timezone: 'Asia/Karachi',
      trigger,
    };
  }
  const [{ data: clients }, { data: invoices }] = await Promise.all([
    supabase.from('portal_users').select('*').eq('role', 'CLIENT'),
    supabase
      .from('invoices')
      .select('id, invoice_no, subscriber_username, amount, paid_amount, status, due_date, created_at, tenant_id'),
  ]);

  const openNonMaterialByUser = new Set();
  const existingMonthsByUser = new Set();
  const existingDueMsByUser = new Map();
  for (const inv of invoices || []) {
    const uname = String(inv.subscriber_username || '').trim().toLowerCase();
    if (!uname) continue;
    if (String(inv.invoice_no || '').trim().toUpperCase().startsWith('INV-MAT-')) continue;
    const st = String(inv.status || '').toUpperCase();
    const bal = Math.max(0, (Number(inv.amount) || 0) - (Number(inv.paid_amount) || 0));
    if (st !== 'PAID' && st !== 'CANCELLED' && bal > 0) {
      openNonMaterialByUser.add(uname);
    }
    const dueYmd = String(inv.due_date || '').trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(dueYmd)) {
      existingMonthsByUser.add(`${uname}::${dueYmd.slice(0, 7)}`);
      const ms = standaloneYmdToUtcMs(dueYmd);
      if (ms !== null) {
        const arr = existingDueMsByUser.get(uname) || [];
        arr.push(ms);
        existingDueMsByUser.set(uname, arr);
      }
    }
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const todayYmd = getStandalonePktTodayYmd(now);
  const todayUtcMs = standaloneYmdToUtcMs(todayYmd) ?? Date.now();
  const leadDays = Math.max(1, Math.min(15, Number(daysBeforeExpiry || 3)));

  let scanned = 0;
  let invoicesGenerated = 0;
  let whatsappSent = 0;
  let skippedExisting = 0;
  let failed = 0;
  let totalBilled = 0;

  const targetTenantId = actorCtx?.tenantId ? sanitizeTenantId(actorCtx.tenantId) : null;
  const scopedClients = targetTenantId
    ? (clients || []).filter((sub) => doesRowBelongToTenant(sub, targetTenantId))
    : clients || [];

  for (const sub of scopedClients) {
    const acct = String(sub.account_status || 'ACTIVE').toUpperCase();
    const bil = String(sub.billing_status || 'ACTIVE').toUpperCase();
    if (sub.is_suspended === true || sub.disabled === true || sub.is_active === false) continue;
    if (['SUSPENDED', 'DISABLED', 'DELETED', 'PENDING_RECHARGE'].includes(acct)) continue;
    if (['SUSPENDED_EXPIRED', 'PENDING_RECHARGE'].includes(bil)) continue;
    if (actorCtx && actorCtx.effectiveTier === 'DEALER') {
      if (String(sub.dealer_id || '') !== String(actorCtx.actor.id)) continue;
    }

    const uname = String(sub.username || '').trim().toLowerCase();
    if (!uname) continue;
    scanned++;

    const expiryRaw = resolveStandaloneUpcomingDueYmd(sub, todayYmd, todayUtcMs);
    if (!expiryRaw) continue;

    const expUtcMs = standaloneYmdToUtcMs(expiryRaw);
    if (expUtcMs === null) continue;
    const daysUntilExpiry = Math.round((expUtcMs - todayUtcMs) / 86_400_000);
    if (daysUntilExpiry > leadDays || daysUntilExpiry < -3) continue;

    const monthKey = `${uname}::${expiryRaw.slice(0, 7)}`;
    const existingDates = existingDueMsByUser.get(uname) || [];
    const hasWithinTenDays = existingDates.some((ms) => Math.abs(ms - expUtcMs) <= 10 * 86_400_000);
    if (openNonMaterialByUser.has(uname) || existingMonthsByUser.has(monthKey) || hasWithinTenDays) {
      skippedExisting++;
      continue;
    }

    const pkgName =
      String(
        sub.original_package_profile ||
          sub.package_profile_name ||
          sub.package_name ||
          sub.package_speed ||
          'Fiber Broadband'
      ).trim() || 'Fiber Broadband';

    const baseRate =
      Number(sub.commercial_rate) > 0
        ? Number(sub.commercial_rate)
        : Number(sub.monthly_fee) > 0
          ? Number(sub.monthly_fee)
          : resolveStandalonePackageRate(pkgName);
    const rawDiscount = Number(sub.discount_amount ?? sub.permissions?.monthly_discount ?? 0);
    const discount = Number.isFinite(rawDiscount) && rawDiscount > 0 ? rawDiscount : 0;
    const finalPayable = Math.max(0, baseRate - discount);
    if (baseRate <= 0) continue;

    const compactYm = expiryRaw.slice(0, 7).replace('-', '');
    const invoiceNo = `INV-${compactYm}-${Math.floor(1000 + Math.random() * 9000)}`;
    const anchorDay = Number(sub.billing_day ?? sub.billing_anchor_day) || Number(expiryRaw.slice(8, 10)) || now.getUTCDate();

    const subTenantId = sanitizeTenantId(sub.tenant_id) || targetTenantId || DEFAULT_TENANT_ID;
    const { error: insertErr } = await safeInsertDueInvoiceStandalone({
      tenant_id: subTenantId,
      invoice_no: invoiceNo,
      subscriber_username: uname,
      assigned_agent_id: null,
      assigned_agent_name: null,
      amount: finalPayable,
      base_amount: baseRate,
      discount_amount: discount,
      net_amount: finalPayable,
      auto_generated: true,
      paid_amount: 0,
      status: 'DUE',
      due_date: expiryRaw,
      cycle_day: anchorDay,
      package_profile: pkgName,
      package_name: pkgName,
      dealer_id: sub.dealer_id || null,
      sub_dealer_id: sub.sub_dealer_id || null,
      created_at: nowIso,
    });

    if (insertErr) {
      failed++;
      continue;
    }

    invoicesGenerated++;
    totalBilled += finalPayable;
    openNonMaterialByUser.add(uname);
    existingMonthsByUser.add(monthKey);
    existingDates.push(expUtcMs);
    existingDueMsByUser.set(uname, existingDates);

    if (sub.phone) {
      const res = await sendAutomatedMessage({
        subscriber: sub,
        subscriberUsername: uname,
        eventType: 'INVOICE_GENERATED',
        tenantId: subTenantId,
        messageVars: {
          subscriberName: sub.full_name || sub.username || uname,
          username: uname,
          phone: sub.phone,
          packageName: pkgName,
          invoiceNo,
          baseAmount: baseRate,
          discountAmount: discount,
          amountDue: finalPayable,
          totalAmount: finalPayable,
          dueDate: expiryRaw,
          expiryDate: expiryRaw,
          daysRemaining: Math.max(0, daysUntilExpiry),
        },
      });

      if (res.ok && res.status === 'SENT') {
        whatsappSent++;
      } else if (res.status === 'FAILED') {
        failed++;
      }
    }
  }

  standaloneAutoBillingStatus.lastRunAt = nowIso;
  standaloneAutoBillingStatus.lastTrigger = trigger;
  standaloneAutoBillingStatus.lastScanned = scanned;
  standaloneAutoBillingStatus.lastInvoicesGenerated = invoicesGenerated;
  standaloneAutoBillingStatus.lastWhatsappSent = whatsappSent;
  standaloneAutoBillingStatus.lastSkippedExisting = skippedExisting;
  standaloneAutoBillingStatus.lastFailed = failed;
  standaloneAutoBillingStatus.lastTotalBilled = totalBilled;
  standaloneAutoBillingStatus.daysBeforeExpiry = leadDays;
  standaloneAutoBillingStatus.nextScheduledRunAt = new Date(
    Date.now() + STANDALONE_AUTO_BILLING_INTERVAL_MS
  ).toISOString();

  return {
    scanned,
    invoicesGenerated,
    sent: whatsappSent,
    whatsappSent,
    skipped: skippedExisting,
    skippedExisting,
    failed,
    totalBilled,
    daysBeforeExpiry: leadDays,
    timezone: 'Asia/Karachi',
    trigger,
  };
}

const handlePreExpiryAutoBilling = async (req, res) => {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, error: ctx.error });
    }
    const actorRole = String(ctx.actor.role || '').toUpperCase();
    const isAllowed =
      ctx.effectiveTier === 'ADMIN' ||
      ctx.effectiveTier === 'DEALER' ||
      actorRole === 'MANAGER' ||
      actorRole === 'SUPER_ADMIN' ||
      actorRole === 'OWNER';
    if (!isAllowed) {
      return res
        .status(403)
        .json({ success: false, error: 'Only Master Admin, Managers, or Dealers can trigger 3-day pre-expiry auto-billing.' });
    }
    const daysBeforeExpiry = Number(req.body?.daysBeforeExpiry || 3);
    const summary = await runPreExpirySweep(ctx, daysBeforeExpiry, 'manual');
    return res.json({ success: true, ...summary, cronStatus: standaloneAutoBillingStatus });
  } catch (err) {
    return res.status(500).json({ success: false, error: err?.message || '3-day pre-expiry auto-billing failed.' });
  }
};

app.get('/api/billing/auto-cycle-status', async (req, res) => {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, error: ctx.error });
    }
    return res.json({ success: true, ...standaloneAutoBillingStatus });
  } catch (err) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to read auto-billing status.' });
  }
});

app.post('/api/billing/run-auto-cycle', handlePreExpiryAutoBilling);
app.post('/api/billing/run-3day-pre-expiry-billing', handlePreExpiryAutoBilling);
app.post('/api/whatsapp/cron/pre-expiry', handlePreExpiryAutoBilling);
app.post('/api/billing/run-5day-pre-expiry-billing', handlePreExpiryAutoBilling);

// ============================================================================
// 31-DAY ROLLING RETENTION CLEANUP FOR CLIENT PPPoE SESSION & CONNECTION LOGS
// ============================================================================

async function purgeExpiredSessionLogsInSupabase(options = {}) {
  const nowMs = Number.isFinite(options?.nowMs) ? options.nowMs : Date.now();
  const executedAt = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - SESSION_LOG_RETENTION_MS).toISOString();
  const cleanUsername =
    typeof options?.username === 'string' && options.username.trim().length > 0
      ? options.username.trim().slice(0, 120)
      : '';
  const scopedTenantId = options?.tenantId ? sanitizeTenantId(options.tenantId) : null;

  if (!supabase) {
    return {
      success: false,
      deletedCount: 0,
      retentionDays: SESSION_LOG_RETENTION_DAYS,
      cutoffIso,
      executedAt,
      tablesChecked: [],
      error: 'Supabase client is not configured.',
    };
  }

  let deletedCount = 0;
  const tablesChecked = [];
  const errors = [];
  const isMissingRelationOrCol = (msg) =>
    /does not exist|schema cache|42P01|42703|could not find the table|column .* does not exist/i.test(
      String(msg || '')
    );
  const applyTenantScope = (query) => {
    if (!scopedTenantId) return query;
    return scopedTenantId === DEFAULT_TENANT_ID
      ? query.or(`tenant_id.eq.${scopedTenantId},tenant_id.is.null`)
      : query.eq('tenant_id', scopedTenantId);
  };

  try {
    // 1. Primary table: subscriber_session_logs (recorded_at < NOW() - 31 days)
    tablesChecked.push('subscriber_session_logs');
    const buildPrimary = (withTenant) => {
      let q = supabase.from('subscriber_session_logs').delete().lt('recorded_at', cutoffIso);
      if (withTenant) q = applyTenantScope(q);
      if (cleanUsername) q = q.ilike('subscriber_username', cleanUsername);
      return q;
    };
    let { data: primaryDeleted, error: primaryErr } = await buildPrimary(Boolean(scopedTenantId)).select('id');
    if (primaryErr && scopedTenantId && /tenant_id/i.test(String(primaryErr.message || ''))) {
      const retry = await buildPrimary(false).select('id');
      primaryDeleted = retry.data;
      primaryErr = retry.error;
    }
    if (primaryErr) {
      if (!isMissingRelationOrCol(primaryErr.message)) {
        errors.push(`subscriber_session_logs.recorded_at: ${primaryErr.message}`);
      }
    } else if (Array.isArray(primaryDeleted)) {
      deletedCount += primaryDeleted.length;
    }

    // 1b. Clean up any legacy rows where recorded_at IS NULL and connected_at < NOW() - 31 days
    const buildFallback = (withTenant) => {
      let q = supabase
        .from('subscriber_session_logs')
        .delete()
        .is('recorded_at', null)
        .lt('connected_at', cutoffIso);
      if (withTenant) q = applyTenantScope(q);
      if (cleanUsername) q = q.ilike('subscriber_username', cleanUsername);
      return q;
    };
    let { data: fallbackDeleted, error: fallbackErr } = await buildFallback(Boolean(scopedTenantId)).select('id');
    if (fallbackErr && scopedTenantId && /tenant_id/i.test(String(fallbackErr.message || ''))) {
      const retry = await buildFallback(false).select('id');
      fallbackDeleted = retry.data;
      fallbackErr = retry.error;
    }
    if (!fallbackErr && Array.isArray(fallbackDeleted)) {
      deletedCount += fallbackDeleted.length;
    }

    // 2. Optional legacy/alias tables (`client_session_logs`, `connection_logs`) if present
    const optionalTargets = [
      { table: 'client_session_logs', columns: ['created_at', 'session_start', 'logged_at'], userCol: 'subscriber_username' },
      { table: 'connection_logs', columns: ['created_at', 'session_start', 'logged_at'], userCol: 'subscriber_username' },
    ];
    for (const target of optionalTargets) {
      for (const col of target.columns) {
        const buildOpt = (withTenant) => {
          let q = supabase.from(target.table).delete().lt(col, cutoffIso);
          if (withTenant) q = applyTenantScope(q);
          if (cleanUsername) q = q.ilike(target.userCol, cleanUsername);
          return q;
        };
        let { data: optDeleted, error: optErr } = await buildOpt(Boolean(scopedTenantId)).select('id');
        if (optErr && scopedTenantId && /tenant_id/i.test(String(optErr.message || ''))) {
          const retry = await buildOpt(false).select('id');
          optDeleted = retry.data;
          optErr = retry.error;
        }
        if (!optErr) {
          if (!tablesChecked.includes(target.table)) tablesChecked.push(target.table);
          if (Array.isArray(optDeleted)) deletedCount += optDeleted.length;
          break;
        }
        if (/does not exist|schema cache|42P01|could not find the table/i.test(String(optErr.message || ''))) {
          break;
        }
      }
    }

    if (deletedCount > 0) {
      console.log(
        `[Baileys-Gateway][Session Retention] Purged ${deletedCount} client PPPoE session log(s) older than ${SESSION_LOG_RETENTION_DAYS} days (cutoff ${cutoffIso}).`
      );
    }

    return {
      success: errors.length === 0,
      deletedCount,
      retentionDays: SESSION_LOG_RETENTION_DAYS,
      cutoffIso,
      executedAt,
      tablesChecked,
      ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    };
  } catch (err) {
    return {
      success: false,
      deletedCount,
      retentionDays: SESSION_LOG_RETENTION_DAYS,
      cutoffIso,
      executedAt,
      tablesChecked,
      error: err?.message || 'Failed to purge expired session logs.',
    };
  }
}

app.post('/api/sessions/purge-old-logs', async (req, res) => {
  try {
    const ctx = await resolveActor(req);
    if (!ctx.ok || !ctx.actor) {
      return res.status(ctx.statusCode || 401).json({ success: false, error: ctx.error });
    }
    if (ctx.effectiveTier !== 'ADMIN') {
      return res.status(403).json({
        success: false,
        error: 'Only Master Admin can trigger manual >31-day session log purges.',
      });
    }
    const rawUsername = req.body && typeof req.body === 'object' ? req.body.username : undefined;
    const result = await purgeExpiredSessionLogsInSupabase({
      username: rawUsername,
      tenantId: ctx.tenantId || req.tenantId || DEFAULT_TENANT_ID,
    });
    return res.status(result.success ? 200 : 500).json(result);
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'Failed to purge session logs older than 31 days.',
    });
  }
});

// ============================================================================
// UNIVERSAL ZERO-REBOOT OLT BRIDGE CLOUD RECEIVER & PAIRING CODE MANAGER
// ============================================================================

const OLT_PAIRING_CODE_REGEX = /^[A-Z0-9]{2,6}-[A-Z0-9]{4,8}$/;
const OLT_MAX_OLTS_PER_SYNC = 32;
const OLT_MAX_ONUS_PER_OLT = 4096;

function buildOltTenantPairingPrefix(companyName, tenantId) {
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

function generateOltBridgePairingCode(prefix = 'YNS') {
  const cleanPrefix =
    String(prefix || 'YNS')
      .replace(/[^A-Z0-9]/gi, '')
      .toUpperCase()
      .slice(0, 4) || 'YNS';
  const digits = String(crypto.randomInt(100000, 1000000));
  return `${cleanPrefix}-${digits}`;
}

function sanitizeOltPairingCode(raw) {
  const clean = String(raw || '').trim().toUpperCase();
  if (!clean || !OLT_PAIRING_CODE_REGEX.test(clean)) return null;
  return clean;
}

function oltTimingSafeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractOltLast10Digits(raw) {
  const digits = String(raw || '').replace(/[^\d]/g, '');
  if (digits.length < 10) return '';
  return digits.slice(-10);
}

function normalizeOltOnuStatus(rawStatus, rxPowerDbm) {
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

function formatOltPortLabel(oltName, ponPort, onuId) {
  const cleanOlt = String(oltName || 'OLT').trim().slice(0, 40);
  const cleanPon = String(ponPort || 'PON 1').trim().slice(0, 32);
  const cleanOnu = String(onuId || '1').trim().replace(/^onu\s*#?\s*/i, '').slice(0, 24);
  return `${cleanOlt} ${cleanPon} / ONU ${cleanOnu}`.replace(/\s+/g, ' ').trim();
}

function normalizeOltMatchText(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[_/\\|,:;()[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchOltOnuDescriptionToSubscriber(rawDescription, subscribers) {
  const raw = String(rawDescription || '').trim();
  if (!raw || raw.length < 2 || !Array.isArray(subscribers) || subscribers.length === 0) {
    return null;
  }

  const descLower = raw.toLowerCase();
  const descNormalized = normalizeOltMatchText(raw);
  const descTokens = descNormalized.split(' ').filter((t) => t.length >= 2);
  const descTokenSet = new Set(descTokens);
  const descDigitsMatches = raw.match(/\d[\d\s-]{8,16}\d/g) || [];
  const descPhoneCandidates = new Set();
  const fullDescLast10 = extractOltLast10Digits(raw);
  if (fullDescLast10) descPhoneCandidates.add(fullDescLast10);
  for (const m of descDigitsMatches) {
    const last10 = extractOltLast10Digits(m);
    if (last10) descPhoneCandidates.add(last10);
  }

  // Priority 1: `pppoe_username` exact, token, or bounded match
  let bestUsernameMatch = null;
  for (const sub of subscribers) {
    const uname = String(sub.pppoe_username || '').trim().toLowerCase();
    if (!uname || uname.length < 3) continue;
    const unameNorm = normalizeOltMatchText(uname);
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

  // Priority 3: `full_name` exact or multi-token partial match
  let bestNameMatch = null;
  for (const sub of subscribers) {
    const nameNorm = normalizeOltMatchText(sub.full_name);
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

function isMissingOltBridgeTableError(err) {
  const code = String(err?.code || '').trim().toUpperCase();
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === '42P01' ||
    msg.includes('relation "public.olt_bridges" does not exist') ||
    msg.includes('relation "olt_bridges" does not exist')
  );
}

function buildOltSupabaseErrorPayload(err, fallbackMessage) {
  return {
    ok: false,
    success: false,
    error: String(err?.message || fallbackMessage),
    code: err?.code ? String(err.code) : null,
    details: err?.details ? String(err.details) : null,
    hint: err?.hint ? String(err.hint) : null,
  };
}

async function loadTenantSubscribersForOltMatching(tenantId) {
  if (!supabase) return [];
  const candidates = [];
  const seenKeys = new Set();

  const pushCandidate = (table, row) => {
    const id = String(row.id || '').trim();
    if (!id) return;
    const roleUpper = String(row.role || 'CLIENT').toUpperCase();
    if (table === 'portal_users' && roleUpper !== 'CLIENT' && roleUpper !== 'SUBSCRIBER') {
      return;
    }
    const rowTenant = row.tenant_id ? sanitizeTenantId(row.tenant_id) : null;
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
      phone_last10: extractOltLast10Digits(phone),
    });
  };

  try {
    let res = await supabase
      .from('portal_users')
      .select('id, username, full_name, phone, role, tenant_id')
      .eq('tenant_id', tenantId);
    if (res.error && String(res.error.code || '') === '42703') {
      res = await supabase.from('portal_users').select('id, username, full_name, phone, role');
    }
    if (!res.error && Array.isArray(res.data)) {
      for (const row of res.data) pushCandidate('portal_users', row);
    }
    if (tenantId === DEFAULT_TENANT_ID) {
      const legacyRes = await supabase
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

  try {
    let subRes = await supabase
      .from('subscribers')
      .select('id, pppoe_username, username, full_name, name, phone, phone_whatsapp, tenant_id')
      .eq('tenant_id', tenantId);
    if (subRes.error && String(subRes.error.code || '') === '42703') {
      subRes = await supabase
        .from('subscribers')
        .select('id, pppoe_username, full_name, phone');
    }
    if (!subRes.error && Array.isArray(subRes.data)) {
      for (const row of subRes.data) pushCandidate('subscribers', row);
    }
  } catch {
    // subscribers table may not exist
  }

  return candidates;
}

async function resolveOltBridgeCaller(req) {
  if (!supabase) {
    return { ok: false, status: 503, error: 'Supabase service client is not configured on gateway.' };
  }
  const rawAuth = String(req.headers['authorization'] || req.headers['x-portal-auth-token'] || '').trim();
  const bearerToken = rawAuth.startsWith('Bearer ') ? rawAuth.slice(7).trim() : '';
  const verifiedJwt = bearerToken ? verifySaasJwt(bearerToken) : req.saasJwtPayload || null;

  const rawHeaderTenant = String(
    req.body?.tenantId || req.body?.tenant_id || req.query?.tenantId || req.headers['x-tenant-id'] || ''
  ).trim();
  let requestedTenant = null;
  if (rawHeaderTenant) {
    requestedTenant = sanitizeTenantId(rawHeaderTenant);
    if (!requestedTenant) {
      return { ok: false, status: 400, error: 'Invalid tenantId / x-tenant-id format.' };
    }
  }

  const callerId = verifiedJwt?.userId
    ? String(verifiedJwt.userId)
    : String(req.headers['x-portal-user-id'] || '').trim();
  const callerUsername = verifiedJwt?.username
    ? String(verifiedJwt.username).trim().toLowerCase()
    : String(req.headers['x-portal-username'] || '').trim().toLowerCase();

  const pickTenantScope = (homeTenant, isSuper) => {
    if (!isSuper) return homeTenant;
    return requestedTenant || homeTenant;
  };

  try {
    let tuRow = null;
    if (callerId) {
      const { data } = await supabase
        .from('tenant_users')
        .select('id, tenant_id, username, role, is_active')
        .eq('id', callerId)
        .maybeSingle();
      tuRow = data;
    }
    if (!tuRow && callerUsername) {
      const { data } = await supabase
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
      const homeTenant = sanitizeTenantId(tuRow.tenant_id) || DEFAULT_TENANT_ID;
      return {
        ok: true,
        tenantId: homeTenant,
        canRotatePairing: role === 'OWNER' || role === 'MANAGER',
        isSuperAdmin: false,
        username: String(tuRow.username),
      };
    }
  } catch {
    // tenant_users may not exist
  }

  try {
    let puRow = null;
    if (callerId) {
      const { data } = await supabase
        .from('portal_users')
        .select('id, username, role, tenant_id, account_status')
        .eq('id', callerId)
        .maybeSingle();
      puRow = data;
    }
    if (!puRow && callerUsername) {
      const { data } = await supabase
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
      const homeTenant = sanitizeTenantId(puRow.tenant_id) || DEFAULT_TENANT_ID;
      const isSuper = isSuperAdminRecord(puRow);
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

  if (verifiedJwt) {
    const role = String(verifiedJwt.role || '').toUpperCase();
    const tRole = String(verifiedJwt.tenantRole || '').toUpperCase();
    const homeTenant = sanitizeTenantId(verifiedJwt.tenantId || verifiedJwt.tenant_id) || DEFAULT_TENANT_ID;
    const isSuper = isSuperAdminRecord({
      role: verifiedJwt.role,
      username: verifiedJwt.username,
      tenant_id: homeTenant,
    });
    return {
      ok: true,
      tenantId: pickTenantScope(homeTenant, isSuper),
      canRotatePairing: isSuper || role === 'ADMIN' || role === 'MANAGER' || tRole === 'OWNER' || tRole === 'MANAGER',
      isSuperAdmin: isSuper,
      username: String(verifiedJwt.username || 'admin'),
    };
  }

  const claimedRole = String(req.headers['x-portal-role'] || '').trim().toUpperCase();
  const blockedLowPrivRoles = new Set(['CLIENT', 'SUBSCRIBER', 'AGENT', 'BILLING_AGENT', 'FIELD_TECH']);
  return {
    ok: true,
    tenantId: requestedTenant || sanitizeTenantId(req.tenantId) || DEFAULT_TENANT_ID,
    canRotatePairing: !claimedRole || !blockedLowPrivRoles.has(claimedRole),
    isSuperAdmin: claimedRole === 'SUPER_ADMIN',
    username: callerUsername || 'admin',
  };
}

// 1. Friendly GET status probe for Windows Bridge Connectivity Check
app.get('/api/olt/bridge-sync', (_req, res) => {
  return res.json({
    ok: true,
    message: 'YouthNet OLT Bridge Receiver Ready',
  });
});

// 2. Cloud Receiver: POST /api/olt/bridge-sync
app.post('/api/olt/bridge-sync', async (req, res) => {
  try {
    const rawCode = String(
      req.headers['x-pairing-code'] || req.body?.pairingCode || req.body?.pairing_code || ''
    ).trim();
    const pairingCode = sanitizeOltPairingCode(rawCode);
    if (!pairingCode) {
      return res.status(401).json({
        ok: false,
        error: 'Unauthorized: Missing or malformed x-pairing-code.',
      });
    }

    if (!supabase) {
      return res.status(503).json({
        ok: false,
        error: 'Supabase backend client is not configured on gateway.',
      });
    }

    const { data: bridgeRow, error: bridgeErr } = await supabase
      .from('olt_bridges')
      .select('*')
      .eq('pairing_code', pairingCode)
      .maybeSingle();

    if (bridgeErr) {
      if (isMissingOltBridgeTableError(bridgeErr)) {
        return res.status(503).json({
          ...buildOltSupabaseErrorPayload(
            bridgeErr,
            'Table public.olt_bridges does not exist yet. Run the OLT Bridge SQL migration in Supabase.'
          ),
          schemaMissing: true,
        });
      }
      return res.status(500).json(buildOltSupabaseErrorPayload(bridgeErr, 'Database lookup failed.'));
    }

    if (!bridgeRow || !oltTimingSafeEqual(String(bridgeRow.pairing_code || '').toUpperCase(), pairingCode)) {
      return res.status(401).json({
        ok: false,
        success: false,
        error: 'Unauthorized: Invalid pairing code.',
      });
    }

    const tenantId = sanitizeTenantId(bridgeRow.tenant_id) || DEFAULT_TENANT_ID;
    const nowIso = new Date().toISOString();

    await supabase
      .from('olt_bridges')
      .update({
        status: 'ONLINE',
        last_seen_at: nowIso,
      })
      .eq('id', bridgeRow.id);

    if (req.body?.hostname || req.body?.agentVersion) {
      const optionalMeta = { updated_at: nowIso };
      if (req.body?.hostname) optionalMeta.agent_hostname = String(req.body.hostname).trim().slice(0, 120);
      if (req.body?.agentVersion) optionalMeta.agent_version = String(req.body.agentVersion).trim().slice(0, 40);
      try {
        await supabase.from('olt_bridges').update(optionalMeta).eq('id', bridgeRow.id);
      } catch {
        // ignore if optional columns are absent
      }
    }

    const incomingOlts = Array.isArray(req.body?.olts)
      ? req.body.olts.slice(0, OLT_MAX_OLTS_PER_SYNC)
      : [];

    const subscribers = await loadTenantSubscribersForOltMatching(tenantId);

    let totalOnus = 0;
    let oltsSynced = 0;
    const matchedSubscriberIds = new Set();
    const subscriberUpdates = new Map();

    for (let i = 0; i < incomingOlts.length; i++) {
      const rawOlt = incomingOlts[i];
      if (!rawOlt || typeof rawOlt !== 'object') continue;

      const oltName = String(rawOlt.name || rawOlt.oltName || `OLT ${i + 1}`).trim().slice(0, 100);
      const ipAddress =
        rawOlt.ip || rawOlt.ip_address || rawOlt.host
          ? String(rawOlt.ip || rawOlt.ip_address || rawOlt.host).trim().slice(0, 64)
          : null;
      const oltKey =
        sanitizeTenantId(rawOlt.olt_key || rawOlt.id || ipAddress || oltName) || `olt-${i + 1}`;
      const reachable = rawOlt.reachable !== false;
      const rawOnus = Array.isArray(rawOlt.onus) ? rawOlt.onus.slice(0, OLT_MAX_ONUS_PER_OLT) : [];

      let computedOnline = 0;
      let computedOffline = 0;
      const normalizedOnus = rawOnus
        .filter((o) => o && typeof o === 'object')
        .map((o, idx) => {
          const ponPort = String(o.pon_port || o.ponPort || o.pon || 'PON 1').trim().slice(0, 40);
          const onuId = String(o.onu_id ?? o.onuId ?? o.onuIndex ?? idx + 1).trim().slice(0, 32);
          const macOrSerial =
            o.mac_or_serial || o.mac || o.serial || o.macAddress
              ? String(o.mac_or_serial || o.mac || o.serial || o.macAddress).trim().slice(0, 64)
              : null;
          const description =
            o.description || o.desc || o.name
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
          const status = normalizeOltOnuStatus(o.status, rxNum);
          if (status === 'ONLINE') computedOnline += 1;
          else computedOffline += 1;

          const match = description ? matchOltOnuDescriptionToSubscriber(description, subscribers) : null;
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

      const { data: upsertedOlt, error: oltErr } = await supabase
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

        for (let c = 0; c < onuPayload.length; c += 250) {
          const chunk = onuPayload.slice(c, c + 250);
          const { error: onuErr } = await supabase
            .from('olt_onus')
            .upsert(chunk, { onConflict: 'olt_id,pon_port,onu_id' });
          if (onuErr) {
            console.warn(`[OLT-Bridge] ONU upsert chunk error on "${oltName}":`, onuErr.message);
          }
        }
        totalOnus += normalizedOnus.length;
      }
    }

    const matchedUsers = matchedSubscriberIds.size;
    for (const upd of subscriberUpdates.values()) {
      try {
        await supabase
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
  } catch (err) {
    return res.status(500).json(buildOltSupabaseErrorPayload(err, 'Failed to process OLT bridge sync payload.'));
  }
});

// 3. Tenant Bridge Status & Live Telemetry: GET /api/olt/bridge-status
app.get('/api/olt/bridge-status', async (req, res) => {
  try {
    const caller = await resolveOltBridgeCaller(req);
    if (!caller.ok) {
      return res.status(caller.status).json({ ok: false, success: false, error: caller.error });
    }
    const tenantId = caller.tenantId || DEFAULT_TENANT_ID;

    const { data: bridgeRows, error: bridgeErr } = await supabase
      .from('olt_bridges')
      .select('*')
      .eq('tenant_id', tenantId)
      .limit(1);

    if (bridgeErr) {
      if (isMissingOltBridgeTableError(bridgeErr)) {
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
      return res.status(500).json(buildOltSupabaseErrorPayload(bridgeErr, 'Failed to load OLT bridge status.'));
    }

    const bridgeRow = Array.isArray(bridgeRows) && bridgeRows.length > 0 ? bridgeRows[0] : null;

    const [oltsRes, onusRes] = await Promise.all([
      supabase.from('olts').select('*').eq('tenant_id', tenantId).order('name', { ascending: true }),
      supabase
        .from('olt_onus')
        .select('*')
        .eq('tenant_id', tenantId)
        .order('updated_at', { ascending: false })
        .limit(2000),
    ]);

    const oltsList = !oltsRes.error && Array.isArray(oltsRes.data) ? oltsRes.data : [];
    const onusList = !onusRes.error && Array.isArray(onusRes.data) ? onusRes.data : [];

    let computedBridge = bridgeRow;
    if (bridgeRow && bridgeRow.last_seen_at) {
      const ageMs = Date.now() - Date.parse(bridgeRow.last_seen_at);
      if (Number.isFinite(ageMs) && ageMs > 5 * 60 * 1000 && bridgeRow.status === 'ONLINE') {
        computedBridge = { ...bridgeRow, status: 'STALE' };
      }
    }

    const onlineOnus = onusList.filter((o) => String(o.status || '').toUpperCase() === 'ONLINE').length;
    const offlineOnus = onusList.length - onlineOnus;
    const matchedUsers = onusList.filter((o) => Boolean(o.matched_subscriber_id)).length;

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
  } catch (err) {
    return res.status(500).json(buildOltSupabaseErrorPayload(err, 'Failed to load OLT bridge status.'));
  }
});

// 4. Generate / Rotate Tenant 6-Digit Pairing Code: POST /api/olt/generate-pairing
app.post('/api/olt/generate-pairing', async (req, res) => {
  try {
    const caller = await resolveOltBridgeCaller(req);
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
      const { data: tenantRow } = await supabase
        .from('tenants')
        .select('id, company_name')
        .eq('id', tenantId)
        .maybeSingle();
      prefix = buildOltTenantPairingPrefix(tenantRow?.company_name, tenantId);
    } catch {
      prefix = buildOltTenantPairingPrefix(null, tenantId);
    }

    // First check if a row already exists in olt_bridges for this tenant_id
    const { data: existingRows, error: lookupErr } = await supabase
      .from('olt_bridges')
      .select('*')
      .eq('tenant_id', tenantId)
      .limit(1);

    if (lookupErr) {
      if (isMissingOltBridgeTableError(lookupErr)) {
        return res.status(503).json({
          ...buildOltSupabaseErrorPayload(
            lookupErr,
            'Table public.olt_bridges does not exist yet. Run the OLT Bridge SQL migration in Supabase.'
          ),
          schemaMissing: true,
        });
      }
      return res.status(500).json(buildOltSupabaseErrorPayload(lookupErr, 'Failed to query olt_bridges.'));
    }

    const existingBridge = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : null;

    let savedBridge = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const pairingCode = generateOltBridgePairingCode(prefix);
      const query = existingBridge
        ? supabase
            .from('olt_bridges')
            .update({
              pairing_code: pairingCode,
              status: 'PENDING',
            })
            .eq('id', existingBridge.id)
            .select('*')
            .single()
        : supabase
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
      if (String(error?.code || '') !== '23505') break;
    }

    if (!savedBridge) {
      if (isMissingOltBridgeTableError(lastErr)) {
        return res.status(503).json({
          ...buildOltSupabaseErrorPayload(
            lastErr,
            'Table public.olt_bridges does not exist yet. Run the OLT Bridge SQL migration in Supabase.'
          ),
          schemaMissing: true,
        });
      }
      return res.status(500).json(buildOltSupabaseErrorPayload(lastErr, 'Failed to generate pairing code.'));
    }

    return res.json({
      ok: true,
      success: true,
      tenantId,
      pairingCode: savedBridge.pairing_code,
      bridge: savedBridge,
    });
  } catch (err) {
    return res.status(500).json(buildOltSupabaseErrorPayload(err, 'Failed to generate pairing code.'));
  }
});

// ============================================================================
// AUTOMATED & ONE-CLICK GOOGLE DRIVE DATABASE EXPORT (03:00 AM PKT SCHEDULER)
// ============================================================================

const GDRIVE_PKT_TIMEZONE = 'Asia/Karachi';
const GDRIVE_DAILY_HOUR_PKT = 3;
const GDRIVE_DAILY_MINUTE_PKT = 0;
const gdriveBackupStateByTenant = new Map();
const gdriveActiveLocks = new Set();
let gdriveLastScheduledPktDate = null;
let gdriveSchedulerIntervalHandle = null;

const gdriveBackupHistoryByTenant = new Map();
const MAX_GDRIVE_HISTORY = 50;

function computeGdriveTotalRecords(counts) {
  if (!counts || typeof counts !== 'object') return 0;
  return (
    Number(counts.portal_users || 0) +
    Number(counts.invoices || 0) +
    Number(counts.payments || 0) +
    Number(counts.olts || 0) +
    Number(counts.olt_onus || 0) +
    Number(counts.packages || 0) +
    Number(counts.profiles || 0) +
    Number(counts.tenants || 0)
  );
}

function recordGdriveInMemoryHistory(entry) {
  const existing = gdriveBackupHistoryByTenant.get(entry.tenant_id) || [];
  const filtered = existing.filter(
    (item) => item.id !== entry.id && !(item.file_name === entry.file_name && item.created_at === entry.created_at)
  );
  gdriveBackupHistoryByTenant.set(entry.tenant_id, [entry, ...filtered].slice(0, MAX_GDRIVE_HISTORY));
}

function getGdriveDefaultRecord(tenantId) {
  return {
    tenantId,
    status: 'idle',
    lastBackupAt: null,
    lastAttemptAt: null,
    lastTrigger: null,
    fileName: null,
    fileUrl: null,
    csvUrl: null,
    dateStr: null,
    counts: null,
    error: null,
  };
}

function getGdriveTenantRecord(tenantId) {
  const existing = gdriveBackupStateByTenant.get(tenantId);
  if (existing) return existing;
  const fresh = getGdriveDefaultRecord(tenantId);
  gdriveBackupStateByTenant.set(tenantId, fresh);
  return fresh;
}

function getGdrivePktParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: GDRIVE_PKT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const year = map.year || String(date.getUTCFullYear());
  const month = map.month || String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = map.day || String(date.getUTCDate()).padStart(2, '0');
  return {
    dateStr: `${year}-${month}-${day}`,
    hour: Number(map.hour ?? 0) % 24,
    minute: Number(map.minute ?? 0),
  };
}

function validateGdriveSafeHttpsUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function validateGdriveWebhookEnvUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    return {
      ok: false,
      error:
        'Google Drive backup webhook is not configured. Set GDRIVE_BACKUP_WEBHOOK_URL and GDRIVE_BACKUP_SECRET on the backend server.',
    };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return { ok: false, error: 'GDRIVE_BACKUP_WEBHOOK_URL must use https:// protocol.' };
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host === '169.254.169.254' ||
      host.startsWith('169.254.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return { ok: false, error: 'GDRIVE_BACKUP_WEBHOOK_URL cannot point to a private or loopback host.' };
    }
    return { ok: true, url: parsed.toString() };
  } catch {
    return { ok: false, error: 'GDRIVE_BACKUP_WEBHOOK_URL is not a valid URL.' };
  }
}

function escapeGdriveCsvCell(value) {
  if (value === null || value === undefined) return '';
  const str = String(value).replace(/\r\n/g, ' ').replace(/[\r\n]/g, ' ');
  if (/[",]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

async function safeSelectGdriveTable(table, tenantId, options = {}) {
  if (!supabase) return { rows: [], missing: true };
  const tenantCol = options.tenantColumn || 'tenant_id';
  try {
    const { data, error } = await supabase.from(table).select('*').eq(tenantCol, tenantId);
    if (!error && Array.isArray(data)) {
      return { rows: data, missing: false };
    }
    const code = String(error?.code || '');
    const msg = String(error?.message || '').toLowerCase();
    if (code === '42P01' || msg.includes('does not exist') || msg.includes('could not find the table')) {
      return { rows: [], missing: true };
    }
    if (
      (code === '42703' || msg.includes('column') || msg.includes(tenantCol)) &&
      options.fallbackUnscopedForDefault !== false &&
      tenantId === DEFAULT_TENANT_ID
    ) {
      const retry = await supabase.from(table).select('*');
      if (!retry.error && Array.isArray(retry.data)) {
        return { rows: retry.data, missing: false };
      }
    }
    return { rows: [], missing: false };
  } catch {
    return { rows: [], missing: false };
  }
}

function buildGdriveSubscribersCsv(portalUsers, invoices, oltOnus) {
  const userById = new Map();
  const userByUsername = new Map();
  for (const u of portalUsers) {
    if (u?.id !== undefined && u?.id !== null) userById.set(String(u.id), u);
    const uname = String(u?.username || '').trim().toLowerCase();
    if (uname) userByUsername.set(uname, u);
  }

  const latestInvoiceByUsername = new Map();
  for (const inv of invoices) {
    const uname = String(inv?.subscriber_username || inv?.username || '').trim().toLowerCase();
    if (!uname) continue;
    const prev = latestInvoiceByUsername.get(uname);
    const prevTime = prev ? new Date(prev.due_date || prev.created_at || 0).getTime() || 0 : -1;
    const currTime = new Date(inv.due_date || inv.created_at || 0).getTime() || 0;
    if (!prev || currTime >= prevTime) latestInvoiceByUsername.set(uname, inv);
  }

  const onuBySubscriberId = new Map();
  const onuByUsername = new Map();
  for (const onu of oltOnus) {
    if (onu?.matched_subscriber_id) onuBySubscriberId.set(String(onu.matched_subscriber_id), onu);
    const uname = String(onu?.matched_username || '').trim().toLowerCase();
    if (uname) onuByUsername.set(uname, onu);
  }

  const subscribers = portalUsers.filter((u) => {
    const role = String(u?.role || '').trim().toUpperCase();
    return role === 'CLIENT' || role === 'SUBSCRIBER' || (!role && Boolean(u?.pppoe_username));
  });

  const headers = [
    'Full Name',
    'PPPoE Username',
    'Phone',
    'Package',
    'Agent/Owner',
    'Expiry Date',
    'Status',
    'Optical Signal (dBm)',
  ];
  const lines = [headers.map(escapeGdriveCsvCell).join(',')];

  for (const sub of subscribers) {
    const fullName = String(sub.full_name || sub.fullName || sub.display_name || sub.username || '').trim();
    const pppoeUsername = String(sub.pppoe_username || sub.username || '').trim();
    const lowerUname = pppoeUsername.toLowerCase();
    const phone = String(sub.phone || sub.mobile || sub.whatsapp_phone || '').trim();
    const pkg = String(
      sub.package_profile ||
        sub.assigned_package_profile ||
        sub.package_name ||
        sub.package_profile_name ||
        sub.mikrotik_profile ||
        sub.profile ||
        sub.package_speed ||
        ''
    ).trim();

    let ownerLabel = String(sub.agent_name || sub.assigned_agent_name || sub.assigned_agent || '').trim();
    if (!ownerLabel) {
      for (const candidateId of [sub.sub_dealer_id, sub.dealer_id, sub.agent_id, sub.created_by_id]) {
        if (!candidateId) continue;
        const found = userById.get(String(candidateId)) || userByUsername.get(String(candidateId).toLowerCase());
        if (found) {
          ownerLabel = String(found.full_name || found.fullName || found.username || '').trim();
          break;
        }
      }
    }
    if (!ownerLabel) ownerLabel = 'Direct ISP';

    const latestInv = latestInvoiceByUsername.get(lowerUname);
    const expiryDate = String(
      sub.expiry_date || sub.next_due_date || sub.expires_at || latestInv?.due_date || ''
    ).trim();
    const status = String(
      sub.account_status ||
        sub.billing_status ||
        (sub.is_suspended === true || sub.is_active === false ? 'SUSPENDED' : 'ACTIVE')
    )
      .trim()
      .toUpperCase();

    const matchedOnu =
      (sub.id !== undefined && sub.id !== null ? onuBySubscriberId.get(String(sub.id)) : undefined) ||
      onuByUsername.get(lowerUname);
    const rawRx =
      sub.onu_rx_power !== null && sub.onu_rx_power !== undefined && sub.onu_rx_power !== ''
        ? sub.onu_rx_power
        : matchedOnu?.rx_power_dbm;
    let opticalSignal = '';
    if (rawRx !== null && rawRx !== undefined && rawRx !== '' && Number.isFinite(Number(rawRx))) {
      opticalSignal = `${Number(rawRx).toFixed(2)} dBm`;
    }

    lines.push(
      [fullName, pppoeUsername, phone, pkg, ownerLabel, expiryDate, status, opticalSignal]
        .map(escapeGdriveCsvCell)
        .join(',')
    );
  }

  return { csv: '\uFEFF' + lines.join('\n'), subscriberCount: subscribers.length };
}

function resolveGdriveBackupCaller(req) {
  const jwtPayload = req.saasJwtPayload || null;
  const hasVerifiedJwt = Boolean(jwtPayload && typeof jwtPayload === 'object');
  const rawAuth = String(req.headers['authorization'] || req.headers['x-portal-auth-token'] || '').trim();
  const headerRole = String(req.headers['x-portal-role'] || '').trim().toUpperCase();
  const headerIdentity = String(
    req.headers['x-portal-user-id'] || req.headers['x-portal-username'] || ''
  ).trim();

  let tenantId = '';
  let role = '';

  if (hasVerifiedJwt) {
    const jwtTenant = String(jwtPayload.tenant_id || jwtPayload.tenantId || '').trim().toLowerCase();
    if (/^[a-z0-9_-]{2,64}$/.test(jwtTenant)) {
      tenantId = jwtTenant;
    }
    role = String(jwtPayload.role || '').trim().toUpperCase();
  } else {
    role = headerRole;
  }

  if (!tenantId) {
    const fromBody = req.body && typeof req.body === 'object' ? String(req.body.tenantId || '') : '';
    const fromQuery = typeof req.query?.tenantId === 'string' ? req.query.tenantId : '';
    const fromHeader = String(req.headers['x-tenant-id'] || req.tenantId || '');
    const rawTenant = (fromBody || fromQuery || fromHeader || DEFAULT_TENANT_ID).trim().toLowerCase();
    tenantId = /^[a-z0-9_-]{2,64}$/.test(rawTenant) ? rawTenant : DEFAULT_TENANT_ID;
  }

  const authenticated = hasVerifiedJwt || Boolean(headerRole && (headerIdentity || rawAuth.startsWith('Bearer ')));
  const blockedRoles = new Set(['CLIENT', 'AGENT', 'DEALER', 'SUB_DEALER', 'FIELD_TECH', 'BILLING_AGENT']);
  const allowedRoles = new Set(['ADMIN', 'SUPER_ADMIN', 'MANAGER', 'OWNER', 'ISP_ADMIN']);
  const authorized = authenticated && allowedRoles.has(role) && !blockedRoles.has(role);
  return { tenantId, role, authenticated, authorized };
}

function normalizeGdriveBackupLogRow(row, fallbackTenantId) {
  const rawCounts =
    row.record_counts && typeof row.record_counts === 'object'
      ? row.record_counts
      : row.counts && typeof row.counts === 'object'
        ? row.counts
        : null;
  const triggerRaw = String(row.trigger_type || row.trigger || 'manual').toLowerCase();
  const trigger_type = triggerRaw === 'scheduled' || triggerRaw === 'auto' ? 'scheduled' : 'manual';
  const rawTenant = String(row.tenant_id || fallbackTenantId || DEFAULT_TENANT_ID).trim().toLowerCase();
  return {
    id: String(row.id || crypto.randomUUID()),
    tenant_id: /^[a-z0-9_-]{2,64}$/.test(rawTenant) ? rawTenant : DEFAULT_TENANT_ID,
    file_name: String(row.file_name || row.fileName || 'database-backup.json'),
    file_url: validateGdriveSafeHttpsUrl(row.file_url || row.fileUrl),
    csv_url: validateGdriveSafeHttpsUrl(row.csv_url || row.csvUrl),
    created_at: String(row.created_at || row.backedUpAt || new Date().toISOString()),
    trigger_type,
    record_counts: rawCounts,
    total_records: computeGdriveTotalRecords(rawCounts),
  };
}

async function fetchGdriveBackupHistoryFromSupabase(tenantId, limit = 25) {
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const collected = [];

  if (supabase) {
    let loadedFromBackupLogs = false;
    try {
      let queryRes = await supabase
        .from('backup_logs')
        .select('*')
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false })
        .limit(safeLimit);

      if (queryRes.error) {
        const msg = String(queryRes.error.message || '').toLowerCase();
        const code = String(queryRes.error.code || '');
        if ((code === '42703' || msg.includes('tenant_id')) && tenantId === DEFAULT_TENANT_ID) {
          queryRes = await supabase
            .from('backup_logs')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(safeLimit);
        }
      }

      if (!queryRes.error && Array.isArray(queryRes.data)) {
        loadedFromBackupLogs = true;
        for (const row of queryRes.data) {
          collected.push(normalizeGdriveBackupLogRow(row, tenantId));
        }
      }
    } catch {
      // fallback to activity_logs
    }

    if (!loadedFromBackupLogs || collected.length === 0) {
      try {
        const { data, error } = await supabase
          .from('activity_logs')
          .select('id, details, created_at')
          .eq('tenant_id', tenantId)
          .eq('action', 'GOOGLE_DRIVE_BACKUP')
          .order('created_at', { ascending: false })
          .limit(safeLimit);

        if (!error && Array.isArray(data)) {
          for (const row of data) {
            let parsed = {};
            if (typeof row.details === 'string') {
              try {
                parsed = JSON.parse(row.details);
              } catch {
                parsed = {};
              }
            } else if (row.details && typeof row.details === 'object') {
              parsed = row.details;
            }
            collected.push(
              normalizeGdriveBackupLogRow(
                {
                  id: parsed.id || row.id,
                  tenant_id: tenantId,
                  file_name: parsed.fileName,
                  file_url: parsed.fileUrl,
                  csv_url: parsed.csvUrl,
                  created_at: parsed.backedUpAt || row.created_at,
                  trigger_type: parsed.trigger,
                  record_counts: parsed.counts,
                },
                tenantId
              )
            );
          }
        }
      } catch {
        // ignore if activity_logs table does not exist
      }
    }
  }

  const memEntries = gdriveBackupHistoryByTenant.get(tenantId) || [];
  const mergedMap = new Map();
  for (const item of [...memEntries, ...collected]) {
    const key = item.id || `${item.file_name}|${item.created_at}`;
    if (!mergedMap.has(key)) mergedMap.set(key, item);
  }
  const merged = Array.from(mergedMap.values())
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice(0, safeLimit);

  if (merged.length > 0) {
    gdriveBackupHistoryByTenant.set(tenantId, merged.slice(0, MAX_GDRIVE_HISTORY));
    const current = getGdriveTenantRecord(tenantId);
    if (!current.lastBackupAt) {
      const latest = merged[0];
      gdriveBackupStateByTenant.set(tenantId, {
        tenantId,
        status: 'success',
        lastBackupAt: latest.created_at,
        lastAttemptAt: latest.created_at,
        lastTrigger: latest.trigger_type,
        fileName: latest.file_name,
        fileUrl: latest.file_url,
        csvUrl: latest.csv_url,
        dateStr: latest.created_at.slice(0, 10),
        counts: latest.record_counts,
        error: null,
      });
    }
  }

  return merged;
}

async function hydrateGdriveStatusFromSupabase(tenantId) {
  const current = getGdriveTenantRecord(tenantId);
  if (current.lastBackupAt || !supabase) return current;
  await fetchGdriveBackupHistoryFromSupabase(tenantId, 10);
  return getGdriveTenantRecord(tenantId);
}

async function runGatewayGoogleDriveBackup(tenantIdInput = DEFAULT_TENANT_ID, trigger = 'manual') {
  const cleanTenant = String(tenantIdInput || DEFAULT_TENANT_ID).trim().toLowerCase();
  const tenantId = /^[a-z0-9_-]{2,64}$/.test(cleanTenant) ? cleanTenant : DEFAULT_TENANT_ID;
  const { dateStr } = getGdrivePktParts();
  const fileName = `${tenantId}-backup-${dateStr}.json`;

  if (!supabase) {
    return {
      ok: false,
      success: false,
      statusCode: 500,
      tenantId,
      dateStr,
      fileName,
      fileUrl: null,
      csvUrl: null,
      backedUpAt: null,
      trigger,
      counts: null,
      error: 'Supabase client is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.',
    };
  }

  const webhookValidation = validateGdriveWebhookEnvUrl(process.env.GDRIVE_BACKUP_WEBHOOK_URL);
  if (!webhookValidation.ok) {
    return {
      ok: false,
      success: false,
      statusCode: 400,
      tenantId,
      dateStr,
      fileName,
      fileUrl: null,
      csvUrl: null,
      backedUpAt: null,
      trigger,
      counts: null,
      error: webhookValidation.error,
    };
  }

  if (gdriveActiveLocks.has(tenantId)) {
    return {
      ok: false,
      success: false,
      statusCode: 409,
      tenantId,
      dateStr,
      fileName,
      fileUrl: null,
      csvUrl: null,
      backedUpAt: null,
      trigger,
      counts: null,
      error: 'A Google Drive backup is already in progress for this tenant.',
    };
  }

  gdriveActiveLocks.add(tenantId);
  const prevState = getGdriveTenantRecord(tenantId);
  const startedAt = new Date().toISOString();
  gdriveBackupStateByTenant.set(tenantId, {
    ...prevState,
    status: 'running',
    lastAttemptAt: startedAt,
    lastTrigger: trigger,
    error: null,
  });

  try {
    const [
      portalUsersRes,
      invoicesRes,
      paymentsRes,
      paymentTxRes,
      oltsRes,
      oltOnusRes,
      packagesRes,
      profilesRes,
      tenantsRes,
    ] = await Promise.all([
      safeSelectGdriveTable('portal_users', tenantId),
      safeSelectGdriveTable('invoices', tenantId),
      safeSelectGdriveTable('payments', tenantId),
      safeSelectGdriveTable('payment_transactions', tenantId),
      safeSelectGdriveTable('olts', tenantId),
      safeSelectGdriveTable('olt_onus', tenantId),
      safeSelectGdriveTable('packages', tenantId),
      safeSelectGdriveTable('profiles', tenantId),
      safeSelectGdriveTable('tenants', tenantId, { tenantColumn: 'id' }),
    ]);

    const combinedPayments = paymentsRes.rows.length > 0 ? paymentsRes.rows : paymentTxRes.rows;
    const { csv: subscribersCsv, subscriberCount } = buildGdriveSubscribersCsv(
      portalUsersRes.rows,
      invoicesRes.rows,
      oltOnusRes.rows
    );

    const counts = {
      portal_users: portalUsersRes.rows.length,
      subscribers: subscriberCount,
      invoices: invoicesRes.rows.length,
      payments: combinedPayments.length,
      olts: oltsRes.rows.length,
      olt_onus: oltOnusRes.rows.length,
      packages: packagesRes.rows.length,
      profiles: profilesRes.rows.length,
      tenants: tenantsRes.rows.length,
    };

    const snapshotData = {
      exportedAt: startedAt,
      timezone: GDRIVE_PKT_TIMEZONE,
      dateStr,
      tenantId,
      trigger,
      counts,
      portal_users: portalUsersRes.rows,
      invoices: invoicesRes.rows,
      payments: combinedPayments,
      payment_transactions: paymentTxRes.rows,
      olts: oltsRes.rows,
      olt_onus: oltOnusRes.rows,
      packages: packagesRes.rows,
      profiles: profilesRes.rows,
      tenants: tenantsRes.rows,
    };

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), 45_000);
    let webhookRes;
    try {
      webhookRes = await fetch(webhookValidation.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain, */*',
        },
        redirect: 'follow',
        signal: controller.signal,
        body: JSON.stringify({
          secret: String(process.env.GDRIVE_BACKUP_SECRET || '').trim(),
          dateStr,
          fileName,
          data: snapshotData,
          subscribersCsv,
        }),
      });
    } finally {
      clearTimeout(timeoutHandle);
    }

    const rawText = await webhookRes.text().catch(() => '');
    let parsedBody = {};
    try {
      const maybeJson = JSON.parse(rawText);
      if (maybeJson && typeof maybeJson === 'object') parsedBody = maybeJson;
    } catch {
      parsedBody = {};
    }

    if (!webhookRes.ok || parsedBody.ok === false || parsedBody.success === false) {
      const upstreamErr =
        String(parsedBody.error || parsedBody.message || '').trim() ||
        `Google Drive webhook returned HTTP ${webhookRes.status}`;
      gdriveBackupStateByTenant.set(tenantId, {
        ...prevState,
        tenantId,
        status: 'error',
        lastAttemptAt: new Date().toISOString(),
        lastTrigger: trigger,
        error: upstreamErr,
      });
      return {
        ok: false,
        success: false,
        statusCode: 502,
        tenantId,
        dateStr,
        fileName,
        fileUrl: null,
        csvUrl: null,
        backedUpAt: null,
        trigger,
        counts,
        error: upstreamErr,
      };
    }

    const rawFileId = String(parsedBody.fileId || parsedBody.jsonFileId || parsedBody.id || '').trim();
    const constructedFileUrl =
      rawFileId && /^[a-zA-Z0-9_-]{10,128}$/.test(rawFileId)
        ? `https://drive.google.com/file/d/${rawFileId}/view`
        : null;
    const fileUrl =
      validateGdriveSafeHttpsUrl(parsedBody.fileUrl) ||
      validateGdriveSafeHttpsUrl(parsedBody.webViewLink) ||
      validateGdriveSafeHttpsUrl(parsedBody.url) ||
      validateGdriveSafeHttpsUrl(parsedBody.driveUrl) ||
      validateGdriveSafeHttpsUrl(parsedBody.jsonUrl) ||
      validateGdriveSafeHttpsUrl(parsedBody.folderUrl) ||
      constructedFileUrl;
    const csvUrl =
      validateGdriveSafeHttpsUrl(parsedBody.csvUrl) ||
      validateGdriveSafeHttpsUrl(parsedBody.subscribersCsvUrl) ||
      null;

    const completedAt = new Date().toISOString();
    const resolvedFileName = String(parsedBody.fileName || fileName);
    const nextRecord = {
      tenantId,
      status: 'success',
      lastBackupAt: completedAt,
      lastAttemptAt: completedAt,
      lastTrigger: trigger,
      fileName: resolvedFileName,
      fileUrl,
      csvUrl,
      dateStr,
      counts,
      error: null,
    };
    const logEntry = {
      id: crypto.randomUUID(),
      tenant_id: tenantId,
      file_name: resolvedFileName,
      file_url: fileUrl,
      csv_url: csvUrl,
      created_at: completedAt,
      trigger_type: trigger,
      record_counts: counts,
      total_records: computeGdriveTotalRecords(counts),
    };
    gdriveBackupStateByTenant.set(tenantId, nextRecord);
    recordGdriveInMemoryHistory(logEntry);

    try {
      const primaryInsert = await supabase.from('backup_logs').insert([
        {
          id: logEntry.id,
          tenant_id: logEntry.tenant_id,
          file_name: logEntry.file_name,
          file_url: logEntry.file_url,
          csv_url: logEntry.csv_url,
          created_at: logEntry.created_at,
          trigger_type: logEntry.trigger_type,
          record_counts: logEntry.record_counts,
        },
      ]);
      if (primaryInsert.error) {
        const msg = String(primaryInsert.error.message || '').toLowerCase();
        if (msg.includes('column') && (msg.includes('csv_url') || msg.includes('tenant_id'))) {
          await supabase.from('backup_logs').insert([
            {
              id: logEntry.id,
              file_name: logEntry.file_name,
              file_url: logEntry.file_url,
              created_at: logEntry.created_at,
              trigger_type: logEntry.trigger_type,
              record_counts: logEntry.record_counts,
            },
          ]);
        }
      }
    } catch {
      // ignore if backup_logs table does not exist
    }

    try {
      await supabase.from('activity_logs').insert([
        {
          tenant_id: tenantId,
          action: 'GOOGLE_DRIVE_BACKUP',
          entity_type: 'database_snapshot',
          actor_username: trigger === 'scheduled' ? 'system-scheduler' : 'admin',
          details: JSON.stringify({
            id: logEntry.id,
            status: 'success',
            fileName: nextRecord.fileName,
            fileUrl: nextRecord.fileUrl,
            csvUrl: nextRecord.csvUrl,
            dateStr,
            counts,
            trigger,
            backedUpAt: completedAt,
          }),
          created_at: completedAt,
        },
      ]);
    } catch {
      // ignore if activity_logs table does not exist
    }

    return {
      ok: true,
      success: true,
      statusCode: 200,
      tenantId,
      dateStr,
      fileName: nextRecord.fileName,
      fileUrl: nextRecord.fileUrl,
      csvUrl: nextRecord.csvUrl,
      backedUpAt: completedAt,
      trigger,
      counts,
      backupLog: logEntry,
    };
  } catch (err) {
    const errMsg =
      err?.name === 'AbortError'
        ? 'Google Drive backup webhook timed out after 45 seconds.'
        : err?.message || 'Unexpected error during Google Drive backup.';
    gdriveBackupStateByTenant.set(tenantId, {
      ...prevState,
      tenantId,
      status: 'error',
      lastAttemptAt: new Date().toISOString(),
      lastTrigger: trigger,
      error: errMsg,
    });
    return {
      ok: false,
      success: false,
      statusCode: 500,
      tenantId,
      dateStr,
      fileName,
      fileUrl: null,
      csvUrl: null,
      backedUpAt: null,
      trigger,
      counts: null,
      error: errMsg,
    };
  } finally {
    gdriveActiveLocks.delete(tenantId);
  }
}

async function handleGdriveBackupStatus(req, res) {
  const caller = resolveGdriveBackupCaller(req);
  if (!caller.authenticated) {
    return res.status(401).json({
      ok: false,
      error: 'Authentication required to access database backup status.',
    });
  }
  if (!caller.authorized) {
    return res.status(403).json({
      ok: false,
      error: 'Only ISP administrators and managers can access database backup status.',
    });
  }
  const record = await hydrateGdriveStatusFromSupabase(caller.tenantId);
  return res.json({
    ok: true,
    success: true,
    tenantId: caller.tenantId,
    configured: Boolean(String(process.env.GDRIVE_BACKUP_WEBHOOK_URL || '').trim()),
    schedule: 'Daily at 03:00 AM PKT (Asia/Karachi)',
    backup: record,
  });
}

app.get('/api/backup/google-drive/status', handleGdriveBackupStatus);
app.get('/api/backup/status', handleGdriveBackupStatus);

async function handleGdriveBackupHistory(req, res) {
  const caller = resolveGdriveBackupCaller(req);
  if (!caller.authenticated) {
    return res.status(401).json({
      ok: false,
      error: 'Authentication required to view Google Drive backup history.',
    });
  }
  if (!caller.authorized) {
    return res.status(403).json({
      ok: false,
      error: 'Only ISP administrators and managers can view Google Drive backup history.',
    });
  }
  const limitParam = Number(req.query?.limit || 25);
  const history = await fetchGdriveBackupHistoryFromSupabase(caller.tenantId, limitParam);
  return res.json({
    ok: true,
    success: true,
    tenantId: caller.tenantId,
    configured: Boolean(String(process.env.GDRIVE_BACKUP_WEBHOOK_URL || '').trim()),
    schedule: 'Daily at 03:00 AM PKT (Asia/Karachi)',
    history,
    backups: history,
    latest: history[0] || null,
  });
}

app.get('/api/backup/history', handleGdriveBackupHistory);
app.get('/api/backup/google-drive/history', handleGdriveBackupHistory);

app.post('/api/backup/google-drive', async (req, res) => {
  const caller = resolveGdriveBackupCaller(req);
  if (!caller.authenticated) {
    return res.status(401).json({
      ok: false,
      success: false,
      error: 'Authentication required to trigger Google Drive database backups.',
    });
  }
  if (!caller.authorized) {
    return res.status(403).json({
      ok: false,
      success: false,
      error: 'Only ISP administrators and managers can trigger Google Drive database backups.',
    });
  }
  const result = await runGatewayGoogleDriveBackup(caller.tenantId, 'manual');
  return res.status(result.statusCode).json({
    ok: result.ok,
    success: result.success,
    tenantId: result.tenantId,
    dateStr: result.dateStr,
    fileName: result.fileName,
    fileUrl: result.fileUrl,
    csvUrl: result.csvUrl,
    backedUpAt: result.backedUpAt,
    trigger: result.trigger,
    counts: result.counts,
    backupLog: result.backupLog || null,
    error: result.error,
  });
});

// JSON catch-all so clients NEVER receive HTML <!doctype html>
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: `Baileys WhatsApp Gateway route not found: ${req.method} ${req.originalUrl}`,
  });
});

app.use((err, _req, res, _next) => {
  res.status(500).json({
    success: false,
    error: err?.message || 'Internal Baileys WhatsApp Gateway error.',
  });
});

// ============================================================================
// BOOT & AUTO-RESTORE PERSISTED MULTI-TENANT SESSIONS FROM SUPABASE POSTGRESQL
// ============================================================================

async function restorePersistedSessions() {
  if (!supabase || !SUPABASE_SERVICE_ROLE_KEY) {
    console.warn(
      '[Baileys-Gateway] Skipping startup session restore: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set.'
    );
    return;
  }

  const ready = await ensureAuthSessionsTable();
  if (!ready) {
    return;
  }

  const tenantIds = await listPersistedTenantIds(supabase);
  if (tenantIds.length === 0) {
    console.log(
      `[Baileys-Gateway] No persisted WhatsApp sessions found in ${WHATSAPP_AUTH_SESSIONS_TABLE} yet. Ready for QR pairing.`
    );
    return;
  }

  console.log(
    `[Baileys-Gateway] Found ${tenantIds.length} persisted tenant session(s) in ${WHATSAPP_AUTH_SESSIONS_TABLE} — restoring in background...`
  );

  for (let i = 0; i < tenantIds.length; i++) {
    const tenantId = tenantIds[i];
    // Stagger reconnects slightly so Railway startup stays smooth under many tenants
    if (i > 0) {
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    console.log(`[Baileys-Gateway] Auto-restoring WhatsApp session for tenant ${tenantId}...`);
    startBaileysSession(tenantId, 0, { forceReconnect: true }).catch((err) => {
      console.warn(
        `[Baileys-Gateway] Restore skipped for tenant ${tenantId}:`,
        err?.message
      );
    });
  }
}

let activeHttpServer = null;
let preExpiryIntervalHandle = null;
let sessionRetentionIntervalHandle = null;
let sessionRetentionBootTimer = null;

async function handleGracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(
    `[Baileys-Gateway] Received ${signal} — flushing Supabase auth state and closing sockets cleanly (sessions preserved)...`
  );

  if (preExpiryBootTimerHandle) {
    clearTimeout(preExpiryBootTimerHandle);
    preExpiryBootTimerHandle = null;
  }
  if (preExpiryIntervalHandle) {
    clearInterval(preExpiryIntervalHandle);
    preExpiryIntervalHandle = null;
  }
  if (sessionRetentionIntervalHandle) {
    clearInterval(sessionRetentionIntervalHandle);
    sessionRetentionIntervalHandle = null;
  }
  if (sessionRetentionBootTimer) {
    clearTimeout(sessionRetentionBootTimer);
    sessionRetentionBootTimer = null;
  }
  if (gdriveSchedulerIntervalHandle) {
    clearInterval(gdriveSchedulerIntervalHandle);
    gdriveSchedulerIntervalHandle = null;
  }

  for (const timer of reconnectTimers.values()) {
    clearTimeout(timer);
  }
  reconnectTimers.clear();

  const flushTasks = [];
  for (const flushFn of activeFlushCallbacks.values()) {
    flushTasks.push(flushFn().catch(() => {}));
  }
  await Promise.allSettled(flushTasks);

  for (const sock of sockets.values()) {
    try {
      sock.ev.removeAllListeners('connection.update');
      sock.ev.removeAllListeners('creds.update');
      sock.end(undefined);
    } catch {
      // ignore
    }
  }
  sockets.clear();

  if (activeHttpServer) {
    activeHttpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2500).unref();
  } else {
    process.exit(0);
  }
}

process.on('SIGTERM', () => void handleGracefulShutdown('SIGTERM'));
process.on('SIGINT', () => void handleGracefulShutdown('SIGINT'));

function startGatewayServer(targetPort, allowFallbackTo3001 = true) {
  const server = app.listen(targetPort, '0.0.0.0', () => {
    activeHttpServer = server;
    console.log(`[Baileys-Gateway] Multi-Session WhatsApp Gateway listening on http://0.0.0.0:${targetPort}`);
    console.log(`[Baileys-Gateway] Auth persistence: Supabase PostgreSQL (${WHATSAPP_AUTH_SESSIONS_TABLE})`);
    console.log(`[Baileys-Gateway] Health check: http://localhost:${targetPort}/api/health`);
    console.log(`[Baileys-Gateway] WhatsApp health: http://localhost:${targetPort}/api/whatsapp/health`);
    console.log(`[Baileys-Gateway] OLT Bridge Receiver: http://localhost:${targetPort}/api/olt/bridge-sync`);
    restorePersistedSessions().catch((err) => {
      console.warn('[Baileys-Gateway] Startup restore error:', err?.message);
    });
    standaloneAutoBillingStatus.nextScheduledRunAt = new Date(
      Date.now() + STANDALONE_AUTO_BILLING_BOOT_DELAY_MS
    ).toISOString();
    preExpiryBootTimerHandle = setTimeout(() => {
      runPreExpirySweep(null, 3, 'startup')
        .then((res) => {
          console.log(
            `[Baileys-Gateway][Auto-Billing Startup] Scanned ${res.scanned} | Generated ${res.invoicesGenerated} | WA Sent: ${res.whatsappSent}`
          );
        })
        .catch(() => {});
    }, STANDALONE_AUTO_BILLING_BOOT_DELAY_MS);
    preExpiryBootTimerHandle.unref?.();

    preExpiryIntervalHandle = setInterval(() => {
      runPreExpirySweep(null, 3, 'scheduled')
        .then((res) => {
          console.log(
            `[Baileys-Gateway][Auto-Billing 6h] Scanned ${res.scanned} | Generated ${res.invoicesGenerated} | WA Sent: ${res.whatsappSent}`
          );
        })
        .catch(() => {});
    }, STANDALONE_AUTO_BILLING_INTERVAL_MS);
    preExpiryIntervalHandle.unref?.();

    // Background 31-day rolling retention cleanup for client PPPoE session logs (initial check + every 6 hours)
    sessionRetentionBootTimer = setTimeout(() => {
      purgeExpiredSessionLogsInSupabase().catch((err) => {
        console.warn('[Baileys-Gateway][Session Retention] Initial cleanup warning:', err?.message);
      });
    }, 15_000);
    sessionRetentionBootTimer.unref?.();

    sessionRetentionIntervalHandle = setInterval(() => {
      purgeExpiredSessionLogsInSupabase().catch((err) => {
        console.warn('[Baileys-Gateway][Session Retention] Scheduled 6h cleanup warning:', err?.message);
      });
    }, SESSION_LOG_CLEANUP_INTERVAL_MS);

    // Automated Daily 03:00 AM PKT (Asia/Karachi) Google Drive Database Backup Scheduler
    gdriveSchedulerIntervalHandle = setInterval(() => {
      if (!process.env.GDRIVE_BACKUP_WEBHOOK_URL || !supabase) return;
      const { dateStr, hour, minute } = getGdrivePktParts(new Date());
      if (
        hour === GDRIVE_DAILY_HOUR_PKT &&
        minute === GDRIVE_DAILY_MINUTE_PKT &&
        gdriveLastScheduledPktDate !== dateStr
      ) {
        gdriveLastScheduledPktDate = dateStr;
        console.log(`[Baileys-Gateway][Drive-Backup] Starting scheduled 03:00 AM PKT backup (${dateStr})...`);
        runGatewayGoogleDriveBackup(DEFAULT_TENANT_ID, 'scheduled').then((result) => {
          if (result.ok) {
            console.log(
              `[Baileys-Gateway][Drive-Backup] Daily backup succeeded: ${result.fileName} (${result.counts?.subscribers ?? 0} subscribers).`
            );
          } else {
            console.warn(`[Baileys-Gateway][Drive-Backup] Daily backup warning: ${result.error}`);
          }
        });
      }
    }, 60_000);
    gdriveSchedulerIntervalHandle.unref?.();
  });

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE' && allowFallbackTo3001 && targetPort !== 3001) {
      console.warn(
        `[Baileys-Gateway] Port ${targetPort} is already in use; falling back to default gateway port 3001...`
      );
      startGatewayServer(3001, false);
      return;
    }
    console.error('[Baileys-Gateway] Fatal listen error:', err?.message || err);
    process.exit(1);
  });
}

startGatewayServer(PORT, !process.env.WA_GATEWAY_PORT);
