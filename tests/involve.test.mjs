import assert from 'node:assert/strict';
import test from 'node:test';
import { makeInvolveSource } from '../scripts/adapters/involve.mjs';

const api = 'https://api.presence.io/examplecollege/v1/';
const portal = 'https://examplecollege.presence.io';
const campusId = '123456';
const campusName = 'Example Community College';
const configuration = {
  id: 'involve-example',
  campusId,
  campusName,
  state: 'CA',
  slug: 'examplecollege',
  timeZone: 'America/Los_Angeles',
};
const sampleCampus = {
  subdomain: configuration.slug,
  name: campusName,
  portalLink: `${portal}/`,
  statusId: 1,
};
const today = new Date('2027-01-11T01:00:00Z');
const eventId = 'a83f83fe-8e8c-4ec1-afbe-93558fd0e000';

function event(overrides = {}) {
  return {
    apiId: '00000000-0000-0000-0000-000000000000',
    eventNoSqlId: eventId,
    campusName,
    subdomain: configuration.slug,
    uri: 'example-hackathon',
    eventName: 'Example Hackathon',
    startDateTimeUtc: '2027-02-01T04:00:00Z',
    endDateTimeUtc: '2027-02-02T03:00:00Z',
    location: 'Student Union',
    hasEventEnded: false,
    ...overrides,
  };
}

test('Involve checks campus identity and keeps event dates in the campus time zone', async () => {
  const requests = [];
  const source = makeInvolveSource(configuration, {
    async fetchSource(url) {
      requests.push(url);
      if (url.endsWith('/app/campus')) return JSON.stringify(sampleCampus);
      return JSON.stringify([
        event(),
        event({ eventName: 'Buildathon Information Session' }),
        event({ eventName: 'Annual Hackathon', campusName: 'Other Community College' }),
        event({ eventName: 'Past Datathon', hasEventEnded: true }),
        event({ eventName: 'Board Game Afternoon' }),
      ]);
    },
  });
  const result = await source.fetchLeads(today);
  assert.deepEqual(requests, [`${api}app/campus`, `${api}events`]);
  assert.equal(source.campusId, campusId);
  assert.equal(source.campusName, campusName);
  assert.equal(source.allowEmpty, true);
  assert.equal(result.leads.length, 1);
  const [lead] = result.leads;
  assert.equal(lead.id, `involve-example-${eventId}`);
  assert.equal(lead.sourceUrl, `${portal}/event/example-hackathon`);
  assert.deepEqual(lead.details, {
    startsOn: '2027-01-31',
    endsOn: '2027-02-01',
    location: 'Student Union',
    organizerCandidate: `${portal}/event/example-hackathon`,
    eventIdentity: true,
  });
});

test('Involve retains ended editions in the prior UTC year and rejects dates outside the window', async () => {
  const source = makeInvolveSource(configuration, {
    fetchSource: async url => JSON.stringify(url.endsWith('/app/campus') ? sampleCampus : [
      event({ eventNoSqlId: '11111111-1111-4111-8111-111111111111', startDateTimeUtc: '2026-01-11T12:00:00Z', hasEventEnded: true }),
      event({ eventNoSqlId: '22222222-2222-4222-8222-222222222222', startDateTimeUtc: '2026-01-10T12:00:00Z', hasEventEnded: true }),
      event({ eventNoSqlId: '33333333-3333-4333-8333-333333333333', startDateTimeUtc: '2025-12-31T12:00:00Z', hasEventEnded: true }),
      event({ eventNoSqlId: '44444444-4444-4444-8444-444444444444', startDateTimeUtc: '2027-01-11T12:00:00Z', hasEventEnded: true }),
      event({ eventNoSqlId: '55555555-5555-4555-8555-555555555555', startDateTimeUtc: '2027-02-01T12:00:00Z', hasEventEnded: true }),
    ]),
  });

  const result = await source.fetchLeads(today);
  assert.deepEqual(result.leads.map(lead => lead.id), [
    'involve-example-11111111-1111-4111-8111-111111111111',
  ]);
});

