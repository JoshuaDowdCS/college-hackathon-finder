import { z } from 'zod';
import { publicUrl, states } from '../../src/model.mjs';
import { fetchPublicEduText } from './fetch-text.mjs';

const terms = ['hackathon', 'hackfest', 'hackday'];
const pageSize = 20;
const maxPages = 2;
const maxResults = pageSize * maxPages;
export const liveWhaleRequestIntervalMs = 1300;
const datePattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const dateOnly = z.iso.date();
const dateTime = z.iso.datetime({ offset: true });
const payloadSchema = z.object({
  meta: z.object({
    type: z.string(),
    total_results: z.int().nonnegative(),
    per_page: z.int().positive(),
    page: z.int().positive(),
    total_pages: z.int().nonnegative(),
  }).passthrough(),
  data: z.array(z.unknown()).max(pageSize),
}).passthrough();
const eventSchema = z.object({
  id: z.union([z.int().positive(), z.string().trim().regex(/^\d+$/).max(100)]),
  title: z.string().trim().min(1).max(160),
  url: z.unknown(),
  date_dt: z.string().nullish(),
  date_utc: z.string().nullish(),
  date_iso: z.string().nullish(),
}).passthrough();
const hackathon = /\bhack(?:athon|fest|day)s?\b/i;
const sourceNote = 'LiveWhale campus event lead. Confirm dates and eligibility with the organizer.';

export function initialLiveWhaleProgress(today) {
  return {
    termIndex: 0, phase: 'wide', page: 1, totalPages: null, supported: false, dateBasis: 'utc',
    today, rangeStart: shiftYear(today, -1), rangeEnd: shiftYear(today, 1),
    pendingLeads: [], complete: false,
  };
}

export function liveWhaleUtcDate(value) {
  const instant = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(instant.valueOf())) throw new Error('Invalid LiveWhale current date');
  return instant.toISOString().slice(0, 10);
}

function campusDomain(hostname) {
  const host = hostname.toLowerCase().replace(/^(?:www|events|calendar)\./, '');
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+edu$/.test(host)
    ? host : null;
}

