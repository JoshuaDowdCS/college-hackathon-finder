import { readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { database, transaction } from './db.mjs';

const backlogPath = resolve(process.env.FINDER_STATE_ROOT ?? '.', 'BACKLOG.md');
const format = /\x60\x60\x60json\s*([\s\S]*?)\x60\x60\x60/;
const priorities = { event_status:0, deadline:5, dates:10 };

const result = await database(process.env.REPORT_MODERATOR_URL, async remote => {
  const { rows:received } = await remote.query(`SELECT fingerprint,received_at,kind,payload
    FROM intake.reports WHERE mirrored_at IS NULL ORDER BY received_at,fingerprint LIMIT 250`);
  const result = await database(process.env.RESEARCH_DATABASE_URL, db => transaction(db, async () => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('hackathon intake pull'))");
    for (const row of received) {
      const priority = priorities[row.payload.field] ?? 30;
      const payload = JSON.stringify(row.payload);
      await db.query(`INSERT INTO research.report_queue(fingerprint,received_at,kind,payload,priority)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[row.fingerprint,row.received_at,row.kind,payload,priority]);
      await db.query(`INSERT INTO research.records
        (id,record_type,event_id,title,notes,source_url,status,checked_at,details)
        VALUES ('report-'||$1,$2,$3,$4,$5,$6,'pending',$7,$8) ON CONFLICT DO NOTHING`,
        [row.fingerprint,row.kind==='correction'?'correction':'lead',row.payload.edition ?? null,
          row.payload.name ?? `Correction to ${row.payload.edition}`,row.payload.proposed ?? row.payload.campus,
          row.payload.source_url,row.received_at,payload]);
    }
    const { rows: pending } = await db.query(`SELECT fingerprint,kind,payload,priority FROM research.report_queue
      WHERE state='pending' ORDER BY priority,received_at LIMIT 250`);
    const { rows: recurring } = await db.query(`SELECT payload->>'field' AS field, count(*)::int AS reports
      FROM research.report_queue WHERE kind='correction' AND received_at > now()-interval '30 days'
      GROUP BY 1 HAVING count(DISTINCT payload->>'edition') >= 3`);
    return { pending, recurring, fetched:received.length };
  }));
  if (received.length) {
    await remote.query('UPDATE intake.reports SET mirrored_at=now() WHERE fingerprint=ANY($1)',[received.map(row => row.fingerprint)]);
  }
  return result;
});

const contents = await readFile(backlogPath,'utf8');
const match = format.exec(contents);
if (!match) throw new Error('Backlog has no fenced JSON');
const backlog = JSON.parse(match[1]);
const existing = new Set(backlog.tasks.map(task => task.id));
const pending = new Set(result.pending.map(row => `report-${row.fingerprint}`));
for (const task of backlog.tasks) {
  if (task.area === 'moderation' && task.status === 'ready' && !pending.has(task.id)) task.status = 'deferred';
}
for (const row of result.pending) {
  const id = `report-${row.fingerprint}`;
  const task = backlog.tasks.find(task => task.id === id);
  if (task?.status === 'deferred') task.status = 'ready';
  if (existing.has(id)) continue;
  backlog.tasks.push({
    id,title:row.kind === 'event' ? 'Verify event submission' : 'Verify correction submission',
    area:'moderation',backend:'hosted',status:'ready',priority:row.priority,revision:1,
    acceptance:['Read the matching private archive record. Confirm the claim against an official source and return the evidence and unresolved facts.'],
    allowed:['Countercheck public organizer and university evidence. Access the matching private archive record on the Mac.'],
  });
}
for (const row of result.recurring) {
  const id = `recurring-correction-${row.field.replaceAll('_','-')}`;
  if (existing.has(id)) continue;
  backlog.tasks.push({
    id,title:`Investigate repeated ${row.field} corrections`,area:'verification',backend:'hosted',status:'ready',priority:25,revision:1,
    acceptance:['Review the repeated field-level corrections, confirm a common cause, and propose a sanitized offline regression fixture.'],
    allowed:['Private report archive and public source adapter code'],
  });
}
const fence = '\x60\x60\x60';
const next = contents.replace(format, () => `${fence}json\n${JSON.stringify(backlog,null,2)}\n${fence}`);
if (next !== contents) {
  const temporary = `${backlogPath}.${process.pid}.tmp`;
  await writeFile(temporary,next,{mode:0o600,flag:'wx'});
  if (await readFile(backlogPath,'utf8') !== contents) throw new Error('Backlog changed during intake pull. Retry the merge.');
  await rename(temporary,backlogPath);
}
console.log(JSON.stringify({fetched:result.fetched,pending:result.pending.length,recurring:result.recurring.length}));
