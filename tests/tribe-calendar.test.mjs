import assert from 'node:assert/strict';
import test from 'node:test';
import { isPublicIPv4, pinnedIPv4Lookup } from '../scripts/adapters/fetch-text.mjs';
import { makeTribeCalendarSource } from '../scripts/adapters/tribe-calendar.mjs';

const config = {
  id: 'tribe-example',
  campusId: '123456',
  campusName: 'Example Community College',
  state: 'CA',
  timeZone: 'America/Los_Angeles',
  origin: 'https://events.example.edu/',
};
const today = new Date('2027-01-11T01:00:00Z');

function event(overrides = {}) {
  return {
    id: 123,
    status: 'publish',
    title: 'Example Hackathon',
    url: 'https://events.example.edu/event/example-hackathon/',
    start_date: '2027-02-01 09:00:00',
    end_date: '2027-02-02 17:00:00',
    ...overrides,
  };
}

test('TEC calendar fetch uses the documented query and retains same-campus events as leads', async () => {
  let requested;
  const source = makeTribeCalendarSource(config, {
    async fetchSource(url) {
      requested = new URL(url);
      return JSON.stringify({ events: [
        event(),
        event({ id: 124, title: 'Hack North Campus', url: 'https://events.example.edu//event/hack-north/' }),
        event({ id: 125, title: 'Applications open for Example Hackathon' }),
        event({ id: 126, url: 'https://elsewhere.example.edu/event/hackathon' }),
        event({ id: 127, start_date: '2028-02-01 09:00:00' }),
        event({ id: 128, title: '[Canceled] Example Hackathon', url: undefined, start_date: undefined }),
      ], total_pages: 1 });
    },
  });
  const result = await source.fetchLeads(today);
  assert.equal(requested.origin, config.origin.slice(0, -1));
  assert.equal(requested.pathname, '/wp-json/tribe/events/v1/events');
  assert.equal(requested.searchParams.get('search'), 'hack');
  assert.equal(requested.searchParams.get('start_date'), '2027-01-10 00:00:00');
  assert.equal(source.campusId, config.campusId);
  assert.equal(result.leads.length, 2);
  assert.equal(result.leads[0].id, 'tribe-example-123');
  assert.equal(result.leads[1].sourceUrl, 'https://events.example.edu//event/hack-north/');
  assert.deepEqual(result.withdrawnIds, ['tribe-example-128']);
  assert.deepEqual(result.leads[0].details, {
    startsOn: '2027-02-01', endsOn: '2027-02-02',
    organizerCandidate: 'https://events.example.edu/event/example-hackathon/',
    eventIdentity: true,
  });
});

test('TEC calendar metadata qualifies hackathon-family events with bounded taxonomy validation', async () => {
  const source = makeTribeCalendarSource(config, {
    async fetchSource() {
      return JSON.stringify({ events: [
        event({ id: 201, title: 'Student Innovation Challenge', categories: [{ name: 'Hackathons', slug: 'hackathons' }] }),
        event({ id: 202, title: 'Build Weekend', tags: [{ name: 'Student project', slug: 'hack-day' }] }),
        event({ id: 203, title: 'Student Innovation Challenge', categories: [{ name: 'Student Life', slug: 'student-life' }], tags: [{ name: 'awards', slug: 'awards' }] }),
        event({ id: 204, title: 'Hackathon information session', tags: [{ name: 'hackathon', slug: 'hackathon' }] }),
        event({ id: 205, title: 'Student Innovation Challenge', tags: Array(33).fill({ name: 'hackathon', slug: 'hackathon' }) }),
        event({ id: 206, title: 'Student Innovation Challenge', categories: [{ name: 'x'.repeat(81), slug: 'hackathon' }] }),
      ], total_pages: 1 });
    },
  });
  const { leads } = await source.fetchLeads(today);
  assert.deepEqual(leads.map(lead => [lead.id, lead.title]), [
    ['tribe-example-201', 'Student Innovation Challenge'],
    ['tribe-example-202', 'Build Weekend'],
  ]);
});

test('TEC calendar rejects untrusted roots, distinguishes 404 tenants and preserves truncation errors', async () => {
  assert.throws(() => makeTribeCalendarSource({ ...config, origin: 'https://example.com/' }), /Invalid input/);
  assert.throws(() => makeTribeCalendarSource({ ...config, origin: 'https://user:pass@events.example.edu/' }), /Invalid input/);
  for (const code of [401, 403, 404, 405]) {
    const unsupported = makeTribeCalendarSource(config, { fetchSource: async () => { throw new Error(`HTTP ${code}`); } });
    assert.deepEqual(await unsupported.fetchLeads(today), { leads: [], unsupported: true });
  }
  for (const code of [429, 503]) {
    const failing = makeTribeCalendarSource(config, { fetchSource: async () => { throw new Error(`HTTP ${code}`); } });
    await assert.rejects(failing.fetchLeads(today), new RegExp(`HTTP ${code}`));
  }
  let calls = 0;
  const truncated = makeTribeCalendarSource(config, { fetchSource: async () => {
    calls += 1;
    return JSON.stringify({ events: [], total_pages: 4 });
  } });
  await assert.rejects(truncated.fetchLeads(today), /three-page limit/);
  assert.equal(calls, 1);

  let pageCall = 0;
  const inconsistent = makeTribeCalendarSource(config, { fetchSource: async () => {
    pageCall += 1;
    return JSON.stringify({ events: [event({ id: pageCall })], total_pages: pageCall === 1 ? 2 : 1 });
  } });
  await assert.rejects(inconsistent.fetchLeads(today), /page count changed/);
  assert.equal(pageCall, 2);
});

test('TEC calendar retrieves and combines later pages within the fixed cap', async () => {
  const requestedPages = [];
  const source = makeTribeCalendarSource(config, {
    async fetchSource(url) {
      const request = new URL(url);
      requestedPages.push(request.searchParams.get('page'));
      return JSON.stringify({
        events: [event({ id: Number(request.searchParams.get('page')), title: `Example Hackathon ${request.searchParams.get('page')}` })],
        total_pages: 2,
      });
    },
  });
  const result = await source.fetchLeads(today);
  assert.deepEqual(requestedPages, ['1', '2']);
  assert.deepEqual(result.leads.map(lead => lead.id), ['tribe-example-1', 'tribe-example-2']);
});

test('TEC calendar accepts an empty result with zero or one page', async () => {
  for (const total_pages of [0, 1]) {
    const source = makeTribeCalendarSource(config, {
      fetchSource: async () => JSON.stringify({ events: [], total_pages }),
    });
    assert.deepEqual(await source.fetchLeads(today), { leads: [], withdrawnIds: [] });
  }
});

test('public calendar egress accepts public addresses and blocks reserved IPv4 ranges', () => {
  assert.equal(isPublicIPv4('8.8.8.8'), true);
  for (const address of ['10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.1.1', '172.31.255.1', '192.168.1.1', '192.0.0.170', '198.51.100.1', '203.0.113.1', '224.0.0.1']) {
    assert.equal(isPublicIPv4(address), false, address);
  }
});

test('pinned IPv4 DNS callback supports both Node resolver result shapes', () => {
  const lookup = pinnedIPv4Lookup('8.8.8.8');
  lookup('events.example.edu', { family: 4 }, (...args) => assert.deepEqual(args, [null, '8.8.8.8', 4]));
  lookup('events.example.edu', { all: true }, (...args) => assert.deepEqual(args, [null, [{ address: '8.8.8.8', family: 4 }]]));
});
