import { z } from 'zod';
import { fetchText } from './fetch-text.mjs';
import { publicUrl, states } from '../../src/model.mjs';

export const sourceId = 'mlh-2027';
export const sourceUrl = 'https://www.mlh.com/seasons/2027/events/';
const event = z.object({
  slug: z.string().max(100).regex(/^[a-z0-9-]+$/),
  name: z.string().trim().min(1).max(160),
  startsAt: z.iso.datetime({offset:true}),
  websiteUrl: z.string().nullable(),
  venueAddress: z.object({country:z.string(),state:z.string().nullable()}).nullable(),
});

export function parseMlh(markup) {
  const payload = /<script data-page="app" type="application\/json">([\s\S]*?)<\/script>/.exec(markup);
  if (!payload) throw new Error('MLH event payload is absent');
  const props = JSON.parse(payload[1]).props;
  const raw = z.array(z.unknown()).parse(props?.upcomingEvents);
  if (!raw.length || raw.length > 300) throw new Error('Unexpected MLH event count');
  return raw.flatMap(item => {
    const result = event.safeParse(item);
    if (!result.success) return [];
    const {slug,name,startsAt,websiteUrl,venueAddress} = result.data;
    if (venueAddress?.country !== 'US') return [];
    return [{
      id:`${sourceId}-${slug}`,title:name,
      state:states.includes(venueAddress.state) ? venueAddress.state : null,
      notes:'Directory lead. Confirm host, local dates, format and application status with the organizer.',
      details:{directoryStart:startsAt,organizerCandidate:publicUrl.safeParse(websiteUrl).data ?? null},
    }];
  });
}

export async function fetchMlh() {
  return parseMlh(await fetchText(sourceUrl));
}
