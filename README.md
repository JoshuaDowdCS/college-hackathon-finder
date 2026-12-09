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

### IPEDS web search pilot

Finder can search a fixed pilot of 100 IPEDS institutions using [Brave Search](https://api-dashboard.search.brave.com/api-reference/web/search/get).
Set `BRAVE_SEARCH_API_KEY` in the private process environment or local
`.env`, then set `BRAVE_SEARCH_LIVE=1` and a positive
`BRAVE_SEARCH_MONTHLY_BUDGET` amount in USD before running the same refresh.
Persistent search-derived leads also require
`BRAVE_SEARCH_RETENTION_AUTHORIZED=1`. Set that only after obtaining written
authorization from Brave that covers both deriving Finder lead records from
Search Results and persisting those derived fields. The
[current Search API terms](https://api-dashboard.search.brave.com/terms-of-service)
prohibit storing, caching, or creating a database of Search Results beyond
transient storage required to operate the application, and prohibit creating
derivative works of Search Results. Finder's research leads are persistent and
include fields derived from those results, so the key, live switch, and budget
alone do not enable Brave. Without the retention authorization setting, refresh
records the source as unsupported and makes no Brave request or lead write.
Finder reserves $0.005 per query against that UTC-month budget before calling
Brave. Without those settings, regular calendar discovery continues and Finder
makes no Brave request. Keep the key out of
source control, shell arguments, and scheduler logs.

The pilot sends one bounded U.S. web query for each due school and follows at
most one organizer or campus result. The default per-refresh cap is eight
queries. Set `BRAVE_SEARCH_MAX_PER_REFRESH` from 1 to 8 to lower the cap. At
first use, Finder selects 100 eligible schools deterministically across U.S.
regions and two- and four-year institutions. It waits to start if there are
fewer than 100 eligible schools. Progress resumes against the same stored
roster until all 100 succeed. Calendar discovery rotates independently,
including when Brave is disabled, stalled, or out of budget. Completion stops
Brave queries. Failed or interrupted calls cool down
for six hours before another attempt. Concurrent refreshes reserve each
eligible campus attempt before calling Brave. Interrupted or failed calls retain
their budget reservation because the provider may still charge for them. The refresh starts no new Brave
requests after its first 90 seconds.

Search-result titles, descriptions, and URLs are kept as unresolved leads.
Only explicit event dates on a matching campus or organizer page count as
dated evidence. Search snippet dates and publication timestamps do not count
as dates. Undated leads remain in the research archive.

The `webSearch` summary reports queries, page requests and failures, completed
and pending schools, and estimated search cost at $5 per 1,000 Brave queries.
A 100-query pilot is about $0.50 before credits. Check
[Brave pricing](https://brave.com/search/api/#pricing) before enabling billing.

With `--include-leads`, the command still returns the verified catalog in
`events` and adds `discovery.leadCandidates` from automated sources in
`RESEARCH_DATABASE_URL`. It applies the same inclusive date bounds and counts
undated leads separately. The report deduplicates exact source identities
where supported. Catalog and archive truncation are reported separately.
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
