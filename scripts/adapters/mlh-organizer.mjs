import { parse } from 'parse5';
import { publicUrl } from '../../src/model.mjs';
import { fetchPublicHttpsResponse } from './fetch-text.mjs';

const maxProbes = 8;
const maxConcurrentProbes = 4;
const probeTimeoutMs = 1500;
const probeBudgetMs = 8000;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const multiLabelPublicSuffixes = new Set([
  'ac.uk', 'co.uk', 'gov.uk', 'org.uk', 'com.au', 'net.au', 'org.au', 'edu.au',
  'co.nz', 'org.nz', 'com.br', 'com.cn', 'com.sg', 'com.mx', 'co.jp', 'co.in',
  'co.za', 'com.tw', 'com.hk',
]);
const platformHosts = [
  'mlh.com', 'mlh.io', 'devpost.com', 'luma.com', 'lu.ma', 'eventbrite.com',
  'hackclub.com', 'devfolio.co', 'unstop.com', 'hackathon.io', 'hackathon.com',
  'discord.com', 'discord.gg', 'github.com', 'github.io',
  'twitter.com', 'x.com', 'instagram.com', 'facebook.com', 'linkedin.com',
  'tiktok.com', 'youtube.com', 'youtu.be', 'reddit.com', 'threads.net', 'bsky.app',
  'pinterest.com', 'twitch.tv', 'snapchat.com', 'linktr.ee', 'beacons.ai', 'bio.site', 'meetup.com',
];

function hostMatches(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function isPlatformHost(hostname) {
  const host = hostname.toLowerCase();
  return platformHosts.some(domain => hostMatches(host, domain));
}

export function isMlhPlatformUrl(input) {
  try { return isPlatformHost(new URL(input).hostname); }
  catch { return false; }
}

function registrableHost(hostname) {
  const host = hostname.toLowerCase().replace(/^www\./, '');
  const labels = host.split('.');
  if (labels.length < 2) return host;
  const topLevel = labels.at(-1);
  const suffix = labels.slice(-2).join('.');
  if (multiLabelPublicSuffixes.has(suffix) && labels.length >= 3) return labels.slice(-3).join('.');
  if (topLevel.length === 2) return host;
  return labels.slice(-2).join('.');
}

function externalSiteLinks(markup, eventUrl) {
  if (typeof markup !== 'string' || markup.length > 2_000_000) return [];
  let document;
  try { document = parse(markup); } catch { return []; }
  const pending = [document];
  const links = new Map();
  let nodes = 0;
  while (pending.length && nodes < 100_000) {
    const node = pending.pop();
    nodes++;
    if (node.tagName === 'a') {
      const href = node.attrs?.find(attribute => attribute.name === 'href')?.value;
      if (href) {
        try {
          const candidate = publicUrl.safeParse(new URL(href, eventUrl).href);
          if (candidate.success && !isPlatformHost(new URL(candidate.data).hostname)) {
            links.set(candidate.data, new URL(candidate.data));
          }
        } catch {}
      }
    }
    for (const child of node.childNodes ?? []) pending.push(child);
    if (node.content) pending.push(node.content);
  }
  if (pending.length) return [];
  return [...links.values()];
}

function fallbackSite(markup, eventUrl) {
  const links = externalSiteLinks(markup, eventUrl);
  if (!links.length) return null;
  const hosts = new Set(links.map(link => registrableHost(link.hostname)));
  if (hosts.size !== 1) return null;
  links.sort((a, b) => a.pathname.length - b.pathname.length || a.href.localeCompare(b.href));
  return links[0].href;
}

function upgradeHttpUrl(input) {
  if (typeof input !== 'string') return null;
  let url;
  try { url = new URL(input); } catch { return null; }
  if (url.protocol !== 'http:' || url.port || url.username || url.password) return null;
  url.protocol = 'https:';
  return publicUrl.safeParse(url.href).data ?? null;
}

export function createMlhOrganizerResolver({ probeOrganizer = fetchPublicHttpsResponse, now = Date.now } = {}) {
  let probes = 0;
  let active = 0;
  let deadline = null;
  const waiters = [];

  async function acquire() {
    if (active < maxConcurrentProbes) {
      active++;
      return;
    }
    await new Promise(resolve => waiters.push(resolve));
    active++;
  }

  function release() {
    active--;
    waiters.shift()?.();
  }

  async function probe(url, externalDeadline) {
    if (probes >= maxProbes) return null;
    deadline ??= now() + probeBudgetMs;
    await acquire();
    try {
      if (probes >= maxProbes) return null;
      const remaining = Math.min(deadline, externalDeadline ?? Number.POSITIVE_INFINITY) - now();
      if (remaining <= 0) return null;
      probes++;
      const timeoutMs = Math.min(probeTimeoutMs, remaining);
      let timer;
      try {
        return await Promise.race([
          probeOrganizer(url, { timeoutMs }),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
        ]);
      } finally { clearTimeout(timer); }
    } catch {
      return null;
    } finally {
      release();
    }
  }

  async function resolve({ markup, eventUrl, publishedUrl, deadline: externalDeadline }) {
    if (isMlhPlatformUrl(publishedUrl)) {
      const published = publicUrl.safeParse(publishedUrl);
      if (published.success) return fallbackSite(markup, eventUrl) ?? published.data;
    }
    const keepOrFallback = url => {
      const parsed = new URL(url);
      return isPlatformHost(parsed.hostname) ? fallbackSite(markup, eventUrl) ?? url : url;
    };
    const published = publicUrl.safeParse(publishedUrl);
    if (published.success) {
      return keepOrFallback(published.data);
    }

    const upgraded = upgradeHttpUrl(publishedUrl);
    if (!upgraded) return null;
    const response = await probe(upgraded, externalDeadline);
    if (response?.statusCode >= 200 && response.statusCode < 300) return keepOrFallback(upgraded);
    if (!redirectStatuses.has(response?.statusCode) || typeof response.location !== 'string' || !response.location.trim()) return null;

    let target;
    try { target = new URL(response.location.trim(), upgraded); } catch { return null; }
    if (target.protocol !== 'https:' || target.hostname.toLowerCase() !== new URL(upgraded).hostname.toLowerCase() ||
        target.port || target.username || target.password) return null;
    const safeTarget = publicUrl.safeParse(target.href);
    if (!safeTarget.success) return null;
    const final = await probe(safeTarget.data, externalDeadline);
    return final?.statusCode >= 200 && final.statusCode < 300 ? keepOrFallback(safeTarget.data) : null;
  }

  return { resolve };
}
