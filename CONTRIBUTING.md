# Contributing

Create a branch in an isolated worktree for each change. Open a focused PR
with the issue, acceptance criteria, test results, and any remaining issues.
Keep catalog fixtures synthetic, then run CI and have an independent Codex
reviewer inspect the exact diff. Record review status and request Codex Security
review when a change touches fetches, parsing, storage, dependencies, secrets,
permissions or scheduling. Keep sensitive security details private. Unattended
work targets branches. Merge only after required checks and reviews pass.

## Add a discovery adapter

Use [the MLH adapter](scripts/adapters/mlh.mjs) as a working example. An adapter
defines its own stable source ID, source URL, pure parser and bounded fetch.
Its output is a list of leads with stable IDs, title, optional U.S. state, short
notes and source-specific details. For example, a new campus adapter would use
the organizer's existing data format to emit fields like these.

```js
{
  id: 'campus-calendar-example-hacks-2027',
  title: 'Example Hacks',
  state: 'CA',
  notes: 'Check the organizer announcement for dates and eligibility.',
  details: { organizerCandidate: 'https://example.org/hacks' }
}
```

1. Save a small sanitized response under `fixtures/`. Cover a valid listing,
   a listing outside scope, and a missing or unexpectedly empty response.
2. Write a pure parser in `scripts/adapters/`. Keep the source's HTML or JSON
   conventions inside the adapter. Use fixed HTTPS source endpoints, bounded
   redirects, downloads, timeouts, and result counts. Treat input as data.
3. Add a test following `tests/model.test.mjs`. Run `npm test` offline.
4. Wire the adapter into the model-free refresh after review. Persist attempts
   and successful timestamps. Fail without clearing existing data. An operator
   can disable a source by removing its refresh entry and leaving its leads
   available for review.
5. Before publishing a lead, an organizer or university page must support any
   verified date, affiliation, status, or deadline claimed by the record.
