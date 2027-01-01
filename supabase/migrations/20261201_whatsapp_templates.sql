-- Persistent WhatsApp Message Templates Table
-- Stores editable billing, receipt, reminder, complaint, and outage broadcast templates
CREATE TABLE IF NOT EXISTS public.whatsapp_templates (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_templates_updated_at
  ON public.whatsapp_templates (updated_at DESC);

ALTER TABLE public.whatsapp_templates ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "allow_read_whatsapp_templates" ON public.whatsapp_templates;
CREATE POLICY "allow_read_whatsapp_templates"
  ON public.whatsapp_templates FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "allow_write_whatsapp_templates" ON public.whatsapp_templates;
CREATE POLICY "allow_write_whatsapp_templates"
  ON public.whatsapp_templates FOR INSERT
  TO anon, authenticated
  WITH CHECK (true);

DROP POLICY IF EXISTS "allow_update_whatsapp_templates" ON public.whatsapp_templates;
CREATE POLICY "allow_update_whatsapp_templates"
  ON public.whatsapp_templates FOR UPDATE
  TO anon, authenticated
  USING (true) WITH CHECK (true);

GRANT ALL ON public.whatsapp_templates TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
