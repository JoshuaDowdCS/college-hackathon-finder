import assert from 'node:assert/strict';
import test from 'node:test';
import { makeBraveCampusSearchSource, pickBraveCampusHits } from '../scripts/adapters/brave-search.mjs';
import { makeBraveCampusSearchSources } from '../scripts/brave-refresh.mjs';
import { loadBravePilot } from '../scripts/brave-search-policy.mjs';
import { refreshSources } from '../scripts/discovery-refresh.mjs';

const campus = {
  campusId: '123456', campusName: 'Fixture State College', origin: 'https://www.fixture.edu/',
  state: 'CA', timeZone: 'America/Los_Angeles',
};
const page = 'https://events.fixture.edu/fixture-hacks';
const external = 'https://fixture-hacks.example.org/';
const now = new Date('2026-12-01T12:00:00Z');
const hit = (url, title = 'Fixture Hacks', extra = {}) => ({ url, title, ...extra });
const result = (...results) => ({ web: { results } });
const resultDetails = (url, extra = {}) => ({ searchResultTitle: 'Fixture Hacks', searchDescription: '', organizerCandidate: url, ...extra });

function setEnv(t, { key, live, budget, retentionAuthorized } = {}) {
  for (const [name, value] of Object.entries({
    BRAVE_SEARCH_API_KEY: key, BRAVE_SEARCH_LIVE: live, BRAVE_SEARCH_MONTHLY_BUDGET: budget,
    BRAVE_SEARCH_RETENTION_AUTHORIZED: retentionAuthorized,
  })) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function pilotCampuses() {
  return Array.from({ length: 100 }, (_, index) => ({
    campusId: String(100000 + index), campusName: `Fixture College ${index}`,
    origin: 'https://www.fixture.edu/', state: 'CA', institutionType: 'four-year',
    timeZone: 'America/Los_Angeles',
  }));
}

function pilotDb() {
  let pilot;
  const sourceHealth = new Map();
  return {
    sourceHealth,
    async query(sql, values = []) {
      const statement = sql.trim();
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(statement)) return { rowCount: null };
      if (statement.includes('INSERT INTO research.brave_search_pilot')) {
        pilot = { campus_ids: values[0], started_at: values[1], completed_at: null };
        return { rowCount: 1 };
      }
      if (statement.includes('SELECT campus_ids,started_at,completed_at FROM research.brave_search_pilot')) {
        return { rows: pilot ? [pilot] : [] };
      }
      if (statement.includes('INSERT INTO research.source_health (id,last_attempt,error)')) {
        return { rows: [{ last_attempt: values[2] }], rowCount: 1 };
      }
      if (statement.includes('INSERT INTO research.source_health(id,last_attempt,last_success')) {
        sourceHealth.set(values[0], { error: values[2], status: values[3] });
        return { rowCount: 1 };
      }
      assert.fail(`Unexpected synthetic database query: ${statement}`);
    },
  };
}

for (const [label, env] of [
  ['missing API key', { live: '1', budget: '10' }],
  ['missing positive budget', { key: 'synthetic-only', live: '1' }],
  ['missing written retention approval', { key: 'synthetic-only', live: '1', budget: '10', retentionAuthorized: '' }],
]) {
  test(`disabled refresh persists the pilot and records unsupported sources with ${label}`, async t => {
    setEnv(t, env);
    const previousMax = process.env.BRAVE_SEARCH_MAX_PER_REFRESH;
    delete process.env.BRAVE_SEARCH_MAX_PER_REFRESH;
    t.after(() => {
      if (previousMax === undefined) delete process.env.BRAVE_SEARCH_MAX_PER_REFRESH;
      else process.env.BRAVE_SEARCH_MAX_PER_REFRESH = previousMax;
    });
    const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected outbound request'));
    const campuses = pilotCampuses();
    const now = new Date();
    const db = pilotDb();
    const pilot = await loadBravePilot(db, campuses, now);
    assert.equal(pilot.campusIds.length, 100);
    assert.deepEqual(pilot.campusIds, campuses.map(campus => campus.campusId));

    const metrics = { queries: 0, pageRequests: 0, pageFailures: 0, budgetExhausted: false };
    const sources = makeBraveCampusSearchSources({
      candidates: campuses, pilot, health: new Map(), enabled: false, monthlyLimit: null,
      metrics, deadline: now.getTime() + 90_000, now,
    });
    assert.equal(sources.length, 8);
    const refreshed = await refreshSources(db, sources);
    assert.equal(refreshed.status, 'ok');
    assert.equal(refreshed.sources.length, 8);
    assert.ok(refreshed.sources.every(source => source.status === 'unsupported'), JSON.stringify(refreshed.sources));
    assert.deepEqual([...db.sourceHealth.values()], Array(8).fill({ error: 'unsupported', status: 'unsupported' }));
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(metrics, { queries: 0, pageRequests: 0, pageFailures: 0, budgetExhausted: false });
  });
}

