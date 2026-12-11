import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { promisify } from 'node:util';
import { braveAttemptDue, braveBudgetExhausted, braveMaxPerRefresh, braveMonthlyQueryLimit, loadBravePilot, reserveBraveAttempt, selectBravePilotIds } from '../scripts/brave-search-policy.mjs';
import { database } from '../scripts/db.mjs';
import { listCampusDiscoveryCandidates, listCampusInvolveCandidates, selectCampusCalendarRetries } from '../scripts/campus-involve-candidates.mjs';
import { campusDiscoveryProviderIds, cohortProvidersAttempted, planCampusDiscoveryCohort, selectNextCampusCohort } from '../scripts/campus-discovery-state.mjs';
import { refreshSources } from '../scripts/discovery-refresh.mjs';

const connection = process.env.FINDER_TEST_RESEARCH_URL;

function memoryCohortDb(initialState = null) {
  let state = initialState;
  return {
    get state() { return state; },
    async query(sql, values = []) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.startsWith('INSERT INTO research.campus_discovery_state')) {
        state ??= { campus_ids: [], started_at: new Date(0), ordering_version: 'legacy-two-year-first-v1' };
        return { rows: [] };
      }
      if (sql.startsWith('SELECT campus_ids, started_at')) return { rows: [state] };
      if (sql.startsWith('UPDATE research.campus_discovery_state')) {
        state.campus_ids = values[1];
        state.updated_at = values[2];
        if (sql.includes('started_at=$3')) state.started_at = values[2];
        if (sql.includes('ordering_version=$4')) state.ordering_version = values[3];
        return { rows: [] };
      }
      throw new Error(`Unexpected cohort query: ${sql}`);
    },
  };
}

test('legacy active cohort survives interruption, then starts one clean interleaved cycle', async () => {
  const rawCampuses = [
    ...Array.from({ length: 250 }, (_, index) => ({ id: String(100000 + index), name: `Two year ${index}`, state: 'CA', institution_type: 'two-year', homepage: `https://twoyear${index}.edu/` })),
    ...Array.from({ length: 250 }, (_, index) => ({ id: String(200000 + index), name: `Four year ${index}`, state: 'CA', institution_type: 'four-year', homepage: `https://fouryear${index}.edu/` })),
  ];
  const newOrder = listCampusInvolveCandidates(rawCampuses);
  const oldOrder = rawCampuses.slice().sort((a, b) =>
    Number(b.institution_type === 'two-year') - Number(a.institution_type === 'two-year') || a.id.localeCompare(b.id));
  const initialIds = oldOrder.slice(0, 100).map(campus => campus.id);
  const startedAt = new Date('2026-12-01T12:00:00Z');
  const db = memoryCohortDb({
    campus_ids: initialIds,
    started_at: startedAt,
    updated_at: startedAt,
    ordering_version: 'legacy-two-year-first-v1',
  });
  const providers = campus => [`provider-${campus.campusId}`];
  let now = new Date(startedAt.getTime() + 25 * 60 * 60 * 1000);
  const partial = new Map([[`provider-${initialIds[0]}`, { last_attempt: now }]]);
  const resumed = await planCampusDiscoveryCohort(db, newOrder, partial, providers, { now, limit: 100 });
  assert.deepEqual(resumed.map(campus => campus.campusId), initialIds, 'incomplete legacy cohort stays active');
  assert.equal(db.state.ordering_version, 'legacy-two-year-first-v1');

  let health = new Map(initialIds.map(id => [`provider-${id}`, { last_attempt: now }]));
  let active = await planCampusDiscoveryCohort(db, newOrder, health, providers, { now, limit: 100 });
  assert.deepEqual(active.map(campus => campus.campusId), newOrder.slice(0, 100).map(campus => campus.campusId));
  assert.equal(db.state.ordering_version, 'ipeds-level-interleave-v2');
  const visited = active.map(campus => campus.campusId);

  while (visited.length < newOrder.length) {
    now = new Date(now.getTime() + 25 * 60 * 60 * 1000);
    health = new Map(active.map(campus => [`provider-${campus.campusId}`, { last_attempt: now }]));
    active = await planCampusDiscoveryCohort(db, newOrder, health, providers, { now, limit: 100 });
    assert.ok(active.length > 0 && active.length <= 100);
    assert.equal(active.some(campus => visited.includes(campus.campusId)), false, 'resumed interleaved cohort does not duplicate a campus');
    visited.push(...active.map(campus => campus.campusId));
  }

  assert.equal(visited.length, 500);
  assert.equal(new Set(visited).size, 500);
  assert.deepEqual(visited, newOrder.map(campus => campus.campusId));
});

