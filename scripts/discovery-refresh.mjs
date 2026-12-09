import { normalizeSource } from '../src/source-url.mjs';
import { transaction } from './db.mjs';

export function interleaveSourceFamilies(families) {
  if (!Array.isArray(families) || families.some(family => !Array.isArray(family))) {
    throw new TypeError('Discovery source families must be arrays');
  }
  const result = [];
  const longest = Math.max(0, ...families.map(family => family.length));
  for (let index = 0; index < longest; index += 1) {
    for (const family of families) if (index < family.length) result.push(family[index]);
  }
  return result;
}

async function fetchSource(source, attemptedAt, paceRequest) {
  try {
    const data = paceRequest ? await source.fetchLeads(attemptedAt, { paceRequest }) : await source.fetchLeads();
    if (data && !Array.isArray(data) && data.unsupported === true) {
      return { source, attemptedAt, status: 'unsupported', error: 'unsupported', liveWhaleProgress: data.liveWhaleProgress };
    }
    const { leads, withdrawnIds = [], legacyWithdrawals = [], liveWhaleProgress } = Array.isArray(data) ? { leads: data } : data;
    const validId = id => typeof id === 'string' && id.startsWith(source.id + '-');
    if (!Array.isArray(leads) || !Array.isArray(withdrawnIds) ||
        !leads.every(lead => validId(lead?.id)) || !withdrawnIds.every(validId) ||
        !Array.isArray(legacyWithdrawals) || !legacyWithdrawals.every(item => validId(item?.id) &&
          typeof item.sourceUrl === 'string' && typeof item.notes === 'string' &&
          (item.organizerCandidate === undefined || typeof item.organizerCandidate === 'string'))) {
      throw new Error('Discovery adapter returned invalid updates');
    }
    if (leads.length === 0 && withdrawnIds.length === 0 && !source.allowEmpty) {
      throw new Error('Empty US discovery results');
    }
    const withdrawn = new Set(withdrawnIds);
    const active = leads.filter(lead => !withdrawn.has(lead.id)).map(lead => ({
      ...lead,
      sourceUrl: normalizeSource(lead.sourceUrl ?? source.url, { preserveFragment: source.preserveResultFragments }),
    }));
    return { source, attemptedAt, leads: active, withdrawnIds: [...withdrawn], liveWhaleProgress,
      legacyWithdrawals: legacyWithdrawals.map(item => ({ ...item, sourceUrl: normalizeSource(item.sourceUrl) })), error: null };
  } catch (error) {
    return { source, attemptedAt, status: 'failed', error: String(error?.message ?? error).slice(0, 160) };
  }
}

