import { z } from 'zod';
import { publicUrl, states } from '../../src/model.mjs';
import { fetchPublicEduText } from './fetch-text.mjs';

const terms = ['hackathon', 'hackfest', 'hackday'];
const pageSize = 20;
const maxPages = 2;
const maxResults = pageSize * maxPages;
const requestIntervalMs = 1100;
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
      const wait = lastStarted + requestIntervalMs - now();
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
} = {}) {
  const campusId = String(campus.campusId ?? campus.id ?? '');
  const campusName = campus.campusName ?? campus.name;
  const state = campus.state;
  const host = liveWhaleEventsHost(campus.homepage ?? campus.origin ?? '');
  if (!/^\d{4,10}$/.test(campusId) || typeof campusName !== 'string' || !campusName.trim() ||
      campusName.length > 160 || !states.includes(state) || typeof campus.timeZone !== 'string' || !host) {
    return { id: `livewhale-${campusId || 'unsupported'}`, url: null, campusId, campusName, allowEmpty: true,
      async fetchLeads() { return { leads: [], unsupported: true }; } };
  }

  const endpoint = new URL('/live/json/v2/events', `https://${host}`).href;
  return {
    id: `livewhale-${campusId}`,
    url: endpoint,
    campusId,
    campusName,
    allowEmpty: true,
    async fetchLeads(now = new Date()) {
      let today;
      try { today = new Intl.DateTimeFormat('en-CA', { timeZone: campus.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now); }
      catch { throw new Error('Invalid LiveWhale campus time zone'); }
      const range = { start: shiftYear(today, -1), end: shiftYear(today, 1) };
      const accumulated = new Map();
      let firstDocument = false;
      for (const term of terms) {
        const fetchTerm = async termRange => {
          const rows = [];
          let totalPages = 0;
          for (let page = 1; page <= maxPages; page += 1) {
            let body;
            try { body = await paceRequest(() => fetchSource(requestUrl(endpoint, term, termRange, page), { timeoutMs: 5000 })); }
            catch (error) {
              const message = String(error?.message ?? error);
              if (!firstDocument && /^HTTP (?:401|403|404|405)$/.test(message)) return { unsupported: true };
              throw error;
            }
            const response = responseDocument(body);
            if (!response) {
              if (!firstDocument) return { unsupported: true };
              throw new Error('LiveWhale returned an invalid events document');
            }
            firstDocument = true;
            totalPages = response.meta.total_pages;
            if (response.meta.page !== page || (response.meta.total_results > 0 && totalPages === 0) ||
                (page > 1 && response.data.length === 0 && totalPages >= page)) {
              throw new Error('LiveWhale returned inconsistent pagination metadata');
            }
            rows.push(...response.data);
            if (page >= totalPages || page === maxPages) break;
          }
          return { rows, overflow: totalPages > maxPages };
        };
        let result = await fetchTerm(range);
        if (result.unsupported) return { leads: [], unsupported: true };
        const usedRange = result.overflow ? { start: today, end: range.end } : range;
        if (result.overflow) result = await fetchTerm(usedRange);
        const rows = result.rows;
        for (const raw of rows) {
          const parsed = eventSchema.safeParse(raw);
          if (!parsed.success || !hackathon.test(parsed.data.title)) continue;
          const event = parsed.data;
          const startsOn = validStart(event, campus.timeZone);
          const sourceUrl = checkedEventUrl(event.url, host);
          if (!startsOn || !sourceUrl || startsOn < usedRange.start || startsOn >= usedRange.end) continue;
          const id = `${`livewhale-${campusId}`}-${String(event.id)}`;
          accumulated.set(id, {
            id, title: event.title, state, sourceUrl, notes: sourceNote,
            details: { startsOn, organizerCandidate: sourceUrl, eventIdentity: true },
          });
        }
        if (!firstDocument) return { leads: [], unsupported: true };
      }
      return { leads: [...accumulated.values()] };
    },
  };
}
