import { createHash } from 'node:crypto';
import { normalizeSource } from '../../src/source-url.mjs';
import { publicUrl, states } from '../../src/model.mjs';
import { fetchPublicCalendarText, fetchPublicCampusPageText } from './fetch-text.mjs';
import { readEventPageMarkup } from './event-page-markup.mjs';

const sourceIdSchema = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const campusIdSchema = /^\d{4,10}$/;
const titleMatch = /\b(?:hacks?|hack[\s-]*(?:athons?|fests?|days?)|data[\s-]*thons?|build[\s-]*athons?|make[\s-]*athons?|code[\s-]*fests?|[\w-]+hacks)\b/i;
const supportTitle = /\b(?:information session|orientation|workshop|applications? (?:open|close|deadline|window)|interest (?:form|meeting)|q\s*&\s*a)\b/i;
const descriptionSupport = /\b(?:support|information\s+session|info\s+session|workshop|application(?:s|\s+(?:open|close|deadline|window))?|history|retrospective|recap|past\s+event|previous\s+year|last\s+year)\b/i;
const descriptionNegation = /\b(?:no|not|isn't|is\s+not|never)\s+(?:(?:a|an|the)\s+)?(?:hacks?|hack[\s-]*(?:athons?|fests?|days?)|data[\s-]*thons?|build[\s-]*athons?|make[\s-]*athons?|code[\s-]*fests?|[\w-]+hacks)\b/i;
const descriptionRecurring = /\b(?:hack(?:athon|fest|day)|data[\s-]*thon|build[\s-]*athon|make[\s-]*athon|code[\s-]*fest|[\w-]+hack)\b[^,.!?;\n]{0,64}\b(?:weekly|biweekly|monthly|quarterly|annually|recurring|ongoing|every\s+(?:week|month|quarter|year|semester))\b|\b(?:weekly|biweekly|monthly|quarterly|annually|recurring|ongoing|every\s+(?:week|month|quarter|year|semester))\b[^,.!?;\n]{0,64}\b(?:hack(?:athon|fest|day)|data[\s-]*thon|build[\s-]*athon|make[\s-]*athon|code[\s-]*fest|[\w-]+hack)\b|\b(?:hack(?:athon|fest|day)\s+(?:club|society|series)|(?:club|society|series)\s+(?:for|of|about)\s+hack(?:athons?|fests?|days?))\b/i;
const eventContext = /\b(?:join|participat\w*|compete\w*|competition|build|create|make|team|teams|challenge|attend|register|collaborat\w*|innovate\w*)\b/i;
const movedTitle = /^\s*\[?(?:canceled|cancelled|postponed)\b/i;
const maxFeeds = 3;
const maxCampusPages = 2;
const maxYearlyOccurrences = 8;
const syndicationDescriptionMaxRawLength = 12_000;
const syndicationDescriptionMaxTextLength = 2_048;
const syndicationNote = 'Campus public event feed lead. Confirm event details with the organizer.';
const eventPageNote = 'Campus event page lead. Confirm event details with the organizer.';

function schemaItemtype(type, name) {
  try {
    const parsed = new URL(type);
    return ['http:', 'https:'].includes(parsed.protocol) && parsed.hostname === 'schema.org' &&
      !parsed.port && !parsed.username && !parsed.password && parsed.pathname === `/${name}` &&
      !parsed.search && !parsed.hash;
  } catch { return false; }
}

function baseHost(hostname) {
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+edu$/i.test(hostname)) return null;
  const labels = hostname.toLowerCase().replace(/^(?:www|events|calendar)\./, '').split('.');
  return labels.slice(-2).join('.');
}

function campusHostIdentity(hostname) {
  const eduBase = baseHost(hostname);
  if (eduBase) return eduBase;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(hostname) ||
      /\.onion$/i.test(hostname)) return null;
  const valid = publicUrl.safeParse(`https://${hostname}/`);
  return valid.success ? hostname.toLowerCase() : null;
}

function isCampusHost(hostname, identity) {
  if (!identity) return false;
  return baseHost(hostname) === identity
    ? (hostname.toLowerCase() === identity || hostname.toLowerCase().endsWith(`.${identity}`))
    : hostname.toLowerCase() === identity;
}

function hasExplicitPort(value) {
  const authority = String(value).replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/, 1)[0];
  return authority.includes(':');
}

function decodeHtml(value) {
  return value.replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'");
}

