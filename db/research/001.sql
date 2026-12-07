CREATE SCHEMA research;
CREATE TABLE research.campuses (
  id text PRIMARY KEY,
  name text NOT NULL,
  state char(2) NOT NULL,
  institution_type text NOT NULL,
  dataset_year integer NOT NULL,
  homepage text
);
CREATE TABLE research.records (
  id text PRIMARY KEY,
  record_type text NOT NULL CHECK (record_type IN ('campus-check','source','edition','correction','lead','backlog','checkpoint','decision','run')),
  campus_id text REFERENCES research.campuses,
  event_id text,
  state char(2),
  title text NOT NULL,
  aliases text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  source_url text,
  status text NOT NULL,
  checked_at timestamptz NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  document tsvector GENERATED ALWAYS AS (to_tsvector('english', title || ' ' || aliases || ' ' || notes)) STORED
);
CREATE INDEX records_text ON research.records USING gin(document);
CREATE INDEX records_campus ON research.records (campus_id, checked_at DESC);
CREATE INDEX records_event ON research.records (event_id, checked_at DESC);
CREATE INDEX records_source ON research.records (source_url);
CREATE INDEX records_state_type_status_date ON research.records (state, record_type, status, checked_at DESC);
CREATE TABLE research.reviewed_editions (
  id text PRIMARY KEY,
  edition jsonb NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE research.audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  edition_id text NOT NULL,
  before_value jsonb,
  after_value jsonb NOT NULL,
  reason text NOT NULL,
  source_url text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE research.report_queue (
  fingerprint text PRIMARY KEY,
  received_at timestamptz NOT NULL,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','verified','closed')),
  priority integer NOT NULL,
  resolution text
);
