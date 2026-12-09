import { z } from 'zod';
import { states } from '../../src/model.mjs';
import { fetchPublicEduText } from './fetch-text.mjs';

const configuration = z.object({
  id: z.string().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  campusId: z.string().regex(/^\d{4,10}$/),
  campusName: z.string().trim().min(1).max(160),
  state: z.enum(states),
  timeZone: z.string().max(80),
  origin: z.url().refine(value => {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+edu$/i.test(url.hostname) && url.pathname === '/';
  }),
});
const taxonomyTerm = z.object({
  name: z.string().trim().max(80).nullish(),
  slug: z.string().trim().max(80).nullish(),
});
const taxonomyTerms = z.array(taxonomyTerm).max(32).nullish();
const event = z.object({
  id: z.union([z.int().positive(), z.string().regex(/^\d+$/)]),
  status: z.string().optional(),
  title: z.string().trim().min(1).max(160),
  url: z.url().optional(),
  start_date: z.string().max(32).optional(),
  end_date: z.string().max(32).nullish(),
  categories: taxonomyTerms,
  tags: taxonomyTerms,
});
const payload = z.object({
  events: z.array(z.unknown()).max(100),
  total_pages: z.int().min(0).max(1000),
}).passthrough();
const hackathonTitle = /\b(?:hacks?|hack[\s-]*(?:athons?|fests?|days?)|data[\s-]*thons?|build[\s-]*athons?|make[\s-]*athons?|code[\s-]*fests?|[\w-]+hacks)\b/i;
const supportTitle = /\b(?:information session|orientation|workshop|applications? (?:open|close|deadline|window)|interest (?:form|meeting)|q\s*&\s*a)\b/i;
const movedTitle = /^\s*\[?(?:canceled|cancelled|postponed)\b/i;
const dateTime = /^(\d{4}-\d{2}-\d{2}) \d{2}:\d{2}:\d{2}$/;
const apiPath = '/wp-json/tribe/events/v1/events';
const horizonDays = 365;
const pageSize = 100;
const maxPages = 3;

function datePart(value) {
  const match = dateTime.exec(value ?? '');
  if (!match || !z.iso.date().safeParse(match[1]).success) return null;
  return match[1];
}

function shiftDays(value, days) {
  return new Date(Date.parse(`${value}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function makeTribeCalendarSource(config, { fetchSource = fetchPublicEduText } = {}) {
  const { id, campusId, campusName, state, timeZone, origin } = configuration.parse(config);
  const base = new URL(origin);
  const url = new URL(apiPath, base);
  url.searchParams.set('per_page', String(pageSize));
  url.searchParams.set('search', 'hack');
  return {
    id,
    url: url.href,
    campusId,
    campusName,
    allowEmpty: true,
    async fetchLeads(now = new Date()) {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
      const request = new URL(url);
      const priorStart = shiftDays(today, -horizonDays);
      const priorEnd = shiftDays(today, -1);
      const through = shiftDays(today, horizonDays);

      const fetchRange = async (start, end) => {
        const rows = [];
        let pageCount;
        for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
          request.searchParams.set('start_date', `${start} 00:00:00`);
          request.searchParams.set('end_date', `${end} 23:59:59`);
          request.searchParams.set('page', String(pageNumber));
          let response;
          try {
            response = await fetchSource(request.href, { timeoutMs: 5000 });
          } catch (error) {
            if (pageNumber === 1 && /^HTTP (?:401|403|404|405)$/.test(String(error?.message ?? error))) {
              return { unsupported: true };
            }
            throw error;
          }
          const page = payload.parse(JSON.parse(response));
          if (page.total_pages === 0 && page.events.length > 0) {
            throw new Error('Campus Events Calendar returned events without page metadata');
          }
          if (page.total_pages > maxPages) return { overflow: true };
          if (pageCount !== undefined && page.total_pages !== pageCount) {
            throw new Error('Campus Events Calendar page count changed during pagination');
          }
          pageCount = page.total_pages;
          if (pageCount === 0) break;
          if (pageNumber > pageCount || (pageCount > 1 && page.events.length === 0)) {
            throw new Error('Campus Events Calendar returned inconsistent page metadata');
          }
          rows.push(...page.events);
          if (pageNumber === pageCount) break;
        }
        return { rows };
      };

      const forward = await fetchRange(today, through);
      if (forward.unsupported) return { leads: [], unsupported: true };
      if (forward.overflow) throw new Error('Campus Events Calendar response exceeds the three-page limit');
      const rows = [...forward.rows];
      try {
        const prior = await fetchRange(priorStart, priorEnd);
        if (!prior.unsupported && !prior.overflow) rows.push(...prior.rows);
        else if (prior.overflow) {
          // The broad previous-year response is too large. Retry from today,
          // preserving the already collected forward rows if this is transient.
          const retry = await fetchRange(today, through);
          if (!retry.unsupported && !retry.overflow) rows.push(...retry.rows);
        }
      } catch {
        // Prior-year results are optional: a partial or failed past query must
        // not discard the successful current/future response.
      }

      const leads = new Map();
      const withdrawnIds = new Set();
      for (const raw of rows) {
        const { data } = event.safeParse(raw);
        if (data && movedTitle.test(data.title)) {
          withdrawnIds.add(`${id}-${data.id}`);
          continue;
        }
        const metadata = [...(data?.categories ?? []), ...(data?.tags ?? [])]
          .flatMap(term => [term.name, term.slug].filter(Boolean));
        const metadataMatch = metadata.some(value => hackathonTitle.test(value));
        if (!data || (data.status && !['publish', 'published'].includes(data.status)) ||
            !data.url || !data.start_date ||
            (!hackathonTitle.test(data.title) && !metadataMatch) || supportTitle.test(data.title)) continue;
        const startsOn = datePart(data.start_date);
        const endsOn = data.end_date ? datePart(data.end_date) : null;
        if (!startsOn || startsOn < priorStart || startsOn >= through || (endsOn && endsOn < startsOn)) continue;
        const eventUrl = new URL(data.url);
        if (eventUrl.protocol !== 'https:' && eventUrl.protocol !== 'http:') continue;
        if (eventUrl.hostname !== base.hostname || eventUrl.port) continue;
        const source = new URL(base);
        source.pathname = eventUrl.pathname;
        source.search = eventUrl.search;
        const sourceUrl = source.href;
        const leadId = `${id}-${data.id}`;
        leads.set(leadId, {
          id: leadId,
          title: data.title,
          state,
          sourceUrl,
          notes: 'Campus event-calendar lead. Confirm dates and eligibility with the organizer.',
          details: { startsOn, endsOn, organizerCandidate: sourceUrl, eventIdentity: true },
        });
      }
      return {
        leads: [...leads.values()].filter(lead => !withdrawnIds.has(lead.id)),
        withdrawnIds: [...withdrawnIds],
      };
    },
  };
}
