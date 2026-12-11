import { transaction } from './db.mjs';

const cohortId = 'campus-provider-cohort';
const dailyIntervalMs = 24 * 60 * 60 * 1000;
const currentOrderingVersion = 'ipeds-level-interleave-v2';

export function cohortProvidersAttempted(campuses, health, sourceIdsFor, startedAt) {
  const startedMs = new Date(startedAt).getTime();
  if (!Array.isArray(campuses) || !(health instanceof Map) || typeof sourceIdsFor !== 'function' || !Number.isFinite(startedMs)) return false;
  return campuses.every(campus => {
    const sourceIds = sourceIdsFor(campus);
    return Array.isArray(sourceIds) && sourceIds.length > 0 && sourceIds.every(id => {
      const attempt = health.get(id)?.last_attempt;
      const attemptedAt = attempt ? new Date(attempt).getTime() : NaN;
      return Number.isFinite(attemptedAt) && attemptedAt >= startedMs;
    });
  });
}

export function campusDiscoveryProviderIds(campus, { includeInvolve = true, localistSourceIds = [] } = {}) {
  if (!campus || typeof campus.campusId !== 'string' || !Array.isArray(localistSourceIds) ||
      !localistSourceIds.every(id => typeof id === 'string' && id.startsWith(`localist-auto-${campus.campusId}-`))) {
    throw new TypeError('Invalid campus provider configuration');
  }
  if (campus.isNonEdu) return [`ics-auto-${campus.campusId}`];
  return [
    ...(includeInvolve ? [`involve-${campus.campusId}`] : []),
    `tribe-${campus.campusId}`,
    `ics-auto-${campus.campusId}`,
    `livewhale-${campus.campusId}`,
    ...localistSourceIds,
  ];
}

export function selectNextCampusCohort(campuses, previousIds, limit) {
  if (!Array.isArray(campuses) || !Array.isArray(previousIds) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError('Invalid campus discovery cohort');
  }
  if (!campuses.length) return [];
  const previousLast = previousIds.at(-1);
  const previousIndex = campuses.findIndex(campus => campus.campusId === previousLast);
  const start = previousIndex < 0 ? 0 : (previousIndex + 1) % campuses.length;
  const size = Math.min(limit, campuses.length - start);
  return Array.from({ length: size }, (_, offset) => campuses[start + offset]);
}

export async function planCampusDiscoveryCohort(db, campuses, health, sourceIdsFor, { now = new Date(), limit = 64 } = {}) {
  if (!Array.isArray(campuses) || !(health instanceof Map) || typeof sourceIdsFor !== 'function' ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isFinite(now.getTime())) {
    throw new TypeError('Invalid campus discovery state');
  }
  if (!campuses.length) return [];
  const byId = new Map(campuses.map(campus => [campus.campusId, campus]));
  if (byId.size !== campuses.length || campuses.some(campus => typeof campus.campusId !== 'string')) {
    throw new Error('Campus candidates require unique identifiers');
  }
  return transaction(db, async () => {
    await db.query(`INSERT INTO research.campus_discovery_state (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`, [cohortId]);
    const { rows: [state] } = await db.query(
      'SELECT campus_ids, started_at, ordering_version FROM research.campus_discovery_state WHERE id=$1 FOR UPDATE', [cohortId],
    );
    const activeIds = (state.campus_ids ?? []).filter(id => byId.has(id));
    const active = activeIds.map(id => byId.get(id));
    const startMs = new Date(state.started_at).getTime();
    const complete = active.length > 0 && cohortProvidersAttempted(active, health, sourceIdsFor, state.started_at);
    const shouldAdvance = active.length === 0 ||
      (complete && now.getTime() - startMs >= dailyIntervalMs);
    if (!shouldAdvance) {
      if (activeIds.length !== state.campus_ids.length) {
        await db.query('UPDATE research.campus_discovery_state SET campus_ids=$2, updated_at=$3 WHERE id=$1', [cohortId, activeIds, now]);
      }
      return active;
    }

    let selected;
    const orderingVersion = currentOrderingVersion;
    if (activeIds.length > 0 && state.ordering_version !== currentOrderingVersion) {
      // Legacy cursors cannot map cleanly into the interleaved order. Finish
      // the persisted cohort, then begin one clean cycle under the new order.
      selected = campuses.slice(0, limit);
    } else {
      selected = selectNextCampusCohort(campuses, activeIds, limit);
    }
    const ids = selected.map(campus => campus.campusId);
    await db.query(`UPDATE research.campus_discovery_state SET campus_ids=$2, started_at=$3, updated_at=$3,
      ordering_version=$4 WHERE id=$1`, [cohortId, ids, now, orderingVersion]);
    return selected;
  });
}
