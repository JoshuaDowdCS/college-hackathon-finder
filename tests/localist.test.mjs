import assert from 'node:assert/strict';
import test from 'node:test';
import { makeLocalistSource, parseLocalistPage } from '../scripts/adapters/localist.mjs';

const origin = 'https://calendar.fixture.edu';
const source = {
  id: 'campus-fixture',
  origin,
  state: 'CA',
  timeZone: 'America/Los_Angeles',
  calendarDate: new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format,
};
const range = { start: '2027-01-01', end: '2028-01-01' };

function listing(eventFields = {}, instanceFields = {}) {
  return {
    event: {
      id: 51811580689261,
      title: 'Campus Hackathon',
      status: 'live',
      url: 'https://fixturehacks.org/',
      localist_url: `${origin}/event/campus-hackathon`,
      geo: { city: 'Example City', state: 'CA', country: 'US' },
      event_instances: [{
        event_instance: {
          start: '2027-01-03T02:00:00Z',
          end: '2027-01-04T02:00:00Z',
          all_day: false,
          ...instanceFields,
        },
      }],
      ...eventFields,
    },
  };
}

function response(events = [], current = 1, nextPage = null) {
  return JSON.stringify({ events, page: { current, next_page: nextPage } });
}

function responseV22(events = [], current = 1, total = events.length, totalItems) {
  return JSON.stringify({ events, page: { current, size: events.length, total, ...(totalItems === undefined ? {} : { total_items: totalItems }) } });
}

test('Localist retains the calendar event, external organizer and local occurrence dates as a lead', () => {
  const { leads } = parseLocalistPage(response([listing()]), source, range);
  assert.deepEqual(leads.map(({ notes, ...lead }) => lead), [{
    id: 'campus-fixture-51811580689261',
    state: 'CA',
    title: 'Campus Hackathon',
    sourceUrl: `${origin}/event/campus-hackathon`,
    details: {
      startsOn: '2027-01-02',
      endsOn: '2027-01-03',
      location: 'Example City, CA',
      organizerCandidate: 'https://fixturehacks.org/',
      eventIdentity: true,
    },
  }]);
});

test('Localist metadata tags and keywords qualify generic dated events with bounded validation', () => {
  const { leads } = parseLocalistPage(response([
    listing({ id: 41, title: 'Student Innovation Challenge', tags: ['Student Life', 'Hackathon'] }),
    listing({ id: 42, title: 'Campus Build Weekend', keywords: ['engineering', 'hack day'] }),
    listing({ id: 43, title: 'Student Innovation Challenge', tags: ['student life'], keywords: ['awards'] }),
    listing({ id: 44, title: 'Hackathon information session', tags: ['hackathon'] }),
    listing({ id: 45, title: 'Student Innovation Challenge', tags: Array(33).fill('hackathon') }),
    listing({ id: 46, title: 'Student Innovation Challenge', keywords: ['x'.repeat(81)] }),
  ]), source, range);
  assert.deepEqual(leads.map(lead => [lead.id, lead.title]), [
    ['campus-fixture-41', 'Student Innovation Challenge'],
    ['campus-fixture-42', 'Campus Build Weekend'],
  ]);
});

test('Localist description_text qualifies clear event descriptions and rejects incidental/support copy', () => {
  const { leads } = parseLocalistPage(response([
    listing({ id: 61, title: 'Student Innovation Challenge', description_text: 'Join us for a student hackathon where teams build and present projects.' }),
    listing({ id: 62, title: 'Student Innovation Challenge', description_text: 'The newsletter mentions a hackathon hosted by another campus.' }),
    listing({ id: 63, title: 'Student Innovation Challenge', description_text: 'Hackathon information session: learn how to apply.' }),
    listing({ id: 64, title: 'Student Innovation Challenge', description_text: 'Applications open for the annual hackathon competition.' }),
    listing({ id: 65, title: 'Student Innovation Challenge', description_text: `${'x'.repeat(2_048)} Students compete in a hackathon.` }),
    listing({ id: 66, title: 'Campus Hackathon', description_text: 'Workshop and applications information only.' }),
  ]), source, range);
  assert.deepEqual(leads.map(lead => lead.id), ['campus-fixture-61', 'campus-fixture-66']);
});

