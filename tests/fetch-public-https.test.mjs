import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { fetchPublicHttpsResponse, fetchPublicHttpsText } from '../scripts/adapters/fetch-text.mjs';

const page = 'https://organizer.example.org/fixture-hacks';

test('public HTTPS fetch validates the input and refuses non-public DNS answers without connecting', async () => {
  const unexpected = () => assert.fail('Unexpected outbound request');
  for (const url of ['http://example.org/', 'https://user@example.org/', 'https://example.org:8443/',
    'https://127.1/', 'https://[::1]/', 'https://localhost/']) {
    await assert.rejects(fetchPublicHttpsText(url, { resolveHost: unexpected, requestHttps: unexpected }), /Invalid public HTTPS request/);
  }
  for (const address of ['127.0.0.1', '10.0.0.1', '100.64.0.1', '169.254.169.254', '172.16.0.1',
    '192.168.10.1', '192.0.2.1', '198.51.100.1', '203.0.113.1', '224.0.1.1', '::ffff:127.0.0.1']) {
    await assert.rejects(fetchPublicHttpsText(page, {
      resolveHost: async () => ({ address }), requestHttps: unexpected,
    }), /did not resolve to a public IPv4 address/);
  }
});

function transport(t, statusCode, chunks = []) {
  const resolveHost = t.mock.fn(async (hostname, options) => {
    assert.equal(hostname, 'organizer.example.org');
    assert.deepEqual(options, { family: 4 });
    return { address: '93.184.216.34', family: 4 };
  });
  const requestHttps = t.mock.fn((url, options, onResponse) => {
    assert.equal(url.href, page);
    assert.equal(options.servername, url.hostname);
    assert.equal(options.family, 4);
    assert.equal(options.agent, false);
    assert.match(options.headers.accept, /^text\/html/);
    assert.equal(options.headers['X-Subscription-Token'], undefined);
    assert.equal(options.signal.aborted, false);
    options.lookup('ignored.example.org', {}, (error, address, family) => {
      assert.equal(error, null);
      assert.equal(address, '93.184.216.34');
      assert.equal(family, 4);
    });
    options.lookup('ignored.example.org', { all: true }, (error, addresses) => {
      assert.equal(error, null);
      assert.deepEqual(addresses, [{ address: '93.184.216.34', family: 4 }]);
    });
    const request = new EventEmitter();
    const response = new EventEmitter();
    response.statusCode = statusCode;
    response.headers = { location: 'https://elsewhere.example.org/' };
    response.destroy = error => response.emit('error', error);
    request.setTimeout = timeout => assert.equal(timeout, 5000);
    request.destroy = error => request.emit('error', error);
    request.end = () => {
      onResponse(response);
      for (const chunk of chunks) response.emit('data', chunk);
      response.emit('end');
    };
    return request;
  });
  return { resolveHost, requestHttps };
}

test('public HTTPS fetch pins the validated IPv4 and never follows a redirect', async t => {
  const options = transport(t, 302);
  await assert.rejects(fetchPublicHttpsText(page, options), /HTTP 302/);
  assert.equal(options.resolveHost.mock.callCount(), 1);
  assert.equal(options.requestHttps.mock.callCount(), 1);
});

test('pinned HTTPS response probe returns one redirect without following it or reading its body', async t => {
  const resolveHost = t.mock.fn(async hostname => {
    assert.equal(hostname, 'organizer.example.org');
    return { address: '93.184.216.34', family: 4 };
  });
  const requestHttps = t.mock.fn((url, options, onResponse) => {
    assert.equal(url.href, page);
    assert.equal(options.method, 'GET');
    assert.equal(options.family, 4);
    assert.equal(options.agent, false);
    options.lookup('ignored.example.org', {}, (error, address, family) => {
      assert.equal(error, null);
      assert.equal(address, '93.184.216.34');
      assert.equal(family, 4);
    });
    const request = new EventEmitter();
    const response = new EventEmitter();
    response.statusCode = 302;
    response.headers = { location: 'https://organizer.example.org/next' };
    response.destroy = () => {};
    request.setTimeout = timeout => assert.equal(timeout, 3000);
    request.destroy = error => request.emit('error', error);
    request.end = () => onResponse(response);
    return request;
  });
  assert.deepEqual(await fetchPublicHttpsResponse(page, { resolveHost, requestHttps }), {
    statusCode: 302,
    location: 'https://organizer.example.org/next',
  });
  assert.equal(requestHttps.mock.callCount(), 1);
});

test('pinned HTTPS response probe rejects insecure URLs and private DNS answers before connecting', async () => {
  const unexpected = () => assert.fail('Unexpected outbound request');
  await assert.rejects(fetchPublicHttpsResponse('http://organizer.example.org/', {
    resolveHost: unexpected, requestHttps: unexpected,
  }), /Invalid public HTTPS request/);
  await assert.rejects(fetchPublicHttpsResponse(page, {
    resolveHost: async () => ({ address: '127.0.0.1' }), requestHttps: unexpected,
  }), /did not resolve to a public IPv4 address/);
});

test('public HTTPS fetch decodes split UTF-8 bytes and caps the response by raw bytes', async t => {
  const html = Buffer.from('Fixture café');
  assert.equal(await fetchPublicHttpsText(page, transport(t, 200, [html.subarray(0, -1), html.subarray(-1)])), 'Fixture café');
  const oversized = transport(t, 200, [Buffer.alloc(1_000_000), Buffer.alloc(1_000_001)]);
  await assert.rejects(fetchPublicHttpsText(page, oversized), /exceeds size limit/);
});
