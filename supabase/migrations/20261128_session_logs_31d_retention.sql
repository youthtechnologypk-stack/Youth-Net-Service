-- ============================================================================
-- 31-DAY ROLLING RETENTION POLICY FOR CLIENT PPPoE SESSION & CONNECTION LOGS
-- ============================================================================
-- Ensures `subscriber_session_logs` (and any optional legacy `client_session_logs`
-- or `connection_logs` tables if present) stay indexed for fast retention sweeps
-- and provides a reusable PostgreSQL purge function.

CREATE INDEX IF NOT EXISTS idx_subscriber_session_logs_recorded_at
  ON public.subscriber_session_logs (recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_subscriber_session_logs_connected_at
  ON public.subscriber_session_logs (connected_at DESC);

CREATE OR REPLACE FUNCTION public.purge_expired_subscriber_session_logs(
  retention_days INTEGER DEFAULT 31
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  safe_days INTEGER := GREATEST(1, COALESCE(retention_days, 31));
  cutoff_ts TIMESTAMPTZ := NOW() - make_interval(days => safe_days);
  deleted_total INTEGER := 0;
  deleted_step INTEGER := 0;
BEGIN
  IF to_regclass('public.subscriber_session_logs') IS NOT NULL THEN
    DELETE FROM public.subscriber_session_logs
    WHERE COALESCE(recorded_at, disconnected_at, connected_at) < cutoff_ts;
    GET DIAGNOSTICS deleted_step = ROW_COUNT;
    deleted_total := deleted_total + deleted_step;
  END IF;

  IF to_regclass('public.client_session_logs') IS NOT NULL THEN
    EXECUTE format(
      'DELETE FROM public.client_session_logs WHERE created_at < %L',
      cutoff_ts
    );
    GET DIAGNOSTICS deleted_step = ROW_COUNT;
    deleted_total := deleted_total + deleted_step;
  END IF;

  IF to_regclass('public.connection_logs') IS NOT NULL THEN
    EXECUTE format(
      'DELETE FROM public.connection_logs WHERE created_at < %L',
      cutoff_ts
    );
    GET DIAGNOSTICS deleted_step = ROW_COUNT;
    deleted_total := deleted_total + deleted_step;
  END IF;

  RETURN deleted_total;
END;
$$;
