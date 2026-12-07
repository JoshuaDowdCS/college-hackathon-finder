import { database, transaction } from './db.mjs';
import { publishCatalog } from './catalog-write.mjs';

const payload = await database(process.env.RESEARCH_DATABASE_URL, db => transaction(db, async () => {
  await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const { rows: editions } = await db.query('SELECT edition FROM research.reviewed_editions ORDER BY id');
  const { rows: coverage } = await db.query(`SELECT c.dataset_year,c.state,c.institution_type,
    count(*) FILTER (WHERE check_record.status='found')::int AS found,
    count(*) FILTER (WHERE check_record.status='nothing-found')::int AS nothing_found,
    count(*) FILTER (WHERE check_record.status='failed')::int AS failed,
    count(*) FILTER (WHERE check_record.status IS NULL)::int AS never_searched
    FROM research.campuses c
    LEFT JOIN LATERAL (SELECT status FROM research.records
      WHERE campus_id=c.id AND record_type='campus-check' AND status IN ('found','nothing-found','failed')
      ORDER BY checked_at DESC,id DESC LIMIT 1) check_record ON true
    GROUP BY 1,2,3`);
  return [editions.map(row => row.edition), coverage];
}));
console.log(JSON.stringify(await database(process.env.CATALOG_PUBLISH_URL, db => publishCatalog(db, ...payload))));
