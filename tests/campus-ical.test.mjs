import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { discoverCalendarFeeds, discoverCalendarPages, discoverCampusSyndicationFeeds, makeCampusIcsSource, parseCampusHEvents, parseCampusIcs, parseCampusJsonLd, parseCampusMicrodata, parseCampusSyndication } from '../scripts/adapters/campus-ical.mjs';
import { fetchPublicCalendarText, fetchPublicCampusPageText, fetchPublicEduText } from '../scripts/adapters/fetch-text.mjs';

const homepage = 'https://www.fixture.edu/';
const config = {
  id: 'ics-auto-100001',
  campusId: '100001',
  campusName: 'Fixture College',
  homepage,
  state: 'CA',
  timeZone: 'America/Los_Angeles',
};
const range = { today: '2028-01-01', through: '2029-12-31', includeCampusSeries:true };
const feedUrl = 'https://events.fixture.edu/calendar/hackathon.ics';

function calendar(events) {
  return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${events}\r\nEND:VCALENDAR\r\n`;
}

test('campus calendar discovery accepts same-campus ICS and public Google embeds only', () => {
  const html = `<a href="/calendar/hackathon.ics">iCal</a>
    <link rel="alternate" type="text/calendar" href="https://events.fixture.edu/export?format=ics">
    <iframe src="https://calendar.google.com/calendar/embed?src=public%40group.calendar.google.com"></iframe>
    <a href="https://another.edu/calendar.ics">off-campus</a>
    <a href="http://fixture.edu/calendar.ics">insecure</a>
    <a href="https://fixture.edu/calendar.ics?token=private">tokenized</a>`;
  assert.deepEqual(discoverCalendarFeeds(html, homepage, { limit: 4 }), [
    'https://www.fixture.edu/calendar/hackathon.ics',
    'https://events.fixture.edu/export',
    'https://calendar.google.com/calendar/ical/public%40group.calendar.google.com/public/basic.ics',
    'https://fixture.edu/calendar.ics',
  ]);
});

test('.edu campus discovery continues to accept linked campus subdomains', () => {
  const markup = '<a href="https://events.fixture.edu/hackathon">Hackathon</a>' +
    '<a href="https://calendar.fixture.edu/events.ics">iCal</a>' +
    '<link rel="alternate" type="application/rss+xml" href="https://news.fixture.edu/events.rss">';
  assert.deepEqual(discoverCalendarPages(markup, homepage), [
    'https://events.fixture.edu/hackathon', 'https://calendar.fixture.edu/events.ics',
  ]);
  assert.deepEqual(discoverCalendarFeeds(markup, homepage), ['https://calendar.fixture.edu/events.ics']);
  assert.deepEqual(discoverCampusSyndicationFeeds(markup, homepage), ['https://news.fixture.edu/events.rss']);
});

test('campus calendar discovery expands repeated public Google embed src values', () => {
  const markup = '<iframe src="https://calendar.google.com/calendar/embed?src=first%40group.calendar.google.com&amp;src=second%40group.calendar.google.com"></iframe>';
  assert.deepEqual(discoverCalendarFeeds(markup, homepage), [
    'https://calendar.google.com/calendar/ical/first%40group.calendar.google.com/public/basic.ics',
    'https://calendar.google.com/calendar/ical/second%40group.calendar.google.com/public/basic.ics',
  ]);
});

test('Google embed discovery skips empty and dot-segment src values', () => {
  const markup = '<iframe src="https://calendar.google.com/calendar/embed?src=&amp;src=.&amp;src=..&amp;src=valid%40group.calendar.google.com"></iframe>';
  assert.deepEqual(discoverCalendarFeeds(markup, homepage), [
    'https://calendar.google.com/calendar/ical/valid%40group.calendar.google.com/public/basic.ics',
  ]);
});

test('repeated Google calendar src values deduplicate and share the existing feed cap', () => {
  const markup = '<a href="/calendar/first.ics">Calendar</a>' +
    '<iframe src="https://calendar.google.com/calendar/embed?src=public%40group.calendar.google.com&amp;src=public%40group.calendar.google.com&amp;src=second%40group.calendar.google.com&amp;src=third%40group.calendar.google.com"></iframe>' +
    '<iframe src="http://calendar.google.com/calendar/embed?src=insecure%40group.calendar.google.com"></iframe>' +
    '<iframe src="https://calendar.google.com/opaque?src=unapproved%40group.calendar.google.com"></iframe>';
  assert.deepEqual(discoverCalendarFeeds(markup, homepage), [
    'https://www.fixture.edu/calendar/first.ics',
    'https://calendar.google.com/calendar/ical/public%40group.calendar.google.com/public/basic.ics',
    'https://calendar.google.com/calendar/ical/second%40group.calendar.google.com/public/basic.ics',
  ]);
});

test('campus calendar discovery accepts explicit iCalendar labels on opaque same-campus links', () => {
  const markup = `<a href="/calendar/export.php?token=private#details">iCal</a>
    <a href="/events/feed?id=42&amp;key=private" aria-label="Download iCalendar">Calendar</a>
    <a href="/academics">Calendar</a>
    <a href="http://fixture.edu/calendar.php" title="iCal">insecure</a>
    <a href="https://other.edu/calendar.php" aria-label="iCalendar">external</a>
    <a href="https://calendar.google.com/opaque?src=public%40group.calendar.google.com" title="iCal">unapproved Google path</a>`;
  assert.deepEqual(discoverCalendarFeeds(markup, homepage), [
    'https://www.fixture.edu/calendar/export.php',
    'https://www.fixture.edu/events/feed',
  ]);
});

test('opaque labeled iCalendar discovery remains bounded', () => {
  const markup = Array.from({ length: 4 }, (_, index) =>
    `<a href="/calendar/export-${index}?token=private" aria-label="iCal export ${index}">Download</a>`).join('');
  assert.deepEqual(discoverCalendarFeeds(markup, homepage, { limit: 2 }), [
    'https://www.fixture.edu/calendar/export-0',
    'https://www.fixture.edu/calendar/export-1',
  ]);
});

test('campus page discovery follows one same-campus calendar link and strips query tokens', () => {
  const markup = `<a href="/events.aspx?session=private">Calendar</a>
    <a href="https://other.edu/events">off-campus</a>
    <a href="http://fixture.edu/calendar">insecure</a>`;
  assert.deepEqual(discoverCalendarPages(markup, homepage), ['https://www.fixture.edu/events.aspx']);
});

test('campus page discovery recognizes explicit event links with opaque CMS paths', () => {
  const markup = `<a href="/page.aspx?id=42&amp;token=private" aria-label="Student Life">Events and Activities</a>
    <a href="https://other.edu/page?id=7">Campus Events</a>
    <a href="/academics">Programs</a>`;
  assert.deepEqual(discoverCalendarPages(markup, homepage), ['https://www.fixture.edu/page.aspx']);
});

test('campus page discovery follows an opaque link labeled through aria-labelledby', () => {
  const markup = `<span id="event-link-label">Campus Events</span>
    <a href="/page.aspx?id=51" aria-labelledby="event-link-label">Open</a>`;
  assert.deepEqual(discoverCalendarPages(markup, homepage), ['https://www.fixture.edu/page.aspx']);
});

test('campus page discovery ignores an aria-labelledby label unrelated to events', () => {
  const markup = `<span id="program-link-label">Academic Programs</span>
    <a href="/page.aspx?id=52" aria-labelledby="program-link-label">Open</a>`;
  assert.deepEqual(discoverCalendarPages(markup, homepage), []);
});

test('campus page discovery does not borrow labels across nested or unclosed anchors', () => {
  const markup = `<a href="/academics"><a href="/programs">Events</a></a>
    <a href="/degree">unclosed link <a href="/student-life">Student Life</a>`;
  assert.deepEqual(discoverCalendarPages(markup, homepage), ['https://www.fixture.edu/student-life']);
});

test('campus page discovery ignores event labels beyond the bounded anchor text', () => {
  const markup = `<a href="/academics">${'x'.repeat(520)}Events</a>`;
  assert.deepEqual(discoverCalendarPages(markup, homepage), []);
});

test('campus RSS and Atom discovery stays on the campus host and strips query tokens', () => {
  const markup = `<link rel="alternate" type="application/rss+xml" href="/events/feed.rss?token=private">
    <a rel="feed" href="https://other.edu/events.atom">external</a>
    <a type="application/atom+xml" href="http://fixture.edu/events.atom">insecure</a>`;
  assert.deepEqual(discoverCampusSyndicationFeeds(markup, homepage), ['https://www.fixture.edu/events/feed.rss']);
});

test('campus syndication discovery accepts explicit RSS links without MIME metadata', () => {
  const markup = `<a href="/campus/events.rss?key=private">RSS</a>
    <a href="/campus/calendar.xml">Atom feed</a>
    <a href="/syndication.php?id=42&amp;key=private">RSS feed</a>
    <a href="/calendar/export?format=full" aria-label="Atom events">Open calendar</a>
    <a href="/academics/data.xml">Data</a>`;
  assert.deepEqual(discoverCampusSyndicationFeeds(markup, homepage, { limit: 4 }), [
    'https://www.fixture.edu/campus/events.rss',
    'https://www.fixture.edu/campus/calendar.xml',
    'https://www.fixture.edu/syndication.php',
    'https://www.fixture.edu/calendar/export',
  ]);
});

test('campus syndication label discovery remains capped', () => {
  const markup = Array.from({ length: 4 }, (_, index) =>
    `<a href="/feed-${index}">RSS feed ${index}</a>`).join('');
  assert.deepEqual(discoverCampusSyndicationFeeds(markup, homepage), [
    'https://www.fixture.edu/feed-0',
    'https://www.fixture.edu/feed-1',
    'https://www.fixture.edu/feed-2',
  ]);
});

test('campus page discovery caps event links and preserves document order', () => {
  const markup = `<a href="/events/">Events</a><a href="/calendar/">Calendar</a><a href="/activities/">Activities</a>`;
  assert.deepEqual(discoverCalendarPages(markup, homepage, { limit: 2 }), [
    'https://www.fixture.edu/events/',
    'https://www.fixture.edu/calendar/',
  ]);
});

test('campus page discovery prioritizes explicitly named hackathons within the existing page cap', async () => {
  const hackathonPage = 'https://www.fixture.edu/hackathons/spring';
  const pageCalls = [];
  const source = makeCampusIcsSource(config, {
    fetchPage: async url => {
      pageCalls.push(url);
      if (url === homepage) return '<a href="/events">Events</a><a href="/hackathons/spring">Spring Hackathon</a>';
      return '<main>Spring Hackathon details</main>';
    },
    fetchFeed: async () => assert.fail('fixture has no feeds'),
  });

  await source.fetchLeads(new Date('2028-06-01T12:00:00Z'));

  assert.deepEqual(pageCalls, [homepage, hackathonPage]);
});

test('campus iCalendar source fetches linked event pages after the homepage feed cap', async () => {
  const eventPage = 'https://www.fixture.edu/events';
  const feedUrls = [1, 2, 3].map(index => `https://www.fixture.edu/feed-${index}.ics`);
  const pageCalls = [];
  const fetchedFeeds = [];
  const source = makeCampusIcsSource(config, {
    fetchPage: async url => {
      pageCalls.push(url);
      if (url === homepage) return `${feedUrls.map(url => `<a href="${url}">iCal</a>`).join('')}<a href="/events">Events</a>`;
      return `<script type="application/ld+json">{"@type":"Event","name":"Linked Page Hackathon","startDate":"2028-06-03","url":"/events/linked"}</script>`;
    },
    fetchFeed: async url => {
      fetchedFeeds.push(url);
      throw Object.assign(new Error('not found'), { status: 404 });
    },
  });
  const result = await source.fetchLeads(new Date('2028-06-01T12:00:00Z'));
  assert.deepEqual(pageCalls, [homepage, eventPage]);
  assert.deepEqual(fetchedFeeds, feedUrls);
  assert.ok(result.leads.some(lead => lead.title === 'Linked Page Hackathon'));
});

