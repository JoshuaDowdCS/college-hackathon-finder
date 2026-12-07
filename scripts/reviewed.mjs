import { readFile } from 'node:fs/promises';
import { database, transaction } from './db.mjs';
import { editionModel, publicUrl } from '../src/model.mjs';
import { normalizeSource } from '../src/source-url.mjs';

const claimForField = new Map([
  ['deadline','deadline'], ['event_status','status'], ['dates','dates'],
  ['application','application'], ['eligibility','eligibility'],
]);

const file = JSON.parse(await readFile(process.argv[2], 'utf8'));
const results = file.map(({ edition, campus_id, reason, source_url, report_fingerprint }) => {
  const checked = editionModel.parse(edition);
  const source = normalizeSource(publicUrl.parse(source_url));
  if (!checked.sources.some(item => normalizeSource(item.url) === source && (checked.verification === 'lead' || item.kind !== 'directory')) || typeof reason !== 'string' || !reason.trim()) {
    throw new Error('Include an evidence URL and review reason for each edition');
  }
  if (report_fingerprint && !/^[a-f0-9]{64}$/.test(report_fingerprint)) throw new Error('Invalid report fingerprint');
  return { edition: checked, campus_id, reason, source, report_fingerprint };
});
await database(process.env.RESEARCH_DATABASE_URL, db => transaction(db, async () => {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('hackathon research review'))");
  for (const { edition, campus_id, reason, source, report_fingerprint } of results) {
    const { rows: [previous] } = await db.query('SELECT edition FROM research.reviewed_editions WHERE id=$1',[edition.id]);
    if (previous && (previous.edition.event_key !== edition.event_key || previous.edition.edition_key !== edition.edition_key)) {
      throw new Error('Edition identity changed');
    }
    const serialized = JSON.stringify(edition);
    if (report_fingerprint) {
      const { rows: [report] } = await db.query('SELECT kind,payload,state FROM research.report_queue WHERE fingerprint=$1 FOR UPDATE',[report_fingerprint]);
      if (!report || (report.kind === 'correction' && report.payload.edition !== edition.id) || edition.verification !== 'verified') {
        throw new Error('The verified edition must match the referenced report');
      }
      if (report.state === 'closed') throw new Error('Cannot apply a closed report');
      if (report.state === 'verified') {
        const evidence = await db.query(
          'SELECT 1 FROM research.audit WHERE report_fingerprint=$1 AND after_value=$2::jsonb AND source_url=$3',
          [report_fingerprint,serialized,source],
        );
        if (!evidence.rowCount) throw new Error('Report already resolved with a different review');
        continue;
      }
      const claim = report.kind === 'correction' ? claimForField.get(report.payload.field) : 'affiliation';
      if (claim && !edition.sources.some(item => item.kind !== 'directory' &&
        normalizeSource(item.url) === source && item.claims.includes(claim))) {
        throw new Error('Selected official source must support the disputed field');
      }
      await db.query("UPDATE research.report_queue SET state='verified',resolution=$2 WHERE fingerprint=$1",[report_fingerprint,reason]);
      await db.query("UPDATE research.records SET status='verified' WHERE id='report-'||$1",[report_fingerprint]);
    }
    if (previous && Date.parse(previous.edition.verified_at) > Date.parse(edition.verified_at)) {
      throw new Error('Review is older than the current record');
    }
    const { rowCount } = await db.query(`INSERT INTO research.reviewed_editions
      (id, edition) VALUES ($1,$2) ON CONFLICT(id) DO UPDATE SET edition=EXCLUDED.edition,reviewed_at=now()
      WHERE reviewed_editions.edition IS DISTINCT FROM EXCLUDED.edition
      AND (reviewed_editions.edition->>'verified_at')::timestamptz <= (EXCLUDED.edition->>'verified_at')::timestamptz`, [edition.id,serialized]);
    if (rowCount || report_fingerprint) {
      await db.query('INSERT INTO research.audit(edition_id,before_value,after_value,reason,source_url,report_fingerprint) VALUES ($1,$2,$3,$4,$5,$6)',
        [edition.id,previous ? JSON.stringify(previous.edition) : null,serialized,reason,source,report_fingerprint ?? null]);
    }
    if (!rowCount) continue;
    await db.query(`INSERT INTO research.records
      (id,record_type,campus_id,event_id,state,title,aliases,notes,source_url,status,checked_at,details)
      VALUES ($1,'edition',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title,aliases=EXCLUDED.aliases,notes=EXCLUDED.notes,
      source_url=EXCLUDED.source_url,status=EXCLUDED.status,checked_at=EXCLUDED.checked_at,details=EXCLUDED.details`,
      [`edition-${edition.id}`,campus_id,edition.event_key,edition.state,edition.name,edition.aliases.join(' '),
        reason,source,edition.verification,edition.verified_at,serialized]);
    if (campus_id) {
      await db.query(`INSERT INTO research.records
        (id,record_type,campus_id,event_id,state,title,notes,source_url,status,checked_at)
        VALUES ($1,'campus-check',$2,$3,$4,$5,$6,$7,'found',$8)
        ON CONFLICT(id) DO NOTHING`,
        [`campus-${campus_id}-${edition.id}-${edition.verified_at}`,campus_id,edition.event_key,
          edition.state,edition.campus,reason,source,edition.verified_at]);
    }
  }
}));
console.log(JSON.stringify({ reviewed: results.length }));
