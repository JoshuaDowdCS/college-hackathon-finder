import { z } from 'zod';
import { publicUrl, states } from '../../src/model.mjs';
import { fetchText } from './fetch-text.mjs';
import { sourceId as legacySourceId } from './mlh.mjs';

export const mlhScheduleSourceId = 'mlh-schedule-2027';
export const mlhScheduleUrl = 'https://www.mlh.com/seasons/2027/events.md';
export const mlhPreviousScheduleUrl = 'https://www.mlh.com/seasons/2026/events.md';

const detailLimit = 24;
const detailConcurrency = 6;
const maxScheduleRows = 100;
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
  return { leads, withdrawnIds };
}

function legacySourceIdForSeason(row) {
  return row.year === 2027 ? legacySourceId : `mlh-${row.year}`;
}
