import { z } from 'zod';
import { publicUrl, states } from '../../src/model.mjs';
import { fetchText } from './fetch-text.mjs';

export const hackClubSourceId = 'hackclub-hackathons';
export const hackClubSourceUrl = 'https://hackathons.hackclub.com/';
export const hackClubApiUrl = 'https://hackathons.hackclub.com/api/events/all/';

const maxEvents = 10_000;
const timestamp = z.iso.datetime({ offset: true });
const feedSchema = z.array(z.unknown()).max(maxEvents);
const eventSchema = z.object({
  id: z.string().trim().regex(/^[a-z0-9]{1,100}$/i),
  name: z.string().trim().min(1).max(160),
  website: z.unknown(),
  start: timestamp,
  end: timestamp.nullish(),
  state: z.string().trim().max(2),
  countryCode: z.string().trim().max(2),
  virtual: z.boolean().optional(),
  hybrid: z.boolean().optional(),
  hack_club_event: z.boolean().optional(),
}).passthrough();

function coverageWindow(today) {
  const date = new Date(`${today}T00:00:00Z`);
  if (Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== today) {
    throw new TypeError('Hack Club date must be a valid UTC calendar day');
  }
  const shiftYear = amount => {
    const year = date.getUTCFullYear() + amount;
    const month = date.getUTCMonth();
    const day = Math.min(date.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
    return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
  };
  return { from: shiftYear(-1), through: shiftYear(1) };
}

export function parseHackClubHackathons(markup, today) {
  const window = coverageWindow(today);
  const events = feedSchema.parse(JSON.parse(markup));
  const leads = new Map();
  let recognized = events.length === 0;
  for (const raw of events) {
    const parsed = eventSchema.safeParse(raw);
    if (!parsed.success) continue;
    recognized = true;
    const event = parsed.data;
    if (event.hack_club_event === true || event.countryCode !== 'US' ||
        (!states.includes(event.state) && !states.includes(event.state.toUpperCase())) ||
        !(event.virtual === false || event.hybrid === true)) continue;
    const organizer = publicUrl.safeParse(event.website);
    if (!organizer.success) continue;

    const startsOn = new Date(event.start).toISOString().slice(0, 10);
    if (startsOn < window.from || startsOn > window.through) continue;
    const endsOn = event.end ? new Date(event.end).toISOString().slice(0, 10) : null;
    if (endsOn && endsOn < startsOn) continue;

    const id = `${hackClubSourceId}-${event.id.toLowerCase()}`;
    leads.set(id, {
      id,
      title: event.name,
      state: event.state.toUpperCase(),
      sourceUrl: hackClubSourceUrl,
      notes: 'Hack Club Hackathons directory lead. Confirm format, dates, eligibility, and registration with the organizer. Source: https://hackathons.hackclub.com.',
      details: {
        startsOn,
        ...(endsOn ? { endsOn } : {}),
        ...(typeof event.city === 'string' && event.city.trim() ? { location: event.city.trim().slice(0, 200) } : {}),
        organizerCandidate: organizer.data,
      },
    });
  }
  if (!recognized) throw new Error('Unrecognized Hack Club Hackathons feed format');
  return [...leads.values()];
}

export function makeHackClubHackathonsSource({ fetchSource = fetchText } = {}) {
  return {
    id: hackClubSourceId,
    url: hackClubSourceUrl,
    allowEmpty: true,
    async fetchLeads(now = new Date()) {
      const today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(now);
      return parseHackClubHackathons(await fetchSource(hackClubApiUrl), today);
    },
  };
}

export const hackClubHackathonsSource = makeHackClubHackathonsSource();
