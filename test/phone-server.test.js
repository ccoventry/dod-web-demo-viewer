// node --test test/  (no dependencies)
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createServer, checkConfig } = require('../phone-server.js');

const TOKEN = 'abcd1234';
const SERVER = path.join(__dirname, '..', 'phone-server.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'phone-server-test-'));
}

async function start(extra = {}) {
  const dir = tempDir();
  const game = path.join(dir, 'game.bin');
  fs.writeFileSync(game, 'game file');
  const cfg = {
    host: '127.0.0.1',
    token: TOKEN,
    files: { 'maps/a.bsp': game },
    highlights: [{ id: 'h1', clip: 'x', title: 't', player: 'p', start: '0:00', killsAt: [], kills: 3, demo: path.join(dir, 'a.dem') }],
    marksFile: path.join(dir, 'marks.jsonl'),
    ...extra,
  };
  const server = createServer(cfg);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port, cfg, dir };
}

/** Sends raw bytes and returns the status code ('closed' when none came). */
function raw(port, text) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(text));
    let got = '';
    s.on('data', (d) => { got += d; });
    s.on('error', () => {});
    s.on('close', () => {
      const m = /^HTTP\/1\.1 (\d{3})/.exec(got);
      resolve({ status: m ? Number(m[1]) : 'closed', text: got });
    });
    s.setTimeout(3000, () => s.destroy());
  });
}

function get(port, target, headers = {}) {
  const h = { Host: `127.0.0.1:${port}`, Connection: 'close', ...headers };
  const lines = Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n');
  return raw(port, `GET ${target} HTTP/1.1\r\n${lines}\r\n\r\n`);
}