export async function recordSource(db, { source, attemptedAt, leads, withdrawnIds, legacyWithdrawals, liveWhaleProgress, error, status = 'ok' }) {
  const sourceStatus = error === 'unsupported' ? 'unsupported' : error ? 'failed' : status;
  return transaction(db, async () => {
    const checkpoint = liveWhaleProgress;
    if (checkpoint) {
      const token = source.liveWhaleReservationToken ?? null;
      const { rowCount } = await db.query(`
        INSERT INTO research.livewhale_progress(campus_id,version,progress,updated_at)
        VALUES ($1,$2 + 1,$3::jsonb,$4)
        ON CONFLICT(campus_id) DO UPDATE SET version=EXCLUDED.version, progress=EXCLUDED.progress,
          reservation_token=NULL, reserved_at=NULL, updated_at=EXCLUDED.updated_at
        WHERE research.livewhale_progress.version=$2
          AND ((research.livewhale_progress.reservation_token IS NULL AND $5::uuid IS NULL)
            OR research.livewhale_progress.reservation_token=$5::uuid)
        RETURNING campus_id
      `, [source.campusId, checkpoint.expectedVersion, JSON.stringify(checkpoint.progress), attemptedAt, token]);
      if (!rowCount) return { source: source.id, status: 'superseded', leads: 0 };
    } else if (source.liveWhaleReservationToken) {
      const { rowCount } = await db.query(`UPDATE research.livewhale_progress SET reservation_token=NULL,reserved_at=NULL
        WHERE campus_id=$1 AND reservation_token=$2::uuid`, [source.campusId, source.liveWhaleReservationToken]);
      if (!rowCount) return { source: source.id, status: 'superseded', leads: 0 };
    }
    const { rowCount } = await db.query(`
      INSERT INTO research.source_health(id,last_attempt,last_success,consecutive_failures,error)
      VALUES ($1,$2,CASE WHEN $4='ok' THEN $2::timestamptz END,
        CASE WHEN $4='failed' THEN 1 ELSE 0 END,$3)
      ON CONFLICT(id) DO UPDATE SET
        last_attempt=EXCLUDED.last_attempt,
        last_success=coalesce(EXCLUDED.last_success,source_health.last_success),
        consecutive_failures=CASE WHEN $4='failed' THEN source_health.consecutive_failures+1 ELSE 0 END,
        error=EXCLUDED.error
      WHERE source_health.last_attempt <= EXCLUDED.last_attempt
    `, [source.id, attemptedAt, error, sourceStatus]);

    if (rowCount === 0) return { source: source.id, status: 'superseded', leads: 0 };
    if (sourceStatus !== 'ok') return { source: source.id, status: sourceStatus, leads: 0 };

    for (const lead of leads) {
      await db.query(`
        INSERT INTO research.records AS saved
          (id,record_type,state,title,notes,source_url,status,checked_at,details,campus_id,aliases,discovery_source_id)
        VALUES ($1,'lead',$2,$3,$4,$5,'unresolved',$6,$7,
          (SELECT id FROM research.campuses WHERE id=$8),$9,$10)
        ON CONFLICT(id) DO UPDATE SET
          state=EXCLUDED.state, title=EXCLUDED.title, notes=EXCLUDED.notes, source_url=EXCLUDED.source_url,
          checked_at=EXCLUDED.checked_at, details=saved.details || EXCLUDED.details, status=EXCLUDED.status,
          campus_id=coalesce(EXCLUDED.campus_id,saved.campus_id),
          aliases=coalesce(nullif(EXCLUDED.aliases,''),saved.aliases),
          discovery_source_id=EXCLUDED.discovery_source_id
        WHERE saved.record_type='lead' AND saved.status IN ('unresolved','withdrawn')
          AND saved.discovery_source_id = EXCLUDED.discovery_source_id
          AND saved.checked_at <= EXCLUDED.checked_at
      `, [
        lead.id, lead.state, lead.title, lead.notes, lead.sourceUrl, attemptedAt,
        JSON.stringify(lead.details), source.campusId ?? null, source.campusName ?? '', source.id,
      ]);
    }

    let withdrawn = 0;
    if (withdrawnIds.length) {
      const result = await db.query(`
        UPDATE research.records SET status='withdrawn', checked_at=$2
        WHERE id=ANY($1::text[]) AND record_type='lead' AND status='unresolved' AND checked_at <= $2
          AND discovery_source_id=$3
      `, [withdrawnIds, attemptedAt, source.id]);
      withdrawn = result.rowCount;
    }

    if (legacyWithdrawals.length) {
      // A pre-scoping ID could belong to a different feed on this campus.
      // Match the recorded URL and parser note before retiring an old row.
      const result = await db.query(`
        UPDATE research.records AS saved SET status='withdrawn', checked_at=$2
        FROM jsonb_to_recordset($1::jsonb) AS legacy(id text, "sourceUrl" text, notes text, "organizerCandidate" text)
        WHERE saved.id=legacy.id AND saved.source_url=legacy."sourceUrl" AND saved.notes=legacy.notes
          AND (legacy."organizerCandidate" IS NULL OR saved.details->>'organizerCandidate'=legacy."organizerCandidate")
          AND saved.record_type='lead' AND saved.status='unresolved' AND saved.checked_at <= $2
          AND saved.discovery_source_id=$3
      `, [JSON.stringify(legacyWithdrawals), attemptedAt, source.id]);
      withdrawn += result.rowCount;
    }

    return { source: source.id, status: 'ok', leads: leads.length, withdrawn };
  });
}

export async function refreshSources(db, sources) {
  const results = new Array(sources.length);
  let cursor = 0;
  let fatal = null;
  let persistence = Promise.resolve();
  const serializeWrite = write => {
    const current = persistence.then(write);
    persistence = current.catch(() => {});
    return current;
  };
  const save = result => serializeWrite(async () => {
    try {
      results[result.index] = await recordSource(db, { ...result, error: result.error ?? (result.status === 'unsupported' ? 'unsupported' : null) });
    } catch (error) {
      if (!/^2[23][0-9A-Z]{3}$/.test(error?.code ?? '')) throw error;
      results[result.index] = await recordSource(db, { ...result, error: `Invalid source data (${error.code})`, status: 'failed' });
    }
  });
  await Promise.all(Array.from({ length: Math.min(4, sources.length) }, async () => {
    for (;;) {
      if (fatal) return;
      const index = cursor++;
      if (index >= sources.length) return;
      try {
        const source = sources[index];
        let attemptedAt = new Date();
        if (source.reserveAttempt) {
          // Use the writer queue so the reservation cannot run inside another
          // source's transaction on this connection.
          attemptedAt = await serializeWrite(() => !fatal && source.reserveAttempt(db, attemptedAt));
          if (fatal) return;
          if (!attemptedAt) {
            results[index] = { source: source.id, status: 'superseded', leads: 0 };
            continue;
          }
        }
        const paceRequest = source.launchPacedRequest ? async request => {
          const { responsePromise } = await serializeWrite(() => source.launchPacedRequest(db, request));
          return responsePromise;
        } : null;
        const result = await fetchSource(source, attemptedAt, paceRequest);
        if (fatal) return;
        await save({ ...result, index });
      } catch (error) {
        fatal ??= error;
        return;
      }
    }
  }));
  await persistence;
  if (fatal) throw fatal;

  const failures = results.filter(result => result.status === 'failed').length;
  return {
    status: failures === 0 ? 'ok' : failures === results.length ? 'failed' : 'partial',
    leads: results.reduce((total, source) => total + source.leads, 0),
    sources: results,
  };
}
