function seriesName(title) {
  const normalized = title.toLowerCase()
    .replace(/(?:\s|[’'])+(?:20\d{2}|\d{2}|\d+\.\d+|[ivxlcdm]+)$/i, '')
    .replace(/[^a-z0-9]+/g, '');
  const generic = /^(.*)(?:hackathon|hackfest|hackday)$/.exec(normalized);
  return generic?.[1] ? generic[1] : normalized;
}

function address(value) {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    return { host: url.hostname.replace(/^www\./, ''), path: url.pathname.replace(/\/+$/, '') };
  } catch {
    return null;
  }
}

function sameSource(link, source) {
  if (!link || link.host !== source.host) return false;
  if (link.path === source.path) return true;
  return link.path.startsWith(`${source.path}/`) || source.path.startsWith(`${link.path}/`);
}

function inWindow(value, { from, through }) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value &&
    value >= from && value <= through;
}

export function scoreCoverage(expected, output, window) {
  if (!Array.isArray(expected) || expected.length !== 20 ||
      new Set(expected.map(item => item.school)).size !== 20) {
    throw new Error('The coverage benchmark must contain exactly 20 distinct schools.');
  }

  const cliOutput = Array.isArray(output.events) && output.discovery && typeof output.more === 'boolean';
  const verifiedRows = cliOutput
    ? output.events.map(row => ({ ...row, startsOn: row.startsOn ?? row.dates?.split(' – ')[0] }))
    : output.verified;
  const windowResult = cliOutput ? output.discovery.window : output.window;
  const leadRows = cliOutput ? output.discovery.leadCandidates : output.leadCandidates;
  const deduplicatedRows = cliOutput ? output.discovery.deduplicated ?? [] : output.deduplicated ?? [];
  if (output.query !== null || (cliOutput && (output.more !== false || output.discovery.more !== false)) ||
      windowResult?.from !== window.from || windowResult?.through !== window.through ||
      !Array.isArray(verifiedRows) || !Array.isArray(leadRows)) {
    throw new Error('Expected complete, unfiltered Finder results for the benchmark date window.');
  }

  const names = new Set();
  return expected.map(({ school, event, urls, aliases = [] }) => {
    const titles = new Set([event, ...aliases].map(seriesName));
    const sources = urls.map(address);
    if (!school || titles.has('') || [...titles].some(title => names.has(title)) ||
        !sources.length || sources.some(source => !source)) {
      throw new Error(`Invalid or ambiguous coverage entry for ${school || '(unnamed school)'}.`);
    }
    for (const title of titles) names.add(title);
    const matches = (title, links) => typeof title === 'string' &&
      titles.has(seriesName(title)) &&
      links.some(value => sources.some(source => sameSource(address(value), source)));
    const verifiedLinks = row => [row.organizer, ...(row.sources ?? []).map(source => source.url)];
    const verified = verifiedRows.some(row => inWindow(row.startsOn, window) &&
      [row.name, ...(row.aliases ?? [])].some(title => matches(title, verifiedLinks(row))));
    const lead = !verified && (
      leadRows.some(row => inWindow(row.startsOn, window) && (
        matches(row.title, [row.url, row.source]) ||
        (row.alsoFrom ?? []).some(extra => matches(extra.title, [extra.url, extra.source]))
      )) ||
      deduplicatedRows.some(row => row.verifiedId && row.verification === 'lead' &&
        inWindow(row.startsOn, window) && matches(row.title, [row.url, row.source]))
    );
    return { school, event, status: verified ? 'verified' : lead ? 'lead' : 'missing' };
  });
}