function attributes(tag) {
  const result = new Map();
  const matcher = /([a-z_:][-a-z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gi;
  for (const match of tag.matchAll(matcher)) result.set(match[1].toLowerCase(), decodeHtml(match[2] ?? match[3] ?? match[4] ?? ''));
  return result;
}

function* anchorTags(markup, maxLabelLength) {
  const anchors = /<a\b[^>]*>/gi;
  for (const match of markup.matchAll(anchors)) {
    const tag = match[0];
    const contentStart = match.index + tag.length;
    const boundary = /<a\b|<\/a\s*>/gi;
    boundary.lastIndex = contentStart;
    const end = boundary.exec(markup);
    const nestedAnchor = end?.[0].toLowerCase().startsWith('<a');
    const labelEnd = Math.min(end?.index ?? markup.length, contentStart + maxLabelLength);
    const hasOuterAnchor = markup.slice(0, match.index).lastIndexOf('<a') > markup.slice(0, match.index).lastIndexOf('</a');
    yield { tag, label: nestedAnchor || hasOuterAnchor ? '' : markup.slice(contentStart, labelEnd), index: match.index };
  }
}

function referencedAccessibleLabels(markup, requestedIds, maxLabelLength = 512) {
  if (!requestedIds.size) return new Map();
  const labels = new Map();
  const stack = [];
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const token = /<!--[\s\S]*?-->|<![^>]*>|<\/?[a-z][^>]*>|[^<]+/gi;
  let count = 0;
  for (const match of markup.matchAll(token)) {
    if (++count > 100_000) break;
    const raw = match[0];
    if (raw.startsWith('<!--') || raw.startsWith('<!')) continue;
    if (raw.startsWith('</')) {
      const name = /^<\/\s*([a-z][a-z0-9:-]*)\s*>$/i.exec(raw)?.[1]?.toLowerCase();
      if (name && stack.at(-1)?.name === name) stack.pop();
      continue;
    }
    if (raw.startsWith('<')) {
      const name = /^<\s*([a-z][a-z0-9:-]*)\b/i.exec(raw)?.[1]?.toLowerCase();
      if (!name) continue;
      const attrs = attributes(raw);
      const id = attrs.get('id');
      const target = id && requestedIds.has(id) && !labels.has(id) ? { id, text: '' } : null;
      if (target) labels.set(id, target);
      const parentSkip = stack.some(item => item.skipText);
      if (!voidTags.has(name) && !/\/\s*>$/.test(raw)) {
        if (stack.length >= 128) break;
        stack.push({ name, target, skipText: parentSkip || name === 'script' || name === 'style' });
      }
      continue;
    }
    if (stack.some(item => item.skipText)) continue;
    const text = decodeHtml(raw).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    for (const item of stack) {
      if (item.target && item.target.text.length < maxLabelLength) {
        item.target.text = `${item.target.text} ${text}`.trim().slice(0, maxLabelLength);
      }
    }
  }
  return new Map([...labels].map(([id, item]) => [id, item.text]));
}

function ariaLabelledBy(attrs, labels) {
  return (attrs.get('aria-labelledby') ?? '').trim().split(/\s+/).slice(0, 8)
    .map(id => labels.get(id) ?? '').filter(Boolean).join(' ').slice(0, 512);
}

function directFeed(url, type, candidateHost, { explicitIcal = false } = {}) {
  const base = campusHostIdentity(candidateHost);
  const host = url.hostname.toLowerCase();
  const sameCampus = isCampusHost(host, base);
  const isGoogleHost = host === 'calendar.google.com';
  const is25LiveHost = host === '25livepub.collegenet.com';
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      (!sameCampus && !isGoogleHost && !is25LiveHost)) return null;

  if (is25LiveHost) {
    const publishedCalendar = /^\/calendars\/([a-z0-9_-]{1,100})(?:\.(?:ics|rss|xml))?$/i.exec(url.pathname);
    if (!publishedCalendar) return null;
    return new URL(`/calendars/${publishedCalendar[1]}.ics`, 'https://25livepub.collegenet.com').href;
  }

  if (isGoogleHost) return null;

  const hasIcalPath = /\.(?:ics|ical|ifb)$/i.test(url.pathname) || /(?:^|\/)(?:ical|ics)(?:\/|$)/i.test(url.pathname);
  const query = [...url.searchParams.entries()];
  const hasIcalQuery = query.length > 0 && query.every(([key, value]) =>
    ['format', 'output'].includes(key.toLowerCase()) && /^(?:ical|ics)$/i.test(value));
  return hasIcalPath || hasIcalQuery || /text\/calendar/i.test(type) || (explicitIcal && sameCampus)
    ? new URL(url.pathname, url.origin).href : null;
}

function* directFeeds(url, type, candidateHost, options) {
  if (url.hostname.toLowerCase() === 'calendar.google.com' && /^\/calendar\/embed\/?$/.test(url.pathname)) {
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return;
    for (const calendarId of url.searchParams.getAll('src')) {
      if (!calendarId || calendarId === '.' || calendarId === '..') continue;
      yield new URL(`/calendar/ical/${encodeURIComponent(calendarId)}/public/basic.ics`, 'https://calendar.google.com').href;
    }
    return;
  }
  const feed = directFeed(url, type, candidateHost, options);
  if (feed) yield feed;
}

export function discoverCalendarFeeds(markup, homepage, { limit = maxFeeds } = {}) {
  if (typeof markup !== 'string' || markup.length > 2_000_000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4) {
    throw new Error('Invalid campus calendar page');
  }
  const page = new URL(publicUrl.parse(homepage));
  if (page.protocol !== 'https:' || !campusHostIdentity(page.hostname)) throw new Error('Invalid campus homepage');
  const feeds = new Set();
  const candidates = [...markup.matchAll(/<(?:link|iframe|source)\b[^>]*>/gi)]
    .map(match => ({ tag: match[0], label: '', index: match.index }));
  candidates.push(...anchorTags(markup, 256));
  candidates.sort((a, b) => a.index - b.index);
  for (const { tag, label: anchorLabel } of candidates) {
    const attrs = attributes(tag);
    const type = attrs.get('type') ?? '';
    const label = `${attrs.get('aria-label') ?? ''} ${attrs.get('title') ?? ''} ${anchorLabel}`;
    const explicitIcal = /\b(?:i[\s-]*cal(?:endar)?|ics)\b/i.test(label);
    for (const key of ['href', 'src']) {
      const value = attrs.get(key);
      if (!value || hasExplicitPort(value)) continue;
      let target;
      try { target = new URL(value, page); } catch { continue; }
      for (const feed of directFeeds(target, type, page.hostname, { explicitIcal })) {
        feeds.add(feed);
        if (feeds.size >= limit) return [...feeds];
      }
    }
  }
  return [...feeds];
}

export function discoverCampusSyndicationFeeds(markup, homepage, { limit = maxFeeds } = {}) {
  if (typeof markup !== 'string' || markup.length > 2_000_000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 4) {
    throw new Error('Invalid campus calendar page');
  }
  const page = new URL(publicUrl.parse(homepage));
  const base = campusHostIdentity(page.hostname);
  if (page.protocol !== 'https:' || !base) throw new Error('Invalid campus homepage');
  const feeds = new Set();
  const candidates = [...markup.matchAll(/<link\b[^>]*>/gi)].map(match => ({ tag: match[0], label: '' }));
  candidates.push(...anchorTags(markup, 256));
  candidates.sort((a, b) => markup.indexOf(a.tag) - markup.indexOf(b.tag));
  for (const { tag, label: anchorLabel } of candidates) {
    const attrs = attributes(tag);
    const type = attrs.get('type') ?? '';
    const rel = attrs.get('rel') ?? '';
    const value = attrs.get('href');
    if (!value || hasExplicitPort(value)) continue;
    let target;
    try { target = new URL(value, page); } catch { continue; }
    const host = target.hostname.toLowerCase();
    if (target.protocol !== 'https:' || target.port || target.username || target.password ||
        !isCampusHost(host, base)) continue;
    const label = `${attrs.get('aria-label') ?? ''} ${attrs.get('title') ?? ''} ${anchorLabel}`;
    const explicitFeed = /(?:rss|atom)\+xml/i.test(type) || /\b(?:rss|atom|feed)\b/i.test(rel) ||
      /\.(?:rss|atom)(?:\.xml)?$/i.test(target.pathname) ||
      /\b(?:rss|atom)\b/i.test(decodeHtml(label));
    if (!explicitFeed) continue;
    target.search = '';
    target.hash = '';
    feeds.add(target.href);
    if (feeds.size >= limit) return [...feeds];
  }
  return [...feeds];
}

export function discoverCalendarPages(markup, homepage, { limit = maxCampusPages } = {}) {
  if (typeof markup !== 'string' || markup.length > 2_000_000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 3) {
    throw new Error('Invalid campus calendar page');
  }
  const page = new URL(publicUrl.parse(homepage));
  const base = campusHostIdentity(page.hostname);
  if (page.protocol !== 'https:' || !base) throw new Error('Invalid campus homepage');
  const pages = new Map();
  const anchors = [...anchorTags(markup, 512)];
  const requestedIds = new Set();
  for (const { tag } of anchors) {
    for (const id of (attributes(tag).get('aria-labelledby') ?? '').trim().split(/\s+/).slice(0, 8)) {
      if (id && requestedIds.size < 64) requestedIds.add(id);
    }
  }
  const accessibleLabels = referencedAccessibleLabels(markup, requestedIds);
  for (const { tag, label: anchorLabel } of anchors) {
    const attrs = attributes(tag);
    const value = attrs.get('href');
    if (!value || hasExplicitPort(value)) continue;
    let target;
    try { target = new URL(value, page); } catch { continue; }
    const host = target.hostname.toLowerCase();
    if (target.protocol !== 'https:' || target.port || target.username || target.password ||
        !isCampusHost(host, base)) continue;
    const label = `${attrs.get('aria-label') ?? ''} ${ariaLabelledBy(attrs, accessibleLabels)} ${attrs.get('title') ?? ''} ${anchorLabel.replace(/<[^>]*>/g, ' ')}`;
    const eventPath = /(?:^|[\/_-])(?:events?|calendars?|activities|happenings|student[-_]?life|campus[-_]?life)(?:[\/_\-.]|$)/i.test(target.pathname);
    const decodedLabel = decodeHtml(label);
    const eventLabel = /\b(?:events?|calendar|what(?:'|’)s on|happenings|activities|student life|campus life)\b/i.test(decodedLabel);
    const explicitHackathon = /\b(?:hack[\s_-]*(?:athons?|fests?|days?)|data[\s_-]*thons?)\b/i;
    const namedHackathon = explicitHackathon.test(target.pathname) || explicitHackathon.test(decodedLabel);
    if (!eventPath && !eventLabel && !namedHackathon) continue;
    target.search = '';
    target.hash = '';
    if (target.href === page.href) continue;
    const priority = namedHackathon ? 0 : 1;
    const existing = pages.get(target.href);
    if (!existing || priority < existing.priority) {
      pages.set(target.href, { url: target.href, priority, index: existing?.index ?? pages.size });
    }
  }
  return [...pages.values()].sort((a, b) => a.priority - b.priority || a.index - b.index)
    .slice(0, limit).map(candidate => candidate.url);
}

function unfold(text) {
  if (typeof text !== 'string' || text.length > 2_000_000) throw new Error('Invalid iCalendar feed');
  const lines = [];
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^[ \t]/.test(line) && lines.length) lines[lines.length - 1] += line.slice(1);
    else lines.push(line);
  }
  return lines;
}

function propertyLine(line) {
  let quoted = false;
  let escaped = false;
  let separator = -1;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (escaped) { escaped = false; continue; }
    if (char === '\\') { escaped = true; continue; }
    if (char === '"') quoted = !quoted;
    if (char === ':' && !quoted) { separator = index; break; }
  }
  if (separator < 1) return null;
  const [name, ...rawParams] = line.slice(0, separator).split(';');
  const params = new Map();
  for (const raw of rawParams) {
    const index = raw.indexOf('=');
    if (index < 1) continue;
    params.set(raw.slice(0, index).toUpperCase(), raw.slice(index + 1).replace(/^"|"$/g, ''));
  }
  return { name: name.toUpperCase(), params, value: line.slice(separator + 1) };
}

function eventComponents(text) {
  const lines = unfold(text);
  if (!lines.some(line => line.toUpperCase() === 'BEGIN:VCALENDAR') ||
      !lines.some(line => line.toUpperCase() === 'END:VCALENDAR')) throw new Error('Invalid iCalendar document');
  const events = [];
  let event = null;
  for (const line of lines) {
    if (line.toUpperCase() === 'BEGIN:VEVENT') { event = new Map(); continue; }
    if (line.toUpperCase() === 'END:VEVENT') { if (event) events.push(event); event = null; continue; }
    if (!event) continue;
    const property = propertyLine(line);
    if (!property) continue;
    const list = event.get(property.name) ?? [];
    list.push(property);
    event.set(property.name, list);
  }
  return events;
}

function first(event, name) { return event.get(name)?.[0] ?? null; }
function unescape(value) { return value.replace(/\\[nN]/g, '\n').replace(/\\([\\,;])/g, '$1'); }

function descriptionQualifies(event) {
  const description = first(event, 'DESCRIPTION');
  if (!description) return false;
  const text = unescape(description.value).slice(0, 2048);
  if (!text) return false;
  const hackathon = /\b(?:hack[\s-]*(?:athons?|fests?|days?)|hacks?|data[\s-]*thons?|build[\s-]*athons?|make[\s-]*athons?|code[\s-]*fests?)\b/i;
  return text.split(/[.!?\n]+/).some(sentence => !descriptionSupport.test(sentence) &&
    hackathon.test(sentence) && eventContext.test(sentence));
}

