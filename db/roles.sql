-- Create environment-specific login roles before applying this file.
REVOKE ALL ON SCHEMA catalog, intake FROM PUBLIC;
GRANT USAGE ON SCHEMA catalog TO finder_reader, finder_publisher;
GRANT SELECT ON ALL TABLES IN SCHEMA catalog TO finder_reader;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA catalog TO finder_publisher;
GRANT USAGE ON SCHEMA intake TO finder_intake, finder_moderator;
GRANT INSERT ON intake.reports TO finder_intake;
GRANT SELECT ON intake.reports TO finder_moderator;
GRANT UPDATE (mirrored_at) ON intake.reports TO finder_moderator;
