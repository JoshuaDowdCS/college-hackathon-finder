import assert from 'node:assert/strict';
import test from 'node:test';
import { campusInvolveBatchSize, campusLocalistOrigins, countCampusInvolveCandidates, listCampusInvolveCandidates, selectCampusCalendarRetries, selectCampusInvolveCandidates } from '../scripts/campus-involve-candidates.mjs';

function campus(id, overrides = {}) {
  return { id, name: `College ${id}`, state: 'CA', institution_type: 'two-year', homepage: `https://college${id}.edu/`, ...overrides };
}

test('campus discovery processes a bounded 100-campus cohort per refresh', () => {
  assert.equal(campusInvolveBatchSize, 100);
});

test('Involve candidates use unique .edu hosts and interleave IPEDS levels stably', () => {
  const rows = [
    campus('100001', { institution_type: 'four-year' }),
    campus('100002'),
    campus('100003', { homepage: 'https://shared.edu/branch' }),
    campus('100004', { homepage: 'https://shared.edu/' }),
    campus('100005', { state: 'TX' }),
    campus('100006', { homepage: 'https://college100006.com/' }),
  ];
  assert.equal(countCampusInvolveCandidates(rows), 2);
  assert.deepEqual(selectCampusInvolveCandidates(rows, { limit: 2 }).map(row => row.campusId), ['100001', '100002']);
  assert.deepEqual(selectCampusInvolveCandidates(rows, { offset: 1, limit: 1 }).map(row => row.campusId), ['100002']);
});

test('a 100-campus cohort samples both IPEDS levels without exhausting either level first', () => {
  const rows = [
    ...Array.from({ length: 150 }, (_, index) => campus(String(100000 + index), { institution_type: 'two-year' })),
    ...Array.from({ length: 150 }, (_, index) => campus(String(200000 + index), { institution_type: 'four-year' })),
  ];
  const first = listCampusInvolveCandidates(rows).slice(0, campusInvolveBatchSize);
  assert.equal(first.length, 100);
  assert.equal(first.filter(row => row.institutionType === 'two-year').length, 50);
  assert.equal(first.filter(row => row.institutionType === 'four-year').length, 50);
  assert.deepEqual(first, listCampusInvolveCandidates(rows.slice().reverse()).slice(0, campusInvolveBatchSize));
});

test('IPEDS coordinates resolve multi-time-zone states and invalid coordinates stay excluded', () => {
  const rows = [
    campus('100010', { state: 'TX', latitude: 31.8, longitude: -106.5 }),
    campus('100011', { state: 'TN', latitude: 36.1, longitude: -86.7 }),
    campus('100012', { state: 'ID', latitude: null, longitude: null }),
    campus('100013', { state: 'TX', latitude: 120, longitude: -106.5 }),
  ];
  const candidates = selectCampusInvolveCandidates(rows, { limit: 10 });
  assert.deepEqual(candidates.map(row => [row.campusId, row.timeZone]), [
    ['100010', 'America/Denver'], ['100011', 'America/Chicago'],
  ]);
});

test('Involve candidate scan rejects unsafe windows', () => {
  assert.throws(() => selectCampusInvolveCandidates([], { offset: -1 }), /window/);
  assert.throws(() => selectCampusInvolveCandidates([], { limit: 51 }), /window/);
});

test('Localist host probes stay on HTTPS .edu origins and cover common campus calendar hosts', () => {
  assert.deepEqual(campusLocalistOrigins('https://www.fixture.edu/'), [
    'https://fixture.edu/', 'https://events.fixture.edu/', 'https://calendar.fixture.edu/',
  ]);
  assert.deepEqual(campusLocalistOrigins('https://events.fixture.edu/'), [
    'https://events.fixture.edu/', 'https://fixture.edu/', 'https://calendar.fixture.edu/',
  ]);
  assert.deepEqual(campusLocalistOrigins('https://fixture.org/'), []);
});

test('calendar retries prioritize stale confirmed feeds and short-retry transient failures', () => {
  const campuses = selectCampusInvolveCandidates([campus('100001'), campus('100002'), campus('100003'), campus('100004')], { limit: 4 });
  const now = new Date('2027-01-11T00:00:00Z');
  const health = new Map([
    ['tribe-100001', { last_attempt: new Date('2027-01-01T00:00:00Z'), last_success: new Date('2027-01-01T00:00:00Z'), error: null }],
    ['tribe-100002', { last_attempt: new Date('2027-01-10T16:00:00Z'), last_success: new Date('2027-01-10T16:00:00Z'), error: null }],
    ['tribe-100003', { last_attempt: new Date('2027-01-01T00:00:00Z'), last_success: new Date('2027-01-01T00:00:00Z'), error: 'unsupported' }],
    ['tribe-100004', { last_attempt: new Date('2027-01-10T00:00:00Z'), last_success: null, error: 'HTTP 503' }],
  ]);
  assert.deepEqual(selectCampusCalendarRetries(campuses, health, 'tribe', { now, limit: 3 }).map(row => row.campusId), ['100001', '100003', '100004']);
});

test('calendar retry selection supports multiple provider hosts per campus', () => {
  const now = new Date('2027-01-11T00:00:00Z');
  const candidates = [
    { campusId: '100001', sourceId: 'localist-auto-100001-root', variant: 'root' },
    { campusId: '100001', sourceId: 'localist-auto-100001-events', variant: 'events' },
  ];
  const health = new Map([
    ['localist-auto-100001-root', { last_attempt: new Date('2027-01-01T00:00:00Z'), last_success: new Date('2027-01-01T00:00:00Z'), error: null }],
    ['localist-auto-100001-events', { last_attempt: new Date('2027-01-02T00:00:00Z'), last_success: new Date('2027-01-02T00:00:00Z'), error: null }],
  ]);
  const selected = selectCampusCalendarRetries(candidates, health, 'localist-auto', {
    now, sourceIdFor: campus => campus.sourceId,
  });
  assert.deepEqual(selected.map(row => row.variant), ['root', 'events']);
});
