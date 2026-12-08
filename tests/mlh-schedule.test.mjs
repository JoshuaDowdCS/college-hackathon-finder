import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchMlhSchedule, mlhScheduleSourceId, mlhScheduleUrl } from '../scripts/adapters/mlh-schedule.mjs';

const origin = 'https://www.mlh.com';
const schedule = (...rows) => [
  '# 2027 Season Schedule', '', '## Upcoming Events', '',
  '| Event | Dates | Location | Format |', '| --- | --- | --- | --- |',
  ...rows,
  '', '## Past Events', '', '| Ignored |',
].join('\n');
const row = (title, slug, dates, location) =>
  `| [${title}](${origin}/events/${slug}.md) | ${dates} | ${location} | In Person |`;
const detail = event =>
  `<script data-page="app" type="application/json">${JSON.stringify({ props: { event } })}</script>`;

test('MLH schedule adds previously unseen U.S. leads with explicit dates and organizer links', async () => {
  const markup = schedule(
    row('Legacy listing', 'legacy', 'Mar 6 – 7, 2027', 'Riverside, CA'),
    row('Campus\\_Innovation \\| Build', 'campus_build', 'Jan 31 – Feb 2, 2027', 'Placerville, California'),
    row('Northern Build', 'northern', 'Feb 6 – 7, 2027', 'Toronto, Ontario'),
    row('Different country', 'ambiguous', 'Mar 16, 2027', 'Example City, Georgia'),
    row('Invalid dates', 'invalid-dates', 'Feb 29, 2027', 'Sacramento, CA'),
  );
  const requested = [];
  const fetchSource = async url => {
    requested.push(url);
    if (url === mlhScheduleUrl) return markup;
    if (url.endsWith('/campus_build')) return detail({
      venueAddress: { country: 'US', state: 'California' },
      websiteUrl: 'https://campus-hack.example.edu/apply',
    });
    if (url.endsWith('/ambiguous')) return detail({
      venueAddress: { country: 'GE', state: null },
      websiteUrl: 'https://campus-hack.example.edu',
    });
    throw new Error('Unexpected request');
  };

  const { leads, withdrawnIds } = await fetchMlhSchedule({ existingLeads: [{ id: 'mlh-2027-legacy' }], fetchSource });
  assert.deepEqual(withdrawnIds, [`${mlhScheduleSourceId}-legacy`, `${mlhScheduleSourceId}-ambiguous`]);
  assert.deepEqual(requested, [mlhScheduleUrl, `${origin}/events/campus_build`, `${origin}/events/ambiguous`]);
  assert.equal(leads.length, 1);
  assert.equal(leads[0].title, 'Campus_Innovation | Build');
  assert.equal(leads[0].id, `${mlhScheduleSourceId}-campus_build`);
  assert.equal(leads[0].sourceUrl, `${origin}/events/campus_build`);
  assert.equal(leads[0].state, 'CA');
  assert.deepEqual(leads[0].details, {
    startsOn: '2027-01-31', endsOn: '2027-02-02', location: 'Placerville, California',
    format: 'In Person', organizerCandidate: 'https://campus-hack.example.edu/apply',
  });
});

test('MLH schedule retains date-only evidence when a detail page fails or has no safe organizer link', async () => {
  const fetchSource = async url => {
    if (url === mlhScheduleUrl) return schedule(
      row('Calendar Only', 'calendar-only', 'Dec 31, 2027 – Jan 2, 2028', 'Denver, CO'),
      row('One Day', 'one-day', 'Feb 6, 2027', 'Phoenix, AZ'),
      row('Unknown Country', 'unknown-country', 'Feb 7, 2027', 'Example City, Georgia'),
    );
    if (url.endsWith('/one-day')) return detail({
      venueAddress: { country: 'US', state: 'Arizona' }, websiteUrl: 'http://campus-hack.example.edu',
    });
    throw new Error('Temporary network failure');
  };
  const { leads } = await fetchMlhSchedule({ fetchSource });
  assert.deepEqual(leads.map(({ details }) => [details.startsOn, details.endsOn, details.organizerCandidate]), [
    ['2027-12-31', '2028-01-02', undefined],
    ['2027-02-06', '2027-02-06', null],
  ]);
});

test('MLH schedule infers the prior year when a cross-year range states only the end year', async () => {
  const { leads } = await fetchMlhSchedule({ fetchSource: async url => {
    if (url === mlhScheduleUrl) return schedule(
      row('New Year Build', 'new-year-build', 'Dec 31 – Jan 2, 2027', 'Boston, MA'),
    );
    throw new Error('No detail fixture');
  } });
  assert.deepEqual(leads.map(({ details }) => [details.startsOn, details.endsOn]), [
    ['2026-12-31', '2027-01-02'],
  ]);
});

test('MLH schedule rejects broken rosters and untrusted detail URLs', async () => {
  await assert.rejects(fetchMlhSchedule({ fetchSource: async () => '<html>Error</html>' }), /Unexpected MLH Markdown schedule/);
  const external = row('Untrusted Link', 'campus', 'Mar 6, 2027', 'Albany, NY').replace(origin, 'https://malicious.example.edu');
  await assert.rejects(fetchMlhSchedule({ fetchSource: async () => schedule(external) }), /Invalid MLH event link/);
  assert.deepEqual(await fetchMlhSchedule({
    fetchSource: async () => schedule(row('No U.S. event', 'outside', 'Apr 9, 2027', 'Ottawa, Ontario')),
  }), { leads: [], withdrawnIds: [] });
});
