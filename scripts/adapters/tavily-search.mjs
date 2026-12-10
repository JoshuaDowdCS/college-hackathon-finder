import { z } from 'zod';
import {
  evidenceForHit, eventEvidence, leadIdFor, pickBraveCampusHits,
} from './brave-search.mjs';
import { fetchPublicHttpsText, fetchText } from './fetch-text.mjs';
import { publicUrl } from '../../src/model.mjs';
import { tavilyLiveKey } from '../tavily-search-policy.mjs';

export const tavilySearchEndpoint = 'https://api.tavily.com/search';
export const tavilyCampusSourceId = campusId => `tavily-search-${campusId}`;

const configSchema = z.object({
  campusId: z.string().regex(/^\d{4,10}$/),
  campusName: z.string().trim().min(1).max(160),
  state: z.string().regex(/^[A-Z]{2}$/),
  origin: z.string().url(),
  timeZone: z.string().min(1).max(80),
});
const responseSchema = z.object({ results: z.array(z.unknown()).max(20) });
const hitSchema = z.object({
  url: z.string().max(2048),
  title: z.string().min(1).max(1000),
  content: z.string().max(8192).optional(),
});
const resultLimit = 5;

function campusHitPayload(payload, campusHost) {
  const parsed = responseSchema.safeParse(payload);
  if (!parsed.success) throw new Error('Invalid Tavily Search response');
  const results = [];
  for (const raw of parsed.data.results) {
    const hit = hitSchema.safeParse(raw);
    if (!hit.success) continue;
    results.push({ url: hit.data.url, title: hit.data.title, description: hit.data.content?.slice(0, 4096) ?? '' });
  }
  return { web: { results: pickBraveCampusHits({ web: { results } }, campusHost) } };
}

export async function fetchTavilySearch(query, key, fetchSource = fetchText) {
  let text;
  try {
    text = await fetchSource(tavilySearchEndpoint, {
      timeoutMs: 5000,
      byteLimit: 256_000,
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        query,
        search_depth: 'basic',
        topic: 'general',
        max_results: resultLimit,
        country: 'united states',
        language: 'en',
        include_answer: false,
        include_raw_content: false,
        include_images: false,
        include_favicon: false,
        include_usage: true,
      }),
    });
  } catch (error) {
    const status = /^HTTP (\d{3})$/.exec(error?.message ?? '')?.[1];
    throw new Error(status ? `Tavily Search HTTP ${status}` : 'Tavily Search request failed');
  }
  try { return JSON.parse(text); }
  catch { throw new Error('Invalid Tavily Search response'); }
}

export function makeTavilyCampusSearchSource(config, {
  search,
  fetchPage = url => fetchPublicHttpsText(url, { timeoutMs: 2500 }),
  fetchSearch = fetchText,
  metrics,
  env = process.env,
} = {}) {
  const campus = configSchema.parse(config);
  const campusUrl = new URL(publicUrl.parse(campus.origin));
  if (!campusUrl.hostname.endsWith('.edu')) throw new Error('Invalid Tavily campus origin');
  const id = tavilyCampusSourceId(campus.campusId);
  return {
    id,
    url: tavilySearchEndpoint,
    campusId: campus.campusId,
    campusName: campus.campusName,
    allowEmpty: true,
    preserveResultFragments: true,
    async fetchLeads(now = new Date()) {
      const key = tavilyLiveKey(env);
      if (!search && !key) return { leads: [], unsupported: true };
      const escapedName = campus.campusName.replace(/[\\"]/g, '\\$&');
      const query = `"${escapedName}" hackathon`;
      if (metrics) metrics.queries += 1;
      const raw = await (search ? search(query) : fetchTavilySearch(query, key, fetchSearch));
      const normalized = campusHitPayload(raw, campusUrl.hostname);
      const hits = normalized.web.results.slice(0, resultLimit);
      let page = null;
      if (hits.length) {
        if (metrics) metrics.pageRequests += 1;
        try {
          page = eventEvidence(await fetchPage(hits[0].fetchUrl), { ...campus, id }, hits[0], now);
        } catch {
          if (metrics) metrics.pageFailures += 1;
        }
      }
      const withdrawnIds = [];
      const leads = [];
      for (const hit of hits) {
        const leadId = leadIdFor(id, hit.sourceUrl);
        const evidence = page && hit.fetchUrl === hits[0].fetchUrl
          ? evidenceForHit(page, hit)
          : { kind: 'unchecked' };
        if (evidence.kind === 'canceled') {
          withdrawnIds.push(leadId);
          continue;
        }
        const event = evidence.kind === 'dated' ? evidence.lead : null;
        leads.push({
          id: leadId,
          title: event?.title ?? hit.title,
          state: campus.state,
          sourceUrl: hit.sourceUrl,
          notes: event
            ? 'Tavily Search lead with an explicit organizer-page event date. Confirm the date and organizer before publishing.'
            : 'Tavily Search lead. Confirm the event and organizer with the linked source; no date is assumed.',
          details: {
            searchResultTitle: hit.title,
            searchDescription: hit.description,
            ...(event?.details ?? {}),
            ...(evidence.kind === 'undated' ? { startsOn: null, endsOn: null } : {}),
            organizerCandidate: publicUrl.safeParse(hit.sourceUrl).data ?? hit.sourceUrl,
          },
        });
      }
      return { withdrawnIds, leads };
    },
  };
}

