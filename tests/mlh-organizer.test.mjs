import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchMlh, fetchPreviousMlhSeason, mlhPreviousHtmlUrl, sourceUrl, parseMlh } from '../scripts/adapters/mlh.mjs';
import { fetchMlhSchedule, mlhPreviousScheduleUrl, mlhScheduleUrl, mlhSitemapUrl } from '../scripts/adapters/mlh-schedule.mjs';
import { createMlhOrganizerResolver } from '../scripts/adapters/mlh-organizer.mjs';

const eventMarkup = (event, links = []) => `<html><body><script data-page="app" type="application/json">${JSON.stringify({ props: { event } })}</script>${links.map(url => `<a href="${url}">Organizer</a>`).join('')}</body></html>`;
const rosterMarkup = (events, links = []) => `<html><body><script data-page="app" type="application/json">${JSON.stringify({ props: { upcomingEvents: events } })}</script>${links.map(url => `<a href="${url}">Organizer</a>`).join('')}</body></html>`;
const rosterEvent = (slug, websiteUrl, state = 'CA') => ({ slug, name: `${slug} Hackathon`, startsAt: '2027-03-01T12:00:00Z', websiteUrl,
  venueAddress: { country: 'US', state } });
const schedule = (rows = []) => [
  '# 2027 Season Schedule', '## Upcoming Events', '', '| Event | Dates | Location | Format |', '| --- | --- | --- | --- |', ...rows,
  '## Past Events', '| Event | Dates | Location | Format |', '| --- | --- | --- | --- |',
].join('\n');
const detail = event => `<script data-page="app" type="application/json">${JSON.stringify({ props: { event } })}</script>`;
const sitemap = (...urls) => `<urlset>${urls.map(url => `<url><loc>${url}</loc></url>`).join('')}</urlset>`;

test('MLH upgrades a published HTTP organizer URL only after the HTTPS URL answers', async () => {
  const probes = [];
  const resolver = createMlhOrganizerResolver({ probeOrganizer: async (url, options) => {
    probes.push([url, options.timeoutMs]);
    return { statusCode: 204 };
  } });
  assert.equal(await resolver.resolve({ eventUrl: 'https://www.mlh.com/events/fixture', publishedUrl: 'http://fixturehacks.org/apply' }),
    'https://fixturehacks.org/apply');
  assert.equal(probes.length, 1);
  assert.equal(probes[0][0], 'https://fixturehacks.org/apply');
  assert.ok(probes[0][1] <= 1500);
});

test('MLH organizer probes stay within the per-source count and concurrency caps', async () => {
  let calls = 0;
  let active = 0;
  let peak = 0;
  const resolver = createMlhOrganizerResolver({ probeOrganizer: async () => {
    calls++;
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active--;
    return { statusCode: 200 };
  } });
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) => resolver.resolve({
    eventUrl: 'https://www.mlh.com/events/fixture',
    publishedUrl: `http://organizer-${index}.org/apply`,
  })));
  assert.equal(calls, 8);
  assert.ok(peak <= 4);
  assert.equal(results.filter(Boolean).length, 8);
});

test('MLH accepts one successful same-host HTTPS redirect and rejects unsafe or second-hop redirects', async () => {
  const acceptedProbes = [];
  const accepted = createMlhOrganizerResolver({ probeOrganizer: async url => {
    acceptedProbes.push(url);
    return acceptedProbes.length === 1 ? { statusCode: 302, location: '/events/register' } : { statusCode: 200 };
  } });
  assert.equal(await accepted.resolve({ eventUrl: 'https://www.mlh.com/events/fixture', publishedUrl: 'http://fixturehacks.org/apply' }),
    'https://fixturehacks.org/events/register');
  assert.deepEqual(acceptedProbes, ['https://fixturehacks.org/apply', 'https://fixturehacks.org/events/register']);

  for (const location of ['https://other-fixture.org/event', 'http://fixturehacks.org/event']) {
    let count = 0;
    const rejected = createMlhOrganizerResolver({ probeOrganizer: async () => { count++; return { statusCode: 301, location }; } });
    assert.equal(await rejected.resolve({ eventUrl: 'https://www.mlh.com/events/fixture', publishedUrl: 'http://fixturehacks.org/apply' }), null);
    assert.equal(count, 1);
  }
  let hops = 0;
  const secondHop = createMlhOrganizerResolver({ probeOrganizer: async () => ({ statusCode: ++hops === 1 ? 301 : 302, location: '/again' }) });
  assert.equal(await secondHop.resolve({ eventUrl: 'https://www.mlh.com/events/fixture', publishedUrl: 'http://fixturehacks.org/apply' }), null);
  assert.equal(hops, 2);
});

test('MLH platform links fall back to the shortest path on one site and retain the platform for multiple sites', async () => {
  const resolver = createMlhOrganizerResolver();
  const eventUrl = 'https://www.mlh.com/events/fixture';
  const publishedUrl = 'https://devpost.com/software/fixture';
  assert.equal(await resolver.resolve({
    eventUrl,
    publishedUrl,
    markup: '<a href="https://www.fixturehacks.org/apply/details">Apply</a><a href="https://fixturehacks.org/">Home</a>',
  }), 'https://fixturehacks.org/');
  assert.equal(await resolver.resolve({
    eventUrl,
    publishedUrl,
    markup: '<a href="https://fixturehacks.org/">Home</a><a href="https://sponsor.example.net/">Sponsor</a>',
  }), publishedUrl);
  assert.equal(await resolver.resolve({
    eventUrl,
    publishedUrl,
    markup: '<a href="https://alpha.co.kr/">Alpha</a><a href="https://beta.co.kr/">Beta</a>',
  }), publishedUrl);
  const httpPlatform = createMlhOrganizerResolver({ probeOrganizer: async () => ({ statusCode: 200 }) });
  assert.equal(await httpPlatform.resolve({
    eventUrl,
    publishedUrl: 'http://devpost.com/software/fixture',
    markup: '<a href="https://fixturehacks.org/">Home</a>',
  }), 'https://fixturehacks.org/');
});

