import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchMlhSchedule, mlhPreviousScheduleUrl, mlhScheduleSourceId, mlhScheduleUrl, mlhSitemapUrl } from '../scripts/adapters/mlh-schedule.mjs';

const origin = 'https://www.mlh.com';
const schedule = (...rows) => [
  '# 2027 Season Schedule', '', '## Upcoming Events', '',
  '| Event | Dates | Location | Format |', '| --- | --- | --- | --- |',
  ...rows,
  '', '## Past Events', '', '| Ignored |',
].join('\n');
const row = (title, slug, dates, location) =>
  `| [${title}](${origin}/events/${slug}.md) | ${dates} | ${location} | In Person |`;
const hostedRow = (title, slug, dates, location) =>
  `| [${title}](https://events.mlh.io/events/${slug}) | ${dates} | ${location} | In Person |`;
const season = (year, upcoming = [], past = []) => [
  `# ${year} Season Schedule`, '', '## Upcoming Events', '',
  '| Event | Dates | Location | Format |', '| --- | --- | --- | --- |', ...upcoming,
  '', '## Past Events', '',
  '| Event | Dates | Location | Format |', '| --- | --- | --- | --- |', ...past,
].join('\n');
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
  assert.deepEqual(requested, [mlhScheduleUrl, mlhPreviousScheduleUrl, `${origin}/events/campus_build`, `${origin}/events/ambiguous`, mlhSitemapUrl]);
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
      row('Calendar Only', 'calendar-only', 'Dec 9, 2027 – Jan 2, 2028', 'Denver, CO'),
      row('One Day', 'one-day', 'Feb 6, 2027', 'Phoenix, AZ'),
      row('Unknown Country', 'unknown-country', 'Feb 7, 2027', 'Example City, Georgia'),
      row('Lowercase Georgia', 'lowercase-georgia', 'Feb 8, 2027', 'Example City, georgia'),
    );
    if (url.endsWith('/one-day')) return detail({
      venueAddress: { country: 'US', state: 'Arizona' }, websiteUrl: 'http://campus-hack.example.edu',
    });
    throw new Error('Temporary network failure');
  };
  const { leads } = await fetchMlhSchedule({ fetchSource });
  assert.deepEqual(leads.map(({ details }) => [details.startsOn, details.endsOn, details.organizerCandidate]), [
    ['2027-12-09', '2028-01-02', undefined],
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
  const untrustedMlhSubdomain = row('Untrusted Subdomain', 'campus', 'Mar 6, 2027', 'Albany, NY')
    .replace(origin, 'https://malicious.events.mlh.io');
  await assert.rejects(fetchMlhSchedule({ fetchSource: async () => schedule(untrustedMlhSubdomain) }), /Invalid MLH event link/);
  const missingMarkdownSuffix = row('Missing Markdown Suffix', 'campus', 'Mar 6, 2027', 'Albany, NY')
    .replace('.md)', ')');
  await assert.rejects(fetchMlhSchedule({ fetchSource: async () => schedule(missingMarkdownSuffix) }), /Invalid MLH event link/);
  assert.deepEqual(await fetchMlhSchedule({
    fetchSource: async () => schedule(row('No U.S. event', 'outside', 'Apr 9, 2027', 'Ottawa, Ontario')),
  }), { leads: [], withdrawnIds: [] });
});

test('MLH schedule accepts the documented events.mlh.io detail URL form', async () => {
  const current = season(2027, [hostedRow('Hosted Build', 'hosted-build', 'Feb 6, 2027', 'Phoenix, AZ')]);
  const { leads } = await fetchMlhSchedule({ now: new Date('2027-01-15T12:00:00Z'), fetchSource: async url => {
    if (url === mlhScheduleUrl) return current;
    if (url === mlhPreviousScheduleUrl) throw new Error('No previous schedule fixture');
    throw new Error('No detail fixture');
  } });
  assert.deepEqual(leads.map(({ id, sourceUrl }) => [id, sourceUrl]), [[
    `${mlhScheduleSourceId}-hosted-build`, 'https://events.mlh.io/events/hosted-build',
  ]]);
});

test('MLH keeps explicit past editions from both schedules inside the rolling window', async () => {
  const now = new Date('2027-01-15T12:00:00Z');
  const current = season(2027,
    [row('Current Build', 'shared-series', 'Feb 6, 2027', 'Phoenix, AZ')],
    [row('Current Past Build', 'current-past', 'Dec 20, 2026', 'Reno, NV')]);
  const previous = season(2026, [], [
    row('Previous Past Build', 'shared-series', 'Aug 1, 2026', 'Boston, MA'),
    row('Outside Window', 'outside-window', 'Jan 1, 2026', 'Denver, CO'),
    row('Invalid Past Date', 'invalid-past', 'Feb 29, 2026', 'Austin, TX'),
  ]);
  const requested = [];
  const { leads } = await fetchMlhSchedule({ now, fetchSource: async url => {
    requested.push(url);
    if (url === mlhScheduleUrl) return current;
    if (url === mlhPreviousScheduleUrl) return previous;
    throw new Error('Synthetic detail timeout');
  } });

  assert.deepEqual(leads.map(({ id, details }) => [id, details.startsOn]), [
    [`${mlhScheduleSourceId}-shared-series`, '2027-02-06'],
    [`${mlhScheduleSourceId}-current-past`, '2026-12-20'],
    [`${mlhScheduleSourceId}-2026-shared-series`, '2026-08-01'],
  ]);
  assert.equal(requested.includes(`${origin}/events/outside-window`), false);
  assert.equal(requested.includes(`${origin}/events/invalid-past`), false);
});

test('an unreadable previous schedule does not fail current season results', async () => {
  const current = season(2027, [row('Current Build', 'current-build', 'Feb 6, 2027', 'Phoenix, AZ')]);
  const { leads } = await fetchMlhSchedule({ now: new Date('2027-01-15T12:00:00Z'), fetchSource: async url => {
    if (url === mlhScheduleUrl) return current;
    if (url === mlhPreviousScheduleUrl) throw new Error('Synthetic missing prior season');
    throw new Error('No detail fixture');
  } });
  assert.deepEqual(leads.map(lead => lead.id), [`${mlhScheduleSourceId}-current-build`]);
});

test('MLH caps organizer detail requests for in-window past rows across both schedules', async () => {
  const now = new Date('2027-01-15T12:00:00Z');
  const currentPast = Array.from({ length: 100 }, (_, index) =>
    row(`Current Past ${index}`, `current-past-${index}`, 'Aug 1, 2026', 'Reno, NV'));
  const previousPast = Array.from({ length: 100 }, (_, index) =>
    row(`Previous Past ${index}`, `previous-past-${index}`, 'Jul 1, 2026', 'Boston, MA'));
  let detailRequests = 0;
  const { leads } = await fetchMlhSchedule({ now, fetchSource: async url => {
    if (url === mlhScheduleUrl) return season(2027, [], currentPast);
    if (url === mlhPreviousScheduleUrl) return season(2026, [], previousPast);
    if (url === mlhSitemapUrl) return '<urlset></urlset>';
    detailRequests++;
    throw new Error('Synthetic detail timeout');
  } });
  assert.equal(detailRequests, 180);
  assert.equal(leads.length, 200);
});
