import tzlookup from '@photostructure/tz-lookup';
import { isIP } from 'node:net';

const timezoneByState = Object.freeze({
  AL: 'America/Chicago', AR: 'America/Chicago', CA: 'America/Los_Angeles', CO: 'America/Denver',
  CT: 'America/New_York', DE: 'America/New_York', DC: 'America/New_York', GA: 'America/New_York',
  HI: 'Pacific/Honolulu', IL: 'America/Chicago', IA: 'America/Chicago', LA: 'America/Chicago',
  ME: 'America/New_York', MD: 'America/New_York', MA: 'America/New_York', MN: 'America/Chicago',
  MS: 'America/Chicago', MT: 'America/Denver', NH: 'America/New_York', NJ: 'America/New_York',
  NM: 'America/Denver', NY: 'America/New_York', NC: 'America/New_York', OH: 'America/New_York',
  OK: 'America/Chicago', PA: 'America/New_York', RI: 'America/New_York', SC: 'America/New_York',
  UT: 'America/Denver', VT: 'America/New_York', VA: 'America/New_York', WV: 'America/New_York',
  WI: 'America/Chicago', WY: 'America/Denver',
});

function campusTimeZone(campus) {
  const latitude = Number(campus.latitude);
  const longitude = Number(campus.longitude);
  if (campus.latitude !== null && campus.latitude !== undefined &&
      campus.longitude !== null && campus.longitude !== undefined &&
      Number.isFinite(latitude) && Number.isFinite(longitude) &&
      latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180) {
    try {
      const timeZone = tzlookup(latitude, longitude);
      new Intl.DateTimeFormat('en-US', { timeZone });
      return timeZone;
    } catch {}
  }
  return timezoneByState[campus.state] ?? null;
}

function campusSite(homepage) {
  try {
    const raw = /^[a-z][a-z0-9+.-]*:\/\//i.test(homepage) ? homepage : `https://${homepage}`;
    const authority = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/, 1)[0];
    if (authority.includes(':') || authority.includes('@')) return null;
    const input = new URL(raw);
    if (!['https:', 'http:'].includes(input.protocol) || input.port || input.username || input.password) return null;
    const host = input.hostname.toLowerCase();
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host) ||
        !/^[a-z]{2,63}$/.test(host.split('.').at(-1))) return null;
    if (isIP(host)) return null;
    if (/\.(?:local|localhost|internal|invalid|test|example|onion)$/i.test(host)) return null;
    const isEdu = host.endsWith('.edu') && host !== 'edu';
    const labels = host.split('.');
    const slug = isEdu ? labels.at(-2) : host;
    return { slug, origin: `https://${host}${isEdu ? '/' : input.pathname}`, isNonEdu: !isEdu, hostIdentity: host };
  } catch { return null; }
}

function campusRows(campuses) {
  return campuses.flatMap(campus => {
    const site = campusSite(campus.homepage ?? '');
    if (!site) return [];
    return [{ campusId: campus.id, campusName: campus.name, state: campus.state, institutionType: campus.institution_type, homepage: campus.homepage, ...site, timeZone: campusTimeZone(campus) }];
  });
}

function uniqueHostRows(rows) {
  const hostCounts = new Map();
  for (const row of rows) hostCounts.set(row.hostIdentity, (hostCounts.get(row.hostIdentity) ?? 0) + 1);
  return rows.filter(row => hostCounts.get(row.hostIdentity) === 1);
}

function validCampusRows(rows) {
  return rows.filter(row => row.timeZone &&
      /^\d{4,10}$/.test(row.campusId) && row.campusName?.trim() &&
      row.campusName.length <= 160 &&
      (row.institutionType === 'two-year' || row.institutionType === 'four-year'));
}

function interleaveCampusLevels(eligible) {
  const byType = new Map(['two-year', 'four-year'].map(type => [type,
    eligible.filter(row => row.institutionType === type).sort((a, b) => a.campusId.localeCompare(b.campusId)),
  ]));

  const byHostClass = rows => {
    const buckets = [
      rows.filter(row => !row.isNonEdu),
      rows.filter(row => row.isNonEdu),
    ];
    const indices = [0, 0];
    const ordered = [];
    while (ordered.length < rows.length) {
      const next = buckets.map((bucket, index) => ({
        index,
        row: bucket[indices[index]],
        midpoint: bucket[indices[index]] ? (indices[index] + 0.5) / bucket.length : Infinity,
      })).filter(item => item.row);
      if (!next.length) break;
      next.sort((a, b) => a.midpoint - b.midpoint || a.index - b.index ||
        a.row.campusId.localeCompare(b.row.campusId));
      const selected = next[0];
      ordered.push(selected.row);
      indices[selected.index] += 1;
    }
    return ordered;
  };
  for (const [type, rows] of byType) byType.set(type, byHostClass(rows));

  // Interleave IPEDS levels so a full 100-campus cohort cannot be consumed by
  // one level before the other is reached. Within each level, the host classes
  // are proportionally interleaved so the initial pilot represents the source
  // population. Start with the level whose first campus ID sorts first.
  const firstType = byType.get('two-year')[0]?.campusId.localeCompare(byType.get('four-year')[0]?.campusId ?? '\uffff') <= 0
    ? 'two-year' : 'four-year';
  const types = [firstType, firstType === 'two-year' ? 'four-year' : 'two-year'];
  const indices = new Map(types.map(type => [type, 0]));
  const ordered = [];
  while (ordered.length < eligible.length) {
    let progressed = false;
    for (const type of types) {
      const index = indices.get(type);
      const row = byType.get(type)[index];
      if (!row) continue;
      ordered.push(row);
      indices.set(type, index + 1);
      progressed = true;
    }
    if (!progressed) break;
  }
  return ordered;
}

