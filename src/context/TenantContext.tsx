import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { UserAccount } from '../types/auth';
import {
  DEFAULT_TENANT_ID,
  DEFAULT_TENANT_PROFILE,
  TENANT_CHANGED_EVENT,
  TenantRecord,
  TenantSubscriptionCheck,
  evaluateTenantSubscriptionGate,
  fetchTenantById,
  getActiveTenantId,
  getActiveTenantProfile,
  getImpersonatedTenant,
  isSuperAdminUser,
  sanitizeTenantSlug,
  setActiveTenantProfile,
  setImpersonatedTenant,
} from '../lib/tenantContext';

interface TenantContextValue {
  tenant: TenantRecord;
  activeTenantId: string;
  isLoadingTenant: boolean;
  isImpersonating: boolean;
  impersonatedTenant: TenantRecord | null;
  isSuperAdmin: boolean;
  subscriptionGate: TenantSubscriptionCheck;
  refreshTenant: (overrideTenantId?: string) => Promise<TenantRecord>;
  impersonateTenant: (target: TenantRecord) => void;
  exitImpersonation: () => void;
}

const TenantContext = createContext<TenantContextValue>({
  tenant: DEFAULT_TENANT_PROFILE,
  activeTenantId: DEFAULT_TENANT_ID,
  isLoadingTenant: false,
  isImpersonating: false,
  impersonatedTenant: null,
  isSuperAdmin: false,
  subscriptionGate: { isLocked: false, reason: null, message: null, daysRemaining: null },
  refreshTenant: async () => DEFAULT_TENANT_PROFILE,
  impersonateTenant: () => {},
  exitImpersonation: () => {},
});

interface TenantProviderProps {
  currentUser: UserAccount | null;
  children: React.ReactNode;
}

export const TenantProvider: React.FC<TenantProviderProps> = ({ currentUser, children }) => {
  const [tenant, setTenant] = useState<TenantRecord>(() => getActiveTenantProfile());
  const [impersonatedTenant, setImpersonatedTenantState] = useState<TenantRecord | null>(() =>
    getImpersonatedTenant()
  );
  const [isLoadingTenant, setIsLoadingTenant] = useState<boolean>(false);

  const isSuperAdmin = useMemo(() => isSuperAdminUser(currentUser), [currentUser]);

  const activeTenantId = useMemo(() => {
    if (isSuperAdmin && impersonatedTenant?.id) {
      return impersonatedTenant.id;
    }
    return sanitizeTenantSlug(currentUser?.tenant_id) || getActiveTenantId() || DEFAULT_TENANT_ID;
  }, [isSuperAdmin, impersonatedTenant?.id, currentUser?.tenant_id]);

  const refreshTenant = useCallback(
    async (overrideTenantId?: string): Promise<TenantRecord> => {
      const targetId = sanitizeTenantSlug(overrideTenantId) || activeTenantId || DEFAULT_TENANT_ID;
      setIsLoadingTenant(true);
      try {
        const { tenant: loaded } = await fetchTenantById(targetId);
        if (isSuperAdmin && impersonatedTenant && impersonatedTenant.id === loaded.id) {
          setImpersonatedTenant(loaded);
          setImpersonatedTenantState(loaded);
        } else {
          setActiveTenantProfile(loaded);
        }
        setTenant(loaded);
        return loaded;
      } finally {
        setIsLoadingTenant(false);
      }
    },
    [activeTenantId, isSuperAdmin, impersonatedTenant]
  );

  // Resolve URL `?tenant=slug` for white-labeled login page before authentication
  useEffect(() => {
    if (currentUser) return;
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const urlTenant = sanitizeTenantSlug(params.get('tenant'));
    if (urlTenant) {
      void fetchTenantById(urlTenant).then(({ tenant: loaded }) => {
        setActiveTenantProfile(loaded);
        setTenant(loaded);
      });
    }
  }, [currentUser]);

  // Load tenant branding & subscription status whenever logged-in user or impersonation changes
  useEffect(() => {
    if (!currentUser) {
      setImpersonatedTenantState(null);
      return;
    }
    if (!isSuperAdmin && impersonatedTenant) {
      setImpersonatedTenant(null);
      setImpersonatedTenantState(null);
    }

    const targetId =
      isSuperAdmin && impersonatedTenant?.id
        ? impersonatedTenant.id
        : sanitizeTenantSlug(currentUser.tenant_id) || DEFAULT_TENANT_ID;

    let cancelled = false;
    setIsLoadingTenant(true);
    void fetchTenantById(targetId)
      .then(({ tenant: loaded }) => {
        if (cancelled) return;
        setTenant(loaded);
        if (!(isSuperAdmin && impersonatedTenant?.id === loaded.id)) {
          setActiveTenantProfile(loaded);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingTenant(false);
      });

    return () => {
      cancelled = true;
    };
  }, [currentUser?.id, currentUser?.tenant_id, isSuperAdmin, impersonatedTenant?.id]);

  // Listen for cross-tab/cross-module tenant context change events
  useEffect(() => {
    const syncLocal = () => {
      const imp = getImpersonatedTenant();
      setImpersonatedTenantState(imp);
      setTenant(getActiveTenantProfile());
    };
    window.addEventListener(TENANT_CHANGED_EVENT, syncLocal);
    return () => window.removeEventListener(TENANT_CHANGED_EVENT, syncLocal);
  }, []);

  // Sync browser tab title dynamically with white-label ISP company_name
  useEffect(() => {
    if (typeof document !== 'undefined' && tenant?.company_name) {
      document.title = `${tenant.company_name} — ISP Operations & Billing Portal`;
    }
  }, [tenant?.company_name]);

  const impersonateTenant = useCallback(
    (target: TenantRecord) => {
      if (!isSuperAdmin) return;
      setImpersonatedTenant(target);
      setImpersonatedTenantState(target);
      setTenant(target);
    },
    [isSuperAdmin]
  );

  const exitImpersonation = useCallback(() => {
    setImpersonatedTenant(null);
    setImpersonatedTenantState(null);
    const homeTenantId = sanitizeTenantSlug(currentUser?.tenant_id) || DEFAULT_TENANT_ID;
    void fetchTenantById(homeTenantId).then(({ tenant: home }) => {
      setActiveTenantProfile(home);
      setTenant(home);
    });
  }, [currentUser?.tenant_id]);

  const effectiveTenant = isSuperAdmin && impersonatedTenant ? impersonatedTenant : tenant;

  const subscriptionGate = useMemo(
    () => evaluateTenantSubscriptionGate(effectiveTenant, currentUser),
    [effectiveTenant, currentUser]
  );

  const value = useMemo<TenantContextValue>(
    () => ({
      tenant: effectiveTenant,
      activeTenantId,
      isLoadingTenant,
      isImpersonating: Boolean(isSuperAdmin && impersonatedTenant),
      impersonatedTenant: isSuperAdmin ? impersonatedTenant : null,
      isSuperAdmin,
      subscriptionGate,
      refreshTenant,
      impersonateTenant,
      exitImpersonation,
    }),
    [
      effectiveTenant,
      activeTenantId,
      isLoadingTenant,
      isSuperAdmin,
      impersonatedTenant,
      subscriptionGate,
      refreshTenant,
      impersonateTenant,
      exitImpersonation,
    ]
  );

  return <TenantContext.Provider value={value}>{children}</TenantContext.Provider>;
};

export function useTenant(): TenantContextValue {
  return useContext(TenantContext);
}