test('Involve clamps a leap-day prior-year boundary to the last valid day of February', async () => {
  const leapDay = new Date('2028-02-29T12:00:00Z');
  const source = makeInvolveSource(configuration, {
    fetchSource: async url => JSON.stringify(url.endsWith('/app/campus') ? sampleCampus : [
      event({ eventNoSqlId: '66666666-6666-4666-8666-666666666666', startDateTimeUtc: '2027-02-28T12:00:00Z', endDateTimeUtc: null, hasEventEnded: true }),
      event({ eventNoSqlId: '77777777-7777-4777-8777-777777777777', startDateTimeUtc: '2027-02-27T12:00:00Z', hasEventEnded: true }),
    ]),
  });

  const result = await source.fetchLeads(leapDay);
  assert.deepEqual(result.leads.map(lead => lead.id), [
    'involve-example-66666666-6666-4666-8666-666666666666',
  ]);
});

test('Involve keeps standalone campus hack events and marks non-tenant hosts as unsupported', async () => {
  const branded = makeInvolveSource(configuration, {
    fetchSource: async url => JSON.stringify(url.endsWith('/app/campus') ? sampleCampus : [
      event({ eventNoSqlId: 'd16d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Hack North Campus' }),
      event({ eventNoSqlId: 'aaf27b96-c6db-4eac-9b9b-b2a515f55411', eventName: 'North Campus Hacks' }),
    ]),
  });
  assert.equal((await branded.fetchLeads(today)).leads.length, 2);

  const unknown = makeInvolveSource(configuration, {
    async fetchSource(url) {
      if (url.endsWith('/app/campus')) throw new Error('HTTP 404');
      throw new Error('Event endpoint must not be requested');
    },
  });
  assert.deepEqual(await unknown.fetchLeads(today), { leads: [], unsupported: true });
});

test('Involve tags qualify generic event titles within the existing event response', async () => {
  const source = makeInvolveSource(configuration, {
    fetchSource: async url => JSON.stringify(url.endsWith('/app/campus') ? sampleCampus : [
      event({ eventName: 'Spring Innovation Challenge', tags: ['Student Activities', 'Hackathon'] }),
      event({ eventNoSqlId: 'd16d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Career Forum', tags: ['Career'] }),
      event({ eventNoSqlId: 'aaf27b96-c6db-4eac-9b9b-b2a515f55411', eventName: 'Hackathon Orientation', tags: ['Hackathon'] }),
    ]),
  });
  const result = await source.fetchLeads(today);
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].title, 'Spring Innovation Challenge');
});

