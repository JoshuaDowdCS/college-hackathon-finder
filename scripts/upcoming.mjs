import { readFile } from 'node:fs/promises';
import { database } from './db.mjs';
import { editions, options } from '../src/catalog.mjs';

const args = process.argv.slice(2);
const staging = args[0] === '--staging' && args.shift();
if (args.some(value => value.startsWith('--'))) throw new Error('Usage: upcoming.mjs [--staging] [event, campus or city search]');
const query = args.join(' ').trim().slice(0,120);
const connectionString = staging
  ? JSON.parse(await readFile('.private/staging-role-urls.json','utf8')).finder_reader
  : process.env.CATALOG_READ_URL;

const result = await database(connectionString, async db => {
  await db.query('BEGIN READ ONLY');
  try {
    await db.query("SET LOCAL statement_timeout = '5s'");
    const filters = options({q:query,verification:'verified',sort:'event'});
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
