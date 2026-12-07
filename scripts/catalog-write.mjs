import { editionModel } from '../src/model.mjs';
import { transaction } from './db.mjs';

export async function publishCatalog(db, input, coverage) {
  const editions = editionModel.array().parse(input);
  return transaction(db, async () => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('hackathon publication'))");
    let changed = 0;
    for (const data of editions) {
      const fields = Object.keys(data);
      const mutable = fields.filter(key => !['id','event_key','edition_key'].includes(key));
      const result = await db.query(`
        INSERT INTO catalog.editions AS e (${fields.join(',')})
        SELECT ${fields.join(',')} FROM jsonb_populate_record(NULL::catalog.editions, $1::jsonb)
        ON CONFLICT (id) DO UPDATE SET ${mutable.map(key => `${key}=EXCLUDED.${key}`).join(',')}
        WHERE (e.event_key,e.edition_key)=(EXCLUDED.event_key,EXCLUDED.edition_key)
        AND EXCLUDED.verified_at >= e.verified_at
        AND (${mutable.map(key => `e.${key}`).join(',')}) IS DISTINCT FROM
          (${mutable.map(key => `EXCLUDED.${key}`).join(',')})`, [JSON.stringify(data)]);
      if (!result.rowCount) {
        const { rows: [existing] } = await db.query('SELECT event_key,edition_key FROM catalog.editions WHERE id=$1',[data.id]);
        if (existing.event_key !== data.event_key || existing.edition_key !== data.edition_key) throw new Error('Edition identity changed');
      }
      changed += result.rowCount;
    }
    for (const row of coverage) {
      await db.query(`INSERT INTO catalog.coverage AS c
        (dataset_year,state,institution_type,found,nothing_found,failed,never_searched)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (dataset_year,state,institution_type) DO UPDATE SET
        (found,nothing_found,failed,never_searched)=(EXCLUDED.found,EXCLUDED.nothing_found,EXCLUDED.failed,EXCLUDED.never_searched)`,
      [row.dataset_year,row.state,row.institution_type,row.found,row.nothing_found,row.failed,row.never_searched]);
    }
    await db.query(`INSERT INTO catalog.publication VALUES (true, now())
      ON CONFLICT (singleton) DO UPDATE SET published_at=EXCLUDED.published_at`);
    return { editions: editions.length, changed, coverage: coverage.length };
  });
}
