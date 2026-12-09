import { createHash } from 'node:crypto';
import { z } from 'zod';
import { publicUrl, states } from '../../src/model.mjs';
import { fetchText, fetchPublicHttpsText, publicHttpsUrl } from './fetch-text.mjs';
import { readEventPageMarkup } from './event-page-markup.mjs';

export const collegiateHackathonsFeedUrl = 'https://raw.githubusercontent.com/psr1hitha/Hackathon-Finder/main/data/events.json';
export const collegiateHackathonsCreditUrl = 'https://github.com/psr1hitha/Hackathon-Finder';
export const collegiateHackathonsSourceId = 'collegiate-hackathons';
export const collegiateOrganizerPageLimit = 24;
const pageConcurrency = 6;
const maxRows = 5000;
const maxTraversalNodes = 10_000;
const maxTraversalDepth = 32;
const dateSchema = z.iso.date();
const timestampSchema = z.iso.datetime({ offset: true });
const organizerKeys = ['url', 'website', 'website_url', 'event_url', 'eventUrl', 'link', 'organizer_url', 'organizerUrl'];
const titleKeys = ['title', 'name', 'event_name', 'eventName'];
const startKeys = ['start_date', 'startDate', 'starts_on', 'startsOn', 'start_datetime', 'startDateTime', 'start', 'date'];
const blockedHosts = [
  'devpost.com', 'lu.ma', 'luma.com', 'eventbrite.com', 'mlh.io', 'mlh.com',
  'hackclub.com', 'devfolio.co', 'unstop.com', 'github.com', 'github.io', 'githubusercontent.com',
];
const stateSuffix = new RegExp(`(?:^|[,\\s])(${states.join('|')})(?:\\s+\\d{5}(?:-\\d{4})?)?(?:,\\s*(?:US|USA|United States))?\\s*$`, 'i');
const schemaNamespace = /^https?:\/\/schema\.org\/?$/i;
const schemaEventTypes = new Set([
  'Event', 'BusinessEvent', 'ChildrensEvent', 'ComedyEvent', 'CourseInstance', 'DanceEvent',
  'DeliveryEvent', 'EducationEvent', 'ExhibitionEvent', 'Festival', 'FoodEvent', 'Hackathon',
  'LiteraryEvent', 'MusicEvent', 'PublicationEvent', 'SaleEvent', 'ScreeningEvent', 'SocialEvent',
  'SportsEvent', 'TheaterEvent', 'VisualArtsEvent',
]);
const schemaContainers = ['@graph', '@included', 'mainEntity', 'subEvent'];
const inWindow = (date, window) => date >= window.from && date <= window.through;

function coverageWindow(today) {
  if (!dateSchema.safeParse(today).success) throw new TypeError('Collegiate feed date must be an ISO UTC day');
  const base = new Date(`${today}T00:00:00Z`);
  const shiftYear = amount => {
    const year = base.getUTCFullYear() + amount;
    const month = base.getUTCMonth();
    const day = Math.min(base.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
    return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
  };
  return { from: shiftYear(-1), through: shiftYear(1) };
}

function asText(value, max = 200) {
  if (typeof value !== 'string') return null;
  const result = value.trim();
  return result && result.length <= max ? result : null;
}

function firstText(row, keys, max = 200) {
  for (const key of keys) {
    const value = asText(row[key], max);
    if (value) return value;
  }
  return null;
}

function explicitUtcDate(value) {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    value = value['@value'] ?? value.value ?? value.date;
  }
  if (typeof value !== 'string') return null;
  if (dateSchema.safeParse(value).success) return value;
  if (!timestampSchema.safeParse(value).success) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

function hasPatternDate(row) {
  for (const key of ['date_type', 'dateType', 'date_kind', 'dateKind', 'date_source', 'dateSource', 'start_date_type', 'startDateType']) {
    if (asText(row[key], 40)?.toLowerCase() === 'pattern') return true;
  }
  for (const key of startKeys) {
    const value = row[key];
    if (typeof value === 'string' && value.trim().toLowerCase() === 'pattern') return true;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const marker of ['type', 'kind', 'source', 'date_type', 'dateType']) {
        if (asText(value[marker], 40)?.toLowerCase() === 'pattern') return true;
      }
    }
  }
  for (const key of ['dates', 'date_info', 'dateInfo']) {
    const value = row[key];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const marker of ['type', 'kind', 'source', 'date_type', 'dateType']) {
        if (asText(value[marker], 40)?.toLowerCase() === 'pattern') return true;
      }
    }
  }
  return false;
}

