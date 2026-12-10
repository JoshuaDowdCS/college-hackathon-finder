import { tavilyCampusSourceId, makeTavilyCampusSearchSource } from './adapters/tavily-search.mjs';
import {
  reserveTavilyAttempt, tavilyAttemptDue, tavilyBudgetExhausted, tavilyMaxPerRefresh,
} from './tavily-search-policy.mjs';

export function makeTavilyCampusSearchSources({
  candidates, pilot, health, enabled, monthlyLimit, metrics, now = new Date(),
}) {
  if (!enabled || pilot.completedAt || !pilot.startedAt) return [];
  const pilotIds = new Set(pilot.campusIds);
  return candidates.filter(campus => pilotIds.has(campus.campusId))
    .filter(campus => tavilyAttemptDue(health.get(tavilyCampusSourceId(campus.campusId)), pilot.startedAt, now, { enabled }))
    .sort((a, b) => Number(new Date(health.get(tavilyCampusSourceId(a.campusId))?.last_attempt ?? 0)) -
      Number(new Date(health.get(tavilyCampusSourceId(b.campusId))?.last_attempt ?? 0)) ||
      a.campusId.localeCompare(b.campusId))
    .slice(0, tavilyMaxPerRefresh())
    .map(campus => {
      const source = makeTavilyCampusSearchSource(campus, { metrics });
      return {
        ...source,
        async reserveAttempt(db, attemptedAt) {
          if (metrics.budgetExhausted) return null;
          const reservation = await reserveTavilyAttempt(
            db, source.id, campus.campusId, pilot.startedAt, attemptedAt, { monthlyLimit },
          );
          if (reservation === tavilyBudgetExhausted) {
            metrics.budgetExhausted = true;
            return null;
          }
          return reservation;
        },
      };
    });
}

