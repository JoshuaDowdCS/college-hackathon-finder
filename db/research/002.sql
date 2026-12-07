CREATE TABLE research.source_health (
  id text PRIMARY KEY,
  last_attempt timestamptz NOT NULL,
  last_success timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0,
  error text
);
