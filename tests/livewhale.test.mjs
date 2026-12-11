import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveWhalePacer, liveWhaleEventsHost, liveWhaleRequestIntervalMs, liveWhaleUtcDate, makeLiveWhaleSource } from '../scripts/adapters/livewhale.mjs';
import { cohortProvidersAttempted } from '../scripts/campus-discovery-state.mjs';
import { maskIncompleteLiveWhaleHealth, selectLiveWhaleRequestBatch } from '../scripts/livewhale-state.mjs';

const campus = {
  campusId: '123456', campusName: 'Fixture College', state: 'CA', timeZone: 'America/Los_Angeles',
  homepage: 'https://www.fixture.edu/',
};

function document(data = [], { page = 1, totalPages = 1, totalResults = data.length, type = 'events' } = {}) {
  return JSON.stringify({
    meta: { type, total_results: totalResults, per_page: 20, page, total_pages: totalPages },
    links: {}, data,
  });
}

function event(overrides = {}) {
  return {
    id: 17, title: 'Fixture Hackathon', url: 'https://events.fixture.edu/events/17',
    date_dt: '2027-05-03 10:30:00', ...overrides,
  };
}

async function runSteps(source, now = new Date('2027-01-01T12:00:00Z'), limit = 20) {
  let progress = source.progress ?? null;
  const leads = new Map();
  const steps = [];
  for (let index = 0; index < limit; index += 1) {
    source.setProgress(progress);
    const result = await source.fetchLeads(now);
    steps.push(result);
    for (const lead of result.leads ?? []) leads.set(lead.id, lead);
    if (result.unsupported) return { ...result, leads: [...leads.values()], steps };
    const checkpoint = result.liveWhaleProgress;
    progress = { version: checkpoint.expectedVersion + 1, progress: checkpoint.progress };
    if (progress.progress.complete) return { leads: [...leads.values()], progress, steps };
  }
  throw new Error('LiveWhale test helper exceeded its refresh limit');
}

test('LiveWhale host is derived only from a valid campus HTTPS .edu domain', () => {
  assert.equal(liveWhaleEventsHost('https://www.fixture.edu/'), 'events.fixture.edu');
  assert.equal(liveWhaleEventsHost('https://calendar.fixture.edu/'), 'events.fixture.edu');
  for (const value of ['http://fixture.edu/', 'https://fixture.com/', 'https://fixture.edu:444/', 'not a URL']) {
    assert.equal(liveWhaleEventsHost(value), null);
  }
});

test('LiveWhale source uses one exact events host, v2 endpoint and bounded query parameters', async () => {
  let request;
  const source = makeLiveWhaleSource(campus, {
    paceRequest: operation => operation(),
    async fetchSource(url) { request ??= new URL(url); return document([event()]); },
  });
  const result = await source.fetchLeads(new Date('2027-01-01T12:00:00Z'));
  assert.equal(source.id, 'livewhale-123456');
  assert.equal(source.url, 'https://events.fixture.edu/live/json/v2/events');
  assert.equal(request.pathname, '/live/json/v2/events/search/hackathon/start_date/2026-01-01/end_date/2028-01-01/max/40/paginate/20/');
  assert.equal(request.searchParams.get('page'), '1');
  assert.equal(result.leads.length, 1);
  assert.deepEqual(result.leads[0].details, {
    startsOn: '2027-05-03', organizerCandidate: 'https://events.fixture.edu/events/17', eventIdentity: true,
  });
  assert.equal(result.leads[0].sourceUrl, 'https://events.fixture.edu/events/17');
});

