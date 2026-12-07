import { html } from 'hono/html';
import { labels } from './catalog.mjs';
import { states } from './model.mjs';

const siteName = 'Hackathon Finder';
const descriptionDefault = 'Find U.S. college hackathons, application deadlines, and official organizer links.';
const stateNames = 'Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|District of Columbia|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming'.split('|');
const namesByState = Object.fromEntries(states.map((code, index) => [code, stateNames[index]]));

const dateLabels = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
});
const sortOptions = { open: 'Applications open first', deadline: 'Upcoming deadlines', event: 'Upcoming event dates' };
const reportFields = {
  deadline: 'Application deadline', event_status: 'Event status', dates: 'Event dates',
  application: 'Application link or registration status', eligibility: 'Eligibility', other: 'Other listing detail',
};
const sourceKinds = { organizer: 'Organizer', university: 'University', directory: 'Directory' };
const editionPath = id => '/events/' + encodeURIComponent(id);
const correctionPath = id => editionPath(id) + '/correction';

function dateText(day) {
  return dateLabels.format(new Date(day + 'T00:00:00Z'));
}

function dateElement(day) {
  return html`<time datetime="${day}">${dateText(day)}</time>`;
}

function eventDates(row) {
  if (!row.starts_on) return 'Event date unknown';
  if (!row.ends_on || row.starts_on === row.ends_on) return dateElement(row.starts_on);
  return html`${dateElement(row.starts_on)} – ${dateElement(row.ends_on)}`;
}

function deadline(row) {
  if (row.deadline_at && row.time_zone) {
    const date = new Date(row.deadline_at);
    const formatted = new Intl.DateTimeFormat('en-US', {
      timeZone: row.time_zone, month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    }).format(date);
    return html`<time datetime="${date.toISOString()}">${formatted}</time>`;
  }
  return row.deadline_on ? dateElement(row.deadline_on) : 'Deadline unknown';
}

function statusLabel(row) {
  const status = row.effective_status || row.registration || 'unknown';
  return html`<span class="tag status-${status}">${labels.status[status] || labels.status.unknown}</span>`;
}

function verificationLabel(row) {
  return html`<span class="verification verification-${row.verification}">${labels.verification[row.verification]}</span>`;
}

function location(row) {
  return [row.city, row.state].filter(Boolean).join(', ');
}

