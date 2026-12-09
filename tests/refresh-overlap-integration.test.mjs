import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { database } from '../scripts/db.mjs';
import { initialLiveWhaleProgress } from '../scripts/adapters/livewhale.mjs';
import { makeBraveCampusSearchSources } from '../scripts/brave-refresh.mjs';
import { reserveBraveAttempt } from '../scripts/brave-search-policy.mjs';
import { reserveLiveWhaleCampus } from '../scripts/livewhale-state.mjs';
import { refreshSources } from '../scripts/discovery-refresh.mjs';

const connection = process.env.FINDER_TEST_RESEARCH_URL;

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function lead(id, title) {
  return {
    id, title, state: 'CA', notes: 'Synthetic overlap fixture.',
    sourceUrl: 'https://fixture.edu/event', details: { startsOn: '2027-05-01' },
  };
}

test('overlapping refreshes reserve Brave and LiveWhale once and persist sibling outcomes',
  { skip: !connection }, async () => {
    await database(connection, async setupDb => {
      const schema = `refresh_overlap_${process.pid}_${randomBytes(3).toString('hex')}`;
      const quotedSchema = `"${schema}"`;
      await setupDb.query(`CREATE SCHEMA ${quotedSchema}`);
      const scoped = client => ({
        query(sql, values) { return client.query(sql.replaceAll('research.', `${quotedSchema}.`), values); },
      });

      try {
        const migration = await readFile(new URL('../db/research/013.sql', import.meta.url), 'utf8');
        await scoped(setupDb).query(migration);
        await scoped(setupDb).query(`
          CREATE TABLE ${quotedSchema}.source_health (
            id text PRIMARY KEY, last_attempt timestamptz NOT NULL, last_success timestamptz,
            consecutive_failures integer NOT NULL DEFAULT 0, error text
          );
          CREATE TABLE ${quotedSchema}.records (
            id text PRIMARY KEY, record_type text NOT NULL, state char(2), title text NOT NULL,
            notes text NOT NULL, source_url text, status text NOT NULL, checked_at timestamptz NOT NULL,
            details jsonb NOT NULL, campus_id text, aliases text NOT NULL, discovery_source_id text NOT NULL
          );
          CREATE TABLE ${quotedSchema}.campuses (id text PRIMARY KEY);
          CREATE TABLE ${quotedSchema}.brave_search_pilot (
            singleton boolean PRIMARY KEY, campus_ids text[] NOT NULL, started_at timestamptz NOT NULL,
            completed_at timestamptz
          );
        `);

        const campuses = ['123456', '123457', '123458'].map((campusId, index) => ({
          campusId, campusName: `Synthetic College ${index}`, origin: 'https://fixture.edu/',
          state: 'CA', institutionType: 'four-year', timeZone: 'America/Los_Angeles',
        }));
        const pilotStartedAt = new Date(Date.now() - 60_000);
        await scoped(setupDb).query(`
          INSERT INTO ${quotedSchema}.brave_search_pilot(singleton,campus_ids,started_at)
          VALUES (TRUE,ARRAY['123456','123457','123458']::text[],$1)
        `, [pilotStartedAt]);
        const storedPilotStart = (await scoped(setupDb).query(
          `SELECT started_at FROM ${quotedSchema}.brave_search_pilot WHERE singleton`,
        )).rows[0].started_at;
        const pilot = { campusIds: campuses.map(campus => campus.campusId), startedAt: storedPilotStart, completedAt: null };
        const barrier = deferred();
        const reserved = deferred();
        const reservationSignals = [];
        const fetchCalls = new Map();
        let reservationSignalCount = 0;
        const signalReservation = () => {
          reservationSignalCount += 1;
          if (reservationSignalCount === 4) reserved.resolve();
        };

        const makeBraveSource = (health, label) => {
          const [source] = makeBraveCampusSearchSources({
            candidates: [campuses[0]], pilot, health, enabled: true, monthlyLimit: null,
            metrics: { queries: 0, pageRequests: 0, pageFailures: 0, budgetExhausted: false },
            deadline: Date.now() + 60_000, now: new Date(),
          });
          source.reserveAttempt = async (db, attemptedAt) => {
            const reservation = await reserveBraveAttempt(db, source.id, pilot.startedAt, attemptedAt,
              { monthlyLimit: null, activePilot: true });
            reservationSignals.push({ label, source: source.id, won: Boolean(reservation) });
            signalReservation();
            return reservation;
          };
          source.fetchLeads = async () => {
            fetchCalls.set(source.id, (fetchCalls.get(source.id) ?? 0) + 1);
            await barrier.promise;
            return [lead(`${source.id}-lead`, 'Synthetic Brave Lead')];
          };
          return source;
        };

        const makeLiveWhaleSource = label => {
          const source = {
            id: 'livewhale-123456', campusId: '123456', campusName: 'Synthetic College',
            url: 'https://events.fixture.edu/live/json/v2/events', allowEmpty: true,
            async reserveAttempt(db) {
              const lease = await reserveLiveWhaleCampus(db, {
                campusId: this.campusId, initialProgress: initialLiveWhaleProgress('2026-12-01'),
              });
              reservationSignals.push({ label, source: this.id, won: Boolean(lease) });
              signalReservation();
              if (!lease) return null;
              this.liveWhaleReservationToken = lease.token;
              this.expectedVersion = lease.version;
              return lease.reservedAt;
            },
            async fetchLeads() {
              fetchCalls.set(this.id, (fetchCalls.get(this.id) ?? 0) + 1);
              await barrier.promise;
              return {
                leads: [lead(`${this.id}-lead`, 'Synthetic LiveWhale Lead')],
                liveWhaleProgress: {
                  expectedVersion: this.expectedVersion,
                  progress: { ...initialLiveWhaleProgress('2026-12-01'), complete: true, termIndex: 3 },
                },
              };
            },
          };
          source.label = label;
          return source;
        };

        const makeOrdinarySources = suffix => [
          { id: 'fixed-fixture', url: 'https://fixture.edu/fixed', fetchLeads: async () => [
            lead('fixed-fixture-lead', 'Synthetic Fixed Lead'),
          ] },
          { id: 'campus-fixture', campusId: '123456', campusName: 'Synthetic College',
            url: 'https://fixture.edu/campus', fetchLeads: async () => [
              lead('campus-fixture-lead', 'Synthetic Campus Lead'),
            ] },
          { id: `failing-fixture-${suffix}`, url: 'https://fixture.edu/failure',
            fetchLeads: async () => { throw new Error('Synthetic refresh failure'); } },
        ];
        const makeSources = (health, label) => [
          makeBraveSource(health, label), makeLiveWhaleSource(label), ...makeOrdinarySources(label),
        ];

        await database(connection, async firstClient => database(connection, async secondClient => {
          const firstHealth = new Map();
          const secondHealth = new Map();
          const firstRun = refreshSources(scoped(firstClient), makeSources(firstHealth, 'first'));
          const secondRun = refreshSources(scoped(secondClient), makeSources(secondHealth, 'second'));
          await reserved.promise;

          const attemptRows = await scoped(setupDb).query(`
            SELECT id,last_attempt,last_success,error FROM ${quotedSchema}.source_health
            WHERE id='websearch-123456'
          `);
          assert.equal(attemptRows.rows.length, 1, 'only one Brave reservation creates the shared attempt row');
          assert.equal(attemptRows.rows[0].last_success, null);
          assert.equal(attemptRows.rows[0].error, 'attempt reserved');

          const progressRows = await scoped(setupDb).query(`
            SELECT version,progress,reservation_token FROM ${quotedSchema}.livewhale_progress
            WHERE campus_id='123456'
          `);
          barrier.resolve();
          const [firstResult, secondResult] = await Promise.all([firstRun, secondRun]);
          assert.equal(progressRows.rows.length, 1, 'only one LiveWhale lease initializes the campus row');
          assert.equal(progressRows.rows[0].version, 0, 'a denied lease does not advance progress');
          assert.ok(progressRows.rows[0].reservation_token, 'the winning lease remains held while fetch is pending');
          assert.equal(reservationSignals.filter(item => item.source === 'websearch-123456' && item.won).length, 1);
          assert.equal(reservationSignals.filter(item => item.source === 'websearch-123456' && !item.won).length, 1);
          assert.equal(reservationSignals.filter(item => item.source === 'livewhale-123456' && item.won).length, 1);
          assert.equal(reservationSignals.filter(item => item.source === 'livewhale-123456' && !item.won).length, 1);
          assert.equal(fetchCalls.get('websearch-123456') ?? 0, 1, 'the losing Brave reservation does not fetch');
          assert.equal(fetchCalls.get('livewhale-123456') ?? 0, 1, 'the losing LiveWhale lease does not fetch');

          assert.equal(firstResult.status, 'partial');
          assert.equal(secondResult.status, 'partial');
          for (const id of ['websearch-123456', 'livewhale-123456']) {
            const statuses = [firstResult, secondResult].map(result =>
              result.sources.find(item => item.source === id).status).sort();
            assert.deepEqual(statuses, ['ok', 'superseded'], `${id} has exactly one winning reservation`);
          }

          const saved = await scoped(setupDb).query(`
            SELECT id,status,discovery_source_id FROM ${quotedSchema}.records ORDER BY id
          `);
          assert.deepEqual(saved.rows.map(row => row.id), [
            'campus-fixture-lead', 'fixed-fixture-lead',
            'livewhale-123456-lead', 'websearch-123456-lead',
          ]);
          assert.ok(saved.rows.every(row => row.status === 'unresolved'));

          const healthRows = await scoped(setupDb).query(`
            SELECT id,last_attempt,last_success,error FROM ${quotedSchema}.source_health
            WHERE id LIKE 'websearch-%'
          `);
          const health = new Map(healthRows.rows.map(row => [row.id, row]));
          const oldMax = process.env.BRAVE_SEARCH_MAX_PER_REFRESH;
          process.env.BRAVE_SEARCH_MAX_PER_REFRESH = '1';
          try {
            const next = makeBraveCampusSearchSources({
              candidates: campuses, pilot, health, enabled: true, monthlyLimit: null,
              metrics: { queries: 0, pageRequests: 0, pageFailures: 0, budgetExhausted: false },
              deadline: Date.now() + 60_000, now: new Date(),
            });
            assert.equal(next[0].id, 'websearch-123457', 'FIFO advances beyond the completed contested campus');
          } finally {
            if (oldMax === undefined) delete process.env.BRAVE_SEARCH_MAX_PER_REFRESH;
            else process.env.BRAVE_SEARCH_MAX_PER_REFRESH = oldMax;
          }
        }));
      } finally {
        await setupDb.query(`DROP SCHEMA ${quotedSchema} CASCADE`);
      }
    });
  });
