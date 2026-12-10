import { createHash } from 'node:crypto';
import { z } from 'zod';
import { publicUrl, states } from '../../src/model.mjs';
import { fetchText } from './fetch-text.mjs';
import { sourceId as legacySourceId } from './mlh.mjs';

export const mlhScheduleSourceId = 'mlh-schedule-2027';
export const mlhScheduleUrl = 'https://www.mlh.com/seasons/2027/events.md';
export const mlhPreviousScheduleUrl = 'https://www.mlh.com/seasons/2026/events.md';
export const mlhSitemapUrl = 'https://www.mlh.com/sitemap.xml';

const detailLimit = 24;
const detailConcurrency = 6;
const maxScheduleRows = 100;
const maxSitemapEntries = 10000;
const sitemapDetailLimit = 240;
const sitemapDetailConcurrency = 6;
const sitemapDetailTimeoutMs = 5000;
const sitemapDetailBudgetMs = 30000;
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
}));
const monthNames = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const isoDate = z.iso.date();
const eventDetail = z.object({
  venueAddress: z.object({ country: z.string(), state: z.string().nullable().optional() }).nullable().optional(),
  websiteUrl: z.string().nullable().optional(),
});
const sitemapEventDetail = z.object({
  name: z.string().trim().min(1).max(160),
  startsAt: z.iso.datetime({ offset: true }),
  venueAddress: z.object({ country: z.string(), state: z.string().nullable().optional() }).nullable(),
  websiteUrl: z.string().nullable().optional(),
});

function stateCode(value) {
  return states.includes(value) ? value : stateNames.get(value) ?? null;
}

function calendarDate(year, month, day) {
  const monthNumber = monthNames.indexOf(month) + 1;
  const date = `${year}-${String(monthNumber).padStart(2, '0')}-${day.padStart(2, '0')}`;
  return isoDate.safeParse(date).data;
}

function dateRange(value) {
  const single = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/.exec(value);
  if (single) {
    const [, month, day, year] = single;
    const startsOn = calendarDate(year, month, day);
    return startsOn ? { startsOn, endsOn: startsOn } : null;
  }

  const range = /^([A-Z][a-z]{2}) (\d{1,2})(?:, (\d{4}))? [–—-] (?:([A-Z][a-z]{2}) )?(\d{1,2}), (\d{4})$/.exec(value);
  if (!range) return null;
  const [, startMonth, startDay, startYear, endMonth, endDay, year] = range;
  const endMonthName = endMonth ?? startMonth;
  let inferredStartYear = Number(startYear ?? year);
  if (!startYear && monthNames.indexOf(startMonth) > monthNames.indexOf(endMonthName)) {
    inferredStartYear--;
  }
  const startsOn = calendarDate(String(inferredStartYear), startMonth, startDay);
  const endsOn = calendarDate(year, endMonthName, endDay);
  return startsOn && endsOn && endsOn >= startsOn ? { startsOn, endsOn } : null;
}