test('cohort completeness requires an attempt for every expected provider after activation', () => {
  const campuses = [{ campusId: 'fixture-one' }];
  const providers = campus => [`a-${campus.campusId}`, `b-${campus.campusId}`];
  const startedAt = new Date('2026-12-01T00:00:00Z');
  const health = new Map([[providers(campuses[0])[0], { last_attempt: startedAt }]]);
  assert.equal(cohortProvidersAttempted(campuses, health, providers, startedAt), false);
  health.set(providers(campuses[0])[1], { last_attempt: new Date(startedAt.getTime() + 1) });
  assert.equal(cohortProvidersAttempted(campuses, health, providers, startedAt), true);
  health.set(providers(campuses[0])[1], { last_attempt: new Date(startedAt.getTime() - 1) });
  assert.equal(cohortProvidersAttempted(campuses, health, providers, startedAt), false);
});

test('ambiguous Involve slugs do not hold an otherwise complete discovery cohort open', () => {
  const rows = [
    { id: '100030', name: 'North Campus', state: 'CA', institution_type: 'two-year', homepage: 'https://north.fixture.edu/' },
    { id: '100031', name: 'South Campus', state: 'CA', institution_type: 'four-year', homepage: 'https://south.fixture.edu/' },
    { id: '100032', name: 'Solo Campus', state: 'CA', institution_type: 'two-year', homepage: 'https://solo.edu/' },
  ];
  const campuses = listCampusDiscoveryCandidates(rows);
  const involveIds = new Set(listCampusInvolveCandidates(rows).map(campus => campus.campusId));
  const localistIds = new Map(campuses.map(campus => [campus.campusId, [
    `localist-auto-${campus.campusId}-root`,
    `localist-auto-${campus.campusId}-events`,
  ]]));
  const providers = campus => campusDiscoveryProviderIds(campus, {
    includeInvolve: involveIds.has(campus.campusId),
    localistSourceIds: localistIds.get(campus.campusId),
  });

  const north = campuses.find(campus => campus.campusId === '100030');
  const solo = campuses.find(campus => campus.campusId === '100032');
  assert.deepEqual(providers(north), [
    'tribe-100030', 'ics-auto-100030', 'livewhale-100030',
    'localist-auto-100030-root', 'localist-auto-100030-events',
  ]);
  assert.ok(providers(solo).includes('involve-100032'));

  const startedAt = new Date('2026-12-01T00:00:00Z');
  const health = new Map(providers(north).map(id => [id, { last_attempt: startedAt }]));
  assert.equal(cohortProvidersAttempted([north], health, providers, startedAt), true);
  health.delete('livewhale-100030');
  assert.equal(cohortProvidersAttempted([north], health, providers, startedAt), false);
});

test('non-.edu campuses carry only their iCalendar provider attempt through cohort planning', () => {
  const campus = { campusId: '100090', campusName: 'Fixture Campus', isNonEdu: true };
  const providerIds = campusDiscoveryProviderIds(campus, {
    includeInvolve: true,
    localistSourceIds: ['localist-auto-100090-root'],
  });
  assert.deepEqual(providerIds, ['ics-auto-100090']);
  assert.equal(providerIds.some(id => /^(?:involve|tribe|livewhale|localist-auto|websearch|tavily-search)-/.test(id)), false);

  const startedAt = new Date('2026-12-01T00:00:00Z');
  const health = new Map([['ics-auto-100090', { last_attempt: new Date(startedAt.getTime() - 1000), error: 'HTTP 503' }]]);
  assert.equal(cohortProvidersAttempted([campus], health, () => providerIds, startedAt), false);
  health.set('ics-auto-100090', { last_attempt: new Date(startedAt.getTime() + 1000), error: 'HTTP 503' });
  assert.equal(cohortProvidersAttempted([campus], health, () => providerIds, startedAt), true);
  assert.deepEqual(selectCampusCalendarRetries([campus], health, 'ics-auto', { now: new Date(startedAt.getTime() + 25 * 60 * 60 * 1000) }), [campus]);
});

