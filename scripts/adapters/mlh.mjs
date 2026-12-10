import { z } from 'zod';
import { fetchText } from './fetch-text.mjs';
import { publicUrl, states } from '../../src/model.mjs';

export const sourceId = 'mlh-2027';
export const sourceUrl = 'https://www.mlh.com/seasons/2027/events/';
export const mlhPreviousHtmlSourceId = 'mlh-prior-html-2026';
export const mlhPreviousHtmlUrl = 'https://www.mlh.com/seasons/2026/events/';
const event = z.object({
  slug: z.string().max(100).regex(/^[a-z0-9-]+$/),
  name: z.string().trim().min(1).max(160),
  startsAt: z.iso.datetime({offset:true}),
  websiteUrl: z.string().nullable(),
  venueAddress: z.object({country:z.string(),state:z.string().nullable()}).nullable(),
});

export function parseMlh(markup, { source = sourceId, allowEmpty = false } = {}) {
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
      state:states.includes(venueAddress.state) ? venueAddress.state : null,
      notes:'Directory lead. Confirm host, local dates, format and application status with the organizer.',
      details:{directoryStart:startsAt,organizerCandidate:publicUrl.safeParse(websiteUrl).data ?? null},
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

export async function fetchPreviousMlhSeason({ fetchSource = fetchText, now = new Date() } = {}) {
  const markup = await fetchSource(mlhPreviousHtmlUrl);
  const rows = parseMlh(markup, { source: mlhPreviousHtmlSourceId, allowEmpty: true });
  const { from, through } = coverageWindow(now);
  return rows.flatMap(row => {
    const startsAt = row.details.directoryStart;
    const startsOn = new Date(startsAt).toISOString().slice(0, 10);
    if (startsOn < from || startsOn > through) return [];
    const slug = row.id.slice(`${mlhPreviousHtmlSourceId}-`.length);
    return [{
      ...row,
      sourceUrl: `https://www.mlh.com/events/${slug}`,
      details: { ...row.details, startsOn },
    }];
  });
}

export async function fetchMlh() {
  return parseMlh(await fetchText(sourceUrl));
}
