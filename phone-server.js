// Phone review spike server (dod-studio #2098). Serves phone.html and the
// viewer's own files, plus the game files one highlight needs, each read in
// place from the owner's install (nothing is copied or uploaded), and
// records Keep / Maybe / Skip marks to a local file.
//
// Usage: node phone-server.js <config.json>
//
// config.json (written per test, outside the repo: it names local paths):
//   host        address to bind; 127.0.0.1 unless a real phone must reach it
//   port
//   token       the pairing code: every request must carry ?t=<token> once
//               (it is then kept in a cookie). Optional on 127.0.0.1;
//               required, 8 characters or more, for any other address
//   gzip        optional, default true: compress game files on the wire
//   files       { "<path in the game dir>": "<absolute path on disk>" }
//   highlights  [{ id, clip, title, player, start, killsAt, kills, demo }]
//   marksFile   where marks are appended, one JSON object per line
//
// Limits of the pairing, fine for a few minutes on a home network and not
// for a shipped feature (dod-studio docs/phone_review.md, build step 3):
// this is plain http, so the code travels in clear and anyone capturing the
// home Wi-Fi can read it from the first URL or any cookie. Guessing is slowed
// to 20 wrong codes per address, then a minute's refusal; the limit is per
// address, not per device, so 20 wrong codes from one device (or a web page
// open on the phone loading ?t=x links) lock out every device behind that
// address, the paired phone included. Start the server, test, stop it.
//
// No dependencies, no build step, like the rest of this repo.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.css': 'text/css',
};

const COMMON = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'Cache-Control': 'no-store',
};

const VERDICTS = new Set(['yes', 'maybe', 'no']);
const MIN_TOKEN = 8;
const MAX_FAILS = 20;
const LOCKOUT_MS = 60 * 1000;
const BODY_LIMIT = 16 * 1024;

function log(line) {
  console.log(`${new Date().toISOString()} ${line}`);
}

function isLoopback(host) {
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}

/** Why this config must not start, or null when it may. */
function checkConfig(cfg) {
  if (cfg.token !== undefined && cfg.token !== null && typeof cfg.token !== 'string') {
    return 'token must be a string (put it in quotes)';
  }
  const host = cfg.host || '127.0.0.1';
  // The Host check below can only name one address: a wildcard bind would
  // answer every phone "Wrong host".
  if (host === '0.0.0.0' || host === '::') return 'name the one address to serve on, not a wildcard';
  if (!isLoopback(host) && (!cfg.token || cfg.token.length < MIN_TOKEN)) {
    return `host ${host} reaches the network: set a token of ${MIN_TOKEN} characters or more`;
  }
  return null;
}

