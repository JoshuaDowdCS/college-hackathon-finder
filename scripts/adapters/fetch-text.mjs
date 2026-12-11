import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { StringDecoder } from 'node:string_decoder';

const maxBytes = 2_000_000;

export async function fetchText(url, { timeoutMs = 12000, headers, byteLimit = maxBytes, method = 'GET', body } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 12000 || !Number.isSafeInteger(byteLimit) || byteLimit < 1 || byteLimit > maxBytes) throw new RangeError('Invalid discovery timeout');
  const response = await fetch(url, {
    method,
    ...(body === undefined ? {} : { body }),
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > byteLimit) {
      await reader.cancel();
      throw new Error('Discovery response exceeds size limit');
    }
    text += decoder.decode(value, { stream: true });
  }
}

export function isPublicIPv4(address) {
  if (typeof address !== 'string' || isIP(address) !== 4) return false;
  const octets = address.split('.').map(Number);
  const [a, b, c] = octets;
  const reserved = a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113);
  return !reserved;
}

export function pinnedIPv4Lookup(address) {
  return (_hostname, options, callback) => {
    if (options?.all) callback(null, [{ address, family: 4 }]);
    else callback(null, address, 4);
  };
}

function campusBaseHost(hostname) {
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+edu$/i.test(hostname)) return null;
  const labels = hostname.toLowerCase().replace(/^(?:www|events|calendar)\./, '').split('.');
  return labels.slice(-2).join('.');
}

function campusExactHost(hostname) {
  return typeof hostname === 'string' && hostname.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(hostname) &&
    /^[a-z]{2,63}$/i.test(hostname.split('.').at(-1)) && !isIP(hostname) &&
    !/\.(?:local|localhost|internal|invalid|test|example|onion)$/i.test(hostname) ? hostname.toLowerCase() : null;
}

function campusHostIdentity(hostname) {
  return campusBaseHost(hostname) ?? campusExactHost(hostname);
}

function hasExplicitPort(input) {
  const authority = String(input).replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/, 1)[0];
  return authority.includes(':');
}

async function fetchPinnedPublicText(url, { timeoutMs, accept, errorLabel, resolveHost = lookup, requestHttps = httpsRequest }) {
  let dnsTimer;
  const answer = await Promise.race([
    resolveHost(url.hostname, { family: 4 }),
    new Promise((_, reject) => { dnsTimer = setTimeout(() => reject(new Error(`${errorLabel} DNS lookup timed out`)), 1000); }),
  ]).finally(() => clearTimeout(dnsTimer));
  const { address } = answer;
  if (!isPublicIPv4(address)) throw new Error(`${errorLabel} host did not resolve to a public IPv4 address`);

  return new Promise((resolve, reject) => {
    const request = requestHttps(url, {
      agent: false,
      family: 4,
      headers: { accept },
      lookup: pinnedIPv4Lookup(address),
      servername: url.hostname,
      signal: AbortSignal.timeout(timeoutMs),
    }, response => {
      if (response.statusCode < 200 || response.statusCode >= 300 || !response.statusCode) {
        const error = new Error(`HTTP ${response.statusCode ?? 'unknown'}`);
        response.on('error', reject);
        response.destroy(error);
        reject(error);
        return;
      }
      let body = '';
      let bytes = 0;
      const decoder = new StringDecoder('utf8');
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          request.destroy(new Error('Discovery response exceeds size limit'));
          return;
        }
        body += decoder.write(chunk);
      });
      response.on('end', () => resolve(body + decoder.end()));
      response.on('error', reject);
      response.on('aborted', () => reject(new Error(`${errorLabel} response aborted`)));
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`${errorLabel} request timed out`)));
    request.on('error', reject);
    request.end();
  });
}

export function publicHttpsUrl(input) {
  const url = URL.parse(input);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password ||
      isIP(url.hostname) || url.hostname.length > 253 || !/^[a-z]{2,63}$/i.test(url.hostname.split('.').at(-1)) ||
      /\.(?:local|localhost|internal|invalid|test|example|onion)$/i.test(url.hostname) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(url.hostname)) return null;
  return url;
}

export async function fetchPublicHttpsText(input, { timeoutMs = 5000, resolveHost, requestHttps } = {}) {
  const url = publicHttpsUrl(input);
  if (!url || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    throw new Error('Invalid public HTTPS request');
  }
  return fetchPinnedPublicText(url, {
    timeoutMs, resolveHost, requestHttps,
    accept: 'text/html, application/xhtml+xml;q=0.9',
    errorLabel: 'Organizer page',
  });
}

