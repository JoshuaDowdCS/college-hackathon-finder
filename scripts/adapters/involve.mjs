import { z } from 'zod';
import { states } from '../../src/model.mjs';
import { fetchText } from './fetch-text.mjs';

const vendorOrigin = 'https://api.presence.io';
const horizonDays = 365;
const descriptionMaxRawLength = 12_000;
const descriptionMaxTextLength = 4_000;
const tenantSlug = z.string().max(63).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const config = z.object({
  id: z.string().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  campusId: z.string().regex(/^\d{4,10}$/),
  campusName: z.string().trim().min(1).max(160),
  providerCampusName: z.string().trim().min(1).max(160).optional(),
  slug: tenantSlug,
  state: z.enum(states),
  timeZone: z.string().max(80),
});
const identity = z.object({
  subdomain: tenantSlug,
  name: z.string().min(1).max(160),
  portalLink: z.url(),
  statusId: z.literal(1),
});
const timestamp = z.iso.datetime({ offset: true });
const event = z.object({
  eventNoSqlId: z.uuid(),
  uri: z.string().max(150).regex(/^[a-z0-9][a-z0-9_-]*$/i),
  subdomain: tenantSlug,
  campusName: z.string().min(1).max(160),
  eventName: z.string().trim().max(160),
  description: z.string().optional(),
  tags: z.array(z.string().trim().max(80)).max(32).optional(),
  startDateTimeUtc: timestamp,
  endDateTimeUtc: timestamp.nullish(),
  hasEventEnded: z.boolean().optional(),
  location: z.string().trim().max(500).nullish(),
});
const eventsPayload = z.array(z.unknown()).max(1500);
const hackathonTitle = /\b(?:hacks?|hack[\s-]*(?:athons?|fests?|days?)|data[\s-]*thons?|build[\s-]*athons?|make[\s-]*athons?|code[\s-]*fests?|[\w-]+hacks)\b/i;
const supportingTitle = /\b(?:info(?:rmation)? session|orientation|workshop|application (?:launch|deadline|window)|applications? (?:open|close)|interest (?:form|meeting)|q\s*&\s*a|(?:history|retrospective)\s+of\s+hackathons?|hackathon\s+(?:history|retrospective))\b/i;
const movedTitle = /^\[?(?:canceled|cancelled|postponed)\b/i;
const descriptionHackathon = /\b(?:hack\s*athons?|hack\s*fests?|hack\s*days?|datathons?|buildathons?|makeathons?|codefests?)\b/i;
const positiveParticipation = /\b(?:join|attend|participate|participation|compete|competition|register|registration|build|create|submit|submissions?|prizes?|awards?|upcoming|this\s+(?:year|weekend|month)|(?:is|are)\s+scheduled\s+(?:for|on)|will\s+be\s+(?:held|scheduled|taking\s+place)|will\s+(?:join|compete|build|create|submit|participate)|come\s+and\s+(?:join|compete|build|create|participate))\b/i;
const teamCompetition = /\b(?:student|students|team|teams|participant|participants)\b.{0,100}\b(?:competition|challenge|contest|hack\s*athons?|hack\s*fests?|hack\s*days?)\b|\b(?:competition|challenge|contest|hack\s*athons?|hack\s*fests?|hack\s*days?)\b.{0,100}\b(?:student|students|team|teams|participant|participants)\b/i;
const retrospectiveContext = /\b(?:history|historical|retrospective)\s+(?:of|about)\s+(?:the\s+)?hack\s*athons?\b|\bhack\s*athons?\s+(?:history|historical|retrospective)\b/i;
const supportingDescription = /\b(?:info(?:rmation)?\s+session|orientation|workshop|applications?\s+(?:open|close|deadline|window)|application\s+(?:launch|deadline|window)|interest\s+(?:form|meeting)|q\s*&\s*a)\b/i;
const topicDiscussionLead = /\b(?:panel|talk|lecture|discussion|seminar|webinar)\b.{0,60}\b(?:about|on|regarding|concerning)\b.{0,60}\b(?<topic>hack\s*athons?)\b/i;
const topicDiscussionTail = /\b(?:about|on|regarding|concerning)\s+(?<topic>hack\s*athons?)\b.{0,60}\b(?:panel|talk|lecture|discussion|seminar|webinar)\b/i;
const hackathonDiscussionCompound = /\bhack\s*athons?\s+(?:panel|talk|lecture|discussion|seminar|webinar)\b|\b(?:panel|talk|lecture|discussion|seminar|webinar)\s+hack\s*athons?\b/i;

function descriptionText(description) {
  if (typeof description !== 'string' || description.length > descriptionMaxRawLength) return '';
  let text = '';
  let inTag = false;
  let quote = '';
  let suppressedTag = '';
  let tag = '';
  for (let i = 0; i < description.length && text.length < descriptionMaxTextLength; i++) {
    const char = description[i];
    if (!inTag && !suppressedTag && description.startsWith('<!--', i)) {
      const end = description.indexOf('-->', i + 4);
      i = end < 0 ? description.length : end + 2;
      text += ' ';
      continue;
    }
    if (!inTag && char === '<') {
      inTag = true;
      quote = '';
      tag = '';
      continue;
    }
    if (inTag) {
      if (quote) {
        if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (char === '>') {
        const closing = /^\s*\//.test(tag);
        const name = tag.match(/^\s*\/?\s*([a-z0-9]+)/i)?.[1]?.toLowerCase();
        if (name === 'script' || name === 'style') suppressedTag = closing ? '' : name;
        if (!suppressedTag) text += ' ';
        inTag = false;
      } else if (tag.length < 32) tag += char;
      continue;
    }
    if (suppressedTag) {
      if (char === '<' && /^<\s*\//.test(description.slice(i, i + 12))) {
        const close = description.slice(i).match(/^<\s*\/\s*(script|style)\s*>/i);
        if (close) {
          suppressedTag = '';
          i += close[0].length - 1;
        }
      }
      continue;
    }
    text += char;
  }
  return text.replace(/&(?:nbsp|#160);/gi, ' ').replace(/&(?:amp|#38);/gi, '&')
    .replace(/&(?:lt|#60);/gi, '<').replace(/&(?:gt|#62);/gi, '>')
    .replace(/&(?:quot|#34);/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ').trim();
}

function descriptionQualifies(description) {
  const text = descriptionText(description);
  if (!text) return false;
  // Keep the hackathon reference, event context, and exclusions together so
  // unrelated sentences in one description cannot qualify each other.
  return text.split(/[.!?;\n]+|,\s*\b(?:and|but|or)\b/i).some(clause => descriptionHackathon.test(clause) &&
    !retrospectiveContext.test(clause) && !supportingDescription.test(clause) &&
    !hackathonDiscussionCompound.test(clause) && !isTopicDiscussion(clause) &&
    (positiveParticipation.test(clause) || teamCompetition.test(clause)));
}

function isTopicDiscussion(clause) {
  const firstHackathon = /\bhack\s*athons?\b/i.exec(clause);
  if (!firstHackathon) return false;
  const discussion = topicDiscussionLead.exec(clause) ?? topicDiscussionTail.exec(clause);
  if (!discussion) return false;
  const topicIndex = discussion.index + discussion[0].indexOf(discussion.groups.topic);
  return topicIndex === firstHackathon.index;
}

function normalizedName(value) {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function subtractUtcCalendarYear(date) {
  const year = date.getUTCFullYear() - 1;
  const month = date.getUTCMonth();
  const day = Math.min(date.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
}

export function makeInvolveSource(configuration, { fetchSource = fetchText } = {}) {
  const { id, campusId, campusName, providerCampusName = campusName, slug, state, timeZone } = config.parse(configuration);
  const campusKey = normalizedName(providerCampusName);
  if (!campusKey) throw new Error('Invalid Involve campus name');
  const portal = `https://${slug}.presence.io`;
  const identityUrl = new URL(`/${slug}/v1/app/campus`, vendorOrigin).href;
  const url = new URL(`/${slug}/v1/events`, vendorOrigin).href;
  const dateFormat = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const localDate = date => dateFormat.format(date);

  return {
    id,
    url,
    campusId,
    campusName,
    allowEmpty: true,
    async fetchLeads(now = new Date()) {
      let campusResponse;
      try {
        campusResponse = await fetchSource(identityUrl, { timeoutMs: 5000 });
      } catch (error) {
        if (/\bHTTP 404\b/.test(String(error?.message ?? error))) return { leads: [], unsupported: true };
        throw error;
      }
      const campus = identity.parse(JSON.parse(campusResponse));
      if (campus.subdomain !== slug || normalizedName(campus.name) !== campusKey ||
          new URL(campus.portalLink).href !== `${portal}/`) {
        throw new Error('Involve campus identity does not match configuration');
      }

      const today = localDate(now);
      const utcToday = now.toISOString().slice(0, 10);
      const previousYearStart = subtractUtcCalendarYear(now);
      const through = new Date(Date.parse(`${today}T00:00:00Z`) + horizonDays * 86_400_000)
        .toISOString().slice(0, 10);
      const rows = eventsPayload.parse(JSON.parse(await fetchSource(url, { timeoutMs: 5000 })));
      const leads = new Map();
      const withdrawnIds = new Set();

      for (const raw of rows) {
        const { data } = event.safeParse(raw);
        if (!data || data.subdomain !== slug || normalizedName(data.campusName) !== campusKey ||
            (!hackathonTitle.test(data.eventName) &&
              !(data.tags ?? []).some(tag => hackathonTitle.test(tag)) &&
              !descriptionQualifies(data.description)) ||
            supportingTitle.test(data.eventName)) continue;

        const leadId = `${id}-${data.eventNoSqlId.toLowerCase()}`;
        if (movedTitle.test(data.eventName)) {
          withdrawnIds.add(leadId);
          continue;
        }

        const start = new Date(data.startDateTimeUtc);
        const startsOn = localDate(start);
        const startsOnUtc = start.toISOString().slice(0, 10);
        const isPriorYear = startsOnUtc >= previousYearStart && startsOnUtc < utcToday;
        if ((data.hasEventEnded && startsOnUtc >= utcToday) ||
            (!isPriorYear && startsOn < today) || startsOn >= through) continue;
        const end = data.endDateTimeUtc ? new Date(data.endDateTimeUtc) : null;
        if (end && end < start) continue;

        const sourceUrl = new URL(`/event/${data.uri}`, portal).href;
        leads.set(leadId, {
          id: leadId,
          title: data.eventName,
          state,
          sourceUrl,
          notes: 'Campus Involve calendar lead. Confirm dates and eligibility with the organizer.',
          details: {
            startsOn,
            endsOn: end ? localDate(end) : null,
            location: data.location && !/^https?:\/\//i.test(data.location) ? data.location : null,
            organizerCandidate: sourceUrl,
            eventIdentity: true,
          },
        });
      }
      return {
        leads: [...leads.values()].filter(lead => !withdrawnIds.has(lead.id)),
        withdrawnIds: [...withdrawnIds],
      };
    },
  };
}
