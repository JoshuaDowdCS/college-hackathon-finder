import { randomUUID } from 'node:crypto';
import { transaction } from './db.mjs';

export async function reserveLiveWhaleCampus(db, { campusId, initialProgress, leaseMs = 10 * 60 * 1000 }) {
  const token = randomUUID();
  return transaction(db, async () => {
    await db.query(`INSERT INTO research.livewhale_progress(campus_id,version,progress)
      VALUES ($1,0,$2::jsonb) ON CONFLICT(campus_id) DO NOTHING`, [campusId, JSON.stringify(initialProgress)]);
    const { rows: [stored] } = await db.query(`SELECT version,progress,reservation_token,
        reserved_at > clock_timestamp() - ($2::integer * interval '1 millisecond') AS reservation_active
      FROM research.livewhale_progress WHERE campus_id=$1 FOR UPDATE`, [campusId, leaseMs]);
    if (stored.reservation_token && stored.reservation_active) return null;
    if (stored.progress?.complete !== true && stored.progress?.dateBasis !== 'utc') {
      const { rows: [normalized] } = await db.query(`UPDATE research.livewhale_progress
        SET version=version+1,progress=$2::jsonb,updated_at=clock_timestamp()
        WHERE campus_id=$1 RETURNING version,progress`, [campusId, JSON.stringify(initialProgress)]);
      stored.version = normalized.version;
      stored.progress = normalized.progress;
    }
    const { rows: [clock] } = await db.query('SELECT clock_timestamp() AS reserved_at');
    await db.query(`UPDATE research.livewhale_progress SET reservation_token=$2::uuid,reserved_at=$3,updated_at=$3
      WHERE campus_id=$1`, [campusId, token, clock.reserved_at]);
    return { token, version: stored.version, progress: stored.progress, reservedAt: clock.reserved_at };
  });
}

export async function launchPacedLiveWhaleRequest(db, request, { intervalMs = 1300 } = {}) {
  let responsePromise;
  await transaction(db, async () => {
    const { rows: [rate] } = await db.query(`SELECT GREATEST(0, $1::bigint -
        (EXTRACT(EPOCH FROM (clock_timestamp()-last_started_at))*1000)::bigint) AS wait_ms
      FROM research.livewhale_rate_limit WHERE singleton=true FOR UPDATE`, [intervalMs]);
    if (!rate) throw new Error('LiveWhale request limiter is not initialized');
    const waitMs = Number(rate.wait_ms);
    if (waitMs > 0) await db.query('SELECT pg_sleep($1::double precision)', [waitMs / 1000]);
    responsePromise = Promise.resolve(request());
    // A fast rejection may arrive before the transaction commits. Attach a
    // handler immediately; the caller still awaits the original promise after
    // the lock is released, so transport errors remain visible to the adapter.
    responsePromise.catch(() => {});
    await db.query(`UPDATE research.livewhale_rate_limit SET last_started_at=clock_timestamp()
      WHERE singleton=true`);
  });
  return { responsePromise };
}

export async function pacedLiveWhaleRequest(db, request, options) {
  const { responsePromise } = await launchPacedLiveWhaleRequest(db, request, options);
  return await responsePromise;
}

export function liveWhaleComplete(progressByCampus, campusId) {
  return progressByCampus.get(campusId)?.progress?.complete === true;
}

export function maskIncompleteLiveWhaleHealth(health, campuses, progressByCampus) {
  const masked = new Map(health);
  for (const campus of campuses) {
    if (liveWhaleComplete(progressByCampus, campus.campusId)) continue;
    const id = `livewhale-${campus.campusId}`;
    masked.set(id, { ...(health.get(id) ?? {}), last_attempt: null });
  }
  return masked;
}

export function selectLiveWhaleRequestBatch(campuses, progressByCampus, health, checkedRecently, limit = 64) {
  if (!Array.isArray(campuses) || !Number.isSafeInteger(limit) || limit < 1 || limit > 64) {
    throw new TypeError('Invalid LiveWhale request batch');
  }
  return campuses.filter(campus => {
    const id = `livewhale-${campus.campusId}`;
    const coolingDownAfterFailure = Boolean(health.get(id)?.error) && checkedRecently.has(id);
    return !coolingDownAfterFailure && (!liveWhaleComplete(progressByCampus, campus.campusId) || !checkedRecently.has(id));
  })
    .sort((a, b) => {
      const attempted = campus => {
        const value = health.get(`livewhale-${campus.campusId}`)?.last_attempt;
        return value ? new Date(value).getTime() : 0;
      };
      return attempted(a) - attempted(b) || a.campusId.localeCompare(b.campusId);
    }).slice(0, limit);
}