export async function fetchPublicHttpsResponse(input, { timeoutMs = 3000, resolveHost = lookup, requestHttps = httpsRequest } = {}) {
  const url = publicHttpsUrl(input);
  if (!url || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    throw new Error('Invalid public HTTPS request');
  }
  let dnsTimer;
  const answer = await Promise.race([
    resolveHost(url.hostname, { family: 4 }),
    new Promise((_, reject) => { dnsTimer = setTimeout(() => reject(new Error('Organizer DNS lookup timed out')), 1000); }),
  ]).finally(() => clearTimeout(dnsTimer));
  if (!isPublicIPv4(answer?.address)) throw new Error('Organizer host did not resolve to a public IPv4 address');

  return new Promise((resolve, reject) => {
    const request = requestHttps(url, {
      method: 'GET',
      agent: false,
      family: 4,
      headers: { accept: 'text/html, application/xhtml+xml;q=0.9' },
      lookup: pinnedIPv4Lookup(answer.address),
      servername: url.hostname,
      signal: AbortSignal.timeout(timeoutMs),
    }, response => {
      const statusCode = response.statusCode;
      const location = response.headers?.location;
      response.on('error', () => {});
      response.destroy();
      if (!Number.isInteger(statusCode)) reject(new Error('Organizer returned an invalid HTTP status'));
      else resolve({ statusCode, ...(typeof location === 'string' ? { location } : {}) });
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('Organizer request timed out')));
    request.on('error', reject);
    request.end();
  });
}

export async function fetchPublicEduText(input, { timeoutMs = 5000, accept = 'application/json', resolveHost, requestHttps } = {}) {
  const url = new URL(input);
  const authority = String(input).replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/, 1)[0];
  if (url.protocol !== 'https:' || hasExplicitPort(input) || authority.includes('@') || url.port || url.username || url.password || !campusBaseHost(url.hostname) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    throw new Error('Invalid campus calendar request');
  }
  return fetchPinnedPublicText(url, { timeoutMs, accept, errorLabel: 'Campus calendar', resolveHost, requestHttps });
}

export async function fetchPublicCampusPageText(input, { campusHost, timeoutMs = 5000, accept = 'application/json', resolveHost, requestHttps } = {}) {
  const url = new URL(input);
  const authority = String(input).replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/, 1)[0];
  const identity = campusHostIdentity(campusHost ?? '');
  const strictHost = !campusBaseHost(campusHost ?? '');
  const sameCampus = strictHost ? url.hostname.toLowerCase() === identity :
    identity && (url.hostname.toLowerCase() === identity || url.hostname.toLowerCase().endsWith(`.${identity}`));
  if (url.protocol !== 'https:' || hasExplicitPort(input) || authority.includes('@') || url.port || url.username || url.password ||
      !sameCampus || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    throw new Error('Invalid campus calendar request');
  }
  return fetchPinnedPublicText(url, { timeoutMs, accept, errorLabel: 'Campus calendar', resolveHost, requestHttps });
}

export async function fetchPublicCalendarText(input, { campusHost, timeoutMs = 5000, resolveHost, requestHttps } = {}) {
  const url = new URL(input);
  const base = campusHostIdentity(campusHost ?? '');
  const strictHost = !campusBaseHost(campusHost ?? '');
  const sameCampus = strictHost ? url.hostname.toLowerCase() === base :
    base && (url.hostname.toLowerCase() === base || url.hostname.toLowerCase().endsWith(`.${base}`));
  const publicGoogleCalendar = url.hostname === 'calendar.google.com' && /^\/calendar\/ical\//.test(url.pathname);
  const public25LiveCalendar = url.hostname === '25livepub.collegenet.com' &&
    /^\/calendars\/[a-z0-9_-]{1,100}\.ics$/i.test(url.pathname);
  if (url.protocol !== 'https:' || hasExplicitPort(input) || url.port || url.username || url.password ||
      (!sameCampus && !publicGoogleCalendar && !public25LiveCalendar) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    throw new Error('Invalid public campus calendar feed request');
  }
  return fetchPinnedPublicText(url, {
    timeoutMs,
    resolveHost,
    requestHttps,
    accept: 'text/calendar, text/html, application/xhtml+xml, application/json;q=0.9, */*;q=0.8',
    errorLabel: 'Campus feed',
  });
}
