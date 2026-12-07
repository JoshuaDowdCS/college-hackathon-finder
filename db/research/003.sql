CREATE TABLE research.intake_cursor (
  singleton boolean PRIMARY KEY CHECK (singleton),
  received_at timestamptz NOT NULL,
  fingerprint text NOT NULL
);
