import { readFile } from 'node:fs/promises';
import { database } from './db.mjs';
import { editions, options } from '../src/catalog.mjs';

const args = process.argv.slice(2);
const staging = args[0] === '--staging' && args.shift();
const usage = 'Usage: upcoming.mjs [--staging] [--from YYYY-MM-DD] [--through YYYY-MM-DD] [event, campus or city search]';
const search = [];
const dates = {};
while (args.length) {
  const arg = args.shift();
  if (arg === '--from' || arg === '--through') {
    const key = arg === '--from' ? 'from' : 'to';
    const value = args.shift();
    if (!value || value.startsWith('0000-') || Object.hasOwn(dates,key)) throw new Error(usage);
    dates[key] = value;
  } else if (arg.startsWith('--')) {
    throw new Error(usage);
  } else {
    search.push(arg);
  }
}
const filters = options({...dates,q:search.join(' '),verification:'verified',sort:'event'});
if ((dates.from && !filters.from) || (dates.to && !filters.to)) throw new Error(usage);
if (filters.from && filters.to && filters.from > filters.to) throw new Error('--from must be on or before --through');
const connectionString = staging
  ? JSON.parse(await readFile('.private/staging-role-urls.json','utf8')).finder_reader
  : process.env.CATALOG_READ_URL;

const result = await database(connectionString, async db => {
  await db.query('BEGIN READ ONLY');
  try {
    await db.query("SET LOCAL statement_timeout = '5s'");
    const catalog = await editions(db,{...filters,upcoming:true,includeEvidence:true});
    await db.query('ROLLBACK');
    return catalog;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
});

console.log(JSON.stringify({
  more:result.more,
  events:result.rows.map(row => ({
    id:row.id,
    name:row.name,
    campus:row.campus,
    location:[row.city,row.state].filter(Boolean).join(', '),
    dates:[row.starts_on,row.ends_on].filter(Boolean).join(' – '),
    registration:row.effective_status,
    deadline:row.deadline_at ?? row.deadline_on ?? null,
    organizer:row.organizer_url,
    application:row.application_url,
    sources:row.sources.map(source => ({label:source.label,url:source.url,claims:source.claims})),
  })),
},null,2));
