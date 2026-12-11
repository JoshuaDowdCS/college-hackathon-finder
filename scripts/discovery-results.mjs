import { publicUrl } from '../src/model.mjs';
import { normalizeSource } from '../src/source-url.mjs';

function day(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  if (!match) return null;
  const date = new Date(`${match[1]}T00:00:00Z`);
  return Number.isNaN(date.valueOf()) || date.toISOString().slice(0,10) !== match[1] ? null : match[1];
}

function archiveCandidate(row) {
  const details = row.details ?? {};
  const startsOn = day(details.startsOn ?? details.starts_on ?? details.startDate ?? details.start_date ?? details.directoryStart);
  const endsOn = day(details.endsOn ?? details.ends_on ?? details.endDate ?? details.end_date);
  const organizerUrl = publicUrl.safeParse(details.organizerCandidate).success
    ? details.organizerCandidate
    : null;
  return {
    id:row.id,
    kind:'archive-lead',
    verification:'lead',
    title:row.title,
    startsOn,
    endsOn,
    location:details.location ?? row.state ?? null,
    url:organizerUrl ?? row.source_url,
    source:row.source_url,
    organizerUrl,
    preserveFragment: Boolean(details.eventFragment),
    eventIdentity: details.eventIdentity === true || Boolean(details.eventFragment),
    ...(typeof details.seriesKey === 'string' ? { seriesKey:details.seriesKey } : {}),
    ...(details.undatedSeries === true ? { undatedSeries:true } : {}),
    note:row.notes,
  };
}

function canonical(value, preserveFragment = false) {
  if (typeof value !== 'string') return null;
  try { return normalizeSource(value, { preserveFragment }); } catch { return null; }
}

function titleKey(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g,' ') : '';
}

function eventSpecificUrl(value) {
  try {
    const url = new URL(value);
    const path = url.pathname.toLowerCase().replace(/\/+$/, '');
    return /^\/(?:event|events)\/(?:\d+|[a-z0-9_-]+-\d+)$/i.test(path);
  } catch { return false; }
}

const aliasLimit = 25;

function eventKey(url, startsOn, preserveFragment = false) {
  const normalized = canonical(url, preserveFragment);
  return normalized && startsOn ? `${normalized}|${startsOn}` : null;
}

function sourceIdentityKey(url, startsOn, title) {
  const key = eventKey(url, startsOn, true);
  const normalizedTitle = titleKey(title);
  return key && normalizedTitle ? `${key}|${normalizedTitle}` : null;
}

function isDirectoryRow(candidate) {
  return candidate.id.startsWith('hackathon-listings-') ||
    candidate.id.startsWith('collegiate-hackathons-');
}