function sectionRows(lines, section, { required = false, skipInvalid = false, year = 2027 } = {}) {
  const heading = `## ${section}`;
  const start = lines.indexOf(heading);
  if (start < 0) {
    if (required) throw new Error('Unexpected MLH Markdown schedule');
    return [];
  }
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  const table = lines.slice(start + 1, end === -1 ? undefined : end).filter(line => line.trim());
  if (table.length === 1 && new RegExp(`^No ${section.replace(/\s+Events$/, '')} events\\.?$`, 'i').test(table[0])) return [];
  if (table[0] !== '| Event | Dates | Location | Format |' ||
      !/^\|\s*-+\s*\|\s*-+\s*\|\s*-+\s*\|\s*-+\s*\|$/.test(table[1] ?? '') ||
      table.length - 2 > maxScheduleRows) {
    if (required) throw new Error('Unexpected MLH Markdown schedule');
    return [];
  }
  const rows = [];
  for (const line of table.slice(2)) {
    try {
      const row = line.split(/(?<!\\)\|/).map(column => column.trim());
      if (row.length !== 6 || row[0] || row[5]) throw new Error('Invalid MLH Markdown event row');
      const [, link, date, location, format] = row;
      const event = /^\[(.*)\]\((https:\/\/www\.mlh\.com\/events\/([a-z0-9][a-z0-9_-]{0,99})\.md|https:\/\/events\.mlh\.io\/events\/([a-z0-9][a-z0-9_-]{0,99}))\)$/.exec(link);
      if (!event) throw new Error('Invalid MLH event link');
      const [, label, eventLink, seasonSlug, hostedSlug] = event;
      const slug = seasonSlug ?? hostedSlug;
      const url = seasonSlug ? eventLink.slice(0, -3) : eventLink;
      const title = label.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^`_{|}~])/g, '$1').trim();
      const dates = dateRange(date);
      if (!title || title.length > 160 || location.length > 200 || format.length > 40) {
        throw new Error('Invalid MLH event text');
      }
      const locationParts = location.split(',').map(part => part.trim());
      const countryIsUS = /^(?:US|USA|United States(?: of America)?)$/i.test(locationParts.at(-1));
      const region = locationParts.length > (countryIsUS ? 2 : 1) ? locationParts.at(countryIsUS ? -2 : -1) : null;
      const state = stateCode(region);
      const needsCountry = region === 'Georgia' && !countryIsUS;
      rows.push({ title, slug, url, state, location, format, dates, needsCountry, section, year });
    } catch (error) {
      if (!skipInvalid) throw error;
    }
  }
  return rows;
}

function scheduleRows(markdown, { requireUpcoming = true, year = 2027 } = {}) {
  const lines = markdown.split(/\r?\n/);
  return [
    ...sectionRows(lines, 'Upcoming Events', { required: requireUpcoming, year }),
    ...sectionRows(lines, 'Past Events', { skipInvalid: true, year }),
  ];
}

async function loadDetails(url, fetchSource) {
  try {
    const markup = await fetchSource(url);
    const payload = /<script data-page="app" type="application\/json">([\s\S]*?)<\/script>/.exec(markup);
    return payload ? eventDetail.parse(JSON.parse(payload[1]).props.event) : null;
  } catch {
    return null;
  }
}

function coverageWindow(now) {
  const date = new Date(now);
  const shifted = (years) => {
    const value = new Date(date);
    const month = value.getUTCMonth();
    value.setUTCDate(1);
    value.setUTCFullYear(value.getUTCFullYear() + years);
    value.setUTCMonth(month + 1, 0);
    value.setUTCDate(Math.min(date.getUTCDate(), value.getUTCDate()));
    return value.toISOString().slice(0, 10);
  };
  return { from: shifted(-1), through: shifted(1), today: date.toISOString().slice(0, 10) };
}

function xmlText(value) {
  const decoded = value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, token => {
    const entity = token.slice(1, -1);
    if (entity[0] === '#') {
      const number = entity[1]?.toLowerCase() === 'x'
        ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
      try { return Number.isInteger(number) && number >= 0 && number <= 0x10ffff ? String.fromCodePoint(number) : ''; }
      catch { return ''; }
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[entity.toLowerCase()] ?? '';
  });
  return /&(?:#|[a-z])[\w#x]*;/i.test(decoded) ? null : decoded.trim();
}

function sitemapLastmod(value) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = isoDate.safeParse(value).data;
    return date ? Date.parse(`${date}T00:00:00Z`) : null;
  }
  const datetime = z.iso.datetime({ offset: true }).safeParse(value).data;
  return datetime ? Date.parse(datetime) : null;
}

function mlhEventSitemapUrl(value) {
  try {
    if (/^https:\/\/[^/]+:\d+(?:\/|$)/i.test(value)) return null;
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash ||
        !['www.mlh.com', 'events.mlh.io'].includes(url.hostname)) return null;
    const match = /^\/events\/([a-z0-9][a-z0-9_-]{0,99})(\.md)?$/.exec(url.pathname);
    if (!match) return null;
    if (match[2]) url.pathname = url.pathname.slice(0, -3);
    return { url: url.href, slug: match[1] };
  } catch { return null; }
}

export function selectMlhSitemapPages(markup, { from, through, now = new Date(), limit = sitemapDetailLimit, excludeSlugs = [] } = {}) {
  if (typeof markup !== 'string' || markup.length > 2_000_000 ||
      /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(markup) ||
      !/<(?:[\w.-]+:)?urlset\b/i.test(markup) || !/<\/(?:[\w.-]+:)?urlset\s*>/i.test(markup) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > sitemapDetailLimit ||
      typeof from !== 'string' || typeof through !== 'string' || !Number.isFinite(now.getTime()) ||
      !Array.isArray(excludeSlugs) || excludeSlugs.some(slug => typeof slug !== 'string')) {
    throw new Error('Invalid MLH sitemap');
  }
  const withoutCommentsOrCdata = markup.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  const root = /<((?:[\w.-]+:)?urlset)\b[^>]*>([\s\S]*?)<\/\1\s*>/i.exec(withoutCommentsOrCdata);
  if (!root) throw new Error('Invalid MLH sitemap');
  const body = root[2];
  const entries = [...body.matchAll(/<((?:[\w.-]+:)?url)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)];
  if (entries.length > maxSitemapEntries) throw new Error('MLH sitemap exceeds entry limit');
  const fromYear = Number(from.slice(0, 4));
  const throughYear = Number(through.slice(0, 4));
  const cutoff = now.getTime() - 31 * 24 * 60 * 60 * 1000;
  const unique = new Map();
  for (let index = 0; index < entries.length; index++) {
    const block = entries[index][2];
    const locs = [...block.matchAll(/<((?:[\w.-]+:)?loc)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)];
    const lastmods = [...block.matchAll(/<((?:[\w.-]+:)?lastmod)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)];
    if (locs.length !== 1 || lastmods.length > 1) continue;
    const location = xmlText(locs[0][2]);
    if (!location) continue;
    const parsed = mlhEventSitemapUrl(location);
    if (!parsed) continue;
    const yearMatch = /((?:19|20)\d{2})$/.exec(parsed.slug);
    const slugYear = yearMatch ? Number(yearMatch[1]) : null;
    const yearQualified = slugYear !== null && slugYear >= fromYear && slugYear <= throughYear;
    const lastmodText = lastmods.length ? xmlText(lastmods[0][2]) : null;
    const lastmod = lastmodText ? sitemapLastmod(lastmodText) : null;
    const recentlyModified = lastmod !== null && lastmod >= cutoff && lastmod <= now.getTime();
    if (!yearQualified && !recentlyModified) continue;
    const candidate = { ...parsed, slugYear, yearQualified, lastmod, order: index };
    if (excludeSlugs.includes(parsed.slug)) continue;
    const previous = unique.get(parsed.slug);
    if (!previous || (candidate.lastmod ?? 0) > (previous.lastmod ?? 0)) unique.set(parsed.slug, candidate);
  }
  return [...unique.values()]
    .sort((a, b) => Number(b.yearQualified) - Number(a.yearQualified) || a.order - b.order)
    .slice(0, limit);
}

async function loadSitemapDetails(url, fetchSource, timeoutMs) {
  try {
    const markup = await fetchSource(url, { timeoutMs });
    const payload = /<script data-page="app" type="application\/json">([\s\S]*?)<\/script>/.exec(markup);
    return payload ? sitemapEventDetail.parse(JSON.parse(payload[1]).props.event) : null;
  } catch { return null; }
}

function sitemapLeadId(slug) {
  const normalized = slug.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 61).replace(/-+$/g, '');
  const suffix = createHash('sha256').update(slug).digest('hex').slice(0, 10);
  return `${mlhScheduleSourceId}-sitemap-${normalized}-${suffix}`;
}

export async function fetchMlhSchedule({ existingLeads = [], fetchSource = fetchText, now = new Date() } = {}) {
  const currentRows = scheduleRows(await fetchSource(mlhScheduleUrl));
  let previousRows = [];
  try {
    previousRows = scheduleRows(await fetchSource(mlhPreviousScheduleUrl), { requireUpcoming: false, year: 2026 });
  } catch {}
  const { from, through, today } = coverageWindow(now);
  const rows = [...currentRows, ...previousRows].filter(row => row.dates?.startsOn >= from && row.dates.startsOn <= through);
  const existing = new Set(existingLeads.map(lead => lead.id));
  const unique = new Map(rows.map(row => [`${row.year}:${row.slug}`, row]));
  const coveredByLegacy = row => existing.has(`${legacySourceIdForSeason(row)}-${row.slug}`);
  const withdrawnIds = [...unique.keys()].filter(key => coveredByLegacy(unique.get(key)))
    .map(key => {
      const row = unique.get(key);
      return `${mlhScheduleSourceId}-${row.year === 2027 ? '' : `${row.year}-`}${row.slug}`;
    });
  const candidates = [...unique.values()].filter(row =>
    row.state && row.dates && !coveredByLegacy(row)
  );
  const details = new Map();
  const futureDetails = candidates.filter(row => row.dates.startsOn >= today).slice(0, detailLimit);
  const pastDetails = candidates.filter(row => row.dates.startsOn < today).slice(0, 180);
  const detailCandidates = [...new Map([...futureDetails, ...pastDetails].map(row => [row.url, row])).values()];
  for (let start = 0; start < detailCandidates.length; start += detailConcurrency) {
    const batch = detailCandidates.slice(start, start + detailConcurrency);
    const loaded = await Promise.all(batch.map(async row => [row.url, await loadDetails(row.url, fetchSource)]));
    for (const [url, detail] of loaded) details.set(url, detail);
  }

  const leads = candidates.flatMap(row => {
    const detail = details.get(row.url);
    const address = detail?.venueAddress;
    const id = `${mlhScheduleSourceId}-${row.year === 2027 ? '' : `${row.year}-`}${row.slug}`;
    if (address?.country && address.country !== 'US') {
      withdrawnIds.push(id);
      return [];
    }
    if (row.needsCountry && address?.country !== 'US') return [];
    const state = stateCode(address?.state) ?? row.state;
    return [{
      id,
      title: row.title,
      state,
      sourceUrl: row.url,
      notes: 'MLH schedule lead. Confirm local dates, eligibility and application status with the organizer.',
      details: {
        ...row.dates,
        location: row.location,
        format: row.format,
        ...(detail ? { organizerCandidate: publicUrl.safeParse(detail.websiteUrl).data ?? null } : {}),
      },
    }];
  });
  const knownSlugs = new Set([
    ...rows.map(row => row.slug),
    ...existingLeads.flatMap(lead => lead.id?.startsWith(`${legacySourceId}-`) ? [lead.id.slice(legacySourceId.length + 1)] : []),
  ]);
  let sitemapPages = [];
  try {
    sitemapPages = selectMlhSitemapPages(await fetchSource(mlhSitemapUrl), { from, through, now, excludeSlugs: [...knownSlugs] });
  } catch {}
  const sitemapDetails = new Map();
  const sitemapDeadline = Date.now() + sitemapDetailBudgetMs;
  for (let start = 0; start < sitemapPages.length; start += sitemapDetailConcurrency) {
    const remainingMs = sitemapDeadline - Date.now();
    if (remainingMs <= 0) break;
    const timeoutMs = Math.min(sitemapDetailTimeoutMs, remainingMs);
    const batch = sitemapPages.slice(start, start + sitemapDetailConcurrency);
    const loaded = await Promise.all(batch.map(async page => [page.url, await loadSitemapDetails(page.url, fetchSource, timeoutMs)]));
    for (const [url, detail] of loaded) sitemapDetails.set(url, detail);
  }
  const sitemapLeads = sitemapPages.flatMap(page => {
    const detail = sitemapDetails.get(page.url);
    if (!detail || detail.venueAddress?.country !== 'US') return [];
    const state = stateCode(detail.venueAddress.state);
    if (!state) return [];
    const startsOn = new Date(detail.startsAt).toISOString().slice(0, 10);
    if (startsOn < from || startsOn > through) return [];
    return [{
      id: sitemapLeadId(page.slug),
      title: detail.name,
      state,
      sourceUrl: page.url,
      notes: 'MLH sitemap event-page lead. Confirm eligibility and application details with the organizer.',
      details: {
        startsOn,
        organizerCandidate: publicUrl.safeParse(detail.websiteUrl).data ?? null,
        eventIdentity: true,
      },
    }];
  });
  return { leads: [...leads, ...sitemapLeads], withdrawnIds };
}

function legacySourceIdForSeason(row) {
  return row.year === 2027 ? legacySourceId : `mlh-${row.year}`;
}
