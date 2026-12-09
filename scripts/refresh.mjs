import { database } from './db.mjs';
import { fetchMlh, sourceId, sourceUrl } from './adapters/mlh.mjs';
import { fetchMlhSchedule, mlhScheduleSourceId, mlhScheduleUrl } from './adapters/mlh-schedule.mjs';
import { hackHqSource } from './adapters/hackhq.mjs';
import { makeLocalistSource } from './adapters/localist.mjs';
import { fetchPublicEduText } from './adapters/fetch-text.mjs';
import { makeInvolveSource } from './adapters/involve.mjs';
import { makeTribeCalendarSource } from './adapters/tribe-calendar.mjs';
import { makeCampusIcsSource } from './adapters/campus-ical.mjs';
import { braveCampusSourceId, makeBraveCampusSearchSource } from './adapters/brave-search.mjs';
import { braveAttemptDue, braveBudgetExhausted, braveLiveKey, braveMaxPerRefresh, braveMonthlyQueryLimit, braveRequestPriceUsd, reserveBraveAttempt } from './brave-search-policy.mjs';
import { listCampusInvolveCandidates, campusLocalistOrigins, selectCampusCalendarRetries, campusInvolveBatchSize, campusInvolveConfirmedLimit } from './campus-involve-candidates.mjs';
import { planCampusDiscoveryBatch } from './campus-discovery-state.mjs';
import { interleaveSourceFamilies, refreshSources } from './discovery-refresh.mjs';

const campusCalendars = [
  { id: 'localist-aims', campusId: '126207', campusName: 'Aims Community College', origin: 'https://events.aims.edu', state: 'CO', timeZone: 'America/Denver' },
  { id: 'localist-delaware', campusId: '130943', campusName: 'University of Delaware', origin: 'https://events.udel.edu', state: 'DE', timeZone: 'America/New_York' },
  { id: 'localist-florida-state', campusId: '134097', campusName: 'Florida State University', origin: 'https://calendar.fsu.edu', state: 'FL', timeZone: 'America/New_York' },
  { id: 'localist-nc-state', campusId: '199193', campusName: 'North Carolina State University', origin: 'https://calendar.ncsu.edu', state: 'NC', timeZone: 'America/New_York' },
  { id: 'localist-oregon', campusId: '209551', campusName: 'University of Oregon', origin: 'https://calendar.uoregon.edu', state: 'OR', timeZone: 'America/Los_Angeles' },
  { id: 'localist-san-jose-state', campusId: '122755', campusName: 'San Jose State University', origin: 'https://events.sjsu.edu', state: 'CA', timeZone: 'America/Los_Angeles' },
  { id: 'localist-uc-san-diego', campusId: '110680', campusName: 'University of California San Diego UCSD', origin: 'https://calendar.ucsd.edu', state: 'CA', timeZone: 'America/Los_Angeles' },
  { id: 'localist-ut-austin', campusId: '228778', campusName: 'University of Texas at Austin', origin: 'https://calendar.utexas.edu', state: 'TX', timeZone: 'America/Chicago' },
];

let legacyMlh;
const readLegacyMlh = () => legacyMlh ??= fetchMlh();

