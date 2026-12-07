import test from 'node:test';
import assert from 'node:assert/strict';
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
  await assert.rejects(database(env.CATALOG_READ_URL,db=>db.query('SELECT * FROM intake.reports')), {code:'42501'});
  await assert.rejects(database(env.REPORT_INTAKE_URL,db=>db.query('SELECT * FROM intake.reports')), {code:'42501'});
});
