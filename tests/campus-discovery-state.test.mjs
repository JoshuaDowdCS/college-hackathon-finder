import assert from 'node:assert/strict';
import test from 'node:test';
import { database } from '../scripts/db.mjs';
import { listCampusInvolveCandidates } from '../scripts/campus-involve-candidates.mjs';
import { cohortProvidersAttempted, planCampusDiscoveryCohort, selectNextCampusCohort } from '../scripts/campus-discovery-state.mjs';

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
  assert.equal(db.state.ordering_version, 'ipeds-level-interleave-v1');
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
