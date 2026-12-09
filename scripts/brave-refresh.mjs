import { braveCampusSourceId, makeBraveCampusSearchSource } from './adapters/brave-search.mjs';
import {
  braveAttemptDue, braveBudgetExhausted, braveMaxPerRefresh, reserveBraveAttempt,
} from './brave-search-policy.mjs';

export function makeBraveCampusSearchSources({
  candidates, pilot, health, enabled, monthlyLimit, metrics, deadline,
  now = new Date(),
}) {
  const pilotIds = new Set(pilot.campusIds);
  return (pilot.completedAt ? [] : candidates.filter(campus => pilotIds.has(campus.campusId)))
    .filter(campus => braveAttemptDue(health.get(braveCampusSourceId(campus.campusId)), pilot.startedAt, now, { enabled }))
    .sort((a, b) => Number(new Date(health.get(braveCampusSourceId(a.campusId))?.last_attempt ?? 0)) -
      Number(new Date(health.get(braveCampusSourceId(b.campusId))?.last_attempt ?? 0)))
    .slice(0, braveMaxPerRefresh())
    .map(campus => {
      const source = makeBraveCampusSearchSource(campus, { metrics });
      return {
        ...source,
        async reserveAttempt(db, attemptedAt) {
          if (metrics.budgetExhausted || attemptedAt.getTime() >= deadline) return null;
          const reservation = await reserveBraveAttempt(db, source.id, pilot.startedAt, attemptedAt, {
            monthlyLimit, activePilot: true,
          });
          if (reservation === braveBudgetExhausted) {
            metrics.budgetExhausted = true;
            return null;
          }
          return reservation;
        },
      };
    });
}
