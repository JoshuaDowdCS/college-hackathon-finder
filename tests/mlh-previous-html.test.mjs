import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchPreviousMlhSeason, mlhPreviousHtmlSourceId, mlhPreviousHtmlUrl } from '../scripts/adapters/mlh.mjs';

function page(events) {
  return `<script data-page="app" type="application/json">${JSON.stringify({ props: { upcomingEvents: events } })}</script>`;
}

function event(slug, startsAt, country = 'US', state = 'CA') {
  return { slug, name: `${slug} Hackathon`, startsAt, websiteUrl: 'https://fixturehacks.org/',
    venueAddress: { country, state } };
}

test('previous-season HTML contributes U.S. events inside the inclusive UTC rolling window', async () => {
  const requested = [];
  const rows = await fetchPreviousMlhSeason({ now: new Date('2026-12-09T23:00:00Z'), fetchSource: async url => {
    requested.push(url);
    return page([
      event('lower-bound', '2025-12-09T00:00:00Z'),
      event('prior-event', '2026-07-02T12:00:00-04:00'),
      event('upper-bound', '2027-12-09T23:59:00Z'),
      event('before-window', '2025-12-08T23:59:00Z'),
      event('after-window', '2027-12-10T00:00:00Z'),
      event('non-us-event', '2026-08-01T00:00:00Z', 'CA', null),
    ]);
  } });

  assert.deepEqual(requested, [mlhPreviousHtmlUrl]);
  assert.deepEqual(rows.map(({ id, details }) => [id, details.startsOn]), [
    [`${mlhPreviousHtmlSourceId}-lower-bound`, '2025-12-09'],
    [`${mlhPreviousHtmlSourceId}-prior-event`, '2026-07-02'],
    [`${mlhPreviousHtmlSourceId}-upper-bound`, '2027-12-09'],
  ]);
  assert.equal(rows[0].sourceUrl, 'https://www.mlh.com/events/lower-bound');
  assert.equal(rows[0].details.organizerCandidate, 'https://fixturehacks.org/');
});

test('previous-season HTML accepts a valid empty season and rejects unreadable payloads', async () => {
  assert.deepEqual(await fetchPreviousMlhSeason({ fetchSource: async () => page([]) }), []);
  await assert.rejects(fetchPreviousMlhSeason({ fetchSource: async () => '<html>unavailable</html>' }), /payload is absent/);
});