function validDate(value) {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(value ?? '');
  if (!match) return null;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00Z`)) &&
    new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date ? date : null;
}

function localDate(date, timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function shiftUtcCalendarYear(date, amount) {
  const [year, month, day] = date.split('-').map(Number);
  const targetYear = year + amount;
  const targetDay = Math.min(day, new Date(Date.UTC(targetYear, month, 0)).getUTCDate());
  return `${String(targetYear).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
}

function nextUtcDay(date) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

function normalizedEventKey(lead) {
  const normalizedTitle = lead.title.normalize('NFKC').toLocaleLowerCase('en-US').replace(/[^\p{L}\p{N}]+/gu, '');
  if (lead.details.undatedSeries === true) return `undated-series|${normalizedTitle}|${lead.details.seriesKey ?? lead.id}`;
  return `${normalizedTitle}|${lead.details.startsOn}`;
}

function schemaDate(value, timeZone) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(value);
  const datePart = match?.[1];
  if (!match || !datePart || validDate(datePart.replaceAll('-', '')) !== datePart) return null;
  if (match[2] && (Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4] ?? 0) > 59)) return null;
  if (!match[2] || !match[5]) return datePart;
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) ? localDate(instant, timeZone) : null;
}

function decodeXmlEntities(value) {
  return value.replace(/&#(x[\da-f]+|\d+);/gi, (_, code) => {
    const point = code[0].toLowerCase() === 'x' ? Number.parseInt(code.slice(1), 16) : Number.parseInt(code, 10);
    try { return Number.isSafeInteger(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : ''; } catch { return ''; }
  }).replace(/&(?:nbsp|#160);/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&apos;|&#39;/gi, "'");
}

function xmlText(value) {
  return decodeXmlEntities(value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]*>/g, ' ')).trim();
}

function xmlElementRaw(block, names) {
  const namePattern = names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const match = new RegExp(`<((?:[\\w.-]+:)?(?:${namePattern}))\\b[^>]*>([\\s\\S]*?)<\\/\\1\\s*>`, 'i').exec(block);
  return match ? match[2] : '';
}

function xmlElement(block, names) {
  return xmlText(xmlElementRaw(block, names));
}

function syndicationLink(block) {
  const links = /<((?:[\w.-]+:)?link)\b([^>]*?)(?:\/\s*>|>([\s\S]*?)<\/\1\s*>)/gi;
  for (const match of block.matchAll(links)) {
    const attrs = attributes(`<${match[1]} ${match[2]}>`);
    const rel = attrs.get('rel')?.trim();
    if (attrs.has('rel') && rel?.toLowerCase() !== 'alternate') {
      let relation;
      try { relation = new URL(rel); } catch { relation = null; }
      if (!relation || relation.protocol !== 'http:' || relation.hostname !== 'www.iana.org' ||
          relation.port || relation.username || relation.password ||
          relation.pathname !== '/assignments/relation/alternate' || relation.search || relation.hash) continue;
    }
    const value = attrs.get('href') || xmlText(match[3] ?? '');
    if (value) return value;
  }
  return '';
}

function syndicationPlainText(value) {
  if (typeof value !== 'string' || value.length > syndicationDescriptionMaxRawLength) return '';
  // Decode nested XML/HTML entities before stripping markup. This is bounded
  // by the raw field cap and pass limit; fail closed if markup remains nested
  // beyond the limit so stripping can never be undone by a later decode.
  let markup = value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  let stable = false;
  for (let pass = 0; pass < 32; pass += 1) {
    const decoded = decodeXmlEntities(markup);
    if (decoded === markup) { stable = true; break; }
    markup = decoded;
  }
  if (!stable) return '';

  let text = '';
  let suppressedTag = '';
  for (let index = 0; index < markup.length && text.length < syndicationDescriptionMaxTextLength;) {
    if (markup.startsWith('<!--', index)) {
      const end = markup.indexOf('-->', index + 4);
      index = end < 0 ? markup.length : end + 3;
      text += ' ';
      continue;
    }
    if (markup[index] === '<') {
      const end = markup.indexOf('>', index + 1);
      if (end < 0) break;
      const tag = markup.slice(index + 1, end);
      const name = /^\s*\/?\s*([a-z][a-z0-9:.-]*)/i.exec(tag)?.[1]?.toLowerCase() ?? '';
      const closing = /^\s*\//.test(tag);
      const selfClosing = /\/\s*$/.test(tag);
      if (name === 'script' || name === 'style') {
        if (closing && suppressedTag === name) suppressedTag = '';
        else if (!closing && !selfClosing) suppressedTag = name;
      }
      if (!suppressedTag && name !== 'script' && name !== 'style') text += ' ';
      index = end + 1;
      continue;
    }
    if (!suppressedTag) text += markup[index];
    index += 1;
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, syndicationDescriptionMaxTextLength);
}

function syndicationDescriptionQualifies(block) {
  // Inspect only fields owned by this item. Do not use channel text, links, or
  // publication metadata as a proxy for an event description.
  for (const field of ['description', 'summary']) {
    const text = syndicationPlainText(xmlElementRaw(block, [field]));
    if (!text) continue;
    if (text.split(/[.!?;\n]+/).some(clause => !descriptionSupport.test(clause) &&
      !descriptionNegation.test(clause) && !descriptionRecurring.test(clause) &&
      titleMatch.test(clause) && eventContext.test(clause))) return true;
  }
  return false;
}

