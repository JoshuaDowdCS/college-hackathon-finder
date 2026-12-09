import { createHash } from 'node:crypto';
import { z } from 'zod';
import { publicUrl, states } from '../../src/model.mjs';
import { fetchText } from './fetch-text.mjs';

export const hackathonListingsFeedUrl = 'https://raw.githubusercontent.com/aprameyak/hackathons/main/listings.json';
export const hackathonListingsCreditUrl = 'https://github.com/aprameyak/hackathons';
export const hackathonListingsSourceId = 'hackathon-listings';

const rowsSchema = z.array(z.unknown()).max(5000);
const isoDate = z.iso.date();
const isoTimestamp = z.iso.datetime({ offset: true });
const statePattern = new RegExp(`(?:^|[,\\s])(${states.join('|')})(?:\\s+\\d{5}(?:-\\d{4})?)?(?:,\\s*(?:US|USA|United States))?\\s*$`, 'i');
const inPersonValues = new Set(['in person', 'in-person', 'in_person', 'inperson', 'on site', 'on-site', 'onsite', 'physical']);
const excludedHosts = [
  'devpost.com', 'lu.ma', 'luma.com', 'eventbrite.com', 'eventbrite.co.uk',
  'mlh.io', 'mlh.com', 'hackclub.com', 'devfolio.co', 'unstop.com',
];
const titleKeys = ['title', 'name', 'event_name', 'eventName'];
const startKeys = ['startDate', 'start_date', 'startsOn', 'starts_on', 'start', 'date'];
const organizerKeys = ['url', 'website', 'website_url', 'event_url', 'eventUrl', 'link', 'organizer_url', 'organizerUrl'];
const locationKeys = ['location', 'locations', 'venue', 'city', 'state', 'state_code', 'stateCode'];
const formatKeys = ['format', 'mode', 'event_format', 'eventFormat', 'attendance', 'type'];

function textValue(value, max = 200) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
}

function firstText(row, keys, max) {
  for (const key of keys) {
    const value = textValue(row[key], max);
    if (value) return value;
  }
  return null;
}

function utcDate(value) {
  if (typeof value !== 'string') return null;
  if (isoDate.safeParse(value).success) return value;
  if (!isoTimestamp.safeParse(value).success) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

function coverageWindow(today) {
  if (!isoDate.safeParse(today).success) throw new TypeError('Hackathon Tracker date must be an ISO UTC day');
  const base = new Date(`${today}T00:00:00Z`);
  const shiftYear = amount => {
    const year = base.getUTCFullYear() + amount;
    const month = base.getUTCMonth();
    const day = Math.min(base.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
    return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
  };
  return { from: shiftYear(-1), through: shiftYear(1) };
}

function organizerUrl(row) {
  const value = firstText(row, organizerKeys, 2048);
  const parsed = publicUrl.safeParse(value);
  if (!parsed.success) return null;
  const hostname = new URL(parsed.data).hostname.toLowerCase();
  if (excludedHosts.some(host => hostname === host || hostname.endsWith(`.${host}`)) ||
      /(?:^|\.)eventbrite\.[a-z.]+$/i.test(hostname) || /(?:^|\.)hackclub\.[a-z.]+$/i.test(hostname)) return null;
  return parsed.data;
}

function stateFromRow(row) {
  for (const key of ['state', 'state_code', 'stateCode']) {
    const value = textValue(row[key], 40)?.toUpperCase();
    if (value && states.includes(value)) return value;
  }
  const values = [];
  const addLocation = value => {
    if (typeof value === 'string') values.push(value);
    else if (Array.isArray(value)) value.forEach(addLocation);
    else if (value && typeof value === 'object') {
      for (const key of ['state', 'state_code', 'stateCode', 'region']) {
        const state = textValue(value[key], 40)?.toUpperCase();
        if (state && states.includes(state)) values.push(state);
      }
      for (const key of ['name', 'address', 'city', 'location']) addLocation(value[key]);
    }
  };
  for (const key of locationKeys) addLocation(row[key]);
  const matches = new Set();
  for (const value of values) {
    const direct = value.trim().toUpperCase();
    if (states.includes(direct)) matches.add(direct);
    const match = statePattern.exec(value);
    if (match) matches.add(match[1].toUpperCase());
  }
  return matches.size === 1 ? [...matches][0] : null;
}

function isInPerson(row) {
  for (const key of ['in_person', 'inPerson', 'is_in_person', 'isInPerson']) {
    if (row[key] === true) return true;
    if (row[key] === false) return false;
  }
  for (const key of formatKeys) {
    const value = textValue(row[key], 80)?.toLowerCase().replace(/[_-]+/g, ' ');
    if (value && inPersonValues.has(value)) return true;
  }
  return false;
}

function stableId(row, title, startsOn, state, url) {
  const explicit = firstText(row, ['id', 'event_id', 'eventId', 'slug'], 200);
  const identity = JSON.stringify([explicit, title, startsOn, state, url]);
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  return `${hackathonListingsSourceId}-${digest}`;
}

export function parseHackathonListings(markup, today) {
  const window = coverageWindow(today);
  const rows = rowsSchema.parse(JSON.parse(markup));
  const leads = new Map();
  let recognized = rows.length === 0;

  for (const value of rows) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const row = value;
    const hasTitleField = titleKeys.some(key => key in row);
    const hasListingMetadata = [...startKeys, ...organizerKeys, ...locationKeys, ...formatKeys].some(key => key in row);
    if (hasTitleField && hasListingMetadata) recognized = true;
    const title = firstText(row, titleKeys, 160);
    const startValue = firstText(row, startKeys, 80);
    const startsOn = utcDate(startValue);
    const state = stateFromRow(row);
    const sourceUrl = organizerUrl(row);
    if (!title || !startsOn || startsOn < window.from || startsOn > window.through || !state || !sourceUrl || !isInPerson(row)) continue;

    const id = stableId(row, title, startsOn, state, sourceUrl);
    leads.set(id, {
      id,
      title,
      state,
      notes: `Hackathon Tracker directory lead. Confirm event details with the organizer. Source: ${hackathonListingsCreditUrl}.`,
      details: { startsOn, organizerCandidate: sourceUrl },
    });
  }

  if (!recognized) throw new Error('Unrecognized Hackathon Tracker listings format');
  return { leads: [...leads.values()] };
}

export function makeHackathonListingsSource({ fetchSource = fetchText } = {}) {
  return {
    id: hackathonListingsSourceId,
    url: hackathonListingsCreditUrl,
    allowEmpty: true,
    async fetchLeads(now = new Date()) {
      if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new TypeError('Invalid Hackathon Tracker refresh date');
      return parseHackathonListings(await fetchSource(hackathonListingsFeedUrl), now.toISOString().slice(0, 10));
    },
  };
}

export const hackathonListingsSource = makeHackathonListingsSource();
