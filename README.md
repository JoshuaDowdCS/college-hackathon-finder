# College Hackathon Finder

A searchable directory of hackathons hosted or co-hosted by U.S. colleges and
their student organizations. The public app runs on Cloudflare Workers and reads
published records from PostgreSQL through Hyperdrive. A Mac maintains a separate
research database and validates records before publishing.

## Run locally

Install Node 22, Python 3.9 or later, Docker and PostgreSQL client tools.
Start a fresh local database and load sanitized fixture data.

```sh
npm ci
docker run -d --name hackathon-finder-local-pg -e POSTGRES_PASSWORD=fixture-only \
  -p 127.0.0.1:55442:5432 postgres:17
docker exec hackathon-finder-local-pg createdb -U postgres catalog
docker exec hackathon-finder-local-pg createdb -U postgres research
cp .env.example .env
chmod 600 .env
npm run db:migrate -- catalog
npm run db:migrate -- research
node --env-file=.env scripts/seed.mjs
npm run dev
```

Open [the local directory](http://127.0.0.1:8787). Seed data uses the server clock
to keep example dates current. The local Node server binds to loopback.

## Find upcoming verified hackathons from the Mac

Run this from the primary project checkout. The staging option reads the
existing private staging reader URL from `.private/staging-role-urls.json` and
opens a read-only transaction:

```sh
npm run --silent upcoming -- --staging
npm run --silent upcoming -- --staging pennapps
npm run --silent upcoming -- --staging --from 2027-01-01 --through 2027-04-30
```

The command reuses the directory's published catalog query and status
calculation, and prints upcoming verified editions with dates, campus/location,
current registration status, deadlines, organizer/application URLs and
claim-bearing source links. It does not show unreviewed discovery leads.
By default, events must start today or later. Use `--from` and/or `--through`
to select events by start date with inclusive bounds, including past dates.
`more: true` means the 24-row page is truncated; search by event, campus or city
to narrow it. Without `--staging`, `CATALOG_READ_URL` from `.env` is used.

## Refresh discovery

After importing IPEDS campuses and running the research migrations, run:

```sh
node --env-file=.env scripts/refresh.mjs
npm run --silent upcoming -- --include-leads
```

The refresh reads the MLH directory and schedule, the HackHQ public dataset,
and public campus calendars. It checks documented [Localist](https://developer.localist.com/doc/api),
[Modern Campus](https://involve-support.moderncampus.com/hc/en-us/articles/49080226049549-Events-API-s),
and [The Events Calendar](https://dev.theeventscalendar.com/knowledgebase/introduction-to-the-events-calendar-rest-api/)
endpoints. On each campus it checks up to two pages and three linked public
feeds, including iCalendar, RSS and Atom. It also reads structured event data
from those same pages. Feed publication dates do not qualify as event dates.

Campus probes use a persisted daily cohort of up to 100 IPEDS institutions,
interleaving two- and four-year schools. An interrupted cohort resumes before
rotation. The refresh reports each source separately, exits nonzero on source
failure, and retains successful results and existing leads. An explicit
withdrawal stays in the archive and leaves search.

### Search cost policy

Brave web search remains disabled. Tavily Search is also disabled by default;
it runs only when a user supplies `TAVILY_API_KEY` and explicitly sets
`TAVILY_SEARCH_LIVE=1` and `TAVILY_FREE_PLAN_CONFIRMED=1`. Set the confirmation
only after verifying the key is for a dedicated, no-card free plan with PAYG
disabled. This attestation is required because the local query cap cannot
prevent account charges if the key can access paid usage. Finder also limits
database reservations to at most 1,000 basic queries per UTC month, and
`TAVILY_SEARCH_MONTHLY_LIMIT` can lower that ceiling.
The per-refresh default is eight queries and can be lowered with
`TAVILY_SEARCH_MAX_PER_REFRESH`. The local cap cannot account for requests made
by other services using the same account. No Tavily credentials, live switch,
or free-plan confirmation are included in this project.

With `--include-leads`, the command still returns the verified catalog in
`events` and adds `discovery.leadCandidates` from automated sources in
`RESEARCH_DATABASE_URL`. It applies the same inclusive date bounds and counts
undated leads separately. The report deduplicates exact source identities
where supported. Catalog and archive truncation are reported separately.
Undated campus series appear separately in `discovery.undatedSeries`; they stay
unresolved and are not included in dated lead or upcoming-edition counts.
The research CLI can show unresolved archive records:

```sh
npm run --silent research -- search --type lead --status unresolved
```

## Checks

```sh
npm test
npm run build
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -p 'scheduler_test.py' -v
```

The [CI workflow](.github/workflows/ci.yml) adds a disposable PostgreSQL instance
and tests the end-to-end catalog flow with the production privilege boundaries.
Follow its commands for a local integration run.

## Project guide

- [Architecture, research archive and publishing](docs/architecture.md)
- [Deployment, monitoring, backups and rollback](docs/operations.md)
- [Mac scheduler and quota gate](docs/scheduler.md)
- [Design brief](docs/design-brief.md)
- [Contributing and source adapters](CONTRIBUTING.md)
- [Private security reporting](SECURITY.md)
- [MIT license](LICENSE)
