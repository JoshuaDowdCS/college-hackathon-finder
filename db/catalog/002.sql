ALTER TABLE intake.reports ADD COLUMN mirrored_at timestamptz;
CREATE INDEX reports_unmirrored ON intake.reports(received_at,fingerprint) WHERE mirrored_at IS NULL;
