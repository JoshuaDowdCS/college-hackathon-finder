import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collegiateHackathonsCreditUrl,
  collegiateHackathonsFeedUrl,
  collegiateHackathonsSourceId,
  collegiateOrganizerPageLimit,
  makeCollegiateHackathonsSource,
  pageStartDate,
  parseCollegiateListings,
} from '../scripts/adapters/collegiate-hackathons.mjs';

const today = '2027-02-28';
const window = { from: '2026-02-28', through: '2028-02-28' };
const item = overrides => ({
  id: 'college-fixture-1',
  title: 'Fixture Collegiate Hackathon',
  official: true,
  location: 'Example City, CA',
  url: 'https://organizer.example.org/events/fixture',
  start_date: '2027-06-01',
  ...overrides,
});
const document = rows => ({ sections: { collegiate: { events: rows } } });
const parse = rows => parseCollegiateListings(JSON.stringify(document(rows)), today);
const schemaPage = value => `<html><head><script type="application/ld+json">${JSON.stringify(value)}</script></head><body><time datetime="2027-06-02"></time></body></html>`;

test('collegiate section emits dated official rows as unresolved directory leads', () => {
  const result = parse([item()]);
  assert.deepEqual(result.leads, [{
    id: result.leads[0].id,
    title: 'Fixture Collegiate Hackathon',
    state: 'CA',
    notes: `Collegiate hackathon directory lead. Confirm dates and eligibility with the organizer. Source: ${collegiateHackathonsCreditUrl}.`,
    details: { startsOn: '2027-06-01', organizerCandidate: 'https://organizer.example.org/events/fixture' },
  }]);
  assert.match(result.leads[0].id, /^collegiate-hackathons-[a-f0-9]{24}$/);
  assert.deepEqual(result.missingStart, []);
});

test('only collegiate sections and rows marked official are eligible', () => {
  const rows = [
    item({ official: false }),
    item({ section: 'company' }),
    item({ category: 'competition' }),
    item({ category: 'non-collegiate', collegiate: true }),
  ];
  const payload = {
    collegiate: [rows[0]],
    companies: [rows[1]],
    competitions: [rows[2]],
    'non-collegiate': [item({ id: 'non-collegiate' })],
  };
  assert.deepEqual(parseCollegiateListings(JSON.stringify(payload), today), { leads: [], missingStart: [], window });
  assert.throws(() => parseCollegiateListings(JSON.stringify({ events: [item()] }), today), /Unrecognized/);
  assert.throws(() => parseCollegiateListings('{', today));
  assert.deepEqual(parseCollegiateListings(JSON.stringify({ collegiate: [] }), today), { leads: [], missingStart: [], window });
});

test('direct dates use inclusive UTC rolling-window boundaries and never use pattern dates', () => {
  const result = parse([
    item({ id: 'lower', start_date: '2026-02-28' }),
    item({ id: 'upper', start_date: '2028-02-28' }),
    item({ id: 'before', start_date: '2026-02-27' }),
    item({ id: 'after', start_date: '2028-03-01' }),
    item({ id: 'pattern', start_date: '2027-06-01', date_type: 'pattern' }),
    item({ id: 'bad-pattern', start_date: 'pattern' }),
  ]);
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2026-02-28', '2028-02-28']);
  assert.deepEqual(result.missingStart, []);
});


test('provider and GitHub organizer links are excluded from collegiate listings', () => {
  const urls = [
    'https://devpost.com/software/fixture',
    'https://lu.ma/fixture',
    'https://events.luma.com/fixture',
    'https://eventbrite.com/e/fixture',
    'https://events.mlh.io/events/fixture',
    'https://mlh.com/events/fixture',
    'https://hackclub.com/events/fixture',
    'https://devfolio.co/projects/fixture',
    'https://unstop.com/hackathons/fixture',
    'https://github.com/org/fixture',
    'https://fixture.github.io/',
  ];
  assert.deepEqual(parse(urls.map((url, index) => item({ id: `blocked-${index}`, url }))).leads, []);
});

test('direct timestamps are interpreted as UTC start dates', () => {
  const result = parse([
    item({ id: 'utc-lower', start_date: '2026-02-27T23:30:00-01:00' }),
    item({ id: 'utc-outside', start_date: '2026-02-27T22:59:00-01:00' }),
  ]);
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2026-02-28']);
});

test('missing dates queue only official, state-coded rows with safe organizer URLs', () => {
  const result = parse([
    item({ start_date: null }),
    item({ id: 'no-state', start_date: null, location: 'Example City, California' }),
    item({ id: 'not-https', start_date: null, url: 'http://organizer.example.org/events/fixture' }),
    item({ id: 'github', start_date: null, url: 'https://github.com/example/event' }),
    item({ id: 'devpost', start_date: null, url: 'https://devpost.com/software/example' }),
    item({ id: 'online', start_date: null, location: 'Online' }),
    item({ id: 'not-official', official: 'true', start_date: null }),
  ]);
  assert.equal(result.missingStart.length, 1);
  assert.equal(result.missingStart[0].candidate.title, 'Fixture Collegiate Hackathon');
});

test('one explicit Schema.org start qualifies when a row has no start', () => {
  assert.equal(pageStartDate(schemaPage({
    '@context': 'https://schema.org', '@type': 'Event', startDate: '2027-06-03',
  }), window), '2027-06-03');
});