const excludedSection = value => /non[-_\s]?collegiat|non[-_\s]?college|companies?|competitions?/i.test(value);
const collegiateSection = value => !excludedSection(value) && /collegiate|college|universit|campus|student/i.test(value);

function classify(row) {
  const values = ['category', 'section', 'type', 'group', 'division', 'audience', 'school_type', 'schoolType']
    .map(key => asText(row[key], 120)?.toLowerCase()).filter(Boolean);
  if (values.some(excludedSection)) return 'excluded';
  if (row.collegiate === true || row.college === true || row.university === true || values.some(collegiateSection)) return 'collegiate';
  return null;
}

function looksLikeListing(row) {
  return row.official === true &&
    titleKeys.some(key => key in row) &&
    [...organizerKeys, ...startKeys, 'organizer', 'location', 'state', 'state_code'].some(key => key in row);
}

function collectCollegiateRows(document) {
  const rows = [];
  const seen = new WeakSet();
  let foundSection = false;
  let visited = 0;

  const visit = (value, markedCollegiate, depth, key = '') => {
    if (markedCollegiate) foundSection = true;
    if (depth > maxTraversalDepth || value === null || typeof value !== 'object') return;
    if (++visited > maxTraversalNodes) throw new Error('Collegiate feed traversal limit exceeded');
    if (Array.isArray(value)) {
      for (const item of value) visit(item, markedCollegiate, depth + 1);
      return;
    }
    const rowClass = classify(value);
    if (rowClass === 'excluded') return;
    const keyIsExcluded = excludedSection(key);
    if (keyIsExcluded) return;
    const isCollegiate = markedCollegiate || rowClass === 'collegiate' || collegiateSection(key);
    if (isCollegiate) foundSection = true;
    if (isCollegiate && looksLikeListing(value) && !seen.has(value)) {
      seen.add(value);
      rows.push(value);
      if (rows.length > maxRows) throw new Error('Collegiate feed row limit exceeded');
    }
    for (const [childKey, child] of Object.entries(value)) {
      if (excludedSection(childKey)) continue;
      visit(child, isCollegiate || collegiateSection(childKey), depth + 1, childKey);
    }
  };

  visit(document, false, 0);
  return { rows, foundSection };
}

function isBlockedOrganizer(url) {
  const hostname = url.hostname.toLowerCase();
  return blockedHosts.some(host => hostname === host || hostname.endsWith(`.${host}`)) ||
    /(?:^|\.)eventbrite\.[a-z.]+$/i.test(hostname) || /(?:^|\.)hackclub\.[a-z.]+$/i.test(hostname);
}

function organizerUrl(row) {
  const candidates = [];
  for (const key of organizerKeys) candidates.push(row[key]);
  for (const key of ['organizer', 'website', 'links']) {
    const item = row[key];
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      for (const nested of organizerKeys) candidates.push(item[nested]);
    }
  }
  for (const candidate of candidates) {
    const parsed = publicUrl.safeParse(candidate);
    if (!parsed.success) continue;
    const pageUrl = publicHttpsUrl(parsed.data);
    if (!pageUrl || isBlockedOrganizer(pageUrl)) continue;
    return pageUrl.href;
  }
  return null;
}

function stateCode(row) {
  const found = new Set();
  const collect = value => {
    if (typeof value === 'string') {
      const text = value.trim();
      const direct = text.toUpperCase();
      if (states.includes(direct)) found.add(direct);
      const match = stateSuffix.exec(text);
      if (match) found.add(match[1].toUpperCase());
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(collect);
      return;
    }
    if (value && typeof value === 'object') {
      for (const key of ['state', 'state_code', 'stateCode', 'region']) collect(value[key]);
      for (const key of ['name', 'address', 'city', 'location', 'venue']) collect(value[key]);
    }
  };
  for (const key of ['state', 'state_code', 'stateCode', 'location', 'locations', 'venue', 'city']) collect(row[key]);
  return found.size === 1 ? [...found][0] : null;
}

function rawStart(row) {
  for (const key of startKeys) {
    if (!Object.hasOwn(row, key)) continue;
    const value = row[key];
    if (value === null || value === undefined || value === '') continue;
    return { present: true, value };
  }
  return { present: false, value: null };
}

function listingBase(row) {
  if (row.official !== true || hasPatternDate(row)) return null;
  const title = firstText(row, titleKeys, 160);
  const organizer = organizerUrl(row);
  const state = stateCode(row);
  if (!title || !organizer || !state) return null;
  const start = rawStart(row);
  const startsOn = explicitUtcDate(start.value);
  return { title, organizer, state, rawStartPresent: start.present, startsOn };
}

