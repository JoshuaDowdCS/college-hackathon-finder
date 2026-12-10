import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { makeTavilyCampusSearchSource, tavilySearchEndpoint, fetchTavilySearch } from '../scripts/adapters/tavily-search.mjs';
import { database } from '../scripts/db.mjs';
import {
  loadTavilyPilot, reserveTavilyAttempt, selectTavilyPilotIds, tavilyBudgetExhausted,
  tavilyLiveKey, tavilyMaxPerRefresh, tavilyMonthlyQueryLimit,
} from '../scripts/tavily-search-policy.mjs';
import { makeTavilyCampusSearchSources } from '../scripts/tavily-search-refresh.mjs';

const connection = process.env.FINDER_TEST_RESEARCH_URL || process.env.RESEARCH_DATABASE_URL;
const fixtureCampuses = (count = 100) => Array.from({ length: count }, (_, index) => ({
  campusId: String(970000 + index),
  campusName: `Fixture University ${index}`,
  state: ['MA', 'IL', 'TX', 'CA'][index % 4],
  institutionType: index % 2 ? 'four-year' : 'two-year',
  origin: `https://campus${index}.edu/`,
  timeZone: 'America/Chicago',
}));

test('Tavily activation requires a key, explicit live switch, and free-plan attestation', () => {
  assert.equal(tavilyLiveKey({}), null);
  assert.equal(tavilyLiveKey({ TAVILY_API_KEY: 'secret' }), null);
  assert.equal(tavilyLiveKey({ TAVILY_SEARCH_LIVE: '1' }), null);
  assert.equal(tavilyLiveKey({ TAVILY_API_KEY: 'secret', TAVILY_SEARCH_LIVE: '1' }), null);
  assert.equal(tavilyLiveKey({ TAVILY_API_KEY: 'secret', TAVILY_FREE_PLAN_CONFIRMED: '1' }), null);
  assert.equal(tavilyLiveKey({ TAVILY_API_KEY: ' secret ', TAVILY_SEARCH_LIVE: '1', TAVILY_FREE_PLAN_CONFIRMED: '1' }), 'secret');
  assert.equal(tavilyLiveKey({ TAVILY_API_KEY: 'secret', TAVILY_SEARCH_LIVE: 'true' }), null);
  assert.equal(tavilyMonthlyQueryLimit({ TAVILY_SEARCH_MONTHLY_LIMIT: '1' }), 1);
  assert.equal(tavilyMonthlyQueryLimit({ TAVILY_SEARCH_MONTHLY_LIMIT: '2000' }), 1000);
  assert.equal(tavilyMonthlyQueryLimit({}), 1000);
  assert.equal(tavilyMaxPerRefresh({ TAVILY_SEARCH_MAX_PER_REFRESH: '2' }), 2);
  assert.equal(tavilyMaxPerRefresh({ TAVILY_SEARCH_MAX_PER_REFRESH: '80' }), 8);
  assert.equal(tavilyMaxPerRefresh({}), 8);
});

test('a key with LIVE but no free-plan attestation makes no request', async () => {
  let requests = 0;
  const campus = { campusId: '970001', campusName: 'Fixture University', state: 'IL', origin: 'https://campus.example.edu/', timeZone: 'America/Chicago' };
  const fetchSearch = async () => {
    requests += 1;
    return JSON.stringify({ results: [] });
  };
  const source = makeTavilyCampusSearchSource(campus, {
    fetchSearch,
    env: { TAVILY_API_KEY: 'paid-looking-key', TAVILY_SEARCH_LIVE: '1' },
  });
  assert.deepEqual(await source.fetchLeads(), { leads: [], unsupported: true });
  assert.equal(requests, 0);

  const confirmedSource = makeTavilyCampusSearchSource(campus, {
    fetchSearch,
    env: { TAVILY_API_KEY: 'synthetic-key', TAVILY_SEARCH_LIVE: '1', TAVILY_FREE_PLAN_CONFIRMED: '1' },
  });
  assert.deepEqual(await confirmedSource.fetchLeads(), { withdrawnIds: [], leads: [] });
  assert.equal(requests, 1);
});

test('Tavily pilot selection is stable and spans eligible regions and school levels', () => {
  const campuses = fixtureCampuses(128);
  const selected = selectTavilyPilotIds(campuses);
  assert.equal(selected.length, 100);
  assert.equal(new Set(selected).size, 100);
  assert.deepEqual(selectTavilyPilotIds(campuses.slice().reverse()), selected);
  assert.deepEqual(selectTavilyPilotIds(campuses.slice(0, 99)), []);
});

test('Tavily source list is disabled by default and capped per refresh when enabled', () => {
  const campuses = fixtureCampuses(12);
  const pilot = { campusIds: campuses.map(campus => campus.campusId), startedAt: new Date('2026-12-01T00:00:00Z'), completedAt: null };
  const health = new Map();
  const disabled = makeTavilyCampusSearchSources({
    candidates: campuses, pilot, health, enabled: false, monthlyLimit: null, metrics: {},
  });
  assert.deepEqual(disabled, []);
  const enabled = makeTavilyCampusSearchSources({
    candidates: campuses, pilot, health, enabled: true, monthlyLimit: 1000,
    metrics: { budgetExhausted: false }, now: new Date('2026-12-02T00:00:00Z'),
  });
  assert.equal(enabled.length, 8);
  assert.ok(enabled.every(source => source.id.startsWith('tavily-search-')));
});

