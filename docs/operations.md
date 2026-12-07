# Operations

## Provision the Worker environments

Use separate staging and production PostgreSQL databases and short-scope
Cloudflare credentials, within existing authorization. For each database,
create environment-specific passwords for `finder_reader`, `finder_intake`,
`finder_publisher` and `finder_moderator`, and use a separate migration owner.
Apply migrations using the owner, then apply `db/roles.sql` as that owner.
Set TLS options for the managed database as directed by its provider.

Create two Hyperdrive configurations per environment, with the read and intake
identities respectively. Disable query caching for both to keep site freshness
and acknowledgements current. Set a distinct Worker secret `FORM_SECRET` of at
least 32 random bytes in each environment. Keep owner, publisher and moderator
credentials outside the Worker. Provide deployment workflow variables
`CLOUDFLARE_ACCOUNT_ID`, `CATALOG_HYPERDRIVE_ID`, `INTAKE_HYPERDRIVE_ID`,
and `SITE_ORIGIN`, and a scoped `CLOUDFLARE_API_TOKEN` environment secret.
The IDs committed in `wrangler.jsonc` are dry-run placeholders.

Require reviewers on the GitHub production environment. Run the release from
reviewed main after applying any compatible migrations to staging and testing
the full flow. Take a restorable backup before applying production migrations.
Release deploys staging first, checks it, and then requests production approval.
Run `node scripts/smoke.mjs` against the public HTTPS origin from a device
independent of the Mac. Exercise report intake in staging against isolated data.

## Monitor and recover

Monitor `/healthz` over HTTPS and alert on failure or `stale: true`. Inspect
Worker request errors in Cloudflare observability. On the Mac, inspect the
private run log for skipped or failed refreshes and query
`research.source_health` for last success and repeated failure. Registration
claims older than seven days lose their confirmed-open status automatically.
Investigate current deadlines first.

For a broken application release, use Cloudflare's version history to roll
back to the last successful compatible version, then rerun smoke checks.
For a bad reviewed import, stop publishing, inspect the research audit, use
organizer evidence to approve corrective versions, then publish and verify.
A failed catalog transaction preserves the previous state.

## Backup and restore

Use database-provider automated backups where available and a periodic
`pg_dump -Fc --no-owner --no-acl` with separately encrypted storage for catalog
and research snapshots. Keep credentials and archives outside the checkout.
Preserve the private state root, including steering, backlog, run log and active
checkpoints. Record the code revision and database migration revision with the
backup. Take backups after reviewed imports and before live migrations.

On a fresh Mac, clone the public source, check out the recorded reviewed
revision, install dependencies with `npm ci`, and restore a backup into empty
scratch databases with `pg_restore --exit-on-error --no-owner --no-acl`.
Recreate login roles and reapply `db/roles.sql` to the serving database. Verify
migration digests, row counts, research lookups, health and sample edition
details against the restored copy before switching configuration. Restore
private state separately and reinstall the schedule using [the Mac guide](scheduler.md).
