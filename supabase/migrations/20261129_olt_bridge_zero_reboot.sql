-- Universal Zero-Reboot OLT Bridge Cloud Receiver & Smart Subscriber Optical Matcher
-- Supports multiple V-SOL / EPON / GPON OLTs per ISP tenant with 6-digit pairing codes.

CREATE TABLE IF NOT EXISTS public.olt_bridges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL UNIQUE REFERENCES public.tenants(id) ON DELETE CASCADE,
  pairing_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'PENDING',
  agent_hostname TEXT,
  agent_version TEXT,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_olt_bridges_tenant_id ON public.olt_bridges (tenant_id);
CREATE INDEX IF NOT EXISTS idx_olt_bridges_pairing_code ON public.olt_bridges (pairing_code);

CREATE TABLE IF NOT EXISTS public.olts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  olt_key TEXT NOT NULL,
  name TEXT NOT NULL,
  ip_address TEXT,
  vendor TEXT DEFAULT 'V-SOL',
  model TEXT DEFAULT 'V1600D',
  reachable BOOLEAN NOT NULL DEFAULT TRUE,
  total_onus INTEGER NOT NULL DEFAULT 0,
  online_onus INTEGER NOT NULL DEFAULT 0,
  offline_onus INTEGER NOT NULL DEFAULT 0,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, olt_key)
);

CREATE INDEX IF NOT EXISTS idx_olts_tenant_id ON public.olts (tenant_id);

CREATE TABLE IF NOT EXISTS public.olt_onus (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  olt_id UUID NOT NULL REFERENCES public.olts(id) ON DELETE CASCADE,
  olt_name TEXT,
  pon_port TEXT NOT NULL,
  onu_id TEXT NOT NULL,
  mac_or_serial TEXT,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'ONLINE',
  rx_power_dbm NUMERIC(6, 2),
  distance_meters INTEGER,
  matched_subscriber_id TEXT,
  matched_username TEXT,
  match_method TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (olt_id, pon_port, onu_id)
);

CREATE INDEX IF NOT EXISTS idx_olt_onus_tenant_id ON public.olt_onus (tenant_id);
CREATE INDEX IF NOT EXISTS idx_olt_onus_olt_id ON public.olt_onus (olt_id);
CREATE INDEX IF NOT EXISTS idx_olt_onus_matched_sub ON public.olt_onus (tenant_id, matched_subscriber_id);

-- Add live ONU optical columns to `portal_users` (and `subscribers` if present)
ALTER TABLE public.portal_users
  ADD COLUMN IF NOT EXISTS onu_rx_power NUMERIC(6, 2),
  ADD COLUMN IF NOT EXISTS onu_status TEXT,
  ADD COLUMN IF NOT EXISTS onu_mac TEXT,
  ADD COLUMN IF NOT EXISTS onu_olt_port TEXT,
  ADD COLUMN IF NOT EXISTS onu_updated_at TIMESTAMPTZ;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'subscribers'
  ) THEN
    EXECUTE '
      ALTER TABLE public.subscribers
        ADD COLUMN IF NOT EXISTS onu_rx_power NUMERIC(6, 2),
        ADD COLUMN IF NOT EXISTS onu_status TEXT,
        ADD COLUMN IF NOT EXISTS onu_mac TEXT,
        ADD COLUMN IF NOT EXISTS onu_olt_port TEXT,
        ADD COLUMN IF NOT EXISTS onu_updated_at TIMESTAMPTZ
    ';
  END IF;
END $$;

ALTER TABLE public.olt_bridges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.olts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.olt_onus ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access olt_bridges" ON public.olt_bridges;
CREATE POLICY "Service role full access olt_bridges"
  ON public.olt_bridges FOR ALL
  USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access olts" ON public.olts;
CREATE POLICY "Service role full access olts"
  ON public.olts FOR ALL
  USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access olt_onus" ON public.olt_onus;
CREATE POLICY "Service role full access olt_onus"
  ON public.olt_onus FOR ALL
  USING (true) WITH CHECK (true);
