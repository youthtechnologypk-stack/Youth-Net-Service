import React, { useState } from 'react';
import {
  X,
  Copy,
  Check,
  KeyRound,
  MessageSquare,
  Globe,
  ShieldCheck,
  Building2,
  UserCheck,
  ExternalLink,
} from 'lucide-react';
import {
  IssuedLoginCredentials,
  buildTenantPortalLoginUrl,
  buildWhatsAppCredentialsMessage,
} from '../lib/tenantUsersClient';

interface WhatsAppCredentialsModalProps {
  credentials: IssuedLoginCredentials | null;
  title?: string;
  subtitle?: string;
  onClose: () => void;
}

function formatWaMeNumber(rawPhone?: string): string {
  let digits = String(rawPhone || '').replace(/[^\d]/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('03') && digits.length === 11) {
    digits = `92${digits.slice(1)}`;
  } else if (digits.startsWith('3') && digits.length === 10) {
    digits = `92${digits}`;
  }
  return digits.length >= 10 && digits.length <= 15 ? digits : '';
}

export const WhatsAppCredentialsModal: React.FC<WhatsAppCredentialsModalProps> = ({
  credentials,
  title = 'Copy WhatsApp Login Credentials',
  subtitle = 'Share these one-time login details securely with the user. The password is stored as a salted cryptographic hash and cannot be viewed again after closing.',
  onClose,
}) => {
  const [copiedAll, setCopiedAll] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  if (!credentials) return null;

  const loginUrl = buildTenantPortalLoginUrl(credentials.tenantId);
  const whatsAppText = buildWhatsAppCredentialsMessage(credentials);
  const waDigits = formatWaMeNumber(credentials.phone);
  const waShareHref = waDigits
    ? `https://wa.me/${waDigits}?text=${encodeURIComponent(whatsAppText)}`
    : `https://wa.me/?text=${encodeURIComponent(whatsAppText)}`;

  const handleCopyAll = async () => {
    try {
      await navigator.clipboard.writeText(whatsAppText);
      setCopiedAll(true);
      setTimeout(() => setCopiedAll(false), 2500);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleCopyField = async (label: string, val: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedField(label);
      setTimeout(() => setCopiedField((prev) => (prev === label ? null : prev)), 2000);
    } catch {
      // ignore
    }
  };

  const roleBadgeClass =
    credentials.role === 'OWNER'
      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
      : credentials.role === 'MANAGER'
      ? 'bg-indigo-500/15 text-indigo-300 border-indigo-500/40'
      : credentials.role === 'BILLING_AGENT'
      ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/40'
      : 'bg-amber-500/15 text-amber-300 border-amber-500/40';

  return (
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto">
      <div className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden my-auto">
        {/* Header */}
        <div className="px-5 py-4 bg-gradient-to-r from-emerald-950 via-slate-900 to-cyan-950 border-b border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-xl bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 shrink-0">
              <KeyRound className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-black text-white truncate">{title}</h3>
              <p className="text-[11px] text-slate-300 leading-snug mt-0.5">{subtitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 text-xs">
          {/* Structured Credential Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] font-mono uppercase text-slate-500 flex items-center gap-1">
                <Building2 className="w-3 h-3 text-cyan-500" /> Company
              </div>
              <div className="mt-1 font-bold text-slate-900 dark:text-white truncate">
                {credentials.companyName}
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] font-mono uppercase text-slate-500 flex items-center gap-1">
                <UserCheck className="w-3 h-3 text-emerald-500" /> Assigned Role
              </div>
              <div className="mt-1 flex items-center gap-1.5">
                <span
                  className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-bold border ${roleBadgeClass}`}
                >
                  {credentials.role}
                </span>
                <span className="text-slate-600 dark:text-slate-300 font-semibold truncate">
                  {credentials.fullName}
                </span>
              </div>
            </div>

            <div className="sm:col-span-2 p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[10px] font-mono uppercase text-slate-500 flex items-center gap-1">
                  <Globe className="w-3 h-3 text-indigo-500" /> Portal Login URL
                </div>
                <div className="mt-0.5 font-mono text-[11px] text-cyan-700 dark:text-cyan-300 truncate">
                  {loginUrl}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyField('url', loginUrl)}
                className="px-2 py-1 rounded-lg bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-mono text-[10px] font-bold shrink-0 cursor-pointer"
              >
                {copiedField === 'url' ? 'Copied' : 'Copy'}
              </button>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[10px] font-mono uppercase text-slate-500">Username / Login ID</div>
                <div className="mt-0.5 font-mono font-bold text-slate-900 dark:text-white truncate">
                  {credentials.username}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyField('user', credentials.username)}
                className="p-1.5 rounded-lg bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer shrink-0"
                title="Copy Username"
              >
                {copiedField === 'user' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-500" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
            </div>

            <div className="p-3 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-300 dark:border-emerald-700/60 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[10px] font-mono uppercase text-emerald-700 dark:text-emerald-400 font-bold">
                  New Password (One-Time)
                </div>
                <div className="mt-0.5 font-mono font-black text-sm text-emerald-900 dark:text-emerald-200 tracking-wide truncate">
                  {credentials.password}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyField('pass', credentials.password)}
                className="p-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-700 dark:text-emerald-200 cursor-pointer shrink-0"
                title="Copy Password"
              >
                {copiedField === 'pass' ? (
                  <Check className="w-3.5 h-3.5" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          </div>

          {/* WhatsApp Message Preview */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-mono font-bold text-slate-600 dark:text-slate-400 flex items-center gap-1.5">
                <MessageSquare className="w-3.5 h-3.5 text-emerald-500" />
                WhatsApp Message Preview
              </span>
              <span className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                <ShieldCheck className="w-3 h-3" /> Hashed in DB (scrypt)
              </span>
            </div>
            <pre className="whitespace-pre-wrap break-words rounded-xl bg-slate-950 border border-slate-800 p-3 text-[11px] font-mono text-emerald-100 leading-relaxed max-h-48 overflow-y-auto">
              {whatsAppText}
            </pre>
          </div>

          {/* Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
            <a
              href={waShareHref}
              target="_blank"
              rel="noopener noreferrer"
              className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 font-bold flex items-center gap-1.5 transition"
            >
              <ExternalLink className="w-3.5 h-3.5 text-emerald-500" />
              <span>Open in WhatsApp</span>
            </a>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyAll()}
                className="px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 text-white font-bold flex items-center gap-1.5 shadow-md shadow-emerald-600/20 transition cursor-pointer"
              >
                {copiedAll ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>{copiedAll ? 'Copied for WhatsApp!' : 'Copy WhatsApp Credentials'}</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                className="px-3.5 py-2 rounded-xl bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-bold cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
