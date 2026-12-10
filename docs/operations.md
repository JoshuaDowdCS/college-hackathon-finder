# Operations

## Keep operation at $0

The project must remain on no-cost service plans. Keep both Neon databases on
the Free plan and the Worker on Cloudflare Workers Free. Do not upgrade a plan,
enable a paid add-on, use metered credits, permit overages, or set up automatic
top-ups. Recheck the provider's current limits before changing this deployment.

Before releasing, verify in the provider dashboards that both Neon projects
and the Cloudflare Workers account still show Free, with paid add-ons, paid
usage, overages and automatic top-ups disabled and hard-stop behavior
confirmed. The reviewed release workflow requires the
`free_plan_verified=true` dispatch input and fails closed otherwise. Recheck
the plans and hard stops after staging smoke passes and immediately before
approving the protected production environment. Do not approve production if
any plan or hard-stop behavior is uncertain. This workflow input records an
operator attestation; it does not query provider billing APIs. Keep the GitHub
repository public and jobs on standard GitHub-hosted runners. If verification
fails, do not run hosted refreshes or deploy; keep the service stopped until a
no-cost configuration is verified.

Neon's Free plan currently includes 100 CU-hours per project each month and
1 GB of Postgres storage per project. The project must stay within those limits
and any other Free-plan quotas. Cloudflare Workers Free includes 100,000
requests per day; Hyperdrive includes 100,000 database statements per day and
10 configurations per account. Cloudflare's Free Observability allowance is
0.5 GB of ingestion per day. Cloudflare documents requests beyond the Workers
and Hyperdrive caps as failing, with quotas resetting daily; additional Free
Observability ingestion is unavailable. Treat a Neon quota warning or
suspension as a stop condition and wait for the Free quota to reset. Never
upgrade, enable paid usage, or add a larger runner to restore service. CI and
releases must not provision paid services.

References: [Neon Free plan](https://neon.com/blog/neon-free-plan-1-gb-per-project),
[Cloudflare Workers and Hyperdrive pricing](https://developers.cloudflare.com/workers/platform/pricing/),
[Cloudflare Observability pricing](https://developers.cloudflare.com/observability/pricing/),
and [GitHub standard runners for public repositories](https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job).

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

Use only backup features included in the current no-cost plan. Create a periodic
`pg_dump -Fc --no-owner --no-acl` for catalog and research snapshots, and store
it on already available encrypted local storage outside the checkout. Do not
add paid backup, storage, or retention services. Keep credentials and archives
outside the checkout.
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
