import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { html } from 'hono/html';
import { Client } from 'pg';
import { editions, edition, options } from './catalog.mjs';
import { reportModel } from './model.mjs';
import { normalizeSource } from './source-url.mjs';
import { layout, directory, details, coverage, report, message } from './views.mjs';
import { css } from './style.mjs';

const app = new Hono();
const edId = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const escapeXml = text => text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

async function withDb(c, kind, work) {
  const connectionString = kind === 'read'
    ? c.env.CATALOG?.connectionString ?? c.env.CATALOG_READ_URL
    : c.env.INTAKE?.connectionString ?? c.env.REPORT_INTAKE_URL;
  if (!connectionString) throw new Error('Unconfigured database');
  const db = new Client({ connectionString, connectionTimeoutMillis: 4000, query_timeout: 6000 });
  try {
    await db.connect();
    return await work(db);
  } finally {
    await db.end();
  }
}

async function freshness(db) {
  const { rows: [row] } = await db.query("SELECT published_at FROM catalog.publication WHERE singleton");
  const publishedAt = row?.published_at ?? null;
  return { publishedAt, stale:!publishedAt || Date.now()-Number(new Date(publishedAt)) > 48*60*60*1000 };
}

function page(c, title, description, body, status = 200) {
  const canonical = new URL(new URL(c.req.url).pathname, c.env.SITE_ORIGIN ?? c.req.url).href;
  return c.html(layout({title, description, canonical, body}), status);
}

app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options','nosniff');
  c.header('Referrer-Policy','strict-origin-when-cross-origin');
  c.header('Content-Security-Policy',"default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  if (c.env.NO_INDEX === 'true') c.header('X-Robots-Tag','noindex');
});
app.get('/style.css', c => c.text(css, 200, {'Content-Type':'text/css; charset=UTF-8', 'Cache-Control':'public, max-age=3600'}));
const searchScript = `const loading = document.querySelector('#search-loading');
if (loading) {
  document.querySelector('.search-form').addEventListener('submit', () => { loading.textContent = "Loading search results…"; });
  window.addEventListener('pageshow', () => { loading.textContent = ""; });
}`;
app.get('/search.js', c => c.text(searchScript,200,{'Content-Type':'text/javascript; charset=UTF-8','Cache-Control':'public, max-age=3600'}));
app.get('/healthz', c => withDb(c,'read',async db => c.json(
  {database:'ok',...await freshness(db)},200,{'Cache-Control':'no-store'})));
