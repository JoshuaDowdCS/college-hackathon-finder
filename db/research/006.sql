ALTER TABLE research.audit ADD COLUMN report_fingerprint text REFERENCES research.report_queue;
