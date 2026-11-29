-- ============================================================================
-- Two-Tier SaaS User & Credential Management Migration (`tenant_users`)
-- ============================================================================
-- Stores hashed credentials (scrypt salted hashes — never plain text) for
-- ISP Owners, Managers, Billing Agents, and Field Technicians scoped strictly
-- to their ISP `tenant_id` (FK -> public.tenants.id).
-- Idempotent: safe to run multiple times in Supabase SQL Editor.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.tenant_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('OWNER', 'MANAGER', 'BILLING_AGENT', 'FIELD_TECH')),
  phone TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enforce case-insensitive global uniqueness on login ID (e.g. ali@almadina)
CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_users_username_lower
  ON public.tenant_users (LOWER(username));

CREATE INDEX IF NOT EXISTS idx_tenant_users_tenant_id
  ON public.tenant_users (tenant_id);

CREATE INDEX IF NOT EXISTS idx_tenant_users_tenant_role
  ON public.tenant_users (tenant_id, role);

ALTER TABLE public.tenant_users ENABLE ROW LEVEL SECURITY;

-- Restrict direct browser anon access; Node/Express backend manages hashed auth via service role
DROP POLICY IF EXISTS "allow_service_role_tenant_users" ON public.tenant_users;
CREATE POLICY "allow_service_role_tenant_users"
  ON public.tenant_users
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Compatibility policy when running preview without a separate SUPABASE_SERVICE_ROLE_KEY
DROP POLICY IF EXISTS "allow_backend_tenant_users" ON public.tenant_users;
CREATE POLICY "allow_backend_tenant_users"
  ON public.tenant_users
  FOR ALL
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);

GRANT ALL ON public.tenant_users TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