app.get('/', async c => {
  const filters = options(c.req.query());
  const result = await withDb(c, 'read', async db => ({...await editions(db,filters),...await freshness(db)}));
  return page(c,'College Hackathon Finder','Find U.S. college hackathons and check application deadlines.',directory({filters,...result}));
});
app.get('/events/:id', async c => {
  const id = c.req.param('id');
  const row = id.length <= 100 && edId.test(id) && await withDb(c,'read', db => edition(db,id));
  if (!row) return c.notFound();
  return page(c, row.name, `${row.campus} · ${row.city ?? row.state} · dates, eligibility and application information.`, details(row));
});
app.get('/coverage', async c => {
  const { rows } = await withDb(c, 'read', db => db.query('SELECT * FROM catalog.coverage WHERE dataset_year=(SELECT max(dataset_year) FROM catalog.coverage) ORDER BY state,institution_type'));
  return page(c,'Coverage and methodology','How events are verified and how much of the U.S. campus baseline has been checked.',coverage(rows));
});
app.get('/sitemap.xml', async c => {
  const origin = new URL(c.env.SITE_ORIGIN ?? c.req.url).origin;
  const { rows } = await withDb(c,'read', db => db.query('SELECT id FROM catalog.editions ORDER BY id'));
  const urls = ['/', '/coverage', ...rows.map(row => `/events/${row.id}`)];
  return c.text(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(path => `<url><loc>${escapeXml(origin+path)}</loc></url>`).join('')}</urlset>`,200,{'Content-Type':'application/xml'});
});
app.get('/robots.txt', c => c.text(c.env.NO_INDEX === 'true' ? 'User-agent: *\nDisallow: /\n' :
  `User-agent: *\nSitemap: ${new URL('/sitemap.xml',c.env.SITE_ORIGIN ?? c.req.url).href}\n`));

function signature(secret, value) {
  return createHmac('sha256',secret).update(value).digest('hex');
}
function token(c) {
  const value = `${Date.now()}.${randomBytes(12).toString('hex')}`;
  return `${value}.${signature(c.env.FORM_SECRET,value + c.req.path)}`;
}
function tokenValid(c, candidate) {
  if (!/^\d{13}\.[\da-f]{24}\.[\da-f]{64}$/.test(candidate)) return false;
  const [issued, nonce, actual] = candidate.split('.');
  const elapsed = Date.now() - Number(issued);
  return elapsed >= 0 && elapsed < 3600000 && timingSafeEqual(
    Buffer.from(actual), Buffer.from(signature(c.env.FORM_SECRET,`${issued}.${nonce}${c.req.path}`)));
}

async function sendReport(c, kind, editing, submitted) {
  const id = editing ? c.req.param('id') : null;
  const row = !editing ? null : id.length <= 100 && edId.test(id) && await withDb(c,'read', db => edition(db,id));
  if (editing && !row) return c.notFound();
  const heading = editing ? 'Report a correction' : 'Submit an event';
  if (!c.env.FORM_SECRET || c.env.FORM_SECRET.length < 32) {
    return page(c,heading,'Report intake is unavailable.',message('Reports are temporarily unavailable','Please try again later.'),503);
  }
  const form = (extra = {}, status = 200) => {
    c.header('Cache-Control','no-store');
    return page(c,heading,'Send evidence for review by the directory maintainers.',report({kind,edition:row,token:token(c),...extra}),status);
  };
  if (!submitted) return form();
  const origin = c.req.header('origin');
  if (origin !== new URL(c.env.SITE_ORIGIN ?? c.req.url).origin) {
    return form({error:'Open the form from this website and try again.'},403);
  }
  if (c.env.REPORT_RATE) {
    const key = c.req.header('cf-connecting-ip') ?? 'unknown';
    const { success } = await c.env.REPORT_RATE.limit({key});
    if (!success) return form({error:'Too many submissions. Try again in a minute.'},429);
  }
  if (!c.req.header('content-type')?.startsWith('application/x-www-form-urlencoded')) {
    return form({error:'Submit the form from this page.'},415);
  }
  const data = await c.req.parseBody();
  if (data.website) return form({success:true},202);
  if (typeof data.token !== 'string' || !tokenValid(c,data.token)) {
    return form({error:'The form expired. Please submit it again.'},400);
  }
  const submission = reportModel.safeParse(editing
    ? {kind,edition:id,field:data.field,proposed:data.proposed,source_url:data.source_url}
    : {kind,name:data.name,campus:data.campus,source_url:data.source_url});
  if (!submission.success) return form({error:'Check the required fields and enter a public HTTPS source URL.'},400);
  submission.data.source_url = normalizeSource(submission.data.source_url);
  const identity = Object.entries(submission.data).map(([key,value]) => [key,key==='source_url' ? value : value.toLowerCase()]);
  const fingerprint = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  await withDb(c,'intake', db => db.query(`INSERT INTO intake.reports (fingerprint,kind,payload)
    VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,[fingerprint,kind,JSON.stringify(submission.data)]));
  return form({success:true},202);
}
for (const [path,kind,editing] of [['/submit','event',false],['/events/:id/correction','correction',true]]) {
  app.get(path,c => sendReport(c,kind,editing,false));
  app.post(path, bodyLimit({maxSize:8192}), c => sendReport(c,kind,editing,true));
}
app.notFound(c => page(c,'Page unavailable','Page unavailable',message('Page unavailable','This address does not match a listing or directory page.'),404));
app.onError((error,c) => {
  console.error(JSON.stringify({event:'request_error',type:error.name,code:error.code ?? null}));
  if (c.req.path === '/healthz') return c.json({database:'unavailable'},503);
  return page(c,'Temporarily unavailable','Please try again shortly.',html`${message('Temporarily unavailable','Please try again shortly.')}`,503);
});
export default app;
