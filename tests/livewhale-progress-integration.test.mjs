import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { database } from '../scripts/db.mjs';
import { initialLiveWhaleProgress, makeLiveWhaleSource } from '../scripts/adapters/livewhale.mjs';
import { cohortProvidersAttempted } from '../scripts/campus-discovery-state.mjs';
import { recordSource, refreshSources } from '../scripts/discovery-refresh.mjs';
import { maskIncompleteLiveWhaleHealth, pacedLiveWhaleRequest, reserveLiveWhaleCampus } from '../scripts/livewhale-state.mjs';

const connection = process.env.FINDER_TEST_RESEARCH_URL;

test('LiveWhale migration, leases, CAS, persistence, retries, pacing, and cohort completion',
  { skip: !connection }, async () => {
    await database(connection, async db => {
      const schema = `livewhale_it_${process.pid}_${randomBytes(3).toString('hex')}`;
      const quotedSchema = `"${schema}"`;
      await db.query(`CREATE SCHEMA ${quotedSchema}`);
      const scoped = {
        query(sql, values) { return db.query(sql.replaceAll('research.', `${quotedSchema}.`), values); },
      };
      try {
        const migration = await readFile(new URL('../db/research/013.sql', import.meta.url), 'utf8');
        await scoped.query(migration);
        await scoped.query(`
          CREATE TABLE ${quotedSchema}.source_health (
            id text PRIMARY KEY, last_attempt timestamptz NOT NULL, last_success timestamptz,
            consecutive_failures integer NOT NULL DEFAULT 0, error text
          );
          CREATE TABLE ${quotedSchema}.campuses (id text PRIMARY KEY);
          CREATE TABLE ${quotedSchema}.records (
            id text PRIMARY KEY, record_type text NOT NULL, state char(2), title text NOT NULL,
            notes text NOT NULL, source_url text, status text NOT NULL, checked_at timestamptz NOT NULL,
            details jsonb NOT NULL, campus_id text, aliases text NOT NULL, discovery_source_id text NOT NULL
          );
          INSERT INTO ${quotedSchema}.campuses(id) VALUES ('123456'),('123460');
        `);

        const initial = initialLiveWhaleProgress('2027-01-01');
        const utcInitial = initialLiveWhaleProgress('2027-01-02');
        await scoped.query(`INSERT INTO ${quotedSchema}.livewhale_progress(campus_id,version,progress) VALUES
          ('123458',7,$1::jsonb),('123459',9,$2::jsonb)`, [JSON.stringify({
          termIndex: 2, phase: 'fallback', page: 3, totalPages: 6, supported: true,
          today: '2027-01-01', rangeStart: '2026-01-01', rangeEnd: '2028-01-01',
          pendingLeads: [{ id: 'legacy-pending' }], complete: false,
        }), JSON.stringify({
          termIndex: 3, phase: 'wide', page: 1, totalPages: null, supported: true,
          today: '2027-01-01', rangeStart: '2026-01-01', rangeEnd: '2028-01-01',
          pendingLeads: [], complete: true,
        })]);
        const normalizedLease = await reserveLiveWhaleCampus(scoped, {
          campusId: '123458', initialProgress: utcInitial,
        });
        assert.equal(normalizedLease.version, 8, 'normalizing legacy progress advances its version');
        assert.equal(normalizedLease.progress.dateBasis, 'utc');
        assert.equal(normalizedLease.progress.today, '2027-01-02');
        assert.equal(normalizedLease.progress.rangeStart, '2026-01-02');
        assert.equal(normalizedLease.progress.rangeEnd, '2028-01-02');
        assert.equal(normalizedLease.progress.termIndex, 0, 'legacy cursor state is reset to the fresh UTC window');
        assert.equal(normalizedLease.progress.page, 1);
        const completedLegacyProgress = {
          termIndex: 3, phase: 'wide', page: 1, totalPages: null, supported: true,
          today: '2027-01-01', rangeStart: '2026-01-01', rangeEnd: '2028-01-01',
          pendingLeads: [], complete: true,
        };
        const completedLease = await reserveLiveWhaleCampus(scoped, {
          campusId: '123459', initialProgress: utcInitial,
        });
        assert.equal(completedLease.version, 9, 'completed progress keeps its persisted version');
        assert.deepEqual(completedLease.progress, completedLegacyProgress, 'completed progress is preserved without UTC normalization');

        const leases = await Promise.all([
          database(connection, client => reserveLiveWhaleCampus({
            query(sql, values) { return client.query(sql.replaceAll('research.', `${quotedSchema}.`), values); },
          }, { campusId: '123456', initialProgress: initial })),
          database(connection, client => reserveLiveWhaleCampus({
            query(sql, values) { return client.query(sql.replaceAll('research.', `${quotedSchema}.`), values); },
          }, { campusId: '123456', initialProgress: initial })),
        ]);
        assert.equal(leases.filter(Boolean).length, 1, 'only one process owns a campus lease');
        const lease = leases.find(Boolean);
        assert.equal(lease.version, 0);
        assert.deepEqual(lease.progress, initial);

        const source = {
          id: 'livewhale-123456', campusId: '123456', campusName: 'Fixture College',
          liveWhaleReservationToken: lease.token,
        };
        const checkpoint = { expectedVersion: lease.version, progress: { ...initial, termIndex: 1 } };
        const lead = {
          id: 'livewhale-123456-event-1', state: 'CA', title: 'Fixture Hackathon', notes: 'unresolved fixture',
          sourceUrl: 'https://events.fixture.edu/event/1', details: { startsOn: '2027-05-01' },
        };
        await assert.rejects(recordSource(scoped, {
          source, attemptedAt: lease.reservedAt, leads: [{ ...lead, details: { cannotSerialize: 1n } }],
          withdrawnIds: [], legacyWithdrawals: [], liveWhaleProgress: checkpoint,
        }));
        let state = await scoped.query(`SELECT version,progress,reservation_token FROM ${quotedSchema}.livewhale_progress WHERE campus_id='123456'`);
        assert.equal(state.rows[0].version, 0, 'a failed record transaction does not advance the cursor');
        assert.equal(state.rows[0].reservation_token, lease.token, 'a failed transaction retains the retry lease');
        assert.equal((await scoped.query(`SELECT count(*)::integer AS count FROM ${quotedSchema}.records`)).rows[0].count, 0);

        const saved = await recordSource(scoped, {
          source, attemptedAt: lease.reservedAt, leads: [lead], withdrawnIds: [], legacyWithdrawals: [],
          liveWhaleProgress: checkpoint,
        });
        assert.equal(saved.status, 'ok');
        state = await scoped.query(`SELECT version,progress,reservation_token FROM ${quotedSchema}.livewhale_progress WHERE campus_id='123456'`);
        assert.equal(state.rows[0].version, 1);
        assert.equal(state.rows[0].progress.termIndex, 1);
        assert.equal(state.rows[0].reservation_token, null);
        assert.equal((await scoped.query(`SELECT count(*)::integer AS count FROM ${quotedSchema}.records`)).rows[0].count, 1,
          'the discovered lead commits with its progress cursor');
        const stale = await recordSource(scoped, {
          source: { ...source, liveWhaleReservationToken: null }, attemptedAt: new Date(), leads: [lead],
          withdrawnIds: [], legacyWithdrawals: [], liveWhaleProgress: checkpoint,
        });
        assert.equal(stale.status, 'superseded', 'stale progress versions cannot overwrite the committed cursor');

        const failedLease = await reserveLiveWhaleCampus(scoped, { campusId: '123457', initialProgress: initial });
        const failedSource = { id: 'livewhale-123457', campusId: '123457', liveWhaleReservationToken: failedLease.token };
        const failure = await recordSource(scoped, {
          source: failedSource, attemptedAt: failedLease.reservedAt, leads: [], withdrawnIds: [], legacyWithdrawals: [],
          error: 'HTTP 503', status: 'failed',
        });
        assert.equal(failure.status, 'failed');
        const retryLease = await reserveLiveWhaleCampus(scoped, { campusId: '123457', initialProgress: initial });
        assert.equal(retryLease.version, failedLease.version);
        assert.deepEqual(retryLease.progress, failedLease.progress, 'failed network attempts retry the same cursor');

        const unsupportedSource = makeLiveWhaleSource({
          campusId: '123460', campusName: 'Fixture Community College', state: 'CA',
          timeZone: 'America/Los_Angeles', homepage: 'https://fixture.com/',
        });
        const unsupported = await refreshSources(scoped, [unsupportedSource]);
        assert.equal(unsupported.status, 'ok', 'unsupported sources do not make a partial refresh');
        assert.equal(unsupported.sources[0].status, 'unsupported');
        const unsupportedProgressRows = await scoped.query(
          `SELECT version,progress,reservation_token FROM ${quotedSchema}.livewhale_progress WHERE campus_id='123460'`,
        );
        assert.equal(unsupportedProgressRows.rows[0].version, 1);
        assert.equal(unsupportedProgressRows.rows[0].progress.supported, false);
        assert.equal(unsupportedProgressRows.rows[0].progress.complete, true,
          'an unsupported host commits a terminal cursor and will not be reprobed every cohort run');
        assert.equal(unsupportedProgressRows.rows[0].reservation_token, null);
        const unsupportedHealth = await scoped.query(
          `SELECT last_attempt,last_success,consecutive_failures,error FROM ${quotedSchema}.source_health WHERE id='livewhale-123460'`,
        );
        assert.ok(unsupportedHealth.rows[0].last_attempt);
        assert.equal(unsupportedHealth.rows[0].last_success, null,
          'unsupported is not counted as a successful provider response');
        assert.equal(unsupportedHealth.rows[0].consecutive_failures, 0,
          'unsupported is not counted as a transient failure');
        assert.equal(unsupportedHealth.rows[0].error, 'unsupported');
        assert.equal((await scoped.query(
          `SELECT count(*)::integer AS count FROM ${quotedSchema}.records WHERE discovery_source_id='livewhale-123460'`,
        )).rows[0].count, 0, 'an unsupported response writes no event leads');

        const starts = [];
        const start = () => {
          starts.push(process.hrtime.bigint());
          return Promise.resolve('started');
        };
        const [one, two] = await Promise.all([
          database(connection, client => pacedLiveWhaleRequest({
            query(sql, values) { return client.query(sql.replaceAll('research.', `${quotedSchema}.`), values); },
          }, start)),
          database(connection, client => pacedLiveWhaleRequest({
            query(sql, values) { return client.query(sql.replaceAll('research.', `${quotedSchema}.`), values); },
          }, start)),
        ]);
        assert.deepEqual([one, two], ['started', 'started']);
        const gapMs = Number(starts[0] > starts[1] ? starts[0] - starts[1] : starts[1] - starts[0]) / 1e6;
        assert.ok(gapMs >= 1100, `separate DB clients started requests only ${gapMs.toFixed(1)}ms apart`);

        const startAt = new Date(Date.now() - 5000);
        const healthRows = await scoped.query(`SELECT id,last_attempt,last_success,error FROM ${quotedSchema}.source_health`);
        const health = new Map(healthRows.rows.map(row => [row.id, row]));
        const unfinishedRows = await scoped.query(`SELECT campus_id,version,progress FROM ${quotedSchema}.livewhale_progress`);
        const progressByCampus = new Map(unfinishedRows.rows.map(row => [row.campus_id, row]));
        const campus = { campusId: '123456' };
        assert.equal(cohortProvidersAttempted([campus], maskIncompleteLiveWhaleHealth(health, [campus], progressByCampus),
          item => [`livewhale-${item.campusId}`], startAt), false, 'a persisted partial scan cannot complete the cohort');

        const finalLease = await reserveLiveWhaleCampus(scoped, { campusId: '123456', initialProgress: initial });
        const finalState = { ...checkpoint.progress, complete: true, termIndex: 3 };
        const completed = await recordSource(scoped, {
          source: { ...source, liveWhaleReservationToken: finalLease.token }, attemptedAt: finalLease.reservedAt,
          leads: [], withdrawnIds: [], legacyWithdrawals: [],
          liveWhaleProgress: { expectedVersion: finalLease.version, progress: finalState },
        });
        assert.equal(completed.status, 'ok');
        const completedRows = await scoped.query(`SELECT campus_id,version,progress FROM ${quotedSchema}.livewhale_progress`);
        const completedProgress = new Map(completedRows.rows.map(row => [row.campus_id, row]));
        const completedHealthRows = await scoped.query(`SELECT id,last_attempt,last_success,error FROM ${quotedSchema}.source_health`);
        const completedHealth = new Map(completedHealthRows.rows.map(row => [row.id, row]));
        assert.equal(cohortProvidersAttempted([campus], maskIncompleteLiveWhaleHealth(completedHealth, [campus], completedProgress),
          item => [`livewhale-${item.campusId}`], startAt), true, 'the cohort sees a terminal scan after its final committed step');
      } finally {
        await db.query(`DROP SCHEMA ${quotedSchema} CASCADE`);
      }
    });
  });