test('campus sources retain the inclusive UTC rolling year while excluding dates beyond either edge', async () => {
  const icsUrl = 'https://www.fixture.edu/events/calendar.ics';
  const rssUrl = 'https://www.fixture.edu/events/feed.rss';
  const pageUrl = 'https://www.fixture.edu/events';
  const markup = `<a href="${icsUrl}">iCal</a>
    <link rel="alternate" type="application/rss+xml" href="${rssUrl}">
    <a href="${pageUrl}">Events</a>`;
  const jsonLd = events => `<script type="application/ld+json">${JSON.stringify({ '@graph': events })}</script>`;
  const source = makeCampusIcsSource(config, {
    fetchPage: async url => url === homepage ? markup : jsonLd([
      { '@type': 'Event', name: 'Future Boundary Hackathon', startDate: '2029-03-01' },
      { '@type': 'Event', name: 'After Window Hackathon', startDate: '2029-03-02' },
    ]),
    fetchFeed: async url => url === icsUrl
      ? calendar(`BEGIN:VEVENT\nUID:prior-window\nDTSTART;VALUE=DATE:20270301\nSUMMARY:Prior Window Hackathon\nEND:VEVENT`)
      : `<rss><channel><item><guid>outside-lower</guid><title>Before Window Hackathon</title><startDate>2027-02-28</startDate></item></channel></rss>`,
  });

  const result = await source.fetchLeads(new Date('2028-03-01T01:00:00Z'));

  assert.deepEqual(result.leads.map(lead => lead.title).sort(), [
    'Future Boundary Hackathon', 'Prior Window Hackathon',
  ]);
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn).sort(), ['2027-03-01', '2029-03-01']);
});

test('campus source clamps leap-day anniversaries at both inclusive UTC boundaries', async () => {
  const events = [
    ['before-lower', '20270227', 'Before Leap Window Hackathon'],
    ['lower', '20270228', 'Lower Leap Boundary Hackathon'],
    ['upper', '20290228', 'Upper Leap Boundary Hackathon'],
    ['after-upper', '20290301', 'After Leap Window Hackathon'],
  ].map(([uid, date, title]) => `BEGIN:VEVENT\nUID:${uid}\nDTSTART;VALUE=DATE:${date}\nSUMMARY:${title}\nEND:VEVENT`).join('\n');
  const source = makeCampusIcsSource(config, {
    fetchPage: async () => '<a href="https://www.fixture.edu/events/leap.ics">iCal</a>',
    fetchFeed: async () => calendar(events),
  });

  const result = await source.fetchLeads(new Date('2028-02-29T12:00:00Z'));

  assert.deepEqual(result.leads.map(lead => [lead.title, lead.details.startsOn]).sort(), [
    ['Lower Leap Boundary Hackathon', '2027-02-28'],
    ['Upper Leap Boundary Hackathon', '2029-02-28'],
  ]);
});

test('campus syndication discovery requires RSS or Atom evidence for XML links', () => {
  const markup = `<a href="/academics/data.xml">Event feed</a>
    <a href="/feeds/weekly.xml">Atom feed</a>
    <a href="/feeds/monthly.xml">RSS updates</a>`;
  assert.deepEqual(discoverCampusSyndicationFeeds(markup, homepage), [
    'https://www.fixture.edu/feeds/weekly.xml',
    'https://www.fixture.edu/feeds/monthly.xml',
  ]);
});

test('campus RSS and Atom parsers require explicit event dates and reject unsafe XML', () => {
  const rss = `<rss version="2.0"><channel><item><guid>fixture:event:1</guid><title>Spring Hackathon</title>
    <startDate>2028-01-03</startDate><endDate>2028-01-04</endDate>
    <link>https://fixture.edu/events/spring-hacks</link></item>
    <item><guid>fixture:event:2</guid><title>Hackathon announcement</title><pubDate>2028-01-03</pubDate></item>
    </channel></rss>`;
  const result = parseCampusSyndication(rss, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range);
  assert.deepEqual(result.leads.map(lead => [lead.title, lead.details.startsOn, lead.details.endsOn]), [
    ['Spring Hackathon', '2028-01-03', '2028-01-04'],
  ]);
  assert.equal(result.leads[0].details.organizerCandidate, 'https://fixture.edu/events/spring-hacks');
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:fixture.edu,2028:event:3</id>
    <title>Atom Hackathon</title><startDate>2028-01-05</startDate>
    <link rel="self" href="${feedUrl}" /><link href="https://fixture.edu/events/atom-hacks" /></entry></feed>`;
  const atomResult = parseCampusSyndication(atom, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
  }, range);
  assert.equal(atomResult.leads[0].title, 'Atom Hackathon');
  assert.equal(atomResult.leads[0].details.organizerCandidate, 'https://fixture.edu/events/atom-hacks');
  const relationUriAtom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:fixture.edu,2028:event:30</id>
    <title>Relation URI Hackathon</title><startDate>2028-01-05</startDate>
    <link rel="https://fixture.edu/rels/alternate" href="https://fixture.edu/events/not-the-alternate" />
    <link rel="http://www.iana.org/assignments/relation/alternate" href="https://fixture.edu/events/relation-uri-alternate" />
    </entry></feed>`;
  const relationUriResult = parseCampusSyndication(relationUriAtom, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
  }, range);
  assert.equal(relationUriResult.leads[0].details.organizerCandidate, 'https://fixture.edu/events/relation-uri-alternate');
  const prefixedAtom = `<atom:feed xmlns:atom="http://www.w3.org/2005/Atom"><atom:entry><atom:id>tag:fixture.edu,2028:event:4</atom:id>
    <atom:title>Prefixed Atom Hackathon</atom:title><atom:startDate>2028-01-06</atom:startDate>
    <atom:link rel="self" href="${feedUrl}" /><atom:link rel="alternate" href="https://fixture.edu/events/prefixed-atom-hacks" /></atom:entry></atom:feed>`;
  const prefixedResult = parseCampusSyndication(prefixedAtom, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
  }, range);
  assert.equal(prefixedResult.leads[0].title, 'Prefixed Atom Hackathon');
  assert.equal(prefixedResult.leads[0].details.organizerCandidate, 'https://fixture.edu/events/prefixed-atom-hacks');
  assert.throws(() => parseCampusSyndication('<!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss/>', {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
  }, range), /Invalid campus syndication feed/);
});

test('campus syndication fallback IDs distinguish equal-length items and stay stable', () => {
  const firstItem = '<item><title>Campus Hackathon</title><startDate>2028-02-03</startDate><description>Build with teams.</description></item>';
  const secondItem = '<item><title>Campus Hackathon</title><startDate>2028-02-03</startDate><description>Learn with teams.</description></item>';
  assert.equal(firstItem.length, secondItem.length);
  const feed = `<rss><channel>${firstItem}${secondItem}</channel></rss>`;
  const options = { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl };
  const firstParse = parseCampusSyndication(feed, options, range).leads.map(lead => lead.id);
  const repeatedParse = parseCampusSyndication(feed, options, range).leads.map(lead => lead.id);
  assert.equal(firstParse.length, 2);
  assert.notEqual(firstParse[0], firstParse[1]);
  assert.deepEqual(repeatedParse, firstParse);
});

test('campus RSS and Atom descriptions qualify generic event titles from item-local active context', () => {
  const feed = `<rss><channel>
    <description>Join the campus hackathon and build with student teams.</description>
    <item><guid>fixture:description-positive</guid><title>Student Innovation Challenge</title>
      <startDate>2028-01-03</startDate><description><![CDATA[<p>Join our hackathon and build projects with a team.</p>]]></description></item>
    <item><guid>fixture:summary-positive</guid><title>Spring Build Weekend</title>
      <startDate>2028-01-04</startDate><summary>&lt;p&gt;Students compete in a hackathon competition.&lt;/p&gt;</summary></item>
    <item><guid>fixture:description-incidental</guid><title>Student Innovation Challenge</title>
      <startDate>2028-01-05</startDate><description>The newsletter mentions a hackathon hosted by another campus.</description></item>
    <item><guid>fixture:description-support</guid><title>Student Innovation Challenge</title>
      <startDate>2028-01-06</startDate><description>Hackathon information session: learn how to apply.</description></item>
    <item><guid>fixture:description-history</guid><title>Student Innovation Challenge</title>
      <startDate>2028-01-07</startDate><description>Read the history of our hackathon and last year's retrospective.</description></item>
    <item><guid>fixture:description-negated</guid><title>Campus Exhibition</title>
      <startDate>2028-01-08</startDate><description>This is not a hackathon; join our campus exhibition and meet student teams.</description></item>
    <item><guid>fixture:description-no-hackathon</guid><title>Campus Exhibition</title>
      <startDate>2028-01-09</startDate><description>We have no hackathon planned, but join our campus exhibition and meet student teams.</description></item>
    <item><guid>fixture:description-club</guid><title>Campus Innovation Community</title>
      <startDate>2028-01-10</startDate><description>Join our hackathon club and build projects with student teams each week.</description></item>
    <item><guid>fixture:description-program</guid><title>Campus Innovation Program</title>
      <startDate>2028-01-11</startDate><description>Our hackathon program meets every semester; join and build projects with student teams.</description></item>
    <item><guid>fixture:description-one-time</guid><title>One-Time Build Event</title>
      <startDate>2028-01-12</startDate><description>Our coding club meets weekly; join our hackathon and build with student teams.</description></item>
  </channel></rss>`;
  const result = parseCampusSyndication(feed, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
  }, range);
  assert.deepEqual(result.leads.map(lead => [lead.title, lead.details.startsOn]), [
    ['Student Innovation Challenge', '2028-01-03'],
    ['Spring Build Weekend', '2028-01-04'],
    ['One-Time Build Event', '2028-01-12'],
  ]);
});

test('campus syndication records exact cancellations before requiring a qualifying description', () => {
  const options = { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl };
  const active = parseCampusSyndication(`<rss><channel><item><guid>fixture:negated-cancel</guid>
    <title>Campus Exhibition</title><startDate>2028-01-13</startDate>
    <description>Join our hackathon and build with student teams.</description></item></channel></rss>`, options, range);
  assert.equal(active.leads.length, 1);

  const canceled = parseCampusSyndication(`<rss><channel><item><guid>fixture:negated-cancel</guid>
    <title>Campus Exhibition</title><startDate>2028-01-13</startDate><status>cancelled</status>
    <description>We have no hackathon planned, but join our campus exhibition and meet student teams.</description>
    </item></channel></rss>`, options, range);
  assert.deepEqual(canceled.withdrawnIds, [active.leads[0].id]);
  assert.deepEqual(canceled.leads, []);
});

test('campus syndication withdraws stable IDs when canceled titles change to support wording', () => {
  const options = { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl };
  const active = parseCampusSyndication(`<rss><channel><item><guid>fixture:changed-support-title</guid>
    <title>Campus Exhibition</title><startDate>2028-01-14</startDate>
    <description>Join our hackathon and build with student teams.</description></item></channel></rss>`, options, range);
  assert.equal(active.leads.length, 1);

  const rejectedActiveSupportTitle = parseCampusSyndication(`<rss><channel><item><guid>fixture:active-support-title</guid>
    <title>Hackathon application information session</title><startDate>2028-01-14</startDate>
    <description>Learn about applications.</description></item></channel></rss>`, options, range);
  assert.deepEqual(rejectedActiveSupportTitle.leads, []);

  const canceled = parseCampusSyndication(`<rss><channel><item><guid>fixture:changed-support-title</guid>
    <title>Hackathon application information session</title><startDate>2028-01-14</startDate>
    <status>cancelled</status><description>Applications are open.</description></item></channel></rss>`, options, range);
  assert.deepEqual(canceled.withdrawnIds, [active.leads[0].id]);
  assert.deepEqual(canceled.leads, []);
});

