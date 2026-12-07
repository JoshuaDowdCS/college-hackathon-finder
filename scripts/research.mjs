import { parseArgs } from 'node:util';
import { database } from './db.mjs';

const { positionals: [command, id], values } = parseArgs({ allowPositionals: true, options: {
  query: { type:'string', short:'q' }, campus: { type:'string' }, state: { type:'string' },
  event: { type:'string' }, type: { type:'string' }, status: {type:'string'}, since: {type:'string'},
  source: {type:'string'}, limit:{type:'string'}, offset:{type:'string'},
}});
export function normalizeSource(value) {
  const url = new URL(value);
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (key.startsWith('utm_') || key === 'fbclid') url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return url.href;
}
const output = await database(process.env.RESEARCH_DATABASE_URL, async db => {
  if (command === 'get' && id) {
    const { rows } = await db.query('SELECT id,record_type,campus_id,event_id,state,title,aliases,notes,source_url,status,checked_at,details FROM research.records WHERE id=$1', [id]);
    return rows[0] ?? null;
  }
  if (command !== 'search') throw new Error('Usage: research search [--query text] or research get <id>');
  const bindings = [];
  const filters = [];
  const filter = (column, key) => {
    if (values[key]) filters.push(`${column}=$${bindings.push(values[key])}`);
  };
  filter('campus_id','campus'); filter('event_id','event'); filter('state','state');
  filter('record_type','type'); filter('status','status');
  if (values.source) filters.push(`source_url=$${bindings.push(normalizeSource(values.source))}`);
  if (values.since) filters.push(`checked_at >= $${bindings.push(values.since)}::date`);
  if (values.query) filters.push(`document @@ websearch_to_tsquery('english',$${bindings.push(values.query)})`);
  const limit = Math.min(50, Math.max(1, parseInt(values.limit ?? '10',10) || 10));
  const offset = Math.max(0, parseInt(values.offset ?? '0',10) || 0);
  const { rows } = await db.query(`
    SELECT id,title,left(notes,180) AS snippet,source_url,checked_at,status,record_type
    FROM research.records ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''}
    ORDER BY checked_at DESC,id LIMIT $${bindings.push(limit)} OFFSET $${bindings.push(offset)}`, bindings);
  return { limit, offset, results: rows };
});
console.log(JSON.stringify(output));
