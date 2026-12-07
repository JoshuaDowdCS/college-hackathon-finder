import assert from 'node:assert/strict';

const origin = process.env.SITE_ORIGIN;
if (!origin) throw new Error('Set SITE_ORIGIN');
const health = await fetch(new URL('/healthz',origin),{signal:AbortSignal.timeout(15000)});
assert.equal(health.status,200);
assert.equal((await health.json()).database,'ok');
for (const [path, marker] of [['/','Hackathon'],['/coverage','Coverage'],['/submit','Submit an event'],['/sitemap.xml','urlset']]) {
  const response = await fetch(new URL(path,origin),{signal:AbortSignal.timeout(15000)});
  assert.equal(response.status,200);
  assert.ok((await response.text()).includes(marker),`Missing marker on ${path}`);
}