test('Localist bounded custom-field strings qualify generic events but not unrelated or unsupported values', () => {
  const { leads } = parseLocalistPage(response([
    listing({ id: 51, title: 'Student Innovation Challenge', custom_fields: { program: 'Hackathon' } }),
    listing({ id: 52, title: 'Student Innovation Challenge', custom_fields: { program: 'Career fair' } }),
    listing({ id: 53, title: 'Student Innovation Challenge', custom_fields: {
      nested: { program: 'Hackathon' }, oversized: 'hackathon'.padEnd(81, 'x'),
    } }),
    listing({ id: 55, title: 'Student Innovation Challenge', custom_fields: {
      ...Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`field_${index}`, 'unrelated'])),
      final: 'Hackathon',
    } }),
    listing({ id: 54, title: 'Hackathon information session', custom_fields: { program: 'Hackathon' } }),
  ]), source, range);
  assert.deepEqual(leads.map(lead => [lead.id, lead.title]), [
    ['campus-fixture-51', 'Student Innovation Challenge'],
  ]);
});

test('Localist preserves date-only and explicit venue dates without inventing an end date', () => {
  const { leads } = parseLocalistPage(response([
    listing({ url: '' }, { start: '2027-01-03T00:00:00Z', end: null, all_day: true }),
    listing({ id: 2, title: 'Mobile Application Hackathon' }, { start: '2027-03-13', end: '2027-03-14', all_day: true }),
    listing({ id: 3, geo: { city: 'Boston', state: 'MA', country: 'US' } }, {
      start: '2027-04-08T00:30:00-04:00', end: '2027-04-09T00:00:00-04:00',
    }),
  ]), source, range);
  assert.deepEqual(leads.map(({ state, details }) => [state, details.startsOn, details.endsOn]), [
    ['CA', '2027-01-03', null],
    ['CA', '2027-03-13', '2027-03-14'],
    ['MA', '2027-04-08', '2027-04-09'],
  ]);
  assert.equal(leads[0].details.organizerCandidate, `${origin}/event/campus-hackathon`);
});

test('Localist picks the earliest valid in-window occurrence and keeps only its bounds', () => {
  const { leads } = parseLocalistPage(response([
    listing({ event_instances: [
      { event_instance: { start: 'unknown', end: null } },
      { event_instance: { start: '2027-01-06', end: '2027-01-07' } },
      { event_instance: { start: '2027-01-03T19:00:00-08:00', end: '2027-01-04T00:00:00-08:00' } },
      { event_instance: { start: '2027-01-03T16:00:00-08:00', end: null } },
    ] }),
    listing({ id: 2, event_instances: [
      { event_instance: { start: '2027-01-01T03:00:00Z', end: '2027-01-02' } },
      { event_instance: { start: range.end, end: range.end } },
      { event_instance: { start: range.start, end: '2027-01-02' } },
    ] }),
  ]), source, range);
  assert.deepEqual(leads.map(({ details }) => [details.startsOn, details.endsOn]), [
    ['2027-01-03', null],
    ['2027-01-01', '2027-01-02'],
  ]);
});

test('Localist distinguishes a valid empty page from a broken response and ignores entries outside scope', () => {
  const empty = parseLocalistPage(response(), source, range);
  assert.deepEqual(empty.leads, []);
  assert.deepEqual(empty.withdrawnIds, []);
  assert.throws(() => parseLocalistPage('{"events":[]}', source, range));
  const { leads } = parseLocalistPage(response([
    listing({ title: 'Hackathon information session' }),
    listing({ title: 'Hackathon applications open' }),
    listing({ title: '[Canceled] Campus Hackathon' }),
    listing({ title: 'General campus awards' }),
    listing({ status: 'cancelled' }),
    listing({ geo: { country: 'CA' } }),
    listing({ localist_url: 'https://elsewhere.edu/event/hackathon' }),
    listing({ localist_url: '' }),
    listing({}, { start: '2028-01-01' }),
    { event: { title: 'Hackathon without provider ID' } },
  ]), source, range);
  assert.deepEqual(leads, []);
});