for (const [label, env] of [
  ['missing key and live flag', { budget: '10' }],
  ['key without live flag', { key: 'synthetic-only', budget: '10' }],
  ['live flag without key', { live: '1', budget: '10' }],
  ...[undefined, '', '0', '-1', 'Infinity', '1e500', 'NaN', '0x10', '10 dollars'].map(budget =>
    [`invalid or missing budget ${JSON.stringify(budget)}`, { key: 'synthetic-only', live: '1', budget }]),
]) {
  test(`${label} reports unsupported with no network calls`, async t => {
    setEnv(t, env);
    const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'));
    const source = makeBraveCampusSearchSource(campus, { fetchPage: () => assert.fail('Unexpected page request') });
    assert.deepEqual(await source.fetchLeads(), { leads: [], unsupported: true });
    assert.equal(fetch.mock.callCount(), 0);
  });
}

test('search creates stable unresolved URL leads and only attempts the best organizer page', async () => {
  const queries = [];
  const pages = [];
  const source = makeBraveCampusSearchSource(campus, {
    search: async query => {
      queries.push(query);
      return result(
        hit(external),
        hit(`${page}?utm_source=test#edition`, '<strong>Fixture</strong> Hacks',
          { age: '2027-04-04T00:00:00', page_age: '2027-04-05T00:00:00', description: 'Published on 2027-04-06' }),
        hit(page + '#%65dition', 'Duplicate Hackathon'),
      );
    },
    fetchPage: async url => {
      pages.push(url);
      throw new Error('HTTP 503');
    },
  });
  const first = await source.fetchLeads(now);
  assert.equal(source.id, 'websearch-123456');
  assert.equal(source.allowEmpty, true);
  assert.deepEqual(queries, ['"Fixture State College" hackathon']);
  assert.deepEqual(pages, [page]);
  assert.deepEqual(first.leads.map(lead => [lead.title, lead.state, lead.sourceUrl, lead.details]), [
    ['Fixture Hacks', 'CA', page + '#edition', resultDetails(page + '#edition', { searchDescription: 'Published on 2027-04-06', eventFragment:'#edition' })],
    ['Fixture Hacks', 'CA', external, resultDetails(external)],
  ]);
  assert.ok(first.leads.every(lead => /^websearch-123456-[a-f0-9]{24}$/.test(lead.id)));
  assert.notEqual(first.leads[0].id, first.leads[1].id);
  assert.deepEqual(await source.fetchLeads(now), first);
});

