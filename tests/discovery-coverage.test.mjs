import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreCoverage } from '../scripts/discovery-coverage.mjs';

const window = { from: '2030-01-01', through: '2030-12-31' };
const expected = Array.from({ length: 20 }, (_, index) => ({
  school: `Example Campus ${index}`,
  event: `Example ${index} Hacks`,
  urls: [`https://events.example.test/hacks-${index}`],
}));
const verified = expected.map(({ event, urls }) => ({
  name: `${event} 2030`,
  organizer: urls[0],
  startsOn: window.from,
}));

function scoreFixture(rows, output) {
  const cliOutput = output.events ? output : {
    query: output.query,
    more: false,
    events: output.verified.map(({ startsOn, ...event }) => ({ ...event, dates: startsOn })),
    discovery: {
      window: output.window,
      leadCandidates: output.leadCandidates,
      deduplicated: output.deduplicated,
      more: false,
    },
  };
  return scoreCoverage(rows, cliOutput, window);
}

test('the holdout can match all 20 through independently returned rows', () => {
  const output = { query: null, window, verified, leadCandidates: [] };
  const scores = scoreFixture(expected, output);
  assert.equal(scores.filter(row => row.status === 'verified').length, 20);
});

test('one series counts once and unrelated organizers cannot satisfy a missing series', () => {
  const leadCandidates = [
    { title: expected[0].event, url: expected[0].urls[0] },
    { title: `${expected[1].event} VII`, url: `${expected[1].urls[0]}/apply` },
    { title: expected[2].event, url: `${expected[2].urls[0]}-different` },
    { title: expected[3].event, url: expected[4].urls[0] },
  ];
  const output = {
    query: null,
    window,
    verified: [
      verified[0],
      { ...verified[7], startsOn: '2030-02-31' },
    ],
    leadCandidates: [
      ...leadCandidates.map(lead => ({ ...lead, startsOn: window.through })),
      { title: expected[5].event, url: expected[5].urls[0] },
      { title: expected[6].event, url: expected[6].urls[0], startsOn: '2029-12-31' },
    ],
  };
  const statuses = scoreFixture(expected, output).map(row => row.status);
  assert.deepEqual(statuses, ['verified', 'lead', ...Array(18).fill('missing')]);
});

test('a collapsed directory alias can identify the series when its organizer URL matches', () => {
  const output = {
    query: null,
    window,
    verified: [],
    leadCandidates: [{
      title: 'Unrelated directory label',
      url: expected[8].urls[0],
      source: 'https://directory.example.test/listing',
      startsOn: window.from,
      alsoFrom: [{ title: `${expected[8].event} 2030`, source: expected[8].urls[0] }],
    }],
  };
  const statuses = scoreFixture(expected, output).map(row => row.status);
  assert.equal(statuses[8], 'lead');
  assert.equal(statuses.filter(status => status === 'lead').length, 1);
});

test('a collapsed alias cannot borrow the primary source URL for its title', () => {
  const output = {
    query: null,
    window,
    verified: [],
    leadCandidates: [{
      title: 'Unrelated primary title',
      url: 'https://organizer.example.test/events/other',
      source: expected[14].urls[0],
      startsOn: window.from,
      alsoFrom: [{ title: expected[14].event, source: 'https://different.example.test/listing' }],
    }],
  };
  const statuses = scoreFixture(expected, output).map(row => row.status);
  assert.equal(statuses[14], 'missing');
});

test('a collapsed lead title matches its own organizer URL', () => {
  const output = {
    query: null,
    window,
    verified: [],
    leadCandidates: [{
      title: 'Unrelated primary title',
      url: 'https://primary.example.test/events/other',
      source: 'https://directory.example.test/listing',
      startsOn: window.from,
      alsoFrom: [{
        title: expected[15].event,
        url: expected[15].urls[0],
        source: 'https://directory.example.test/listing',
      }],
    }],
  };
  const statuses = scoreFixture(expected, output).map(row => row.status);
  assert.equal(statuses[15], 'lead');
});

