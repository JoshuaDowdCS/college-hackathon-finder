CREATE TABLE research.brave_search_usage (
  month_start date PRIMARY KEY,
  reserved_queries bigint NOT NULL CHECK (reserved_queries > 0)
);
