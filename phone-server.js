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
//   token       optional: every request must carry ?t=<token> once (it is
//               then kept in a cookie); the stand-in for pairing
//   gzip        optional, default true: compress game files on the wire
//   files       { "<path in the game dir>": "<absolute path on disk>" }
//   highlights  [{ id, clip, title, player, start, killsAt, kills }]
//   marksFile   where marks are appended, one JSON object per line
//
// No dependencies, no build step, like the rest of this repo.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const cfgPath = process.argv[2];
if (!cfgPath) {
  console.error('Usage: node phone-server.js <config.json>');
  process.exit(2);
}
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const viewerRoot = path.resolve(__dirname);
const host = cfg.host || '127.0.0.1';
const port = cfg.port || 8080;
const useGzip = cfg.gzip !== false;
const files = cfg.files || {};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.css': 'text/css',
};

// Compressed copies, made once per file on first request.
const gzCache = new Map();

function log(line) {
  console.log(`${new Date().toISOString()} ${line}`);
}

function cookieToken(req) {
  const m = /(?:^|;\s*)t=([^;]+)/.exec(req.headers.cookie || '');
  return m ? decodeURIComponent(m[1]) : null;
}

/** True when the request may go on; answers 403 itself when not. */
function authorised(req, res, url) {
  if (!cfg.token) return true;
  const given = url.searchParams.get('t');
  if (given === cfg.token) {
    res.setHeader('Set-Cookie', `t=${encodeURIComponent(cfg.token)}; Path=/; SameSite=Strict; HttpOnly`);
    return true;
  }
  if (cookieToken(req) === cfg.token) return true;
  res.writeHead(403, { 'Content-Type': 'text/plain' });
  res.end('Not paired: open the link with its code.');
  return false;
}

const COMMON = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'Cache-Control': 'no-store',
};

function sendFile(req, res, filePath, type, compress) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, COMMON);
      res.end('Not found');
      return;
    }
    const wantsGzip = compress && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    if (!wantsGzip) {
      res.writeHead(200, { ...COMMON, 'Content-Type': type, 'Content-Length': st.size });
      fs.createReadStream(filePath).pipe(res);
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
  });
}

function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > limit) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const VERDICTS = new Set(['yes', 'maybe', 'no']);

async function handleMark(req, res) {
  try {
    const mark = JSON.parse(await readBody(req));
    const hl = (cfg.highlights || []).find((h) => h.id === mark.id);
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
    res.writeHead(200, { ...COMMON, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  } catch (e) {
    res.writeHead(400, { ...COMMON, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: String(e.message || e) }));
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!authorised(req, res, url)) return;
  const p = decodeURIComponent(url.pathname);

  if (p === '/' || p === '/phone') return sendFile(req, res, path.join(viewerRoot, 'phone.html'), MIME['.html'], false);
  if (p === '/manifest.json') {
    res.writeHead(200, { ...COMMON, 'Content-Type': MIME['.json'] });
    return res.end(JSON.stringify(Object.keys(files)));
  }
  if (p === '/api/highlights') {
    res.writeHead(200, { ...COMMON, 'Content-Type': MIME['.json'] });
    const list = (cfg.highlights || []).map(({ demo, ...rest }) => ({ ...rest, demoName: path.basename(demo) }));
    return res.end(JSON.stringify(list));
  }
  if (p === '/api/mark' && req.method === 'POST') return handleMark(req, res);
  if (p.startsWith('/game/')) {
    const rel = p.slice('/game/'.length);
    // Only names in the config are served: no path from the request ever
    // reaches the disk.
    const abs = Object.prototype.hasOwnProperty.call(files, rel) ? files[rel] : null;
    if (!abs) {
      res.writeHead(404, COMMON);
      return res.end('Not found');
    }
    return sendFile(req, res, abs, 'application/octet-stream', useGzip);
  }
  // Nothing else in the repo is served: the phone page is self-contained.
  res.writeHead(404, COMMON);
  return res.end('Not found');
});

server.listen(port, host, () => {
  log(`phone review server on http://${host}:${port}/ (${Object.keys(files).length} game files, gzip ${useGzip})`);
});