test('campus syndication description extraction strips unsafe markup and applies a decoded text cap', () => {
  const encodeHtml = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let escapedLayers = '<script>Join our hackathon and build with student teams.</script>';
  for (let depth = 0; depth < 7; depth += 1) escapedLayers = encodeHtml(escapedLayers);
  const feed = `<feed xmlns="http://www.w3.org/2005/Atom">
    <entry><id>tag:fixture.edu,2028:html</id><title>Student Innovation Challenge</title><startDate>2028-01-03</startDate>
      <summary type="html"><![CDATA[<!-- hackathon competition student teams --><script>hackathon competition student teams</script><style>.hackathon { display: block }</style><p>Join our hackathon and build with student teams.</p>]]></summary></entry>
    <entry><id>tag:fixture.edu,2028:over-cap</id><title>Student Innovation Challenge</title><startDate>2028-01-04</startDate>
      <summary>${'x'.repeat(2_048)} Students compete in a hackathon.</summary></entry>
    <entry><id>tag:fixture.edu,2028:escaped-script</id><title>Escaped Script Test</title><startDate>2028-01-05</startDate>
      <summary>${escapedLayers}</summary></entry>
  </feed>`;
  const result = parseCampusSyndication(feed, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
  }, range);
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2028-01-03']);
  assert.equal(result.leads[0].status, undefined);
});

test('campus syndication descriptions do not replace explicit starts or leak across items', () => {
  const feed = `<rss><channel>
    <description>Join the campus hackathon and build with teams.</description>
    <item><guid>fixture:publication-only</guid><title>Student Innovation Challenge</title>
      <pubDate>2028-01-03</pubDate><description>Join our hackathon and build with a team.</description></item>
    <item><guid>fixture:channel-only</guid><title>Student Innovation Challenge</title>
      <startDate>2028-01-04</startDate></item>
  </channel></rss>`;
  const result = parseCampusSyndication(feed, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
  }, range);
  assert.deepEqual(result.leads, []);
});

test('campus source dispatch recognizes namespace-prefixed Atom feeds', async () => {
  const atom = `<atom:feed xmlns:atom="http://www.w3.org/2005/Atom"><atom:entry><atom:id>tag:fixture.edu,2028:event:5</atom:id>
    <atom:title>Prefixed Dispatch Hackathon</atom:title><atom:startDate>2028-01-07</atom:startDate>
    <atom:link rel="alternate" href="https://fixture.edu/events/prefixed-dispatch" /></atom:entry></atom:feed>`;
  const source = makeCampusIcsSource(config, {
    fetchPage: async () => '<a href="/events.atom">Atom feed</a>',
    fetchFeed: async () => atom,
  });
  const result = await source.fetchLeads(new Date('2028-01-01T12:00:00Z'));
  assert.ok(result.leads.some(lead => lead.title === 'Prefixed Dispatch Hackathon'));
});

test('iCalendar parser unfolds titles, preserves local dates and converts UTC dates to campus time', () => {
  const ics = calendar(`BEGIN:VEVENT
UID:fixture-hacks-2028
DTSTART;TZID=America/Los_Angeles:20280103T090000
DTEND;VALUE=DATE:20280105
SUMMARY:Campus Hackath
 on
URL:https://fixture.edu/events/hackathon
LOCATION:Student Center\, Room A
END:VEVENT
BEGIN:VEVENT
UID:utc-hacks-2028
DTSTART:20280103T020000Z
SUMMARY:Winter Hacks
END:VEVENT
`);
  const result = parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range);
  assert.deepEqual(result.leads.map(lead => [lead.title, lead.details.startsOn, lead.details.endsOn]), [
    ['Campus Hackathon', '2028-01-03', '2028-01-04'],
    ['Winter Hacks', '2028-01-02', null],
  ]);
  assert.equal(result.leads[0].sourceUrl, feedUrl);
  assert.equal(result.leads[0].details.organizerCandidate, 'https://fixture.edu/events/hackathon');
});

test('iCalendar DESCRIPTION qualifies generic summaries only with active event context', () => {
  const result = parseCampusIcs(calendar(`BEGIN:VEVENT
UID:description-positive
DTSTART;VALUE=DATE:20280103
SUMMARY:Student Innovation Day
DESCRIPTION:Join our hackathon and build projects with a team.
END:VEVENT
BEGIN:VEVENT
UID:description-incidental
DTSTART;VALUE=DATE:20280104
SUMMARY:Student Innovation Day
DESCRIPTION:Our campus calendar also lists hackathons and other events.
END:VEVENT
BEGIN:VEVENT
UID:description-history
DTSTART;VALUE=DATE:20280105
SUMMARY:Student Innovation Day
DESCRIPTION:Read the history of our hackathon and last year's retrospective.
END:VEVENT
BEGIN:VEVENT
UID:description-support
DTSTART;VALUE=DATE:20280106
SUMMARY:Student Innovation Day
DESCRIPTION:Hackathon support information session. Join our support team.
END:VEVENT
BEGIN:VEVENT
UID:description-workshop
DTSTART;VALUE=DATE:20280107
SUMMARY:Student Innovation Day
DESCRIPTION:Workshop for teams preparing to join a hackathon.
END:VEVENT
BEGIN:VEVENT
UID:description-application
DTSTART;VALUE=DATE:20280108
SUMMARY:Student Innovation Day
DESCRIPTION:Applications are open for the hackathon. Join us soon.
END:VEVENT
BEGIN:VEVENT
UID:description-accessibility-note
DTSTART;VALUE=DATE:20280109
SUMMARY:Student Innovation Day
DESCRIPTION:Join our hackathon and build a team. Contact us for accessibility support.
END:VEVENT
BEGIN:VEVENT
UID:description-current-plus-history
DTSTART;VALUE=DATE:20280110
SUMMARY:Student Innovation Day
DESCRIPTION:Join our hackathon and build a team. Last year's winners are listed below.
END:VEVENT
`), { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range);
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2028-01-03', '2028-01-09', '2028-01-10']);
});

test('iCalendar DESCRIPTION unfolds and unescapes before applying its character cap', () => {
  const result = parseCampusIcs(calendar(`BEGIN:VEVENT
UID:description-folded
DTSTART;VALUE=DATE:20280103
SUMMARY:Campus Innovation Day
DESCRIPTION:Join our hackathon and build projects\, then register; please collaborate\nwith your tea
 m.
END:VEVENT
BEGIN:VEVENT
UID:description-over-cap
DTSTART;VALUE=DATE:20280104
SUMMARY:Student Innovation Day
DESCRIPTION:${'x'.repeat(2048)} Join the hackathon and build with a team.
END:VEVENT
`), { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range);
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2028-01-03']);
});

test('iCalendar DESCRIPTION qualification stays inside each VEVENT and preserves recurrence and cancellation identity', () => {
  const active = `BEGIN:VEVENT
UID:description-series
DTSTART;VALUE=DATE:20280103
RRULE:FREQ=YEARLY;COUNT=3
SUMMARY:Student Innovation Day
DESCRIPTION:Join our hackathon and build projects with a team.
END:VEVENT`;
  const baseline = parseCampusIcs(calendar(`${active}
BEGIN:VEVENT
UID:generic-neighbor
DTSTART;VALUE=DATE:20280104
SUMMARY:Student Innovation Day
DESCRIPTION:Ordinary campus announcement.
END:VEVENT`), { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, {
    today: '2028-01-01', through: '2032-01-01',
  });
  assert.deepEqual(baseline.leads.map(lead => lead.details.startsOn), ['2028-01-03', '2029-01-03', '2030-01-03']);
  const cancelled = parseCampusIcs(calendar(`${active}
BEGIN:VEVENT
UID:description-series
STATUS:CANCELLED
SUMMARY:Student Innovation Day
END:VEVENT`), { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, {
    today: '2028-01-01', through: '2032-01-01',
  });
  assert.deepEqual(cancelled.leads, []);
  assert.deepEqual(cancelled.withdrawnIds, baseline.leads.map(lead => lead.id));
});

test('iCalendar parser expands bounded explicit date-only yearly recurrence with occurrence IDs', () => {
  const ics = calendar(`BEGIN:VEVENT
UID:yearly-hacks
DTSTART;VALUE=DATE:20280103
DTEND;VALUE=DATE:20280105
RRULE:FREQ=YEARLY;COUNT=4
SUMMARY:Annual Campus Hackathon
END:VEVENT`);
  const result = parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range);
  assert.deepEqual(result.leads.map(lead => [lead.details.startsOn, lead.details.endsOn]), [
    ['2028-01-03', '2028-01-04'], ['2029-01-03', '2029-01-04'],
  ]);
  assert.notEqual(result.leads[0].id, result.leads[1].id);
  assert.equal(result.leads[0].id, parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range).leads[0].id);
});

test('yearly recurrence seeks into a later window while COUNT, INTERVAL, UNTIL, and output cap remain bounded', () => {
  const parser = markup => parseCampusIcs(calendar(markup), { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, {
    today: '2028-01-01', through: '2040-01-01',
  });
  const oldSeries = parser(`BEGIN:VEVENT\nUID:old-series\nDTSTART;VALUE=DATE:20100103\nRRULE:FREQ=YEARLY;COUNT=40\nSUMMARY:Annual Campus Hackathon\nEND:VEVENT`);
  assert.deepEqual(oldSeries.leads.map(lead => lead.details.startsOn), [
    '2028-01-03','2029-01-03','2030-01-03','2031-01-03','2032-01-03','2033-01-03','2034-01-03','2035-01-03',
  ]);
  const bounded = parser(`BEGIN:VEVENT\nUID:bounded-series\nDTSTART;VALUE=DATE:20100103\nRRULE:FREQ=YEARLY;INTERVAL=3;UNTIL=20300103\nSUMMARY:Bounded Campus Hackathon\nEND:VEVENT`);
  assert.deepEqual(bounded.leads.map(lead => lead.details.startsOn), ['2028-01-03']);
});

test('yearly selectors expand second Monday in April and honor COUNT across a later window', () => {
  const ics = calendar(`BEGIN:VEVENT
UID:selector-byday
DTSTART;VALUE=DATE:20280103
RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=2MO;COUNT=5
SUMMARY:Annual Campus Hackathon
END:VEVENT`);
  const result = parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, {
    today: '2029-01-01', through: '2032-01-01',
  });
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2029-04-09', '2030-04-08', '2031-04-14']);
  assert.equal(new Set(result.leads.map(lead => lead.id)).size, 3);
});

test('yearly numeric BYDAY without BYMONTH uses positions within the whole year', () => {
  const ics = calendar(`BEGIN:VEVENT
UID:selector-year-ordinal
DTSTART;VALUE=DATE:20280103
RRULE:FREQ=YEARLY;BYDAY=2MO;COUNT=4
SUMMARY:Annual Campus Hackathon
END:VEVENT`);
  const result = parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, {
    today: '2029-01-01', through: '2032-01-01',
  });
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2029-01-08', '2030-01-14']);
});

test('yearly BYMONTHDAY supports negative month days and COUNT boundaries', () => {
  const ics = calendar(`BEGIN:VEVENT
UID:selector-monthday
DTSTART;VALUE=DATE:20280103
RRULE:FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=-1;COUNT=4
SUMMARY:Annual Campus Hackathon
END:VEVENT`);
  const result = parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, {
    today: '2029-01-01', through: '2032-01-01',
  });
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2029-04-30', '2030-04-30']);
});

