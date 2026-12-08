CREATE TABLE research.campus_discovery_state (
  id text PRIMARY KEY CHECK (id = 'campus-provider-cohort'),
  campus_ids text[] NOT NULL DEFAULT '{}'::text[] CHECK (cardinality(campus_ids) <= 100),
  started_at timestamptz NOT NULL DEFAULT '1970-01-01T00:00:00Z',
  updated_at timestamptz NOT NULL DEFAULT now()
);