test('the chosen page can establish an explicit Schema.org Event date only for its title', async () => {
  const source = makeBraveCampusSearchSource(campus, {
    search: async () => result(hit(external, 'Fixture Hacks | Official Site'), hit('https://another.example.org/')),
    fetchPage: async url => {
      assert.equal(url, external);
      return `<p>Hosted by Fixture State College.</p><script type="application/ld+json">
        {"@context":"https://schema.org","@graph":[
          {"@type":"Event","name":"Fixture Hacks","startDate":"2027-03-20","endDate":"2027-03-21",
            "location":{"@type":"Place","name":"Student Center"}},
          {"@type":"Event","name":"Unrelated Hacks","startDate":"2027-04-01"},
          {"@type":"Article","name":"Fixture Hacks","datePublished":"2027-01-01"}
        ]}</script>`;
    },
  });
  const { leads } = await source.fetchLeads(now);
  assert.deepEqual(leads.map(lead => lead.details), [
    resultDetails(external, { searchResultTitle: 'Fixture Hacks | Official Site', startsOn: '2027-03-20', endsOn: '2027-03-21', location: 'Student Center' }),
    resultDetails('https://another.example.org/'),
  ]);
});

test('canceled, commented, unrelated and non-event data cannot supply a start date', async () => {
  const script = event => `<script type="application/ld+json">${JSON.stringify(event)}</script>`;
  const source = makeBraveCampusSearchSource(campus, {
    search: async () => result(hit(page)),
    fetchPage: async () => [
      script({ '@type': 'Event', name: 'Fixture Hacks', startDate: '2027-02-01', eventStatus: 'https://schema.org/EventCancelled' }),
      `<!-- ${script({ '@type': 'Event', name: 'Fixture Hacks', startDate: '2027-03-01' })} -->`,
      script({ '@type': 'Event', name: 'Fixture Hacks', startDate: '2027-04-01' }).replace('type=', 'data-type='),
      script({ '@type': 'Event', name: 'Different Hackathon', startDate: '2027-01-01' }),
      script({ '@type': 'Article', name: 'Fixture Hacks', startDate: '2027-01-01' }),
    ].join('\n'),
  });
  const { leads, withdrawnIds } = await source.fetchLeads(now);
  assert.deepEqual(leads, []);
  assert.equal(withdrawnIds.length, 1);
  assert.match(withdrawnIds[0], /^websearch-123456-[a-f0-9]{24}$/);
});

test('JSON-LD text inside textarea cannot date a lead, and checked undated pages clear prior startsOn', async () => {
  const source = makeBraveCampusSearchSource(campus, {
    search: async () => result(hit(page)),
    fetchPage: async () => `<textarea><script type="application/ld+json">${JSON.stringify({
      '@type': 'Event', name: 'Fixture Hacks', startDate: '2027-05-01',
    })}</script></textarea>`,
  });
  assert.deepEqual((await source.fetchLeads(now)).leads[0].details, resultDetails(page, { startsOn: null, endsOn: null }));
});

test('a declared URL on another path or host cannot date or withdraw the fetched hit', async () => {
  const cases = [
    {
      hitUrl: 'https://fixture-hacks.example.org/events',
      eventUrl: 'https://fixture-hacks.example.org/events/2024',
      startDate: '2027-07-01',
    },
    {
      hitUrl: 'https://events.fixture.edu/hackathons',
      eventUrl: 'https://club.example.org/fixture-hacks',
      startDate: '2027-07-02',
    },
  ];
  for (const item of cases) {
    const source = makeBraveCampusSearchSource(campus, {
      search: async () => result(hit(item.hitUrl, 'Fixture Hacks')),
      fetchPage: async () => `<script type="application/ld+json">${JSON.stringify({
        '@type': 'Event',
        name: 'Fixture Hacks',
        startDate: item.startDate,
        url: item.eventUrl,
        eventStatus: 'https://schema.org/EventCancelled',
      })}</script>`,
    });
    const resultLead = await source.fetchLeads(now);
    assert.deepEqual(resultLead.withdrawnIds, []);
    assert.deepEqual(resultLead.leads[0].details, resultDetails(item.hitUrl, { startsOn: null, endsOn: null }));
  }
});

test('a shorter event title cannot date a different hit', async () => {
  const source = makeBraveCampusSearchSource(campus, {
    search: async () => result(hit(external, 'Fixture Hacks')),
    fetchPage: async () => `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Event', name: 'Hacks', startDate: '2027-08-04',
    })}</script>`,
  });
  assert.deepEqual((await source.fetchLeads(now)).leads[0].details, resultDetails(external, { startsOn: null, endsOn: null }));
});