test('coverage window uses the UTC date near midnight regardless of campus timezone', async () => {
  let request;
  const source = makeLiveWhaleSource(campus, {
    paceRequest: operation => operation(),
    async fetchSource(input) { request = new URL(input); return document([]); },
  });
  await source.fetchLeads(new Date('2027-01-02T00:30:00Z'));
  assert.match(request.pathname, /\/start_date\/2026-01-02\/end_date\/2028-01-02\//);
});

test('LiveWhale UTC date helper is independent of the campus timezone near midnight', () => {
  assert.equal(liveWhaleUtcDate(new Date('2027-01-02T00:30:00Z')), '2027-01-02');
});

test('legacy progress without a date basis resets to a UTC-anchored window', async () => {
  let request;
  const legacyProgress = {
    version: 4,
    progress: {
      termIndex: 1, phase: 'wide', page: 2, totalPages: 5, supported: true,
      today: '2027-01-01', rangeStart: '2026-01-01', rangeEnd: '2028-01-01',
      pendingLeads: [], complete: false,
    },
  };
  const source = makeLiveWhaleSource(campus, {
    progress: legacyProgress,
    paceRequest: operation => operation(),
    async fetchSource(input) { request = new URL(input); return document([]); },
  });
  const result = await source.fetchLeads(new Date('2027-01-02T00:30:00Z'));
  assert.match(request.pathname, /\/search\/hackathon\/start_date\/2026-01-02\/end_date\/2028-01-02\/max\//);
  assert.equal(request.searchParams.get('page'), '1');
  assert.equal(result.liveWhaleProgress.progress.dateBasis, 'utc');
  assert.equal(result.liveWhaleProgress.progress.today, '2027-01-02');
});

test('coverage window includes its through-date and excludes the following day', async () => {
  const source = makeLiveWhaleSource(campus, {
    paceRequest: operation => operation(),
    async fetchSource() {
      return document([
        event({ id: 1, date_dt: '2028-01-01 10:30:00' }),
        event({ id: 2, date_dt: '2028-01-02 10:30:00' }),
      ]);
    },
  });
  const result = await source.fetchLeads(new Date('2027-01-01T12:00:00Z'));
  assert.deepEqual(result.leads.map(lead => lead.id), ['livewhale-123456-1']);
});

test('search advances only after an events document and uses the specified term order', async () => {
  const requested = [];
  let call = 0;
  const source = makeLiveWhaleSource(campus, {
    paceRequest: operation => operation(),
    async fetchSource(input) {
      requested.push(new URL(input).pathname.match(/\/search\/([^/]+)/)[1]);
      call += 1;
      return document(call === 1 ? [] : [event({ id: call, title: call === 2 ? 'Hackfest' : 'Hackday' })]);
    },
  });
  const result = await runSteps(source);
  assert.deepEqual(requested, ['hackathon', 'hackfest', 'hackday']);
  assert.equal(result.leads.length, 2);
  assert.equal(result.steps.length, 3, 'each refresh step makes one request before persisting progress');
});

test('LiveWhale honors the two-page cap and repeats an overflowing range from today', async () => {
  const requests = [];
  const source = makeLiveWhaleSource(campus, {
    paceRequest: operation => operation(),
    async fetchSource(input) {
      const url = new URL(input);
      requests.push({ path: url.pathname, page: Number(url.searchParams.get('page')) });
      const fallback = url.pathname.includes('/start_date/2027-01-01/');
      if (!fallback) return document([event({ id: Number(url.searchParams.get('page')) })], { page: Number(url.searchParams.get('page')), totalPages: 3, totalResults: 60 });
      return document([event()], { page: Number(url.searchParams.get('page')), totalPages: 1, totalResults: 1 });
    },
  });
  const result = await runSteps(source);
  assert.deepEqual(requests.slice(0, 3).map(row => row.page), [1, 2, 1]);
  assert.equal(requests.length, 9, 'each of three terms uses at most two wide-range pages and one fallback page');
  assert.deepEqual(requests.map(row => row.page), [1, 2, 1, 1, 2, 1, 1, 2, 1]);
  assert.equal(requests[2].path.includes('/start_date/2027-01-01/'), true);
  assert.equal(result.leads.length, 1);
});

test('date parsing prefers campus-local date_dt, converts UTC date_utc, and falls back to ISO only when absent', async () => {
  const source = makeLiveWhaleSource(campus, {
    paceRequest: operation => operation(),
    async fetchSource() {
      return document([
        event({ id: 1, date_dt: '2027-05-03 10:30:00', date_utc: '2027-05-04 10:30:00', date_iso: '2027-05-05T10:30:00Z' }),
        event({ id: 2, date_dt: null, date_utc: '2027-05-04 02:30:00', date_iso: '2027-05-05T10:30:00Z' }),
        event({ id: 3, date_dt: null, date_utc: null, date_iso: '2027-05-05T10:30:00Z' }),
        event({ id: 4, date_dt: 'bad', date_utc: 'bad', date_iso: 'bad' }),
      ]);
    },
  });
  const result = await source.fetchLeads(new Date('2027-01-01T12:00:00Z'));
  assert.deepEqual(result.leads.map(lead => [lead.id, lead.details.startsOn]), [
    ['livewhale-123456-1', '2027-05-03'], ['livewhale-123456-2', '2027-05-03'], ['livewhale-123456-3', '2027-05-05'],
  ]);
});

test('only same-host HTTPS event URLs become unresolved leads', async () => {
  const source = makeLiveWhaleSource(campus, {
    paceRequest: operation => operation(),
    async fetchSource() {
      return document([
        event({ id: 1, url: 'https://other.fixture.edu/events/1' }),
        event({ id: 2, url: 'http://events.fixture.edu/events/2' }),
        event({ id: 3, url: 'https://events.fixture.edu:444/events/3' }),
        event({ id: 4, url: 'https://events.fixture.edu/events/4' }),
      ]);
    },
  });
  const result = await source.fetchLeads(new Date('2027-01-01T12:00:00Z'));
  assert.deepEqual(result.leads.map(lead => lead.id), ['livewhale-123456-4']);
  assert.equal(result.leads[0].details.eventIdentity, true);
});

test('missing host and non-LiveWhale responses are unsupported; transport failures stay failures', async () => {
  const missing = makeLiveWhaleSource({ ...campus, homepage: 'https://fixture.com/' });
  const missingResult = await missing.fetchLeads();
  assert.deepEqual(missingResult.leads, []);
  assert.equal(missingResult.unsupported, true);
  let calls = 0;
  const unsupported = makeLiveWhaleSource(campus, {
    paceRequest: operation => operation(),
    async fetchSource() { calls += 1; return JSON.stringify({ data: [] }); },
  });
  const unsupportedResult = await unsupported.fetchLeads();
  assert.deepEqual(unsupportedResult.leads, []);
  assert.equal(unsupportedResult.unsupported, true);
  assert.equal(unsupportedResult.liveWhaleProgress.progress.complete, true);
  assert.equal(calls, 1);
  calls = 0;
  const failed = makeLiveWhaleSource(campus, {
    paceRequest: operation => operation(),
    async fetchSource() { calls += 1; throw new Error('HTTP 503'); },
  });
  await assert.rejects(failed.fetchLeads(), /HTTP 503/);
  assert.equal(calls, 1);
});

test('initial LiveWhale DNS lookup failures mark the source unsupported and complete progress', async () => {
  for (const code of ['ENOTFOUND', 'ENODATA']) {
    let calls = 0;
    const source = makeLiveWhaleSource(campus, {
      paceRequest: operation => operation(),
      async fetchSource() {
        calls += 1;
        throw Object.assign(new Error(`DNS lookup failed (${code})`), { code });
      },
    });

    const result = await source.fetchLeads(new Date('2027-01-01T12:00:00Z'));
    assert.deepEqual(result.leads, [], code);
    assert.equal(result.unsupported, true, code);
    assert.equal(result.liveWhaleProgress.expectedVersion, 0, code);
    assert.equal(result.liveWhaleProgress.progress.complete, true, code);
    assert.equal(calls, 1, code);
  }
});

test('transient LiveWhale DNS and timeout errors remain thrown', async () => {
  for (const [code, message] of [
    ['EAI_AGAIN', 'Temporary DNS lookup failure'],
    ['ETIMEDOUT', 'Request timed out'],
  ]) {
    let calls = 0;
    let failure;
    const source = makeLiveWhaleSource(campus, {
      paceRequest: operation => operation(),
      async fetchSource() {
        calls += 1;
        failure = Object.assign(new Error(message), { code });
        throw failure;
      },
    });

    await assert.rejects(source.fetchLeads(new Date('2027-01-01T12:00:00Z')), error => error === failure);
    assert.equal(calls, 1, code);
  }
});

test('a failed page retries the same cursor on the next refresh', async () => {
  const requested = [];
  let failPageTwo = true;
  const source = makeLiveWhaleSource(campus, {
    paceRequest: operation => operation(),
    async fetchSource(input) {
      const url = new URL(input);
      const page = Number(url.searchParams.get('page'));
      requested.push([url.pathname.match(/\/search\/([^/]+)/)[1], page]);
      if (page === 2 && failPageTwo) { failPageTwo = false; throw new Error('HTTP 503'); }
      return document(page === 1 ? [event({ id: 1 })] : [event({ id: 2 })], { page, totalPages: 2, totalResults: 40 });
    },
  });
  const first = await source.fetchLeads(new Date('2027-01-01T12:00:00Z'));
  let progress = { version: 1, progress: first.liveWhaleProgress.progress };
  assert.equal(progress.progress.page, 2);
  source.setProgress(progress);
  await assert.rejects(source.fetchLeads(new Date('2027-01-01T12:00:00Z')), /HTTP 503/);
  source.setProgress(progress);
  const retry = await source.fetchLeads(new Date('2027-01-01T12:00:00Z'));
  assert.deepEqual(requested, [['hackathon', 1], ['hackathon', 2], ['hackathon', 2]]);
  assert.equal(retry.liveWhaleProgress.progress.termIndex, 1);
  assert.deepEqual(retry.leads.map(lead => lead.id), ['livewhale-123456-1', 'livewhale-123456-2']);
});

test('incomplete progress masks source health so the persisted cohort cannot advance early', () => {
  const campuses = [{ campusId: '123456' }];
  const startedAt = new Date('2027-01-01T00:00:00Z');
  const recentHealth = new Map([['livewhale-123456', { last_attempt: new Date('2027-01-01T01:00:00Z') }]]);
  const unfinished = new Map([['123456', { progress: { complete: false } }]]);
  const masked = maskIncompleteLiveWhaleHealth(recentHealth, campuses, unfinished);
  assert.equal(cohortProvidersAttempted(campuses, masked, campus => [`livewhale-${campus.campusId}`], startedAt), false);
  const finished = new Map([['123456', { progress: { complete: true } }]]);
  assert.equal(cohortProvidersAttempted(campuses, maskIncompleteLiveWhaleHealth(recentHealth, campuses, finished),
    campus => [`livewhale-${campus.campusId}`], startedAt), true);
});

test('request batching caps at 64 and prioritizes campuses not yet attempted', () => {
  const campuses = Array.from({ length: 100 }, (_, index) => ({ campusId: String(100000 + index) }));
  const progress = new Map();
  const health = new Map();
  const checked = new Set();
  const firstBatch = selectLiveWhaleRequestBatch(campuses, progress, health, checked, 64);
  assert.equal(firstBatch.length, 64);
  for (const campus of firstBatch) {
    health.set(`livewhale-${campus.campusId}`, { last_attempt: new Date('2027-01-01T00:00:00Z') });
    progress.set(campus.campusId, { progress: { complete: false } });
    checked.add(`livewhale-${campus.campusId}`);
  }
  const secondBatch = selectLiveWhaleRequestBatch(campuses, progress, health, checked, 64);
  assert.equal(secondBatch.length, 64);
  assert.equal(secondBatch.slice(0, 36).some(campus => !progress.has(campus.campusId)), true);
  assert.throws(() => selectLiveWhaleRequestBatch(campuses, progress, health, checked, 65), /Invalid/);
});

test('confirmed LiveWhale retries are reached after bounded batches advance through the active cohort', () => {
  const active = Array.from({ length: 100 }, (_, index) => ({ campusId: String(100000 + index) }));
  const confirmedRetries = Array.from({ length: 20 }, (_, index) => ({ campusId: String(900000 + index) }));
  const progress = new Map();
  const health = new Map(confirmedRetries.map(campus => [`livewhale-${campus.campusId}`, {
    last_attempt: new Date('2026-12-31T23:00:00Z'), consecutive_failures: 1, error: 'HTTP 503',
  }]));
  const checkedRecently = new Set();
  const first = selectLiveWhaleRequestBatch(active, progress, health, checkedRecently, 64);
  assert.equal(first.length, 64);
  assert.deepEqual(first.map(campus => campus.campusId), active.slice(0, 64).map(campus => campus.campusId));
  for (const campus of first) {
    const id = `livewhale-${campus.campusId}`;
    progress.set(campus.campusId, { progress: { complete: true } });
    health.set(id, { last_attempt: new Date('2027-01-01T00:00:00Z'), consecutive_failures: 0, error: null });
    checkedRecently.add(id);
  }

  const second = selectLiveWhaleRequestBatch([...active.slice(64), ...confirmedRetries], progress,
    health, checkedRecently, 64);
  assert.ok(second.length <= 64);
  assert.equal(second.length, 56);
  assert.deepEqual(second.map(campus => campus.campusId),
    [...active.slice(64), ...confirmedRetries].map(campus => campus.campusId),
    'remaining never-attempted active campuses precede overdue confirmed retries');
  const firstIds = first.map(campus => campus.campusId);
  const secondIds = second.map(campus => campus.campusId);
  assert.equal(new Set([...firstIds, ...secondIds]).size, 120, 'campus IDs are unique across both batches');
  assert.equal(secondIds.some(id => firstIds.includes(id)), false, 'completed first-batch campuses do not repeat');
});

test('incomplete LiveWhale cursors respect active failure cooldowns', () => {
  const campus = { campusId: '123456' };
  const progress = new Map([['123456', { progress: { complete: false, termIndex: 1 } }]]);
  const health = new Map([['livewhale-123456', { last_attempt: new Date('2027-01-01T00:00:00Z'),
    consecutive_failures: 2, error: 'HTTP 503' }]]);
  const coolingDown = new Set(['livewhale-123456']);
  assert.deepEqual(selectLiveWhaleRequestBatch([campus], progress, health, coolingDown), []);
  assert.deepEqual(selectLiveWhaleRequestBatch([campus], progress, health, new Set()), [campus],
    'the incomplete cursor remains eligible after its cooldown expires');
  assert.deepEqual(selectLiveWhaleRequestBatch([campus], progress,
    new Map([['livewhale-123456', { ...health.get('livewhale-123456'), error: null }]]), coolingDown), [campus],
  'successful incomplete scans retain their existing resume behavior');
});

test('shared LiveWhale pacer spaces concurrent starts by at least 1.1 seconds', async () => {
  let clock = 0;
  const starts = [];
  const pace = createLiveWhalePacer({ now: () => clock, sleep: async ms => { clock += ms; } });
  await Promise.all(Array.from({ length: 5 }, () => pace(async () => { starts.push(clock); })));
  assert.equal(liveWhaleRequestIntervalMs >= 1100, true);
  assert.deepEqual(starts, [0, 1300, 2600, 3900, 5200]);
});
