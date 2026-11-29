-- Youth Net Service Portal — Authoritative PPPoE Package Tariffs Table
-- Persists all MikroTik PPPoE Profile monthly rates edited in MikroTik Studio or System Settings.

CREATE TABLE IF NOT EXISTS public.package_tariffs (
  profile_name TEXT PRIMARY KEY,
  monthly_rate NUMERIC NOT NULL CHECK (monthly_rate >= 0),
  volume_quota_gb INTEGER,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotent column upgrades in case an older table existed
ALTER TABLE public.package_tariffs
  ADD COLUMN IF NOT EXISTS monthly_rate NUMERIC;

ALTER TABLE public.package_tariffs
  ADD COLUMN IF NOT EXISTS volume_quota_gb INTEGER;

ALTER TABLE public.package_tariffs
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_package_tariffs_updated_at
  ON public.package_tariffs (updated_at DESC);

ALTER TABLE public.package_tariffs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow all read package_tariffs" ON public.package_tariffs;
CREATE POLICY "Allow all read package_tariffs"
  ON public.package_tariffs
  FOR SELECT
  USING (true);

DROP POLICY IF EXISTS "Allow all insert package_tariffs" ON public.package_tariffs;
CREATE POLICY "Allow all insert package_tariffs"
  ON public.package_tariffs
  FOR INSERT
  WITH CHECK (true);

DROP POLICY IF EXISTS "Allow all update package_tariffs" ON public.package_tariffs;
CREATE POLICY "Allow all update package_tariffs"
  ON public.package_tariffs
  FOR UPDATE
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Allow all delete package_tariffs" ON public.package_tariffs;
CREATE POLICY "Allow all delete package_tariffs"
  ON public.package_tariffs
  FOR DELETE
  USING (true);
