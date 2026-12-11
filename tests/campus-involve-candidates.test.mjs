import assert from 'node:assert/strict';
import test from 'node:test';
import { campusCalendarAttemptIsCoolingDown, campusCalendarRetryDelayMs, campusInvolveBatchSize, campusLocalistOrigins, countCampusInvolveCandidates, listCampusDiscoveryCandidates, listCampusInvolveCandidates, selectCampusCalendarRetries, selectCampusInvolveCandidates } from '../scripts/campus-involve-candidates.mjs';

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

test('distinct campus hosts with a shared provider slug remain in general discovery only', () => {
  const rows = [
    campus('100010', { homepage: 'https://north.fixture.edu/' }),
    campus('100011', { homepage: 'https://south.fixture.edu/' }),
  ];
  const general = listCampusDiscoveryCandidates(rows);
  assert.deepEqual(general.map(row => row.campusId), ['100010', '100011']);
  assert.deepEqual(general.map(row => row.slug), ['fixture', 'fixture']);
  assert.deepEqual(listCampusInvolveCandidates(rows), []);
});

test('public IPEDS non-.edu homepages enter the interleaved campus cohort with exact-host identity', () => {
  const rows = [
    campus('100080', { homepage: 'http://www.example.ac.uk/about?ref=ipeds#top' }),
    campus('100081', { homepage: 'https://portal.example.ac.uk/' }),
    campus('100082', { homepage: 'https://www.example.ac.uk:443/' }),
    campus('100083', { homepage: 'https://example.org:8443/' }),
    campus('100084', { homepage: 'ftp://example.net/' }),
    campus('100087', { homepage: 'https://192.0.2.10/' }),
    campus('100088', { homepage: 'https://campus.example.123/' }),
  ];
  const candidates = listCampusDiscoveryCandidates(rows);
  assert.deepEqual(candidates.map(row => row.campusId), ['100080', '100081']);
  assert.deepEqual(candidates.map(row => [row.origin, row.slug, row.isNonEdu]), [
    ['https://www.example.ac.uk/about', 'www.example.ac.uk', true],
    ['https://portal.example.ac.uk/', 'portal.example.ac.uk', true],
  ]);
  assert.deepEqual(listCampusInvolveCandidates(rows), []);
});

test('non-.edu campus identity deduplicates records by host even when safe paths differ', () => {
  const rows = [
    campus('100085', { homepage: 'https://example.ac.uk/north' }),
    campus('100086', { homepage: 'https://example.ac.uk/south' }),
  ];
  assert.deepEqual(listCampusDiscoveryCandidates(rows), []);
});

