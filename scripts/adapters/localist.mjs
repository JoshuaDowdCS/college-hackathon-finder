import { z } from 'zod';
import { publicUrl, states } from '../../src/model.mjs';
import { fetchText } from './fetch-text.mjs';

const pageSize = 100;
const maxPages = 3;
const descriptionTextLimit = 2_048;
const searchTerms = ['hackathon', 'hackfest', 'hackday'];
const day = z.iso.date();
const publishedDate = z.union([day, z.iso.datetime({ offset: true })]);
const sourceId = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
const topicSignals = z.array(z.string().trim().min(1).max(80)).max(32).nullish();
const searchResult = z.object({
  events: z.array(z.unknown()).max(pageSize),
  page: z.object({
    current: z.int().positive(),
    next_page: z.int().positive().nullable().optional(),
    size: z.int().nonnegative().optional(),
    total: z.int().nonnegative().optional(),
    total_items: z.int().nonnegative().optional(),
  }).superRefine((page, context) => {
    const legacyPagination = page.next_page !== undefined;
    const documentedPagination = page.total !== undefined;
    if (!legacyPagination && !documentedPagination) {
      context.addIssue({ code: 'custom', message: 'Missing Localist pagination metadata' });
    }
  }),
});
const event = z.object({
  id: z.int().positive(),
  title: z.string().trim().max(160).nullish(),
  status: z.string().nullish(),
  tags: topicSignals,
  keywords: topicSignals,
  description_text: z.unknown().optional(),
  custom_fields: z.unknown().optional(),
  localist_url: publicUrl,
  url: z.unknown(),
  geo: z.object({
    city: z.string().nullish(),
    state: z.string().nullish(),
    country: z.string().nullish(),
  }).nullish(),
  event_instances: z.array(z.unknown()).nullish(),
});
const instance = z.object({
  event_instance: z.object({
    start: publishedDate,
    end: publishedDate.nullish(),
    all_day: z.boolean().optional(),
  }),
});
const hackathonName = /\bhack[\s-]*(?:athons?|fests?|days?)\b|hacks\b/i;
const supportingEvent = /\b(?:info(?:rmation)? session|orientation|workshop|applications? (?:open|close|deadline|window)|interest (?:form|meeting)|q\s*&\s*a)\b|(?:hacks|hackathon)\W*applications?$/i;
const supportingDescription = /\b(?:info(?:rmation)? session|orientation|workshop|applications? (?:open|close|deadline|window)|interest (?:form|meeting)|q\s*&\s*a)\b/i;
const hackathonDescriptionContext = /\b(?:hackathons?|hackfests?|hack\s+days?)\b.{0,100}\b(?:competition|event|weekend|teams?|students?|build|compete|participants?|program|register|registration)\b|\b(?:competition|event|weekend|teams?|students?|build|compete|participants?|program|register|registration)\b.{0,100}\b(?:hackathons?|hackfests?|hack\s+days?)\b/i;
const movedEvent = /^\[?(?:canceled|cancelled|postponed)\b/i;
const withdrawnStatuses = ['canceled', 'cancelled', 'postponed'];
const soldOutStatus = /^sold[\s_-]*out$/i;
const soldOutTitle = /^\[?sold out\b/i;
const transientHttpFailure = /^HTTP 5\d\d$/;
const localistRetryDelayMs = 250;

function shiftCalendarYear(value, years) {
  const [year, month, date] = value.split('-').map(Number);
  const targetYear = year + years;
  const lastDay = new Date(Date.UTC(targetYear, month, 0)).getUTCDate();
  return new Date(Date.UTC(targetYear, month - 1, Math.min(date, lastDay))).toISOString().slice(0, 10);
}

function occurrenceDate(value, allDay, calendarDate) {
  if (day.safeParse(value).success || allDay || !value.endsWith('Z')) return value.slice(0, 10);
  return calendarDate(new Date(value));
}

function earliestOccurrence(instances, calendarDate, range) {
  let earliest;
  for (const raw of instances) {
    const { data } = instance.safeParse(raw);
    if (!data) continue;

    const { start, end, all_day } = data.event_instance;
    const startsOn = occurrenceDate(start, all_day, calendarDate);
    if (startsOn < range.start || startsOn >= range.end) continue;
    const startTime = Date.parse(start);
    if (!Number.isFinite(startTime)) continue;
    if (earliest && (startsOn > earliest.startsOn ||
        (startsOn === earliest.startsOn && startTime >= earliest.startTime))) continue;

    const endsOn = end ? occurrenceDate(end, all_day, calendarDate) : null;
    earliest = { startsOn, startTime, endsOn: endsOn && endsOn >= startsOn ? endsOn : null };
  }
  return earliest;
}

function parseLead(data, id, status, source, range) {
  const { state, calendarDate } = source;
  const soldOutByStatus = soldOutStatus.test(status ?? '');
  if (status && status !== 'live' && !soldOutByStatus) return null;
  const soldOut = soldOutByStatus || soldOutTitle.test(data.title ?? '');
  const title = data.title?.trim();
  const titleMatch = Boolean(title && hackathonName.test(title));
  const customFields = [];
  if (data.custom_fields && typeof data.custom_fields === 'object' && !Array.isArray(data.custom_fields)) {
    let inspected = 0;
    for (const key in data.custom_fields) {
      if (!Object.hasOwn(data.custom_fields, key)) continue;
      if (inspected++ >= 32) break;
      const value = data.custom_fields[key];
      if (typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 80) {
        customFields.push(value.trim());
      }
    }
  }
  const metadataMatch = [...(data.tags ?? []), ...(data.keywords ?? []), ...customFields]
    .some(value => hackathonName.test(value));
  const descriptionText = typeof data.description_text === 'string'
    ? data.description_text.slice(0, descriptionTextLimit)
    : '';
  const descriptionMatch = Boolean(descriptionText && !supportingDescription.test(descriptionText) &&
    hackathonDescriptionContext.test(descriptionText));
  if (!title || (!titleMatch && !metadataMatch && !descriptionMatch) || supportingEvent.test(title)) return null;
  const sourceUrl = data.localist_url;

  const country = data.geo?.country?.trim().toUpperCase();
  if (country && !['US', 'USA', 'UNITED STATES'].includes(country)) return null;
  const venueState = data.geo?.state?.trim().toUpperCase();
  const eventState = states.includes(venueState) ? venueState : state;
  const city = data.geo?.city?.trim().slice(0, 100);
  const occurrence = earliestOccurrence(data.event_instances ?? [], calendarDate, range);
  if (!occurrence) return null;
  const { startsOn, endsOn } = occurrence;
  return {
    id,
    state: eventState,
    title,
    sourceUrl,
    notes: soldOut
      ? 'The campus calendar marks this event sold out. Confirm dates and capacity with the organizer.'
      : 'Campus calendar lead. Check the event with the organizer before relying on dates or registering.',
    details: {
      startsOn,
      endsOn,
      location: [city, eventState].filter(Boolean).join(', '),
      organizerCandidate: publicUrl.safeParse(data.url).data ?? sourceUrl,
      eventIdentity: true,
    },
  };
}

export function parseLocalistPage(markup, source, range) {
  const result = searchResult.parse(JSON.parse(markup));
  const { current, total } = result.page;
  if (total !== undefined && (total === 0
    ? current !== 1 || result.events.length > 0
    : current > total)) {
    throw new Error('Inconsistent Localist pagination total');
  }
  const leads = [];
  const withdrawnIds = new Set();
  for (const raw of result.events) {
    const { data } = event.safeParse(raw?.event);
    if (!data || new URL(data.localist_url).origin !== source.origin) continue;

    const id = `${source.id}-${data.id}`;
    const status = data.status?.trim().toLowerCase();
    if (withdrawnStatuses.includes(status) || movedEvent.test(data.title ?? '')) {
      withdrawnIds.add(id);
      continue;
    }
    const lead = parseLead(data, id, status, source, range);
    if (lead) leads.push(lead);
  }
  return {
    current,
    nextPage: result.page.next_page,
    totalPages: total,
    totalItems: result.page.total_items,
    eventCount: result.events.length,
    leads: leads.filter(lead => !withdrawnIds.has(lead.id)),
    withdrawnIds: [...withdrawnIds],
  };
}

export function makeLocalistSource({ id, origin, state, timeZone }, {
  fetchSource = fetchText, speculative = false, terms = searchTerms, retryBudget = null,
} = {}) {
  sourceId.parse(id);
  const host = new URL(publicUrl.parse(origin));
  if (host.pathname !== '/' || host.search || host.hash ||
      !states.includes(state) || typeof timeZone !== 'string') {
    throw new Error('Invalid campus calendar configuration');
  }
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const calendarDate = date => formatter.format(date);
  const url = new URL('/api/2/events/search', host).href;
  const source = { id, origin: host.origin, state, calendarDate };

  return {
    id,
    url,
    allowEmpty: true,
    async fetchLeads(now = new Date()) {
      const start = now.toISOString().slice(0, 10);
      const end = shiftCalendarYear(start, 1);
      const range = { start, end };
      const previousStart = shiftCalendarYear(start, -1);
      const previousRange = { start: previousStart, end: start };
      const leads = new Map();
      const withdrawnIds = new Set();
      const queries = terms.map(search => ({ search, page: 1, eventsSeen: 0, expectedItems: undefined, expectedPages: undefined }));
      let requestsUsed = 0;
      let previousYearError;
      let transientRetryUsed = false;
      const fetchPage = async requestUrl => {
        if (requestsUsed >= maxPages) throw new Error('Localist page limit exceeded');
        requestsUsed += 1;
        try {
          return await fetchSource(requestUrl);
        } catch (error) {
          // A shared refresh budget keeps retries bounded across the speculative campus cohort.
          const sharedRetryAvailable = retryBudget && Number.isSafeInteger(retryBudget.remaining) && retryBudget.remaining > 0;
          if ((speculative && !sharedRetryAvailable) || transientRetryUsed || requestsUsed >= maxPages ||
              !transientHttpFailure.test(String(error?.message ?? error))) throw error;
          transientRetryUsed = true;
          if (speculative) retryBudget.remaining -= 1;
          await new Promise(resolve => setTimeout(resolve, localistRetryDelayMs));
          requestsUsed += 1;
          return fetchSource(requestUrl);
        }
      };

      searchTermsLoop: for (const [queryIndex, query] of queries.entries()) {
        const queryLeads = new Map();
        const queryWithdrawnIds = new Set();
        while (true) {
          if (requestsUsed >= maxPages) {
            if (queryIndex === 0) throw new Error('Localist page limit exceeded');
            break searchTermsLoop;
          }
          const request = new URL(url);
          request.search = new URLSearchParams({
            search: query.search, start, end, distinct: 'true', all_custom_fields: 'true',
            pp: String(pageSize), page: String(query.page),
          });
          let body;
          try {
            body = await fetchPage(request.href);
          } catch (error) {
            const message = String(error?.message ?? error);
            if (speculative && (/^HTTP (?:3\d\d|401|403|404|405)$/.test(message) ||
                ['ENOTFOUND', 'ENODATA'].includes(error?.code))) {
              return { leads: [], unsupported: true };
            }
            throw error;
          }
          const response = parseLocalistPage(body, source, range);
          if (response.current !== query.page ||
              (response.nextPage !== undefined && response.nextPage !== null && response.nextPage !== query.page + 1)) {
            throw new Error('Unexpected Localist pagination');
          }
          if (response.totalItems !== undefined) {
            if (query.expectedItems !== undefined && response.totalItems !== query.expectedItems) {
              throw new Error('Inconsistent Localist event count');
            }
            query.expectedItems = response.totalItems;
          }
          if (response.totalPages !== undefined) {
            if (query.expectedPages !== undefined && response.totalPages !== query.expectedPages) {
              throw new Error('Inconsistent Localist pagination total');
            }
            query.expectedPages = response.totalPages;
          }
          query.eventsSeen += response.eventCount;
          if (query.expectedItems !== undefined && query.eventsSeen > query.expectedItems) {
            throw new Error('Inconsistent Localist event count');
          }
          for (const lead of response.leads) {
            if (!queryLeads.has(lead.id)) queryLeads.set(lead.id, lead);
          }
          for (const id of response.withdrawnIds) queryWithdrawnIds.add(id);
          const hasNextPage = response.nextPage !== undefined
            ? response.nextPage !== null
            : query.expectedPages !== undefined && query.page < query.expectedPages;
          if (response.nextPage !== undefined && query.expectedPages !== undefined &&
              hasNextPage !== (query.page < query.expectedPages)) {
            throw new Error('Unexpected Localist pagination');
          }
          if (!hasNextPage && query.expectedItems !== undefined && query.eventsSeen !== query.expectedItems) {
            throw new Error('Inconsistent Localist event count');
          }
          if (hasNextPage) {
            query.page += 1;
          } else {
            break;
          }
        }
        if (queryIndex === 0 && requestsUsed < maxPages) {
          const request = new URL(url);
          request.search = new URLSearchParams({
            search: query.search, start: previousRange.start, end: previousRange.end,
            distinct: 'true', all_custom_fields: 'true', pp: String(pageSize), page: '1',
          });
          try {
            const response = parseLocalistPage(await fetchPage(request.href), source, previousRange);
            if (response.current !== 1 ||
                (response.nextPage !== undefined && response.nextPage !== null && response.nextPage !== 2) ||
                (response.totalPages !== undefined && response.totalPages > maxPages) ||
                (response.totalItems !== undefined && response.eventCount > response.totalItems)) {
              throw new Error('Unexpected Localist pagination');
            }
            for (const lead of response.leads) {
              if (!leads.has(lead.id) && !queryLeads.has(lead.id)) queryLeads.set(lead.id, lead);
            }
            for (const id of response.withdrawnIds) queryWithdrawnIds.add(id);
          } catch (error) {
            previousYearError = error;
          }
        }
        for (const lead of queryLeads.values()) {
          if (!leads.has(lead.id)) leads.set(lead.id, lead);
        }
        for (const id of queryWithdrawnIds) withdrawnIds.add(id);
      }

      if (previousYearError && leads.size === 0) throw previousYearError;

      return {
        leads: [...leads.values()].filter(lead => !withdrawnIds.has(lead.id)),
        withdrawnIds: [...withdrawnIds],
      };
    },
  };
}