const sources = [
  { id: sourceId, url: sourceUrl, fetchLeads: readLegacyMlh },
  {
    id: mlhScheduleSourceId,
    url: mlhScheduleUrl,
    allowEmpty: true,
    async fetchLeads() {
      const existingLeads = await readLegacyMlh().catch(() => []);
      return fetchMlhSchedule({ existingLeads });
    },
  },
  hackHqSource,
  ...campusCalendars.map(campus => ({ ...makeLocalistSource(campus), campusId: campus.campusId, campusName: campus.campusName })),
];
const braveMetrics = { queries: 0, pageRequests: 0, pageFailures: 0, budgetExhausted: false };
const braveEnabled = Boolean(braveLiveKey());
const braveMonthlyLimit = braveEnabled ? braveMonthlyQueryLimit() : null;
const braveDeadline = Date.now() + 90_000;
let campusSearchPending = 0;
const result = await database(process.env.RESEARCH_DATABASE_URL, async db => {
  const { rows } = await db.query(`SELECT id,name,state,institution_type,homepage,latitude,longitude
    FROM research.campuses WHERE dataset_year >= 2025 AND homepage IS NOT NULL`);
  const now = new Date();
  const nowMs = now.getTime();
  const { rows: healthRows } = await db.query(`SELECT id,last_attempt,last_success,error
    FROM research.source_health WHERE id LIKE 'involve-%' OR id LIKE 'tribe-%' OR id LIKE 'localist-auto-%'
      OR id LIKE 'ics-auto-%' OR id LIKE 'websearch-%'`);
  const health = new Map(healthRows.map(row => [row.id, row]));
  const checkedRecently = new Set(healthRows.filter(row => row.last_attempt && nowMs - new Date(row.last_attempt).getTime() < 20 * 60 * 60 * 1000).map(row => row.id));
  const candidates = listCampusInvolveCandidates(rows);
  const configuredCampusIds = new Set(campusCalendars.map(campus => campus.campusId));
  const localistAutoCandidates = candidates.flatMap(campus => {
    if (configuredCampusIds.has(campus.campusId)) return [];
    const origins = campusLocalistOrigins(campus.homepage);
    const baseHost = new URL(campus.origin).hostname.replace(/^www\./i, '').replace(/^(?:events|calendar)\./i, '');
    return origins.map(origin => {
      const host = new URL(origin).hostname;
      const variant = host === baseHost ? 'root' : host.startsWith('events.') ? 'events' : 'calendar';
      return { ...campus, origin, variant, sourceId: `localist-auto-${campus.campusId}-${variant}` };
    });
  });
  const sourceIdsForCampus = campus => [
      `involve-${campus.campusId}`,
      `tribe-${campus.campusId}`,
      `ics-auto-${campus.campusId}`,
      braveCampusSourceId(campus.campusId),
      ...localistAutoCandidates.filter(candidate => candidate.campusId === campus.campusId).map(candidate => candidate.sourceId),
  ];
  const { candidates: batchCandidates, startedAt } = await planCampusDiscoveryBatch(db, candidates, health, sourceIdsForCampus, {
    now,
    limit: campusInvolveBatchSize,
    requiresSuccess: id => id.startsWith('websearch-'),
  });
  const searchHealth = campus => health.get(braveCampusSourceId(campus.campusId));
  campusSearchPending = batchCandidates.filter(campus => {
    const success = searchHealth(campus)?.last_success;
    return !success || new Date(success) < new Date(startedAt);
  }).length;
  const campusSearchSources = batchCandidates.filter(campus =>
    braveAttemptDue(searchHealth(campus), startedAt, now, { enabled: braveEnabled }),
  ).sort((a, b) => Number(new Date(searchHealth(a)?.last_attempt ?? 0)) - Number(new Date(searchHealth(b)?.last_attempt ?? 0)))
    .slice(0, braveMaxPerRefresh()).map(campus => {
      const source = makeBraveCampusSearchSource(campus, { metrics: braveMetrics });
      return {
        ...source,
        async reserveAttempt(db, attemptedAt) {
          if (braveMetrics.budgetExhausted || (braveEnabled && attemptedAt.getTime() >= braveDeadline)) return null;
          const reservation = await reserveBraveAttempt(db, source.id, startedAt, attemptedAt, {
            monthlyLimit: braveMonthlyLimit, activeCohort: true,
          });
          if (reservation === braveBudgetExhausted) {
            braveMetrics.budgetExhausted = true;
            return null;
          }
          return reservation;
        },
      };
    });
  const confirmed = selectCampusCalendarRetries(candidates, health, 'involve', { now, limit: campusInvolveConfirmedLimit });
  const confirmedTribe = selectCampusCalendarRetries(candidates, health, 'tribe', { now, limit: 4 });
  const confirmedLocalist = selectCampusCalendarRetries(localistAutoCandidates, health, 'localist-auto', {
    now, limit: campusInvolveConfirmedLimit, sourceIdFor: candidate => candidate.sourceId,
  });
  const confirmedIcs = selectCampusCalendarRetries(candidates, health, 'ics-auto', { now, limit: campusInvolveConfirmedLimit });
  const poll = new Map([...confirmed, ...batchCandidates].map(campus => [campus.campusId, campus]));
  const involveSources = [...poll.values()].filter(campus => !checkedRecently.has(`involve-${campus.campusId}`)).flatMap(campus => {
    try {
      return [makeInvolveSource({
    id: `involve-${campus.campusId}`,
    campusId: campus.campusId,
    campusName: campus.campusName,
    providerCampusName: campus.campusName,
    slug: campus.slug,
    state: campus.state,
    timeZone: campus.timeZone,
      })];
    } catch { return []; }
  });
  const tribePoll = new Map([...confirmedTribe, ...batchCandidates].map(campus => [campus.campusId, campus]));
  const tribeSources = [...tribePoll.values()].filter(campus => !checkedRecently.has(`tribe-${campus.campusId}`)).flatMap(campus => {
    try {
      return [makeTribeCalendarSource({
        id: `tribe-${campus.campusId}`,
        campusId: campus.campusId,
        campusName: campus.campusName,
        state: campus.state,
        timeZone: campus.timeZone,
        origin: campus.origin,
      })];
    } catch { return []; }
  });
  const localistCandidates = [...batchCandidates].flatMap(campus =>
    localistAutoCandidates.filter(candidate => candidate.campusId === campus.campusId));
  const localistPoll = new Map([...confirmedLocalist, ...localistCandidates].map(candidate => [candidate.sourceId, candidate]));
  const localistAutoSources = [...localistPoll.values()].filter(candidate => !checkedRecently.has(candidate.sourceId)).flatMap(candidate => {
    try {
      return [{
        ...makeLocalistSource({
          id: candidate.sourceId,
          origin: candidate.origin,
          state: candidate.state,
          timeZone: candidate.timeZone,
        }, { fetchSource: fetchPublicEduText, speculative: true }),
        campusId: candidate.campusId,
        campusName: candidate.campusName,
      }];
    } catch { return []; }
  });
  const icsPoll = new Map([...confirmedIcs, ...batchCandidates].map(campus => [campus.campusId, campus]));
  const campusIcsSources = [...icsPoll.values()].filter(campus => !checkedRecently.has(`ics-auto-${campus.campusId}`)).flatMap(campus => {
    try {
      return [makeCampusIcsSource({
        id: `ics-auto-${campus.campusId}`,
        campusId: campus.campusId,
        campusName: campus.campusName,
        homepage: campus.origin,
        state: campus.state,
        timeZone: campus.timeZone,
      })];
    } catch { return []; }
  });
  return refreshSources(db, interleaveSourceFamilies([
    sources,
    involveSources,
    tribeSources,
    localistAutoSources,
    campusIcsSources,
    campusSearchSources,
  ]));
});
const checksCompleted = result.sources.filter(source => source.source.startsWith('websearch-') && source.status === 'ok').length;
console.log(JSON.stringify({
  ...result,
  webSearch: {
    enabled: braveEnabled,
    ...braveMetrics,
    checksCompleted,
    checksPending: Math.max(0, campusSearchPending - checksCompleted),
    estimatedCostUsd: Number((braveMetrics.queries * braveRequestPriceUsd).toFixed(3)),
  },
}));
if (result.status !== 'ok') process.exitCode = 1;
