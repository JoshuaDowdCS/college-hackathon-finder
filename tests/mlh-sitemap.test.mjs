import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fetchMlhSchedule, mlhPreviousScheduleUrl, mlhScheduleUrl, mlhSitemapUrl, selectMlhSitemapPages } from '../scripts/adapters/mlh-schedule.mjs';

const now = new Date('2026-12-09T12:00:00Z');
const from = '2025-12-09';
const through = '2027-12-09';
const row = (loc, lastmod = null) => `<url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`;
const sitemap = (...rows) => `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${rows.join('')}</urlset>`;
const detail = event => `<script data-page="app" type="application/json">${JSON.stringify({ props: { event } })}</script>`;
const leadId = slug => `mlh-schedule-2027-sitemap-${slug.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 61).replace(/-+$/g, '')}-${createHash('sha256').update(slug).digest('hex').slice(0, 10)}`;
const schedule = year => [
  `# ${year} Season Schedule`, '## Upcoming Events', '',
  '| Event | Dates | Location | Format |', '| --- | --- | --- | --- |',
  '## Past Events', '| Event | Dates | Location | Format |', '| --- | --- | --- | --- |',
].join('\n');

test('MLH sitemap prioritizes in-window slug years over recent lastmod-only pages', () => {
  const pages = selectMlhSitemapPages(sitemap(
    row('https://www.mlh.com/events/recent-only', '2026-12-01'),
    row('https://www.mlh.com/events/old-lastmod-2027.md', '2025-01-01'),
    row('https://events.mlh.io/events/year-qualified-2026'),
    row('https://www.mlh.com/events/recent-year-2024', '2026-12-08'),
    row('https://www.mlh.com/events/markdown-2027.md'),
    row('https://malicious.example/events/other-2027'),
    row('https://www.mlh.com/seasons/2027/events/'),
    row('https://www.mlh.com/events/stale-only', '2026-11-07'),
  ), { from, through, now, limit: 4 });

  assert.deepEqual(pages.map(page => page.slug), ['old-lastmod-2027', 'year-qualified-2026', 'markdown-2027', 'recent-only']);
  assert.equal(pages[2].url, 'https://www.mlh.com/events/markdown-2027');
  assert.equal(pages[0].yearQualified, true);
  assert.equal(pages[3].yearQualified, false);
});

test('MLH sitemap rejects unsafe declarations and malformed documents', () => {
  assert.throws(() => selectMlhSitemapPages('<!DOCTYPE urlset [<!ENTITY x SYSTEM "file:///etc/passwd">]><urlset/>', { from, through, now }), /Invalid MLH sitemap/);
  assert.throws(() => selectMlhSitemapPages('<urlset>', { from, through, now }), /Invalid MLH sitemap/);
  assert.deepEqual(selectMlhSitemapPages(sitemap(
    row('http://www.mlh.com/events/insecure-2027'),
    row('https://www.mlh.com:443/events/port-2027'),
    row('https://www.mlh.com/events/with-query-2027?x=1&amp;y=2'),
    row('https://www.mlh.com/events/%2e%2e-2027'),
  ), { from, through, now }), []);
  assert.deepEqual(selectMlhSitemapPages('<urlset><!-- <url><loc>https://www.mlh.com/events/comment-2027</loc></url> --><url><loc>https://www.mlh.com/events/mismatch-2027</oops></loc></url></urlset>', { from, through, now }), []);
  assert.deepEqual(selectMlhSitemapPages('<urlset><a:url><b:loc>https://www.mlh.com/events/mismatch-2027</c:loc></a:url></urlset>', { from, through, now }), []);
});