test('Schema.org start takes precedence over HTML time and ambiguous starts are rejected', () => {
  assert.equal(pageStartDate(schemaPage({
    '@context': 'https://schema.org', '@type': 'Event', startDate: '2026-02-01',
  }), window), null);
  const twoEvents = `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org', '@graph': [
      { '@type': 'Event', startDate: '2027-06-01' },
      { '@type': 'Event', startDate: '2027-06-02' },
    ],
  })}</script><time datetime="2027-06-03"></time>`;
  assert.equal(pageStartDate(twoEvents, window), null);
  const repeatedDate = `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org', '@graph': [
      { '@type': 'Event', startDate: '2027-06-01' },
      { '@type': 'Event', startDate: '2027-06-01' },
    ],
  })}</script>`;
  assert.equal(pageStartDate(repeatedDate, window), null);
});

test('Schema.org object vocabularies and prefixes qualify only canonical event dates', () => {
  const vocabContext = `<script type="application/ld+json">${JSON.stringify({
    '@context': { '@vocab': 'https://schema.org/' }, '@type': 'Event', startDate: '2027-06-03',
  })}</script>`;
  assert.equal(pageStartDate(vocabContext, window), '2027-06-03');
  const prefixContext = `<script type="application/ld+json">${JSON.stringify({
    '@context': { schema: 'https://schema.org/', startDate: 'schema:startDate' },
    '@type': 'schema:Event', startDate: '2027-06-03',
  })}</script>`;
  assert.equal(pageStartDate(prefixContext, window), '2027-06-03');
});

test('inherited startDate overrides are rejected in child graph events', () => {
  const markup = `<script type="application/ld+json">${JSON.stringify({
    '@context': ['https://schema.org', { startDate: 'https://attacker.example/start' }],
    '@graph': [{ '@type': 'Event', startDate: '2027-06-03' }],
  })}</script>`;
  assert.equal(pageStartDate(markup, window), null);
});

test('Schema.org aliases overridden by custom or unknown contexts cannot qualify dates', () => {
  const customType = `<script type="application/ld+json">${JSON.stringify({
    '@context': ['https://schema.org', { Event: 'https://attacker.example/NotAnEvent' }],
    '@type': 'Event', startDate: '2027-06-03',
  })}</script>`;
  assert.equal(pageStartDate(customType, window), null);
  const customVocab = `<script type="application/ld+json">${JSON.stringify({
    '@context': ['https://schema.org', 'https://attacker.example/context'],
    '@type': 'Event', startDate: '2027-06-03',
  })}</script>`;
  assert.equal(pageStartDate(customVocab, window), null);
  const explicitSchemaType = `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org', '@type': 'https://schema.org/Event', startDate: '2027-06-03',
  })}</script>`;
  assert.equal(pageStartDate(explicitSchemaType, window), '2027-06-03');
});

test('one HTML time element is used only when Schema.org has no start', () => {
  assert.equal(pageStartDate('<html><body><time datetime="2027-07-04"></time></body></html>', window), '2027-07-04');
  assert.equal(pageStartDate(`<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Event', name: 'Undated' })}</script><time datetime="2027-07-04"></time>`, window), '2027-07-04');
  assert.equal(pageStartDate('<html><body><time datetime="2027-07-04"></time><time datetime="2027-07-05"></time></body></html>', window), null);
  assert.equal(pageStartDate('<html><body><time datetime="2026-01-01"></time></body></html>', window), null);
});

test('normal source uses only public HTTPS organizer pages and never exceeds 24 page requests', async () => {
  const rows = Array.from({ length: 30 }, (_, index) => item({ id: `missing-${index}`, start_date: null, url: `https://organizer${index}.example.org/event` }));
  rows.push(item({ id: 'private', start_date: null, url: 'https://127.0.0.1/private' }));
  const requests = [];
  const source = makeCollegiateHackathonsSource({
    async fetchIndex(url) {
      assert.equal(url, collegiateHackathonsFeedUrl);
      return JSON.stringify(document(rows));
    },
    async fetchPage(url) {
      requests.push(url);
      return `<time datetime="2027-08-01"></time>`;
    },
  });
  const result = await source.fetchLeads(new Date(`${today}T20:00:00Z`));
  assert.equal(requests.length, collegiateOrganizerPageLimit);
  assert.equal(new Set(requests).size, requests.length);
  assert.equal(result.leads.length, collegiateOrganizerPageLimit);
  assert.equal(source.id, collegiateHackathonsSourceId);
  assert.equal(source.url, collegiateHackathonsCreditUrl);
  assert.equal(source.allowEmpty, true);
});

test('normal source reuses a fetched organizer page for duplicate rows', async () => {
  let requests = 0;
  const rows = document([
    item({ id: 'one', start_date: null }),
    item({ id: 'two', start_date: null }),
  ]);
  const source = makeCollegiateHackathonsSource({
    async fetchIndex() { return JSON.stringify(rows); },
    async fetchPage() { requests += 1; return '<time datetime="2027-06-12"></time>'; },
  });
  const result = await source.fetchLeads(new Date(`${today}T00:00:00Z`));
  assert.equal(requests, 1);
  assert.equal(result.leads.length, 2);
});