test('a mismatched end tag inside textarea cannot expose JSON-LD', async () => {
  const source = makeBraveCampusSearchSource(campus, {
    search: async () => result(hit(page)),
    fetchPage: async () => `<textarea></title><script type="application/ld+json">${JSON.stringify({
      '@type': 'Event', name: 'Fixture Hacks', startDate: '2027-09-01',
    })}</script></textarea>`,
  });
  assert.deepEqual((await source.fetchLeads(now)).leads[0].details, resultDetails(page, { startsOn: null, endsOn: null }));
});

test('listing-page events with a different declared URL stay undated', async () => {
  const source = makeBraveCampusSearchSource(campus, {
    search: async () => result(hit(page, 'Fixture Hacks')),
    fetchPage: async () => `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Event',
      name: 'Fixture Hacks',
      startDate: '2027-06-01',
      url: 'https://events.fixture.edu/other-edition',
    })}</script>`,
  });
  assert.deepEqual((await source.fetchLeads(now)).leads[0].details, resultDetails(page, { startsOn: null, endsOn: null }));
});

test('picker bounds inputs, normalizes duplicates and ranks school sites before independent organizers', () => {
  const hits = pickBraveCampusHits(result(
    hit('https://devpost.com/hackathons'),
    hit('https://news.cnn.com/hackathons'),
    hit('https://fixture.edu.example.org/', 'Academics'),
    hit('https://fixture-hacks.devpost.com/'),
    hit('https://www.youtube.com/watch?v=fixture'),
    hit('http://events.fixture.edu/'),
    hit(`${external}?b=2&utm_source=s&a=1`),
    hit(page, 'Spring Competition', { description: 'An official <b>hackathon</b> for students' }),
    hit('https://other.fixture.edu/outside-the-cap'),
  ), 'www.fixture.edu');
  assert.deepEqual(hits.map(item => item.sourceUrl), [
    page,
    'https://other.fixture.edu/outside-the-cap',
    'https://fixture-hacks.devpost.com/',
    `${external}?a=1&b=2`,
  ]);
  const capped = pickBraveCampusHits(result(...Array.from({ length: 20 }, (_, i) =>
    hit(`https://host.example.org/fixture-${i}`))), 'www.fixture.edu');
  assert.equal(capped.length, 5);
});

test('only the configured API request receives the token and a single bounded U.S. query', async t => {
  setEnv(t, { key: 'synthetic-only', live: '1', budget: '0.50', retentionAuthorized: '1' });
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.origin + url.pathname, 'https://api.search.brave.com/res/v1/web/search');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      q: '"Fixture State College" hackathon',
      country: 'US',
      search_lang: 'en',
      result_filter: 'web',
      count: '5',
      text_decorations: 'false',
    });
    assert.equal(options.headers['X-Subscription-Token'], 'synthetic-only');
    assert.equal(options.redirect, 'error');
    assert.equal(options.signal.aborted, false);
    return Response.json(result(hit(page)));
  });
  const fetchPage = t.mock.fn(async () => '');
  const source = makeBraveCampusSearchSource(campus, { fetchPage });
  assert.equal((await source.fetchLeads(now)).leads.length, 1);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(fetchPage.mock.calls.map(call => call.arguments), [[page]]);
});

for (const status of [401, 429, 503]) {
  test(`HTTP ${status} records a failure without retrying or following a page`, async t => {
    setEnv(t, { key: 'synthetic-only', live: '1', budget: '10', retentionAuthorized: '1' });
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('Do not log me', { status }));
    const fetchPage = t.mock.fn(async () => '');
    const source = makeBraveCampusSearchSource(campus, { fetchPage });
    let health;
    const db = { async query(sql, values) {
      if (sql.includes('INSERT INTO research.source_health')) {
        health = values;
        return { rowCount: 1 };
      }
      assert.match(sql, /^(BEGIN|COMMIT)$/);
    } };
    const refresh = await refreshSources(db, [source]);
    assert.equal(refresh.status, 'failed');
    assert.deepEqual(health.slice(2), [`Brave Search HTTP ${status}`, 'failed']);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(fetchPage.mock.callCount(), 0);
  });
}