/** Equal-time comparison of two strings, whatever their lengths. */
function sameSecret(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function rawCookieToken(req) {
  const m = /(?:^|;\s*)t=([^;]*)/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}

function createServer(cfg) {
  const viewerRoot = path.resolve(__dirname);
  const host = cfg.host || '127.0.0.1';
  const useGzip = cfg.gzip !== false;
  const files = cfg.files || {};
  const highlights = cfg.highlights || [];
  // Compressed copies, made once per file on first request. gzipSync blocks
  // the loop for the first request of a large WAD (about a second for 28 MB):
  // fine for one phone, not for a shipped server.
  const gzCache = new Map();
  // Wrong codes per remote address: { fails, until }.
  const fails = new Map();

  function send(res, code, body, headers = {}) {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(code, { ...COMMON, 'Content-Type': 'text/plain', ...headers });
    res.end(body);
  }

  /** True when the request may go on; answers it itself when not. */
  function authorised(req, res, url) {
    if (!cfg.token) return true;
    const addr = req.socket.remoteAddress || '';
    const now = Date.now();
    const f = fails.get(addr);
    if (f && f.until > now) {
      send(res, 429, 'Too many wrong codes: wait a minute.');
      return false;
    }
    const given = url.searchParams.get('t');
    const cookie = rawCookieToken(req);
    if (given !== null && sameSecret(given, cfg.token)) {
      fails.delete(addr);
      res.setHeader('Set-Cookie', `t=${encodeURIComponent(cfg.token)}; Path=/; SameSite=Strict; HttpOnly`);
      return true;
    }
    // A valid cookie is a valid pairing, whatever code the link carries: a
    // paired phone opening a mistyped link is let in, and nothing is counted.
    if (cookie !== null && sameSecret(cookie, encodeURIComponent(cfg.token))) return true;
    // Only a code that was tried counts towards the limit; a request with
    // neither code nor cookie is refused without counting.
    if (given !== null || cookie !== null) {
      const n = (f ? f.fails : 0) + 1;
      fails.set(addr, n >= MAX_FAILS ? { fails: 0, until: now + LOCKOUT_MS } : { fails: n, until: 0 });
    }
    send(res, 403, 'Not paired: open the link with its code.');
    return false;
  }

  /** The Host header names this server, so a rebound DNS name can't read it. */
  function hostAllowed(req, port) {
    const h = String(req.headers.host || '').toLowerCase();
    const named = host.includes(':') ? `[${host}]` : host; // IPv6 comes bracketed
    return [`${named}:${port}`, `localhost:${port}`, `127.0.0.1:${port}`].includes(h);
  }

  function sendFile(req, res, filePath, type, compress) {
    fs.stat(filePath, (err, st) => {
      try {
        if (err || !st.isFile()) return send(res, 404, 'Not found');
        const wantsGzip = compress && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
        if (!wantsGzip) {
          res.writeHead(200, { ...COMMON, 'Content-Type': type, 'Content-Length': st.size });
          fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
          return;
        }
        const key = `${filePath}|${st.size}|${st.mtimeMs}`;
        let gz = gzCache.get(key);
        if (!gz) {
          gz = zlib.gzipSync(fs.readFileSync(filePath), { level: 6 });
          gzCache.set(key, gz);
        }
        res.writeHead(200, {
          ...COMMON,
          'Content-Type': type,
          'Content-Encoding': 'gzip',
          'Content-Length': gz.length,
          // The page reads this to show real progress (Content-Length is the
          // compressed size).
          'X-Original-Length': st.size,
        });
        res.end(gz);
      } catch (e) {
        send(res, 500, 'Could not read the file');
      }
    });
  }

  /** Answers 413, then cuts the upload once the answer is out. */
  function tooLarge(req, res) {
    req.pause();
    res.on('finish', () => req.socket.destroy());
    send(res, 413, 'Too large', { Connection: 'close' });
  }

  /** The body, or null after answering a too-large one (the upload is cut). */
  function readBody(req, res) {
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers['content-length']);
      if (declared > BODY_LIMIT) {
        tooLarge(req, res);
        return resolve(null);
      }
      let body = '';
      let done = false;
      req.on('data', (c) => {
        if (done) return;
        body += c;
        if (body.length > BODY_LIMIT) {
          done = true;
          tooLarge(req, res);
          resolve(null);
        }
      });
      req.on('end', () => { if (!done) { done = true; resolve(body); } });
      req.on('error', (e) => { if (!done) { done = true; reject(e); } });
    });
  }

  async function handleMark(req, res) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      return send(res, 415, 'Marks are sent as application/json');
    }
    try {
      const raw = await readBody(req, res);
      if (raw === null) return;
      const mark = JSON.parse(raw);
      const hl = highlights.find((h) => h.id === mark.id);
      if (!hl || !VERDICTS.has(mark.verdict)) throw new Error('unknown highlight or verdict');
      // The same fields as the game's REVIEW answer line (dod-studio
      // native/src/review_queue.rs, ReviewEvent::Answer), so Studio can take
      // it the way it takes an in-game Y/M/N.
      const line = {
        kind: 'answer',
        demo: hl.demo,
        key: hl.id,
        verdict: mark.verdict,
        from: 1,
        to: hl.kills,
        note: String(mark.note || '').slice(0, 200),
        at: new Date().toISOString(),
        from_device: String(req.headers['user-agent'] || '').slice(0, 120),
      };
      fs.appendFileSync(cfg.marksFile, JSON.stringify(line) + '\n');
      log(`mark ${hl.id} ${mark.verdict}`);
      send(res, 200, JSON.stringify({ ok: true }), { 'Content-Type': 'application/json' });
    } catch (e) {
      send(res, 400, JSON.stringify({ ok: false, error: String(e.message || e) }), { 'Content-Type': 'application/json' });
    }
  }

  async function handle(req, res) {
    if (!hostAllowed(req, server.address().port)) return send(res, 403, 'Wrong host');
    if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, 'Method not allowed', { Allow: 'GET, POST' });
    const url = new URL(req.url, 'http://x');
    if (!authorised(req, res, url)) return;
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'Bad path'); }

    if (p === '/api/mark') {
      if (req.method !== 'POST') return send(res, 405, 'Method not allowed', { Allow: 'POST' });
      return handleMark(req, res);
    }
    if (req.method !== 'GET') return send(res, 405, 'Method not allowed', { Allow: 'GET' });
    if (p === '/' || p === '/phone') return sendFile(req, res, path.join(viewerRoot, 'phone.html'), MIME['.html'], false);
    if (p === '/manifest.json') {
      return send(res, 200, JSON.stringify(Object.keys(files)), { 'Content-Type': MIME['.json'] });
    }
    if (p === '/api/highlights') {
      const list = highlights.map(({ demo, ...rest }) => ({ ...rest, demoName: typeof demo === 'string' ? path.basename(demo) : '' }));
      return send(res, 200, JSON.stringify(list), { 'Content-Type': MIME['.json'] });
    }
    if (p.startsWith('/game/')) {
      const rel = p.slice('/game/'.length);
      // Only names in the config are served: no path from the request ever
      // reaches the disk.
      const abs = Object.prototype.hasOwnProperty.call(files, rel) ? files[rel] : null;
      if (typeof abs !== 'string') return send(res, 404, 'Not found');
      return sendFile(req, res, abs, 'application/octet-stream', useGzip);
    }
    // Nothing else in the repo is served: the phone page is self-contained.
    return send(res, 404, 'Not found');
  }

  const server = http.createServer(async (req, res) => {
    // Any device on the network can send anything: a request that throws is
    // answered 400 and the server carries on.
    try {
      await handle(req, res);
    } catch {
      send(res, 400, 'Bad request');
    }
  });
  return server;
}

if (require.main === module) {
  const cfgPath = process.argv[2];
  if (!cfgPath) {
    console.error('Usage: node phone-server.js <config.json>');
    process.exit(2);
  }
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const problem = checkConfig(cfg);
  if (problem) {
    console.error(`Not starting: ${problem}.`);
    process.exit(2);
  }
  const host = cfg.host || '127.0.0.1';
  const port = cfg.port || 8080;
  const server = createServer(cfg);
  server.listen(port, host, () => {
    log(`phone review server on http://${host}:${port}/ (${Object.keys(cfg.files || {}).length} game files, gzip ${cfg.gzip !== false}, pairing ${cfg.token ? 'on' : 'off'})`);
  });
}

module.exports = { createServer, checkConfig, sameSecret };
