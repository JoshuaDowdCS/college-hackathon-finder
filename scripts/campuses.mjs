import { readFile } from 'node:fs/promises';
import { database, transaction } from './db.mjs';

const input = JSON.parse(await readFile(process.argv[2], 'utf8'));
const count = await database(process.env.RESEARCH_DATABASE_URL, db => transaction(db, async () => {
  const result = await db.query(`INSERT INTO research.campuses
    SELECT * FROM jsonb_populate_recordset(NULL::research.campuses,$1::jsonb)
    ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,state=EXCLUDED.state,
    institution_type=EXCLUDED.institution_type,dataset_year=EXCLUDED.dataset_year,homepage=EXCLUDED.homepage,
    latitude=coalesce(EXCLUDED.latitude,campuses.latitude),longitude=coalesce(EXCLUDED.longitude,campuses.longitude)
    WHERE EXCLUDED.dataset_year >= campuses.dataset_year`, [JSON.stringify(input)]);
  return result.rowCount;
}));
console.log(JSON.stringify({ campuses: count }));
