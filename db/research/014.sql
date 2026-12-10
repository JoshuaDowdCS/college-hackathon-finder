CREATE TABLE research.tavily_search_usage (
  month_start date PRIMARY KEY,
  reserved_queries bigint NOT NULL CHECK (reserved_queries > 0 AND reserved_queries <= 1000)
);

CREATE TABLE research.tavily_search_pilot (
  singleton boolean PRIMARY KEY CHECK (singleton),
  campus_ids text[] NOT NULL CHECK (cardinality(campus_ids) = 100),
  started_at timestamptz NOT NULL,
  completed_at timestamptz CHECK (completed_at IS NULL OR completed_at >= started_at)
);
