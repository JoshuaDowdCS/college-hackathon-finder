-- Fixture identities for a disposable PostgreSQL instance only.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='finder_reader') THEN
    CREATE ROLE finder_reader LOGIN PASSWORD 'fixture-only';
    CREATE ROLE finder_intake LOGIN PASSWORD 'fixture-only';
    CREATE ROLE finder_publisher LOGIN PASSWORD 'fixture-only';
    CREATE ROLE finder_moderator LOGIN PASSWORD 'fixture-only';
  END IF;
END $$;
