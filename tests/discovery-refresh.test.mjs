import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { database } from '../scripts/db.mjs';
import { interleaveSourceFamilies, refreshSources } from '../scripts/discovery-refresh.mjs';
import { allUpcomingAutoDiscoveredLeads, upcomingAutoDiscoveredLeads } from '../scripts/upcoming-leads.mjs';

const connection = process.env.FINDER_TEST_RESEARCH_URL;

test('source-family scheduling interleaves later campus adapters with early providers', () => {
  assert.deepEqual(interleaveSourceFamilies([
    ['base-1', 'base-2'], ['involve-1', 'involve-2'], ['tribe-1'], ['ics-1'],
  ]), ['base-1', 'involve-1', 'tribe-1', 'ics-1', 'base-2', 'involve-2']);
});

test('upcoming discovery excludes manual archive notes and submitted reports', { skip: !connection }, async () => {
  await database(connection, async db => {
    const ids = ['upcoming-fixture-automated', 'upcoming-fixture-manual', 'upcoming-fixture-report'];
    try {
      await db.query(`INSERT INTO research.records (id,record_type,state,title,status,checked_at,source_url,discovery_source_id)
        VALUES ($1,'lead','CA','ProvenanceFixture Automated Hack','unresolved',now(),'https://fixture.edu/feed','fixture-feed'),
          ($2,'lead','CA','ProvenanceFixture Manual Note Hack','unresolved',now(),'https://fixture.edu/note',NULL),
          ($3,'lead','CA','ProvenanceFixture Submitted Hack','pending',now(),'https://fixture.edu/report',NULL)`, ids);
      const result = await upcomingAutoDiscoveredLeads(db, 'ProvenanceFixture');
      assert.deepEqual(result.rows.map(row => row.id), [ids[0]]);
    } finally {
      await db.query('DELETE FROM research.records WHERE id=ANY($1::text[])', [ids]);
    }
  });
});

test('upcoming discovery keyset reads more than 500 leads sharing one checked_at timestamp', { skip: !connection }, async () => {
  await database(connection, async db => {
    const prefix = `pagination-fixture-${randomUUID().replaceAll('-', '')}`;
    const title = `Pagination Fixture ${prefix}`;
    const ids = Array.from({ length: 501 }, (_, index) => `${prefix}-${String(index).padStart(3, '0')}`);
    const checkedAt = '2027-01-15T12:34:56.000Z';
    try {
      await db.query(`INSERT INTO research.records (id,record_type,state,title,status,checked_at,source_url,discovery_source_id)
        SELECT id,'lead','CA',$2,'unresolved',$3::timestamptz,'https://fixture.edu/pagination','pagination-fixture'
        FROM unnest($1::text[]) AS id`, [ids, title, checkedAt]);

      const result = await allUpcomingAutoDiscoveredLeads(db, title);
      assert.equal(result.more, false);
      assert.equal(result.rows.length, ids.length);
      assert.deepEqual(result.rows.map(row => row.id), ids);
      assert.ok(result.rows.every(row => new Date(row.checked_at).toISOString() === checkedAt));
    } finally {
      await db.query('DELETE FROM research.records WHERE id=ANY($1::text[])', [ids]);
    }
  });
});