test('Localist searches the documented endpoint, follows pagination and deduplicates scheduled events', async t => {
  const pages = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const request = new URL(value);
    const page = Number(request.searchParams.get('page'));
    pages.push(page);
    assert.equal(request.origin, origin);
    assert.equal(request.pathname, '/api/2/events/search');
    assert.equal(request.searchParams.get('search'), 'hackathon');
    assert.equal(request.searchParams.get('start'), '2027-01-02');
    assert.equal(request.searchParams.get('end'), '2028-01-02');
    assert.equal(request.searchParams.get('distinct'), 'true');
    assert.equal(request.searchParams.get('all_custom_fields'), 'true');
    if (request.searchParams.get('start') === '2026-01-02') return new Response(response([]));
    return new Response(response([listing()], page, page === 1 ? 2 : null));
  });
  const adapter = makeLocalistSource(source, { terms: ['hackathon'] });
  assert.equal(adapter.allowEmpty, true);
  const { leads, withdrawnIds } = await adapter.fetchLeads(new Date('2027-01-02T12:00:00Z'));
  assert.equal(leads.length, 1);
  assert.deepEqual(withdrawnIds, []);
  assert.deepEqual(pages, [1, 2, 1]);
});

test('Localist uses a spare page to find prior-year leads when the coming year has none', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const request = new URL(value);
    requests.push(request);
    if (request.searchParams.get('start') === '2026-01-02') {
      return new Response(response([listing({}, { start: '2026-04-05', end: null, all_day: true })]));
    }
    return new Response(response([]));
  });
  const { leads } = await makeLocalistSource(source, { terms: ['hackathon'] })
    .fetchLeads(new Date('2027-01-02T12:00:00Z'));
  assert.deepEqual(requests.map(request => [request.searchParams.get('start'), request.searchParams.get('end')]), [
    ['2027-01-02', '2028-01-02'], ['2026-01-02', '2027-01-02'],
  ]);
  assert.deepEqual(leads.map(lead => [lead.id, lead.details.startsOn]), [['campus-fixture-51811580689261', '2026-04-05']]);
});

test('Localist uses one optional extra page for prior-year leads after coming-year leads', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const request = new URL(value);
    requests.push(request);
    if (request.searchParams.get('start') === '2026-01-02') {
      return new Response(response([listing({ id: 72 }, { start: '2026-04-05', end: null, all_day: true })]));
    }
    return new Response(response([listing({ id: 71 })]));
  });
  const { leads } = await makeLocalistSource(source, { terms: ['hackathon'] })
    .fetchLeads(new Date('2027-01-02T12:00:00Z'));
  assert.equal(requests.length, 2);
  assert.deepEqual(leads.map(lead => [lead.id, lead.details.startsOn]), [
    ['campus-fixture-71', '2027-01-02'], ['campus-fixture-72', '2026-04-05'],
  ]);
});

test('Localist keeps coming-year leads when the optional prior-year page fails', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const request = new URL(value);
    requests.push(request);
    if (request.searchParams.get('start') === '2026-01-02') throw new Error('HTTP 503');
    return new Response(response([listing({ id: 73 })]));
  });
  const { leads } = await makeLocalistSource(source, { terms: ['hackathon'] })
    .fetchLeads(new Date('2027-01-02T12:00:00Z'));
  assert.equal(requests.length, 3);
  assert.deepEqual(leads.map(lead => lead.id), ['campus-fixture-73']);
});

test('Localist retries one transient 5xx once for a fixed source', async () => {
  const requests = [];
  const adapter = makeLocalistSource(source, {
    terms: ['hackathon'],
    async fetchSource(url) {
      requests.push(url);
      if (requests.length === 1) throw new Error('HTTP 503');
      return response([listing({ id: 74 })]);
    },
  });
  const { leads } = await adapter.fetchLeads(new Date('2027-01-02T12:00:00Z'));
  assert.equal(requests.length, 3);
  assert.equal(requests[0], requests[1]);
  assert.deepEqual(leads.map(lead => lead.id), ['campus-fixture-74']);
});

