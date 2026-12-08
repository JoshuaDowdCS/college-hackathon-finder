import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';

const maxBytes = 2_000_000;

export async function fetchText(url, { timeoutMs = 12000 } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 12000) throw new RangeError('Invalid discovery timeout');
  const response = await fetch(url, {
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
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new Error('Discovery response exceeds size limit');
    }
    text += decoder.decode(value, { stream: true });
  }
}

export function isPublicIPv4(address) {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c, d] = octets;
  const reserved = a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113);
  if (reserved) return false;
  if (a === 192 && b === 0 && c === 0 && (d === 170 || d === 171)) return false;
  return true;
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

async function fetchPinnedPublicText(url, { timeoutMs, accept, errorLabel }) {
  let dnsTimer;
  const answer = await Promise.race([
    lookup(url.hostname, { family: 4 }),
    new Promise((_, reject) => { dnsTimer = setTimeout(() => reject(new Error('Campus calendar DNS lookup timed out')), 1000); }),
  ]).finally(() => clearTimeout(dnsTimer));
  const { address } = answer;
  if (!isPublicIPv4(address)) throw new Error('Campus calendar host did not resolve to a public IPv4 address');

  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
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
      response.setEncoding('utf8');
      response.on('data', chunk => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxBytes) {
          request.destroy(new Error('Discovery response exceeds size limit'));
          return;
        }
        body += chunk;
      });
      response.on('end', () => resolve(body));
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('Campus calendar response aborted')));
    });
      request.setTimeout(timeoutMs, () => request.destroy(new Error(`${errorLabel} request timed out`)));
    request.on('error', reject);
    request.end();
  });
}

export async function fetchPublicEduText(input, { timeoutMs = 5000, accept = 'application/json' } = {}) {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !campusBaseHost(url.hostname) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    throw new Error('Invalid campus calendar request');
  }
  return fetchPinnedPublicText(url, { timeoutMs, accept, errorLabel: 'Campus calendar' });
}

export async function fetchPublicCalendarText(input, { campusHost, timeoutMs = 5000 } = {}) {
  const url = new URL(input);
  const base = campusBaseHost(campusHost ?? '');
  const sameCampus = base && (url.hostname.toLowerCase() === base || url.hostname.toLowerCase().endsWith(`.${base}`));
  const publicGoogleCalendar = url.hostname === 'calendar.google.com' && /^\/calendar\/ical\//.test(url.pathname);
  const public25LiveCalendar = url.hostname === '25livepub.collegenet.com' &&
    /^\/calendars\/[a-z0-9_-]{1,100}\.ics$/i.test(url.pathname);
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      (!sameCampus && !publicGoogleCalendar && !public25LiveCalendar) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    throw new Error('Invalid public campus calendar feed request');
  }
  return fetchPinnedPublicText(url, {
    timeoutMs,
    accept: 'text/calendar, text/html, application/xhtml+xml, application/json;q=0.9, */*;q=0.8',
    errorLabel: 'Campus feed',
  });
}