test('interleaved campus sources persist leads when a base source fails', { skip: !connection }, async () => {
  await database(connection, async db => {
    const prefix = `cross-family-fixture-${randomUUID().replaceAll('-', '')}`;
    const failingId = `${prefix}-base`;
    const campusId = `${prefix}-campus`;
    const leadId = `${campusId}-lead`;
    const sources = interleaveSourceFamilies([
      [{
        id: failingId,
        url: 'https://base.fixture.test/calendar',
        fetchLeads: async () => { throw new Error('Synthetic base source failure'); },
      }],
      [{
        id: campusId,
        url: 'https://campus.fixture.test/calendar',
        fetchLeads: async () => [{
          id: leadId,
          title: 'Synthetic Campus Hackathon',
          state: 'CA',
          sourceUrl: 'https://campus.fixture.test/event',
          notes: 'Synthetic cross-family persistence fixture.',
          details: { startsOn: '2027-05-01' },
        }],
      }],
    ]);

    try {
      const result = await refreshSources(db, sources);
      assert.equal(result.status, 'partial');
      assert.deepEqual(result.sources.map(source => source.status), ['failed', 'ok']);

      const health = await db.query(
        'SELECT id,last_success,consecutive_failures,error FROM research.source_health WHERE id=ANY($1::text[]) ORDER BY id',
        [[failingId, campusId]],
      );
      assert.equal(health.rows.length, 2);
      const byId = new Map(health.rows.map(row => [row.id, row]));
      assert.equal(byId.get(failingId).last_success, null);
      assert.equal(byId.get(failingId).consecutive_failures, 1);
      assert.equal(byId.get(failingId).error, 'Synthetic base source failure');
      assert.ok(byId.get(campusId).last_success);
      assert.equal(byId.get(campusId).consecutive_failures, 0);

      const records = await db.query(
        'SELECT title,status,source_url,discovery_source_id FROM research.records WHERE id=$1', [leadId],
      );
      assert.deepEqual(records.rows, [{
        title: 'Synthetic Campus Hackathon', status: 'unresolved',
        source_url: 'https://campus.fixture.test/event', discovery_source_id: campusId,
      }]);
    } finally {
      await db.query('DELETE FROM research.records WHERE id=$1', [leadId]);
      await db.query('DELETE FROM research.source_health WHERE id=ANY($1::text[])', [[failingId, campusId]]);
    }
  });
});

test('refresh persists an undated campus series as an unresolved source-attributed lead', { skip: !connection }, async () => {
  await database(connection, async db => {
    const suffix = randomUUID().replaceAll('-', '');
    const sourceId = `undated-campus-fixture-${suffix}`;
    const leadId = `${sourceId}-series-${suffix}`;
    const seriesKey = `${sourceId}-stable-series-key`;
    const sourceUrl = 'https://campus.fixture.edu/events/calendar';
    const organizerCandidate = 'https://campus.fixture.edu/events/hackathon-series';
    const source = {
      id: sourceId,
      url: sourceUrl,
      fetchLeads: async () => [{
        id: leadId,
        title: 'Fixture Hackathon Series',
        state: 'CA',
        sourceUrl,
        notes: 'Official campus page identifies a hackathon series but publishes no start date.',
        details: { startsOn:null, endsOn:null, organizerCandidate, seriesKey, undatedSeries:true },
      }],
    };
    try {
      assert.equal((await refreshSources(db, [source])).status, 'ok');
      const saved = await db.query(`SELECT status, source_url, discovery_source_id, details
        FROM research.records WHERE id=$1`, [leadId]);
      assert.deepEqual(saved.rows, [{
        status:'unresolved', source_url:sourceUrl, discovery_source_id:sourceId,
        details:{ startsOn:null, endsOn:null, organizerCandidate, seriesKey, undatedSeries:true },
      }]);
    } finally {
      await db.query('DELETE FROM research.records WHERE id=$1', [leadId]);
      await db.query('DELETE FROM research.source_health WHERE id=$1', [sourceId]);
    }
  });
});