test('an empty search is supported, but a malformed results payload fails', async () => {
  const fetchPage = async () => assert.fail('Unexpected page request');
  const empty = makeBraveCampusSearchSource(campus, { search: async () => result(), fetchPage });
  assert.deepEqual(await empty.fetchLeads(now), { leads: [], withdrawnIds: [] });
  const malformed = makeBraveCampusSearchSource(campus, { search: async () => ({ web: { results: {} } }), fetchPage });
  await assert.rejects(malformed.fetchLeads(now), /Invalid Brave Search response/);
});

test('Brave quotes school names and keeps punctuation inside the query parameter', async t => {
  setEnv(t, { key: 'synthetic-only', live: '1', budget: '10', retentionAuthorized: '1' });
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url.searchParams.get('q'), String.raw`"College & Technical \"North\"" hackathon`);
    assert.equal(url.searchParams.get('country'), 'US');
    assert.equal(url.searchParams.size, 6);
    return Response.json(result());
  });
  const source = makeBraveCampusSearchSource({ ...campus, campusName: 'College & Technical "North"' });
  assert.equal((await source.fetchLeads(now)).leads.length, 0);
  assert.equal(fetch.mock.callCount(), 1);
});

test('Brave bounds response bytes and never follows a page when the response exceeds the cap', async t => {
  setEnv(t, { key: 'synthetic-only', live: '1', budget: '10', retentionAuthorized: '1' });
  t.mock.method(globalThis, 'fetch', async () => new Response('a'.repeat(256_001)));
  const fetchPage = t.mock.fn();
  const metrics = { queries: 0, pageRequests: 0, pageFailures: 0 };
  const source = makeBraveCampusSearchSource(campus, { fetchPage, metrics });
  await assert.rejects(source.fetchLeads(now), /Brave Search request failed/);
  assert.deepEqual(metrics, { queries: 1, pageRequests: 0, pageFailures: 0 });
  assert.equal(fetchPage.mock.callCount(), 0);
});

test('an independent site must identify the school before its matching event date is used', async () => {
  const source = makeBraveCampusSearchSource(campus, {
    search: async () => result(hit(external)),
    fetchPage: async () => '<script type="application/ld+json">{"@type":"Event","name":"Fixture Hacks","startDate":"2027-03-20"}</script>',
  });
  assert.deepEqual((await source.fetchLeads(now)).leads[0].details,
    resultDetails(external, { startsOn: null, endsOn: null }));
});

test('bare advice or editorial hacks do not qualify as search candidates', () => {
  const results = pickBraveCampusHits(result(
    hit('https://fixture.edu/study', '10 Study Hacks', { description:'Tips for students attending a hackathon.' }),
    hit('https://fixture.edu/blog/campus', 'Campus Hacks'),
    hit('https://fixture.edu/guide', 'How to Find Study Hacks'),
    hit(page, 'Fixture Hacks 2027 | Student Computing Club'),
  ), 'fixture.edu');
  assert.deepEqual(results.map(hit => hit.sourceUrl), [page]);
});

