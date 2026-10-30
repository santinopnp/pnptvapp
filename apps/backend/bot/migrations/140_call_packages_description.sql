ALTER TABLE call_packages
  ADD COLUMN IF NOT EXISTS description TEXT;

COMMENT ON COLUMN call_packages.description IS 'Optional creator-written description shown on hover/tap in booking UI';
