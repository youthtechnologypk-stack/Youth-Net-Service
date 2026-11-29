import React, { useMemo, useState } from 'react';
import {
  Lock,
  User,
  Eye,
  EyeOff,
  Radio,
  AlertCircle,
  ArrowRight,
  ShieldCheck,
  Building2,
  ShieldOff,
  CreditCard,
  Crown,
  Phone,
} from 'lucide-react';
import { apiLogin, AuthErrorCode } from '../lib/auth';
import { UserAccount } from '../types/auth';
import { ThemeToggle } from './ThemeToggle';
import { useTenant } from '../context/TenantContext';
import { sanitizeTenantSlug, TenantRecord } from '../lib/tenantState';

interface LoginPageProps {
  onLoginSuccess: (user: UserAccount, targetTab?: string) => void;
}

export const LoginPage: React.FC<LoginPageProps> = ({ onLoginSuccess }) => {
  const { tenant } = useTenant();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorState, setErrorState] = useState<{
    message: string;
    code?: AuthErrorCode;
    lockedTenant?: TenantRecord | null;
  } | null>(null);

  // Detect if URL explicitly requested a specific white-labeled tenant (`?tenant=al-madina`)
  const hasExplicitTenantParam = useMemo(() => {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search);
    return Boolean(sanitizeTenantSlug(params.get('tenant')));
  }, []);

  // Detect live company-code suffix while typing (e.g. `ali@almadina` -> `almadina`)
  const detectedWorkspaceSlug = useMemo(() => {
    const trimmed = username.trim().toLowerCase();
    const atIdx = trimmed.lastIndexOf('@');
    if (atIdx > 0 && atIdx < trimmed.length - 1) {
      return sanitizeTenantSlug(trimmed.slice(atIdx + 1));
    }
    return null;
  }, [username]);

  const isSuperAdminHint = useMemo(() => {
    const lower = username.trim().toLowerCase();
    return lower === 'superadmin' || lower === 'admin';
  }, [username]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password.trim()) {
      setErrorState({
        code: 'INVALID_CREDENTIALS',
        message: 'Please enter both your Login ID and password.',
      });
      return;
    }

    setIsLoading(true);
    setErrorState(null);

    try {
      const res = await apiLogin(username.trim(), password, { rememberMe });
      if (res.success && res.user) {
        onLoginSuccess(res.user);
      } else {
        setErrorState({
          code: res.errorCode || 'INVALID_CREDENTIALS',
          message:
            res.error || 'Invalid credentials. Please verify your Login ID and password.',
          lockedTenant: res.tenant || null,
        });
      }
    } catch (err: any) {
      setErrorState({
        code: 'INVALID_CREDENTIALS',
        message: err?.message || 'Invalid credentials. Please verify your Login ID and password.',
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleQuickFillSuperAdmin = () => {
    setUsername('superadmin');
    setErrorState(null);
  };

  const headerTitle = hasExplicitTenantParam ? tenant.company_name : 'ISP Cloud SaaS Gateway';
  const headerSubtitle = hasExplicitTenantParam
    ? tenant.tagline || 'Isolated ISP Operations, Billing & FTTH Workspace'
    : 'Unified Multi-Tenant Login for ISP Owners, Staff & Platform Super Admin';

  return (
    <div className="min-h-screen w-full bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col justify-center items-center p-4 sm:p-6 font-sans relative overflow-hidden selection:bg-cyan-500 selection:text-white transition-colors duration-200">
      {/* Upper Right Theme Toggle */}
      <div className="absolute top-5 right-5 z-20">
        <ThemeToggle showLabel />
      </div>

      {/* Background ambient lighting effects */}
      <div className="absolute top-1/4 -left-24 w-96 h-96 bg-cyan-600/12 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute bottom-1/4 -right-24 w-96 h-96 bg-indigo-600/12 rounded-full blur-3xl pointer-events-none" />

      {/* Main Multi-Tenant SaaS Login Card */}
      <div className="w-full max-w-md bg-white/95 dark:bg-[#0F172A]/95 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xl dark:shadow-2xl backdrop-blur-xl p-6 sm:p-8 space-y-6 relative z-10">
        {/* Header / Dynamic SaaS or White-Label Tenant Branding */}
        <div className="text-center space-y-2.5">
          {hasExplicitTenantParam && tenant.logo_url ? (
            <img
              src={tenant.logo_url}
              alt={tenant.company_name}
              className="w-14 h-14 mx-auto rounded-2xl object-cover border border-slate-200 dark:border-slate-700 bg-white shadow-lg"
            />
          ) : (
            <div className="inline-flex p-3.5 rounded-2xl bg-gradient-to-tr from-cyan-600 via-blue-600 to-indigo-600 text-white shadow-lg shadow-cyan-500/20">
              {hasExplicitTenantParam ? (
                <Building2 className="w-7 h-7" />
              ) : (
                <Radio className="w-7 h-7 animate-pulse" />
              )}
            </div>
          )}

          <div className="space-y-1">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-cyan-50 dark:bg-cyan-950/70 border border-cyan-200 dark:border-cyan-800/70 text-[10px] font-mono font-bold text-cyan-700 dark:text-cyan-300 uppercase tracking-wider">
              <Building2 className="w-3 h-3" />
              <span>
                {hasExplicitTenantParam
                  ? `ISP Workspace • ${tenant.id}`
                  : 'Multi-Tenant Commercial ISP Platform'}
              </span>
            </div>
            <h1 className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white tracking-tight">
              {headerTitle}
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              {headerSubtitle}
            </p>
          </div>
        </div>

        {/* Structured Inline Error Alerts */}
        {errorState && (
          <div
            role="alert"
            className={`p-3.5 rounded-xl border text-xs flex items-start gap-2.5 ${
              errorState.code === 'SUBSCRIPTION_EXPIRED'
                ? 'bg-amber-50 dark:bg-amber-950/70 border-amber-300 dark:border-amber-700/80 text-amber-900 dark:text-amber-200'
                : errorState.code === 'ACCOUNT_DISABLED'
                ? 'bg-orange-50 dark:bg-orange-950/70 border-orange-300 dark:border-orange-700/80 text-orange-900 dark:text-orange-200'
                : 'bg-rose-50 dark:bg-rose-950/80 border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-200'
            }`}
          >
            {errorState.code === 'SUBSCRIPTION_EXPIRED' ? (
              <CreditCard className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            ) : errorState.code === 'ACCOUNT_DISABLED' ? (
              <ShieldOff className="w-4 h-4 text-orange-600 dark:text-orange-400 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            )}
            <div className="space-y-1 leading-relaxed">
              <div className="font-bold">
                {errorState.code === 'SUBSCRIPTION_EXPIRED'
                  ? 'ISP Subscription Expired'
                  : errorState.code === 'ACCOUNT_DISABLED'
                  ? 'Account Disabled by ISP Admin'
                  : 'Sign-In Failed'}
              </div>
              <div>{errorState.message}</div>
              {errorState.code === 'SUBSCRIPTION_EXPIRED' && (
                <div className="flex items-center gap-1.5 pt-1 text-[11px] font-mono opacity-90">
                  <Phone className="w-3 h-3 shrink-0" />
                  <span>
                    Platform Support:{' '}
                    {errorState.lockedTenant?.helpline_phone ||
                      tenant.helpline_phone ||
                      '+92 51 111-968-846'}
                  </span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Single-Step Multi-Tenant Login Form */}
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <label
                htmlFor="saas-login-username"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-300 font-mono"
              >
                Login ID / Username
              </label>
              {detectedWorkspaceSlug && (
                <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded-md bg-cyan-50 dark:bg-cyan-950/80 text-cyan-700 dark:text-cyan-300 border border-cyan-200 dark:border-cyan-800/70">
                  ISP: {detectedWorkspaceSlug}
                </span>
              )}
              {!detectedWorkspaceSlug && isSuperAdminHint && (
                <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/70 inline-flex items-center gap-1">
                  <Crown className="w-2.5 h-2.5" /> Platform Admin
                </span>
              )}
            </div>
            <div className="relative">
              <User className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3 top-3 pointer-events-none" />
              <input
                id="saas-login-username"
                type="text"
                required
                autoComplete="username"
                autoFocus
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  if (errorState) setErrorState(null);
                }}
                placeholder="e.g. ahsan@youth-net or superadmin"
                className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl pl-9 pr-3 py-2.5 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500/40 font-mono transition shadow-sm"
              />
            </div>
            <p className="mt-1.5 text-[11px] text-slate-500 dark:text-slate-400">
              Use your assigned ID (<span className="font-mono text-cyan-700 dark:text-cyan-400">username@company-code</span>)
            </p>
          </div>

          <div>
            <label
              htmlFor="saas-login-password"
              className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5 font-mono"
            >
              Password
            </label>
            <div className="relative">
              <Lock className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3 top-3 pointer-events-none" />
              <input
                id="saas-login-password"
                type={showPassword ? 'text' : 'password'}
                required
                autoComplete="current-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (errorState) setErrorState(null);
                }}
                placeholder="Enter your password"
                className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl pl-9 pr-10 py-2.5 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500/40 font-mono transition shadow-sm"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-2.5 top-2 p-1 rounded-lg text-slate-400 hover:text-cyan-600 dark:hover:text-cyan-400 transition cursor-pointer"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between text-xs font-sans">
            <label className="flex items-center gap-2 cursor-pointer text-slate-600 dark:text-slate-400 select-none">
              <input
                type="checkbox"
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
                className="rounded bg-slate-100 dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-cyan-600 focus:ring-0 focus:ring-offset-0"
              />
              <span>Remember session on this device</span>
            </label>
          </div>

          <button
            type="submit"
            disabled={isLoading}
            className="w-full bg-gradient-to-r from-cyan-600 to-indigo-600 hover:from-cyan-500 hover:to-indigo-500 disabled:opacity-50 text-white font-bold py-2.5 rounded-xl text-xs flex items-center justify-center gap-2 shadow-lg shadow-cyan-600/20 transition cursor-pointer"
          >
            {isLoading ? (
              <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              <>
                <span>Sign In to Workspace</span>
                <ArrowRight className="w-4 h-4" />
              </>
            )}
          </button>
        </form>

        {/* Super Admin / Master Owner Quick Access Helper */}
        <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
              <Crown className="w-3.5 h-3.5 text-indigo-500 dark:text-indigo-400" />
              <span>Platform Master Owner?</span>
            </span>
            <button
              type="button"
              onClick={handleQuickFillSuperAdmin}
              className="text-indigo-600 dark:text-indigo-400 hover:text-indigo-500 dark:hover:text-indigo-300 font-semibold font-mono cursor-pointer transition"
            >
              Use Super Admin ID
            </button>
          </div>

          <div className="text-center text-[10px] text-slate-500 font-mono flex items-center justify-center gap-2">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            <span>Isolated Multi-Tenant Workspace &bull; Scrypt + Signed JWT</span>
          </div>
        </div>
      </div>
    </div>
  );
};

export const LoginScreen = LoginPage;