test('yearly BYMONTHDAY obeys UNTIL and rejects simultaneous COUNT', () => {
  const parseRule = rule => parseCampusIcs(calendar(`BEGIN:VEVENT\nUID:until-${rule}\nDTSTART;VALUE=DATE:20280103\nRRULE:FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=-1;${rule}\nSUMMARY:Annual Campus Hackathon\nEND:VEVENT`), {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
  }, { today: '2029-01-01', through: '2032-01-01' });
  assert.deepEqual(parseRule('UNTIL=20300430').leads.map(lead => lead.details.startsOn), ['2029-04-30', '2030-04-30']);
  assert.deepEqual(parseRule('COUNT=4;UNTIL=20300430').leads, []);
});

test('yearly selectors fail closed on malformed or unsupported combinations', () => {
  for (const selectors of ['BYMONTH=13', 'BYMONTHDAY=0', 'BYDAY=0MO', 'BYDAY=2XX', 'BYSETPOS=1']) {
    const result = parseCampusIcs(calendar(`BEGIN:VEVENT\nUID:bad-selector-${selectors}\nDTSTART;VALUE=DATE:20280103\nRRULE:FREQ=YEARLY;${selectors}\nSUMMARY:Annual Campus Hackathon\nEND:VEVENT`), {
      id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
    }, range);
    assert.deepEqual(result.leads, [], selectors);
  }
});

test('date-only recurrence sets add RDATE and remove EXDATE within the bounded window', () => {
  const ics = calendar(`BEGIN:VEVENT
UID:date-set-hacks
DTSTART;VALUE=DATE:20280103
DTEND;VALUE=DATE:20280105
RRULE:FREQ=YEARLY;COUNT=4
RDATE;VALUE=DATE:20280110
EXDATE;VALUE=DATE:20290103
SUMMARY:Annual Campus Hackathon
END:VEVENT`);
  const result = parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, {
    today: range.today, through: '2032-01-01',
  });
  assert.deepEqual(result.leads.map(lead => [lead.details.startsOn, lead.details.endsOn]), [
    ['2028-01-03', '2028-01-04'], ['2028-01-10', '2028-01-11'], ['2030-01-03', '2030-01-04'],
    ['2031-01-03', '2031-01-04'],
  ]);
  assert.equal(new Set(result.leads.map(lead => lead.id)).size, 4);
  const repeated = parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, {
    today: range.today, through: '2032-01-01',
  });
  assert.deepEqual(result.leads.map(lead => lead.id), repeated.leads.map(lead => lead.id));
});

test('date-only recurrence set additions are bounded and standalone RDATE is supported', () => {
  const ics = calendar(`BEGIN:VEVENT
UID:standalone-rdate-hacks
DTSTART;VALUE=DATE:20270103
RDATE;VALUE=DATE:20280110,20300110
SUMMARY:Campus Hackathon
END:VEVENT`);
  const result = parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range);
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2028-01-10']);
});

test('RDATE-only instances keep distinct IDs and series cancellation withdraws all instances', () => {
  const series = `BEGIN:VEVENT\nUID:rdate-only-hacks\nDTSTART;VALUE=DATE:20280103\nRDATE;VALUE=DATE:20280110\nSUMMARY:Campus Hackathon\nEND:VEVENT`;
  const active = parseCampusIcs(calendar(series), {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
  }, range);
  assert.deepEqual(active.leads.map(lead => lead.details.startsOn), ['2028-01-03', '2028-01-10']);
  assert.notEqual(active.leads[0].id, active.leads[1].id);
  assert.deepEqual(active.leads.map(lead => lead.id), parseCampusIcs(calendar(series), {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
  }, range).leads.map(lead => lead.id));

  const cancelled = parseCampusIcs(calendar(`${series}\nBEGIN:VEVENT\nUID:rdate-only-hacks\nSTATUS:CANCELLED\nSUMMARY:Campus Hackathon\nEND:VEVENT`), {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
  }, range);
  assert.deepEqual(cancelled.leads, []);
  assert.deepEqual(cancelled.withdrawnIds, active.leads.map(lead => lead.id));
});

test('unsupported RDATE and EXDATE value types reject the recurrence set safely', () => {
  const fixtures = [
    'RDATE:20280110',
    'RDATE;VALUE=DATE-TIME:20280110T090000',
    'EXDATE;TZID=America/Los_Angeles;VALUE=DATE:20280103',
  ];
  for (const recurrenceProperty of fixtures) {
    const result = parseCampusIcs(calendar(`BEGIN:VEVENT\nUID:unsupported-date-set\nDTSTART;VALUE=DATE:20280103\nRRULE:FREQ=YEARLY;COUNT=3\n${recurrenceProperty}\nSUMMARY:Annual Campus Hackathon\nEND:VEVENT`), {
      id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl,
    }, range);
    assert.deepEqual(result.leads, [], recurrenceProperty);
  }
});

test('iCalendar series and single occurrence cancellations withdraw the emitted IDs', () => {
  const ics = calendar(`BEGIN:VEVENT\nUID:cancel-one\nDTSTART;VALUE=DATE:20280103\nRRULE:FREQ=YEARLY;COUNT=3\nSUMMARY:Annual Campus Hackathon\nEND:VEVENT\nBEGIN:VEVENT\nUID:cancel-one\nRECURRENCE-ID;VALUE=DATE:20290103\nSTATUS:CANCELLED\nSUMMARY:Annual Campus Hackathon\nEND:VEVENT`);
  const result = parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range);
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2028-01-03']);
  assert.equal(result.withdrawnIds.length, 1);
  const uncancelled = parseCampusIcs(calendar(`BEGIN:VEVENT\nUID:cancel-one\nDTSTART;VALUE=DATE:20280103\nRRULE:FREQ=YEARLY;COUNT=3\nSUMMARY:Annual Campus Hackathon\nEND:VEVENT`), { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range);
  assert.equal(result.withdrawnIds[0], uncancelled.leads[1].id);
  const seriesCancelled = parseCampusIcs(calendar(`BEGIN:VEVENT\nUID:cancel-series\nDTSTART;VALUE=DATE:20280103\nRRULE:FREQ=YEARLY;COUNT=3\nSUMMARY:Annual Campus Hackathon\nEND:VEVENT\nBEGIN:VEVENT\nUID:cancel-series\nSTATUS:CANCELLED\nSUMMARY:Annual Campus Hackathon\nEND:VEVENT`), { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range);
  assert.deepEqual(seriesCancelled.leads, []);
  const uncancelledSeries = parseCampusIcs(calendar(`BEGIN:VEVENT\nUID:cancel-series\nDTSTART;VALUE=DATE:20280103\nRRULE:FREQ=YEARLY;COUNT=3\nSUMMARY:Annual Campus Hackathon\nEND:VEVENT`), { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range);
  assert.deepEqual(seriesCancelled.withdrawnIds, uncancelledSeries.leads.map(lead => lead.id));
});

test('iCalendar date-only DTSTART with TZID is ignored', () => {
  const result = parseCampusIcs(calendar(`BEGIN:VEVENT\nUID:invalid-date-tzid\nDTSTART;VALUE=DATE;TZID=America/Los_Angeles:20280103\nRRULE:FREQ=YEARLY;COUNT=3\nSUMMARY:Annual Campus Hackathon\nEND:VEVENT`), { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range);
  assert.deepEqual(result.leads, []);
});

test('iCalendar parser ignores unsupported recurrence and skips invalid leap-day years', () => {
  const ics = calendar(`BEGIN:VEVENT
UID:monthly-hacks
DTSTART;VALUE=DATE:20280103
RRULE:FREQ=MONTHLY;COUNT=3
SUMMARY:Monthly Campus Hackathon
END:VEVENT
BEGIN:VEVENT
UID:leapday-hacks
DTSTART;VALUE=DATE:20280229
RRULE:FREQ=YEARLY;COUNT=4
SUMMARY:Leap Day Campus Hackathon
END:VEVENT`);
  const result = parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, {
    today: '2030-01-01', through: '2045-01-01',
  });
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2032-02-29', '2036-02-29', '2040-02-29']);
});

test('yearly COUNT includes valid pre-window dates while skipping invalid dates', () => {
  const ics = calendar(`BEGIN:VEVENT
UID:leap-count-hacks
DTSTART;VALUE=DATE:20160229
RRULE:FREQ=YEARLY;COUNT=4
SUMMARY:Leap Day Campus Hackathon
END:VEVENT`);
  const result = parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, {
    today: '2024-01-01', through: '2041-01-01',
  });
  assert.deepEqual(result.leads.map(lead => lead.details.startsOn), ['2024-02-29', '2028-02-29']);
});

test('iCalendar cancellation withdrawals remove matching active leads without dates', () => {
  const ics = calendar(`BEGIN:VEVENT
UID:fixture-hacks-2028
DTSTART;TZID=America/Los_Angeles:20280103T090000
SUMMARY:Campus Hackathon
END:VEVENT
BEGIN:VEVENT
UID:fixture-hacks-2028
STATUS:CANCELLED
SUMMARY:Campus Hackathon
END:VEVENT`);
  const result = parseCampusIcs(ics, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: feedUrl }, range);
  assert.deepEqual(result.leads, []);
  assert.deepEqual(result.withdrawnIds, ['ics-auto-100001-7c0b35af3067395a6d52af28']);
});

test('Schema.org Event JSON-LD produces dated campus leads and handles cancellations', () => {
  const markup = `<script type="application/ld+json">${JSON.stringify({ '@graph': [
    { '@type': 'EducationEvent', '@id': 'https://fixture.edu/events/winter-hacks', name: 'Winter Hacks',
      startDate: '2028-01-03T02:00:00Z', endDate: '2028-01-04', url: '/events/winter-hacks',
      location: { name: 'Student Center' } },
    { '@type': 'Event', '@id': 'cancelled-hacks', name: 'Cancelled Hackathon',
      eventStatus: 'https://schema.org/EventCancelled' },
    { '@type': 'Event', name: 'Workshop', startDate: '2028-01-03' },
    { '@type': 'Event', name: 'Bad Date Hackathon', startDate: '2028-01-03T97:00:00' },
    { '@type': 'Event', name: 'Other Hackathon', startDate: '2028-01-03', url: 'https://outside.edu/hackathon' },
  ] })}</script>`;
  const result = parseCampusJsonLd(markup, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage,
  }, range);
  assert.deepEqual(result.leads.map(lead => [lead.title, lead.details.startsOn, lead.details.endsOn]), [
    ['Other Hackathon', '2028-01-03', null],
    ['Winter Hacks', '2028-01-02', '2028-01-04'],
  ]);
  assert.equal(result.leads[0].sourceUrl, homepage);
  assert.equal(result.leads[0].details.organizerCandidate, homepage);
  assert.equal(result.leads[1].sourceUrl, homepage);
  assert.equal(result.leads[1].details.organizerCandidate, 'https://www.fixture.edu/events/winter-hacks');
  const activeMarkup = markup.replace('https://schema.org/EventCancelled', 'https://schema.org/EventScheduled')
    .replace('"name":"Cancelled Hackathon"', '"name":"Fixture Hackathon","startDate":"2028-01-03"');
  const active = parseCampusJsonLd(activeMarkup, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage,
  }, range);
  assert.deepEqual(result.withdrawnIds, [active.leads.find(lead => lead.title === 'Fixture Hackathon').id]);
});