test('an expanded candidate set resumes the active cohort and reaches new rows before its cursor on wraparound', async () => {
  const campuses = ['added-before', 'old-a', 'old-b', 'added-after', 'old-c']
    .map(campusId => ({ campusId }));
  const startedAt = new Date('2026-12-01T00:00:00Z');
  const db = memoryCohortDb({
    campus_ids: ['old-a', 'old-b'],
    started_at: startedAt,
    updated_at: startedAt,
    ordering_version: 'ipeds-level-interleave-v1',
  });
  const providers = campus => [`provider-${campus.campusId}`];
  const incomplete = new Map([['provider-old-a', { last_attempt: new Date(startedAt.getTime() + 1000) }]]);
  const resumed = await planCampusDiscoveryCohort(db, campuses, incomplete, providers, {
    now: new Date(startedAt.getTime() + 25 * 60 * 60 * 1000), limit: 2,
  });
  assert.deepEqual(resumed.map(campus => campus.campusId), ['old-a', 'old-b']);
  assert.deepEqual(db.state.campus_ids, ['old-a', 'old-b']);

  let now = new Date(startedAt.getTime() + 25 * 60 * 60 * 1000);
  let health = new Map(resumed.map(campus => [`provider-${campus.campusId}`, { last_attempt: now }]));
  let next = await planCampusDiscoveryCohort(db, campuses, health, providers, { now, limit: 2 });
  assert.deepEqual(next.map(campus => campus.campusId), ['added-before', 'old-a']);
  assert.ok(next.length <= 2);

  now = new Date(now.getTime() + 25 * 60 * 60 * 1000);
  health = new Map(next.map(campus => [`provider-${campus.campusId}`, { last_attempt: now }]));
  next = await planCampusDiscoveryCohort(db, campuses, health, providers, { now, limit: 2 });
  assert.deepEqual(next.map(campus => campus.campusId), ['old-b', 'added-after']);
  assert.ok(next.length <= 2);
});

for (const downtimeDays of [2, 3]) {
  test(`campus rotation advances one cohort after ${downtimeDays}-day downtime`, async () => {
    const campuses = [0, 1, 2].map(index => ({ campusId: `fixture-${index}` }));
    const providers = campus => [`a-${campus.campusId}`, `b-${campus.campusId}`];
    const startedAt = new Date('2026-12-01T12:00:00Z');
    const db = memoryCohortDb();
    const first = await planCampusDiscoveryCohort(db, campuses, new Map(), providers, { now: startedAt, limit: 1 });
    assert.deepEqual(first.map(campus => campus.campusId), ['fixture-0']);

    const complete = new Map(providers(first[0]).map(id => [id, { last_attempt: new Date(startedAt.getTime() + 1000) }]));
    const afterOutage = new Date(startedAt.getTime() + downtimeDays * 24 * 60 * 60 * 1000);
    const next = await planCampusDiscoveryCohort(db, campuses, complete, providers, { now: afterOutage, limit: 1 });
    assert.deepEqual(next.map(campus => campus.campusId), ['fixture-1']);
  });
}

test('an incomplete active cohort remains selected across a multi-day outage', async () => {
  const campuses = [0, 1, 2].map(index => ({ campusId: `resume-${index}` }));
  const providers = campus => [`a-${campus.campusId}`, `b-${campus.campusId}`];
  const startedAt = new Date('2026-12-01T12:00:00Z');
  const db = memoryCohortDb();
  const first = await planCampusDiscoveryCohort(db, campuses, new Map(), providers, { now: startedAt, limit: 1 });
  const incomplete = new Map([[providers(first[0])[0], { last_attempt: new Date(startedAt.getTime() + 1000) }]]);
  const afterOutage = new Date(startedAt.getTime() + 3 * 24 * 60 * 60 * 1000);
  const resumed = await planCampusDiscoveryCohort(db, campuses, incomplete, providers, { now: afterOutage, limit: 1 });
  assert.deepEqual(resumed.map(campus => campus.campusId), ['resume-0']);
});

