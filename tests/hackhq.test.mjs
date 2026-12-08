import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHackHq } from '../scripts/adapters/hackhq.mjs';

const listing = {
  id: '6b2717f2-3e5b-4fc7-982b-cd93e02c7ab5',
  title: 'Fixture College Hacks',
  url: 'https://fixturehacks.org/',
  locations: ['Online', 'Example City, CA'],
  source: 'organizer-site',
  active: true,
  is_visible: true,
  startDate: '2027-02-01',
  endDate: '2027-02-02',
};
const parse = records => parseHackHq(JSON.stringify(records), '2027-01-01');

test('HackHQ provides dated U.S. leads without promoting directory verification', () => {
  assert.deepEqual(parse([listing, listing]).leads, [{
    id: 'hackhq-' + listing.id,
    title: listing.title,
    state: 'CA',
    notes: 'HackHQ directory lead. Check campus affiliation, dates and eligibility with the organizer.',
    details: {
      startsOn: '2027-02-01', endsOn: '2027-02-02',
      location: 'Example City, CA', organizerCandidate: listing.url,
    },
  }]);
});

test('HackHQ skips unsupported or stale rows and treats an unrecognized feed as a failure', () => {
  assert.deepEqual(parse([
    { ...listing, locations: ['Toronto, ON'] },
    { ...listing, startDate: null },
    { ...listing, startDate: '2026-01-01', endDate: null },
    { ...listing, endDate: '2027-01-31' },
    { ...listing, active: false },
    { ...listing, source: 'Devpost' },
  ]), { leads: [], withdrawnIds: [] });
  assert.deepEqual(parse([{ ...listing, source: 'Devpost' }]), { leads: [], withdrawnIds: [] });
  assert.throws(() => parse([{ unrelated: true }]), /Unrecognized/);
  assert.throws(() => parse([]));
});

test('HackHQ preserves explicit withdrawals even if duplicate active rows exist', () => {
  assert.deepEqual(parse([listing, {
    id: listing.id, source: listing.source, is_visible: false,
  }]), { leads: [], withdrawnIds: ['hackhq-' + listing.id] });
  assert.deepEqual(parse([{ ...listing, state: 'postponed' }]), {
    leads: [], withdrawnIds: ['hackhq-' + listing.id],
  });
});

test('HackHQ normalizes cancellation state case and applies withdrawals by exact ID', () => {
  for (const state of ['Canceled', 'CANCELLED', 'pOsTpOnEd']) {
    assert.deepEqual(parse([listing, { ...listing, state }]), {
      leads: [], withdrawnIds: ['hackhq-' + listing.id],
    });
  }

  const otherId = 'a5c5ba43-0c7b-4b9c-8355-0436cd998cc8';
  const result = parse([
    listing,
    { ...listing, id: otherId },
    { ...listing, state: 'cAnCeLeD' },
  ]);
  assert.deepEqual(result, {
    leads: [{
      id: 'hackhq-' + otherId,
      title: listing.title,
      state: 'CA',
      notes: 'HackHQ directory lead. Check campus affiliation, dates and eligibility with the organizer.',
      details: {
        startsOn: '2027-02-01', endsOn: '2027-02-02',
        location: 'Example City, CA', organizerCandidate: listing.url,
      },
    }],
    withdrawnIds: ['hackhq-' + listing.id],
  });
});