test('Localist fails after one retry and does not retry other statuses or speculative sources', async () => {
  let attempts = 0;
  const failing = makeLocalistSource(source, {
    terms: ['hackathon'],
    async fetchSource() { attempts += 1; throw new Error('HTTP 503'); },
  });
  await assert.rejects(failing.fetchLeads(new Date('2027-01-02T12:00:00Z')), /HTTP 503/);
  assert.equal(attempts, 2);

  attempts = 0;
  const rejected = makeLocalistSource(source, {
    terms: ['hackathon'],
    async fetchSource() { attempts += 1; throw new Error('HTTP 429'); },
  });
  await assert.rejects(rejected.fetchLeads(new Date('2027-01-02T12:00:00Z')), /HTTP 429/);
  assert.equal(attempts, 1);

  attempts = 0;
  const speculative = makeLocalistSource({ ...source, id: 'localist-auto-100001-root' }, {
    terms: ['hackathon'], speculative: true,
    async fetchSource() { attempts += 1; throw new Error('HTTP 503'); },
  });
  await assert.rejects(speculative.fetchLeads(new Date('2027-01-02T12:00:00Z')), /HTTP 503/);
  assert.equal(attempts, 1);
});

test('Localist counts a retry against the shared three-request cap', async () => {
  let attempts = 0;
  const adapter = makeLocalistSource(source, {
    terms: ['hackathon'],
    async fetchSource() {
      attempts += 1;
      if (attempts === 1) throw new Error('HTTP 503');
      if (attempts === 2) return response([], 1, 2);
      return response([], 2, 3);
    },
  });
  await assert.rejects(adapter.fetchLeads(new Date('2027-01-02T12:00:00Z')), /page limit/i);
  assert.equal(attempts, 3);
});

test('Localist clamps leap-day anniversaries for the UTC calendar-year intervals', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const request = new URL(value);
    requests.push(request);
    return new Response(response([]));
  });
  await makeLocalistSource(source, { terms: ['hackathon'] }).fetchLeads(new Date('2028-02-29T12:00:00Z'));
  assert.deepEqual(requests.map(request => [request.searchParams.get('start'), request.searchParams.get('end')]), [
    ['2028-02-29', '2029-02-28'], ['2027-02-28', '2028-02-29'],
  ]);
});

test('Localist retains the inclusive previous-year leap anniversary date', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const request = new URL(value);
    requests.push(request);
    if (request.searchParams.get('start') === '2027-02-28') {
      return new Response(response([listing({}, { start: '2027-02-28', end: null, all_day: true })]));
    }
    return new Response(response([]));
  });
  const { leads } = await makeLocalistSource(source, { terms: ['hackathon'] })
    .fetchLeads(new Date('2028-02-29T12:00:00Z'));
  assert.deepEqual(requests.map(request => [request.searchParams.get('start'), request.searchParams.get('end')]), [
    ['2028-02-29', '2029-02-28'], ['2027-02-28', '2028-02-29'],
  ]);
  assert.deepEqual(leads.map(lead => lead.details.startsOn), ['2027-02-28']);
});

test('Localist anchors query windows on UTC today across a campus date boundary', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const request = new URL(value);
    requests.push(request);
    return new Response(response([]));
  });
  await makeLocalistSource(source, { terms: ['hackathon'] }).fetchLeads(new Date('2027-01-01T01:00:00Z'));
  assert.deepEqual(requests.map(request => [request.searchParams.get('start'), request.searchParams.get('end')]), [
    ['2027-01-01', '2028-01-01'], ['2026-01-01', '2027-01-01'],
  ]);
});

test('Localist searches a narrow term vocabulary within one shared three-page cap', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const request = new URL(value);
    const term = request.searchParams.get('search');
    const page = Number(request.searchParams.get('page'));
    requests.push([term, request.searchParams.get('start'), page]);
    const rows = term === 'hackathon'
      ? [listing({ id: 11 })]
      : term === 'hackfest'
        ? [listing({ id: 11 }), listing({ id: 12, title: 'Build Hackfest' })]
        : [listing({ id: 13, status: 'canceled', title: 'Campus Hackday', event_instances: [] })];
    return new Response(response(rows, page, term === 'hackathon' ? page + 1 : null));
  });

  await assert.rejects(
    makeLocalistSource(source).fetchLeads(new Date('2027-01-02T12:00:00Z')),
    /Localist page limit exceeded/,
  );
  assert.deepEqual(requests, [
    ['hackathon', '2027-01-02', 1], ['hackathon', '2027-01-02', 2], ['hackathon', '2027-01-02', 3],
  ]);
  assert.equal(requests.length, 3);
});