for (const campusCount of [101, 250]) {
  test(`campus cohorts cover ${campusCount} candidates without overlap at limit 100`, () => {
    const campuses = Array.from({ length: campusCount }, (_, index) => ({ campusId: `campus-${index}` }));
    const visited = [];
    let previousIds = [];
    while (visited.length < campuses.length) {
      const cohort = selectNextCampusCohort(campuses, previousIds, 100);
      const ids = cohort.map(campus => campus.campusId);
      assert.ok(ids.length > 0);
      assert.equal(ids.length, new Set(ids).size, 'cohort contains no duplicate campus');
      assert.equal(ids.some(id => visited.includes(id)), false, 'cohort does not overlap prior cohorts');
      visited.push(...ids);
      previousIds = ids;
    }
    assert.deepEqual(visited, campuses.map(campus => campus.campusId));
    assert.deepEqual(selectNextCampusCohort(campuses, previousIds, 100).map(campus => campus.campusId),
      campuses.slice(0, 100).map(campus => campus.campusId));
  });
}

test('persisted cohort remains active across dates until every provider has been attempted', { skip: !connection }, async () => {
  await database(connection, async db => {
    const campuses = [
      { campusId: 'fixture-one' }, { campusId: 'fixture-two' }, { campusId: 'fixture-three' },
    ];
    const providers = campus => [`provider-a-${campus.campusId}`, `provider-b-${campus.campusId}`];
    const active = [];
    try {
      await db.query('DELETE FROM research.campus_discovery_state WHERE id=$1', ['campus-provider-cohort']);
      const startedAt = new Date('2026-12-07T12:00:00Z');
      const first = await planCampusDiscoveryCohort(db, campuses, new Map(), providers, { now: startedAt, limit: 1 });
      assert.equal(first.length, 1);
      active.push(first[0].campusId);
      const carried = new Map([[providers(first[0])[0], { last_attempt: startedAt }]]);
      const nextDay = new Date(startedAt.getTime() + 25 * 60 * 60 * 1000);
      const resumed = await planCampusDiscoveryCohort(db, campuses, carried, providers, { now: nextDay, limit: 1 });
      assert.deepEqual(resumed.map(campus => campus.campusId), active);

      carried.set(providers(first[0])[1], { last_attempt: nextDay });
      const advanced = await planCampusDiscoveryCohort(db, campuses, carried, providers, { now: nextDay, limit: 1 });
      assert.notDeepEqual(advanced.map(campus => campus.campusId), active);
    } finally {
      await db.query('DELETE FROM research.campus_discovery_state WHERE id=$1', ['campus-provider-cohort']);
    }
  });
});

test('Brave refresh cap defaults to eight and cannot be raised above eight', () => {
  for (const value of [undefined, '', '0', '101', '1.5', 'Infinity', '0x10', 'outside']) {
    assert.equal(braveMaxPerRefresh({ BRAVE_SEARCH_MAX_PER_REFRESH: value }), 8);
  }
  assert.equal(braveMaxPerRefresh({ BRAVE_SEARCH_MAX_PER_REFRESH: '1' }), 1);
  assert.equal(braveMaxPerRefresh({ BRAVE_SEARCH_MAX_PER_REFRESH: '100' }), 8);
  assert.equal(braveMonthlyQueryLimit({ BRAVE_SEARCH_MONTHLY_BUDGET: '0.145' }), 29);
  assert.equal(braveMonthlyQueryLimit({ BRAVE_SEARCH_MONTHLY_BUDGET: '.004999' }), 0);
  assert.equal(braveMonthlyQueryLimit({ BRAVE_SEARCH_MONTHLY_BUDGET: '0.50' }), 100);
});

test('web search retries failures and unconfigured attempts but skips successful campuses', () => {
  const startedAt = new Date('2026-12-01T00:00:00Z');
  const attempted = new Date('2026-12-01T01:00:00Z');
  const health = { last_attempt: attempted, error: 'unsupported' };
  assert.equal(braveAttemptDue(health, startedAt, attempted, { enabled: false }), false);
  assert.equal(braveAttemptDue(health, startedAt, attempted, { enabled: true }), true);
  health.error = 'Brave Search HTTP 503';
  assert.equal(braveAttemptDue(health, startedAt, attempted, { enabled: true }), false);
  assert.equal(braveAttemptDue(health, startedAt, new Date('2026-12-01T07:00:00Z'), { enabled: true }), true);
  health.last_success = attempted;
  assert.equal(braveAttemptDue(health, startedAt, new Date('2026-12-02T00:00:00Z'), { enabled: true }), false);
});