export function layout({ title = siteName, description = descriptionDefault, canonical, body }) {
  const pageTitle = title === siteName ? title : title + ' | ' + siteName;
  return html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${pageTitle}</title>
  <meta name="description" content="${description}">
  ${canonical ? html`<link rel="canonical" href="${canonical}"><meta property="og:url" content="${canonical}">` : ''}
  <meta property="og:title" content="${pageTitle}">
  <meta property="og:description" content="${description}">
  <meta property="og:type" content="website">
  <meta name="twitter:card" content="summary">
  <link rel="stylesheet" href="/style.css">
  <script src="/search.js" defer></script>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="site-header">
  <div class="wrapper header-content">
    <a class="brand" href="/">Hackathon Finder</a>
    <nav aria-label="Main navigation">
      <a href="/">Browse events</a>
      <a href="/coverage">Coverage</a>
      <a class="nav-submit" href="/submit">Submit an event</a>
    </nav>
  </div>
</header>
<main id="main" tabindex="-1">${body}</main>
<footer class="site-footer">
  <div class="wrapper footer-content">
    <span class="brand">Hackathon Finder</span>
    <nav aria-label="Footer navigation">
      <a href="/coverage">Verification and coverage</a>
      <a href="/submit">Submit an event</a>
    </nav>
  </div>
</footer>
</body>
</html>`;
}

function options(choices, selected, placeholder) {
  return html`${placeholder !== undefined ? html`<option value="">${placeholder}</option>` : ''}
    ${Object.entries(choices).map(([value, label]) => value === selected
      ? html`<option value="${value}" selected>${label}</option>`
      : html`<option value="${value}">${label}</option>`)}`;
}

function facet(name, label, choices, value, placeholder) {
  return html`<label class="field">${label}<select name="${name}">${options(choices, value, placeholder)}</select></label>`;
}

function pageLink(filters, page) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (key !== 'page' && value && !(key === 'sort' && value === 'open')) params.set(key, value);
  }
  if (page > 1) params.set('page', page);
  return params.size ? '/?' + params : '/';
}

function eventCard(row) {
  return html`<li><article class="event-row">
    <div class="event-main">
      <div class="row-flags">${statusLabel(row)}${verificationLabel(row)}</div>
      <h3><a href="${editionPath(row.id)}">${row.name}</a></h3>
      <p class="campus">${row.campus}</p>
      <ul class="event-meta">
        <li>${eventDates(row)}</li>
        <li>${location(row)}</li>
        <li>${labels.format[row.format]}</li>
      </ul>
    </div>
    <div class="row-deadline">
      <span class="mini-label">Application deadline</span>
      <strong>${deadline(row)}</strong>
    </div>
  </article></li>`;
}

export function directory({ filters, rows, more, stale = false }) {
  const fields = ['state','format','verification','status','from','to','scope'];
  const active = fields.filter(field => filters[field]).length;
  const narrowed = active > 0 || Boolean(filters.q);
  const page = filters.page || 1;
  const headline = narrowed ? 'Search results' : 'Hackathon directory';
  const summary = rows.length
    ? `${rows.length}${more ? '+' : ''} ${rows.length === 1 && !more ? 'event' : 'events'}${page > 1 ? ' on this page' : ''}`
    : '0 events';

  return html`<section class="hero">
    <div class="wrapper">
      <h1>Find your next<br class="hero-break"> college hackathon.</h1>
      <p>Browse U.S. college events, check application deadlines, and find official organizer links.</p>
    </div>
  </section>
  <div class="wrapper directory">
    ${stale ? html`<p class="notice">The catalog refresh is delayed. Check organizers for recent changes.</p>` : ''}
    <form class="search-form" method="get" action="/" aria-label="Find hackathons">
      <div class="search-line">
        <label class="field search-field" for="query">Search events and schools
          <input id="query" name="q" type="search" placeholder="Event, school, or city" value="${filters.q || ''}" maxlength="120">
        </label>
        <button class="button" type="submit">Search</button>
      </div>
      <p id="search-loading" role="status" hidden>Loading search results…</p>
      <details class="filter-panel" ${active ? html`open` : ''}>
        <summary>Filters${active ? html` <span class="active-count">${active} active</span>` : ''}</summary>
        <fieldset class="filters">
          <legend class="sr-only">Filter hackathons</legend>
          ${facet('state','State',namesByState,filters.state,'Any state')}
          ${facet('format','Format',labels.format,filters.format,'Any format')}
          ${facet('status','Registration',labels.status,filters.status,'Any status')}
          ${facet('verification','Verification',labels.verification,filters.verification,'Any verification')}
          <label class="field">Event starts from<input type="date" name="from" value="${filters.from || ''}"></label>
          <label class="field">Event starts by<input type="date" name="to" value="${filters.to || ''}"></label>
          ${facet('scope','Which editions',{ '':'Upcoming and undated',all:'All editions, including past' },filters.scope)}
          <div class="filter-actions">
            <button class="button secondary" type="submit">Apply filters</button>
            ${active ? html`<a href="${pageLink({ q: filters.q, sort: filters.sort },1)}">Clear filters</a>` : ''}
          </div>
        </fieldset>
      </details>
      <div class="results-toolbar">
        <div><h2>${headline}</h2><p>${summary}</p></div>
        <div class="sort-control">
          ${facet('sort','Sort by',sortOptions,filters.sort || 'open')}
          <button class="button secondary" type="submit">Sort</button>
        </div>
      </div>
    </form>
    ${rows.length ? html`<ol class="event-list">${rows.map(eventCard)}</ol>` : html`<div class="empty-state">
      <h3>${narrowed ? 'No events match this search' : page > 1 ? 'No events on this page' : 'No upcoming listings yet'}</h3>
      <p>${narrowed ? 'Try a different event or school name, or clear filters to broaden your search.' : page > 1 ? 'Return to the first page to browse the latest results.' : 'Check again after the next catalog update, browse past editions, or send an event for review.'}</p>
      ${narrowed || page > 1 ? html`<a class="button secondary" href="/">Clear search and filters</a>` : html`<a class="button secondary" href="/?scope=all">Browse all editions</a> <a href="/submit">Submit an event</a>`}
    </div>`}
    ${page > 1 || more ? html`<nav class="pagination" aria-label="Result pages">
      ${page > 1 ? html`<a class="button secondary" href="${pageLink(filters,page-1)}" rel="prev">Previous</a>` : ''}
      <span>Page ${page}</span>
      ${more && page < 10000 ? html`<a class="button secondary" href="${pageLink(filters,page+1)}" rel="next">Next</a>` : ''}
    </nav>` : ''}
  </div>`;
}

function verified(row) {
  if (!row.verified_at) return '';
  const date = new Date(row.verified_at);
  return html`<time datetime="${date.toISOString()}">${dateLabels.format(date)}</time>`;
}

export function details(row) {
  const open = row.effective_status === 'open' && row.application_url;
  return html`<div class="wrapper detail-page">
    <nav class="breadcrumb" aria-label="Breadcrumb"><a href="/">Browse events</a></nav>
    <header class="detail-header">
      <div class="row-flags">${statusLabel(row)}${verificationLabel(row)}</div>
      <h1>${row.name}</h1>
      <p class="campus">${row.campus}</p>
      <ul class="event-meta">
        <li>${eventDates(row)}</li>
        <li>${location(row)}</li>
        <li>${labels.format[row.format]}</li>
      </ul>
    </header>
    <div class="detail-grid">
      <aside class="application-panel" aria-labelledby="application-title">
        <h2 id="application-title">Applications</h2>
        ${statusLabel(row)}
        <dl>
          <dt>Application deadline</dt><dd>${deadline(row)}</dd>
          ${row.time_zone && !row.deadline_at && row.deadline_on ? html`<dt>Organizer time zone</dt><dd>${row.time_zone.replaceAll('_',' ')}</dd>` : ''}
        </dl>
        ${row.effective_status === 'recheck' ? html`<p>Check the organizer’s site for current registration details.</p>` : ''}
        ${open ? html`<a class="button" href="${row.application_url}" rel="external">Apply on the organizer’s site</a>` : ''}
        <a class="${open ? 'organizer-link' : 'button secondary'}" href="${row.organizer_url}" rel="external">Visit the organizer’s site</a>
      </aside>
      <div class="detail-content">
        <section aria-labelledby="eligibility-title">
          <h2 id="eligibility-title">Eligibility</h2>
          <p>${row.eligibility || 'Eligibility details are unavailable. Check the organizer’s site for requirements.'}</p>
        </section>
        <section aria-labelledby="sources-title">
          <h2 id="sources-title">Sources and verification</h2>
          <p>${verificationLabel(row)}${row.verified_at ? html` <span class="checked">· ${row.verification === 'verified' ? 'Last verified' : 'Last checked'} ${verified(row)}</span>` : ''}</p>
          ${row.sources?.length ? html`<ul class="sources">${row.sources.map(source => html`<li>
            <a href="${source.url}" rel="external">${source.label}</a>
            <small>${sourceKinds[source.kind]} · ${source.claims.join(', ')}</small>
          </li>`)}</ul>` : html`<p>Source details are unavailable.</p>`}
          <a class="button secondary" href="${correctionPath(row.id)}">Report a correction</a>
        </section>
      </div>
    </div>
  </div>`;
}

const coverageStats = {
  found: 'Events found', nothing_found: 'None found', failed: 'Search failed', never_searched: 'Never searched',
};

export function coverage(rows) {
  return html`<div class="wrapper content-page">
    <header><h1>Campus coverage</h1>
    <p>See which campuses have been searched and how the directory verifies listings.</p></header>
    <section aria-labelledby="coverage-results"><h2 id="coverage-results">Coverage by state and institution type</h2>
      ${rows.length ? html`<div class="table-scroll" tabindex="0" role="region" aria-label="Campus coverage table">
        <table><caption class="sr-only">Campus search outcomes by state, institution type and IPEDS year</caption>
          <thead><tr><th scope="col">State</th><th scope="col">Institution type</th><th scope="col">IPEDS year</th>${Object.values(coverageStats).map(name => html`<th scope="col">${name}</th>`)}</tr></thead>
          <tbody>${rows.map(row => html`<tr><th scope="row">${namesByState[row.state] || row.state}</th><td>${row.institution_type}</td><td>${row.dataset_year}</td>${Object.keys(coverageStats).map(key => html`<td>${row[key]}</td>`)}</tr>`)}</tbody>
        </table>
      </div>` : html`<p>Campus coverage counts are awaiting their first publication.</p>`}
    </section>
    <section class="methodology" aria-labelledby="methodology-title"><h2 id="methodology-title">How verification works</h2>
      <p>The campus baseline uses the NCES Integrated Postsecondary Education Data System (IPEDS), including two-year institutions in all 50 states and Washington, D.C. Qualifying collegiate events outside the baseline can appear in the directory.</p>
      <p>Organizer or university sources establish event dates and affiliation for verified editions. Directory listings may surface as leads while those details await verification. Registration claims can change and are marked for rechecking when the evidence is stale or disputed.</p>
      <p><strong>Events found</strong> and <strong>None found</strong> describe completed campus checks. <strong>Search failed</strong> tracks attempts that could not finish. <strong>Never searched</strong> identifies remaining coverage gaps. A completed search may miss events announced later.</p>
    </section>
  </div>`;
}

export function report({ kind, edition, token, error, success }) {
  const correction = kind === 'correction';
  const title = correction ? 'Report a correction' : 'Submit an event';
  const destination = correction ? correctionPath(edition.id) : '/submit';
  return html`<div class="wrapper content-page narrow">
    ${correction ? html`<nav class="breadcrumb" aria-label="Breadcrumb"><a href="${editionPath(edition.id)}">Back to ${edition.name}</a></nav>` : ''}
    <header>
      <h1>${title}</h1>
      <p>${correction ? 'Point us to an official source that confirms the change.' : 'Share a U.S. college hackathon and a link to its official organizer page.'}</p>
    </header>
    ${success ? html`<div class="notice success" role="status">
      <h2>Received for review</h2>
      <p>Thanks for helping improve the directory. Your report is in the review queue.</p>
      <a href="${correction ? editionPath(edition.id) : '/'}">${correction ? 'Return to the event' : 'Browse events'}</a>
    </div>` : html`
    ${error ? html`<div id="form-error" class="notice error" role="alert">${error}</div>` : ''}
    <form class="report-form" method="post" action="${destination}" ${error ? html`aria-describedby="form-error"` : ''}>
      <input type="hidden" name="token" value="${token || ''}">
      <label class="trap" aria-hidden="true">Website<input tabindex="-1" name="website" type="text" autocomplete="off"></label>
      ${correction ? html`
        ${facet('field','What needs correcting?',reportFields,undefined)}
        <label class="field">Proposed correction<textarea name="proposed" rows="5" minlength="2" maxlength="1000" required></textarea></label>
      ` : html`
        <label class="field">Event name<input name="name" minlength="2" maxlength="160" required></label>
        <label class="field">Host school<input name="campus" minlength="2" maxlength="160" required></label>
      `}
      <label class="field">Official source URL<input name="source_url" type="url" placeholder="https://" maxlength="2048" required></label>
      <button class="button" type="submit">${correction ? 'Send correction' : 'Send event'}</button>
    </form>`}
  </div>`;
}

export function message(title, copy) {
  return html`<div class="wrapper content-page narrow">
    <header><h1>${title}</h1><p>${copy}</p></header>
    <a class="button secondary" href="/">Browse events</a>
  </div>`;
}