function makeLead(row, candidate, startsOn) {
  const idValue = firstText(row, ['id', 'event_id', 'eventId', 'slug'], 200);
  const digest = createHash('sha256').update(JSON.stringify([idValue, candidate.title, candidate.state, candidate.organizer, startsOn])).digest('hex').slice(0, 24);
  return {
    id: `${collegiateHackathonsSourceId}-${digest}`,
    title: candidate.title,
    state: candidate.state,
    notes: `Collegiate hackathon directory lead. Confirm dates and eligibility with the organizer. Source: ${collegiateHackathonsCreditUrl}.`,
    details: { startsOn, organizerCandidate: candidate.organizer },
  };
}

export function parseCollegiateListings(markup, today) {
  const window = coverageWindow(today);
  const document = JSON.parse(markup);
  const { rows, foundSection } = collectCollegiateRows(document);
  if (!foundSection) throw new Error('Unrecognized collegiate hackathon feed sections');
  const leads = [];
  const missingStart = [];
  for (const row of rows) {
    const candidate = listingBase(row);
    if (!candidate) continue;
    if (candidate.rawStartPresent) {
      if (candidate.startsOn && inWindow(candidate.startsOn, window)) leads.push(makeLead(row, candidate, candidate.startsOn));
      continue;
    }
    missingStart.push({ row, candidate });
  }
  return { leads, missingStart, window };
}

function emptySchemaContext() {
  return { vocabulary: false, schemaPrefix: false, eventType: null, unknown: false };
}

function contextIri(value, context) {
  const iri = typeof value === 'string' ? value : value?.['@id'];
  if (typeof iri !== 'string') return null;
  if (/^https?:\/\//i.test(iri)) return iri;
  if (iri.startsWith('schema:')) return context.schemaPrefix ? `https://schema.org/${iri.slice(7)}` : null;
  if (!iri.includes(':') && context.vocabulary) return `https://schema.org/${iri}`;
  return null;
}

function schemaContext(value, inherited = emptySchemaContext()) {
  const context = { ...inherited };
  if (value === undefined) return context;
  if (typeof value === 'string') {
    if (schemaNamespace.test(value)) {
      context.vocabulary = true;
      context.schemaPrefix = true;
    } else {
      context.vocabulary = false;
      context.schemaPrefix = false;
      context.unknown = true;
    }
    return context;
  }
  if (Array.isArray(value)) return value.reduce((active, entry) => schemaContext(entry, active), context);
  if (!value || typeof value !== 'object') {
    context.unknown = true;
    return context;
  }
  if (Object.hasOwn(value, '@vocab')) context.vocabulary = schemaNamespace(value['@vocab'] ?? '');
  if (Object.hasOwn(value, 'schema')) context.schemaPrefix = schemaNamespace(contextIri(value.schema, context) ?? '');
  if (Object.hasOwn(value, 'Event')) context.eventType = contextIri(value.Event, context);
  return context;
}

function canonicalStartDateMapping(context) {
  if (typeof context === 'string') return schemaNamespace.test(context);
  if (Array.isArray(context)) return context.every(canonicalStartDateMapping);
  if (!context || typeof context !== 'object') return true;
  if (Object.hasOwn(context, '@vocab') && !schemaNamespace.test(context['@vocab'] ?? '')) return false;
  if (!Object.hasOwn(context, 'startDate')) return true;
  const definition = context.startDate;
  const iri = typeof definition === 'string' ? definition : definition?.['@id'];
  const schemaPrefix = schemaNamespace.test(context.schema ?? '') ||
    schemaNamespace.test(context.schema?.['@id'] ?? '');
  return iri === undefined || iri === 'https://schema.org/startDate' || iri === 'http://schema.org/startDate' ||
    (iri === 'schema:startDate' && schemaPrefix);
}

function isSchemaEventType(value, context) {
  const types = Array.isArray(value) ? value : [value];
  return types.some(type => {
    if (typeof type !== 'string') return false;
    const full = /^https?:\/\/schema\.org\/([A-Za-z]+)$/.exec(type);
    if (full) return schemaEventTypes.has(full[1]);
    if (type.startsWith('schema:')) {
      const prefixed = /^schema:([A-Za-z]+)$/.exec(type);
      return Boolean(prefixed && context.schemaPrefix && schemaEventTypes.has(prefixed[1]));
    }
    if (!schemaEventTypes.has(type) || context.unknown) return false;
    const expanded = context.eventType ?? (context.vocabulary ? `https://schema.org/${type}` : null);
    const schemaType = expanded && /^https?:\/\/schema\.org\/([A-Za-z]+)$/.exec(expanded);
    return Boolean(schemaType && schemaEventTypes.has(schemaType[1]));
  });
}

function schemaStarts(scripts) {
  const dates = [];
  let hasStart = false;
  let invalidStart = false;
  let visited = 0;
  const walk = (value, inheritedSchema = emptySchemaContext(), depth = 0) => {
    if (depth > maxTraversalDepth || value === null || typeof value !== 'object') return;
    if (++visited > 2000) throw new Error('Organizer JSON-LD traversal limit exceeded');
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, inheritedSchema, depth + 1);
      return;
    }
    const context = value['@context'];
    const schema = schemaContext(context, inheritedSchema);
    const isEvent = isSchemaEventType(value['@type'], schema);
    if (isEvent && Object.hasOwn(value, 'startDate') && canonicalStartDateMapping(context) && !schema.unknown) {
      hasStart = true;
      const values = Array.isArray(value.startDate) ? value.startDate : [value.startDate];
      if (!values.length) invalidStart = true;
      for (const dateValue of values) {
        const date = explicitUtcDate(dateValue);
        if (!date) invalidStart = true;
        else dates.push(date);
      }
    }
    for (const key of schemaContainers) {
      if (Object.hasOwn(value, key)) walk(value[key], schema, depth + 1);
    }
  };
  for (const script of scripts) {
    let parsed;
    try { parsed = JSON.parse(script); } catch { continue; }
    walk(parsed, false);
  }
  return { hasStart, invalidStart, dates };
}

