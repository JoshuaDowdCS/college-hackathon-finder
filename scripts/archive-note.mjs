import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { database, transaction } from './db.mjs';
import { publicUrl, states } from '../src/model.mjs';
import { normalizeSource } from '../src/source-url.mjs';

const schema = z.strictObject({
  id:z.string().regex(/^[a-z0-9-]{1,150}$/),
  record_type:z.enum(['campus-check','source','lead','correction','decision','backlog','checkpoint','run']),
  campus_id:z.string().optional(),
  event_id:z.string().optional(),
  state:z.enum(states).optional(),
  title:z.string().min(1).max(160),
  aliases:z.string().max(800).optional(),
  notes:z.string().min(1).max(3000),
  source_url:publicUrl.optional(),
  status:z.string().min(1).max(40),
  checked_at:z.iso.datetime({offset:true}),
  details:z.record(z.string(),z.unknown()).optional(),
});
const records = schema.array().max(100).parse(JSON.parse(await readFile(process.argv[2],'utf8')));
await database(process.env.RESEARCH_DATABASE_URL,db => transaction(db, async () => {
  for (const note of records) {
    if (note.record_type === 'campus-check' &&
      (!note.campus_id || !['found','nothing-found','failed','interrupted'].includes(note.status))) {
      throw new Error('Campus check needs a known campus and a valid outcome');
    }
    const { rowCount } = await db.query(`INSERT INTO research.records
      (id,record_type,campus_id,event_id,state,title,aliases,notes,source_url,status,checked_at,details)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT(id) DO UPDATE SET notes=EXCLUDED.notes,title=EXCLUDED.title,aliases=EXCLUDED.aliases,
      source_url=EXCLUDED.source_url,status=EXCLUDED.status,checked_at=EXCLUDED.checked_at,details=EXCLUDED.details
      WHERE records.discovery_source_id IS NULL AND records.record_type=EXCLUDED.record_type
        AND records.checked_at<=EXCLUDED.checked_at`,
      [note.id,note.record_type,note.campus_id ?? null,note.event_id ?? null,note.state ?? null,note.title,note.aliases ?? '',
        note.notes,note.source_url ? normalizeSource(note.source_url) : null,note.status,note.checked_at,JSON.stringify(note.details ?? {})]);
    if (!rowCount) {
      const collision = await db.query(
        'SELECT 1 FROM research.records WHERE id=$1 AND discovery_source_id IS NOT NULL', [note.id],
      );
      if (collision.rowCount) throw new Error(`Archive note ID belongs to an automated source: ${note.id}`);
    }
  }
}));
console.log(JSON.stringify({records:records.length}));
