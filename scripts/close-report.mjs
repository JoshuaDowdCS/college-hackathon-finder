import { database, transaction } from './db.mjs';

const [, , fingerprint, reason] = process.argv;
if (!/^[a-f0-9]{64}$/.test(fingerprint ?? '') || !reason?.trim()) throw new Error('Pass a report fingerprint and closure reason');
await database(process.env.RESEARCH_DATABASE_URL, db => transaction(db, async () => {
  const result = await db.query(`UPDATE research.report_queue SET state='closed',resolution=$2
    WHERE fingerprint=$1 AND state='pending'`,[fingerprint,reason]);
  if (!result.rowCount) throw new Error('No matching pending report');
  await db.query(`UPDATE research.records SET status='closed',
    details=details || jsonb_build_object('closure_reason',$2::text) WHERE id='report-'||$1`,[fingerprint,reason]);
}));
