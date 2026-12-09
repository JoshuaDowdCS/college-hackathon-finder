import { z } from 'zod';
import { publicUrl, states } from '../../src/model.mjs';
import { fetchPublicHttpsResponse, fetchText } from './fetch-text.mjs';

export const hackClubSourceId = 'hackclub-hackathons';
export const hackClubSourceUrl = 'https://hackathons.hackclub.com/';
export const hackClubApiUrl = 'https://hackathons.hackclub.com/api/events/all/';

const maxEvents = 10_000;
export const hackClubHttpOrganizerCheckLimit = 8;
const httpOrganizerConcurrency = 4;
const organizerProbeTimeoutMs = 3000;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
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

function eligibleEvents(markup, today) {
  const window = coverageWindow(today);
  const events = feedSchema.parse(JSON.parse(markup));
  const eligible = [];
  let recognized = events.length === 0;
  for (const raw of events) {
    const parsed = eventSchema.safeParse(raw);
    if (!parsed.success) continue;
    recognized = true;
    const event = parsed.data;
    if (event.hack_club_event === true || event.countryCode !== 'US' ||
        (!states.includes(event.state) && !states.includes(event.state.toUpperCase())) ||
        !(event.virtual === false || event.hybrid === true)) continue;
    const startsOn = new Date(event.start).toISOString().slice(0, 10);
    if (startsOn < window.from || startsOn > window.through) continue;
    const endsOn = event.end ? new Date(event.end).toISOString().slice(0, 10) : null;
    if (endsOn && endsOn < startsOn) continue;
    eligible.push({ event, startsOn, endsOn });
  }
  if (!recognized) throw new Error('Unrecognized Hack Club Hackathons feed format');
  return eligible;
}

function leadsFromEvents(eligible, organizerUrls = new Map()) {
  const leads = new Map();
  for (const { event, startsOn, endsOn } of eligible) {
    const directUrl = publicUrl.safeParse(event.website);
    const organizerUrl = directUrl.success ? directUrl.data : organizerUrls.get(event.website);
    const organizer = publicUrl.safeParse(organizerUrl);
    if (!organizer.success) continue;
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
  return [...leads.values()];
}

export function parseHackClubHackathons(markup, today) {
  return leadsFromEvents(eligibleEvents(markup, today));
}

function upgradeHttpOrganizer(input) {
  if (typeof input !== 'string') return null;
  let url;
  try { url = new URL(input); } catch { return null; }
  if (url.protocol !== 'http:' || url.port || url.username || url.password) return null;
  url.protocol = 'https:';
  return publicUrl.safeParse(url.href).data ?? null;
}

async function resolveHttpOrganizer(input, probeOrganizer) {
  const upgraded = upgradeHttpOrganizer(input);
  if (!upgraded) return null;
  let response;
  try { response = await probeOrganizer(upgraded, { timeoutMs: organizerProbeTimeoutMs }); }
  catch { return null; }
  if (response.statusCode >= 200 && response.statusCode < 300) return upgraded;
  if (!redirectStatuses.has(response.statusCode) || typeof response.location !== 'string' || !response.location.trim()) return null;

  let target;
  try { target = new URL(response.location.trim(), upgraded); } catch { return null; }
  if (target.protocol !== 'https:' || target.hostname.toLowerCase() !== new URL(upgraded).hostname.toLowerCase() ||
      target.port || target.username || target.password) return null;
  const safeTarget = publicUrl.safeParse(target.href);
  if (!safeTarget.success) return null;
  try { response = await probeOrganizer(safeTarget.data, { timeoutMs: organizerProbeTimeoutMs }); }
  catch { return null; }
  return response.statusCode >= 200 && response.statusCode < 300 ? safeTarget.data : null;
}

export function makeHackClubHackathonsSource({ fetchSource = fetchText, probeOrganizer = fetchPublicHttpsResponse } = {}) {
  return {
    id: hackClubSourceId,
    url: hackClubSourceUrl,
    allowEmpty: true,
    async fetchLeads(now = new Date()) {
      const today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(now);
      const markup = await fetchSource(hackClubApiUrl);
      const eligible = eligibleEvents(markup, today);
      const httpUrls = [...new Set(eligible.map(({ event }) => event.website)
        .filter(website => typeof website === 'string' && website.trim().toLowerCase().startsWith('http:')))]
        .map(website => [website, upgradeHttpOrganizer(website)])
        .filter(([, upgraded]) => upgraded);
      const start = httpUrls.length ? Math.floor(now.getTime() / 86_400_000) % httpUrls.length : 0;
      const checkCount = Math.min(httpUrls.length, hackClubHttpOrganizerCheckLimit);
      const scheduledHttpUrls = Array.from({ length: checkCount }, (_, offset) => httpUrls[(start + offset) % httpUrls.length]);
      const organizerUrls = new Map();
      for (let offset = 0; offset < scheduledHttpUrls.length; offset += httpOrganizerConcurrency) {
        await Promise.all(scheduledHttpUrls.slice(offset, offset + httpOrganizerConcurrency).map(async ([original]) => {
          const resolved = await resolveHttpOrganizer(original, probeOrganizer);
          if (resolved) organizerUrls.set(original, resolved);
        }));
      }
      return leadsFromEvents(eligible, organizerUrls);
    },
  };
}

export const hackClubHackathonsSource = makeHackClubHackathonsSource();