function post(port, target, body, headers = {}) {
  const h = { Host: `127.0.0.1:${port}`, Connection: 'close', Cookie: `t=${TOKEN}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers };
  const lines = Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n');
  return raw(port, `POST ${target} HTTP/1.1\r\n${lines}\r\n\r\n${body}`);
}

test('malformed requests are refused and the server keeps answering', async () => {
  const { server, port } = await start();
  try {
    assert.strictEqual((await get(port, '//')).status, 400);
    assert.strictEqual((await get(port, '/manifest.json', { Cookie: 't=%' })).status, 403);
    assert.strictEqual((await get(port, '/%', { Cookie: `t=${TOKEN}` })).status, 400);
    assert.strictEqual((await get(port, '/game/..%5c..%5cphone-server.js', { Cookie: `t=${TOKEN}` })).status, 404);
    assert.strictEqual((await get(port, '/manifest.json', { Cookie: `t=${TOKEN}` })).status, 200);
  } finally { server.close(); }
});

test('a highlight without a demo path does not crash the list', async () => {
  const { server, port } = await start({ highlights: [{ id: 'h1', clip: 'x' }] });
  try {
    const r = await get(port, '/api/highlights', { Cookie: `t=${TOKEN}` });
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /"demoName":""/);
  } finally { server.close(); }
});

test('pairing: no code and a wrong code are refused, the right one sets the cookie', async () => {
  const { server, port } = await start();
  try {
    const none = await get(port, '/manifest.json');
    assert.strictEqual(none.status, 403);
    assert.match(none.text, /Cross-Origin-Opener-Policy: same-origin/i);
    assert.strictEqual((await get(port, '/manifest.json?t=wrongcode')).status, 403);
    const right = await get(port, `/manifest.json?t=${TOKEN}`);
    assert.strictEqual(right.status, 200);
    assert.match(right.text, /Set-Cookie: t=abcd1234; Path=\/; SameSite=Strict; HttpOnly/i);
    assert.strictEqual((await get(port, '/manifest.json', { Cookie: `t=${TOKEN}` })).status, 200);
    const cross = await get(port, '/manifest.json', { Cookie: `t=${TOKEN}`, Origin: 'http://evil.test' });
    assert.doesNotMatch(cross.text, /Access-Control-Allow-Origin/i);
  } finally { server.close(); }
});

test('after 20 wrong codes even the right one is refused for a minute', async () => {
  const { server, port } = await start();
  try {
    for (let i = 0; i < 20; i++) assert.strictEqual((await get(port, `/?t=wrong${i}`)).status, 403);
    assert.strictEqual((await get(port, '/?t=wrong21')).status, 429);
    assert.strictEqual((await get(port, `/?t=${TOKEN}`)).status, 429);
  } finally { server.close(); }
});

test('a request for another host name is refused', async () => {
  const { server, port } = await start();
  try {
    assert.strictEqual((await get(port, `/?t=${TOKEN}`, { Host: 'evil.test' })).status, 403);
    assert.strictEqual((await get(port, `/manifest.json?t=${TOKEN}`, { Host: `localhost:${port}` })).status, 200);
  } finally { server.close(); }
});

test('a valid cookie is let in beside a wrong code, and the wrong code is not counted', async () => {
  const { server, port } = await start();
  try {
    for (let i = 0; i < 25; i++) {
      assert.strictEqual((await get(port, '/manifest.json?t=wrongcode', { Cookie: `t=${TOKEN}` })).status, 200);
    }
    assert.strictEqual((await get(port, `/manifest.json?t=${TOKEN}`)).status, 200);
  } finally { server.close(); }
});

test('marks: JSON only, size-limited, and only GET and POST are answered', async () => {
  const { server, port, cfg } = await start();
  try {
    const ok = await post(port, '/api/mark', JSON.stringify({ id: 'h1', verdict: 'yes' }));
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(fs.readFileSync(cfg.marksFile, 'utf8').trim().split('\n').length, 1);
    const plain = await post(port, '/api/mark', JSON.stringify({ id: 'h1', verdict: 'yes' }), { 'Content-Type': 'text/plain' });
    assert.strictEqual(plain.status, 415);
    // A 1 MB body is answered from its declared length, before it is read.
    const big = await post(port, '/api/mark', '', { 'Content-Length': 1024 * 1024 });
    assert.strictEqual(big.status, 413);
    // A chunked body (no Content-Length) that streams past the limit is
    // answered and the upload cut while it is still open.
    const chunk = 'x'.repeat(20 * 1024);
    const streaming = await raw(port, `POST /api/mark HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: t=${TOKEN}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${chunk.length.toString(16)}\r\n${chunk}\r\n`);
    assert.strictEqual(streaming.status, 413);
    assert.strictEqual(fs.readFileSync(cfg.marksFile, 'utf8').trim().split('\n').length, 1);
    const put = await raw(port, `PUT / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: t=${TOKEN}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    assert.strictEqual(put.status, 405);
    assert.strictEqual((await get(port, '/manifest.json', { Cookie: `t=${TOKEN}` })).status, 200);
  } finally { server.close(); }
});

test('a network address needs a code of 8 characters or more', () => {
  assert.strictEqual(checkConfig({ host: '127.0.0.1' }), null);
  assert.strictEqual(checkConfig({ host: '192.168.1.10', token: 'abcd1234' }), null);
  assert.match(checkConfig({ host: '192.168.1.10' }), /token of 8 characters/);
  assert.match(checkConfig({ host: '192.168.1.10', token: 'short' }), /token of 8 characters/);
  assert.match(checkConfig({ host: '127.0.0.1', token: 12345678 }), /must be a string/);
  assert.match(checkConfig({ host: '0.0.0.0', token: 'abcd1234' }), /not a wildcard/);
  assert.match(checkConfig({ host: '::', token: 'abcd1234' }), /not a wildcard/);

  const dir = tempDir();
  const cfgPath = path.join(dir, 'cfg.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ host: '192.168.1.10', port: 1, token: '' }));
  const r = spawnSync(process.execPath, [SERVER, cfgPath], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /Not starting: host 192\.168\.1\.10 reaches the network/);
});
