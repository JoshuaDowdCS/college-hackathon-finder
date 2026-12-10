import { createHash } from 'node:crypto';
import { z } from 'zod';
import { normalizeSource } from '../../src/source-url.mjs';
import { braveLiveKey } from '../brave-search-policy.mjs';
import { parseCampusJsonLd } from './campus-ical.mjs';
import { readEventPageMarkup } from './event-page-markup.mjs';
import { fetchPublicHttpsText, fetchText, publicHttpsUrl } from './fetch-text.mjs';

const endpoint = 'https://api.search.brave.com/res/v1/web/search';
const resultLimit = 5;
const hackathonTerms = /\b(?:hack[\s-]*(?:athons?|fests?|days?)|(?:data|build|make)[\s-]*athons?|data[\s-]*thons?|code[\s-]*fests?)\b/i;
const brandedHacks = /^(?:[\p{L}\p{N}&'’.-]+\s+){0,5}[\p{L}\p{N}-]*hacks?(?:\s+20\d{2})?$/iu;
const adviceWords = /\b(?:tips?|guides?|tricks?|how to|ways to|top\s+\d+|life|study|productivity|budget|dorm|travel|campus life|student life)\b/i;
const aggregatorHosts = [
  'allevents.in', 'apnews.com', 'bbc.co.uk', 'bbc.com', 'cnn.com', 'devfolio.co', 'eventbrite.com',
  'facebook.com', 'github.com', 'hackathon.com', 'hackerearth.com', 'hacklist.org', 'instagram.com',
  'linkedin.com', 'lu.ma', 'luma.com', 'meetup.com', 'mlh.io', 'mlh.com', 'nytimes.com', 'reddit.com',
  'reuters.com', 'tiktok.com', 'twitter.com', 'washingtonpost.com', 'x.com', 'youtu.be', 'youtube.com',
];
const configSchema = z.object({
  campusId: z.string().regex(/^\d{4,10}$/),
  campusName: z.string().trim().min(1).max(160),
  state: z.string().regex(/^[A-Z]{2}$/),
  origin: z.string(),
  timeZone: z.string(),
});
const searchSchema = z.object({ web: z.object({ results: z.unknown() }).optional() });
const hitSchema = z.object({
  url: z.string().max(2048),
  title: z.string().min(1).max(1000),
  description: z.string().max(4096).optional(),
});

export const braveCampusSourceId = campusId => `websearch-${campusId}`;

async function braveSearch(query, key) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({
    q: query,
    country: 'US',
    search_lang: 'en',
    result_filter: 'web',
    count: String(resultLimit),
    text_decorations: 'false',
  });
  let text;
  try {
    text = await fetchText(url, {
      timeoutMs: 3000,
      byteLimit: 256_000,
      headers: { Accept: 'application/json', 'X-Subscription-Token': key },
    });
  } catch (error) {
    const status = /^HTTP (\d{3})$/.exec(error?.message ?? '')?.[1];
    throw new Error(status ? `Brave Search HTTP ${status}` : 'Brave Search request failed');
  }
  try { return JSON.parse(text); }
  catch { throw new Error('Invalid Brave Search response'); }
}

const isUnder = (host, base) => host === base || host.endsWith(`.${base}`);
const isAggregator = ({ hostname, pathname }) =>
  aggregatorHosts.some(host => isUnder(hostname, host)) ||
  /^(?:news|blog)\./i.test(hostname) ||
  (isUnder(hostname, 'devpost.com') &&
    (!/^[\w-]+\.devpost\.com$/.test(hostname) || /^(?:www|help|info|blog|support|api)\./.test(hostname) ||
      /^\/(?:hackathons|software)(?:\/|$)/i.test(pathname)));

function cleanText(text) {
  return text.replace(/<[^<>]*>/g, ' ').replace(/&(?:amp|nbsp|quot|apos|#39);/gi, ' ')
    .replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
}

function resultFragment(url) {
  if (!url.hash) return '';
  try {
    const fragment = decodeURIComponent(url.hash.slice(1));
    if (!fragment || fragment.length > 160 || /[\s\p{Cc}\p{Cf}]/u.test(fragment) || fragment.includes(':~:')) return null;
    return '#' + encodeURIComponent(fragment);
  } catch { return null; }
}

export function pickBraveCampusHits(payload, campusHost) {
  const response = searchSchema.safeParse(payload);
  if (!response.success || (response.data.web && !Array.isArray(response.data.web.results))) {
    throw new Error('Invalid Brave Search response');
  }
  const hits = new Map();
  const campusBase = campusHost.split('.').slice(-2).join('.');
  // Brave accepts at most 20 web results; keep ranking over the full page, then cap output.
  for (const raw of (response.data.web?.results ?? []).slice(0, 20)) {
    const hit = hitSchema.safeParse(raw);
    if (!hit.success) continue;
    const url = publicHttpsUrl(hit.data.url);
    if (!url) continue;
    const sameCampus = campusBase.endsWith('.edu') && isUnder(url.hostname, campusBase);
    if (!sameCampus && isAggregator(url)) continue;
    const title = cleanText(hit.data.title).slice(0, 160).trim();
    const description = cleanText(hit.data.description ?? '').slice(0, 600).trim();
    const name = title.split(/\s+[|–—-]\s+|[|]/, 1)[0];
    const articlePath = /(?:^|\/)(?:news|articles?|blog)(?:\/|$)/i.test(url.pathname);
    if (!title || (!hackathonTerms.test(title) && adviceWords.test(title)) ||
        (!hackathonTerms.test(`${title} ${description}`) &&
          (articlePath || !brandedHacks.test(name) || /^hacks?$/i.test(name)))) continue;
    const fragment = resultFragment(url);
    if (fragment === null) continue;
    const fetchUrl = normalizeSource(url);
    const sourceUrl = fetchUrl + fragment;
    if (!hits.has(sourceUrl)) hits.set(sourceUrl, { title, description, sourceUrl, fetchUrl, sameCampus, fragment });
  }
  return [...hits.values()].sort((a, b) => Number(b.sameCampus) - Number(a.sameCampus)).slice(0, resultLimit);
}

const titleKey = title => title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const leadIdFor = (sourceId, sourceUrl) =>
  `${sourceId}-${createHash('sha256').update(sourceUrl).digest('hex').slice(0, 24)}`;

function titlesIdentifyHit(hitTitle, eventTitle) {
  const hit = titleKey(hitTitle);
  const event = titleKey(eventTitle);
  if (!hit || !event) return false;
  if (hit === event) return true;
  // A longer search title may add a site suffix. A shorter event name must
  // still contain at least two words so "Hacks" cannot date "Fixture Hacks".
  return event.split(' ').length >= 2 && hit.startsWith(`${event} `);
}

function matchesHitIdentity(hit, title, declaredUrl) {
  if (!titlesIdentifyHit(hit.title, title)) return false;
  // A fragment identifies one event on the page. Structured evidence must
  // identify that same fragment, rather than merely using the page's URL.
  if (declaredUrl == null) return !hit.fragment;
  if (declaredUrl === false) return false;
  try {
    const declared = new URL(declaredUrl);
    return normalizeSource(declared) === hit.fetchUrl && resultFragment(declared) === hit.fragment;
  } catch { return false; }
}

export function eventEvidence(html, source, hit, now) {
  const { scripts, visibleText } = readEventPageMarkup(html);
  const campusName = titleKey(source.campusName);
  const campusHost = new URL(source.origin).hostname.split('.').slice(-2).join('.');
  const schoolInText = text => (` ${titleKey(text)} `).includes(` ${campusName} `);
  const campusVisible = hit.sameCampus || schoolInText(visibleText);
  const matchesCampus = event => campusVisible || event.affiliation.some(value => {
    const schoolLink = publicHttpsUrl(value);
    return schoolLink ? isUnder(schoolLink.hostname, campusHost) : schoolInText(value);
  });
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: source.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  const through = new Date(Date.parse(`${today}T00:00:00Z`) + 365 * 86_400_000).toISOString().slice(0, 10);
  const { leads, canceledEvents } = parseCampusJsonLd(html, {
    ...source, sourceUrl: hit.fetchUrl,
  }, { today, through, scripts });
  return { leads: leads.filter(matchesCampus), canceledEvents: canceledEvents.filter(matchesCampus) };
}

export function evidenceForHit(page, hit) {
  const matches = page.leads.filter(lead => matchesHitIdentity(hit, lead.title, lead.declaredUrl));
  const canceled = page.canceledEvents.filter(event => matchesHitIdentity(hit, event.title, event.declaredUrl));
  if (matches.length === 1 && !canceled.length) return { kind: 'dated', lead: matches[0] };
  if (!matches.length && canceled.length === 1) return { kind: 'canceled' };
  return { kind: 'undated' };
}

export function makeBraveCampusSearchSource(config, {
  search, fetchPage = url => fetchPublicHttpsText(url, { timeoutMs: 2500 }), metrics,
} = {}) {
  const source = configSchema.parse(config);
  const campusUrl = URL.parse(source.origin);
  if (!campusUrl?.hostname.endsWith('.edu')) throw new Error('Invalid Brave campus origin');
  const id = braveCampusSourceId(source.campusId);
  return {
    id, url: endpoint, campusId: source.campusId, campusName: source.campusName, allowEmpty: true, preserveResultFragments: true,
    async fetchLeads(now = new Date()) {
      const key = braveLiveKey();
      if (!search && !key) return { leads: [], unsupported: true };
      const name = source.campusName.replace(/[\\"]/g, '\\$&');
      const query = `"${name}" hackathon`;
      if (metrics) metrics.queries++;
      const hits = pickBraveCampusHits(await (search ? search(query) : braveSearch(query, key)), campusUrl.hostname);
      let page = null;
      if (hits.length) {
        if (metrics) metrics.pageRequests++;
        try {
          page = eventEvidence(await fetchPage(hits[0].fetchUrl), { ...source, id }, hits[0], now);
        } catch {
          // An unavailable organizer page does not invalidate the search hit.
          if (metrics) metrics.pageFailures++;
        }
      }
      const withdrawnIds = [];
      const leads = [];
      for (const hit of hits) {
        const { title, description, sourceUrl, fetchUrl, fragment } = hit;
        const leadId = leadIdFor(id, sourceUrl);
        const evidence = page && fetchUrl === hits[0].fetchUrl ? evidenceForHit(page, hit) : { kind: 'unchecked' };
        if (evidence.kind === 'canceled') {
          withdrawnIds.push(leadId);
          continue;
        }
        const event = evidence.kind === 'dated' ? evidence.lead : null;
        leads.push({
          id: leadId,
          title: event?.title ?? title,
          state: source.state,
          notes: event ? 'Brave Search lead with an explicit organizer page date. Confirm before publishing.' :
            'Brave Search lead. Confirm the event and date with the organizer.',
          sourceUrl,
          details: {
            searchResultTitle: title,
            searchDescription: description,
            ...(event?.details ?? {}),
            ...(evidence.kind === 'undated' ? { startsOn: null, endsOn: null } : {}),
            ...(fragment ? { eventFragment: fragment } : {}),
            organizerCandidate: sourceUrl,
          },
        });
      }
      return { withdrawnIds, leads };
    },
  };
}
