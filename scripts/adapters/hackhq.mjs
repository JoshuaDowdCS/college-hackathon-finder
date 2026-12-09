import { z } from 'zod';
import { publicUrl, states } from '../../src/model.mjs';
import { fetchText } from './fetch-text.mjs';

const url = 'https://raw.githubusercontent.com/Hack-HQ/hackhq/main/.github/scripts/listings.json';
const stateSuffix = new RegExp(`,\\s*(${states.join('|')})$`);
const feed = z.array(z.unknown()).min(1).max(3000);
const identity = z.object({
  id: z.uuid(),
  source: z.string(),
  state: z.string().optional(),
  is_visible: z.boolean(),
});
const listing = identity.extend({
  title: z.string().trim().min(1).max(160),
  url: publicUrl,
  locations: z.array(z.string().trim().max(200)).max(20),
  active: z.boolean(),
  startDate: z.iso.date().nullish(),
  endDate: z.iso.date().nullish(),
});

function coverageWindow(today) {
  const date = new Date(`${today}T00:00:00Z`);
  if (Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== today) {
    throw new TypeError('HackHQ date must be a valid UTC calendar day');
  }
  const shiftYear = amount => {
    const year = date.getUTCFullYear() + amount;
    const month = date.getUTCMonth();
    const day = Math.min(date.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
    const shifted = new Date(Date.UTC(year, month, day));
    return shifted.toISOString().slice(0, 10);
  };
  return { from: shiftYear(-1), through: shiftYear(1) };
}

export function parseHackHq(markup, today) {
  const window = coverageWindow(today);
  const rows = feed.parse(JSON.parse(markup));
  const leads = new Map();
  const withdrawnIds = new Set();
  let recognized = false;
  for (const row of rows) {
    const { data: key } = identity.safeParse(row);
    if (!key) continue;
    if (key.source.trim().toLowerCase() === 'devpost') {
      recognized ||= listing.safeParse(row).success;
      continue;
    }
    const id = `hackhq-${key.id.toLowerCase()}`;
    if (!key.is_visible || ['canceled', 'cancelled', 'postponed'].includes(key.state?.trim().toLowerCase())) {
      recognized = true;
      withdrawnIds.add(id);
      continue;
    }
    const { data } = listing.safeParse(row);
    if (!data) continue;
    recognized = true;
    const { startDate, endDate } = data;
    if (!startDate || startDate < window.from || startDate > window.through ||
        (endDate && endDate < startDate)) continue;
    const location = data.locations.find(value => stateSuffix.test(value));
    if (!location) continue;

    leads.set(id, {
      id,
      title: data.title,
      state: stateSuffix.exec(location)[1],
      notes: 'HackHQ directory lead. Check campus affiliation, dates and eligibility with the organizer.',
      details: { startsOn: startDate, endsOn: endDate ?? null, location, organizerCandidate: data.url },
    });
  }
  if (!recognized) throw new Error('Unrecognized HackHQ listing format');
  return { leads: [...leads.values()].filter(lead => !withdrawnIds.has(lead.id)), withdrawnIds: [...withdrawnIds] };
}

const pacificDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});

export const hackHqSource = {
  id: 'hackhq',
  url,
  allowEmpty: true,
  async fetchLeads() {
    return parseHackHq(await fetchText(url), pacificDate.format(new Date()));
  },
};