test('JSON-LD series extraction is opt-in for official campus pages', () => {
  const markup = `<script type="application/ld+json">${JSON.stringify({
    '@type':'Hackathon', name:'Undated Fixture Hackathon', url:'/events/series',
  })}</script>`;
  const result = parseCampusJsonLd(markup, {
    id:config.id, state:config.state, timeZone:config.timeZone, sourceUrl:homepage,
  }, { today:range.today, through:range.through });
  assert.deepEqual(result.leads,[]);
  const datedMarkup = `<script type="application/ld+json">${JSON.stringify({
    '@type':'Hackathon', name:'Dated Fixture Hackathon', url:'/events/dated', startDate:'2028-06-01',
  })}</script>`;
  const dated = parseCampusJsonLd(datedMarkup, {
    id:config.id, state:config.state, timeZone:config.timeZone, sourceUrl:homepage,
  }, { today:range.today, through:range.through });
  assert.equal(dated.leads[0].details.startsOn,'2028-06-01');
  assert.equal(Object.hasOwn(dated.leads[0].details,'seriesKey'),false);
});

test('JSON-LD stores explicitly qualified undated series and links later dated editions', () => {
  const undatedMarkup = `<script type="application/ld+json">${JSON.stringify({ '@graph': [
    { '@type':'Hackathon', '@id':'https://www.fixture.edu/events/innovation-weekend',
      name:'Innovation Weekend', url:'/events/innovation-weekend', location:{name:'Student Center'} },
    { '@type':'Hackathon', name:'Innovation Weekend', url:'/events/innovation-weekend-two' },
    { '@type':'Hackathon', name:'Invalid Start Hackathon', url:'/events/invalid', startDate:'not-a-date' },
    { '@type':'Hackathon', name:'Past Hackathon', url:'/events/past', startDate:'2027-01-01' },
    { '@type':'Hackathon', name:'Later Hackathon', url:'/events/later', startDate:'2030-01-01' },
    { '@type':'Hackathon', name:'Canceled Hackathon', url:'/events/canceled', eventStatus:'https://schema.org/EventCancelled' },
  ] })}</script>`;
  const context = { id:config.id, state:config.state, timeZone:config.timeZone, sourceUrl:homepage };
  const undated = parseCampusJsonLd(undatedMarkup, context, range);
  assert.deepEqual(undated.leads.map(lead=>[lead.title,lead.details.startsOn,lead.details.undatedSeries]),[
    ['Innovation Weekend',null,true],
    ['Innovation Weekend',null,true],
  ]);
  assert.notEqual(undated.leads[0].details.seriesKey,undated.leads[1].details.seriesKey,
    'distinct same-title series with different organizer URLs remain separate');
  const mainSeries = undated.leads.find(lead => lead.details.organizerCandidate === 'https://www.fixture.edu/events/innovation-weekend');
  assert.equal(mainSeries.sourceUrl,homepage);
  assert.equal(mainSeries.details.location,'Student Center');
  assert.match(mainSeries.details.seriesKey,/^ics-auto-100001-/);

  const datedMarkup = `<script type="application/ld+json">${JSON.stringify({
    '@type':'Hackathon', '@id':'https://www.fixture.edu/events/innovation-weekend',
    name:'Innovation Weekend', url:'/events/innovation-weekend', startDate:'2028-05-03',
  })}</script>`;
  const dated = parseCampusJsonLd(datedMarkup, context, range);
  assert.equal(dated.leads[0].details.startsOn,'2028-05-03');
  assert.equal(dated.leads[0].details.seriesKey,mainSeries.details.seriesKey);
  const otherPage = parseCampusJsonLd(datedMarkup, {
    ...context, sourceUrl:'https://www.fixture.edu/events/calendar-page',
  }, range);
  assert.equal(otherPage.leads[0].details.seriesKey,dated.leads[0].details.seriesKey,
    'a stable organizer URL and normalized title link the series across fetched campus pages');
  const pageWithoutEventUrl = `<script type="application/ld+json">${JSON.stringify({
    '@type':'Hackathon', name:'Campus Hackathon Club',
  })}</script>`;
  const noOrganizerAtHomepage = parseCampusJsonLd(pageWithoutEventUrl,context,range);
  const noOrganizerAtEventPage = parseCampusJsonLd(pageWithoutEventUrl,{
    ...context, sourceUrl:'https://www.fixture.edu/events/calendar-page',
  },range);
  assert.notEqual(noOrganizerAtHomepage.leads[0].details.seriesKey,noOrganizerAtEventPage.leads[0].details.seriesKey,
    'without a separate organizer URL, the validated fetched page keeps same-title events distinct');
});

test('Schema.org Event JSON-LD discovers nested main entities and ItemList entries', () => {
  const markup = `<script type="application/ld+json">${JSON.stringify({
    '@type': 'WebPage',
    mainEntity: {
      '@type': 'schema:Event',
      name: 'Nested Campus Hackathon',
      startDate: '2028-02-03',
    },
  })}</script><script type="application/ld+json">${JSON.stringify({
    '@type': 'ItemList',
    itemListElement: [{
      '@type': 'ListItem',
      item: {
        '@type': 'https://schema.org/Event',
        name: 'Listed Campus Hackathon',
        startDate: '2028-03-04',
      },
    }],
  })}</script>`;
  const result = parseCampusJsonLd(markup, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage,
  }, range);
  assert.deepEqual(result.leads.map(lead => [lead.title, lead.details.startsOn]), [
    ['Nested Campus Hackathon', '2028-02-03'],
    ['Listed Campus Hackathon', '2028-03-04'],
  ]);
});

test('Schema.org traversal finds subEvents and @included nodes and deduplicates shared identities', () => {
  const child = { '@type': 'Event', '@id': 'https://fixture.edu/events/nested-hacks', name: 'Nested Campus Hacks', startDate: '2028-04-05' };
  const markup = `<script type="application/ld+json">${JSON.stringify({
    '@type': 'Event', name: 'Student Life Schedule', startDate: '2028-04-01',
    subEvent: [child], '@included': [{ ...child }, {
      '@type': 'EducationEvent', '@id': 'https://fixture.edu/events/included-hacks',
      name: 'Included Hackathon', startDate: '2028-04-06',
    }],
  })}</script>`;
  const result = parseCampusJsonLd(markup, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage,
  }, range);
  assert.deepEqual(result.leads.map(lead => [lead.title, lead.details.startsOn]), [
    ['Nested Campus Hacks', '2028-04-05'],
    ['Included Hackathon', '2028-04-06'],
  ]);
});

test('Schema.org traversal remains capped at 1,000 JSON-LD objects', () => {
  const events = Array.from({ length: 1001 }, (_, index) => ({
    '@type': 'Event', '@id': `https://fixture.edu/events/cap-${index}`, name: `Campus Hackathon ${index}`,
    startDate: '2028-04-05',
  }));
  const markup = `<script type="application/ld+json">${JSON.stringify({ '@included': events })}</script>`;
  const result = parseCampusJsonLd(markup, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage,
  }, range);
  assert.equal(result.leads.length, 999);
});

test('Microformats2 h-event parses bounded event identity, title, and explicit dates', () => {
  const markup = `<article class="h-event"><h2 class="p-name">Campus Hackathon</h2>
    <a class="u-url" href="https://events.fixture.edu/hacks">Details</a>
    <time class="dt-start" datetime="2028-05-03"></time><time class="dt-end" datetime="2028-05-04"></time>
    <span class="p-location">Student Center</span></article>`;
  const result = parseCampusHEvents(markup, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage,
  }, range);
  assert.equal(result.leads.length, 1);
  assert.deepEqual([result.leads[0].title, result.leads[0].details.startsOn, result.leads[0].details.endsOn,
    result.leads[0].details.organizerCandidate, result.leads[0].details.location],
  ['Campus Hackathon', '2028-05-03', '2028-05-04', 'https://events.fixture.edu/hacks', 'Student Center']);
  assert.deepEqual(result.withdrawnIds, []);
});

test('non-.edu Microformats event identities accept the exact campus host and reject sibling hosts', () => {
  const markup = url => `<article class="h-event"><h2 class="p-name">Campus Hackathon</h2>
    <a class="u-url" href="${url}">Details</a><time class="dt-start" datetime="2028-05-03"></time></article>`;
  const result = parseCampusHEvents(markup('https://www.fixture.ac.uk/events/hackathon') +
    markup('https://events.fixture.ac.uk/events/hackathon'), {
    id: 'ics-auto-100092', state: 'CA', timeZone: 'America/Los_Angeles', sourceUrl: 'https://www.fixture.ac.uk/',
  }, range);
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].details.organizerCandidate, 'https://www.fixture.ac.uk/events/hackathon');
});

test('Microformats2 stores an explicitly named undated series with same-campus identity', () => {
  const markup = `<article class="h-event"><h2 class="p-name">Campus Hackathon Series</h2>
    <a class="u-url" href="/events/series">Details</a><span class="p-location">Student Center</span></article>`;
  const result = parseCampusHEvents(markup, {
    id:config.id, state:config.state, timeZone:config.timeZone, sourceUrl:homepage,
  }, range);
  assert.equal(result.leads.length,1);
  assert.equal(result.leads[0].details.startsOn,null);
  assert.equal(result.leads[0].details.undatedSeries,true);
  assert.equal(result.leads[0].details.organizerCandidate,'https://www.fixture.edu/events/series');
  assert.equal(result.leads[0].details.location,'Student Center');
});

test('Microformats2 property text stops at its subtree and ignores script and style content', () => {
  const markup = `<article class="h-event"><h2 class="p-name">Campus Hackathon</h2>
    <script>support session application deadline</script><style>.p-name { display:none }</style>
    <time class="dt-start" datetime="2028-05-03"></time><a class="u-url" href="https://fixture.edu/hacks">Details</a>
    <p>Support session applications deadline and information session</p></article>`;
  const result = parseCampusHEvents(markup, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage,
  }, range);
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].title, 'Campus Hackathon');
});

test('Microformats2 h-event fails closed for malformed markup, missing identity, or unsafe identity', () => {
  const context = { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage };
  const markup = url => `<div class="h-event"><b class="p-name">Campus Hackathon</b><time class="dt-start" datetime="2028-05-03"></time><a class="u-url" href="${url}">Details</a></div>`;
  assert.throws(() => parseCampusHEvents('<div class="h-event"><span></div>', context, range), /Malformed/);
  assert.equal(parseCampusHEvents(markup(''), context, range).leads.length, 0);
  assert.equal(parseCampusHEvents(markup('http://fixture.edu/hacks'), context, range).leads.length, 0);
  assert.equal(parseCampusHEvents(markup('https://other.edu/hacks'), context, range).leads.length, 0);
});

test('Microformats2 h-event enforces markup node and property caps', () => {
  const context = { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage };
  assert.throws(() => parseCampusHEvents(`<div>${'<i></i>'.repeat(100_001)}</div>`, context, range), /node limit/);
  const props = Array.from({ length: 65 }, () => '<span class="p-name">x</span>').join('');
  assert.equal(parseCampusHEvents(`<div class="h-event">${props}<time class="dt-start" datetime="2028-05-03"></time><a class="u-url" href="/hacks">x</a></div>`, context, range).leads.length, 0);
});

