import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hackClubApiUrl,
  hackClubSourceId,
  hackClubSourceUrl,
  makeHackClubHackathonsSource,
  parseHackClubHackathons,
} from '../scripts/adapters/hackclub-hackathons.mjs';

const today = '2027-01-01';
const event = {
  id: 'recFixture123456',
  name: 'Fixture Campus Hackathon',
  website: 'https://fixture-hackathon.org/',
  start: '2027-03-01T09:00:00.000Z',
  end: '2027-03-02T17:00:00.000Z',
  city: 'Fixture City',
  state: 'CA',
  countryCode: 'US',
  virtual: false,
  hybrid: false,
};
const parse = rows => parseHackClubHackathons(JSON.stringify(rows), today);

test('Hack Club keeps qualifying in-person U.S. events as unresolved directory leads with attribution', () => {
  const [lead] = parse([event]);
  assert.deepEqual(lead, {
    id: `${hackClubSourceId}-recfixture123456`,
    title: event.name,
    state: 'CA',
    sourceUrl: hackClubSourceUrl,
    notes: 'Hack Club Hackathons directory lead. Confirm format, dates, eligibility, and registration with the organizer. Source: https://hackathons.hackclub.com.',
    details: {
      startsOn: '2027-03-01',
      endsOn: '2027-03-02',
      location: 'Fixture City',
      organizerCandidate: event.website,
    },
  });
});

test('Hack Club keeps hybrid events and filters virtual, non-U.S., unknown-state, flagged, and insecure rows', () => {
  const result = parse([
    { ...event, id: 'hybridevent', virtual: true, hybrid: true },
    { ...event, id: 'virtualevent', virtual: true, hybrid: false },
    { ...event, id: 'nonus', countryCode: 'CA' },
    { ...event, id: 'unknownstate', state: 'XX' },
    { ...event, id: 'clubevent', hack_club_event: true },
    { ...event, id: 'httporganizer', website: 'http://fixture-hackathon.org/' },
    { ...event, id: 'privateorganizer', website: 'https://localhost/' },
  ]);
  assert.deepEqual(result.map(lead => lead.id), [
    `${hackClubSourceId}-hybridevent`,
  ]);
});

test('Hack Club uses the inclusive UTC rolling coverage window and clamps leap-day bounds', () => {
  const rows = [
    { ...event, id: 'lower', start: '2026-01-01T00:00:00.000Z' },
    { ...event, id: 'upper', start: '2028-01-01T23:59:59.999Z', end: null },
    { ...event, id: 'before', start: '2025-12-31T23:59:59.999Z' },
    { ...event, id: 'after', start: '2028-01-02T00:00:00.000Z' },
  ];
  assert.deepEqual(parse(rows).map(lead => lead.id), [
    `${hackClubSourceId}-lower`, `${hackClubSourceId}-upper`,
  ]);

  const leapDayRows = [
    { ...event, id: 'leaplower', start: '2023-02-28T00:00:00.000Z' },
    { ...event, id: 'leapupper', start: '2025-02-28T23:59:59.999Z', end: null },
    { ...event, id: 'leapbefore', start: '2023-02-27T23:59:59.999Z' },
    { ...event, id: 'leapafter', start: '2025-03-01T00:00:00.000Z' },
  ];
  assert.deepEqual(parseHackClubHackathons(JSON.stringify(leapDayRows), '2024-02-29').map(lead => lead.id), [
    `${hackClubSourceId}-leaplower`, `${hackClubSourceId}-leapupper`,
  ]);
});

test('Hack Club rejects missing, malformed, date-only, and malformed feed documents', () => {
  assert.deepEqual(parse([]), []);
  assert.deepEqual(parse([
    { ...event, id: 'virtualevent', virtual: true, hybrid: false },
    { ...event, id: '', name: '' },
  ]), []);
  assert.throws(() => parse([{ unrelated: true }]), /Unrecognized/);
  assert.throws(() => parseHackClubHackathons('{not json', today));
  assert.throws(() => parseHackClubHackathons(JSON.stringify({ events: [event] }), today));
  assert.throws(() => parseHackClubHackathons('[]', '2027-02-30'));
});

test('Hack Club source requests the canonical endpoint and refuses redirects', async () => {
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options) => {
    seen.push({ url, redirect: options.redirect });
    return new Response(null, { status: 302, headers: { location: 'https://hackathons.hackclub.com/api/events/all/' } });
  };
  const source = makeHackClubHackathonsSource();
  assert.equal(source.id, hackClubSourceId);
  assert.equal(source.url, hackClubSourceUrl);
  try {
    await assert.rejects(source.fetchLeads(new Date('2027-01-01T12:00:00Z')), /HTTP 302/);
    assert.deepEqual(seen, [{ url: hackClubApiUrl, redirect: 'error' }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Hack Club source reads only the injected canonical feed and returns parsed leads', async () => {
  const source = makeHackClubHackathonsSource({
    fetchSource: async url => {
      assert.equal(url, hackClubApiUrl);
      return JSON.stringify([event]);
    },
  });
  assert.deepEqual((await source.fetchLeads(new Date('2027-01-01T12:00:00Z'))).map(lead => lead.title), [event.name]);
});
