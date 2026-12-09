CREATE TABLE research.livewhale_progress (
  campus_id text PRIMARY KEY,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  progress jsonb NOT NULL,
  reservation_token uuid,
  reserved_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((reservation_token IS NULL) = (reserved_at IS NULL))
);

CREATE TABLE research.livewhale_rate_limit (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  last_started_at timestamptz NOT NULL DEFAULT '1970-01-01T00:00:00Z'
);

INSERT INTO research.livewhale_rate_limit(singleton) VALUES (true)
ON CONFLICT (singleton) DO NOTHING;
