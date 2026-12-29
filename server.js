// Static files + a tiny relay between the game screen and the host's phone.
// A room is a random 12-letter code. Two documents per room: state (screen -> phone) and cmd (phone -> screen).
// Everything lives in memory and is dropped 6 hours after the last write, so run ONE instance.
import http from 'node:http';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { gzipSync } from 'node:zlib';

const ROOT = new URL('./public/', import.meta.url).pathname;
const TTL = 6 * 3600e3, MAX_DOCS = 20000, MAX_BODY = 64 * 1024, MAX_STREAMS = 5000, IP_STREAMS = 60, IP_WRITES = 900; // writes per minute
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };

const files = new Map();
const load = (dir, base = '/') => {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) { load(p, base + n + '/'); continue; }
    const body = readFileSync(p), type = TYPES[extname(n)] || 'application/octet-stream';
    files.set(base + n, { body, type, gz: /text|manifest|svg/.test(type) ? gzipSync(body) : null });
  }
};
load(ROOT);
// link previews need an absolute image address
const SITE = process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL || '';
const html = Buffer.from(files.get('/index.html').body.toString().replace('content="/og.png"', `content="${SITE}/og.png"`));
files.set('/', { ...files.get('/index.html'), body: html, gz: gzipSync(html) });

const docs = new Map();      // key -> {v, t}
const subs = new Map();      // key -> Set<res>
const streams = new Map();   // ip -> open streams
const writes = new Map();    // ip -> writes this minute
let open = 0;
const sweep = setInterval(() => { writes.clear(); const old = Date.now() - TTL; for (const [k, d] of docs) if (d.t < old) docs.delete(k); }, 60e3);
const beat = setInterval(() => { for (const s of subs.values()) for (const r of s) r.write(':\n\n'); }, 20e3);
sweep.unref(); beat.unref();

const HEAD = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
};
const end = (res, code, body = '', h = {}) => { res.writeHead(code, { ...HEAD, 'cache-control': 'no-store', ...h }); res.end(body); };
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();

export const server = http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (path === '/healthz') return end(res, 200, 'ok');
  const m = path.match(/^\/api\/(state|cmd)\/([a-z]{12})(\/live)?$/);
  if (m) {
    const key = m[1] + '/' + m[2], ip = ipOf(req);
    if (m[3] && req.method === 'GET') {
      const n = streams.get(ip) || 0;
      if (open >= MAX_STREAMS || n >= IP_STREAMS) return end(res, 429);
      open++; streams.set(ip, n + 1);
      res.writeHead(200, { ...HEAD, 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      res.write('retry: 1500\n\n');
      if (docs.has(key)) res.write('data: ' + docs.get(key).v + '\n\n');
      if (!subs.has(key)) subs.set(key, new Set());
      subs.get(key).add(res);
      res.on('close', () => {
        open--; const s = subs.get(key); s?.delete(res); if (!s?.size) subs.delete(key);
        const k = streams.get(ip) - 1; k > 0 ? streams.set(ip, k) : streams.delete(ip);
      });
      return;
    }
    if (req.method === 'GET') return docs.has(key) ? end(res, 200, docs.get(key).v, { 'content-type': 'application/json' }) : end(res, 404);
    if (req.method === 'PUT') {
      const w = (writes.get(ip) || 0) + 1; writes.set(ip, w);
      if (w > IP_WRITES) return end(res, 429);
      if (!docs.has(key) && docs.size >= MAX_DOCS) return end(res, 503);
      const parts = []; let size = 0, dead = false;
      req.on('data', c => { if (dead) return; size += c.length; if (size > MAX_BODY) { dead = true; end(res, 413, '', { connection: 'close' }); } else parts.push(c); });
      req.on('end', () => {
        if (dead) return;
        let v; try { v = JSON.stringify(JSON.parse(Buffer.concat(parts).toString())); } catch { return end(res, 400); }
        docs.set(key, { v, t: Date.now() });
        for (const r of subs.get(key) || []) r.write('data: ' + v + '\n\n');
        end(res, 204);
      });
      return;
    }
    return end(res, 405);
  }
  if (path === '/api/bad' && req.method === 'POST') { // a host marked a question as wrong: one log line, nothing about the person
    const ip = ipOf(req), w = (writes.get(ip) || 0) + 20; writes.set(ip, w);
    if (w > IP_WRITES) return end(res, 429);
    let b = '';
    req.on('data', c => { if (b.length < 2000) b += c; });
    req.on('end', () => {
      try { const o = JSON.parse(b), s = x => String(x ?? '').slice(0, 200); console.log('BAD_QUESTION ' + JSON.stringify({ c: s(o.c), q: s(o.q), a: s(o.a) })); end(res, 204); } catch { end(res, 400); }
    });
    return;
  }
  const f = files.get(path);
  if (!f) return end(res, 404, 'الصفحة مش موجودة', { 'content-type': 'text/plain; charset=utf-8' });
  if (req.method !== 'GET' && req.method !== 'HEAD') return end(res, 405);
  const gz = f.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, { ...HEAD, 'content-type': f.type, vary: 'accept-encoding', 'cache-control': /^\/[fp]\//.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache', ...(gz && { 'content-encoding': 'gzip' }) });
  res.end(req.method === 'HEAD' ? '' : gz ? f.gz : f.body);
});

if (process.argv[1] === new URL(import.meta.url).pathname) server.listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('listening'));
process.on('SIGTERM', () => process.exit(0));
