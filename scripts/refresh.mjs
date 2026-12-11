import { database } from './db.mjs';
import { fetchMlh, fetchPreviousMlhSeason, mlhPreviousHtmlSourceId, mlhPreviousHtmlUrl, sourceId, sourceUrl } from './adapters/mlh.mjs';
import { fetchMlhSchedule, mlhScheduleSourceId, mlhScheduleUrl } from './adapters/mlh-schedule.mjs';
import { hackHqSource } from './adapters/hackhq.mjs';
import { hackathonListingsSource } from './adapters/hackathon-listings.mjs';
import { hackClubHackathonsSource } from './adapters/hackclub-hackathons.mjs';
import { collegiateHackathonsSource } from './adapters/collegiate-hackathons.mjs';
import { makeLocalistSource } from './adapters/localist.mjs';
import { fetchPublicEduText } from './adapters/fetch-text.mjs';
import { makeInvolveSource } from './adapters/involve.mjs';
import { makeTribeCalendarSource } from './adapters/tribe-calendar.mjs';
import { makeCampusIcsSource } from './adapters/campus-ical.mjs';
import { initialLiveWhaleProgress, liveWhaleRequestIntervalMs, liveWhaleUtcDate, makeLiveWhaleSource } from './adapters/livewhale.mjs';
import { braveLiveKey, braveMonthlyQueryLimit, braveRequestPriceUsd, completeBravePilot, loadBravePilot } from './brave-search-policy.mjs';
import { makeBraveCampusSearchSources } from './brave-refresh.mjs';
import { braveCampusSourceId } from './adapters/brave-search.mjs';
import { tavilyLiveKey, tavilyMonthlyQueryLimit } from './tavily-search-policy.mjs';
import { loadTavilyPilot, completeTavilyPilot } from './tavily-search-policy.mjs';
import { makeTavilyCampusSearchSources } from './tavily-search-refresh.mjs';
import { tavilyCampusSourceId } from './adapters/tavily-search.mjs';
import { listCampusDiscoveryCandidates, listCampusInvolveCandidates, campusLocalistOrigins, campusCalendarAttemptIsCoolingDown, selectCampusCalendarRetries, campusInvolveBatchSize, campusInvolveConfirmedLimit } from './campus-involve-candidates.mjs';
import { campusDiscoveryProviderIds, planCampusDiscoveryCohort } from './campus-discovery-state.mjs';
import { launchPacedLiveWhaleRequest, maskIncompleteLiveWhaleHealth, reserveLiveWhaleCampus, selectLiveWhaleRequestBatch } from './livewhale-state.mjs';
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
  {
    id: mlhPreviousHtmlSourceId,
    url: mlhPreviousHtmlUrl,
    allowEmpty: true,
    fetchLeads: fetchPreviousMlhSeason,
  },
  hackHqSource,
  hackathonListingsSource,
  hackClubHackathonsSource,
  collegiateHackathonsSource,
  ...campusCalendars.map(campus => ({ ...makeLocalistSource(campus), campusId: campus.campusId, campusName: campus.campusName })),
];
const liveWhaleRequestLimit = 64;
const braveMetrics = { queries: 0, pageRequests: 0, pageFailures: 0, budgetExhausted: false };
const braveEnabled = Boolean(braveLiveKey());
const braveMonthlyLimit = braveEnabled ? braveMonthlyQueryLimit() : null;
const braveDeadline = Date.now() + 90_000;
const tavilyEnabled = Boolean(tavilyLiveKey());
const tavilyMonthlyLimit = tavilyEnabled ? tavilyMonthlyQueryLimit() : null;
const tavilyMetrics = { queries: 0, pageRequests: 0, pageFailures: 0, budgetExhausted: false };
let campusSearchPending = 0;
let pilotSize = 0;
let pilotCompletedAt = null;
const result = await database(process.env.RESEARCH_DATABASE_URL, async db => {
  const { rows } = await db.query(`SELECT id,name,state,institution_type,homepage,latitude,longitude
    FROM research.campuses WHERE dataset_year >= 2025 AND homepage IS NOT NULL`);
  const now = new Date();
  const nowMs = now.getTime();
  const { rows: healthRows } = await db.query(`SELECT id,last_attempt,last_success,consecutive_failures,error
    FROM research.source_health WHERE id LIKE 'involve-%' OR id LIKE 'tribe-%' OR id LIKE 'livewhale-%' OR id LIKE 'localist-auto-%'
      OR id LIKE 'ics-auto-%' OR id LIKE 'websearch-%' OR id LIKE 'tavily-search-%'`);
  const health = new Map(healthRows.map(row => [row.id, row]));
  const { rows: liveWhaleProgressRows } = await db.query(`SELECT campus_id,version,progress,reservation_token,reserved_at,updated_at
    FROM research.livewhale_progress`);
  const liveWhaleProgressByCampus = new Map(liveWhaleProgressRows.map(row => [row.campus_id, {
    version: row.version, progress: row.progress, reservationToken: row.reservation_token,
    reservedAt: row.reserved_at, updatedAt: row.updated_at,
  }]));
  const coolingDownSourceIds = new Set(healthRows.filter(row => campusCalendarAttemptIsCoolingDown(row, now)).map(row => row.id));
  const candidates = listCampusDiscoveryCandidates(rows);
  const searchCandidates = candidates.filter(campus => !campus.isNonEdu);
  const involveCandidates = listCampusInvolveCandidates(rows);
  const involveCandidateIds = new Set(involveCandidates.map(campus => campus.campusId));
  const eduCandidates = candidates.filter(campus => !campus.isNonEdu);
  const cohortHealth = maskIncompleteLiveWhaleHealth(health, eduCandidates, liveWhaleProgressByCampus);
  const pilot = await loadBravePilot(db, searchCandidates, now);
  const tavilyPilot = tavilyEnabled ? await loadTavilyPilot(db, searchCandidates, now) : { campusIds: [], startedAt: null, completedAt: null };
  pilotCompletedAt = pilot.completedAt ?? null;
  const searchHealth = campusId => health.get(braveCampusSourceId(campusId));
  const searchComplete = campusId => {
    const success = searchHealth(campusId)?.last_success;
    return success && new Date(success) >= new Date(pilot.startedAt);
  };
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
  const sourceIdsForCampus = campus => campusDiscoveryProviderIds(campus, {
    includeInvolve: involveCandidateIds.has(campus.campusId),
    localistSourceIds: localistAutoCandidates.filter(candidate => candidate.campusId === campus.campusId).map(candidate => candidate.sourceId),
  });
  const batchCandidates = await planCampusDiscoveryCohort(db, candidates, cohortHealth, sourceIdsForCampus, {
    now,
    limit: campusInvolveBatchSize,
  });
  const pilotIds = new Set(pilot.campusIds);
  pilotSize = pilotIds.size;
  const pilotCampuses = pilotCompletedAt ? [] : searchCandidates.filter(campus => pilotIds.has(campus.campusId));
  campusSearchPending = pilotCompletedAt ? 0 : pilot.campusIds.filter(id => !searchComplete(id)).length;
  const campusSearchSources = makeBraveCampusSearchSources({
    candidates: pilotCampuses, pilot, health, enabled: braveEnabled, monthlyLimit: braveMonthlyLimit,
    metrics: braveMetrics, deadline: braveDeadline, now,
  });
  const tavilyPilotCampuses = tavilyPilot.completedAt ? [] : searchCandidates.filter(campus => tavilyPilot.campusIds.includes(campus.campusId));
  const tavilySearchSources = makeTavilyCampusSearchSources({
    candidates: tavilyPilotCampuses, pilot: tavilyPilot, health, enabled: tavilyEnabled,
    monthlyLimit: tavilyMonthlyLimit, metrics: tavilyMetrics, now,
  });
  const confirmedInvolve = selectCampusCalendarRetries(involveCandidates, health, 'involve', { now, limit: campusInvolveConfirmedLimit });
  const confirmedTribe = selectCampusCalendarRetries(eduCandidates, health, 'tribe', { now, limit: 4 });
  const confirmedLocalist = selectCampusCalendarRetries(localistAutoCandidates, health, 'localist-auto', {
    now, limit: campusInvolveConfirmedLimit, sourceIdFor: candidate => candidate.sourceId,
  });
  const confirmedIcs = selectCampusCalendarRetries(candidates, health, 'ics-auto', { now, limit: campusInvolveConfirmedLimit });
  const confirmedLiveWhale = selectCampusCalendarRetries(eduCandidates, health, 'livewhale', { now, limit: campusInvolveConfirmedLimit });
  const poll = new Map([...confirmedInvolve, ...batchCandidates.filter(campus => involveCandidateIds.has(campus.campusId))]
    .map(campus => [campus.campusId, campus]));
  const involveSources = [...poll.values()].filter(campus => !coolingDownSourceIds.has(`involve-${campus.campusId}`)).flatMap(campus => {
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
  const tribePoll = new Map([...confirmedTribe, ...batchCandidates.filter(campus => !campus.isNonEdu)].map(campus => [campus.campusId, campus]));
  const tribeSources = [...tribePoll.values()].filter(campus => !coolingDownSourceIds.has(`tribe-${campus.campusId}`)).flatMap(campus => {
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
  const localistAutoRetryBudget = { remaining: 2 };
  const localistAutoSources = [...localistPoll.values()].filter(candidate => !coolingDownSourceIds.has(candidate.sourceId)).flatMap(candidate => {
    try {
      return [{
        ...makeLocalistSource({
          id: candidate.sourceId,
          origin: candidate.origin,
          state: candidate.state,
          timeZone: candidate.timeZone,
        }, { fetchSource: fetchPublicEduText, speculative: true, retryBudget: localistAutoRetryBudget }),
        campusId: candidate.campusId,
        campusName: candidate.campusName,
      }];
    } catch { return []; }
  });
  const icsPoll = new Map([...confirmedIcs, ...batchCandidates].map(campus => [campus.campusId, campus]));
  const campusIcsSources = [...icsPoll.values()].filter(campus => !coolingDownSourceIds.has(`ics-auto-${campus.campusId}`)).flatMap(campus => {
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
  const liveWhalePoll = [...new Map([...confirmedLiveWhale, ...batchCandidates.filter(campus => !campus.isNonEdu)].map(campus => [campus.campusId, campus])).values()];
  const liveWhaleChoices = selectLiveWhaleRequestBatch(liveWhalePoll, liveWhaleProgressByCampus, health,
    coolingDownSourceIds, liveWhaleRequestLimit);
  const liveWhaleSources = liveWhaleChoices.map(campus => {
    const source = makeLiveWhaleSource(campus, { progress: liveWhaleProgressByCampus.get(campus.campusId) ?? null });
    source.campusId = campus.campusId;
    source.campusName = campus.campusName;
    if (source.url) {
      source.launchPacedRequest = (db, request) => launchPacedLiveWhaleRequest(db, request,
        { intervalMs: liveWhaleRequestIntervalMs });
      source.reserveAttempt = async (db, requestedAt) => {
        const lease = await reserveLiveWhaleCampus(db, {
          campusId: campus.campusId,
          initialProgress: initialLiveWhaleProgress(liveWhaleUtcDate(requestedAt)),
        });
        if (!lease) return null;
        source.setProgress({ version: lease.version, progress: lease.progress });
        source.liveWhaleReservationToken = lease.token;
        return lease.reservedAt;
      };
    }
    return source;
  });
  const refreshed = await refreshSources(db, interleaveSourceFamilies([
    sources,
    involveSources,
    tribeSources,
    localistAutoSources,
    campusIcsSources,
    liveWhaleSources,
    campusSearchSources,
    tavilySearchSources,
  ]));
  if (pilotSize && !pilotCompletedAt) pilotCompletedAt = await completeBravePilot(db);
  const tavilyPilotCompletedAt = tavilyEnabled && tavilyPilot.campusIds.length && !tavilyPilot.completedAt
    ? await completeTavilyPilot(db) : tavilyPilot.completedAt;
  return { ...refreshed, tavilyPilotCompletedAt };
});
const checksCompleted = result.sources.filter(source => source.source.startsWith('websearch-') && source.status === 'ok').length;
console.log(JSON.stringify({
  ...result,
  webSearch: {
    enabled: braveEnabled,
    pilotSize,
    completedAt: pilotCompletedAt,
    status: !braveEnabled ? 'disabled' : pilotCompletedAt ? 'complete' :
      !pilotSize ? 'waiting-for-schools' : braveMetrics.budgetExhausted ? 'budget-exhausted' : 'in-progress',
    ...braveMetrics,
    checksCompleted,
    checksPending: pilotCompletedAt ? 0 : Math.max(0, campusSearchPending - checksCompleted),
    estimatedCostUsd: Number((braveMetrics.queries * braveRequestPriceUsd).toFixed(3)),
  },
  tavilySearch: {
    enabled: tavilyEnabled,
    pilotSize: tavilyEnabled ? 100 : 0,
    completedAt: result.tavilyPilotCompletedAt,
    status: !tavilyEnabled ? 'disabled' : result.tavilyPilotCompletedAt ? 'complete' :
      tavilyMetrics.budgetExhausted ? 'free-quota-exhausted' : 'in-progress',
    ...tavilyMetrics,
    monthlyQueryLimit: tavilyMonthlyLimit,
    estimatedCostUsd: 0,
  },
}));
if (result.status !== 'ok') process.exitCode = 1;
