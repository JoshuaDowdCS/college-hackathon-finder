CREATE SCHEMA catalog;
CREATE SCHEMA intake;

CREATE TABLE catalog.editions (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  event_key text NOT NULL,
  edition_key text NOT NULL,
  name text NOT NULL,
  campus text NOT NULL,
  state char(2) NOT NULL,
  city text,
  format text NOT NULL CHECK (format IN ('in-person','online','hybrid','unknown')),
  starts_on date,
  ends_on date CHECK (ends_on >= starts_on),
  event_status text NOT NULL CHECK (event_status IN ('scheduled','cancelled','postponed','lead')),
  registration text NOT NULL CHECK (registration IN ('open','closed','upcoming','unknown')),
  deadline_on date,
  deadline_at timestamptz,
  time_zone text,
  CHECK (deadline_at IS NULL OR time_zone IS NOT NULL),
  verification text NOT NULL CHECK (verification IN ('verified','lead','disputed')),
  verified_at timestamptz NOT NULL,
  registration_checked_at timestamptz,
  eligibility text,
  organizer_url text NOT NULL,
  application_url text,
  sources jsonb NOT NULL CHECK (jsonb_typeof(sources) = 'array' AND jsonb_array_length(sources) > 0),
  aliases text[] NOT NULL DEFAULT '{}',
  search_document tsvector GENERATED ALWAYS AS
    (to_tsvector('english', name || ' ' || campus || ' ' || coalesce(city,'') || ' ' || event_key)) STORED,
  UNIQUE (event_key, edition_key)
);
CREATE INDEX edition_search ON catalog.editions USING gin (search_document);
CREATE INDEX edition_deadline ON catalog.editions (deadline_on, deadline_at);
CREATE INDEX edition_state_date ON catalog.editions (state, starts_on);
CREATE TABLE catalog.coverage (
  dataset_year integer NOT NULL,
  state char(2) NOT NULL,
  institution_type text NOT NULL,
  found integer NOT NULL CHECK (found >= 0),
  nothing_found integer NOT NULL CHECK (nothing_found >= 0),
  failed integer NOT NULL CHECK (failed >= 0),
  never_searched integer NOT NULL CHECK (never_searched >= 0),
  PRIMARY KEY (dataset_year, state, institution_type)
);
CREATE TABLE catalog.publication (
  singleton boolean PRIMARY KEY CHECK (singleton),
  published_at timestamptz NOT NULL
);
CREATE TABLE intake.reports (
  fingerprint text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL CHECK (kind IN ('event','correction')),
  payload jsonb NOT NULL
);
