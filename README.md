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
