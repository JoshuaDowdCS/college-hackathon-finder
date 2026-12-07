export const css = `
:root {
  color-scheme: light;
  --paper: #f8f6ee;
  --surface: #fffdf7;
  --ink: #192a23;
  --muted: #46574e;
  --line: #d5d9ce;
  --outline: #808d81;
  --green: #1b4933;
  --green-dark: #123824;
  --hero: #e8eee3;
  --focus: #734604;
  --font: Inter, "Helvetica Neue", Arial, sans-serif;
  --display: Georgia, "Times New Roman", serif;
}
*, *::before, *::after { box-sizing: border-box; }
body { margin: 0; font-family: var(--font); font-size: 1rem; line-height: 1.55; background: var(--paper); color: var(--ink); }
a { color: var(--green-dark); text-decoration-thickness: .09em; text-underline-offset: .19em; }
a:hover { color: #356444; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 4px; }
main:focus { outline: none; }
h1, h2, h3, p, ul, ol, dl, dd { margin: 0; }
p + p { margin-top: 1rem; }
h1, h2 { font-family: var(--display); font-weight: 400; letter-spacing: -.035em; line-height: 1.08; }
h1 { font-size: clamp(2.65rem, 6.3vw, 5.1rem); overflow-wrap: anywhere; }
h2 { font-size: clamp(1.65rem, 3.5vw, 2.6rem); }
h3 { font-size: clamp(1.25rem, 2.2vw, 1.6rem); line-height: 1.25; overflow-wrap: anywhere; }
time { font-variant-numeric: tabular-nums; }
.wrapper { width: min(100% - clamp(2rem, 8vw, 7rem), 72rem); margin-inline: auto; }
.skip { position: absolute; left: 1rem; top: -10rem; color: white; background: var(--green-dark); padding: .65rem 1rem; z-index: 2; }
.skip:focus { top: 1rem; }
#search-loading:empty { margin: 0; }
.sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.site-header, .site-footer { background: var(--surface); }
.site-header { border-bottom: 1px solid var(--line); }
.header-content, .footer-content { display: flex; align-items: center; justify-content: space-between; gap: .25rem 1.5rem; flex-wrap: wrap; padding-block: .6rem; }
.brand { color: var(--ink); font-family: var(--display); font-size: 1.3rem; font-weight: 700; letter-spacing: -.045em; text-decoration: none; }
.header-content nav, .footer-content nav { display: flex; flex-wrap: wrap; align-items: center; gap: .1rem 1.15rem; font-size: .88rem; }
.header-content a, .footer-content a { display: inline-flex; align-items: center; min-height: 44px; }
.header-content nav a { font-weight: 650; }
.header-content .nav-submit { padding-inline: .8rem; border: 1px solid var(--outline); border-radius: 3px; text-decoration: none; }
.header-content .nav-submit:hover, .button.secondary:hover { background: var(--hero); }
.site-footer { margin-top: clamp(3rem, 7vw, 6rem); border-top: 1px solid var(--line); }
.footer-content { padding-block: 1.15rem; }
.hero {
  padding: clamp(2.7rem, 7vw, 5.1rem) 0 clamp(3.3rem, 7vw, 5rem);
  background:
    linear-gradient(90deg, var(--hero) 20%, #e8eee3e6 56%, #e8eee373),
    repeating-linear-gradient(0deg, transparent 0 29px, #bfcabd 29px 30px),
    repeating-linear-gradient(90deg, transparent 0 29px, #bfcabd 29px 30px),
    var(--hero);
  border-bottom: 1px solid #c7d3c5;
}
.hero p { max-width: 36rem; margin-top: 1.15rem; color: var(--muted); font-size: clamp(1rem, 2vw, 1.13rem); }
.directory { position: relative; margin-top: -1.4rem; }
.search-line {
  display: flex; align-items: end; gap: .6rem; padding: .9rem;
  background: var(--surface); border: 1px solid var(--line);
  border-radius: 5px; box-shadow: 0 6px 18px #263b2510;
}
.field { display: grid; gap: .3rem; color: var(--ink); font-size: .88rem; font-weight: 650; min-width: 0; }
.search-field { flex: 1; }
input, select, textarea {
  appearance: auto; width: 100%; min-width: 0; border: 1px solid var(--outline); border-radius: 3px;
  background: white; color: var(--ink); font: 400 1rem/1.25 var(--font); padding: .58rem .67rem; min-height: 44px;
}
input::placeholder { color: #5b6a60; opacity: 1; }
textarea { resize: vertical; }
.button {
  display: inline-flex; align-items: center; justify-content: center; min-height: 44px;
  padding: .6rem .98rem; border: 1px solid var(--green); border-radius: 3px;
  background: var(--green); color: white; text-align: center; text-decoration: none;
  font: 650 .9rem/1.25 var(--font); cursor: pointer;
}
.button:hover { color: white; background: var(--green-dark); }
.button.secondary { border-color: var(--outline); background: var(--surface); color: var(--green-dark); }
.filter-panel { margin-top: .7rem; border: 1px solid var(--line); border-radius: 4px; background: var(--surface); }
.filter-panel summary { padding: .65rem .9rem; min-height: 44px; font-weight: 650; cursor: pointer; }
.filter-panel summary::marker { color: var(--green); }
.active-count { margin-left: .35rem; color: var(--muted); font-size: .81rem; font-weight: 550; }
.filters {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr));
  gap: .9rem 1rem; align-items: end; border: 0; border-top: 1px solid var(--line);
  margin: 0; padding: .9rem; min-width: 0;
}
.filter-actions { display: flex; gap: .75rem; flex-wrap: wrap; align-items: center; font-size: .9rem; }
.results-toolbar { display: flex; align-items: end; justify-content: space-between; flex-wrap: wrap; gap: .95rem 1.5rem; margin: clamp(1.5rem, 4vw, 3rem) 0 .9rem; }
.results-toolbar p { margin-top: .2rem; color: var(--muted); font-size: .9rem; }
.sort-control { display: flex; align-items: end; gap: .5rem; min-width: 0; max-width: 100%; }
.event-list { list-style: none; padding: 0; border-top: 1px solid var(--outline); }
.event-list > li { border-bottom: 1px solid var(--line); }
.event-row {
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(10rem, 26%);
  align-items: center; gap: 1rem; padding: 1.25rem clamp(.75rem, 3vw, 1.45rem); background: var(--surface);
}
.event-row:hover, .event-row:focus-within { background: #f4f6ed; }
.event-row h3 { margin-top: .36rem; letter-spacing: -.035em; }
.row-flags { display: flex; flex-wrap: wrap; gap: .3rem .6rem; align-items: center; }
.tag { display: inline-block; border-radius: 2px; padding: .12rem .42rem; background: #ecede7; color: #344038; font-size: .78rem; line-height: 1.55; font-weight: 680; }
.status-open { background: #dcebdc; color: #1b4928; }
.status-recheck, .status-postponed { background: #f8ebd2; color: #654009; }
.status-cancelled { background: #f4e2e0; color: #732d29; }
.status-upcoming { background: #e6e6f5; color: #433b6e; }
.verification { color: var(--muted); font-size: .83rem; font-weight: 630; }
.verification-disputed { color: #732d29; }
.campus { margin-top: .28rem; font-weight: 630; }
.event-meta {
  display: flex; flex-wrap: wrap; gap: .28rem .75rem; padding: 0; margin-top: .43rem; list-style: none;
  font-size: .875rem; color: var(--muted);
}
.event-meta li + li { border-left: 1px solid var(--outline); padding-left: .75rem; }
.row-deadline { padding: .45rem 0 .45rem 1rem; border-left: 1px solid var(--line); overflow-wrap: anywhere; }
.row-deadline strong { display: block; font-size: .96rem; }
.mini-label, dt { display: block; color: var(--muted); font-size: .8rem; font-weight: 630; }
.empty-state, .notice { padding: clamp(1rem, 4vw, 2rem); border: 1px solid var(--line); border-radius: 4px; background: var(--surface); }
.empty-state p, .notice p { margin: .55rem 0 1rem; }
.empty-state > a + a { margin-left: .65rem; }
.pagination { display: flex; align-items: center; gap: .8rem; margin-top: 1.25rem; }
.detail-page, .content-page { padding-top: clamp(1.5rem, 5vw, 3.7rem); }
.breadcrumb { margin-bottom: 1.1rem; }
.breadcrumb a { display: inline-flex; align-items: center; min-height: 44px; }
.detail-header { border-bottom: 1px solid var(--line); padding-bottom: 1.3rem; }
.detail-header h1 { margin-top: .45rem; font-size: clamp(2.55rem, 6.5vw, 4.6rem); }
.detail-header .campus { font-size: 1.13rem; margin-top: .6rem; }
.detail-header .event-meta { font-size: .96rem; }
.detail-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(15rem, .65fr); gap: clamp(1.5rem, 6vw, 5rem); align-items: start; padding-top: 1.5rem; }
.application-panel { grid-column: 2; grid-row: 1; background: var(--hero); border: 1px solid var(--line); border-radius: 4px; padding: clamp(1rem, 3vw, 1.5rem); }
.application-panel h2 { font-size: 2rem; margin-bottom: .7rem; }
.application-panel dl { padding-block: .6rem; margin-block: .65rem; border-block: 1px solid #b7c3b4; }
.application-panel dd { font-weight: 680; overflow-wrap: anywhere; }
.application-panel dd + dt { margin-top: .45rem; }
.application-panel p { margin-bottom: .8rem; }
.organizer-link { display: block; padding-block: .6rem; font-size: .9rem; }
.detail-content { grid-column: 1; grid-row: 1; }
.detail-content section + section, .content-page section + section { margin-top: 1.65rem; }
.detail-content p, .content-page section > p { margin-top: .55rem; max-width: 44rem; }
.detail-content p { white-space: pre-line; overflow-wrap: anywhere; }
.checked { color: var(--muted); font-size: .85rem; }
.sources { list-style: none; margin: .7rem 0 1rem; padding: 0; border-top: 1px solid var(--line); }
.sources li { padding: .55rem 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.sources small { display: block; color: var(--muted); }
.content-page > header { margin-bottom: 1.65rem; }
.content-page > header p { margin-top: .7rem; color: var(--muted); max-width: 45rem; }
.narrow { max-width: 44rem; }
.table-scroll { overflow-x: auto; margin-top: .9rem; }
table { width: 100%; border-collapse: collapse; text-align: left; background: var(--surface); }
th, td { padding: .6rem .72rem; border-bottom: 1px solid var(--line); }
thead th { background: var(--hero); font-size: .85rem; white-space: nowrap; }
td:nth-child(n+3) { font-variant-numeric: tabular-nums; }
.report-form {
  display: grid; gap: 1rem; justify-items: start; padding: clamp(1rem, 4vw, 1.6rem);
  background: var(--surface); border: 1px solid var(--line); border-radius: 4px;
}
.report-form .field { width: 100%; }
.trap { display: none; }
.notice.error { margin-bottom: 1rem; border-color: #a34e48; color: #732d29; background: #f8e9e6; }
.notice.success { border-color: #9ab89a; background: var(--hero); }
@media (max-width: 43rem) {
  .header-content { padding-block: .25rem .42rem; }
  .hero-break { display: none; }
  .detail-grid { grid-template-columns: 1fr; }
  .detail-content, .application-panel { grid-column: auto; grid-row: auto; }
  .event-row { grid-template-columns: 1fr; gap: .7rem; }
  .row-deadline { border-top: 1px solid var(--line); border-left: 0; padding: .43rem 0 0; }
}
@media (max-width: 25rem) {
  .header-content nav, .footer-content nav { gap: .12rem .56rem; }
  .header-content .nav-submit { padding-inline: .5rem; }
  .event-meta { gap: .2rem .55rem; }
  .event-meta li + li { padding-left: .55rem; }
  .search-line { gap: .35rem; padding: .6rem; }
  .search-line .button, .sort-control .button { padding-inline: .6rem; }
}
`;