export function parseCampusSyndication(markup, { id, state, timeZone, sourceUrl }, { today, through }) {
  if (typeof markup !== 'string' || markup.length > 2_000_000 || /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(markup)) {
    throw new Error('Invalid campus syndication feed');
  }
  if (!/<(?:[\w.-]+:)?(?:rss\b|feed\b|rdf:RDF\b)/i.test(markup)) throw new Error('Invalid campus syndication feed');
  const leads = new Map();
  const withdrawnIds = new Set();
  const legacyWithdrawals = new Map();
  const canonicalFeed = normalizeSource(sourceUrl);
  let itemsRead = 0;
  for (const match of markup.matchAll(/<(?:[\w.-]+:)?(item|entry)\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?\1\s*>/gi)) {
    if (++itemsRead > 500) break;
    const block = match[2];
    const title = xmlElement(block, ['title']).slice(0, 161);
    const explicitId = xmlElement(block, ['guid', 'id']);
    const explicitLink = syndicationLink(block);
    const identity = explicitId || explicitLink || block;
    const leadId = stableId(id, JSON.stringify(['syndication', canonicalFeed, identity]));
    const markLegacy = () => {
      let linkEvidence;
      if (!explicitId) {
        // Old RSS IDs used the element's text verbatim. Require its resolved
        // URL to point to a same-campus page other than the homepage or feed.
        if (!explicitLink) return;
        const eventUrl = new URL(pageEventUrl(explicitLink, sourceUrl));
        const feedUrl = new URL(canonicalFeed);
        if ((eventUrl.pathname === '/' && !eventUrl.search && !eventUrl.hash) ||
            (eventUrl.origin === feedUrl.origin && eventUrl.pathname === feedUrl.pathname)) return;
        linkEvidence = eventUrl.href;
      }
      const oldId = stableId(id, identity);
      legacyWithdrawals.set(oldId, {
        id:oldId, sourceUrl:canonicalFeed, notes:syndicationNote,
        ...(linkEvidence ? { organizerCandidate:linkEvidence } : {}),
      });
    };
    const status = xmlElement(block, ['status', 'eventStatus']).toLowerCase().split(/[\/#]/).at(-1);
    if (['cancelled', 'canceled', 'eventcancelled', 'eventcanceled', 'postponed', 'eventpostponed'].includes(status) || movedTitle.test(title)) {
      withdrawnIds.add(leadId);
      markLegacy();
      continue;
    }
    if (!title || title.length > 160 || supportTitle.test(title)) continue;
    const titleQualified = titleMatch.test(title) && !supportTitle.test(title);
    if (!titleQualified && !syndicationDescriptionQualifies(block)) continue;
    const startValue = xmlElement(block, ['startDate', 'start-date', 'start_date', 'eventStart', 'event-start', 'dtstart']);
    const endValue = xmlElement(block, ['endDate', 'end-date', 'end_date', 'eventEnd', 'event-end', 'dtend']);
    const startsOn = schemaDate(startValue, timeZone);
    const endsOn = schemaDate(endValue, timeZone);
    if (!startsOn || startsOn < today || startsOn >= through || (endsOn && endsOn < startsOn)) continue;
    const organizerCandidate = pageEventUrl(explicitLink, sourceUrl);
    markLegacy();
    leads.set(leadId, {
      id: leadId, title, state, sourceUrl,
      notes: syndicationNote,
      details: { startsOn, endsOn: endsOn && endsOn >= startsOn ? endsOn : null, location: null, organizerCandidate },
    });
  }
  return { leads: [...leads.values()].filter(lead => !withdrawnIds.has(lead.id)), withdrawnIds: [...withdrawnIds],
    ...(legacyWithdrawals.size ? { legacyWithdrawals: [...legacyWithdrawals.values()] } : {}) };
}

// Event types documented at https://schema.org/Event. EventSeries by itself
// does not establish a date for a single edition.
const schemaEventTypes = new Set([
  'Event', 'BusinessEvent', 'ChildrensEvent', 'ComedyEvent', 'CourseInstance',
  'DanceEvent', 'DeliveryEvent', 'EducationEvent', 'ExhibitionEvent', 'Festival',
  'FoodEvent', 'Hackathon', 'LiteraryEvent', 'MusicEvent', 'PublicationEvent',
  'SaleEvent', 'ScreeningEvent', 'SocialEvent', 'SportsEvent', 'TheaterEvent', 'VisualArtsEvent',
]);

const schemaNamespace = /^https?:\/\/schema\.org\/?$/;
const consumedEventFields = ['name', 'startDate', 'endDate', 'eventStatus', 'url', 'organizer', 'location'];
const defaultVocabulary = { bare: true, prefixed: true, fields: new Map() };
function eventVocabulary(context, inherited) {
  if (context === undefined) return inherited;
  if (Array.isArray(context)) return context.reduce((previous, entry) => (
    Array.isArray(entry) ? { ...previous, bare: false, prefixed: false } : eventVocabulary(entry, previous)
  ), inherited);
  if (typeof context === 'string') {
    const schema = schemaNamespace.test(context);
    return { ...inherited, bare: schema, prefixed: schema };
  }
  if (!context || typeof context !== 'object') return { ...inherited, bare: false, prefixed: false };
  const bare = Object.hasOwn(context, '@vocab') ? schemaNamespace.test(context['@vocab'] ?? '') : inherited.bare;
  const prefixed = Object.hasOwn(context, 'schema') ? schemaNamespace.test(context.schema ?? '') : inherited.prefixed;
  const fields = new Map(inherited.fields);
  for (const name of consumedEventFields) {
    if (Object.hasOwn(context, name)) fields.set(name, context[name]);
  }
  return { bare: bare && !Object.keys(context).some(key => schemaEventTypes.has(key)), prefixed, fields };
}

function usesSchemaField(field, vocabulary) {
  if (!vocabulary.fields.has(field)) return vocabulary.bare;
  const definition = vocabulary.fields.get(field);
  const term = typeof definition === 'object' ? definition?.['@id'] : definition;
  return term === `https://schema.org/${field}` || term === `http://schema.org/${field}` ||
    vocabulary.prefixed && term === `schema:${field}` || vocabulary.bare && term === field;
}

function schemaTypesOfEvent(value, vocabulary) {
  const types = Array.isArray(value?.['@type']) ? value['@type'] : [value?.['@type']];
  const accepted = new Set();
  for (const type of types) {
    if (typeof type !== 'string') continue;
    const absolute = /^https?:\/\/schema\.org\/([A-Za-z]+)$/.exec(type);
    const name = absolute ? absolute[1] : type.startsWith('schema:')
      ? (vocabulary.prefixed ? type.slice(7) : '') : (vocabulary.bare ? type : '');
    if (schemaEventTypes.has(name)) accepted.add(name);
  }
  return accepted;
}

function schemaEventStatus(value) {
  const raw = typeof value === 'string' ? value : value?.['@id'];
  return typeof raw === 'string' ? raw.split(/[\/#]/).at(-1).toLowerCase() : '';
}

function pageEventUrl(value, pageUrl) {
  try {
    if (hasExplicitPort(value)) return pageUrl;
    const url = new URL(value, pageUrl);
    const base = campusHostIdentity(new URL(pageUrl).hostname);
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
        !isCampusHost(url.hostname, base)) return pageUrl;
    return url.href;
  } catch { return pageUrl; }
}

function campusEventIdentityUrl(value, sourceUrl) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    if (hasExplicitPort(value)) return null;
    const url = new URL(value, sourceUrl);
    const base = campusHostIdentity(new URL(sourceUrl).hostname);
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
        !isCampusHost(url.hostname, base)) return null;
    return url.href;
  } catch { return null; }
}

function campusSeriesKey(sourceId, eventIdentityUrl, title) {
  const normalizedTitle = title.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
  const identity = eventIdentityUrl ? normalizeSource(eventIdentityUrl) : null;
  return stableId(sourceId, JSON.stringify(['campus-series', identity, normalizedTitle]));
}

function undatedCampusSeries(sourceId, { state, sourceUrl, title, seriesKey, organizerCandidate, location }) {
  return {
    id: stableId(sourceId, `undated-campus-series|${seriesKey}`),
    title,
    state,
    sourceUrl,
    notes: 'Official campus page identifies a hackathon series but publishes no start date.',
    details: {
      startsOn: null,
      endsOn: null,
      location: location ?? null,
      organizerCandidate,
      seriesKey,
      undatedSeries: true,
    },
  };
}

function declaredEventUrl(value, pageUrl) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    if (hasExplicitPort(value)) return false;
    const url = new URL(value, pageUrl);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
    return url.href;
  } catch { return false; }
}

