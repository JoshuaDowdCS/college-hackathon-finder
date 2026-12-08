import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import app from '../src/app.mjs';
import { database } from '../scripts/db.mjs';
import { publishCatalog } from '../scripts/catalog-write.mjs';
import { fixtureEdition } from '../fixtures/edition.mjs';

test('publication, recovery, search, statuses, detail, sitemap and private reports', {skip: !process.env.FINDER_TEST_OWNER_URL}, async () => {
  const owner = process.env.FINDER_TEST_OWNER_URL;
  const origin = 'https://finder.local';
  const env = {
    CATALOG_READ_URL:process.env.FINDER_TEST_READ_URL, REPORT_INTAKE_URL:process.env.FINDER_TEST_INTAKE_URL,
    SITE_ORIGIN:origin, FORM_SECRET:'ci-development-secret-not-for-deployment',
  };
  const edition = fixtureEdition();
  const publish = rows => database(process.env.FINDER_TEST_PUBLISH_URL,db => publishCatalog(db,rows,[]));
  const stale = fixtureEdition({id:'stale-edition',edition_key:'stale-edition',name:'Stale Fixture',
    registration_checked_at:'2020-01-01T00:00:00Z'});
  const cancelled = fixtureEdition({id:'cancelled-edition',edition_key:'cancelled-edition',name:'Cancelled Fixture',event_status:'cancelled'});
  await database(owner,db => db.query('TRUNCATE catalog.editions,intake.reports'));
  const records = [edition,stale,cancelled];
  assert.equal((await publish(records)).changed,3);
  assert.equal((await publish(records)).changed,0);
  await assert.rejects(publish([{...edition,name:'Replacement'}, {...stale,id:'identity-collision'}]));
  await assert.rejects(publish([{...edition,private_data:'blocked'}]));
  const get = path => app.request(origin+path, {}, env);
  const filtered = await get('/?q=Fixturethon&state=CA&format=in-person&status=open');
  assert.equal(filtered.status,200);
  const body = await filtered.text();
  assert.match(body,/Fixture Hacks/);
  assert.doesNotMatch(body,/Stale Fixture|Cancelled Fixture|Replacement/);
  const detail = await get('/events/'+edition.id);
  assert.match(await detail.text(),/https:\/\/fixturehacks\.org\/apply/);
  assert.match(await (await get('/events/stale-edition')).text(),/Needs rechecking/);
  assert.match(await (await get('/events/cancelled-edition')).text(),/Cancelled/);
  assert.match(await (await get('/sitemap.xml')).text(),/fixture-hacks-edition-1/);
  assert.equal((await get('/healthz')).status,200);

  async function report(path, fields) {
    const form = await (await get(path)).text();
    const token = /name="token" value="([^"]+)"/.exec(form)?.[1];
    assert.ok(token,form);
    const submit = () => app.request(origin+path,{method:'POST',
      headers:{Origin:origin,'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({token,...fields})},env);
    assert.equal((await submit()).status,202);
    assert.equal((await submit()).status,202);
  }
  await report('/submit',{name:'A newly reported fixture',campus:'Fixture College',source_url:'https://fixturehacks.org/'});
  await report('/events/'+edition.id+'/correction',{field:'deadline',proposed:'Proposed later deadline',source_url:'https://fixturehacks.org/'});
  await database(owner,async db => {
    assert.equal((await db.query('SELECT count(*)::int AS count FROM intake.reports')).rows[0].count,2);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM catalog.editions')).rows[0].count,3);
  });
  const directory = await (await get('/?scope=all')).text();
  assert.doesNotMatch(directory,/A newly reported fixture|Proposed later deadline/);
  if (process.env.FINDER_TEST_RESEARCH_URL) {
    const state = await mkdtemp(join(tmpdir(),'finder-test-'));
    const toolEnv = {...process.env,FINDER_STATE_ROOT:state,REPORT_MODERATOR_URL:process.env.FINDER_TEST_MODERATOR_URL,
      RESEARCH_DATABASE_URL:process.env.FINDER_TEST_RESEARCH_URL, CATALOG_PUBLISH_URL:process.env.FINDER_TEST_PUBLISH_URL };
    const run = (script,...args) => execFileSync(process.execPath,[script,...args],{env:toolEnv,encoding:'utf8'});
    try {
      await database(toolEnv.RESEARCH_DATABASE_URL,db => db.query(
        'TRUNCATE research.audit,research.records,research.reviewed_editions,research.report_queue'));
      execFileSync('python3',['ops/scheduler.py','--state-root',state,'init']);
      for (const id of [edition.id,stale.id,cancelled.id]) {
        await report('/events/'+id+'/correction',{field:'event_status',proposed:'Recheck cancellation status',source_url:'https://fixturehacks.org/'});
      }
      assert.equal(JSON.parse(run('scripts/moderate.mjs')).fetched,5);
      assert.equal(JSON.parse(run('scripts/moderate.mjs')).fetched,0);
      assert.match(await readFile(join(state,'BACKLOG.md'),'utf8'),/recurring-correction-event-status/);
      execFileSync('python3',['-c',"from pathlib import Path; import sys; from ops import scheduler; root=Path(sys.argv[1]); assert len(scheduler.task_queue(root,scheduler.control_data(root))) == 6",state],{
        env:{...process.env,PYTHONPATH:join(process.cwd(),'ops')},
      });
      const {fingerprint} = await database(toolEnv.RESEARCH_DATABASE_URL,async db => (
        await db.query("SELECT fingerprint FROM research.report_queue WHERE payload->>'field'='deadline'")
      ).rows[0]);
      const updated = {...edition, deadline_on:edition.starts_on};
      const reviewed = join(state,'reviewed.json');
      await writeFile(reviewed,JSON.stringify([{edition:updated,reason:'Organizer confirmed an extension',
        source_url:updated.organizer_url,report_fingerprint:fingerprint}]));
      run('scripts/reviewed.mjs',reviewed);
      run('scripts/reviewed.mjs',reviewed);
      await writeFile(reviewed,JSON.stringify([{edition:{...updated,name:'An unrelated second revision'},
        reason:'This is a separate change',source_url:updated.organizer_url,report_fingerprint:fingerprint}]));
      assert.throws(() => run('scripts/reviewed.mjs',reviewed),/Report already resolved/);
      await database(toolEnv.RESEARCH_DATABASE_URL,async db => {
        assert.equal((await db.query('SELECT state FROM research.report_queue WHERE fingerprint=$1',[fingerprint])).rows[0].state,'verified');
        assert.equal((await db.query('SELECT count(*)::int AS count FROM research.audit WHERE report_fingerprint=$1',[fingerprint])).rows[0].count,1);
      });
      assert.equal(JSON.parse(run('scripts/publish.mjs')).changed,1);
      assert.equal(JSON.parse(run('scripts/publish.mjs')).changed,0);
      assert.equal((await database(owner,db => db.query('SELECT deadline_on::text FROM catalog.editions WHERE id=$1',[edition.id]))).rows[0].deadline_on,updated.deadline_on);
    } finally {
      await rm(state,{recursive:true,force:true});
    }
  }

  await assert.rejects(database(env.CATALOG_READ_URL,db=>db.query('SELECT * FROM intake.reports')), {code:'42501'});
  await assert.rejects(database(env.REPORT_INTAKE_URL,db=>db.query('SELECT * FROM intake.reports')), {code:'42501'});
});

test('verified CLI start-date windows and directory timed deadlines', {skip: !process.env.FINDER_TEST_OWNER_URL}, async () => {
  const timed = fixtureEdition({id:'timed-fixture',edition_key:'timed-fixture',name:'Timed Fixture'});
  timed.deadline_at = `${timed.deadline_on}T20:00:00.000Z`;
  timed.time_zone = 'America/Los_Angeles';
  const dated = (id, starts, ends, verification = 'verified') => fixtureEdition({
    id,edition_key:id,name:'Window Fixture',starts_on:starts,ends_on:ends,
    deadline_on:null,registration:'unknown',verification,
  });
  await database(process.env.FINDER_TEST_PUBLISH_URL,db => publishCatalog(db,[
    timed,
    dated('before-window','2020-02-01','2020-02-02'),
    dated('first-in-window','2020-02-02',null),
    dated('last-in-window','2020-02-03','2020-02-04'),
    dated('unverified-in-window','2020-02-03',null,'lead'),
    dated('after-window','2020-02-04',null),
  ],[]));
  const env = {CATALOG_READ_URL:process.env.FINDER_TEST_READ_URL};
  const directory = await app.request('https://finder.local/?q=Timed+Fixture',{},env);
  assert.equal(directory.status,200);
  assert.ok((await directory.text()).includes(`datetime="${timed.deadline_at}"`));

  const upcoming = (...args) => JSON.parse(execFileSync('npm',['run','--silent','upcoming','--',...args],{
    env:{...process.env,...env},encoding:'utf8',
  })).events;
  assert.deepEqual(upcoming('Window Fixture'),[]);
  assert.deepEqual(upcoming('Window Fixture','--from','2020-02-02','--through','2020-02-03').map(event => event.id),
    ['first-in-window','last-in-window']);
  assert.deepEqual(upcoming('--through','2020-02-02','Window Fixture').map(event => event.id),
    ['before-window','first-in-window']);
  assert.deepEqual(upcoming('--from','2020-02-03','Window Fixture').map(event => event.id),
    ['last-in-window','after-window']);
  assert.equal(upcoming('Timed Fixture')[0].deadline,timed.deadline_at);
});

test('upcoming CLI includes only dated automated leads when requested', {
  skip: !process.env.FINDER_TEST_OWNER_URL || !process.env.FINDER_TEST_RESEARCH_URL,
}, async () => {
  const research = process.env.FINDER_TEST_RESEARCH_URL;
  const ids = ['fixture-auto-dated', 'fixture-auto-undated', 'fixture-manual', 'fixture-report', 'fixture-withdrawn', 'fixture-auto-older'];
  try {
    await database(research, db => db.query(`
      INSERT INTO research.records (id,record_type,title,source_url,status,checked_at,details,discovery_source_id)
      VALUES
        ($1,'lead','Provenance Fixture','https://calendar.example.org/dated','unresolved','2026-02-01T00:00:00.000002Z','{"startsOn":"2020-02-02"}','fixture-auto'),
        ($2,'lead','Provenance Fixture','https://calendar.example.org/undated','unresolved','2026-02-01T00:00:00.000001Z','{}','fixture-auto'),
        ($3,'lead','Provenance Fixture','https://calendar.example.org/manual','unresolved',now(),'{"startsOn":"2020-02-02"}',NULL),
        ($4,'lead','Provenance Fixture','https://calendar.example.org/report','pending',now(),'{"startsOn":"2020-02-02"}',NULL),
        ($5,'lead','Provenance Fixture','https://calendar.example.org/canceled','withdrawn',now(),'{"startsOn":"2020-02-02"}','fixture-auto'),
        ($6,'lead','Provenance Fixture','https://calendar.example.org/older','unresolved','2026-01-31T11:00:00Z','{"startsOn":"2020-02-04"}','fixture-auto')
    `, ids));

    const { allUpcomingAutoDiscoveredLeads } = await import('../scripts/upcoming-leads.mjs');
    const result = await database(research, async db => {
      await db.query("SET DateStyle TO 'SQL, DMY'");
      await db.query("SET TIME ZONE 'America/Los_Angeles'");
      return allUpcomingAutoDiscoveredLeads(db,'Provenance Fixture',{batchSize:1});
    });
    assert.deepEqual(result.rows.map(row => row.id),[ids[0],ids[1],ids[5]]);

    const output = JSON.parse(execFileSync(process.execPath,[
      'scripts/upcoming.mjs','--include-leads','--through','2020-02-02','Provenance Fixture',
    ],{
      env:{...process.env,CATALOG_READ_URL:process.env.FINDER_TEST_READ_URL,RESEARCH_DATABASE_URL:research},
      encoding:'utf8',
    }));
    assert.deepEqual(output.events,[]);
    assert.equal(output.discovery.counts.undatedArchiveLeads,1);
    assert.deepEqual(output.discovery.leadCandidates.map(lead => lead.id),[ids[0]]);
    assert.equal(output.discovery.window.from,null);
    assert.equal(output.discovery.window.through,'2020-02-02');
  } finally {
    await database(research, db => db.query('DELETE FROM research.records WHERE id=ANY($1::text[])',[ids]));
  }
});

test('manual archive updates cannot replace automated discovery content', {
  skip: !process.env.FINDER_TEST_RESEARCH_URL,
}, async () => {
  const research = process.env.FINDER_TEST_RESEARCH_URL;
  const temp = await mkdtemp(join(tmpdir(),'finder-archive-note-'));
  const archive = join(temp,'note.json');
  const id = 'archive-collision-fixture';
  try {
    await database(research, db => db.query(`
      INSERT INTO research.records (id,record_type,title,status,checked_at,discovery_source_id)
      VALUES ($1,'lead','Automated title','unresolved','2026-01-01T00:00:00Z','fixture-source')
    `,[id]));
    await writeFile(archive,JSON.stringify([{
      id, record_type:'lead', title:'Manual title', notes:'Manual archive note',
      status:'unresolved', checked_at:'2026-02-01T00:00:00Z',
    }]));
    assert.throws(() => execFileSync(process.execPath,['scripts/archive-note.mjs',archive],{
      env:{...process.env,RESEARCH_DATABASE_URL:research}, encoding:'utf8', stdio:'pipe',
    }),/Archive note ID belongs to an automated source/);
    const saved = await database(research, async db => (await db.query(
      'SELECT title,discovery_source_id FROM research.records WHERE id=$1',[id],
    )).rows[0]);
    assert.deepEqual(saved,{title:'Automated title',discovery_source_id:'fixture-source'});
  } finally {
    await database(research, db => db.query('DELETE FROM research.records WHERE id=$1',[id]));
    await rm(temp,{recursive:true,force:true});
  }
});

test('refresh withdraws legacy campus event IDs for the originating feed or page only', {
  skip: !process.env.FINDER_TEST_READ_URL || !process.env.FINDER_TEST_RESEARCH_URL,
}, async () => {
  const { makeCampusIcsSource } = await import('../scripts/adapters/campus-ical.mjs');
  const { refreshSources } = await import('../scripts/discovery-refresh.mjs');
  const research = process.env.FINDER_TEST_RESEARCH_URL;
  const sourceId = 'ics-auto-900001';
  const homepage = 'https://legacyfixture.edu/';
  const firstFeed = homepage + 'first.rss';
  const secondFeed = homepage + 'second.rss';
  const legacyId = identifier => sourceId + '-' + createHash('sha256').update(identifier).digest('hex').slice(0,24);
  const rssId = legacyId('/events/legacy-rss-hackathon');
  const jsonLdId = legacyId('#legacy-hackathon');
  const microdataId = legacyId('Legacy Fixture Hackathon|2028-01-04');
  const activeMicrodata = '<div itemscope itemtype="https://schema.org/Event"><meta itemprop="name" content="Legacy Fixture Hackathon"><time itemprop="startDate" datetime="2028-01-04"></time></div>';
  const canceledJsonLdFallback = '<script type="application/ld+json">{"@type":"Event","name":"Legacy Fixture Hackathon","startDate":"2028-01-04","eventStatus":"https://schema.org/EventCancelled"}</script>';
  const cancelledRss = '<rss><item><link>/events/legacy-rss-hackathon</link><title>Legacy Fixture Hackathon</title><status>cancelled</status></item></rss>';
  const cancelledJsonLd = '<script type="application/ld+json">{"@type":"Event","@id":"#legacy-hackathon","name":"Legacy Fixture Hackathon","eventStatus":"https://schema.org/EventCancelled"}</script>';
  const config = {
    id:sourceId,campusId:'900001',campusName:'Legacy Fixture College',homepage,state:'CA',timeZone:'America/Los_Angeles',
  };
  const upcoming = () => JSON.parse(execFileSync(process.execPath,[
    'scripts/upcoming.mjs','--include-leads','--from','2028-01-01','--through','2028-02-01','Legacy Fixture Hackathon',
  ],{
    env:{...process.env,CATALOG_READ_URL:process.env.FINDER_TEST_READ_URL,RESEARCH_DATABASE_URL:research},
    encoding:'utf8',
  })).discovery.leadCandidates.map(lead => lead.id);
  try {
    await database(research, db => db.query(`
      INSERT INTO research.records (id,record_type,title,notes,source_url,status,checked_at,details,discovery_source_id)
      VALUES
        ($1,'lead','Legacy Fixture Hackathon','Campus public event feed lead. Confirm event details with the organizer.',$3,'unresolved','2026-01-01T00:00:00Z','{"startsOn":"2028-01-02","organizerCandidate":"https://legacyfixture.edu/events/legacy-rss-hackathon"}',$5),
        ($2,'lead','Legacy Fixture Hackathon','Campus event page lead. Confirm event details with the organizer.',$4,'unresolved','2026-01-01T00:00:00Z','{"startsOn":"2028-01-03"}',$5),
        ($6,'lead','Legacy Fixture Hackathon','Campus event page lead. Confirm event details with the organizer.',$4,'unresolved','2026-01-01T00:00:00Z','{"startsOn":"2028-01-04"}',$5)
    `,[rssId,jsonLdId,firstFeed,homepage,sourceId,microdataId]));
    const wrongFeed = makeCampusIcsSource(config, {
      fetchPage:async () => `<a href="${secondFeed}">RSS</a>`,
      fetchFeed:async () => cancelledRss,
    });
    const wrong = await database(research,db => refreshSources(db,[wrongFeed]));
    assert.equal(wrong.sources[0].withdrawn,0);
    assert.deepEqual(upcoming(),[rssId,jsonLdId,microdataId]);

    const originalFeed = makeCampusIcsSource(config, {
      fetchPage:async () => `<a href="${firstFeed}">RSS</a>`,
      fetchFeed:async () => cancelledRss,
    });
    const setRssOrganizer = url => database(research,db => db.query(`
      UPDATE research.records SET details=jsonb_set(details,'{organizerCandidate}',to_jsonb($2::text))
      WHERE id=$1
    `,[rssId,url]));
    await setRssOrganizer(homepage + 'events/unrelated-hackathon');
    const wrongOrganizer = await database(research,db => refreshSources(db,[originalFeed]));
    assert.equal(wrongOrganizer.sources[0].withdrawn,0);
    assert.deepEqual(upcoming(),[rssId,jsonLdId,microdataId]);
    await setRssOrganizer(homepage + 'events/legacy-rss-hackathon');

    const originalSources = makeCampusIcsSource(config, {
      fetchPage:async () => `<a href="${firstFeed}">RSS</a>${cancelledJsonLd}${activeMicrodata}${canceledJsonLdFallback}`,
      fetchFeed:async () => cancelledRss,
    });
    const correct = await database(research,db => refreshSources(db,[{
      ...originalSources,
      fetchLeads:() => originalSources.fetchLeads(new Date('2028-01-01T12:00:00Z')),
    }]));
    assert.equal(correct.sources[0].withdrawn,2);
    assert.deepEqual(upcoming(),[microdataId]);
  } finally {
    await database(research, async db => {
      await db.query('DELETE FROM research.records WHERE id=ANY($1::text[])',[[rssId,jsonLdId,microdataId]]);
      await db.query('DELETE FROM research.source_health WHERE id=$1',[sourceId]);
    });
  }
});