test('Tavily Search uses one basic general U.S. query and parses an undated lead with Tavily provenance', async () => {
  let request;
  const response = await fetchTavilySearch('"Fixture University" hackathon', 'synthetic-key', async (url, options) => {
    request = { url, options };
    return JSON.stringify({ results: [{
      title: 'Fixture University Student Hackathon',
      url: 'https://campus.example.edu/events/student-hackathon',
      content: 'Students build projects together at this hackathon.',
    }] });
  });
  assert.equal(request.url, tavilySearchEndpoint);
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers.Authorization, 'Bearer synthetic-key');
  assert.deepEqual(JSON.parse(request.options.body), {
    query: '"Fixture University" hackathon',
    search_depth: 'basic',
    topic: 'general',
    max_results: 5,
    country: 'united states',
    language: 'en',
    include_answer: false,
    include_raw_content: false,
    include_images: false,
    include_favicon: false,
    include_usage: true,
  });
  const campus = { campusId: '970001', campusName: 'Fixture University', state: 'IL', origin: 'https://campus.example.edu/', timeZone: 'America/Chicago' };
  const source = makeTavilyCampusSearchSource(campus, {
    search: async query => {
      assert.equal(query, '"Fixture University" hackathon');
      return response;
    },
    fetchPage: async url => {
      assert.equal(url, 'https://campus.example.edu/events/student-hackathon');
      return '<html><body><p>Students build projects together at this hackathon.</p></body></html>';
    },
    metrics: { queries: 0, pageRequests: 0, pageFailures: 0 },
  });
  const result = await source.fetchLeads(new Date('2026-12-08T00:00:00Z'));
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].id.startsWith('tavily-search-970001-'), true);
  assert.equal(result.leads[0].title, 'Fixture University Student Hackathon');
  assert.equal(result.leads[0].sourceUrl, 'https://campus.example.edu/events/student-hackathon');
  assert.match(result.leads[0].notes, /Tavily Search lead/);
  assert.equal(result.leads[0].details.startsOn, null);
  assert.equal(result.leads[0].details.organizerCandidate, 'https://campus.example.edu/events/student-hackathon');
});

test('Tavily pilot, monthly query cap, overlapping reservation, and UTC month reset', { skip: !connection }, async () => {
  await database(connection, async db => {
    const schema = `tavily_it_${process.pid}_${randomBytes(3).toString('hex')}`;
    const quoted = `"${schema}"`;
    await db.query(`CREATE SCHEMA ${quoted}`);
    const scoped = { query: (sql, values) => db.query(sql.replaceAll('research.', `${quoted}.`), values) };
    try {
      await scoped.query(`CREATE TABLE research.source_health (
        id text PRIMARY KEY, last_attempt timestamptz NOT NULL,
        last_success timestamptz, error text
      )`);
      const migration = await readFile(fileURLToPath(new URL('../db/research/014.sql', import.meta.url)), 'utf8');
      await scoped.query(migration);
      const campuses = fixtureCampuses();
      const startedAt = new Date('2093-01-31T23:00:00Z');
      const pilot = await loadTavilyPilot(scoped, campuses, startedAt);
      assert.equal(pilot.campusIds.length, 100);
      const ids = pilot.campusIds.slice(0, 2);
      const attemptedAt = new Date('2093-01-31T23:59:59Z');
      const february = new Date('2093-02-01T00:00:01Z');
      const results = await database(connection, async peer => {
        const peerScoped = { query: (sql, values) => peer.query(sql.replaceAll('research.', `${quoted}.`), values) };
        return Promise.all([
          reserveTavilyAttempt(scoped, `tavily-search-${ids[0]}`, ids[0], pilot.startedAt, attemptedAt, { monthlyLimit: 1 }),
          reserveTavilyAttempt(peerScoped, `tavily-search-${ids[1]}`, ids[1], pilot.startedAt, attemptedAt, { monthlyLimit: 1 }),
        ]);
      });
      assert.equal(results.filter(value => value instanceof Date).length, 1);
      const deferredIndex = results.indexOf(tavilyBudgetExhausted);
      assert.ok(deferredIndex >= 0);
      assert.equal(await reserveTavilyAttempt(scoped, `tavily-search-${ids[deferredIndex]}`, ids[deferredIndex], pilot.startedAt,
        new Date('2093-01-31T23:59:59.500Z'), { monthlyLimit: 1 }), tavilyBudgetExhausted);
      assert.ok(await reserveTavilyAttempt(scoped, `tavily-search-${ids[deferredIndex]}`, ids[deferredIndex], pilot.startedAt,
        february, { monthlyLimit: 1 }) instanceof Date);
      const usage = await scoped.query(`SELECT month_start::text,reserved_queries::int AS queries
        FROM ${quoted}.tavily_search_usage ORDER BY month_start`);
      assert.deepEqual(usage.rows, [
        { month_start: '2093-01-01', queries: 1 },
        { month_start: '2093-02-01', queries: 1 },
      ]);
    } finally {
      await db.query(`DROP SCHEMA ${quoted} CASCADE`);
    }
  });
});