test('Localist completes a three-page primary query before using lower-priority terms', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const request = new URL(value);
    const term = request.searchParams.get('search');
    const page = Number(request.searchParams.get('page'));
    requests.push([term, request.searchParams.get('start'), page]);
    return new Response(response([listing({ id: 20 + page })], page, page < 3 ? page + 1 : null));
  });
  const { leads } = await makeLocalistSource(source, { terms: ['hackathon'] })
    .fetchLeads(new Date('2027-01-02T12:00:00Z'));
  assert.deepEqual(requests, [
    ['hackathon', '2027-01-02', 1], ['hackathon', '2027-01-02', 2], ['hackathon', '2027-01-02', 3],
  ]);
  assert.deepEqual(leads.map(lead => lead.id), [
    'campus-fixture-21', 'campus-fixture-22', 'campus-fixture-23',
  ]);
});

test('Localist retains complete primary results when an optional term exceeds leftover pages', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const request = new URL(value);
    const term = request.searchParams.get('search');
    const page = Number(request.searchParams.get('page'));
    requests.push([term, request.searchParams.get('start'), page]);
    if (term === 'hackathon') return new Response(response([listing({ id: 31 })]));
    return new Response(response([
      listing({ id: 32, title: 'Build Hackfest' }),
      listing({ id: 33, status: 'canceled', event_instances: [] }),
    ], page, page + 1));
  });
  const { leads, withdrawnIds } = await makeLocalistSource(source).fetchLeads(new Date('2027-01-02T12:00:00Z'));
  assert.deepEqual(requests, [
    ['hackathon', '2027-01-02', 1], ['hackathon', '2026-01-02', 1], ['hackfest', '2027-01-02', 1],
  ]);
  assert.deepEqual(leads.map(lead => lead.id), ['campus-fixture-31']);
  assert.deepEqual(withdrawnIds, []);
});

test('Localist merges all queried terms, deduplicates events, and lets cancellations win', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const request = new URL(value);
    const term = request.searchParams.get('search');
    const start = request.searchParams.get('start');
    requests.push([term, start, Number(request.searchParams.get('page'))]);
    const rows = term === 'hackathon' && start === '2026-01-02'
      ? [listing({ id: 11, status: 'canceled' })]
      : term === 'hackathon'
        ? [listing({ id: 11 })]
      : term === 'hackfest'
        ? [listing({ id: 11 }), listing({ id: 12, title: 'Build Hackfest' })]
        : [listing({ id: 11, status: 'canceled' }), listing({ id: 13, title: 'Campus Hackday' })];
    return new Response(response(rows));
  });

  const { leads, withdrawnIds } = await makeLocalistSource(source).fetchLeads(new Date('2027-01-02T12:00:00Z'));
  assert.deepEqual(requests, [
    ['hackathon', '2027-01-02', 1], ['hackathon', '2026-01-02', 1], ['hackfest', '2027-01-02', 1],
  ]);
  assert.deepEqual(leads.map(lead => lead.id), ['campus-fixture-12']);
  assert.deepEqual(withdrawnIds, ['campus-fixture-11']);
});

test('Localist follows the documented 2.2 size and total pagination metadata', async t => {
  const pages = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const page = Number(new URL(value).searchParams.get('page'));
    pages.push(page);
    return new Response(responseV22([listing({ id: page })], page, 2));
  });
  const { leads } = await makeLocalistSource(source, { terms: ['hackathon'] }).fetchLeads(new Date('2027-01-02T12:00:00Z'));
  assert.deepEqual(pages, [1, 2, 1]);
  assert.equal(leads.length, 2);
});

test('Localist allows an empty zero-page result but rejects events reported on zero pages', () => {
  assert.equal(parseLocalistPage(responseV22([], 1, 0), source, range).eventCount, 0);
  assert.throws(
    () => parseLocalistPage(responseV22([listing()], 1, 0), source, range),
    /Inconsistent Localist pagination total/,
  );
});

test('Localist rejects a page number greater than its documented total', async t => {
  t.mock.method(globalThis, 'fetch', async value => {
    const page = Number(new URL(value).searchParams.get('page'));
    return new Response(page === 1
      ? response([listing({ id: 91 })], 1, 2)
      : responseV22([listing({ id: 92 })], 2, 1));
  });
  await assert.rejects(
    makeLocalistSource(source, { terms: ['hackathon'] }).fetchLeads(new Date('2027-01-02T12:00:00Z')),
    /Inconsistent Localist pagination total/,
  );
});

