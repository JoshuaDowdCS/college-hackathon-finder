ALTER TABLE research.campus_discovery_state
  ADD COLUMN ordering_version text NOT NULL DEFAULT 'legacy-two-year-first-v1';
