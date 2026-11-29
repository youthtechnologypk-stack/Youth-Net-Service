-- ============================================================================
-- Multi-Tenant Commercial ISP SaaS Platform Migration
-- Creates `tenants` registry & adds `tenant_id` isolation columns + indexes
-- across all operational tables (100% idempotent & backward-compatible).
-- ============================================================================

-- 1. Create Tenants Master Registry
CREATE TABLE IF NOT EXISTS public.tenants (
  id TEXT PRIMARY KEY,
  company_name TEXT NOT NULL,
  owner_name TEXT,
  tagline TEXT DEFAULT 'Carrier-Grade ISP Operations & MikroTik Automation',
  logo_url TEXT,
  helpline_phone TEXT DEFAULT '+92 51 111-968-846',
  plan_name TEXT NOT NULL DEFAULT 'STARTER',
  max_subscribers INTEGER NOT NULL DEFAULT 250,
  monthly_saas_fee NUMERIC NOT NULL DEFAULT 0,
  subscription_status TEXT NOT NULL DEFAULT 'ACTIVE',
  expiry_date TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tenants_status ON public.tenants (subscription_status);
CREATE INDEX IF NOT EXISTS idx_tenants_expiry ON public.tenants (expiry_date);

-- Seed Default Primary Tenant ('youth-net')
INSERT INTO public.tenants (
  id,
  company_name,
  owner_name,
  tagline,
  helpline_phone,
  plan_name,
  max_subscribers,
  monthly_saas_fee,
  subscription_status,
  expiry_date
)
VALUES (
  'youth-net',
  'Youth Net Service',
  'Master Platform Owner',
  'Carrier-Grade ISP Operations & MikroTik Automation',
  '+92 51 111-968-846',
  'ENTERPRISE',
  999999,
  0,
  'ACTIVE',
  NOW() + INTERVAL '10 years'
)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "allow_all_tenants" ON public.tenants;
CREATE POLICY "allow_all_tenants"
  ON public.tenants FOR ALL TO anon, authenticated
  USING (true) WITH CHECK (true);
GRANT ALL ON public.tenants TO anon, authenticated, service_role;

-- 2. Add `tenant_id` column + index safely to every existing ISP operational table
DO $$
DECLARE
  tbl TEXT;
  target_tables TEXT[] := ARRAY[
    'portal_users',
    'invoices',
    'package_tariffs',
    'olt_devices',
    'daily_expenses',
    'isp_expenses',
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
    'network_areas'
  ];
BEGIN
  FOREACH tbl IN ARRAY target_tables LOOP
    IF EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = tbl
    ) THEN
      EXECUTE format(
        'ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT ''youth-net''',
        tbl
      );
      EXECUTE format(
        'CREATE INDEX IF NOT EXISTS %I ON public.%I (tenant_id)',
        'idx_' || tbl || '_tenant_id',
        tbl
      );
    END IF;
  END LOOP;
END $$;

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';
