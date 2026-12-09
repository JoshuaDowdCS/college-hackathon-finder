import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hackathonListingsCreditUrl,
  hackathonListingsFeedUrl,
  hackathonListingsSourceId,
  makeHackathonListingsSource,
  parseHackathonListings,
} from '../scripts/adapters/hackathon-listings.mjs';

const today = '2027-02-28';
const row = overrides => ({
  id: 'fixture-hackathon-1',
  title: 'Fixture College Hackathon',
  start_date: '2027-05-01',
  location: 'Example City, CA',
  format: 'in-person',
  url: 'https://organizer.example.org/hackathon',
  ...overrides,
});
const parse = rows => parseHackathonListings(JSON.stringify(rows), today);

test('Hackathon Tracker emits deduplicated unresolved U.S. in-person directory leads', () => {
  const result = parse([row(), row()]);
  assert.equal(result.leads.length, 1);
  assert.deepEqual(result.leads[0], {
    id: result.leads[0].id,
    title: 'Fixture College Hackathon',
    state: 'CA',
    notes: `Hackathon Tracker directory lead. Confirm event details with the organizer. Source: ${hackathonListingsCreditUrl}.`,
    details: { startsOn: '2027-05-01', organizerCandidate: 'https://organizer.example.org/hackathon' },
  });
  assert.match(result.leads[0].id, /^hackathon-listings-[a-f0-9]{24}$/);
  assert.deepEqual(result.leads[0].details, {
    startsOn: '2027-05-01', organizerCandidate: 'https://organizer.example.org/hackathon',
  });
});

test('Hackathon Tracker keeps only explicit in-person rows with a state code and public HTTPS organizer URL', () => {
  const blockedHosts = [
    'https://devpost.com/e/fixture',
    'https://lu.ma/fixture',
    'https://events.luma.com/fixture',
    'https://eventbrite.com/e/fixture',
    'https://www.eventbrite.co.uk/e/fixture',
    'https://www.eventbrite.ca/e/fixture',
    'https://events.mlh.io/events/fixture',
    'https://hackathons.hackclub.com/fixture',
    'https://devfolio.co/fixture',
    'https://unstop.com/fixture',
  ];
  const rows = [
    row({ format: 'online' }),
    row({ format: 'hybrid' }),
    row({ format: undefined, in_person: false }),
    row({ location: 'Example City, California' }),
    row({ location: 'Example City' }),
    row({ state: 'California', location: 'Example City' }),
    row({ url: 'http://organizer.example.org/hackathon' }),
    row({ url: 'https://user:pass@organizer.example.org/hackathon' }),
    ...blockedHosts.map(url => row({ url })),
  ];
  assert.deepEqual(parse(rows), { leads: [] });
});

test('Hackathon Tracker applies inclusive UTC rolling-window boundaries and validates ISO dates', () => {
  const result = parse([
    row({ id: 'from-boundary', start_date: '2026-02-28' }),
    row({ id: 'through-boundary', start_date: '2028-02-28' }),
    row({ id: 'before-window', start_date: '2026-02-27' }),
    row({ id: 'after-window', start_date: '2028-03-01' }),
    row({ id: 'invalid-date', start_date: '2027-02-30' }),
    row({ id: 'invalid-time', start_date: 'May 1, 2027' }),
  ]);
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2026-02-28', '2028-02-28']);
});

test('Hackathon Tracker converts explicit offset timestamps to their UTC start day', () => {
  const result = parse([
    row({ id: 'utc-lower', start_date: '2026-02-27T23:30:00-01:00' }),
    row({ id: 'utc-upper', start_date: '2028-02-28T23:30:00+01:00' }),
    row({ id: 'utc-outside', start_date: '2026-02-27T22:59:00-01:00' }),
  ]);
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2026-02-28', '2028-02-28']);
});

test('Hackathon Tracker rejects malformed or unrecognized documents and accepts a valid empty feed', () => {
  assert.throws(() => parseHackathonListings('{', today));
  assert.throws(() => parse([{ unrelated: true }]));
  assert.throws(() => parse([{ title: 'Unknown feed row' }]));
  assert.deepEqual(parse([]), { leads: [] });
  assert.throws(() => parseHackathonListings('[]', 'not-a-date'));
});

test('normal source requests only the canonical raw feed and credits the project repository', async () => {
  const requested = [];
  const source = makeHackathonListingsSource({
    async fetchSource(url) {
      requested.push(url);
      return JSON.stringify([row()]);
    },
  });
  const result = await source.fetchLeads(new Date('2027-02-28T23:59:59Z'));
  assert.deepEqual(requested, [hackathonListingsFeedUrl]);
  assert.equal(source.id, hackathonListingsSourceId);
  assert.equal(source.url, hackathonListingsCreditUrl);
  assert.equal(source.allowEmpty, true);
  assert.equal(result.leads.length, 1);
});
