import { z } from 'zod';
import { fetchText } from './fetch-text.mjs';
import { publicUrl, states } from '../../src/model.mjs';
import { createMlhOrganizerResolver, isMlhPlatformUrl } from './mlh-organizer.mjs';

export const sourceId = 'mlh-2027';
export const sourceUrl = 'https://www.mlh.com/seasons/2027/events/';
export const mlhPreviousHtmlSourceId = 'mlh-prior-html-2026';
export const mlhPreviousHtmlUrl = 'https://www.mlh.com/seasons/2026/events/';
const stateNames = new Map(Object.entries({
  Alabama:'AL', Alaska:'AK', Arizona:'AZ', Arkansas:'AR', California:'CA', Colorado:'CO',
  Connecticut:'CT', Delaware:'DE', 'District of Columbia':'DC', Florida:'FL', Georgia:'GA',
  Hawaii:'HI', Idaho:'ID', Illinois:'IL', Indiana:'IN', Iowa:'IA', Kansas:'KS', Kentucky:'KY',
  Louisiana:'LA', Maine:'ME', Maryland:'MD', Massachusetts:'MA', Michigan:'MI', Minnesota:'MN',
  Mississippi:'MS', Missouri:'MO', Montana:'MT', Nebraska:'NE', Nevada:'NV', 'New Hampshire':'NH',
  'New Jersey':'NJ', 'New Mexico':'NM', 'New York':'NY', 'North Carolina':'NC',
  'North Dakota':'ND', Ohio:'OH', Oklahoma:'OK', Oregon:'OR', Pennsylvania:'PA', 'Rhode Island':'RI',
  'South Carolina':'SC', 'South Dakota':'SD', Tennessee:'TN', Texas:'TX', Utah:'UT', Vermont:'VT',
  Virginia:'VA', Washington:'WA', 'West Virginia':'WV', Wisconsin:'WI', Wyoming:'WY',
}).map(([name, code]) => [name.toLowerCase(), code]));
const event = z.object({
  slug: z.string().max(100).regex(/^[a-z0-9-]+$/),
  name: z.string().trim().min(1).max(160),
  startsAt: z.iso.datetime({offset:true}),
  websiteUrl: z.string().nullable(),
  venueAddress: z.object({country:z.string(),state:z.string().nullable()}).nullable(),
});
const htmlDetailLimit = 8;
const htmlDetailConcurrency = 4;
const htmlDetailTimeoutMs = 2000;
const htmlDetailBudgetMs = 6000;

export function mlhStateCode(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  if (states.includes(normalized)) return normalized;
  const stateName = stateNames.get(normalized.toLowerCase());
  if (stateName) return stateName;
  const codes = [...normalized.matchAll(/\b([A-Z]{2})\b/g)]
    .map(([, code]) => code)
    .filter(code => states.includes(code));
  return codes.length === 1 ? codes[0] : null;
}

export function parseMlh(markup, { source = sourceId, allowEmpty = false, includePublishedUrl = false } = {}) {
  const payload = /<script data-page="app" type="application\/json">([\s\S]*?)<\/script>/.exec(markup);
  if (!payload) throw new Error('MLH event payload is absent');
  const props = JSON.parse(payload[1]).props;
  const raw = z.array(z.unknown()).parse(props?.upcomingEvents);
  if ((!allowEmpty && !raw.length) || raw.length > 300) throw new Error('Unexpected MLH event count');
  return raw.flatMap(item => {
    const result = event.safeParse(item);
    if (!result.success) return [];
    const {slug,name,startsAt,websiteUrl,venueAddress} = result.data;
    if (venueAddress?.country !== 'US') return [];
    return [{
      id:`${source}-${slug}`,title:name,
      state:mlhStateCode(venueAddress.state),
      notes:'Directory lead. Confirm host, local dates, format and application status with the organizer.',
      details:{directoryStart:startsAt,organizerCandidate:publicUrl.safeParse(websiteUrl).data ?? null,
        ...(includePublishedUrl ? { publishedOrganizerUrl: websiteUrl } : {})},
    }];
  });
}