test('Localist treats total_items as event count and total as page count', async t => {
  const pages = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const request = new URL(value);
    const page = Number(request.searchParams.get('page'));
    pages.push([request.searchParams.get('start'), page]);
    if (request.searchParams.get('start') === '2026-01-02') return new Response(response([]));
    return new Response(responseV22(page === 1
      ? [listing({ id: 81 }), listing({ id: 82 })]
      : [listing({ id: 83 })], page, 2, 3));
  });
  const { leads } = await makeLocalistSource(source, { terms: ['hackathon'] })
    .fetchLeads(new Date('2027-01-02T12:00:00Z'));
  assert.deepEqual(pages, [['2027-01-02', 1], ['2027-01-02', 2], ['2026-01-02', 1]]);
  assert.deepEqual(leads.map(lead => lead.id), ['campus-fixture-81', 'campus-fixture-82', 'campus-fixture-83']);
});

test('Localist rejects changing documented totals between pages', async t => {
  t.mock.method(globalThis, 'fetch', async value => {
    const page = Number(new URL(value).searchParams.get('page'));
    return new Response(responseV22([listing({ id: page })], page, page === 1 ? 2 : 3));
  });
  await assert.rejects(
    makeLocalistSource(source, { terms: ['hackathon'] }).fetchLeads(new Date('2027-01-02T12:00:00Z')),
    /Inconsistent Localist pagination total/,
  );
});

test('Localist fails rather than treating an over-cap 2.2 response as complete', async t => {
  t.mock.method(globalThis, 'fetch', async value => {
    const page = Number(new URL(value).searchParams.get('page'));
    return new Response(responseV22([listing({ id: page })], page, 4));
  });
  await assert.rejects(
    makeLocalistSource(source, { terms: ['hackathon'] }).fetchLeads(new Date('2027-01-02T12:00:00Z')),
    /Localist page limit exceeded/,
  );
});

test('Localist records same-origin explicit cancellations and postponements without requiring dates', () => {
  const { leads, withdrawnIds } = parseLocalistPage(response([
    listing({ id: 1, status: 'canceled', event_instances: [] }),
    listing({ id: 2, title: 'Postponed: Campus Hackathon', event_instances: undefined }),
    listing({ id: 3, status: 'sold_out' }),
    listing({ id: 4, status: 'postponed', localist_url: 'https://elsewhere.edu/event/hackathon' }),
    listing({ id: 5, status: 'draft' }),
    listing({ id: 6, title: 'Sold Out: Campus Hackathon' }),
    listing({ id: 1 }),
  ]), source, range);
  assert.deepEqual(withdrawnIds, ['campus-fixture-1', 'campus-fixture-2']);
  assert.deepEqual(leads.map(({ id }) => id), ['campus-fixture-3', 'campus-fixture-6']);
  for (const lead of leads) {
    assert.match(lead.notes, /sold out/i);
    assert.equal('registration' in lead.details, false);
  }
});

test('Localist preserves explicit withdrawals over active duplicates across pages', async t => {
  t.mock.method(globalThis, 'fetch', async value => {
    const page = Number(new URL(value).searchParams.get('page'));
    const rows = page === 1
      ? [listing({ id: 1 }), listing({ id: 2, status: 'canceled' })]
      : [listing({ id: 1, status: 'postponed' }), listing({ id: 2 }), listing({ id: 3 })];
    return new Response(response(rows, page, page === 1 ? 2 : null));
  });
  const { leads, withdrawnIds } = await makeLocalistSource(source, { terms: ['hackathon'] }).fetchLeads(new Date('2027-01-02T12:00:00Z'));
  assert.deepEqual(leads.map(({ id }) => id), ['campus-fixture-3']);
  assert.deepEqual(withdrawnIds, ['campus-fixture-2', 'campus-fixture-1']);
});

test('Localist rejects unexpected or excessive pagination', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () =>
    new Response(response([], 1, 3)));
  const adapter = makeLocalistSource(source, { terms: ['hackathon'] });
  await assert.rejects(adapter.fetchLeads(), /Unexpected Localist pagination/);
  request.mock.mockImplementation(async value => {
    const page = Number(new URL(value).searchParams.get('page'));
    return new Response(response([], page, page + 1));
  });
  await assert.rejects(adapter.fetchLeads(), /Localist page limit exceeded/);
  assert.equal(request.mock.callCount(), 4);
});