export function combineDiscovery({verified,archiveLeads,from,through}) {
  const dated = [];
  const undatedSeriesByKey = new Map();
  let undatedArchiveLeads = 0;
  const candidates = archiveLeads.map(archiveCandidate);
  const datedSeriesKeys = new Set(candidates
    .filter(candidate => candidate.seriesKey && candidate.startsOn &&
      (!from || candidate.startsOn >= from) && (!through || candidate.startsOn <= through))
    .map(candidate => candidate.seriesKey));
  for (const candidate of candidates) {
    if (!candidate.startsOn) {
      if (candidate.undatedSeries === true) {
        const key = candidate.seriesKey ?? candidate.id;
        if (datedSeriesKeys.has(key)) continue;
        const { organizerUrl, preserveFragment, eventIdentity, ...visibleCandidate } = candidate;
        const existing = undatedSeriesByKey.get(key);
        if (existing) existing.alsoFrom.push({ id:candidate.id, source:candidate.source, url:candidate.url });
        else undatedSeriesByKey.set(key, { ...visibleCandidate, alsoFrom:[] });
        continue;
      }
      undatedArchiveLeads++;
      continue;
    }
    if ((!from || candidate.startsOn >= from) && (!through || candidate.startsOn <= through)) dated.push(candidate);
  }
  const archiveDatedLeads = dated.length;
  const confirmedEvents = new Map();
  for (const event of verified) {
    for (const link of [event.organizer ?? event.organizer_url,...(event.sources ?? []).map(item => item.url)]) {
      for (const preserveFragment of [false, true]) {
        const key = eventKey(link,event.startsOn,preserveFragment);
        if (key) {
          const matches = confirmedEvents.get(key) ?? [];
          if (!matches.includes(event)) matches.push(event);
          confirmedEvents.set(key,matches);
        }
      }
    }
  }
  const leads = [];
  const duplicates = [];
  const distinctByEvent = new Map();
  const distinctBySourceIdentity = new Map();
  let deduplicatedAgainstVerified = 0;
  for (const candidate of dated) {
    const organizer = canonical(candidate.organizerUrl,candidate.preserveFragment);
    const source = canonical(candidate.source,candidate.preserveFragment);
    const sameSpecificUrl = organizer && organizer === source &&
      (candidate.eventIdentity || eventSpecificUrl(organizer));
    const sameDirectoryOrganizer = organizer && organizer === source && isDirectoryRow(candidate);
    const organizerKey = organizer && (organizer !== source || sameSpecificUrl || sameDirectoryOrganizer)
      ? eventKey(organizer,candidate.startsOn,candidate.preserveFragment) : null;
    const identityUrls = [...new Set([organizer,source].filter(Boolean))];
    const candidates = new Set();
    const eventKeys = new Set(identityUrls.map(url => `${url}|${candidate.startsOn}`));
    if (organizerKey) eventKeys.add(organizerKey);
    for (const key of eventKeys) for (const event of confirmedEvents.get(key) ?? []) candidates.add(event);
    const candidateTitle = titleKey(candidate.title);
    const exactMatches = [...candidates].filter(event =>
      candidateTitle && (titleKey(event.name) === candidateTitle ||
        (Array.isArray(event.aliases) && event.aliases.some(alias => titleKey(alias) === candidateTitle))),
    );
    const organizerMatches = organizerKey ? confirmedEvents.get(organizerKey) ?? [] : [];
    const verified = exactMatches.length === 1 ? exactMatches[0] :
      exactMatches.length === 0 && organizerMatches.length === 1 ? organizerMatches[0] : null;
    const verifiedId = verified?.id;
    if (verifiedId) {
      const title = typeof candidate.title === 'string' ? candidate.title.trim() : '';
      const aliases = Array.isArray(verified.aliases) ? verified.aliases : [];
      const sameTitle = !title || titleKey(title) === titleKey(verified.name) ||
        aliases.some(alias => titleKey(alias) === titleKey(title));
      if (sameTitle || aliases.length < aliasLimit) {
        if (title && !sameTitle) verified.aliases = [...aliases, title];
        deduplicatedAgainstVerified++;
        duplicates.push({id:candidate.id,title:candidate.title,url:candidate.url,source:candidate.source,startsOn:candidate.startsOn,verification:'lead',verifiedId,reason:'same canonical URL and start date'});
        continue;
      }
      // Keep an overflow title as a scoreable lead instead of losing its identity.
    }
    const identityKeys = identityUrls.map(url => sourceIdentityKey(url,candidate.startsOn,candidate.title)).filter(Boolean);
    const existing = (organizerKey && distinctByEvent.get(organizerKey)) ??
      identityKeys.map(key => distinctBySourceIdentity.get(key)).find(Boolean);
    if (existing) {
      existing.alsoFrom.push({id:candidate.id,kind:candidate.kind,title:candidate.title,url:candidate.url,source:candidate.source});
      duplicates.push({id:candidate.id,title:candidate.title,verification:'lead',leadId:existing.id,reason:'same canonical URL and start date'});
      continue;
    }
    const {organizerUrl, preserveFragment, eventIdentity, ...visibleCandidate} = candidate;
    const lead = {...visibleCandidate,alsoFrom:[]};
    leads.push(lead);
    if (organizerKey) distinctByEvent.set(organizerKey,lead);
    for (const key of identityKeys) distinctBySourceIdentity.set(key,lead);
  }
  leads.sort((a,b) => a.startsOn.localeCompare(b.startsOn) || a.title.localeCompare(b.title));

  return {
    window:{from,through},
    counts:{
      verified:verified.length,
      archiveDatedLeads,
      undatedArchiveLeads,
      undatedSeriesCandidates:undatedSeriesByKey.size,
      deduplicatedAgainstVerified,
      deduplicatedWithinLeads:duplicates.filter(item => item.leadId).length,
      distinctLeadCandidates:leads.length,
      uniqueInWindow:verified.length+leads.length,
    },
    verified,
    leadCandidates:leads,
    undatedSeries:[...undatedSeriesByKey.values()].sort((a,b) => a.title.localeCompare(b.title)),
    deduplicated:duplicates,
  };
}