function* schemaObjects(root, limit = 1000) {
  const pending = [[root, defaultVocabulary]];
  const seen = new Set();
  while (pending.length && seen.size < limit) {
    const [value, inherited] = pending.pop();
    if (Array.isArray(value)) {
      const room = limit - seen.size - pending.length;
      if (room > 0) for (const item of value.slice(0, room)) pending.push([item, inherited]);
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    seen.add(value);
    const vocabulary = eventVocabulary(value['@context'], inherited);
    yield { value, vocabulary };
    for (const key of ['@graph', '@included', 'mainEntity', 'itemListElement', 'item', 'subEvent']) {
      const child = value[key];
      if (child && typeof child === 'object' && pending.length < limit - seen.size) pending.push([child, vocabulary]);
    }
  }
}

function eventAffiliation(value, vocabulary) {
  return [value.organizer, value.location].flatMap(field => Array.isArray(field) ? field.slice(0, 8) : [field])
    .flatMap(field => {
      if (typeof field === 'string') return [field];
      const local = eventVocabulary(field?.['@context'], vocabulary);
      return [usesSchemaField('name', local) ? field?.name : null,
        usesSchemaField('url', local) ? field?.url : null, field?.['@id']];
    })
    .filter(item => typeof item === 'string' && item.length <= 2048);
}

function eventUrlEvidence(value, sourceUrl) {
  if (value.url != null && value.url !== '') return declaredEventUrl(value.url, sourceUrl);
  const id = value['@id'];
  // Opaque identifiers are valid graph IDs, but only URL-shaped IDs identify
  // a page or a specific fragment on the page.
  return typeof id === 'string' && /^(?:https?:|\/{1,2}|\.\.?\/|[#?])|^[^:\s]+\//i.test(id.trim())
    ? declaredEventUrl(id, sourceUrl) : null;
}

export function parseCampusJsonLd(markup, { id, state, timeZone, sourceUrl }, { today, through, includeCampusSeries = false, scripts = readEventPageMarkup(markup).scripts }) {
  if (typeof markup !== 'string' || markup.length > 2_000_000) throw new Error('Invalid campus event page');
  const leads = new Map();
  const withdrawnIds = new Set();
  const legacyWithdrawals = new Map();
  const canceledEvents = [];
  const updates = () => ({
    leads: [...leads.values()].filter(lead => !withdrawnIds.has(lead.id)),
    withdrawnIds: [...withdrawnIds],
    canceledEvents,
    ...(legacyWithdrawals.size ? { legacyWithdrawals: [...legacyWithdrawals.values()] } : {}),
  });
  let objectsRead = 0;
  for (const script of scripts) {
    let root;
    try { root = JSON.parse(script.trim()); } catch { continue; }
    for (const { value, vocabulary } of schemaObjects(root)) {
      if (++objectsRead > 1000) return updates();
      const eventTypes = schemaTypesOfEvent(value, vocabulary);
      if (!eventTypes.size || consumedEventFields.some(field =>
        Object.hasOwn(value, field) && !usesSchemaField(field, vocabulary))) continue;
      const title = typeof value.name === 'string' ? value.name.trim() : '';
      if (!title || title.length > 160 || supportTitle.test(title) ||
          (!eventTypes.has('Hackathon') && !titleMatch.test(title))) continue;
      const eventId = [value['@id'], value.url].find(item => typeof item === 'string' && item.trim());
      let identity = JSON.stringify(['jsonld', sourceUrl, title, value.startDate ?? '']);
      if (eventId) {
        if (baseHost(new URL(sourceUrl).hostname)) {
          try { identity = new URL(eventId, sourceUrl).href; } catch { continue; }
        } else {
          identity = campusEventIdentityUrl(eventId, sourceUrl) ?? identity;
        }
      }
      const leadId = stableId(id, identity);
      const oldIdentity = typeof value['@id'] === 'string' ? value['@id'] :
        typeof value.url === 'string' ? value.url : '';
      const markLegacy = () => {
        // The old title/date fallback was also used by Microdata.
        if (!oldIdentity.trim()) return;
        const oldId = stableId(id, oldIdentity);
        if (oldId !== leadId) legacyWithdrawals.set(oldId, { id:oldId, sourceUrl, notes:eventPageNote });
      };
      const status = schemaEventStatus(value.eventStatus);
      if (['eventcancelled', 'cancelled', 'eventcanceled', 'canceled', 'eventpostponed', 'postponed'].includes(status) || movedTitle.test(title)) {
        withdrawnIds.add(leadId);
        canceledEvents.push({
          title,
          eventUrl: pageEventUrl(typeof value.url === 'string' ? value.url : '', sourceUrl),
          declaredUrl: eventUrlEvidence(value, sourceUrl),
          affiliation: eventAffiliation(value, vocabulary),
        });
        markLegacy();
        continue;
      }
      const startIsPublished = value.startDate !== undefined && value.startDate !== null && value.startDate !== '';
      const startsOn = schemaDate(value.startDate, timeZone);
      const endsOn = schemaDate(value.endDate, timeZone);
      const eventUrl = pageEventUrl(typeof value.url === 'string' ? value.url : '', sourceUrl);
      const eventIdentityValue = typeof value.url === 'string' ? value.url :
        typeof value['@id'] === 'string' && /^(?:https?:|\/{1,2}|\.\.?\/|[#?])|^[^:\s]+\//i.test(value['@id'].trim())
          ? value['@id'] : null;
      const seriesKey = includeCampusSeries
        ? campusSeriesKey(id, campusEventIdentityUrl(eventIdentityValue, sourceUrl) ?? sourceUrl, title)
        : null;
      const locationVocabulary = eventVocabulary(value.location?.['@context'], vocabulary);
      const locationValue = typeof value.location === 'string' ? value.location :
        usesSchemaField('name', locationVocabulary) ? value.location?.name : null;
      const location = typeof locationValue === 'string' ? locationValue.trim().slice(0, 240) || null : null;
      if (includeCampusSeries && !startIsPublished) {
        markLegacy();
        const series = undatedCampusSeries(id, {
          state, sourceUrl, title, seriesKey, organizerCandidate: eventUrl, location,
        });
        leads.set(series.id, series);
        continue;
      }
      if (!startsOn || startsOn < today || startsOn >= through || (endsOn && endsOn < startsOn)) continue;
      markLegacy();
      leads.set(leadId, {
        id: leadId,
        title,
        state,
        sourceUrl,
        notes: eventPageNote,
        declaredUrl: eventUrlEvidence(value, sourceUrl),
        affiliation: eventAffiliation(value, vocabulary),
        details: {
          ...(seriesKey ? { seriesKey } : {}),
          startsOn,
          endsOn,
          location,
          organizerCandidate: eventUrl,
        },
      });
    }
  }
  return updates();
}

// Microformats2 h-event property parsing follows https://microformats.org/wiki/h-event
// and https://microformats.org/wiki/microformats2-parsing. This deliberately
// supports a small property subset and rejects ambiguous/malformed nesting.
export function parseCampusHEvents(markup, { id, state, timeZone, sourceUrl }, { today, through, includeCampusSeries = false }) {
  if (typeof markup !== 'string' || markup.length > 2_000_000) throw new Error('Invalid campus event page');
  const leads = new Map();
  const nodes = [];
  const stack = [];
  const token = /<!--[\s\S]*?-->|<![^>]*>|<\/?[a-z][^>]*>|[^<]+/gi;
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  let count = 0;
  for (const match of markup.matchAll(token)) {
    if (++count > 100_000) throw new Error('Campus event page node limit exceeded');
    const raw = match[0];
    if (raw.startsWith('<!--') || raw.startsWith('<!')) continue;
    if (raw.startsWith('</')) {
      const name = /^<\/\s*([a-z][a-z0-9:-]*)\s*>$/i.exec(raw)?.[1]?.toLowerCase();
      if (!name || stack.at(-1)?.name !== name) throw new Error('Malformed campus event markup');
      const node = stack.pop();
      if (node.hEvent && node.depth === 0) nodes.push(node);
      if (nodes.length > 100) throw new Error('Campus event count limit exceeded');
      continue;
    }
    if (raw.startsWith('<')) {
      const name = /^<\s*([a-z][a-z0-9:-]*)\b/i.exec(raw)?.[1]?.toLowerCase();
      if (!name) throw new Error('Malformed campus event markup');
      const attrs = attributes(raw);
      const classes = (attrs.get('class') ?? '').trim().split(/\s+/).filter(Boolean);
      const parentH = stack.find(item => item.hEvent);
      const node = {
        name, hEvent: classes.includes('h-event'), depth: parentH ? parentH.depth + 1 : 0,
        props: [], attrs, skipText: ['script', 'style'].includes(name) || stack.some(item => item.skipText),
      };
      if (node.hEvent && parentH) throw new Error('Nested h-event markup is ambiguous');
      if (parentH && classes.some(value => /^p-(?:name|summary|location)$/.test(value) || /^u-(?:url|uid)$/.test(value) || /^dt-(?:start|end)$/.test(value))) {
        const property = classes.find(value => /^p-(?:name|summary|location)$/.test(value) || /^u-(?:url|uid)$/.test(value) || /^dt-(?:start|end)$/.test(value));
        const value = property.startsWith('u-') ? attrs.get('href') ?? attrs.get('value') ?? '' :
          property.startsWith('dt-') ? attrs.get('datetime') ?? attrs.get('title') ?? attrs.get('value') ?? '' :
            attrs.get('title') ?? attrs.get('value') ?? '';
        parentH.props.push({ property, value: value.slice(0, 512), text: '', depth: stack.length });
      }
      if (!voidTags.has(name) && !/\/\s*>$/.test(raw)) stack.push(node);
      else if (node.hEvent) nodes.push(node);
      continue;
    }
    const content = decodeHtml(raw).replace(/\s+/g, ' ').trim();
    if (!content) continue;
    if (stack.some(item => item.skipText)) continue;
    const property = [...stack].reverse().find(item => item.hEvent)?.props.at(-1);
    if (!property || stack.length <= property.depth) continue;
    if (property.text.length < 512) property.text = `${property.text} ${content}`.trim().slice(0, 512);
  }
  if (stack.length) throw new Error('Malformed campus event markup');
  for (const node of nodes.slice(0, 100)) {
    if (node.props.length > 64) continue;
    const prop = name => node.props.find(item => item.property === name)?.value || node.props.find(item => item.property === name)?.text || '';
    const title = (prop('p-name') || prop('p-summary')).trim().slice(0, 161);
    const startValue = prop('dt-start');
    const startsOn = schemaDate(startValue, timeZone);
    const identityValue = node.props.find(item => item.property === 'u-uid')?.value || node.props.find(item => item.property === 'u-url')?.value || '';
    if (!title || title.length > 160 || !titleMatch.test(title) || supportTitle.test(title) || !identityValue) continue;
    let identity;
    try {
      identity = new URL(identityValue, sourceUrl);
      const campus = campusHostIdentity(new URL(sourceUrl).hostname);
      if (hasExplicitPort(identityValue) || identity.protocol !== 'https:' || identity.port || identity.username || identity.password ||
          !isCampusHost(identity.hostname, campus)) continue;
    } catch { continue; }
    const leadId = stableId(id, identity.href);
    const seriesKey = includeCampusSeries ? campusSeriesKey(id, identity.href, title) : null;
    const endValue = prop('dt-end');
    const endsOn = endValue ? schemaDate(endValue, timeZone) : null;
    const location = prop('p-location').trim().slice(0, 240) || null;
    if (includeCampusSeries && !startValue) {
      if (movedTitle.test(title)) continue;
      const series = undatedCampusSeries(id, {
        state, sourceUrl, title, seriesKey, organizerCandidate: identity.href, location,
      });
      leads.set(series.id, series);
      continue;
    }
    if (!startsOn || startsOn < today || startsOn >= through || (endsOn && endsOn < startsOn)) continue;
    leads.set(leadId, {
      id: leadId, title, state, sourceUrl,
      notes: 'Campus event page lead. Confirm event details with the organizer.',
      details: { startsOn, endsOn, location, organizerCandidate: identity.href, ...(seriesKey ? { seriesKey } : {}) },
    });
  }
  return { leads: [...leads.values()], withdrawnIds: [] };
}

// Bounded HTML Microdata subset based on WHATWG Microdata and Schema.org Event:
// https://html.spec.whatwg.org/multipage/microdata.html
// https://schema.org/Event
// It intentionally ignores itemref and nested itemscopes to avoid ambiguous ownership.
export function parseCampusMicrodata(markup, { id, state, timeZone, sourceUrl }, { today, through, includeCampusSeries = false }) {
  if (typeof markup !== 'string' || markup.length > 2_000_000) throw new Error('Invalid campus event page');
  const stack = [];
  const scopes = [];
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const token = /<!--(?:[\s\S]*?)-->|<![^>]*>|<\/?[a-z][^>]*>|[^<]+/gi;
  let count = 0;
  for (const match of markup.matchAll(token)) {
    if (++count > 100_000) throw new Error('Campus event page node limit exceeded');
    const raw = match[0];
    if (raw.startsWith('<!--') || raw.startsWith('<!')) continue;
    if (raw.startsWith('</')) {
      const name = /^<\/\s*([a-z][a-z0-9:-]*)\s*>$/i.exec(raw)?.[1]?.toLowerCase();
      if (!name || stack.at(-1)?.name !== name) throw new Error('Malformed campus event markup');
      const node = stack.pop();
      if (node.scope) scopes.push(node.scope);
      continue;
    }
    if (raw.startsWith('<')) {
      const name = /^<\s*([a-z][a-z0-9:-]*)\b/i.exec(raw)?.[1]?.toLowerCase();
      if (!name) throw new Error('Malformed campus event markup');
      const attrs = attributes(raw);
      const itemtype = (attrs.get('itemtype') ?? '').trim().split(/\s+/).filter(Boolean);
      const isHackathon = attrs.has('itemscope') && itemtype.some(type => schemaItemtype(type, 'Hackathon'));
      const isEvent = attrs.has('itemscope') && (isHackathon || itemtype.some(type => schemaItemtype(type, 'Event')));
      const insideScope = stack.some(parent => parent.scope || parent.nestedScope);
      const scope = isEvent && !insideScope ? { props: [], isHackathon } : null;
      const node = { name, attrs, scope, placeScope: null, nestedScope: attrs.has('itemscope') && insideScope, skipText: ['script', 'style'].includes(name) || stack.some(parent => parent.skipText) };
      if (scope && scopes.length >= 100) throw new Error('Campus event count limit exceeded');
      const owner = [...stack].reverse().find(parent => parent.scope)?.scope;
      const placeOwner = [...stack].reverse().find(parent => parent.placeScope)?.placeScope;
      if (owner && placeOwner && !attrs.has('itemscope') && attrs.has('itemprop')) {
        for (const property of (attrs.get('itemprop') ?? '').split(/\s+/)) if (property === 'name') {
          placeOwner.props.push({ property, value: microdataValue(name, attrs).slice(0, 512), text: '' });
        }
      } else if (owner && !stack.some(parent => parent.nestedScope) && !attrs.has('itemscope') && attrs.has('itemprop')) {
        const properties = (attrs.get('itemprop') ?? '').split(/\s+/);
        for (const property of properties) {
          if (['name', 'startDate', 'endDate', 'url', 'eventStatus', 'location'].includes(property)) {
            const value = microdataValue(name, attrs);
            owner.props.push({ property, value: value.slice(0, 512), text: '', childScope: null });
          }
        }
      } else if (owner && !stack.some(parent => parent.nestedScope) && attrs.has('itemscope') && attrs.has('itemprop') && (attrs.get('itemtype') ?? '').split(/\s+/).some(type => schemaItemtype(type, 'Place'))) {
        const item = { property: (attrs.get('itemprop') ?? '').split(/\s+/).find(value => value === 'location'), value: '', text: '', childScope: { props: [] } };
        if (item.property) { owner.props.push(item); node.placeScope = item.childScope; }
      }
      if (!voidTags.has(name) && !/\/\s*>$/.test(raw)) stack.push(node);
      else if (scope) scopes.push(scope);
      continue;
    }
    const current = [...stack].reverse().find(node => node.scope && !node.skipText);
    if (current && !stack.some(node => node.skipText)) {
      const prop = [...stack].reverse().find(node => node.attrs?.has('itemprop') && !node.attrs.has('itemscope'));
      if (prop) {
        const placeOwner = [...stack].reverse().find(node => node.placeScope)?.placeScope;
        const owner = [...stack].reverse().find(node => node.scope)?.scope;
        const properties = (prop.attrs.get('itemprop') ?? '').split(/\s+/);
        const value = decodeHtml(raw).replace(/\s+/g, ' ').trim();
        for (const property of properties) {
          const target = (placeOwner?.props ?? (stack.some(node => node.nestedScope) ? null : owner?.props))?.findLast(item => item.property === property && item.value === '' && item.text.length < 512);
          if (target && value) target.text = `${target.text} ${value}`.trim().slice(0, 512);
        }
      }
    }
  }
  if (stack.length) throw new Error('Malformed campus event markup');
  if (scopes.length > 100) throw new Error('Campus event count limit exceeded');
  const leads = new Map();
  const withdrawnIds = new Set();
  // DEBUG
  for (const scope of scopes) {
    if (scope.props.length > 64) continue;
    const first = property => scope.props.find(item => item.property === property);
    const title = (first('name')?.value || first('name')?.text || '').trim().slice(0, 161);
    const startValue = first('startDate')?.value || first('startDate')?.text || '';
    const startsOn = schemaDate(startValue, timeZone);
    if (!title || title.length > 160 || (!scope.isHackathon && !titleMatch.test(title)) || supportTitle.test(title)) continue;
    const status = (first('eventStatus')?.value || first('eventStatus')?.text || '').split(/[\/#]/).at(-1).toLowerCase();
    const candidate = first('url')?.value || first('url')?.text || '';
    const eventUrl = candidate ? pageEventUrl(candidate, sourceUrl) : sourceUrl;
    const leadId = stableId(id, candidate || `${title}|${startsOn}`);
    if (['eventcancelled', 'cancelled', 'eventcanceled', 'canceled', 'eventpostponed', 'postponed'].includes(status) || movedTitle.test(title)) {
      // Cancellation identity is local to this Microdata parser. Without a shared
      // canonical identity, do not withdraw JSON-LD, h-event, or feed records.
      continue;
    }
    const endsOn = schemaDate(first('endDate')?.value || first('endDate')?.text, timeZone);
    const place = first('location');
    const location = (place?.childScope?.props.find(item => item.property === 'name')?.value || place?.childScope?.props.find(item => item.property === 'name')?.text || place?.value || place?.text || '').trim().slice(0, 240) || null;
    const seriesKey = includeCampusSeries
      ? campusSeriesKey(id, campusEventIdentityUrl(candidate, sourceUrl) ?? sourceUrl, title)
      : null;
    if (includeCampusSeries && !startValue) {
      const series = undatedCampusSeries(id, {
        state, sourceUrl, title, seriesKey, organizerCandidate: eventUrl, location,
      });
      leads.set(series.id, series);
      continue;
    }
    if (!startsOn || startsOn < today || startsOn >= through || (endsOn && endsOn < startsOn)) continue;
    leads.set(leadId, { id: leadId, title, state, sourceUrl, notes: 'Campus event page lead. Confirm event details with the organizer.', details: { startsOn, endsOn, location, organizerCandidate: eventUrl, ...(seriesKey ? { seriesKey } : {}) } });
  }
  return { leads: [...leads.values()].filter(lead => !withdrawnIds.has(lead.id)), withdrawnIds: [...withdrawnIds] };
}

function microdataValue(name, attrs) {
  if (name === 'meta') return attrs.get('content') ?? '';
  if (name === 'time') return attrs.get('datetime') ?? '';
  if (name === 'a' || name === 'area' || name === 'link') return attrs.get('href') ?? '';
  return attrs.get('content') ?? '';
}

function dateFromProperty(property, timeZone, { exclusiveEnd = false } = {}) {
  if (!property) return null;
  const raw = property.value.trim();
  const dateValue = validDate(raw);
  if (dateValue) {
    if (!exclusiveEnd) return dateValue;
    const previous = new Date(`${dateValue}T00:00:00Z`);
    previous.setUTCDate(previous.getUTCDate() - 1);
    return previous.toISOString().slice(0, 10);
  }
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z|[+-]\d{4})?$/.exec(raw);
  if (!match) return null;
  const date = validDate(`${match[1]}${match[2]}${match[3]}`);
  if (!date || Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 60) return null;
  const suffix = match[7];
  if (!suffix || property.params.has('TZID')) return date;
  const offset = suffix === 'Z' ? 'Z' : `${suffix.slice(0, 3)}:${suffix.slice(3)}`;
  const instant = new Date(`${date}T${match[4]}:${match[5]}:${match[6]}${offset}`);
  return Number.isFinite(instant.getTime()) ? localDate(instant, timeZone) : null;
}

function stableId(sourceId, uid) {
  const digest = createHash('sha256').update(uid).digest('hex').slice(0, 24);
  return `${sourceId}-${digest}`;
}

function yearlyDateOccurrences(event, startsOn, { today, through }) {
  const start = first(event, 'DTSTART');
  if (!start || start.params.has('TZID') || start.params.get('VALUE')?.toUpperCase() !== 'DATE' || !/^\d{8}$/.test(start.value.trim())) return null;
  const rule = first(event, 'RRULE')?.value;
  if (!rule || rule.length > 256) return null;
  const parts = new Map();
  for (const component of rule.split(';')) {
    const separator = component.indexOf('=');
    if (separator < 1) return null;
    const key = component.slice(0, separator).toUpperCase();
    if (parts.has(key)) return null;
    parts.set(key, component.slice(separator + 1).toUpperCase());
  }
  if (parts.get('FREQ') !== 'YEARLY' || [...parts.keys()].some(key => !['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYMONTH', 'BYMONTHDAY', 'BYDAY'].includes(key))) return null;
  if (parts.has('COUNT') && parts.has('UNTIL')) return null;
  const interval = Number(parts.get('INTERVAL') ?? '1');
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 10) return null;
  const count = parts.has('COUNT') ? Number(parts.get('COUNT')) : Infinity;
  if (!(count === Infinity || (Number.isSafeInteger(count) && count > 0 && count <= 100))) return null;
  const until = parts.has('UNTIL') ? validDate(parts.get('UNTIL')) : null;
  if (parts.has('UNTIL') && !until) return null;
  const initial = validDate(start.value.trim());
  if (!initial) return null;
  const [, month, day] = initial.split('-').map(Number);
  const parseList = (value, pattern, min, max) => {
    if (value === undefined) return null;
    const entries = value.split(',');
    if (!entries.length || entries.length > 64 || entries.some(entry => !pattern.test(entry))) return undefined;
    const numbers = entries.map(Number);
    if (numbers.some(number => !Number.isInteger(number) || number < min || number > max) || new Set(numbers).size !== numbers.length) return undefined;
    return numbers;
  };
  const byMonth = parseList(parts.get('BYMONTH'), /^\d{1,2}$/, 1, 12);
  const byMonthDay = parseList(parts.get('BYMONTHDAY'), /^-?\d{1,2}$/, -31, 31);
  if (byMonth === undefined || byMonthDay === undefined || byMonthDay?.includes(0)) return null;
  const weekdayNames = new Map([['MO', 1], ['TU', 2], ['WE', 3], ['TH', 4], ['FR', 5], ['SA', 6], ['SU', 0]]);
  let byDay = null;
  if (parts.has('BYDAY')) {
    const entries = parts.get('BYDAY').split(',');
    if (!entries.length || entries.length > 64) return null;
    byDay = [];
    for (const entry of entries) {
      const match = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/.exec(entry);
      if (!match) return null;
      const ordinal = match[1] === undefined ? null : Number(match[1]);
      if (ordinal === 0 || ordinal < -53 || ordinal > 53) return null;
      byDay.push({ ordinal, weekday: weekdayNames.get(match[2]) });
    }
    if (new Set(entries).size !== entries.length) return null;
  }
  const firstYear = Number(initial.slice(0, 4));
  const windowYear = Number(today.slice(0, 4));
  const finalYear = Number(through.slice(0, 4));
  const output = [];
  // COUNT applies to valid generated dates; invalid dates such as February 29
  // in non-leap years are skipped and do not consume it. Scan from DTSTART so
  // the bounded COUNT remains correct when the requested window starts later.
  let validInstances = 0;
  let index = 0;
  if (count === Infinity) index = Math.max(0, Math.ceil((windowYear - firstYear) / interval) - 1);
  for (; index < 100_000 && validInstances < count && output.length < maxYearlyOccurrences; index += 1) {
    const year = firstYear + index * interval;
    if (year > 9998 || year > finalYear) break;
    let candidates = [];
    const ordinalYearDates = new Set();
    if (byDay && !byMonth) {
      const daysInYear = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 86_400_000;
      for (const selector of byDay.filter(item => item.ordinal !== null)) {
        const matchingDates = [];
        for (let dayOfYear = 1; dayOfYear <= daysInYear; dayOfYear += 1) {
          const date = new Date(Date.UTC(year, 0, dayOfYear));
          if (date.getUTCDay() === selector.weekday) matchingDates.push(date.toISOString().slice(0, 10));
        }
        const position = selector.ordinal > 0 ? selector.ordinal - 1 : matchingDates.length + selector.ordinal;
        if (matchingDates[position]) ordinalYearDates.add(`${selector.weekday}:${matchingDates[position]}`);
      }
    }
    for (let candidateMonth = 1; candidateMonth <= 12; candidateMonth += 1) {
      if (byMonth && !byMonth.includes(candidateMonth)) continue;
      if (!byMonth && !byMonthDay && !byDay && candidateMonth !== month) continue;
      const daysInMonth = new Date(Date.UTC(year, candidateMonth, 0)).getUTCDate();
      for (let candidateDay = 1; candidateDay <= daysInMonth; candidateDay += 1) {
        if (!byMonthDay && !byDay && candidateDay !== day) continue;
        if (byMonthDay && !byMonthDay.some(value => (value > 0 ? value : daysInMonth + value + 1) === candidateDay)) continue;
        if (byDay && !byDay.some(selector => {
          if (new Date(Date.UTC(year, candidateMonth - 1, candidateDay)).getUTCDay() !== selector.weekday) return false;
          if (selector.ordinal === null) return true;
          const candidate = `${String(year).padStart(4, '0')}-${String(candidateMonth).padStart(2, '0')}-${String(candidateDay).padStart(2, '0')}`;
          if (!byMonth) return ordinalYearDates.has(`${selector.weekday}:${candidate}`);
          const matches = [];
          for (let value = 1; value <= daysInMonth; value += 1) {
            if (new Date(Date.UTC(year, candidateMonth - 1, value)).getUTCDay() === selector.weekday) matches.push(value);
          }
          const position = selector.ordinal > 0 ? selector.ordinal - 1 : matches.length + selector.ordinal;
          return matches[position] === candidateDay;
        })) continue;
        const candidate = validDate(`${String(year).padStart(4, '0')}${String(candidateMonth).padStart(2, '0')}${String(candidateDay).padStart(2, '0')}`);
        if (candidate) candidates.push(candidate);
      }
    }
    candidates = [...new Set(candidates.filter(Boolean))].sort();
    if (year === firstYear && !candidates.includes(initial)) candidates.unshift(initial);
    for (const candidate of candidates) {
      if (candidate < initial) continue;
      validInstances += 1;
      if (until && candidate > until) return output;
      if (candidate >= through) return output;
      if (candidate >= today && output.length < maxYearlyOccurrences) output.push(candidate);
    }
    if (validInstances >= count) break;
  }
  return output;
}

function dateOnlyValues(event, name) {
  const values = new Set();
  const properties = event.get(name) ?? [];
  let valuesRead = 0;
  for (const property of properties) {
    // RDATE and EXDATE support is deliberately limited to explicit DATE values.
    // Periods, DATE-TIME values, and TZID are outside this adapter's bounded
    // date-only recurrence subset.
    if (property.params.has('TZID') || property.params.get('VALUE')?.toUpperCase() !== 'DATE') return null;
    const rawValues = property.value.split(',');
    valuesRead += rawValues.length;
    if (valuesRead > 64) return null;
    for (const raw of rawValues) {
      const date = validDate(raw.trim());
      if (!date) return null;
      values.add(date);
    }
  }
  return values;
}

function recurrenceDates(event, startsOn, { today, through }) {
  const exclusions = dateOnlyValues(event, 'EXDATE');
  const additions = dateOnlyValues(event, 'RDATE');
  if (!exclusions || !additions) return null;
  const hasRule = Boolean(first(event, 'RRULE'));
  const base = hasRule ? yearlyDateOccurrences(event, startsOn, { today, through }) :
    (startsOn >= today && startsOn < through ? [startsOn] : []);
  if (!base) return null;
  const dates = new Set(base);
  for (const date of additions) if (date >= today && date < through) dates.add(date);
  for (const date of exclusions) dates.delete(date);
  return [...dates].sort().slice(0, maxYearlyOccurrences);
}

export function parseCampusIcs(markup, { id, state, timeZone, sourceUrl }, { today, through }) {
  const leads = new Map();
  const withdrawnIds = new Set();
  const events = eventComponents(markup);
  const recurrentUids = new Set(events.filter(event => first(event, 'RRULE') || first(event, 'RDATE') || first(event, 'RECURRENCE-ID'))
    .map(event => unescape(first(event, 'UID')?.value ?? '').trim()).filter(Boolean));
  const cancelledSeries = new Set(events.filter(event => !first(event, 'RECURRENCE-ID') &&
    ((first(event, 'STATUS')?.value ?? '').toUpperCase() === 'CANCELLED' ||
      movedTitle.test(unescape(first(event, 'SUMMARY')?.value ?? '').trim())))
    .map(event => unescape(first(event, 'UID')?.value ?? '').trim()).filter(Boolean));
  for (const event of events) {
    const uid = unescape(first(event, 'UID')?.value ?? '').trim();
    const status = (first(event, 'STATUS')?.value ?? '').toUpperCase();
    const summary = unescape(first(event, 'SUMMARY')?.value ?? '').trim();
    if (uid && !first(event, 'RECURRENCE-ID') &&
        !recurrentUids.has(uid) && (status === 'CANCELLED' || movedTitle.test(summary))) withdrawnIds.add(stableId(id, uid));
  }
  for (const event of events) {
    const uid = unescape(first(event, 'UID')?.value ?? '').trim();
    const recurrenceId = first(event, 'RECURRENCE-ID');
    const status = (first(event, 'STATUS')?.value ?? '').toUpperCase();
    const summary = unescape(first(event, 'SUMMARY')?.value ?? '').trim();
    if (!uid || !recurrenceId || !(status === 'CANCELLED' || movedTitle.test(summary))) continue;
    const cancelledDate = dateFromProperty(recurrenceId, timeZone);
    if (cancelledDate) withdrawnIds.add(stableId(id, `${uid}|${cancelledDate}`));
  }
  for (const event of events) {
    const uid = unescape(first(event, 'UID')?.value ?? '').trim();
    if (!uid || !cancelledSeries.has(uid) || !(first(event, 'RRULE') || first(event, 'RDATE'))) continue;
    const startProperty = first(event, 'DTSTART');
    if (!startProperty || startProperty.params.has('TZID') || startProperty.params.get('VALUE')?.toUpperCase() !== 'DATE') continue;
    const startsOn = dateFromProperty(startProperty, timeZone);
    if (!startsOn) continue;
    for (const occurrence of recurrenceDates(event, startsOn, { today, through }) ?? []) {
      withdrawnIds.add(stableId(id, `${uid}|${occurrence}`));
    }
  }
  for (const event of events) {
    const summary = unescape(first(event, 'SUMMARY')?.value ?? '').trim();
    const uid = unescape(first(event, 'UID')?.value ?? '').trim();
    const titleQualified = titleMatch.test(summary) && !supportTitle.test(summary);
    if (!uid || !summary || summary.length > 160 || supportTitle.test(summary) ||
        (!titleQualified && !descriptionQualifies(event))) continue;
    const seriesId = stableId(id, uid);
    if (cancelledSeries.has(uid) && recurrentUids.has(uid) && first(event, 'RRULE')) continue;
    const status = (first(event, 'STATUS')?.value ?? '').toUpperCase();
    const recurrenceId = first(event, 'RECURRENCE-ID');
    if (status === 'CANCELLED' || movedTitle.test(summary)) {
      if (!recurrenceId && !recurrentUids.has(uid)) {
        withdrawnIds.add(seriesId);
      }
      continue;
    }
    if (!['', 'CONFIRMED'].includes(status) || ['PRIVATE', 'CONFIDENTIAL'].includes((first(event, 'CLASS')?.value ?? '').toUpperCase())) continue;
    const startProperty = first(event, 'DTSTART');
    if (startProperty?.params.has('TZID') && startProperty.params.get('VALUE')?.toUpperCase() === 'DATE') continue;
    const startsOn = dateFromProperty(startProperty, timeZone);
    const endsOn = dateFromProperty(first(event, 'DTEND'), timeZone, { exclusiveEnd: true });
    if (!startsOn || (endsOn && endsOn < startsOn)) continue;
    const occurrences = recurrenceDates(event, startsOn, { today, through });
    if (!occurrences?.length) continue;
    const url = unescape(first(event, 'URL')?.value ?? '').trim();
    const organizerCandidate = publicUrl.safeParse(url).data ?? sourceUrl;
    const location = unescape(first(event, 'LOCATION')?.value ?? '').trim().slice(0, 240);
    for (const occurrence of occurrences) {
      const leadId = recurrentUids.has(uid)
        ? stableId(id, `${uid}|${occurrence}`) : seriesId;
      const occurrenceEnd = endsOn && endsOn >= startsOn
        ? new Date(Date.parse(`${occurrence}T00:00:00Z`) + (Date.parse(`${endsOn}T00:00:00Z`) - Date.parse(`${startsOn}T00:00:00Z`))).toISOString().slice(0, 10)
        : null;
      leads.set(leadId, {
        id: leadId,
        title: summary,
        state,
        sourceUrl,
        notes: 'Campus public calendar lead. Confirm event details with the organizer.',
        details: { startsOn: occurrence, endsOn: occurrenceEnd, location: location || null, organizerCandidate },
      });
    }
  }
  return { leads: [...leads.values()].filter(lead => !withdrawnIds.has(lead.id)), withdrawnIds: [...withdrawnIds] };
}

function unsupported(error) {
  const message = String(error?.message ?? error);
  return /^HTTP (?:3\d\d|401|403|404|405)$/.test(message) || ['ENOTFOUND', 'ENODATA'].includes(error?.code);
}

export function makeCampusIcsSource(config, { fetchPage = fetchPublicCampusPageText, fetchFeed = fetchPublicCalendarText } = {}) {
  const { id, campusId, campusName, homepage, state, timeZone } = config;
  if (!sourceIdSchema.test(id) || !campusIdSchema.test(campusId) || !campusName?.trim() ||
      campusName.length > 160 || !states.includes(state) || typeof timeZone !== 'string') {
    throw new Error('Invalid campus iCalendar configuration');
  }
  const pageUrl = new URL(publicUrl.parse(homepage));
  if (hasExplicitPort(homepage) || pageUrl.protocol !== 'https:' || !campusHostIdentity(pageUrl.hostname)) throw new Error('Invalid campus homepage');
  new Intl.DateTimeFormat('en-US', { timeZone });
  return {
    id,
    url: pageUrl.href,
    campusId,
    campusName,
    allowEmpty: true,
    async fetchLeads(now = new Date()) {
      let page;
      try { page = await fetchPage(pageUrl.href, { campusHost: pageUrl.hostname, timeoutMs: 5000, accept: 'text/html, application/xhtml+xml;q=0.9, */*;q=0.8' }); }
      catch (error) { if (unsupported(error)) return { leads: [], unsupported: true }; throw error; }
      const feeds = new Set([
        ...discoverCalendarFeeds(page, pageUrl.href),
        ...discoverCampusSyndicationFeeds(page, pageUrl.href),
      ]);
      const pages = new Map([[pageUrl.href, page]]);
      const failures = [];
      for (const eventPage of discoverCalendarPages(page, pageUrl.href, { limit: maxCampusPages - 1 })) {
        try {
          const pageMarkup = await fetchPage(eventPage, { campusHost: pageUrl.hostname, timeoutMs: 5000, accept: 'text/html, application/xhtml+xml;q=0.9, */*;q=0.8' });
          pages.set(eventPage, pageMarkup);
          for (const feed of [
            ...discoverCalendarFeeds(pageMarkup, eventPage, { limit: maxFeeds }),
            ...discoverCampusSyndicationFeeds(pageMarkup, eventPage, { limit: maxFeeds }),
          ]) feeds.add(feed);
        } catch (error) {
          if (!unsupported(error)) failures.push(error);
        }
      }
      const boundedFeeds = [...feeds].slice(0, maxFeeds);
      const utcToday = now.toISOString().slice(0, 10);
      const today = shiftUtcCalendarYear(utcToday, -1);
      const through = nextUtcDay(shiftUtcCalendarYear(utcToday, 1));
      const leads = new Map();
      const withdrawnIds = new Set();
      const legacyWithdrawals = [];
      const leadKeys = new Set();
      let successfulFeeds = 0;
      for (const feedUrl of boundedFeeds) {
        let body;
        try { body = await fetchFeed(feedUrl, { campusHost: pageUrl.hostname, timeoutMs: 5000 }); }
        catch (error) { if (!unsupported(error)) failures.push(error); continue; }
        let result;
        try {
          result = /<(?:[\w.-]+:)?(?:rss\b|feed\b|rdf:RDF\b)/i.test(body)
            ? parseCampusSyndication(body, { id, state, timeZone, sourceUrl: feedUrl }, { today, through })
            : parseCampusIcs(body, { id, state, timeZone, sourceUrl: feedUrl }, { today, through });
        }
        catch (error) { failures.push(error); continue; }
        successfulFeeds += 1;
        for (const lead of result.leads) {
          const key = normalizedEventKey(lead);
          if (!leads.has(lead.id) && !leadKeys.has(key)) { leads.set(lead.id, lead); leadKeys.add(key); }
        }
        for (const id of result.withdrawnIds) withdrawnIds.add(id);
        if (result.legacyWithdrawals) legacyWithdrawals.push(...result.legacyWithdrawals);
      }
      for (const [eventPage, pageMarkup] of pages) {
        for (const parser of [parseCampusJsonLd, parseCampusHEvents, parseCampusMicrodata]) {
          let result;
          try { result = parser(pageMarkup, { id, state, timeZone, sourceUrl: eventPage }, { today, through, includeCampusSeries:true }); }
          catch (error) { failures.push(error); continue; }
          for (const lead of result.leads) {
            const key = normalizedEventKey(lead);
            if (!leads.has(lead.id) && !leadKeys.has(key)) { leads.set(lead.id, lead); leadKeys.add(key); }
          }
          for (const id of result.withdrawnIds) withdrawnIds.add(id);
          if (result.legacyWithdrawals) legacyWithdrawals.push(...result.legacyWithdrawals);
        }
      }
      if (successfulFeeds === 0 && leads.size === 0 && withdrawnIds.size === 0) {
        if (failures.length) throw failures[0];
        return { leads: [], unsupported: true };
      }
      return { leads: [...leads.values()].filter(lead => !withdrawnIds.has(lead.id)), withdrawnIds: [...withdrawnIds],
        ...(legacyWithdrawals.length ? { legacyWithdrawals } : {}) };
    },
  };
}