test('Schema.org Microdata accepts exact HTTP and HTTPS Event and Place itemtypes', () => {
  const markup = `<article itemscope itemtype="http://schema.org/Event">
    <meta itemprop="name" content="Microdata Campus Hackathon">
    <time itemprop="startDate" datetime="2028-06-03"></time><time itemprop="endDate" datetime="2028-06-04"></time>
    <a itemprop="url" href="/events/microdata">Details</a>
    <meta itemprop="eventStatus" content="https://schema.org/EventScheduled">
    <div itemprop="location" itemscope itemtype="http://schema.org/Place"><span itemprop="name">Engineering Hall</span></div>
    <div itemscope itemtype="https://schema.org/Event"><meta itemprop="name" content="Nested Hackathon"><time itemprop="startDate" datetime="2028-06-05"></time></div>
  </article><article itemscope itemtype="https://schema.org/Event"><meta itemprop="name" content="HTTPS Campus Hackathon"><time itemprop="startDate" datetime="2028-06-06"></time></article>`;
  const result = parseCampusMicrodata(markup, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage }, range);
  assert.deepEqual(result.leads.map(lead => [lead.title, lead.details.startsOn, lead.details.endsOn, lead.details.location, lead.details.organizerCandidate]),
    [
      ['Microdata Campus Hackathon', '2028-06-03', '2028-06-04', 'Engineering Hall', 'https://www.fixture.edu/events/microdata'],
      ['HTTPS Campus Hackathon', '2028-06-06', null, null, homepage],
    ]);
});

test('Microdata rejects untrusted and non-exact Schema.org Event itemtype URLs', () => {
  const context = { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage };
  for (const itemtype of [
    'https://not-schema.org/Event',
    'https://schema.org.evil.test/Event',
    'https://schema.org/OtherEvent',
    'https://schema.org/Event?source=untrusted',
    'https://schema.org/Event#fragment',
    'ftp://schema.org/Event',
  ]) {
    const markup = `<div itemscope itemtype="${itemtype}"><meta itemprop="name" content="Untrusted Hackathon"><time itemprop="startDate" datetime="2028-06-03"></time></div>`;
    assert.deepEqual(parseCampusMicrodata(markup, context, range).leads, [], itemtype);
  }
});

test('Microdata Hackathon subtype qualifies a generic dated event name but still rejects support copy', () => {
  const context = { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage };
  const markup = `<div itemscope itemtype="https://schema.org/Hackathon">
    <meta itemprop="name" content="Innovation Weekend">
    <time itemprop="startDate" datetime="2028-06-03"></time>
    <a itemprop="url" href="https://outside.edu/events/innovation"></a>
  </div><div itemscope itemtype="http://schema.org/Hackathon">
    <meta itemprop="name" content="Hackathon Information Session">
    <time itemprop="startDate" datetime="2028-06-04"></time>
  </div><div itemscope itemtype="https://schema.org/Hackathon">
    <meta itemprop="name" content="Student Hackathon Workshop">
    <time itemprop="startDate" datetime="2028-06-05"></time>
  </div><div itemscope itemtype="https://schema.org/Hackathon">
    <meta itemprop="name" content="Undated Innovation Weekend">
  </div><div itemscope itemtype="https://schema.org/Hackathon">
    <meta itemprop="name" content="Invalid Date Weekend"><time itemprop="startDate" datetime="not-a-date"></time>
  </div><div itemscope itemtype="https://schema.org/Hackathon">
    <meta itemprop="name" content="Canceled Undated Weekend"><meta itemprop="eventStatus" content="https://schema.org/EventCancelled">
  </div>`;
  const result = parseCampusMicrodata(markup, context, range);
  assert.deepEqual(result.leads.map(lead => [lead.title, lead.details.startsOn, lead.details.organizerCandidate, lead.details.undatedSeries ?? false]), [
    ['Innovation Weekend', '2028-06-03', homepage, false],
    ['Undated Innovation Weekend', null, homepage, true],
  ]);
  assert.deepEqual(result.withdrawnIds, []);
});

test('Microdata supports time/meta/a/text property values and ignores nested ownership/itemref', () => {
  const markup = `<div itemscope itemtype="https://schema.org/Event" itemref="external">
    <span itemprop="name">Text Campus Hackathon</span><time itemprop="startDate">2028-06-03</time>
    <a itemprop="url">https://fixture.edu/no-href</a><span itemprop="location">Main Quad</span>
    <div itemscope itemtype="https://schema.org/Event"><meta itemprop="name" content="Nested Hackathon"><time itemprop="startDate" datetime="2028-06-05"></time></div>
  </div><meta id="external" itemprop="name" content="Borrowed Hackathon">`;
  const result = parseCampusMicrodata(markup, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage }, range);
  assert.deepEqual(result.leads.map(lead => [lead.title, lead.details.startsOn, lead.details.location]), [['Text Campus Hackathon', '2028-06-03', 'Main Quad']]);
});

test('Microdata never combines nested Event properties with the parent Event', () => {
  const markup = `<div itemscope itemtype="https://schema.org/Event">
    <meta itemprop="name" content="Outer Event">
    <section itemscope itemtype="https://schema.org/Event"><time itemprop="startDate" datetime="2028-06-03"></time></section>
  </div>`;
  const result = parseCampusMicrodata(markup, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage }, range);
  assert.deepEqual(result.leads, []);
  assert.deepEqual(result.withdrawnIds, []);
});

test('Microdata rejects malformed or over-cap pages and unsafe event URLs fall back to campus page', () => {
  const context = { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage };
  assert.throws(() => parseCampusMicrodata('<div itemscope><span></div>', context, range), /Malformed/);
  assert.throws(() => parseCampusMicrodata(`<div>${'<i></i>'.repeat(100_001)}</div>`, context, range), /node limit/);
  const markup = `<div itemscope itemtype="https://schema.org/Event"><meta itemprop="name" content="Unsafe URL Hackathon"><time itemprop="startDate" datetime="2028-06-03"></time><a itemprop="url" href="https://outside.edu/x"></a></div>`;
  assert.equal(parseCampusMicrodata(markup, context, range).leads[0].details.organizerCandidate, homepage);
});

test('Microdata cancellation suppresses its candidate without cross-format withdrawal IDs', () => {
  const markup = `<div itemscope itemtype="https://schema.org/Event"><meta itemprop="name" content="Cancelled Campus Hackathon"><time itemprop="startDate" datetime="2028-06-03"></time><meta itemprop="eventStatus" content="https://schema.org/EventCancelled"></div>`;
  const result = parseCampusMicrodata(markup, { id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage }, range);
  assert.deepEqual(result.leads, []);
  assert.deepEqual(result.withdrawnIds, []);
});

test('Microdata cancellation does not withdraw another format with the same event URL', async () => {
  const source = makeCampusIcsSource(config, {
    fetchPage: async url => url === homepage ? '<a href="/events">Events</a>' : `<div itemscope itemtype="https://schema.org/Event"><meta itemprop="name" content="Shared Hackathon"><time itemprop="startDate" datetime="2028-06-03"></time><a itemprop="url" href="/events/shared"></a><meta itemprop="eventStatus" content="https://schema.org/EventCancelled"></div><script type="application/ld+json">{"@type":"Event","name":"Shared Hackathon","startDate":"2028-06-03","url":"/events/shared"}</script>`,
    fetchFeed: async () => { throw Object.assign(new Error('not found'), { status: 404 }); },
  });
  const result = await source.fetchLeads(new Date('2028-06-01T12:00:00Z'));
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].title, 'Shared Hackathon');
});

test('Microdata duplicate title and start date is deduplicated with JSON-LD and Microformats2', async () => {
  const source = makeCampusIcsSource(config, {
    fetchPage: async url => url === homepage ? '<a href="/events">Events</a>' : `<div itemscope itemtype="https://schema.org/Event"><meta itemprop="name" content="Shared Hackathon"><time itemprop="startDate" datetime="2028-06-03"></time></div><article class="h-event"><b class="p-name">Shared Hackathon</b><time class="dt-start" datetime="2028-06-03"></time><a class="u-url" href="/events/shared">Details</a></article><script type="application/ld+json">{"@type":"Event","name":"Shared Hackathon","startDate":"2028-06-03"}</script>`,
    fetchFeed: async () => { throw Object.assign(new Error('not found'), { status: 404 }); },
  });
  const result = await source.fetchLeads(new Date('2028-06-01T12:00:00Z'));
  assert.equal(result.leads.filter(lead => lead.title === 'Shared Hackathon').length, 1);
});

test('campus iCalendar source requires valid feeds and keeps all events unresolved', async () => {
  const ics = calendar(`BEGIN:VEVENT
UID:fixture-hacks-2028
DTSTART;TZID=America/Los_Angeles:20280103T090000
SUMMARY:Campus Hackathon
END:VEVENT`);
  const source = makeCampusIcsSource(config, {
    fetchPage: async url => {
      assert.equal(url, homepage);
      return '<a href="https://events.fixture.edu/calendar/hackathon.ics">Calendar</a>';
    },
    fetchFeed: async (url, options) => {
      assert.equal(url, feedUrl);
      assert.equal(options.campusHost, 'www.fixture.edu');
      return ics;
    },
  });
  const result = await source.fetchLeads(new Date('2028-01-01T12:00:00Z'));
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].id.startsWith(`${source.id}-`), true);
  assert.equal(result.leads[0].details.startsOn, '2028-01-03');
  assert.equal(result.leads[0].state, 'CA');
});

test('non-.edu campus iCalendar adapter discovers and parses a same-host feed end to end', async () => {
  const nonEduHomepage = 'https://www.fixture.ac.uk/';
  const nonEduFeed = 'https://www.fixture.ac.uk/calendars/hackathon.ics';
  const nonEduConfig = { ...config, id: 'ics-auto-100093', campusId: '100093', homepage: nonEduHomepage };
  const ics = calendar('BEGIN:VEVENT\r\nUID:fixture-ac-uk-hackathon\r\nDTSTART;VALUE=DATE:20280103\r\nSUMMARY:Fixture Campus Hackathon\r\nEND:VEVENT');
  const source = makeCampusIcsSource(nonEduConfig, {
    fetchPage: async (url, options) => {
      assert.equal(url, nonEduHomepage);
      assert.equal(options.campusHost, 'www.fixture.ac.uk');
      return '<a href="/calendars/hackathon.ics">iCal</a>';
    },
    fetchFeed: async (url, options) => {
      assert.equal(url, nonEduFeed);
      assert.equal(options.campusHost, 'www.fixture.ac.uk');
      return ics;
    },
  });
  const result = await source.fetchLeads(new Date('2028-01-01T12:00:00Z'));
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].details.startsOn, '2028-01-03');
  assert.match(result.leads[0].notes, /Confirm event details with the organizer/);
  assert.equal(result.leads[0].sourceUrl, nonEduFeed);
});