export function liveWhaleEventsHost(homepage) {
  let url;
  try { url = new URL(homepage); } catch { return null; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  const domain = campusDomain(url.hostname);
  return domain ? `events.${domain}` : null;
}

export function createLiveWhalePacer({ now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  let queue = Promise.resolve();
  let lastStarted = -Infinity;
  return async function pacedRequest(request) {
    let release;
    const predecessor = queue;
    queue = new Promise(resolve => { release = resolve; });
    await predecessor;
    try {
      const wait = lastStarted + liveWhaleRequestIntervalMs - now();
      if (wait > 0) await sleep(wait);
      lastStarted = now();
    } finally { release(); }
    return request();
  };
}

const sharedPacer = createLiveWhalePacer();

function validWallDate(value) {
  if (typeof value !== 'string' || !datePattern.test(value) || !dateOnly.safeParse(value.slice(0, 10)).success) return null;
  const [hour, minute, second] = value.slice(11).split(':').map(Number);
  return hour <= 23 && minute <= 59 && second <= 59 ? value.slice(0, 10) : null;
}

function validStart(event, timeZone) {
  if (event.date_dt !== null && event.date_dt !== undefined) return validWallDate(event.date_dt);
  if (event.date_utc !== null && event.date_utc !== undefined) {
    const value = validWallDate(event.date_utc);
    if (!value) return null;
    const instant = new Date(`${event.date_utc.replace(' ', 'T')}Z`);
    if (!Number.isFinite(instant.getTime())) return null;
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
  }
  const value = event.date_iso;
  if (typeof value === 'string' && (dateOnly.safeParse(value).success || dateTime.safeParse(value).success)) return value.slice(0, 10);
  return null;
}

function checkedEventUrl(value, host) {
  const parsed = publicUrl.safeParse(value);
  if (!parsed.success) return null;
  const url = new URL(parsed.data);
  return url.hostname.toLowerCase() === host ? url.href : null;
}

function responseDocument(text) {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  const parsed = payloadSchema.safeParse(value);
  if (!parsed.success || parsed.data.meta.type !== 'events' || parsed.data.meta.per_page > pageSize ||
      parsed.data.meta.page > maxPages) return null;
  return parsed.data;
}

function requestUrl(endpoint, term, range, page) {
  const url = new URL(endpoint);
  url.pathname += `/search/${encodeURIComponent(term)}/start_date/${range.start}/end_date/${range.end}/max/${maxResults}/paginate/${pageSize}/`;
  url.searchParams.set('page', String(page));
  return url.href;
}

function shiftYear(date, amount) {
  const [year, month, day] = date.split('-').map(Number);
  const targetYear = year + amount;
  const targetDay = Math.min(day, new Date(Date.UTC(targetYear, month, 0)).getUTCDate());
  return `${String(targetYear).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
}

export function makeLiveWhaleSource(campus, {
  fetchSource = fetchPublicEduText,
  paceRequest = sharedPacer,
  progress = null,
} = {}) {
  const campusId = String(campus.campusId ?? campus.id ?? '');
  const campusName = campus.campusName ?? campus.name;
  const state = campus.state;
  const host = liveWhaleEventsHost(campus.homepage ?? campus.origin ?? '');
  if (!/^\d{4,10}$/.test(campusId) || typeof campusName !== 'string' || !campusName.trim() ||
      campusName.length > 160 || !states.includes(state) || typeof campus.timeZone !== 'string' || !host) {
    return { id: `livewhale-${campusId || 'unsupported'}`, url: null, campusId, campusName, allowEmpty: true,
      async fetchLeads() { return { leads: [], unsupported: true,
        liveWhaleProgress: { progress: { ...initialLiveWhaleProgress('2000-01-01'), complete: true }, expectedVersion: progress?.version ?? 0 } }; } };
  }

  const endpoint = new URL('/live/json/v2/events', `https://${host}`).href;
  let currentProgress = progress;
  return {
    id: `livewhale-${campusId}`,
    url: endpoint,
    campusId,
    campusName,
    allowEmpty: true,
    progress,
    setProgress(value) { currentProgress = value; },
    async fetchLeads(now = new Date(), { paceRequest: requestPacer = paceRequest } = {}) {
      const today = liveWhaleUtcDate(now);
      const expectedVersion = Number.isSafeInteger(currentProgress?.version) ? currentProgress.version : 0;
      const prior = currentProgress?.progress?.complete ? null : currentProgress?.progress;
      const stateProgress = prior?.dateBasis === 'utc' ? prior : initialLiveWhaleProgress(today);
      if (stateProgress.complete) return { leads: [], liveWhaleProgress: { expectedVersion, progress: stateProgress } };
      const term = terms[stateProgress.termIndex];
      if (!term) throw new Error('Invalid LiveWhale progress term');
      const range = stateProgress.phase === 'wide'
        ? { start: stateProgress.rangeStart, end: stateProgress.rangeEnd }
        : { start: stateProgress.today, end: stateProgress.rangeEnd };
      let body;
      try {
        body = await requestPacer(() => fetchSource(requestUrl(endpoint, term, range, stateProgress.page), { timeoutMs: 5000 }));
      } catch (error) {
        const message = String(error?.message ?? error);
        const missingHost = ['ENOTFOUND', 'ENODATA'].includes(error?.code);
        if (!stateProgress.supported && stateProgress.termIndex === 0 && stateProgress.page === 1 &&
            (/^HTTP (?:401|403|404|405)$/.test(message) || missingHost)) {
          return { leads: [], unsupported: true, liveWhaleProgress: { expectedVersion, progress: { ...stateProgress, complete: true } } };
        }
        throw error;
      }
      const response = responseDocument(body);
      if (!response) {
        if (!stateProgress.supported && stateProgress.termIndex === 0 && stateProgress.page === 1) {
          return { leads: [], unsupported: true, liveWhaleProgress: { expectedVersion, progress: { ...stateProgress, complete: true } } };
        }
        throw new Error('LiveWhale returned an invalid events document');
      }
      if (response.meta.page !== stateProgress.page || (response.meta.total_results > 0 && response.meta.total_pages === 0) ||
          (stateProgress.totalPages !== null && response.meta.total_pages !== stateProgress.totalPages) ||
          (stateProgress.page > 1 && response.data.length === 0 && response.meta.total_pages >= stateProgress.page)) {
        throw new Error('LiveWhale returned inconsistent pagination metadata');
      }

      const next = { ...stateProgress, supported: true, totalPages: response.meta.total_pages };
      const rowLeads = [];
      for (const raw of response.data) {
        const parsed = eventSchema.safeParse(raw);
        if (!parsed.success || !hackathon.test(parsed.data.title)) continue;
        const event = parsed.data;
        const startsOn = validStart(event, campus.timeZone);
        const sourceUrl = checkedEventUrl(event.url, host);
        if (!startsOn || !sourceUrl || startsOn < range.start || startsOn > range.end) continue;
        const id = `livewhale-${campusId}-${String(event.id)}`;
        rowLeads.push({ id, title: event.title, state, sourceUrl, notes: sourceNote,
          details: { startsOn, organizerCandidate: sourceUrl, eventIdentity: true } });
      }
      next.pendingLeads = [...(Array.isArray(next.pendingLeads) ? next.pendingLeads : []), ...rowLeads];
      let leads = [];
      const hasNextPage = stateProgress.page < Math.min(response.meta.total_pages, maxPages);
      if (hasNextPage) {
        next.page = stateProgress.page + 1;
      } else if (stateProgress.phase === 'wide' && response.meta.total_pages > maxPages) {
        // Discard the wide rows: the provider's range exceeded the cap, so
        // repeat only the upcoming window over the next bounded requests.
        next.phase = 'fallback'; next.page = 1; next.totalPages = null; next.pendingLeads = [];
      } else {
        leads = next.pendingLeads;
        next.pendingLeads = [];
        next.totalPages = null;
        if (next.phase === 'wide' && response.meta.total_pages > maxPages) {
          next.phase = 'fallback'; next.page = 1;
        } else if (stateProgress.phase === 'fallback' && response.meta.total_pages > maxPages) {
          next.termIndex += 1; next.phase = 'wide'; next.page = 1;
        } else {
          next.termIndex += 1; next.phase = 'wide'; next.page = 1;
        }
        if (next.termIndex >= terms.length) next.complete = true;
      }
      return { leads, liveWhaleProgress: { expectedVersion, progress: next } };
    },
  };
}