test('Involve descriptions qualify generic event titles from bounded visible event context only', async () => {
  const requests = [];
  const source = makeInvolveSource(configuration, {
    async fetchSource(url) {
      requests.push(url);
      return JSON.stringify(url.endsWith('/app/campus') ? sampleCampus : [
        event({ eventName: 'Spring Innovation Challenge', description: '<p>Join student teams for a 24-hour hackathon competition. Register to build projects and win prizes.</p>' }),
        event({ eventNoSqlId: 'a76d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Annual Student Build Day', description: '<p>Our hackathon, now in its fifth year, welcomes student teams to build projects.</p>' }),
        event({ eventNoSqlId: 'a77d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Collaborative Build Weekend', description: '<p>Join our hackathon, including a panel about hackathons.</p>' }),
        event({ eventNoSqlId: 'a86d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Spring Technology Week', description: '<p>The hackathon is scheduled for April 5, and registration opens next week.</p>' }),
        event({ eventNoSqlId: 'a96d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Campus Lecture Series', description: '<p>A hackathon was scheduled for April 5 last year; join our unrelated campus lecture.</p>' }),
        event({ eventNoSqlId: 'aa6d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Innovation Forum', description: '<p>Our panel about hackathons is scheduled for April 5.</p>' }),
        event({ eventNoSqlId: 'ab6d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Campus Events', description: '<p>Our hackathon panel is scheduled for April 5.</p>' }),
        event({ eventNoSqlId: 'f16d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Weekend Build Meetup', description: '<p>Join our hackathon and build projects this weekend.</p>' }),
        event({ eventNoSqlId: 'f26d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Student Project Competition', description: '<p>Students compete in hackathons and build projects.</p>' }),
        event({ eventNoSqlId: 'd16d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Campus History Talk', description: '<p>Our speaker once competed in a hackathon before beginning this unrelated lecture series.</p>' }),
        event({ eventNoSqlId: 'a16d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Hackathon History Lecture', description: '<p>A lecture on the history of hackathons and how they began.</p>' }),
        event({ eventNoSqlId: 'a36d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'History of Hackathons', description: '<p>Explore the history of hackathons.</p>' }),
        event({ eventNoSqlId: 'a46d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Campus Dance Showcase', description: '<p>Learn about a hackathon held last year. Register for this unrelated dance showcase.</p>' }),
        event({ eventNoSqlId: 'a66d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Campus Poetry Reading', description: '<p>I participated in a hackathon in college, and register now for this unrelated poetry reading.</p>' }),
        event({ eventNoSqlId: 'a56d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Student Opportunities', description: '<p>Information session: register to learn about our hackathon competition.</p>' }),
        event({ eventNoSqlId: 'a26d115c-321e-4f36-bbe6-96b4ac055d33', eventName: 'Research Symposium', description: '<!-- this comment has > characters and says hackathon competition student teams --><p>Explore current research presentations.</p>' }),
        event({ eventNoSqlId: 'aaf27b96-c6db-4eac-9b9b-b2a515f55411', eventName: 'Campus Film Night', description: '<p>A relaxed movie night for all students.</p><script>hackathon competition student teams</script><style>.hackathon { display: block }</style>' }),
        event({ eventNoSqlId: 'baf27b96-c6db-4eac-9b9b-b2a515f55411', eventName: 'Campus Art Show', description: '<p title="hackathon competition student teams">View student artwork and meet the artists.</p>' }),
        event({ eventNoSqlId: 'caf27b96-c6db-4eac-9b9b-b2a515f55411', eventName: 'Build Challenge Information Session', description: '<p>Learn about the upcoming hackathon competition for student teams.</p>' }),
        event({ eventNoSqlId: 'daf27b96-c6db-4eac-9b9b-b2a515f55411', eventName: 'Long Description Showcase', description: `${'<p>Student event details. </p>'.repeat(500)} hackathon competition student teams` }),
        event({ eventNoSqlId: 'eaf27b96-c6db-4eac-9b9b-b2a515f55411', eventName: 'Hackathon for Students', description: '<script>bad markup is ignored' }),
      ]);
    },
  });
  const result = await source.fetchLeads(today);
  assert.deepEqual(requests, [`${api}app/campus`, `${api}events`]);
  assert.deepEqual(result.leads.map(lead => lead.title), [
    'Spring Innovation Challenge',
    'Annual Student Build Day',
    'Collaborative Build Weekend',
    'Spring Technology Week',
    'Weekend Build Meetup',
    'Student Project Competition',
    'Hackathon for Students',
  ]);
});

test('Involve rejects incorrect campus identities before reading events', async () => {
  for (const campus of [
    { ...sampleCampus, name: 'Different College' },
    { ...sampleCampus, subdomain: 'differentcollege' },
    { ...sampleCampus, portalLink: 'https://elsewhere.example.edu/' },
  ]) {
    const requests = [];
    const source = makeInvolveSource(configuration, {
      async fetchSource(url) {
        requests.push(url);
        return JSON.stringify(campus);
      },
    });
    await assert.rejects(source.fetchLeads(today), /Involve campus identity/);
    assert.deepEqual(requests, [`${api}app/campus`]);
  }
  assert.throws(() => makeInvolveSource({ ...configuration, slug: '../wrong-campus' }), /format/);
});

test('Involve refuses untrusted event URLs and withdraws explicitly postponed editions', async () => {
  const source = makeInvolveSource(configuration, {
    fetchSource: async url => JSON.stringify(url.endsWith('/app/campus') ? sampleCampus : [
      event(),
      event({ eventName: '[Postponed] Example Hackathon' }),
      event({ uri: '//elsewhere.example.edu/event' }),
      event({ endDateTimeUtc: '2027-01-30T03:00:00Z' }),
      event({ startDateTimeUtc: '2029-02-01T04:00:00Z', endDateTimeUtc: null }),
    ]),
  });
  assert.deepEqual(await source.fetchLeads(today), {
    leads: [],
    withdrawnIds: [`involve-example-${eventId}`],
  });
});