test('campus source persists undated structured series from the already-fetched page only', async () => {
  const pageUrls = [];
  let feedRequests = 0;
  const page = `<script type="application/ld+json">${JSON.stringify({ '@graph':[
    { '@type':'Hackathon', '@id':'https://www.fixture.edu/events/jsonld-series',
      name:'Innovation Weekend', url:'/events/jsonld-series' },
    { '@type':'Hackathon', '@id':'https://www.fixture.edu/events/distinct-series-one',
      name:'Distinct Series Hackathon', url:'/events/distinct-series-one' },
    { '@type':'Hackathon', '@id':'https://www.fixture.edu/events/distinct-series-two',
      name:'Distinct Series Hackathon', url:'/events/distinct-series-two' },
  ] })}</script>
  <article class="h-event"><h2 class="p-name">Campus Hackathon Series</h2><a class="u-url" href="/events/h-event-series">Details</a></article>
  <article itemscope itemtype="https://schema.org/Hackathon"><meta itemprop="name" content="Microdata Innovation Weekend"><a itemprop="url" href="/events/microdata-series"></a></article>`;
  const source = makeCampusIcsSource(config, {
    fetchPage: async url => { pageUrls.push(url); return page; },
    fetchFeed: async () => { feedRequests += 1; throw new Error('fixture page has no feeds'); },
  });
  const result = await source.fetchLeads(new Date('2028-06-01T12:00:00Z'));
  assert.ok(pageUrls.length >= 1 && pageUrls.length <= 2, 'the existing campus page cap is unchanged');
  assert.equal(pageUrls[0],homepage);
  assert.equal(feedRequests,0);
  assert.deepEqual(result.leads.map(lead=>lead.title).sort(),[
    'Campus Hackathon Series','Distinct Series Hackathon','Distinct Series Hackathon',
    'Innovation Weekend','Microdata Innovation Weekend',
  ]);
  const distinctSeries = result.leads.filter(lead => lead.title === 'Distinct Series Hackathon');
  assert.equal(new Set(distinctSeries.map(lead => lead.details.seriesKey)).size,2,
    'same-title series with different campus URLs remain distinct');
  for (const lead of result.leads) {
    assert.equal(lead.details.startsOn,null);
    assert.equal(lead.details.undatedSeries,true);
    assert.equal(lead.details.seriesKey.startsWith(`${source.id}-`),true);
    assert.equal(lead.sourceUrl,homepage);
    assert.match(lead.details.organizerCandidate,/^https:\/\/(?:www\.)?fixture\.edu\//);
  }
});

test('campus source rejects a cross-host undated series URL and keeps campus-page provenance', async () => {
  const requested = [];
  const page = `<script type="application/ld+json">${JSON.stringify({
    '@type':'Hackathon',
    name:'Cross Host Hackathon Series',
    url:'https://attacker.example/events/cross-host-series',
  })}</script>`;
  const source = makeCampusIcsSource(config, {
    fetchPage: async url => { requested.push(url); return page; },
    fetchFeed: async () => { throw new Error('fixture page has no feeds'); },
  });

  const result = await source.fetchLeads(new Date('2028-06-01T12:00:00Z'));

  assert.deepEqual(requested,[homepage], 'the cross-host event URL is never fetched');
  assert.equal(result.leads.length,1);
  assert.deepEqual(result.leads.map(lead => ({
    title:lead.title,
    sourceUrl:lead.sourceUrl,
    startsOn:lead.details.startsOn,
    organizerCandidate:lead.details.organizerCandidate,
    undatedSeries:lead.details.undatedSeries,
  })),[{
    title:'Cross Host Hackathon Series',
    sourceUrl:homepage,
    startsOn:null,
    organizerCandidate:homepage,
    undatedSeries:true,
  }]);
  assert.match(result.leads[0].details.seriesKey,/^ics-auto-100001-/);
});

test('campus iCalendar source fetches opaque feeds discovered from explicit labels', async () => {
  const ics = calendar(`BEGIN:VEVENT
UID:opaque-label-hacks-2028
DTSTART;VALUE=DATE:20280103
SUMMARY:Opaque Label Hackathon
END:VEVENT`);
  let requested;
  const source = makeCampusIcsSource(config, {
    fetchPage: async () => '<a href="/calendar/export.php?token=private">iCal</a>',
    fetchFeed: async url => { requested = url; return ics; },
  });
  const result = await source.fetchLeads(new Date('2028-01-01T12:00:00Z'));
  assert.equal(requested, 'https://www.fixture.edu/calendar/export.php');
  assert.equal(result.leads[0].title, 'Opaque Label Hackathon');
});

test('campus source ingests dated RSS event items as unresolved leads', async () => {
  const rss = `<rss><channel><item><guid>fixture:rss:hacks:2028</guid><title>RSS Campus Hackathon</title>
    <startDate>2028-01-03</startDate><link>https://fixture.edu/events/rss-hacks</link></item></channel></rss>`;
  const source = makeCampusIcsSource(config, {
    fetchPage: async () => '<link rel="alternate" type="application/rss+xml" href="/events/feed.rss">',
    fetchFeed: async url => { assert.equal(url, 'https://www.fixture.edu/events/feed.rss'); return rss; },
  });
  const result = await source.fetchLeads(new Date('2028-01-01T12:00:00Z'));
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].title, 'RSS Campus Hackathon');
  assert.equal(result.leads[0].status, undefined);
  assert.equal(result.leads[0].details.startsOn, '2028-01-03');
});

test('campus page links to documented 25Live feeds are converted to the public ICS endpoint', async () => {
  const ics = calendar(`BEGIN:VEVENT
UID:fixture-25live-hacks-2028
DTSTART;TZID=America/Los_Angeles:20280103T090000
SUMMARY:25Live Campus Hackathon
END:VEVENT`);
  const source = makeCampusIcsSource(config, {
    fetchPage: async () => '<a href="https://25livepub.collegenet.com/calendars/fixture-calendar.rss?token=ignored">Calendar</a>',
    fetchFeed: async (url, options) => {
      assert.equal(url, 'https://25livepub.collegenet.com/calendars/fixture-calendar.ics');
      assert.equal(options.campusHost, 'www.fixture.edu');
      return ics;
    },
  });
  const result = await source.fetchLeads(new Date('2028-01-01T12:00:00Z'));
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].title, '25Live Campus Hackathon');
  assert.equal(result.leads[0].sourceUrl, 'https://25livepub.collegenet.com/calendars/fixture-calendar.ics');
});

test('campus iCalendar source discovers a linked event page before reading its public feed', async () => {
  const ics = calendar(`BEGIN:VEVENT
UID:linked-hacks-2028
DTSTART;TZID=America/Los_Angeles:20280103T090000
SUMMARY:Linked Campus Hackathon
END:VEVENT`);
  const requested = [];
  const source = makeCampusIcsSource(config, {
    fetchPage: async url => {
      requested.push(url);
      if (url === homepage) return '<a href="/events.aspx?session=private">Events</a><a href="/calendar">Calendar</a>';
      return '<a href="/calendar/hackathon.ics">iCalendar</a>';
    },
    fetchFeed: async url => { assert.equal(url, 'https://www.fixture.edu/calendar/hackathon.ics'); return ics; },
  });
  const result = await source.fetchLeads(new Date('2028-01-01T12:00:00Z'));
  assert.deepEqual(requested, [homepage, 'https://www.fixture.edu/events.aspx']);
  assert.equal(result.leads[0].title, 'Linked Campus Hackathon');
});

test('campus event pages yield JSON-LD leads when no calendar feed is linked', async () => {
  const event = {
    '@type': 'Event', '@id': 'https://fixture.edu/events/spring-hacks',
    name: 'Spring Hacks', startDate: '2028-01-03', endDate: '2028-01-04',
    url: 'https://fixture.edu/events/spring-hacks',
  };
  const source = makeCampusIcsSource(config, {
    fetchPage: async url => url === homepage
      ? '<a href="/events">Events</a>'
      : `<script type="application/ld+json">${JSON.stringify(event)}</script>`,
  });
  const result = await source.fetchLeads(new Date('2028-01-01T12:00:00Z'));
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].title, 'Spring Hacks');
  assert.equal(result.leads[0].sourceUrl, 'https://www.fixture.edu/events');
  assert.equal(result.leads[0].details.endsOn, '2028-01-04');
});

test('campus event page h-events reuse the existing bounded page fetch and stay unresolved', async () => {
  const requested = [];
  const source = makeCampusIcsSource(config, {
    fetchPage: async url => {
      requested.push(url);
      return url === homepage ? '<a href="/events">Events</a>' : `<div class="h-event">
        <h2 class="p-name">Fixture Hackfest</h2><time class="dt-start" datetime="2028-01-03"></time>
        <a class="u-url" href="https://events.fixture.edu/hackfest">Details</a></div>`;
    },
  });
  const result = await source.fetchLeads(new Date('2028-01-01T12:00:00Z'));
  assert.deepEqual(requested, [homepage, 'https://www.fixture.edu/events']);
  assert.equal(result.leads[0].title, 'Fixture Hackfest');
  assert.equal(result.leads[0].details.startsOn, '2028-01-03');
  assert.match(result.leads[0].notes, /Confirm event details/);
});

test('campus iCalendar source separates absent feeds from transient feed errors', async () => {
  const absent = makeCampusIcsSource(config, { fetchPage: async () => '<html></html>' });
  assert.deepEqual(await absent.fetchLeads(new Date('2028-01-01T12:00:00Z')), { leads: [], unsupported: true });

  const transient = makeCampusIcsSource(config, {
    fetchPage: async () => `<a href="${feedUrl}">Calendar</a>`,
    fetchFeed: async () => { throw new Error('HTTP 503'); },
  });
  await assert.rejects(transient.fetchLeads(new Date('2028-01-01T12:00:00Z')), /HTTP 503/);
});

test('public calendar fetch rejects unrelated campus domains before network access', async () => {
  await assert.rejects(
    fetchPublicCalendarText('https://unrelated.edu/events.ics', { campusHost: 'fixture.edu' }),
    /Invalid public campus calendar feed request/,
  );
  await assert.rejects(
    fetchPublicCalendarText('https://user:secret@fixture.edu/events.ics', { campusHost: 'fixture.edu' }),
    /Invalid public campus calendar feed request/,
  );
  await assert.rejects(
    fetchPublicCalendarText('https://25livepub.collegenet.com/service/private.ics', { campusHost: 'fixture.edu' }),
    /Invalid public campus calendar feed request/,
  );
});

test('campus syndication uses the canonical feed URL to scope local item IDs', async () => {
  const first = 'https://www.fixture.edu/calendar/first.rss';
  const second = 'https://www.fixture.edu/calendar/second.rss';
  const cancelled = '<rss><item><guid>local-1</guid><title>Campus Hackathon</title><status>cancelled</status></item></rss>';
  const scheduled = '<rss><item><guid>local-1</guid><title>Campus Hackathon</title><startDate>2028-01-03</startDate></item></rss>';
  const params = { id: config.id, state: config.state, timeZone: config.timeZone };
  const firstId = parseCampusSyndication(scheduled, { ...params, sourceUrl: first }, range).leads[0].id;
  const legacyLink = '/calendar/hackathon';
  const linkOnly = link => parseCampusSyndication(cancelled.replace('<guid>local-1</guid>',
    link ? `<link>${link}</link>` : ''), { ...params, sourceUrl: first }, range);
  const linkedCancellation = linkOnly(legacyLink);
  assert.equal(linkedCancellation.withdrawnIds.length, 1);
  const oldId = config.id + '-' + createHash('sha256').update(legacyLink).digest('hex').slice(0,24);
  assert.deepEqual(linkedCancellation.legacyWithdrawals, [{
    id:oldId, sourceUrl:first, notes:'Campus public event feed lead. Confirm event details with the organizer.',
    organizerCandidate:'https://www.fixture.edu/calendar/hackathon',
  }]);
  for (const link of ['', '/', '#listing', 'https://unrelated.edu/calendar/hackathon',
    'https://name:password@www.fixture.edu/calendar/hackathon', 'http://www.fixture.edu/calendar/hackathon']) {
    assert.equal(linkOnly(link).legacyWithdrawals, undefined, link);
  }
  const alternateId = parseCampusSyndication(scheduled, {
    ...params, sourceUrl: first + '?utm_source=fixture',
  }, range).leads[0].id;
  assert.equal(alternateId, firstId);
  const source = makeCampusIcsSource(config, {
    fetchPage: async () => `<a href="${first}">RSS</a><a href="${second}">RSS</a>`,
    fetchFeed: async url => url === first ? cancelled : scheduled,
  });
  const result = await source.fetchLeads(new Date('2028-01-01T12:00:00Z'));
  assert.deepEqual(result.withdrawnIds, [firstId]);
  assert.equal(result.leads.length, 1);
  assert.equal(result.leads[0].sourceUrl, second);
  assert.notEqual(result.leads[0].id, firstId);
});

