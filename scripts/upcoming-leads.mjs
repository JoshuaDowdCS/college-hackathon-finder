export const UPCOMING_LEADS_BATCH_SIZE = 500;

// Keyset pagination keeps each query bounded and gives callers a stable cursor
// even when several records share the same checked_at timestamp.
export async function upcomingAutoDiscoveredLeads(db, query = '', { cursor = null, limit = UPCOMING_LEADS_BATCH_SIZE } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > UPCOMING_LEADS_BATCH_SIZE) {
    throw new RangeError(`limit must be between 1 and ${UPCOMING_LEADS_BATCH_SIZE}`);
  }
  const bindings = [];
  const search = query ? `AND document @@ websearch_to_tsquery('english',$${bindings.push(query)})` : '';
  let after = '';
  if (cursor) {
    const checkedAt = bindings.push(cursor.checkedAt);
    const id = bindings.push(cursor.id);
    // checked_at sorts descending while id sorts ascending, so the cursor
    // predicate must follow those directions independently.
    after = `AND (checked_at < $${checkedAt}::timestamptz OR
      (checked_at = $${checkedAt}::timestamptz AND id > $${id}::text))`;
  }
  const { rows } = await db.query(`SELECT id,state,title,notes,source_url,status,details,to_char(records.checked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS checked_at
    FROM research.records
    WHERE record_type='lead' AND status IN ('unresolved','pending')
      AND discovery_source_id IS NOT NULL ${search} ${after}
    ORDER BY records.checked_at DESC,id LIMIT $${bindings.push(limit + 1)}`, bindings);
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    rows: page,
    more,
    nextCursor: more && last ? { checkedAt: last.checked_at, id: last.id } : null,
  };
}

export async function allUpcomingAutoDiscoveredLeads(db, query = '', { batchSize = UPCOMING_LEADS_BATCH_SIZE } = {}) {
  const rows = [];
  let cursor = null;
  for (;;) {
    const page = await upcomingAutoDiscoveredLeads(db, query, { cursor, limit: batchSize });
    rows.push(...page.rows);
    if (!page.more) return { rows, more: false };
    cursor = page.nextCursor;
  }
}