test('overlapping Brave reservations commit once per cohort and survive a missing result', { skip: !connection }, async () => {
  const id = 'websearch-980100';
  const startedAt = new Date('2026-12-01T12:00:00Z');
  const attemptedAt = new Date('2026-12-01T12:01:00Z');
  await database(connection, async db => {
    try {
      const competing = await database(connection, peer => Promise.all(
        [db, peer].map(client => reserveBraveAttempt(client, id, startedAt, attemptedAt)),
      ));
      assert.deepEqual(competing.filter(Boolean), [attemptedAt]);
      const retry = await refreshSources(db, [{
        id,
        reserveAttempt: (db, time) => reserveBraveAttempt(db, id, startedAt, time),
        fetchLeads: () => assert.fail('superseded attempt must not fetch leads'),
      }]);
      assert.deepEqual(retry, { status: 'ok', leads: 0, sources: [{ source: id, status: 'superseded', leads: 0 }] });
      const { rows } = await db.query(`SELECT last_attempt,last_success,error FROM research.source_health WHERE id=$1`, [id]);
      assert.deepEqual(rows, [{ last_attempt: attemptedAt, last_success: null, error: 'attempt reserved' }]);
      const next = new Date('2026-12-02T12:00:00Z');
      assert.deepEqual(await reserveBraveAttempt(db, id, next, next), next, 'a new cohort can reserve the campus again');
      assert.equal(await reserveBraveAttempt(db, id, startedAt, new Date()), null, 'a stale cohort cannot replace the new claim');
    } finally {
      await db.query('DELETE FROM research.source_health WHERE id=$1', [id]);
    }
  });
});

test('Brave reserves monthly budget atomically across campuses and retries after rollover', { skip: !connection }, async () => {
  const ids = ['websearch-980180', 'websearch-980181', 'websearch-980182'];
  const start = new Date('2093-01-31T23:00:00Z');
  const attempt = new Date('2093-01-31T23:59:59Z');
  const february = new Date('2093-02-01T00:00:01Z');
  const months = ['2093-01-01', '2093-02-01'];
  const options = { monthlyLimit: 1 };
  await database(connection, async db => {
    try {
      const results = await database(connection, peer => Promise.all([
        reserveBraveAttempt(db, ids[0], start, attempt, options),
        reserveBraveAttempt(peer, ids[1], start, attempt, options),
      ]));
      assert.equal(results.filter(value => value instanceof Date).length, 1);
      const deferred = results.indexOf(braveBudgetExhausted);
      assert.ok(deferred >= 0);
      const { rows } = await db.query('SELECT id,error FROM research.source_health WHERE id=ANY($1::text[])', [ids]);
      assert.deepEqual(rows, [{ id:ids[1 - deferred], error:'attempt reserved' }]);
      assert.equal(await reserveBraveAttempt(db, ids[2], start, attempt, options), braveBudgetExhausted);
      assert.deepEqual(await reserveBraveAttempt(db, ids[deferred], start, february, options), february);
      const usage = await db.query(`
        SELECT reserved_queries::int AS queries FROM research.brave_search_usage
        WHERE month_start=ANY($1::date[]) ORDER BY month_start
      `, [months]);
      assert.deepEqual(usage.rows, [{ queries:1 }, { queries:1 }]);
    } finally {
      await db.query('DELETE FROM research.source_health WHERE id=ANY($1::text[])', [ids]);
      await db.query('DELETE FROM research.brave_search_usage WHERE month_start=ANY($1::date[])', [months]);
    }
  });
});

const representativeCampuses = () => ['MA','IL','TX','CA'].flatMap((state, region) =>
  ['two-year','four-year'].flatMap((institutionType, level) => Array.from({length:16}, (_, index) => ({
    campusId: String(970000 + region*1000 + level*100 + index), state, institutionType,
  }))),
);

test('Brave selects exactly 100 eligible schools across regions and levels', () => {
  const campuses = representativeCampuses();
  assert.deepEqual(selectBravePilotIds(campuses.slice(0,99)), []);
  const ids = selectBravePilotIds(campuses);
  assert.equal(ids.length,100);
  assert.equal(new Set(ids).size,100);
  assert.deepEqual(selectBravePilotIds(campuses.slice().reverse()),ids);
  const selected = campuses.filter(campus => ids.includes(campus.campusId));
  for (const state of ['MA','IL','TX','CA']) {
    for (const type of ['two-year','four-year']) {
      assert.ok(selected.filter(campus => campus.state === state && campus.institutionType === type).length >= 12);
    }
  }
});