test('relative JSON-LD event IDs resolve against the fetched page, including on cancellation-only pages', async () => {
  const markup = data => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
  const scheduled = { '@type': 'Event', '@id': '#hackathon', name: 'Campus Hackathon', startDate: '2028-01-03' };
  const cancelled = { ...scheduled, eventStatus: 'https://schema.org/EventCancelled' };
  const params = { id: config.id, state: config.state, timeZone: config.timeZone };
  const firstId = parseCampusJsonLd(markup(scheduled), {
    ...params, sourceUrl: homepage,
  }, range).leads[0].id;
  const secondId = parseCampusJsonLd(markup(scheduled), {
    ...params, sourceUrl: 'https://www.fixture.edu/events',
  }, range).leads[0].id;
  const absoluteId = parseCampusJsonLd(markup({
    ...scheduled, '@id': 'https://www.fixture.edu/events#hackathon',
  }), { ...params, sourceUrl: homepage }, range).leads[0].id;
  assert.notEqual(firstId, secondId);
  assert.equal(absoluteId, secondId);
  const source = makeCampusIcsSource(config, { fetchPage: async () => markup(cancelled) });
  const result = await source.fetchLeads(new Date('2028-01-01T12:00:00Z'));
  assert.deepEqual(result.leads, []);
  assert.deepEqual(result.withdrawnIds, [firstId]);
  assert.equal(result.legacyWithdrawals.length, 1);
  assert.equal(result.legacyWithdrawals[0].sourceUrl, homepage);
  assert.notEqual(result.legacyWithdrawals[0].id, firstId);
});

test('JSON-LD ignores ordinary script raw text and accepts only known Schema.org event types', () => {
  const event = {
    '@type':'Event', name:'Fixture Hacks', startDate:'2028-01-03', url:'/events/fixture-hacks',
  };
  const tag = value => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
  const markup = '<script>const raw = \'<script type="application/ld+json">' +
    JSON.stringify({ ...event, url:'/events/ordinary-script' }) +
    '</scr' + 'ipt>\';</script>' +
    '<template>' + tag({ ...event, url:'/events/template' }) + '</template>' +
    tag({ ...event, '@type':'https://unrelated.example.org/Event', url:'/events/unrelated' }) +
    tag({ ...event, '@type':'NoveltyEvent', url:'/events/novelty' }) +
    tag({ ...event, '@type':'https://schema.org/other/Event', url:'/events/pseudo-schema' }) +
    tag({ '@context':'https://unrelated.example.org/', '@graph':[{ ...event, url:'/events/foreign-context' }] }) +
    tag({ ...event, '@type':'https://schema.org/Hackathon' });
  const parsed = parseCampusJsonLd(markup, { id:config.id, state:config.state, timeZone:config.timeZone, sourceUrl:homepage }, range);
  assert.deepEqual(parsed.leads.map(lead => lead.declaredUrl), ['https://www.fixture.edu/events/fixture-hacks']);
});

test('non-.edu campus page and feed discovery use only the exact official hostname', () => {
  const nonEdu = 'https://www.fixture.ac.uk/';
  const markup = '<a href="/events/hackathon">Hackathon</a>' +
    '<a href="https://events.fixture.ac.uk/events/hackathon">Other host hackathon</a>' +
    '<a href="/feeds/events.ics">iCal</a>' +
    '<a href="https://calendar.fixture.ac.uk/events.ics">Other host feed</a>';
  assert.deepEqual(discoverCalendarPages(markup, nonEdu), [
    'https://www.fixture.ac.uk/events/hackathon', 'https://www.fixture.ac.uk/feeds/events.ics',
  ]);
  assert.deepEqual(discoverCalendarFeeds(markup, nonEdu), ['https://www.fixture.ac.uk/feeds/events.ics']);
  assert.deepEqual(discoverCampusSyndicationFeeds(
    '<link rel="alternate" type="application/rss+xml" href="/events.rss">' +
    '<link rel="alternate" type="application/rss+xml" href="https://events.fixture.ac.uk/events.rss">', nonEdu),
  ['https://www.fixture.ac.uk/events.rss']);
  assert.deepEqual(discoverCalendarFeeds(
    '<a href="https://calendar.google.com/calendar/embed?src=fixture%40group.calendar.google.com">Google</a>' +
    '<a href="https://25livepub.collegenet.com/calendars/fixture-calendar.ics">25Live</a>' +
    '<a href="https://other.example.net/events.ics">Unlisted host</a>', nonEdu), [
    'https://calendar.google.com/calendar/ical/fixture%40group.calendar.google.com/public/basic.ics',
    'https://25livepub.collegenet.com/calendars/fixture-calendar.ics',
  ]);
});

test('non-.edu page event identities must stay on the exact hostname', () => {
  const tag = value => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
  const event = { '@type': 'Event', name: 'Fixture Hackathon', startDate: '2028-01-03' };
  const parsed = parseCampusJsonLd(
    tag({ ...event, url: 'https://www.fixture.ac.uk/event' }) +
    tag({ ...event, url: 'https://events.fixture.ac.uk/event' }) +
    tag({ ...event, url: 'https://attackerfixture.ac.uk/event' }),
    { id: 'ics-auto-100091', state: 'CA', timeZone: 'America/Los_Angeles', sourceUrl: 'https://www.fixture.ac.uk/' }, range,
  );
  assert.deepEqual(parsed.leads.map(lead => lead.details.organizerCandidate), [
    'https://www.fixture.ac.uk/event', 'https://www.fixture.ac.uk/',
  ]);
});

test('.edu campus events retain valid external HTTPS organizer candidates', () => {
  const markup = `<script type="application/ld+json">${JSON.stringify({
    '@type': 'Event', name: 'Fixture Hackathon', startDate: '2028-01-03',
    url: 'https://organizer.example.org/fixture-hackathon',
  })}</script>`;
  const parsed = parseCampusJsonLd(markup, {
    id: config.id, state: config.state, timeZone: config.timeZone, sourceUrl: homepage,
  }, range);
  assert.equal(parsed.leads[0].declaredUrl, 'https://organizer.example.org/fixture-hackathon');
});

test('non-.edu campus fetches require exact-host feeds and retain pinned HTTPS redirect rejection', async t => {
  const unexpected = () => assert.fail('Unsafe feed should not connect');
  await assert.rejects(fetchPublicEduText('https://www.fixture.ac.uk/', { resolveHost: unexpected, requestHttps: unexpected }), /Invalid campus calendar request/);
  await assert.rejects(fetchPublicCampusPageText('https://events.fixture.ac.uk/', {
    campusHost: 'www.fixture.ac.uk', resolveHost: unexpected, requestHttps: unexpected,
  }), /Invalid campus calendar request/);
  for (const [homepageUrl, campusHost] of [
    ['https://192.0.2.10/', '192.0.2.10'],
    ['https://campus.example.123/', 'campus.example.123'],
    ['https://campus.example.test/', 'campus.example.test'],
  ]) {
    await assert.rejects(fetchPublicCampusPageText(homepageUrl, {
      campusHost, resolveHost: unexpected, requestHttps: unexpected,
    }), /Invalid (?:URL|campus calendar request)/);
  }
  await assert.rejects(fetchPublicCalendarText('https://events.fixture.ac.uk/events.ics', {
    campusHost: 'www.fixture.ac.uk', resolveHost: unexpected, requestHttps: unexpected,
  }), /Invalid public campus calendar feed request/);
  const resolveHost = t.mock.fn(async hostname => {
    assert.equal(hostname, 'www.fixture.ac.uk');
    return { address: '93.184.216.34', family: 4 };
  });
  const requestHttps = t.mock.fn((url, options, onResponse) => {
    assert.equal(url.href, 'https://www.fixture.ac.uk/');
    assert.equal(options.servername, url.hostname);
    options.lookup('ignored.invalid', {}, (error, address, family) => {
      assert.equal(error, null);
      assert.equal(address, '93.184.216.34');
      assert.equal(family, 4);
    });
    const request = new EventEmitter();
    const response = new EventEmitter();
    response.statusCode = 302;
    response.destroy = error => response.emit('error', error);
    request.setTimeout = timeout => assert.equal(timeout, 5000);
    request.destroy = error => request.emit('error', error);
    request.end = () => onResponse(response);
    return request;
  });
  await assert.rejects(fetchPublicCampusPageText('https://www.fixture.ac.uk/', {
    campusHost: 'www.fixture.ac.uk', resolveHost, requestHttps,
  }), /HTTP 302/);
  assert.equal(resolveHost.mock.callCount(), 1);
  assert.equal(requestHttps.mock.callCount(), 1);
});

test('non-.edu same-host calendar feeds pin public IPv4 and reject redirects', async t => {
  const resolveHost = t.mock.fn(async hostname => {
    assert.equal(hostname, 'www.fixture.ac.uk');
    return { address: '93.184.216.34', family: 4 };
  });
  const requestHttps = t.mock.fn((url, options, onResponse) => {
    assert.equal(url.href, 'https://www.fixture.ac.uk/events.ics');
    assert.equal(options.servername, url.hostname);
    assert.equal(options.family, 4);
    options.lookup('untrusted.invalid', { all: true }, (error, addresses) => {
      assert.equal(error, null);
      assert.deepEqual(addresses, [{ address: '93.184.216.34', family: 4 }]);
    });
    const request = new EventEmitter();
    const response = new EventEmitter();
    response.statusCode = 302;
    response.destroy = error => response.emit('error', error);
    request.setTimeout = timeout => assert.equal(timeout, 5000);
    request.destroy = error => request.emit('error', error);
    request.end = () => onResponse(response);
    return request;
  });
  await assert.rejects(fetchPublicCalendarText('https://www.fixture.ac.uk/events.ics', {
    campusHost: 'www.fixture.ac.uk', resolveHost, requestHttps,
  }), /HTTP 302/);
  assert.equal(resolveHost.mock.callCount(), 1);
  assert.equal(requestHttps.mock.callCount(), 1);
});

test('JSON-LD event properties cannot be remapped to publication or article fields', () => {
  const event = {
    '@type':'Event', name:'Fixture Hacks', startDate:'2028-01-03', url:'/events/fixture-hacks',
  };
  const tag = value => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
  const bad = {
    '@context':['https://schema.org',{startDate:{'@id':'https://schema.org/datePublished'}}],
    '@graph':[{...event},{...event,'@context':'https://schema.org'}],
  };
  const misplacedStatus = {
    '@context':['https://schema.org',{eventStatus:'schema:articleSection'}],
    ...event,eventStatus:'https://schema.org/EventCancelled',
  };
  const valid = {
    '@context':['https://schema.org',{startDate:{'@id':'schema:startDate','@type':'schema:Date'}}],
    ...event,url:'/events/confirmed-date',
  };
  const result = parseCampusJsonLd(tag(bad) + tag(misplacedStatus) + tag(valid), {
    id:config.id, state:config.state, timeZone:config.timeZone, sourceUrl:homepage,
  },range);
  assert.deepEqual(result.leads.map(lead => [lead.declaredUrl,lead.details.startsOn]), [
    ['https://www.fixture.edu/events/confirmed-date','2028-01-03'],
  ]);
  assert.deepEqual(result.withdrawnIds,[]);
});

test('exact Hackathon type accepts a branded name and still excludes workshops', () => {
  const event = {
    '@type':'https://schema.org/Hackathon', name:'CodeForge', startDate:'2028-01-03', url:'/events/codeforge',
  };
  const tag = value => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
  const result = parseCampusJsonLd(tag([
    event,{...event, name:'CodeForge Workshop', url:'/events/workshop'},
    {...event, '@type':'https://unrelated.example.org/Hackathon', url:'/events/unrelated'},
  ]), { id:config.id, state:config.state, timeZone:config.timeZone, sourceUrl:homepage },range);
  assert.deepEqual(result.leads.map(lead => lead.title),['CodeForge']);
});