test('speculative Localist probes treat unsupported tenants separately from transient failures', async () => {
  const candidate = { ...source, id: 'localist-auto-100001-root' };
  const unsupported = makeLocalistSource(candidate, {
    speculative: true,
    fetchSource: async () => { throw new Error('HTTP 403'); },
  });
  assert.deepEqual(await unsupported.fetchLeads(new Date('2027-01-02T12:00:00Z')), { leads: [], unsupported: true });

  const redirected = makeLocalistSource(candidate, {
    speculative: true,
    fetchSource: async () => { throw new Error('HTTP 301'); },
  });
  assert.deepEqual(await redirected.fetchLeads(new Date('2027-01-02T12:00:00Z')), { leads: [], unsupported: true });

  const missingHost = makeLocalistSource(candidate, {
    speculative: true,
    fetchSource: async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND fixture.edu'), { code: 'ENOTFOUND' }); },
  });
  assert.deepEqual(await missingHost.fetchLeads(new Date('2027-01-02T12:00:00Z')), { leads: [], unsupported: true });

  const limited = makeLocalistSource(candidate, {
    speculative: true,
    fetchSource: async () => { throw new Error('HTTP 429'); },
  });
  await assert.rejects(limited.fetchLeads(new Date('2027-01-02T12:00:00Z')), /HTTP 429/);
});

test('speculative Localist 5xx retries share a hard refresh-wide budget', async () => {
  const retryBudget = { remaining: 2 };
  const sourceConfig = { id: 'localist-auto-100001-root', origin, state: 'CA', timeZone: 'America/Los_Angeles' };
  for (const id of ['localist-auto-100001-root', 'localist-auto-100002-root']) {
    let attempts = 0;
    const adapter = makeLocalistSource({ ...sourceConfig, id }, {
      speculative: true,
      retryBudget,
      terms: ['hackathon'],
      async fetchSource() {
        attempts += 1;
        if (attempts === 1) throw new Error('HTTP 503');
        return response([]);
      },
    });
    await adapter.fetchLeads(new Date('2027-01-02T12:00:00Z'));
    assert.equal(attempts, 3);
  }
  assert.equal(retryBudget.remaining, 0);

  let attempts = 0;
  const capped = makeLocalistSource({ ...sourceConfig, id: 'localist-auto-100003-root' }, {
    speculative: true,
    retryBudget,
    terms: ['hackathon'],
    async fetchSource() { attempts += 1; throw new Error('HTTP 503'); },
  });
  await assert.rejects(capped.fetchLeads(new Date('2027-01-02T12:00:00Z')), /HTTP 503/);
  assert.equal(attempts, 1);
});

test('a failed speculative retry consumes its refresh-wide budget token', async () => {
  const retryBudget = { remaining: 2 };
  const sourceConfig = { id: 'localist-auto-100004-root', origin, state: 'CA', timeZone: 'America/Los_Angeles' };
  let failedAttempts = 0;
  const failed = makeLocalistSource(sourceConfig, {
    speculative: true,
    retryBudget,
    terms: ['hackathon'],
    async fetchSource() { failedAttempts += 1; throw new Error('HTTP 503'); },
  });
  await assert.rejects(failed.fetchLeads(new Date('2027-01-02T12:00:00Z')), /HTTP 503/);
  assert.equal(failedAttempts, 2);
  assert.equal(retryBudget.remaining, 1);

  let recoveredAttempts = 0;
  const recovered = makeLocalistSource({ ...sourceConfig, id: 'localist-auto-100005-root' }, {
    speculative: true,
    retryBudget,
    terms: ['hackathon'],
    async fetchSource() {
      recoveredAttempts += 1;
      if (recoveredAttempts === 1) throw new Error('HTTP 503');
      return response([]);
    },
  });
  await recovered.fetchLeads(new Date('2027-01-02T12:00:00Z'));
  assert.equal(recoveredAttempts, 3); // primary request, retry, then the bounded prior-year probe
  assert.equal(retryBudget.remaining, 0);
});