test('a URL-shaped Schema.org @id must identify the hit to date or withdraw it', async () => {
  const cases = [
    { id:'https://events.fixture.edu/other-edition', status:'EventScheduled', dated:false },
    { id:'https://events.fixture.edu/other-edition', status:'EventCancelled', dated:false },
    { id:page + '#other-event', status:'EventScheduled', dated:false },
    { id:page, status:'EventScheduled', dated:true },
  ];
  for (const item of cases) {
    const source = makeBraveCampusSearchSource(campus, {
      search: async () => result(hit(page)),
      fetchPage: async () => `<script type="application/ld+json">${JSON.stringify({
        '@type':'https://schema.org/Hackathon', '@id':item.id, name:'Fixture Hacks',
        startDate:'2027-07-01', eventStatus:'https://schema.org/' + item.status,
      })}</script>`,
    });
    const found = await source.fetchLeads(now);
    assert.deepEqual(found.withdrawnIds, []);
    assert.equal(found.leads[0].details.startsOn, item.dated ? '2027-07-01' : null);
  }
});

test('independent pages reject inert school claims and accept explicit event affiliation', async () => {
  const evidence = value => `<script type="application/ld+json">${JSON.stringify({
    '@type':'Event', '@id':external, name:'Fixture Hacks', startDate:'2027-07-08', ...value,
  })}</script>`;
  const irrelevant = '<script>const sponsor = "Fixture State College";</script>' +
    '<!-- Fixture State College --><template>Fixture State College</template>' +
    '<div hidden>Fixture State College</div><textarea>Fixture State College</textarea><footer>Fixture State College</footer>';
  const cases = [
    [irrelevant + evidence({}), null],
    [evidence({ organizer:{ url:'https://www.fixture.edu/student-club/' } }), '2027-07-08'],
    [evidence({ organizer:{ name:'Fixture State College' } }), '2027-07-08'],
    [evidence({ organizer:{ url:'https://fixture.edu.unrelated.org/' } }), null],
  ];
  for (const [markup, date] of cases) {
    const source = makeBraveCampusSearchSource(campus, {
      search: async () => result(hit(external)), fetchPage: async () => markup,
    });
    assert.equal((await source.fetchLeads(now)).leads[0].details.startsOn, date);
  }
});

test('a matching official Hackathon type establishes a date for a branded event name', async () => {
  const source = makeBraveCampusSearchSource(campus, {
    search: async () => result(hit(page,'CodeForge',{ description:'An annual student hackathon.' })),
    fetchPage: async () => `<script type="application/ld+json">${JSON.stringify({
      '@context':'https://schema.org', '@type':'Hackathon', '@id':page,
      name:'CodeForge', startDate:'2027-03-13',
    })}</script>`,
  });
  const found = await source.fetchLeads(now);
  assert.equal(found.leads[0].title,'CodeForge');
  assert.equal(found.leads[0].details.startsOn,'2027-03-13');
});

test('separate event fragments share one fetch and only an exact fragment can be withdrawn', async () => {
  const list = 'https://events.fixture.edu/events';
  const first = list + '#alpha';
  const second = list + '#beta';
  const requests = [];
  let status = 'EventScheduled';
  const source = makeBraveCampusSearchSource(campus, {
    search: async () => result(hit(first),hit(second),hit(list + '#%62eta'),hit(list + '#%0Aunsafe')),
    fetchPage: async url => {
      requests.push(url);
      return `<script type="application/ld+json">${JSON.stringify({
        '@context':'https://schema.org', '@graph':[
          { '@type':'Hackathon', '@id':'#alpha', name:'Fixture Hacks', startDate:'2027-03-06', eventStatus:status },
          { '@type':'Hackathon', '@id':'#beta', name:'Fixture Hacks', startDate:'2027-03-06' },
        ],
      })}</script>`;
    },
  });
  const initial = await source.fetchLeads(now);
  assert.deepEqual(initial.leads.map(lead => [lead.sourceUrl,lead.details.startsOn]), [
    [first,'2027-03-06'], [second,'2027-03-06'],
  ]);
  assert.notEqual(initial.leads[0].id,initial.leads[1].id);
  status = 'EventCancelled';
  const updated = await source.fetchLeads(now);
  assert.deepEqual(updated.withdrawnIds,[initial.leads[0].id]);
  assert.deepEqual(updated.leads.map(lead => lead.id),[initial.leads[1].id]);
  assert.deepEqual(requests,[list,list]);
});
