import { readFile } from 'node:fs/promises';
import { combineDiscovery } from './discovery-results.mjs';
import { allUpcomingAutoDiscoveredLeads } from './upcoming-leads.mjs';
import { database } from './db.mjs';
import { editions, options } from '../src/catalog.mjs';

const args = process.argv.slice(2);
const staging = args[0] === '--staging' && args.shift();
const usage = 'Usage: upcoming.mjs [--staging] [--include-leads] [--from YYYY-MM-DD] [--through YYYY-MM-DD] [event, campus or city search]';
const search = [];
let includeLeads = false;
const dates = {};
while (args.length) {
  const arg = args.shift();
  if (arg === '--include-leads') {
    if (includeLeads) throw new Error(usage);
    includeLeads = true;
  } else if (arg === '--from' || arg === '--through') {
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

async function readOnly(connection, work) {
  return database(connection, async db => {
    // Keep archive pagination on one snapshot while refresh updates timestamps.
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      await db.query("SET LOCAL statement_timeout = '5s'");
      return await work(db);
    } finally {
      await db.query('ROLLBACK');
    }
  });
}

const { result, today } = await readOnly(connectionString, async db => {
  const result = await editions(db,{...filters,upcoming:true,includeEvidence:true});
  const today = includeLeads && !filters.from && !filters.to
    ? (await db.query('SELECT current_date::text AS today')).rows[0].today
    : null;
  return { result, today };
});
const verifiedEvents = result.rows.map(row => ({
  id:row.id,
  name:row.name,
  aliases:Array.isArray(row.aliases)?row.aliases:[],
  startsOn:row.starts_on,
  campus:row.campus,
  location:[row.city,row.state].filter(Boolean).join(', '),
  dates:[row.starts_on,row.ends_on].filter(Boolean).join(' – '),
  registration:row.effective_status,
  deadline:row.deadline_at ?? row.deadline_on ?? null,
  organizer:row.organizer_url,
  application:row.application_url,
  sources:row.sources.map(source => ({label:source.label,url:source.url,claims:source.claims})),
}));
const publicEvents = verifiedEvents.map(({startsOn, ...event}) => event);
const output = { query:filters.q || null, more:result.more, events:publicEvents };

if (includeLeads) {
  const archive = await readOnly(process.env.RESEARCH_DATABASE_URL, db => allUpcomingAutoDiscoveredLeads(db,filters.q));
  const { verified, ...discovery } = combineDiscovery({
    verified: verifiedEvents,
    archiveLeads: archive.rows,
    from: filters.from || today,
    through: filters.to || null,
  });
  output.events = verified.map(({startsOn, ...event}) => event);
  output.discovery = { ...discovery, more:archive.more };
}
console.log(JSON.stringify(output,null,2));