test('discovery refresh saves successful sources, tracks failures and preserves reviewed leads', { skip: !connection }, async () => {
  await database(connection, async db => {
    const lead = {
      id: 'refresh-fixture-success-hacks',
      title: 'Fixture Hacks',
      state: 'CA',
      notes: 'Check the organizer.',
      sourceUrl: 'https://fixturehacks.org/event?utm_source=fixture#registration',
      details: { startsOn: '2027-04-01', organizerCandidate: 'https://fixturehacks.org/' },
    };
    const working = {
      id: 'refresh-fixture-success',
      url: 'https://fixturehacks.org/calendar',
      campusId: 'refresh-fixture-campus',
      campusName: 'Fixture College',
      fetchLeads: async () => [lead],
    };
    const flaky = {
      id: 'refresh-fixture-flaky',
      url: 'https://example.org/calendar',
      allowEmpty: true,
      fetchLeads: async () => [],
    };
    const sourceHealth = async id => (await db.query(
      'SELECT last_success, consecutive_failures, error FROM research.source_health WHERE id=$1', [id],
    )).rows[0];
    const records = async () => (await db.query(
      'SELECT title, source_url, status, details, campus_id, aliases, discovery_source_id FROM research.records WHERE id=$1', [lead.id],
    )).rows;

    await db.query(`INSERT INTO research.campuses (id,name,state,institution_type,dataset_year)
      VALUES ($1,$2,'CA','two-year',2025)`, [working.campusId, working.campusName]);
    try {
      assert.equal((await refreshSources(db, [flaky])).status, 'ok');
      const manualCollision = working.id + '-manual';
      try {
        await db.query(`INSERT INTO research.records
          (id,record_type,title,status,checked_at,details)
          VALUES ($1,'lead','Manual archive','unresolved','2026-01-01T00:00:00Z','{"startsOn":"2027-01-12"}')`,
        [manualCollision]);
        await refreshSources(db, [{
          ...working,
          fetchLeads: async () => [{ ...lead, id:manualCollision }],
        }]);
        const withdrawal = await refreshSources(db, [{
          ...working,
          fetchLeads: async () => ({ leads: [], withdrawnIds: [manualCollision] }),
        }]);
        assert.equal(withdrawal.sources[0].withdrawn, 0);
        const saved = (await db.query(
          'SELECT title,status,details,discovery_source_id FROM research.records WHERE id=$1',[manualCollision],
        )).rows[0];
        assert.deepEqual(saved, {
          title:'Manual archive', status:'unresolved', details:{ startsOn:'2027-01-12' }, discovery_source_id:null,
        });
      } finally {
        await db.query('DELETE FROM research.records WHERE id=$1',[manualCollision]);
      }
      let healthy = await sourceHealth(flaky.id);
      assert.ok(healthy.last_success);

      const unsupported = await refreshSources(db, [{ ...flaky, fetchLeads: async () => ({ leads: [], unsupported: true }) }]);
      assert.equal(unsupported.sources[0].status, 'unsupported');
      assert.deepEqual(await sourceHealth(flaky.id), { ...healthy, error: 'unsupported' });
      await refreshSources(db, [flaky]);
      healthy = await sourceHealth(flaky.id);

      const failing = { ...flaky, fetchLeads: async () => { throw new Error('Fixture timeout'); } };
      const partial = await refreshSources(db, [working, failing]);
      assert.equal(partial.status, 'partial');
      assert.deepEqual(partial.sources.map(item => item.status), ['ok', 'failed']);
      assert.deepEqual(await sourceHealth(flaky.id), { ...healthy, consecutive_failures: 1, error: 'Fixture timeout' });
      assert.deepEqual(await records(), [{
        title: lead.title, source_url: 'https://fixturehacks.org/event', status: 'unresolved', details: lead.details,
        campus_id: working.campusId, aliases: working.campusName, discovery_source_id: working.id,
      }]);

      assert.equal((await refreshSources(db, [working, flaky])).status, 'ok');
      assert.equal((await sourceHealth(flaky.id)).consecutive_failures, 0);
      assert.equal((await records()).length, 1);
      await refreshSources(db, [{
        ...working, fetchLeads: async () => [{ ...lead, details: { startsOn: '2027-04-02' } }],
      }]);
      assert.deepEqual((await records())[0].details, { ...lead.details, startsOn: '2027-04-02' });

      const empty = { ...working, allowEmpty: true, fetchLeads: async () => [] };
      await refreshSources(db, [empty]);
      assert.equal((await records())[0].status, 'unresolved');
      const withdrawal = {
        ...working,
        fetchLeads: async () => ({ leads: [lead], withdrawnIds: [lead.id] }),
      };
      assert.equal((await refreshSources(db, [withdrawal])).sources[0].withdrawn, 1);
      assert.equal((await records())[0].status, 'withdrawn');
      await refreshSources(db, [working]);
      assert.equal((await records())[0].status, 'unresolved');

      const corrupted = {
        ...working,
        fetchLeads: async () => [{ ...lead, details: { bad: '\u0000' } }],
      };
      const previousWorkingHealth = await sourceHealth(working.id);
      const invalid = await refreshSources(db, [corrupted, flaky]);
      assert.deepEqual(invalid.sources.map(item => item.status), ['failed', 'ok']);
      const failedWriteHealth = await sourceHealth(working.id);
      assert.equal(Date.parse(failedWriteHealth.last_success), Date.parse(previousWorkingHealth.last_success));
      assert.equal(failedWriteHealth.consecutive_failures, previousWorkingHealth.consecutive_failures + 1);
      assert.equal((await records())[0].status, 'unresolved');

      await db.query("UPDATE research.records SET status='verified' WHERE id=$1", [lead.id]);
      await refreshSources(db, [{ ...working, fetchLeads: async () => [{ ...lead, title: 'Updated title' }] }]);
      assert.equal((await records())[0].title, lead.title);
      assert.equal((await records())[0].status, 'verified');
      assert.equal((await refreshSources(db, [withdrawal])).sources[0].withdrawn, 0);
      assert.equal((await records())[0].status, 'verified');
    } finally {
      await db.query('DELETE FROM research.records WHERE id=$1', [lead.id]);
      await db.query('DELETE FROM research.campuses WHERE id=$1', [working.campusId]);
      await db.query('DELETE FROM research.source_health WHERE id=ANY($1::text[])', [[working.id, flaky.id]]);
    }
  });
});