test('the organizer site root matches a deeper path on that same host', () => {
  const output = {
    query: null,
    window,
    verified: [],
    leadCandidates: [
      { title: expected[9].event, url: 'https://events.example.test', startsOn: window.from },
      { title: expected[10].event, url: 'https://other.example.test/hacks-10', startsOn: window.from },
      { title: expected[11].event, url: 'https://events.example.test/hacks-11-other', startsOn: window.from },
    ],
  };
  const statuses = scoreFixture(expected, output).map(row => row.status);
  assert.equal(statuses[9], 'lead');
  assert.equal(statuses[10], 'missing');
  assert.equal(statuses[11], 'missing');
});

test('a trailing hackathon word does not create a different series', () => {
  const output = {
    query: null,
    window,
    verified: [],
    leadCandidates: [
      { title: `${expected[12].event} Hackathon`, url: expected[12].urls[0], startsOn: window.from },
      { title: 'Hackathon', url: expected[13].urls[0], startsOn: window.from },
    ],
  };
  const statuses = scoreFixture(expected, output).map(row => row.status);
  assert.equal(statuses[12], 'lead');
  assert.equal(statuses[13], 'missing');
});

test('a verified catalog alias identifies the series when its organizer URL matches', () => {
  const output = {
    query: null,
    window,
    verified: [
      {
        name: 'Campus coding weekend',
        aliases: [`${expected[8].event} 2030`],
        organizer: expected[8].urls[0],
        startsOn: window.from,
      },
      {
        name: 'Campus coding weekend',
        aliases: [expected[9].event],
        organizer: 'https://other.example.test/hacks',
        startsOn: window.from,
      },
    ],
    leadCandidates: [],
  };
  const statuses = scoreFixture(expected, output).map(row => row.status);
  assert.equal(statuses[8], 'verified');
  assert.equal(statuses[9], 'missing');
});

test('the normal upcoming CLI result shape can be scored when complete and unfiltered', () => {
  const output = {
    query: null,
    more: false,
    events: verified.map(({ name, organizer, startsOn }) => ({ name, organizer, dates: startsOn })),
    discovery: { window, leadCandidates: [], more: false },
  };
  const scores = scoreCoverage(expected, output, window);
  assert.equal(scores.filter(row => row.status === 'verified').length, 20);
});

test('a verified duplicate with a separate matching source still counts as a lead', () => {
  const output = {
    query: null,
    more: false,
    events: [{
      name: 'Campus Weekend',
      aliases: [`${expected[16].event} 2030`],
      organizer: 'https://organizer.example.test/hack',
      sources: [],
      dates: window.from,
    }],
    discovery: {
      window,
      leadCandidates: [],
      deduplicated: [{
        title: `${expected[16].event} 2030`,
        url: 'https://organizer.example.test/hack',
        source: expected[16].urls[0],
        startsOn: window.from,
        verification: 'lead',
        verifiedId: 'verified-row',
      }],
      more: false,
    },
  };
  const statuses = scoreCoverage(expected, output, window).map(row => row.status);
  assert.equal(statuses[16], 'lead');
});

test('the normal upcoming CLI result must be complete and unfiltered', () => {
  const output = {
    query: null,
    more: false,
    events: verified.map(({ name, organizer, startsOn }) => ({ name, organizer, dates: startsOn })),
    discovery: { window, leadCandidates: [], more: false },
  };
  assert.throws(() => scoreCoverage(expected, { ...output, query: 'Example' }, window), /complete, unfiltered/);
  assert.throws(() => scoreCoverage(expected, { ...output, more: true }, window), /complete, unfiltered/);
  assert.throws(() => scoreCoverage(expected, { ...output, discovery: { ...output.discovery, more: true } }, window), /complete, unfiltered/);
  assert.throws(() => scoreCoverage(expected, { ...output, discovery: { window, leadCandidates: [] } }, window), /complete, unfiltered/);
});

test('legacy result shapes cannot prove completeness or absence of filters', () => {
  const output = { query: null, window, verified, leadCandidates: [] };
  assert.throws(() => scoreCoverage(expected, output, window), /complete, unfiltered/);
  assert.throws(() => scoreCoverage(expected, { ...output, more: false }, window), /complete, unfiltered/);
});

test('a reduced fixture or targeted Finder output cannot pass', () => {
  const output = { query: null, window, verified, leadCandidates: [] };
  assert.throws(() => scoreCoverage(expected.slice(1), output, window), /exactly 20/);
  assert.throws(() => scoreCoverage(expected, { ...output, query: 'Example' }, window), /unfiltered/);
});
