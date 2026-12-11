import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { parseMlh } from '../scripts/adapters/mlh.mjs';
import { editionModel, publicUrl } from '../src/model.mjs';
import { fixtureEdition } from '../fixtures/edition.mjs';
import { editions, options } from '../src/catalog.mjs';
import { combineDiscovery } from '../scripts/discovery-results.mjs';
import { allUpcomingAutoDiscoveredLeads, upcomingAutoDiscoveredLeads } from '../scripts/upcoming-leads.mjs';

test('MLH adapter returns only discovery leads and detects missing or empty data', async () => {
  const leads = parseMlh(await readFile(new URL('../fixtures/mlh.html', import.meta.url),'utf8'));
  assert.equal(leads.length,1);
  assert.equal(leads[0].id,'mlh-2027-fixture-hacks');
  assert.equal(leads[0].details.organizerCandidate,'https://fixturehacks.org/');
  assert.equal('verification' in leads[0],false);
  assert.throws(() => parseMlh('<html></html>'),/absent/);
  assert.throws(() => parseMlh('<script data-page="app" type="application/json">{"props":{"upcomingEvents":[]}}</script>'),/count/);
});
test('upcoming catalog query uses shared status logic and only selects verified future editions', async () => {
  let sql = '';
  let bindings = [];
  const db = {query:async (statement,args) => {
    sql = statement;
    bindings = args;
    return {rows:[]};
  }};
  await editions(db,{...options({verification:'verified',sort:'event'}),upcoming:true,includeEvidence:true});
  assert.match(sql,/starts_on >= current_date/);
  assert.match(sql,/verification=\$1/);
  assert.match(sql,/effective_status/);
  assert.match(sql,/deadline_at,time_zone,organizer_url,application_url,sources,aliases/);
  assert.ok(bindings.includes('verified'));
});
test('explicit CLI dates must be valid and ordered', () => {
  for (const args of [
    ['--from'],
    ['--through','2020-02-30'],
    ['--from','0000-01-01'],
    ['--through','0000-02-29'],
    ['--from','2020-02-02','--through','2020-02-01'],
  ]) {
    const result = spawnSync(process.execPath,['scripts/upcoming.mjs',...args],{
      env:{...process.env,CATALOG_READ_URL:''},encoding:'utf8',
    });
    assert.equal(result.status,1);
    assert.match(result.stderr,/Error: (Usage:|--from must be on or before --through)/);
  }
});
test('upcoming archive search filters to auto-discovered lead records', async () => {
  let sql = '';
  let bindings = [];
  const db = {query:async (statement,args) => {
    sql = statement;
    bindings = args;
    return {rows:[{id:'auto-lead',discovery_source_id:'refresh-fixture'}]};
  }};
  const result = await upcomingAutoDiscoveredLeads(db,'calendar hack');
  assert.match(sql,/record_type='lead'/);
  assert.match(sql,/status IN \('unresolved','pending'\)/);
  assert.match(sql,/discovery_source_id IS NOT NULL/);
  assert.match(sql,/document @@ websearch_to_tsquery/);
  assert.match(sql,/ORDER BY records\.checked_at DESC,id LIMIT \$2/);
  assert.deepEqual(bindings,['calendar hack',501]);
  assert.deepEqual(result,{rows:[{id:'auto-lead',discovery_source_id:'refresh-fixture'}],more:false,nextCursor:null});
});
test('upcoming archive iteration retrieves every lead through bounded deterministic keyset batches', async () => {
  const all = Array.from({length:1001},(_,i) => ({id:`synthetic-${i}`,checked_at:new Date(1_800_000_000_000-i).toISOString()}));
  const seen = [];
  const db = {query:async (sql,args) => {
    assert.match(sql,/ORDER BY records\.checked_at DESC,id LIMIT/);
    const limit = args.at(-1);
    const cursorId = args.length > 1 ? args.at(-2) : null;
    const cursor = cursorId ? all.findIndex(row => row.id === cursorId) : -1;
    const page = all.slice(cursor + 1, cursor + 1 + limit);
    seen.push(page.length);
    return {rows:page};
  }};
  const result = await allUpcomingAutoDiscoveredLeads(db,'', {batchSize:400});
  assert.equal(result.rows.length,1001);
  assert.equal(result.rows[1000].id,'synthetic-1000');
  assert.deepEqual(seen,[401,401,201]);
  assert.equal(result.more,false);
});
test('upcoming archive keyset keeps ascending IDs with tied checked timestamps', async () => {
  const checkedAt = '2027-01-01T00:00:00.000Z';
  const all = Array.from({length:7},(_,i) => ({id:`tied-${String(i).padStart(2,'0')}`,checked_at:checkedAt}));
  const db = {query:async (sql,args) => {
    if (args.length > 1) {
      assert.match(sql,/checked_at < \$1::timestamptz OR\s*\(checked_at = \$1::timestamptz AND id > \$2::text\)/);
    }
    const limit = args.at(-1);
    const cursorId = args.length > 1 ? args.at(-2) : null;
    const cursor = cursorId ? all.findIndex(row => row.id === cursorId) : -1;
    return {rows:all.slice(cursor + 1,cursor + 1 + limit)};
  }};
  const result = await allUpcomingAutoDiscoveredLeads(db,'',{batchSize:2});
  assert.deepEqual(result.rows.map(row => row.id),all.map(row => row.id));
  assert.equal(result.more,false);
});
test('discovery results scope dated leads, label undated leads and deduplicate exact URL/date matches', () => {
  const result = combineDiscovery({
    verified:[{id:'verified-example',verification:'verified',name:'Example Hack',startsOn:'2027-02-01',organizer:'https://official.example.org/hack/',application:null,sources:[]}],
    archiveLeads:[
      {id:'duplicate',title:'Example Hack',source_url:'https://directory.example.org/',notes:'',details:{directoryStart:'2027-02-01T09:00:00Z',organizerCandidate:'https://official.example.org/hack/'}},
      {id:'source-duplicate',title:'Example Hack',source_url:'https://official.example.org/hack/',notes:'',details:{directoryStart:'2027-02-01T09:00:00Z',organizerCandidate:'https://official.example.org/'}},
      {id:'dated-lead',title:'Other Hack',source_url:'https://directory.example.org/',state:'CA',notes:'',details:{directoryStart:'2027-05-01T09:00:00Z',organizerCandidate:'https://localhack.org/'}},
      {id:'undated',title:'Unknown Date',source_url:'https://directory.example.org/',notes:'',details:{}},
      {id:'outside',title:'Later Hack',source_url:'https://directory.example.org/',notes:'',details:{directoryStart:'2027-07-01T09:00:00Z'}},
    ],
    from:'2026-12-07',through:'2027-06-30',
  });
  assert.deepEqual(result.counts,{verified:1,archiveDatedLeads:3,undatedArchiveLeads:1,undatedSeriesCandidates:0,deduplicatedAgainstVerified:2,deduplicatedWithinLeads:0,distinctLeadCandidates:1,uniqueInWindow:2});
  assert.equal(result.deduplicated[0].verifiedId,'verified-example');
  assert.equal(result.leadCandidates[0].id,'dated-lead');
  assert.equal(result.leadCandidates[0].kind,'archive-lead');
  assert.equal(result.verified[0].aliases,undefined);
});
test('undated campus series are returned separately and excluded from dated discovery counts', () => {
  const result = combineDiscovery({
    verified:[{id:'verified-example',verification:'verified',name:'Example Hack',startsOn:'2027-02-01',organizer:'https://official.example.org/hack/',application:null,sources:[]}],
    archiveLeads:[
      {id:'series-jsonld',title:'Campus Hackathon Series',source_url:'https://fixture.edu/events',state:'CA',notes:'Official campus page identifies a hackathon series but publishes no start date.',details:{startsOn:null,organizerCandidate:'https://fixture.edu/events/series',seriesKey:'ics-auto-100001-series-abc',undatedSeries:true}},
      {id:'series-microdata',title:'Campus Hackathon Series',source_url:'https://fixture.edu/calendar/events',state:'CA',notes:'Official campus page identifies a hackathon series but publishes no start date.',details:{startsOn:null,organizerCandidate:'https://fixture.edu/events/series',seriesKey:'ics-auto-100001-series-abc',undatedSeries:true}},
      {id:'dated-edition',title:'Campus Hackathon Series',source_url:'https://fixture.edu/events',state:'CA',notes:'Campus event page lead.',details:{startsOn:'2027-03-01',organizerCandidate:'https://fixture.edu/events/series',seriesKey:'ics-auto-100001-different-series'}},
      {id:'generic-undated',title:'Unknown Date',source_url:'https://directory.example.org/',notes:'',details:{}},
    ],
    from:'2026-12-07',through:'2027-06-30',
  });
  assert.deepEqual(result.counts,{verified:1,archiveDatedLeads:1,undatedArchiveLeads:1,undatedSeriesCandidates:1,deduplicatedAgainstVerified:0,deduplicatedWithinLeads:0,distinctLeadCandidates:1,uniqueInWindow:2});
  assert.deepEqual(result.undatedSeries.map(({id,title,startsOn,url,source,seriesKey,alsoFrom})=>({id,title,startsOn,url,source,seriesKey,alsoFrom})),[
    {id:'series-jsonld',title:'Campus Hackathon Series',startsOn:null,url:'https://fixture.edu/events/series',source:'https://fixture.edu/events',seriesKey:'ics-auto-100001-series-abc',alsoFrom:[{id:'series-microdata',source:'https://fixture.edu/calendar/events',url:'https://fixture.edu/events/series'}]},
  ]);
  assert.deepEqual(result.leadCandidates.map(lead=>lead.id),['dated-edition']);
});
test('a dated edition in the active search suppresses its still-stored undated series from that output', () => {
  const result = combineDiscovery({
    verified:[],
    archiveLeads:[
      {id:'undated-series',title:'Campus Hackathon Series',source_url:'https://fixture.edu/events',notes:'',details:{startsOn:null,organizerCandidate:'https://fixture.edu/events/series',seriesKey:'campus-series-abc',undatedSeries:true}},
      {id:'dated-edition',title:'Campus Hackathon',source_url:'https://fixture.edu/events/series',notes:'',details:{startsOn:'2027-03-01',organizerCandidate:'https://fixture.edu/events/series',seriesKey:'campus-series-abc'}},
    ],
    from:'2027-01-01',through:'2027-12-31',
  });
  assert.equal(result.counts.undatedSeriesCandidates,0);
  assert.deepEqual(result.undatedSeries,[]);
  assert.equal(result.counts.distinctLeadCandidates,1);
  assert.equal(result.counts.uniqueInWindow,1);
});
test('verified deduplication retains the lead URL and source evidence', () => {
  const result = combineDiscovery({
    verified:[{id:'verified-shared',verification:'verified',name:'Campus Weekend',aliases:[],startsOn:'2027-02-01',organizer:'https://organizer.example.org/hack/',application:null,sources:[]}],
    archiveLeads:[{id:'dated-source',title:'Fixture College Hacks',source_url:'https://directory.example.org/listing',notes:'',details:{directoryStart:'2027-02-01',organizerCandidate:'https://organizer.example.org/hack/'}}],
    from:'2026-12-07',through:'2027-06-30',
  });
  assert.deepEqual(result.deduplicated[0], {
    id:'dated-source',title:'Fixture College Hacks',url:'https://organizer.example.org/hack/',
    source:'https://directory.example.org/listing',startsOn:'2027-02-01',verification:'lead',
    verifiedId:'verified-shared',reason:'same canonical URL and start date',
  });
});
test('a directory title for the same URL and date stays on the verified listing', () => {
  const result = combineDiscovery({
    verified:[{id:'verified-example',verification:'verified',name:'Campus Weekend',aliases:[],startsOn:'2027-02-01',organizer:'https://official.example.org/hack/',application:null,sources:[]}],
    archiveLeads:[
      {id:'directory-title',title:'Fixture College Hacks',source_url:'https://directory.example.org/',notes:'',details:{directoryStart:'2027-02-01',organizerCandidate:'https://official.example.org/hack/'}},
    ],
    from:'2026-12-07',through:'2027-06-30',
  });
  assert.deepEqual(result.verified[0].aliases,['Fixture College Hacks']);
  const publicEvents = result.verified.map(({startsOn, ...event}) => event);
  assert.deepEqual(publicEvents[0].aliases,['Fixture College Hacks']);
  assert.equal('startsOn' in publicEvents[0],false);
  assert.equal(result.leadCandidates.length,0);
  assert.equal(result.counts.deduplicatedAgainstVerified,1);
});
test('same event-specific URL and date preserves a Localist title as a verified alias', () => {
  const result = combineDiscovery({
    verified:[{id:'verified-localist',verification:'verified',name:'Campus Weekend',aliases:[],startsOn:'2027-02-01',organizer:'https://events.example.edu/events/42',application:null,sources:[]}],
    archiveLeads:[{id:'localist-alias',title:'Fixture College Hacks',source_url:'https://events.example.edu/events/42',details:{startsOn:'2027-02-01',organizerCandidate:'https://events.example.edu/events/42',eventIdentity:true}}],
    from:'2026-12-07',through:'2027-06-30',
  });
  assert.deepEqual(result.verified[0].aliases,['Fixture College Hacks']);
  assert.equal(result.leadCandidates.length,0);
});
test('nested shared event listings do not become event-specific by path depth', () => {
  const result = combineDiscovery({
    verified:[{id:'verified-nested',verification:'verified',name:'Campus Weekend',aliases:[],startsOn:'2027-02-01',organizer:'https://events.example.edu/student-life/events',application:null,sources:[]}],
    archiveLeads:[{id:'nested-listing',title:'Fixture College Hacks',source_url:'https://events.example.edu/student-life/events',details:{startsOn:'2027-02-01',organizerCandidate:'https://events.example.edu/student-life/events'}}],
    from:'2026-12-07',through:'2027-06-30',
  });
  assert.equal(result.verified[0].aliases.length,0);
  assert.equal(result.leadCandidates.length,1);
});
test('an exact title disambiguates verified events sharing an organizer and date', () => {
  const result = combineDiscovery({
    verified:[
      {id:'verified-alpha',verification:'verified',name:'Alpha Hack',aliases:[],startsOn:'2027-02-01',organizer:'https://events.example.edu/calendar',application:null,sources:[]},
      {id:'verified-beta',verification:'verified',name:'Beta Hack',aliases:[],startsOn:'2027-02-01',organizer:'https://events.example.edu/calendar',application:null,sources:[]},
    ],
    archiveLeads:[{id:'alpha-directory',title:'Alpha Hack',source_url:'https://directory.example.org/',details:{startsOn:'2027-02-01',organizerCandidate:'https://events.example.edu/calendar'}}],
    from:'2026-12-07',through:'2027-06-30',
  });
  assert.deepEqual(result.verified.map(event => event.aliases),[[],[]]);
  assert.equal(result.leadCandidates.length,0);
  assert.equal(result.deduplicated[0].verifiedId,'verified-alpha');
});
test('ambiguous organizer identity leaves a different title as a lead', () => {
  const result = combineDiscovery({
    verified:[
      {id:'verified-alpha',verification:'verified',name:'Alpha Hack',aliases:[],startsOn:'2027-02-01',organizer:'https://events.example.edu/calendar',application:null,sources:[]},
      {id:'verified-beta',verification:'verified',name:'Beta Hack',aliases:[],startsOn:'2027-02-01',organizer:'https://events.example.edu/calendar',application:null,sources:[]},
    ],
    archiveLeads:[{id:'ambiguous-directory',title:'Gamma Hacks',source_url:'https://directory.example.org/',details:{startsOn:'2027-02-01',organizerCandidate:'https://events.example.edu/calendar'}}],
    from:'2026-12-07',through:'2027-06-30',
  });
  assert.equal(result.verified.every(event => event.aliases.length === 0),true);
  assert.equal(result.leadCandidates.length,1);
});
test('same-day events on a shared events listing remain separate', () => {
  const result = combineDiscovery({
    verified:[{id:'verified-listing',verification:'verified',name:'Campus Weekend',aliases:[],startsOn:'2027-02-01',organizer:'https://events.example.edu/events',application:null,sources:[]}],
    archiveLeads:[{id:'listing-event',title:'Fixture College Hacks',source_url:'https://events.example.edu/events',details:{startsOn:'2027-02-01',organizerCandidate:'https://events.example.edu/events'}}],
    from:'2026-12-07',through:'2027-06-30',
  });
  assert.equal(result.verified[0].aliases.length,0);
  assert.equal(result.leadCandidates.length,1);
});
test('alias overflow leaves an extra same-event title scoreable as a lead', () => {
  const aliases = Array.from({length:25},(_,index) => `Prior Alias ${index}`);
  const result = combineDiscovery({
    verified:[{id:'verified-cap',verification:'verified',name:'Campus Weekend',aliases,startsOn:'2027-02-01',organizer:'https://events.example.edu/events/42',application:null,sources:[]}],
    archiveLeads:[{id:'overflow-alias',title:'Overflow Hacks',source_url:'https://directory.example.org/',details:{startsOn:'2027-02-01',organizerCandidate:'https://events.example.edu/events/42',eventIdentity:true}}],
    from:'2026-12-07',through:'2027-06-30',
  });
  assert.equal(result.verified[0].aliases.length,25);
  assert.equal(result.leadCandidates.length,1);
  assert.equal(result.leadCandidates[0].title,'Overflow Hacks');
});
test('a lead whose organizer is only the verified application URL remains scoreable', () => {
  const result = combineDiscovery({
    verified:[{id:'verified-application',verification:'verified',name:'Campus Weekend',aliases:[],startsOn:'2027-02-01',organizer:'https://official.example.org/events/42',application:'https://apply.example.org/form/42',sources:[]}],
    archiveLeads:[{id:'application-candidate',title:'Fixture College Hacks',source_url:'https://directory.example.org/',details:{startsOn:'2027-02-01',organizerCandidate:'https://apply.example.org/form/42'}}],
    from:'2026-12-07',through:'2027-06-30',
  });
  assert.equal(result.leadCandidates.length,1);
  assert.equal(result.leadCandidates[0].url,'https://apply.example.org/form/42');
});
test('collapsed lead titles keep their own organizer and source URLs', () => {
  const result = combineDiscovery({
    verified:[],
    archiveLeads:[
      {id:'first-source',title:'Fixture College Hacks',source_url:'https://directory.example.org/listing',details:{startsOn:'2027-02-01',organizerCandidate:'https://first.example.org/events/1'}},
      {id:'second-source',title:'Fixture College Hacks',source_url:'https://directory.example.org/listing',details:{startsOn:'2027-02-01',organizerCandidate:'https://second.example.org/events/2'}},
    ],
    from:'2026-12-07',through:'2027-06-30',
  });
  assert.equal(result.leadCandidates.length,1);
  assert.deepEqual(result.leadCandidates[0].alsoFrom.map(({title,url,source}) => ({title,url,source})),[
    {title:'Fixture College Hacks',url:'https://second.example.org/events/2',source:'https://directory.example.org/listing'},
  ]);
});
test('same-day feed records with different titles remain distinct on a shared listing', () => {
  const result = combineDiscovery({
    verified:[],
    archiveLeads:[
      {id:'feed-first',title:'Alpha Hack',source_url:'https://feeds.example.edu/calendar.ics',details:{startsOn:'2027-04-01',organizerCandidate:'https://feeds.example.edu/calendar.ics'}},
      {id:'feed-second',title:'Beta Hack',source_url:'https://feeds.example.edu/calendar.ics',details:{startsOn:'2027-04-01',organizerCandidate:'https://feeds.example.edu/calendar.ics'}},
    ],
    from:'2027-01-01',through:'2027-12-31',
  });
  assert.equal(result.counts.distinctLeadCandidates,2);
  assert.deepEqual(result.leadCandidates.map(row => row.id),['feed-first','feed-second']);
});
test('directory rows with the same root organizer and date keep the second title as an alias', () => {
  const result = combineDiscovery({
    verified:[],
    archiveLeads:[
      {id:'hackathon-listings-first',title:'Alpha Hack',source_url:'https://organizer.example.edu/',details:{startsOn:'2027-04-01',organizerCandidate:'https://organizer.example.edu/'}},
      {id:'collegiate-hackathons-second',title:'Beta Hack',source_url:'https://organizer.example.edu/',details:{startsOn:'2027-04-01',organizerCandidate:'https://organizer.example.edu/'}},
    ],
    from:'2027-01-01',through:'2027-12-31',
  });
  assert.equal(result.counts.distinctLeadCandidates,1);
  assert.equal(result.leadCandidates[0].title,'Alpha Hack');
  assert.deepEqual(result.leadCandidates[0].alsoFrom.map(({title}) => title),['Beta Hack']);
});
test('publication accepts only public fields, official claims and HTTPS URLs', () => {
  const record = fixtureEdition();
  assert.ok(editionModel.safeParse(record).success);
  assert.equal(editionModel.safeParse({...record,privateNotes:'not public'}).success,false);
  assert.equal(editionModel.safeParse({...record,sources:record.sources.map(item => ({...item,kind:'directory'}))}).success,false);
  for (const url of ['https://127.0.0.1/','http://fixturehacks.org/','https://x:y@fixturehacks.org/','https://host.internal/','javascript:alert(1)']) {
    assert.equal(publicUrl.safeParse(url).success,false);
  }
});

test('same-day Brave events retain distinct anchored identities in normal discovery results', () => {
  const page = 'https://events.example.org/hackathons';
  const source = fragment => ({
    id:'websearch-fixture-' + fragment,
    title:'Fixture Hacks',
    source_url:page + fragment,
    details:{ startsOn:'2027-01-02', organizerCandidate:page + fragment, eventFragment:fragment },
  });
  const report = combineDiscovery({
    verified:[], archiveLeads:[source('#alpha'),source('#beta')],
  });
  assert.deepEqual(report.leadCandidates.map(lead => lead.url), [page + '#alpha', page + '#beta']);
  assert.equal(report.counts.distinctLeadCandidates,2);
});
