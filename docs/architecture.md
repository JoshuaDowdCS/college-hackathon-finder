# Architecture

`src/` contains the Hono Worker, shared validation, PostgreSQL catalog queries
and server-rendered views. `db/catalog/` migrates the serving and intake
database. `db/research/` migrates the separate Mac research database.
`scripts/` contains ordinary-code inputs, migrations, review and publishing.
`ops/` contains the Mac scheduler and Codex quota check.

## Data flow

1. The model-free source refresh saves discovery leads with provenance and source
   health in the research database. Leads stay private until reviewed.
2. A coordinator validates organizer claims and records a review reason and
   supporting URL. `scripts/reviewed.mjs` stores the resulting edition, search
   record, campus check and audit entry in one transaction. Use an immutable
   edition ID, plus a stable event and edition key pair. Retain historical,
   cancelled and postponed editions.
3. `scripts/publish.mjs` reads approved editions and aggregate coverage in a
   consistent snapshot. The strict edition schema rejects extra fields and
   checks public HTTPS links and evidence. A transaction upserts immutable
   identities and commits only if every record succeeds. Identical inputs
   produce zero edition changes. Public reads never depend on the Mac.
4. Worker catalog and report bindings use separate database logins. Intake can
   insert reports. The Mac moderator pulls a bounded batch and acknowledges
   it after the private transaction commits. Failed acknowledgements replay
   through fingerprint deduplication. The local queue creates prioritized
   backlog items and flags repeated corrections for engineering review.

## Research archive

Import the [NCES HD2025 directory](https://nces.ed.gov/ipeds/datacenter/DataFiles.aspx?gotoReportId=7&rtid=7&surveyNumber=-1&year=2025)
directly into the private workspace. The extractor limits coverage to active
institutions in the 50 states and D.C.; IPEDS UNITID is the identifier. A
campus-level check is an initial signal and should record every source searched,
the result, and its date.

```sh
curl -fLsS https://nces.ed.gov/ipeds/complete-data-files/HD2025.zip -o .private/HD2025.zip
python3 scripts/ipeds.py .private/HD2025.zip 2025 > .private/campuses.json
node --env-file=.env scripts/campuses.mjs .private/campuses.json
```

Use the research CLI with `RESEARCH_DATABASE_URL` set in the private
environment. It makes zero model calls. Exact IDs and source URLs are indexed.
The default page has up to ten short results, capped at fifty.

```sh
npm run --silent research -- search -q 'campus alias'
npm run --silent research -- search --campus 110404 --type campus-check
npm run --silent research -- search --type correction -q deadline --limit 5
npm run --silent research -- get edition-hacktech-2027
```

Other filters are `--event`, `--state`, `--source`, `--status`, `--since` and
`--offset`. Archive records have stable IDs, sources and timestamps.
Keep original captures and untrusted report text in ignored private storage.

## Review queue changes and archive notes

The reviewed import accepts a JSON array. Each entry has an `edition`, an
optional IPEDS `campus_id`, a `source_url` included in the edition evidence,
and a human-readable `reason`. To verify a pending report in the same private
transaction, add its `report_fingerprint`. Review the resulting audit before
publishing. To close an unsubstantiated report, run
`node --env-file=.env scripts/close-report.mjs <fingerprint> '<reason>'`.

Use `scripts/archive-note.mjs` for private decision, checkpoint, search and run
notes. Each file is a JSON array of records with stable `id`, `record_type`,
`title`, `notes`, `status`, and ISO `checked_at`. Add `source_url`, `campus_id`,
`event_id`, `state` and `details` when available. Campus checks distinguish
`found`, `nothing-found`, `failed` and `interrupted`. Add search queries and
scope to details so later runs can resume from known evidence.