test('sitemap lastmod selects a page but never replaces its date or U.S. state evidence', async () => {
  const xml = sitemap(
    row('https://events.mlh.io/events/recent-edited', '2026-12-01'),
    row('https://www.mlh.com/events/2027-slug'),
  );
  const { leads } = await fetchMlhSchedule({ now, fetchSource: async url => {
    if (url === mlhScheduleUrl) return schedule(2027);
    if (url === mlhPreviousScheduleUrl) return schedule(2026);
    if (url === mlhSitemapUrl) return xml;
    if (url.endsWith('/recent-edited')) return detail({ name: 'Recent Edited Hackathon', startsAt: '2027-03-01T12:00:00Z',
      venueAddress: { country: 'US', state: 'California' }, websiteUrl: 'https://organizer.example.edu/' });
    if (url.endsWith('/2027-slug')) return detail({ name: 'No Start Hackathon',
      venueAddress: { country: 'US', state: 'CA' }, websiteUrl: null });
    throw new Error('Unexpected synthetic request');
  } });
  assert.deepEqual(leads.map(({ id, title, state, details }) => [id, title, state, details.startsOn]), [[
    leadId('recent-edited'), 'Recent Edited Hackathon', 'CA', '2027-03-01',
  ]]);
});

test('an unreadable sitemap leaves current season Markdown leads available', async () => {
  const current = [
    '# 2027 Season Schedule', '## Upcoming Events', '', '| Event | Dates | Location | Format |', '| --- | --- | --- | --- |',
    '| [Current Build](https://www.mlh.com/events/current-build.md) | Feb 6, 2027 | Phoenix, AZ | In Person |',
    '## Past Events', '| Event | Dates | Location | Format |', '| --- | --- | --- | --- |',
  ].join('\n');
  const { leads } = await fetchMlhSchedule({ now, fetchSource: async url => {
    if (url === mlhScheduleUrl) return current;
    if (url === mlhPreviousScheduleUrl) return schedule(2026);
    if (url === mlhSitemapUrl) throw new Error('Synthetic sitemap timeout');
    throw new Error('Synthetic detail timeout');
  } });
  assert.deepEqual(leads.map(lead => lead.id), ['mlh-schedule-2027-current-build']);
});

test('MLH sitemap detail fetches stay within the 240 page cap', async () => {
  const rows = Array.from({ length: 241 }, (_, index) => row(`https://www.mlh.com/events/event-${index}-2027`));
  let detailRequests = 0;
  const { leads } = await fetchMlhSchedule({ now, fetchSource: async url => {
    if (url === mlhScheduleUrl) return schedule(2027);
    if (url === mlhPreviousScheduleUrl) return schedule(2026);
    if (url === mlhSitemapUrl) return sitemap(...rows);
    detailRequests++;
    return detail({ name: 'Bounded Fixture Hackathon', startsAt: '2027-03-01T12:00:00Z',
      venueAddress: { country: 'US', state: 'CA' }, websiteUrl: null });
  } });
  assert.equal(detailRequests, 240);
  assert.equal(leads.length, 240);
});

test('known season slugs are excluded before the 240 sitemap detail selection cap', () => {
  const rows = Array.from({ length: 260 }, (_, index) => row(`https://www.mlh.com/events/event-${index}-2027`));
  const pages = selectMlhSitemapPages(sitemap(...rows), {
    from, through, now, excludeSlugs: Array.from({ length: 20 }, (_, index) => `event-${index}-2027`),
  });
  assert.equal(pages.length, 240);
  assert.equal(pages[0].slug, 'event-20-2027');
});

test('sitemap lead IDs remain valid for long slugs and underscore separators', async () => {
  const slugs = [`${'very_long_event-'.repeat(6)}2027`, `${'a'.repeat(60)}_b2027`];
  const { leads } = await fetchMlhSchedule({ now, fetchSource: async url => {
    if (url === mlhScheduleUrl) return schedule(2027);
    if (url === mlhPreviousScheduleUrl) return schedule(2026);
    if (url === mlhSitemapUrl) return sitemap(...slugs.map(slug => row(`https://www.mlh.com/events/${slug}`)));
    return detail({ name: 'Long Slug Fixture', startsAt: '2027-03-01T12:00:00Z',
      venueAddress: { country: 'US', state: 'CA' }, websiteUrl: null });
  } });
  assert.equal(leads.length, slugs.length);
  assert.deepEqual(leads.map(lead => lead.id), slugs.map(leadId));
  for (const lead of leads) {
    assert.match(lead.id, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(lead.id.length <= 100);
  }
});