export function listCampusDiscoveryCandidates(campuses) {
  return interleaveCampusLevels(uniqueHostRows(validCampusRows(campusRows(campuses))));
}

export function listCampusInvolveCandidates(campuses) {
  const rows = campusRows(campuses).filter(row => !row.isNonEdu);
  const slugCounts = new Map();
  for (const row of rows) slugCounts.set(row.slug, (slugCounts.get(row.slug) ?? 0) + 1);
  const eligible = validCampusRows(rows).filter(row => slugCounts.get(row.slug) === 1);
  return interleaveCampusLevels(eligible);
}

export function campusLocalistOrigins(homepage) {
  const site = campusSite(homepage ?? '');
  if (site?.isNonEdu) return [];
  if (!site) return [];
  const host = new URL(site.origin).hostname.replace(/^www\./i, '');
  const base = host.replace(/^(?:events|calendar)\./i, '');
  return [...new Set([host, base, `events.${base}`, `calendar.${base}`])]
    .map(hostname => `https://${hostname}/`);
}

export function selectCampusInvolveCandidates(campuses, { offset = 0, limit = 25 } = {}) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new RangeError('Invalid campus discovery window');
  return listCampusInvolveCandidates(campuses).slice(offset, offset + limit);
}

export function countCampusInvolveCandidates(campuses) {
  return listCampusInvolveCandidates(campuses).length;
}

const campusCalendarRetryBaseMs = 20 * 60 * 60 * 1000;
const campusCalendarRetryMaximumMs = 7 * 24 * 60 * 60 * 1000;

export function campusCalendarRetryDelayMs(state) {
  const failures = Number(state?.consecutive_failures);
  if (!Number.isSafeInteger(failures) || failures < 1) return campusCalendarRetryBaseMs;
  return Math.min(campusCalendarRetryMaximumMs,
    campusCalendarRetryBaseMs * (2 ** Math.min(failures - 1, 20)));
}

export function campusCalendarAttemptIsCoolingDown(state, now = new Date()) {
  if (!state?.last_attempt) return false;
  const attemptedAt = new Date(state.last_attempt).getTime();
  if (!Number.isFinite(attemptedAt) || !Number.isFinite(now.getTime())) return false;
  const delay = state.error === 'unsupported'
    ? state.last_success ? campusCalendarRetryMaximumMs : campusCalendarRetryBaseMs
    : state.error ? campusCalendarRetryDelayMs(state) : campusCalendarRetryBaseMs;
  return now.getTime() - attemptedAt < delay;
}

export function selectCampusCalendarRetries(campuses, health, prefix, { now = new Date(), limit = 8, sourceIdFor } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new RangeError('Invalid calendar retry limit');
  const nowMs = now.getTime();
  return campuses.flatMap(campus => {
    const state = health.get(sourceIdFor ? sourceIdFor(campus) : `${prefix}-${campus.campusId}`);
    if (!state?.last_attempt) return [];
    const attemptedAt = new Date(state.last_attempt).getTime();
    if (!Number.isFinite(attemptedAt) || campusCalendarAttemptIsCoolingDown(state, now)) return [];
    if (state.error === 'unsupported') {
      return state.last_success && nowMs - attemptedAt >= campusCalendarRetryMaximumMs ? [{ campus, attemptedAt }] : [];
    }
    if (state.last_success || state.error) return [{ campus, attemptedAt }];
    return [];
  }).sort((a, b) => a.attemptedAt - b.attemptedAt || a.campus.campusId.localeCompare(b.campus.campusId) ||
    String(a.campus.variant ?? '').localeCompare(String(b.campus.variant ?? '')))
    .slice(0, limit).map(item => item.campus);
}

export const campusInvolveBatchSize = 100;
export const campusInvolveConfirmedLimit = 8;
