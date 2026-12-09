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

test('HackHQ skips unsupported or out-of-window rows and treats an unrecognized feed as a failure', () => {
  assert.deepEqual(parse([
    { ...listing, locations: ['Toronto, ON'] },
    { ...listing, startDate: null },
    { ...listing, startDate: '2025-01-01', endDate: null },
    { ...listing, startDate: '2028-01-01' },
    { ...listing, active: false, startDate: '2028-01-01' },
    { ...listing, source: 'Devpost' },
  ]), { leads: [], withdrawnIds: [] });
  assert.deepEqual(parse([{ ...listing, source: 'Devpost' }]), { leads: [], withdrawnIds: [] });
  assert.throws(() => parse([{ unrelated: true }]), /Unrecognized/);
  assert.throws(() => parse([]));
});

test('HackHQ uses a UTC rolling window and retains inactive ended editions', () => {
  const start = { ...listing, active: false, startDate: '2026-12-08', endDate: '2026-12-09' };
  const result = parse([start, { ...listing, id: '5e18f18e-f5b0-49ae-9ea4-bd150ac9876c', startDate: '2025-12-07' },
    { ...listing, id: '7d5b58ef-c1a1-4da9-a82c-90f966c1a114', startDate: '2027-12-09' }]);
  assert.deepEqual(result.leads.map(row => row.id), ['hackhq-' + listing.id]);
  assert.equal(result.leads[0].details.startsOn, '2026-12-08');
  assert.deepEqual(result.withdrawnIds, []);
});

test('HackHQ clamps leap-day coverage bounds to the last valid target day', () => {
  const leapDayParse = records => parseHackHq(JSON.stringify(records), '2024-02-29');
  const from = { ...listing, startDate: '2023-02-28', endDate: null };
  const through = { ...listing, id: '5e18f18e-f5b0-49ae-9ea4-bd150ac9876c', startDate: '2025-02-28', endDate: null };
  const before = { ...listing, id: '7d5b58ef-c1a1-4da9-a82c-90f966c1a114', startDate: '2023-02-27', endDate: null };
  const after = { ...listing, id: 'd3a5dbe8-9f3f-4c9c-9ccf-e8f9df8d250a', startDate: '2025-03-01', endDate: null };
  assert.deepEqual(leapDayParse([from, through, before, after]).leads.map(row => row.details.startsOn), [from.startDate, through.startDate]);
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