test('a failed refresh preserves the same source lead payload, timestamp, and provenance', { skip: !connection }, async () => {
  await database(connection, async db => {
    const sourceId = `same-source-failure-${randomUUID().replaceAll('-', '')}`;
    const leadId = `${sourceId}-lead`;
    const source = {
      id: sourceId,
      url: 'https://same-source.fixture.test/calendar',
      campusId: 'same-source-fixture-campus',
      campusName: 'Same Source Fixture College',
      fetchLeads: async () => [{
        id: leadId,
        title: 'Same Source Fixture Hackathon',
        state: 'CA',
        sourceUrl: 'https://same-source.fixture.test/event',
        notes: 'Synthetic same-source failure preservation fixture.',
        details: { startsOn: '2027-06-01', organizerCandidate: 'https://same-source.fixture.test/' },
      }],
    };
    try {
      assert.equal((await refreshSources(db, [source])).status, 'ok');
      const before = (await db.query('SELECT * FROM research.records WHERE id=$1', [leadId])).rows[0];
      assert.ok(before);
      assert.equal(before.status, 'unresolved');
      assert.equal(before.discovery_source_id, sourceId);

      const failed = await refreshSources(db, [{
        ...source,
        fetchLeads: async () => { throw new Error('Synthetic network timeout'); },
      }]);
      assert.equal(failed.status, 'failed');
      assert.deepEqual(failed.sources.map(item => item.status), ['failed']);
      assert.deepEqual((await db.query('SELECT * FROM research.records WHERE id=$1', [leadId])).rows[0], before);

      const health = (await db.query(
        'SELECT consecutive_failures,error FROM research.source_health WHERE id=$1', [sourceId],
      )).rows[0];
      assert.deepEqual(health, { consecutive_failures: 1, error: 'Synthetic network timeout' });
    } finally {
      await db.query('DELETE FROM research.records WHERE id=$1', [leadId]);
      await db.query('DELETE FROM research.source_health WHERE id=$1', [sourceId]);
    }
  });
});

test('discovery commits a finished source while another source is still fetching', { skip: !connection }, async () => {
  await database(connection, async db => {
    let finishSlow;
    let slowStarted;
    const started = new Promise(resolve => { slowStarted = resolve; });
    const slowResult = new Promise(resolve => { finishSlow = resolve; });
    const source = {
      id: 'refresh-fixture-early',
      url: 'https://fixturehacks.org/calendar',
      fetchLeads: async () => [{
        id: 'refresh-fixture-early-hackathon', title: 'Fixture Early Hackathon', state: 'CA',
        sourceUrl: 'https://fixturehacks.org/event', notes: 'Synthetic lead for source persistence.',
        details: { startsOn: '2027-05-01' },
      }],
    };
    const slow = {
      id: 'refresh-fixture-slow',
      url: 'https://fixturehacks.org/slow',
      allowEmpty: true,
      fetchLeads: async () => { slowStarted(); return slowResult; },
    };
    let running;
    try {
      running = refreshSources(db, [source, slow]);
      await started;
      const saved = await database(connection, async observer => {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const { rowCount } = await observer.query('SELECT 1 FROM research.records WHERE id=$1', [source.id + '-hackathon']);
          if (rowCount === 1) return true;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        return false;
      });
      assert.equal(saved, true, 'completed source should be committed before the slow source finishes');
    } finally {
      finishSlow([]);
      if (running) await running;
      await db.query('DELETE FROM research.records WHERE id=$1', [source.id + '-hackathon']);
      await db.query('DELETE FROM research.source_health WHERE id=ANY($1::text[])', [[source.id, slow.id]]);
    }
  });
});