test('duplicate records on the exact same campus host remain excluded from general discovery', () => {
  const rows = [
    campus('100020', { homepage: 'https://shared.fixture.edu/north' }),
    campus('100021', { homepage: 'https://shared.fixture.edu/south' }),
  ];
  assert.deepEqual(listCampusDiscoveryCandidates(rows), []);
  assert.deepEqual(listCampusInvolveCandidates(rows), []);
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

test('general 100-campus discovery cohort interleaves levels across unique hosts with duplicate provider slugs', () => {
  const rows = [
    ...Array.from({ length: 150 }, (_, index) => campus(String(300000 + index), {
      institution_type: 'two-year', homepage: `https://two${index}.fixture.edu/`,
    })),
    ...Array.from({ length: 150 }, (_, index) => campus(String(400000 + index), {
      institution_type: 'four-year', homepage: `https://four${index}.fixture.edu/`,
    })),
  ];
  const candidates = listCampusDiscoveryCandidates(rows);
  const first = candidates.slice(0, campusInvolveBatchSize);

  assert.equal(candidates.length, 300);
  assert.equal(new Set(candidates.map(row => row.origin)).size, candidates.length);
  assert.ok(candidates.every(row => row.slug === 'fixture'));
  assert.equal(first.length, 100);
  assert.equal(first.filter(row => row.institutionType === 'two-year').length, 50);
  assert.equal(first.filter(row => row.institutionType === 'four-year').length, 50);
  assert.deepEqual(first, listCampusDiscoveryCandidates(rows.slice().reverse()).slice(0, campusInvolveBatchSize));
});

test('general cohorts balance host classes at each IPEDS level without losing candidates', () => {
  const rows = [
    ...Array.from({ length: 180 }, (_, index) => campus(String(100000 + index), {
      institution_type: 'two-year', homepage: `https://two-edu-${index}.fixture.edu/`,
    })),
    ...Array.from({ length: 20 }, (_, index) => campus(String(110000 + index), {
      institution_type: 'two-year', homepage: `https://two-open-${index}.ac.uk/`,
    })),
    ...Array.from({ length: 190 }, (_, index) => campus(String(200000 + index), {
      institution_type: 'four-year', homepage: `https://four-edu-${index}.fixture.edu/`,
    })),
    ...Array.from({ length: 10 }, (_, index) => campus(String(210000 + index), {
      institution_type: 'four-year', homepage: `https://four-open-${index}.ac.uk/`,
    })),
  ];
  const candidates = listCampusDiscoveryCandidates(rows);
  const first = candidates.slice(0, campusInvolveBatchSize);
  const second = candidates.slice(campusInvolveBatchSize, campusInvolveBatchSize * 2);
  const strata = cohort => ({
    twoYear: cohort.filter(row => row.institutionType === 'two-year').length,
    fourYear: cohort.filter(row => row.institutionType === 'four-year').length,
    twoYearNonEdu: cohort.filter(row => row.institutionType === 'two-year' && row.isNonEdu).length,
    fourYearNonEdu: cohort.filter(row => row.institutionType === 'four-year' && row.isNonEdu).length,
  });

  assert.equal(candidates.length, rows.length);
  assert.equal(new Set(candidates.map(row => row.campusId)).size, rows.length);
  for (const cohort of [first, second]) {
    const counts = strata(cohort);
    assert.equal(counts.twoYear, 50);
    assert.equal(counts.fourYear, 50);
    assert.ok(counts.twoYearNonEdu >= 4 && counts.twoYearNonEdu <= 6);
    assert.ok(counts.fourYearNonEdu >= 2 && counts.fourYearNonEdu <= 3);
  }
  assert.deepEqual(candidates, listCampusDiscoveryCandidates(rows.slice().reverse()));
});

test('general cohort ordering drains the sole host class when an IPEDS level is absent', () => {
  const rows = [
    campus('100090', { homepage: 'https://first.example.ac.uk/' }),
    campus('100091', { homepage: 'https://second.example.ac.uk/' }),
  ];
  const candidates = listCampusDiscoveryCandidates(rows);

  assert.deepEqual(candidates.map(row => row.campusId), ['100090', '100091']);
  assert.ok(candidates.every(row => row.isNonEdu));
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

test('transient calendar failures use capped exponential retry delays', () => {
  const now = new Date('2027-01-11T00:00:00Z');
  const campus = { campusId: '100001' };
  const failedAt = new Date(now.getTime() - 39 * 60 * 60 * 1000);
  const health = new Map([['tribe-100001', {
    last_attempt: failedAt, last_success: null, consecutive_failures: 2, error: 'HTTP 503',
  }]]);

  assert.equal(campusCalendarRetryDelayMs({ consecutive_failures: 1 }), 20 * 60 * 60 * 1000);
  assert.equal(campusCalendarRetryDelayMs({ consecutive_failures: 2 }), 40 * 60 * 60 * 1000);
  assert.equal(campusCalendarRetryDelayMs({ consecutive_failures: 99 }), 7 * 24 * 60 * 60 * 1000);
  assert.equal(campusCalendarAttemptIsCoolingDown(health.get('tribe-100001'), now), true);
  assert.deepEqual(selectCampusCalendarRetries([campus], health, 'tribe', { now }), []);

  const retryAt = new Date(failedAt.getTime() + campusCalendarRetryDelayMs(health.get('tribe-100001')));
  assert.equal(campusCalendarAttemptIsCoolingDown(health.get('tribe-100001'), retryAt), false);
  assert.deepEqual(selectCampusCalendarRetries([campus], health, 'tribe', { now: retryAt }), [campus]);
});

test('calendar cooldown keeps cohort attempts and confirmed retries on one schedule', () => {
  const now = new Date('2027-01-11T00:00:00Z');
  const cooldown = { last_attempt: new Date(now.getTime() - 48 * 60 * 60 * 1000),
    last_success: null, consecutive_failures: 3, error: 'network timeout' };
  const due = { last_attempt: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
    last_success: null, consecutive_failures: 3, error: 'network timeout' };
  assert.equal(campusCalendarAttemptIsCoolingDown(cooldown, now), true);
  assert.equal(campusCalendarAttemptIsCoolingDown(due, now), false);
});

test('unsupported calendar sources retain their seven-day retry policy', () => {
  const now = new Date('2027-01-11T00:00:00Z');
  const previouslySupported = { last_attempt: new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000),
    last_success: new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000), consecutive_failures: 0, error: 'unsupported' };
  const unsupportedRetryAt = new Date(previouslySupported.last_attempt.getTime() + 7 * 24 * 60 * 60 * 1000);
  assert.equal(campusCalendarAttemptIsCoolingDown(previouslySupported, now), true);
  assert.equal(campusCalendarAttemptIsCoolingDown(previouslySupported, unsupportedRetryAt), false);
  assert.equal(campusCalendarAttemptIsCoolingDown({ ...previouslySupported, last_success: null }, now), false);
});