function coverageWindow(now) {
  const date = new Date(now);
  const shifted = years => {
    const value = new Date(date);
    const month = value.getUTCMonth();
    value.setUTCDate(1);
    value.setUTCFullYear(value.getUTCFullYear() + years);
    value.setUTCMonth(month + 1, 0);
    value.setUTCDate(Math.min(date.getUTCDate(), value.getUTCDate()));
    return value.toISOString().slice(0, 10);
  };
  return { from: shifted(-1), through: shifted(1) };
}

function hasEventDetailPayload(markup) {
  const payload = typeof markup === 'string'
    ? /<script data-page="app" type="application\/json">([\s\S]*?)<\/script>/.exec(markup)
    : null;
  if (!payload) return false;
  try {
    const event = JSON.parse(payload[1]).props?.event;
    return Boolean(event && typeof event === 'object' && !Array.isArray(event));
  } catch { return false; }
}

async function loadHtmlEventPage(url, fetchSource, timeoutMs) {
  let timer;
  try {
    const markup = await Promise.race([
      fetchSource(url, { timeoutMs }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('MLH event page timed out')), timeoutMs); }),
    ]);
    return hasEventDetailPayload(markup) ? markup : null;
  } catch { return null; }
  finally { clearTimeout(timer); }
}

async function resolveHtmlOrganizerCandidates(rows, { source, fetchSource, probeOrganizer }) {
  const resolver = createMlhOrganizerResolver({ probeOrganizer });
  const eventPages = new Map();
  const eventUrls = [...new Set(rows.flatMap(row => {
    if (!isMlhPlatformUrl(row.details.publishedOrganizerUrl)) return [];
    const slug = row.id.slice(`${source}-`.length);
    return [`https://www.mlh.com/events/${slug}`];
  }))].slice(0, htmlDetailLimit);
  const deadline = Date.now() + htmlDetailBudgetMs;
  for (let start = 0; start < eventUrls.length; start += htmlDetailConcurrency) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const timeoutMs = Math.min(htmlDetailTimeoutMs, remaining);
    const batch = eventUrls.slice(start, start + htmlDetailConcurrency);
    const loaded = await Promise.all(batch.map(async url => [url, await loadHtmlEventPage(url, fetchSource, timeoutMs)]));
    for (const [url, markup] of loaded) if (markup) eventPages.set(url, markup);
  }
  return Promise.all(rows.map(async row => {
    const { publishedOrganizerUrl, ...details } = row.details;
    const slug = row.id.slice(`${source}-`.length);
    const eventUrl = `https://www.mlh.com/events/${slug}`;
    return {
      ...row,
      details: {
        ...details,
        organizerCandidate: await resolver.resolve({
          markup: eventPages.get(eventUrl) ?? '',
          eventUrl,
          publishedUrl: publishedOrganizerUrl,
        }),
      },
    };
  }));
}

export async function fetchPreviousMlhSeason({ fetchSource = fetchText, now = new Date(), probeOrganizer } = {}) {
  const markup = await fetchSource(mlhPreviousHtmlUrl);
  const rows = parseMlh(markup, { source: mlhPreviousHtmlSourceId, allowEmpty: true, includePublishedUrl: true });
  const { from, through } = coverageWindow(now);
  const eligibleRows = rows.flatMap(row => {
    const startsAt = row.details.directoryStart;
    const startsOn = new Date(startsAt).toISOString().slice(0, 10);
    if (startsOn < from || startsOn > through) return [];
    return [{ ...row, details: { ...row.details, startsOn } }];
  });
  const resolved = await resolveHtmlOrganizerCandidates(eligibleRows, {
    source: mlhPreviousHtmlSourceId, fetchSource, probeOrganizer,
  });
  return resolved.map(row => ({ ...row, sourceUrl: `https://www.mlh.com/events/${row.id.slice(`${mlhPreviousHtmlSourceId}-`.length)}` }));
}

export async function fetchMlh({ fetchSource = fetchText, probeOrganizer } = {}) {
  const markup = await fetchSource(sourceUrl);
  const rows = parseMlh(markup, { includePublishedUrl: true });
  return resolveHtmlOrganizerCandidates(rows, { source: sourceId, fetchSource, probeOrganizer });
}
