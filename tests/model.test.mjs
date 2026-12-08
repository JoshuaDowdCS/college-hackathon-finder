import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { parseMlh } from '../scripts/adapters/mlh.mjs';
import { editionModel, publicUrl } from '../src/model.mjs';
import { fixtureEdition } from '../fixtures/edition.mjs';
import { editions, options } from '../src/catalog.mjs';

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
  assert.match(sql,/deadline_at,time_zone,organizer_url,application_url,sources/);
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
test('publication accepts only public fields, official claims and HTTPS URLs', () => {
  const record = fixtureEdition();
  assert.ok(editionModel.safeParse(record).success);
  assert.equal(editionModel.safeParse({...record,privateNotes:'not public'}).success,false);
  assert.equal(editionModel.safeParse({...record,sources:record.sources.map(item => ({...item,kind:'directory'}))}).success,false);
  for (const url of ['https://127.0.0.1/','http://fixturehacks.org/','https://x:y@fixturehacks.org/','https://host.internal/','javascript:alert(1)']) {
    assert.equal(publicUrl.safeParse(url).success,false);
  }
});
