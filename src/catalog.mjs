import { states } from './model.mjs';

export const labels = {
  format: { 'in-person':'In person', online:'Online', hybrid:'Hybrid', unknown:'Format unconfirmed' },
  verification: { verified:'Verified', lead:'Unverified lead', disputed:'Disputed' },
  status: { open:'Applications open', closed:'Applications closed', upcoming:'Applications upcoming', unknown:'Registration unknown', recheck:'Needs rechecking', cancelled:'Cancelled', postponed:'Postponed' },
};
const statusSql = `CASE
  WHEN event_status IN ('cancelled','postponed') THEN event_status
  WHEN verification='disputed' THEN 'recheck'
  WHEN deadline_at <= now() OR (deadline_at IS NULL AND deadline_on < (now() AT TIME ZONE coalesce(time_zone,'UTC'))::date)
    OR ends_on < current_date OR (ends_on IS NULL AND starts_on < current_date) THEN 'closed'
  WHEN registration = 'open' AND
    (verification <> 'verified' OR registration_checked_at IS NULL OR registration_checked_at < now()-interval '7 days') THEN 'recheck'
  ELSE registration END`;
const date = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);

export function options(params) {
  const lookup = (key, valid) => valid.includes(params[key]) ? params[key] : '';
  return {
    q: (params.q ?? '').trim().slice(0, 120),
    state: lookup('state', states),
    format: lookup('format', Object.keys(labels.format)),
    verification: lookup('verification', Object.keys(labels.verification)),
    status: lookup('status', Object.keys(labels.status)),
    from: date(params.from) ? params.from : '',
    to: date(params.to) ? params.to : '',
    sort: lookup('sort',['deadline','open','event']) || 'open',
    scope: lookup('scope',['all']) || '',
    page: Math.min(10000, Math.max(1, parseInt(params.page,10) || 1)),
  };
}

export async function editions(db, filters) {
  const args = [];
  const clauses = [];
  if (filters.upcoming) {
    if (!filters.from && !filters.to) clauses.push('starts_on >= current_date');
  } else if (filters.scope !== 'all') {
    clauses.push('coalesce(ends_on, starts_on, current_date) >= current_date');
  }
  if (filters.q) clauses.push(`(search_document @@ websearch_to_tsquery('english',$${args.push(filters.q)})
    OR to_tsvector('english', array_to_string(aliases,' ')) @@ websearch_to_tsquery('english',$${args.length}))`);
  for (const [field, column] of Object.entries({state:'state',format:'format',verification:'verification',status:'effective_status'})) {
    if (filters[field]) clauses.push(`${column}=$${args.push(filters[field])}`);
  }
  const firstDate = filters.upcoming ? 'starts_on' : 'coalesce(ends_on,starts_on)';
  if (filters.from) clauses.push(`${firstDate} >= $${args.push(filters.from)}::date`);
  if (filters.to) clauses.push(`starts_on <= $${args.push(filters.to)}::date`);
  const datedDeadline = statuses => `CASE WHEN effective_status IN (${statuses}) THEN deadline_on END NULLS LAST,
    CASE WHEN effective_status IN (${statuses}) THEN deadline_at END NULLS LAST`;
  const order = {
    open: `(effective_status='open') DESC, ${datedDeadline("'open'")}, starts_on NULLS LAST`,
    deadline: `${datedDeadline("'open','upcoming','recheck'")}, starts_on NULLS LAST`,
    event: 'starts_on NULLS LAST',
  }[filters.sort];
  const evidenceColumns = filters.includeEvidence
    ? ',organizer_url,application_url,sources,aliases'
    : '';
  const { rows } = await db.query(`
    WITH visible AS (SELECT *, ${statusSql} AS effective_status FROM catalog.editions)
    SELECT id,name,campus,state,city,format,verification,effective_status,deadline_at,time_zone${evidenceColumns},
      starts_on::text,ends_on::text,deadline_on::text
    FROM visible ${clauses.length ? 'WHERE '+clauses.join(' AND ') : ''}
    ORDER BY ${order},name,id LIMIT 25 OFFSET $${args.push((filters.page-1)*24)}`, args);
  return { rows: rows.slice(0,24), more: rows.length > 24 };
}
export async function edition(db, id) {
  const { rows } = await db.query(`SELECT *, starts_on::text, ends_on::text, deadline_on::text,
    ${statusSql} AS effective_status FROM catalog.editions WHERE id=$1`, [id]);
  return rows[0];
}
