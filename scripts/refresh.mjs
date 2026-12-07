import { database, transaction } from './db.mjs';
import { fetchMlh, sourceId, sourceUrl } from './adapters/mlh.mjs';

const items = await fetchMlh().then(leads => ({leads}), error => ({error:error.message.slice(0,160)}));
await database(process.env.RESEARCH_DATABASE_URL, db => transaction(db, async () => {
  const {leads,error} = items.leads?.length ? items : {error:items.error ?? 'Empty US discovery results'};
  if (error) {
    await db.query(`INSERT INTO research.source_health(id,last_attempt,consecutive_failures,error)
      VALUES ($1,now(),1,$2)
      ON CONFLICT(id) DO UPDATE SET last_attempt=now(),consecutive_failures=source_health.consecutive_failures+1,error=$2`,
      [sourceId,error]);
    console.log(JSON.stringify({source:sourceId,status:'failed'}));
    return;
  }
  for (const lead of leads) {
    await db.query(`INSERT INTO research.records
      (id,record_type,state,title,notes,source_url,status,checked_at,details)
      VALUES ($1,'lead',$2,$3,$4,$5,'unresolved',now(),$6)
      ON CONFLICT(id) DO UPDATE SET state=EXCLUDED.state,title=EXCLUDED.title,checked_at=EXCLUDED.checked_at,details=EXCLUDED.details`,
      [lead.id,lead.state,lead.title,lead.notes,sourceUrl,JSON.stringify(lead.details)]);
  }
  await db.query(`INSERT INTO research.source_health(id,last_attempt,last_success) VALUES ($1,now(),now())
    ON CONFLICT(id) DO UPDATE SET last_attempt=now(),last_success=now(),consecutive_failures=0,error=NULL`,[sourceId]);
  console.log(JSON.stringify({source:sourceId,status:'ok',leads:leads.length}));
}));
if (!items.leads?.length) process.exitCode = 1;
