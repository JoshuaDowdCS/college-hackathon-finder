import { z } from 'zod';
import { publicUrl, states } from '../../src/model.mjs';
import { fetchText } from './fetch-text.mjs';
import { sourceId as legacySourceId } from './mlh.mjs';

export const mlhScheduleSourceId = 'mlh-schedule-2027';
export const mlhScheduleUrl = 'https://www.mlh.com/seasons/2027/events.md';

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

function scheduleRows(markdown) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.indexOf('## Upcoming Events');
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  const table = start < 0 ? [] : lines.slice(start + 1, end === -1 ? undefined : end).filter(line => line.trim());
  if (table.length === 1 && /^No upcoming events\.?$/i.test(table[0])) return [];
  if (table[0] !== '| Event | Dates | Location | Format |' ||
      !/^\|\s*-+\s*\|\s*-+\s*\|\s*-+\s*\|\s*-+\s*\|$/.test(table[1] ?? '') ||
      table.length - 2 > maxScheduleRows) {
    throw new Error('Unexpected MLH Markdown schedule');
  }
  return table.slice(2).map(line => {
    const row = line.split(/(?<!\\)\|/).map(column => column.trim());
    if (row.length !== 6 || row[0] || row[5]) throw new Error('Invalid MLH Markdown event row');
    const [, link, date, location, format] = row;
    const event = /^\[(.*)\]\((https:\/\/www\.mlh\.com\/events\/([a-z0-9][a-z0-9_-]{0,99}))\.md\)$/.exec(link);
    if (!event) throw new Error('Invalid MLH event link');
    const [, label, url, slug] = event;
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
    return { title, slug, url, state, location, format, dates, needsCountry };
  });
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

export async function fetchMlhSchedule({ existingLeads = [], fetchSource = fetchText } = {}) {
  const rows = scheduleRows(await fetchSource(mlhScheduleUrl));
  const existing = new Set(existingLeads.map(lead => lead.id));
  const unique = new Map(rows.map(row => [row.slug, row]));
  const coveredByLegacy = slug => existing.has(`${legacySourceId}-${slug}`);
  const withdrawnIds = [...unique.keys()].filter(coveredByLegacy)
    .map(slug => `${mlhScheduleSourceId}-${slug}`);
  const candidates = [...unique.values()].filter(row =>
    row.state && row.dates && !coveredByLegacy(row.slug)
  );
  const details = new Map();
  const detailCandidates = candidates.slice(0, detailLimit);
  for (let start = 0; start < detailCandidates.length; start += detailConcurrency) {
    const batch = detailCandidates.slice(start, start + detailConcurrency);
    const loaded = await Promise.all(batch.map(async row => [row.slug, await loadDetails(row.url, fetchSource)]));
    for (const [slug, detail] of loaded) details.set(slug, detail);
  }

  const leads = candidates.flatMap(row => {
    const detail = details.get(row.slug);
    const address = detail?.venueAddress;
    const id = `${mlhScheduleSourceId}-${row.slug}`;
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