function htmlTimeStarts({ timeElements, timeElementsTruncated }) {
  if (timeElementsTruncated) return [];
  const dates = [];
  for (const item of timeElements) {
    if (item.datetime) {
      const date = explicitUtcDate(item.datetime);
      if (date) dates.push(date);
      continue;
    }
    const text = item.text.trim();
    const date = dateSchema.safeParse(text).success ? text : null;
    if (date) dates.push(date);
  }
  return dates;
}

export function pageStartDate(markup, window) {
  const page = readEventPageMarkup(markup);
  const schema = schemaStarts(page.scripts);
  if (schema.hasStart) {
    if (schema.invalidStart || schema.dates.length !== 1 || !inWindow(schema.dates[0], window)) return null;
    return schema.dates[0];
  }
  const times = htmlTimeStarts(page);
  if (times.length !== 1 || !inWindow(times[0], window)) return null;
  return times[0];
}

async function mapLimit(values, limit, mapper) {
  const output = new Array(values.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= values.length) return;
      output[index] = await mapper(values[index], index);
    }
  }));
  return output;
}

export function makeCollegiateHackathonsSource({ fetchIndex = fetchText, fetchPage = fetchPublicHttpsText } = {}) {
  return {
    id: collegiateHackathonsSourceId,
    url: collegiateHackathonsCreditUrl,
    allowEmpty: true,
    async fetchLeads(now = new Date()) {
      if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new TypeError('Invalid collegiate feed refresh date');
      const today = now.toISOString().slice(0, 10);
      const { leads, missingStart, window } = parseCollegiateListings(await fetchIndex(collegiateHackathonsFeedUrl), today);
      const pageUrls = [];
      const pageCandidates = new Map();
      for (const item of missingStart) {
        const url = item.candidate.organizer;
        if (pageCandidates.has(url)) {
          pageCandidates.get(url).push(item);
        } else if (pageUrls.length < collegiateOrganizerPageLimit) {
          pageUrls.push(url);
          pageCandidates.set(url, [item]);
        }
      }
      const pageResults = await mapLimit(pageUrls, pageConcurrency, async url => {
        try {
          const markup = await fetchPage(url);
          return pageStartDate(markup, window);
        } catch {
          return null;
        }
      });
      const pageDates = new Map(pageUrls.map((url, index) => [url, pageResults[index]]));
      const pageLeads = [];
      for (const [url, items] of pageCandidates) {
        const startsOn = pageDates.get(url);
        if (!startsOn) continue;
        for (const item of items) pageLeads.push(makeLead(item.row, item.candidate, startsOn));
      }
      const deduped = new Map([...leads, ...pageLeads].map(lead => [lead.id, lead]));
      return { leads: [...deduped.values()] };
    },
  };
}

export const collegiateHackathonsSource = makeCollegiateHackathonsSource();