test('MLH HTML roster accepts one state code or state name and rejects ambiguous state text', () => {
  const rows = parseMlh(rosterMarkup([
    rosterEvent('state-code', 'https://fixturehacks.org/', 'CA'),
    rosterEvent('state-name', 'https://fixturehacks.org/', 'California'),
    rosterEvent('composite-name-code', 'https://fixturehacks.org/', 'California (CA)'),
    rosterEvent('ambiguous-state', 'https://fixturehacks.org/', 'CA, NY'),
    rosterEvent('ordinary-lowercase', 'https://fixturehacks.org/', 'in'),
    rosterEvent('lowercase-code', 'https://fixturehacks.org/', 'ca'),
  ]));
  assert.deepEqual(rows.map(row => row.state), ['CA', 'CA', 'CA', null, null, null]);
});

test('legacy and prior-season HTML paths resolve organizer candidates from synthetic pages', async () => {
  const probes = [];
  const probeOrganizer = async url => { probes.push(url); return { statusCode: 200 }; };
  const current = await fetchMlh({
    fetchSource: async url => {
      assert.equal(url, sourceUrl);
      return rosterMarkup([rosterEvent('legacy-http', 'http://legacyhacks.org/apply')]);
    },
    probeOrganizer,
  });
  assert.equal(current[0].details.organizerCandidate, 'https://legacyhacks.org/apply');

  const previous = await fetchPreviousMlhSeason({
    now: new Date('2026-12-09T12:00:00Z'),
    // The event-specific detail page, not the season roster, supplies fallback links.
    fetchSource: async url => {
      if (url === mlhPreviousHtmlUrl) return rosterMarkup([rosterEvent('prior-platform', 'https://devpost.com/software/prior')], ['https://decoy-season-link.org/']);
      if (url === 'https://www.mlh.com/events/prior-platform') return eventMarkup({ name: 'Prior Platform' }, [
        'https://priorhacks.org/event', 'https://priorhacks.org/',
      ]);
      throw new Error(`Unexpected synthetic URL: ${url}`);
    },
    probeOrganizer: async () => assert.fail('HTTPS fallback links must not be probed'),
  });
  assert.equal(previous[0].details.organizerCandidate, 'https://priorhacks.org/');
  assert.deepEqual(probes, ['https://legacyhacks.org/apply']);
});

test('HTML platform fallback fetches at most eight event-specific detail pages', async () => {
  const events = Array.from({ length: 10 }, (_, index) => rosterEvent(`prior-${index}`, 'https://devpost.com/software/prior'));
  let detailRequests = 0;
  const rows = await fetchPreviousMlhSeason({
    now: new Date('2026-12-09T12:00:00Z'),
    fetchSource: async url => {
      if (url === mlhPreviousHtmlUrl) return rosterMarkup(events, ['https://decoy-season-link.org/']);
      detailRequests++;
      const slug = url.split('/').pop();
      return eventMarkup({ name: slug }, [`https://${slug}.org/`]);
    },
    probeOrganizer: async () => assert.fail('Direct HTTPS fallback candidates must not be probed'),
  });
  assert.equal(detailRequests, 8);
  assert.equal(rows.length, 10);
  assert.equal(rows[0].details.organizerCandidate, 'https://prior-0.org/');
  assert.equal(rows[8].details.organizerCandidate, 'https://devpost.com/software/prior');
});

test('schedule and sitemap detail paths resolve HTTP organizers through the injected probe', async () => {
  const current = schedule(['| [Schedule Fixture](https://www.mlh.com/events/schedule-fixture.md) | Feb 6, 2027 | Phoenix, AZ | In Person |']);
  const probes = [];
  const { leads } = await fetchMlhSchedule({
    now: new Date('2026-12-09T12:00:00Z'),
    probeOrganizer: async url => { probes.push(url); return { statusCode: 200 }; },
    fetchSource: async url => {
      if (url === mlhScheduleUrl) return current;
      if (url === mlhPreviousScheduleUrl) return schedule();
      if (url === mlhSitemapUrl) return sitemap('https://www.mlh.com/events/sitemap-fixture-2027');
      if (url.endsWith('/schedule-fixture')) return detail({ venueAddress: { country: 'US', state: 'Arizona' }, websiteUrl: 'http://schedulehacks.org/apply' });
      if (url.endsWith('/sitemap-fixture-2027')) return detail({ name: 'Sitemap Fixture', startsAt: '2027-03-01T12:00:00Z',
        venueAddress: { country: 'US', state: 'Arizona' }, websiteUrl: 'http://sitemaphacks.org/apply' });
      throw new Error(`Unexpected fixture URL: ${url}`);
    },
  });
  assert.deepEqual(leads.map(lead => lead.details.organizerCandidate), [
    'https://schedulehacks.org/apply', 'https://sitemaphacks.org/apply',
  ]);
  assert.deepEqual(probes.sort(), ['https://schedulehacks.org/apply', 'https://sitemaphacks.org/apply']);
});