test('the paid pilot waits for 100 schools and persists its immutable roster', { skip: !connection }, async () => {
  const campuses = representativeCampuses();
  const now = new Date('2026-12-01T00:00:00Z');
  await database(connection, async db => {
    try {
      const incomplete = await loadBravePilot(db,campuses.slice(0,99),now);
      assert.deepEqual(incomplete,{ campusIds:[], startedAt:null, completedAt:null });
      const first = await loadBravePilot(db,campuses,now);
      assert.equal(first.campusIds.length,100);
      assert.deepEqual(first.campusIds,selectBravePilotIds(campuses));
      const changedDirectory = campuses.map(campus => ({ ...campus, campusId:'1' + campus.campusId }));
      assert.deepEqual(await loadBravePilot(db,changedDirectory,new Date()),first);
    } finally {
      await db.query('DELETE FROM research.brave_search_pilot');
    }
  });
});

test('normal refresh caps mocked Brave queries, preserves deferrals, and records disabled sources', { skip: !connection }, async () => {
  const [first, pending, deferred, disabled, outside] = ['980101', '980102', '980103', '980104', '980105'];
  const active = [first, pending, deferred, disabled];
  const alreadyChecked = Array.from({length:96}, (_, index) => String(981000 + index));
  const pilotIds = [...active, ...alreadyChecked];
  const campusIds = [...active, outside, ...alreadyChecked];
  const cohortId = 'campus-provider-cohort';
  const providerIdsFor = ids => ids.flatMap(id => [
    `involve-${id}`, `tribe-${id}`, `ics-auto-${id}`,
    ...['root', 'events', 'calendar'].map(variant => `localist-auto-${id}-${variant}`),
  ]);
  const liveWhaleIds = campusIds.map(id => `livewhale-${id}`);
  const searchIds = campusIds.map(id => `websearch-${id}`);
  const existingProviders = [...providerIdsFor(active), ...active.map(id => `livewhale-${id}`)];
  const sourceIds = [...providerIdsFor(campusIds), ...liveWhaleIds, ...searchIds];
  const refreshUrl = new URL('../scripts/refresh.mjs', import.meta.url).href;
  const dbUrl = new URL('../scripts/db.mjs', import.meta.url).href;
  const run = promisify(execFile);
  await database(connection, async db => {
    try {
      await db.query(`INSERT INTO research.campuses (id,name,state,institution_type,dataset_year,homepage)
        SELECT id,'Fixture Campus ' || id,'CA','two-year',2025,'https://fixture' || id || '.edu/'
        FROM unnest($1::text[]) AS id`, [campusIds]);
      await db.query(`INSERT INTO research.campus_discovery_state (id,campus_ids,started_at,updated_at,ordering_version)
        VALUES ($1,$2,now()-interval '25 hours',now(),'ipeds-level-interleave-v1')`, [cohortId, active]);
      await db.query(`INSERT INTO research.source_health (id,last_attempt)
        SELECT id,now()-interval '1 hour' FROM unnest($1::text[]) AS id`, [existingProviders]);
      await db.query(`INSERT INTO research.source_health (id,last_attempt)
        SELECT 'livewhale-' || id,now()-interval '1 hour' FROM unnest($1::text[]) AS id
        ON CONFLICT(id) DO NOTHING`, [campusIds]);
      await db.query(`INSERT INTO research.livewhale_progress(campus_id,version,progress)
        SELECT id,1,'{"complete":true}'::jsonb FROM unnest($1::text[]) AS id`, [campusIds]);
      await db.query(`INSERT INTO research.source_health(id,last_attempt,error)
        SELECT 'websearch-' || id,now()-interval '1 hour','attempt reserved'
        FROM unnest($1::text[]) AS id`,[pilotIds]);
      await db.query(`INSERT INTO research.brave_search_pilot(singleton,campus_ids,started_at)
        VALUES (TRUE,$1,now()-interval '2 hours')`,[pilotIds]);
      const runRefresh = async (expectedCampus, budget = '10', check = () => {}) => {
        const { stdout, stderr } = await run(process.execPath, ['--input-type=module', '--eval', `
        import assert from 'node:assert/strict';
        import { syncBuiltinESMExports } from 'node:module';
        import dns from 'node:dns/promises';
        const { database } = await import(process.argv[2]);
        const expectedCampus = process.argv[3];
        dns.lookup = async () => { throw Object.assign(new Error('Fixture DNS disabled'), { code: 'ENOTFOUND' }); };
        syncBuiltinESMExports();
        globalThis.fetch = async (target, options) => {
          const url = new URL(target);
          if (url.hostname !== 'api.search.brave.com') return new Response(null, { status: 404 });
          const query = url.searchParams.get('q');
          console.error(query);
          assert.ok(expectedCampus, 'unexpected request');
          assert.equal(query, '"Fixture Campus ' + expectedCampus + '" hackathon');
          assert.equal(options.headers['X-Subscription-Token'], 'synthetic-only');
          await database(process.env.RESEARCH_DATABASE_URL, async db => {
            const { rows } = await db.query(\`SELECT last_attempt,last_success,error FROM research.source_health WHERE id=$1\`,
              ['websearch-' + expectedCampus]);
            assert.equal(rows[0]?.error, 'attempt reserved', 'reservation must be visible before calling Brave');
            assert.equal(rows[0]?.last_success, null);
          });
          return Response.json({ web: { results: [{ title: 'Fixture Hacks', url: 'https://fixture-hacks.example.org/#edition' }] } });
        };
        await import(process.argv[1]);
        process.exitCode = 0;
        `, refreshUrl, dbUrl, expectedCampus], {
          env: {
            ...process.env, RESEARCH_DATABASE_URL: connection, BRAVE_SEARCH_API_KEY: 'synthetic-only',
            BRAVE_SEARCH_LIVE: '1', BRAVE_SEARCH_MONTHLY_BUDGET: budget,
            BRAVE_SEARCH_RETENTION_AUTHORIZED: '1', BRAVE_SEARCH_MAX_PER_REFRESH: '1',
          },
        });
        assert.equal(stderr.trim(), expectedCampus ? `"Fixture Campus ${expectedCampus}" hackathon` : '');
        const output = JSON.parse(stdout);
        const calls = Number(Boolean(expectedCampus));
        assert.equal(output.webSearch.queries, calls);
        assert.equal(output.webSearch.pageRequests, calls);
        assert.equal(output.webSearch.pageFailures, calls, 'mocked DNS leaves a candidate undated');
        assert.equal(output.webSearch.checksCompleted, calls);
        assert.equal(output.webSearch.estimatedCostUsd, calls * 0.005);
        check(output.webSearch);
        return output.sources.filter(source => source.source.startsWith('websearch-'));
      };
      assert.deepEqual(await runRefresh('', '0', report => assert.equal(report.status,'disabled')), []);
      const { rows:[rotated] } = await db.query('SELECT campus_ids FROM research.campus_discovery_state WHERE id=$1',[cohortId]);
      assert.notDeepEqual(rotated.campus_ids,active,'disabled Brave must not block normal feed rotation');
      const { rows:[pilotWhileDisabled] } = await db.query('SELECT campus_ids,completed_at FROM research.brave_search_pilot');
      assert.deepEqual(pilotWhileDisabled,{ campus_ids:pilotIds, completed_at:null },'disabled refresh preserves the seeded pilot');
      await db.query(`UPDATE research.source_health SET last_success=now()-interval '1 hour',error=NULL
        WHERE id=ANY($1::text[])`,[alreadyChecked.map(id => `websearch-${id}`)]);
      await db.query('DELETE FROM research.source_health WHERE id=ANY($1::text[])',[searchIds.slice(1,4)]);
      await db.query(`UPDATE research.campus_discovery_state
        SET campus_ids=$1, started_at=now()-interval '2 hours' WHERE id=$2`,[active,cohortId]);
      assert.deepEqual(await runRefresh(pending),
        [{ source: searchIds[1], status: 'ok', leads: 1, withdrawn: 0 }]);
      const { rows: deferredAttempts } = await db.query(
        'SELECT id FROM research.source_health WHERE id=ANY($1::text[])', [searchIds.slice(2,5)],
      );
      assert.deepEqual(deferredAttempts, [], 'deferred and out-of-cohort campuses are not marked attempted');
      const { rows } = await db.query(`SELECT campus_id,status,source_url,details,discovery_source_id
        FROM research.records WHERE discovery_source_id=ANY($1::text[])`, [searchIds]);
      assert.deepEqual(rows, [{
        campus_id: pending, status: 'unresolved', source_url: 'https://fixture-hacks.example.org/#edition',
        details: { searchResultTitle: 'Fixture Hacks', searchDescription: '', eventFragment:'#edition', organizerCandidate: 'https://fixture-hacks.example.org/#edition' }, discovery_source_id: searchIds[1],
      }]);
      await db.query(`UPDATE research.campus_discovery_state SET started_at=now()-interval '25 hours' WHERE id=$1`,[cohortId]);
      assert.deepEqual(await runRefresh('', '0.005', report => {
        assert.equal(report.status,'budget-exhausted');
        assert.equal(report.checksPending,3);
      }), [{ source: searchIds[2], status: 'superseded', leads: 0 }], 'monthly cap blocks any further provider request');
      const { rows:[rotatedDuringExhaustion] } = await db.query(
        'SELECT campus_ids FROM research.campus_discovery_state WHERE id=$1',[cohortId],
      );
      assert.notDeepEqual(rotatedDuringExhaustion.campus_ids,active,
        'an exhausted Brave pilot must not block an eligible feed rotation');
      assert.ok(rotatedDuringExhaustion.campus_ids.includes(outside));
      const { rows:[pilotDuringExhaustion] } = await db.query('SELECT campus_ids,completed_at FROM research.brave_search_pilot');
      assert.deepEqual(pilotDuringExhaustion,{ campus_ids:pilotIds, completed_at:null });
      assert.deepEqual(await runRefresh(deferred),
        [{ source: searchIds[2], status: 'ok', leads: 1, withdrawn: 0 }]);
      assert.deepEqual(await runRefresh('', '0'),
        [{ source: searchIds[3], status: 'unsupported', leads: 0 }]);
      const { rows:[disabledHealth] } = await db.query('SELECT error FROM research.source_health WHERE id=$1',[searchIds[3]]);
      assert.equal(disabledHealth.error,'unsupported');
      assert.deepEqual(await runRefresh(disabled),
        [{ source: searchIds[3], status: 'ok', leads: 1, withdrawn: 0 }], 're-enabled search prioritizes unattempted campuses');
      await db.query(`UPDATE research.source_health SET error='unsupported' WHERE id=$1`,[searchIds[0]]);
      assert.deepEqual(await runRefresh(first, '10', report => {
        assert.equal(report.status,'complete');
        assert.ok(report.completedAt);
        assert.equal(report.pilotSize,100);
        assert.equal(report.checksPending,0);
      }), [{ source: searchIds[0], status: 'ok', leads: 1, withdrawn: 0 }]);
      const { rows: [cohort] } = await db.query('SELECT campus_ids FROM research.campus_discovery_state WHERE id=$1', [cohortId]);
      assert.deepEqual(cohort.campus_ids, rotatedDuringExhaustion.campus_ids);
      await db.query(`UPDATE research.campus_discovery_state SET started_at=now()-interval '25 hours' WHERE id=$1`,[cohortId]);
      assert.deepEqual(await runRefresh('', '10', report => assert.equal(report.status,'complete')), []);
      const { rows:[pilot] } = await db.query('SELECT campus_ids,completed_at FROM research.brave_search_pilot');
      assert.deepEqual(pilot.campus_ids,pilotIds);
      assert.ok(pilot.completed_at);
      assert.equal((await db.query('SELECT 1 FROM research.source_health WHERE id=$1',[searchIds[4]])).rowCount,0);
    } finally {
      await db.query('DELETE FROM research.brave_search_pilot');
      await db.query('DELETE FROM research.records WHERE discovery_source_id=ANY($1::text[])', [searchIds]);
      await db.query('DELETE FROM research.campus_discovery_state WHERE id=$1', [cohortId]);
      await db.query('DELETE FROM research.source_health WHERE id=ANY($1::text[])', [sourceIds]);
      await db.query('DELETE FROM research.livewhale_progress WHERE campus_id=ANY($1::text[])', [campusIds]);
      await db.query('DELETE FROM research.campuses WHERE id=ANY($1::text[])', [campusIds]);
      await db.query(`DELETE FROM research.brave_search_usage WHERE month_start=date_trunc('month',now() AT TIME ZONE 'UTC')::date`);
    }
  });
});
