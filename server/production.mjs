/**
 * Production server: one origin serves the built playground (dist/) and the same Twelve Data
 * adapter that `npm run dev` mounts into Vite (REST proxy + SSE stream bridged from one upstream
 * WebSocket). The API key stays in the server environment (TWELVE_DATA_API_KEY) and never reaches
 * the browser.
 *
 * Plain Node ESM, no extra dependencies. Node >= 22.18 strips the types of the imported adapter:
 *   npm run build && TWELVE_DATA_API_KEY=… PORT=8080 npm start
 *
 * TLS is terminated by the hosting platform (Render / Fly / any reverse proxy) in front of it.
 */
import { createServer } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { twelveDataAdapter } from './twelveDataAdapter.ts';

const DIST = resolve(fileURLToPath(new URL('../dist/', import.meta.url)));
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const SSE_KEEPALIVE_MS = 20_000;

/** @type {Record<string, string>} */
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

if (!existsSync(join(DIST, 'index.html'))) {
  console.error(`[tide] ${DIST}/index.html not found — run "npm run build" first`);
  process.exit(1);
}
if (!process.env.TWELVE_DATA_API_KEY) {
  console.warn('[tide] TWELVE_DATA_API_KEY is not set: /api/td/* will answer 503 and the page will explain how to add a key');
}

// Mount the adapter exactly as Vite does, but on a minimal middleware stack.
let apiMiddleware = null;
const plugin = twelveDataAdapter(() => process.env.TWELVE_DATA_API_KEY);
plugin.configureServer({ middlewares: { use: (fn) => (apiMiddleware = fn) } });
if (!apiMiddleware) throw new Error('Twelve Data adapter did not register its middleware');

function securityHeaders(res) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  res.setHeader('x-frame-options', 'SAMEORIGIN');
}

function serveStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }).end();
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (pathname.endsWith('/')) pathname += 'index.html';
  const file = resolve(DIST, '.' + normalize(pathname));
  if (file !== DIST && !file.startsWith(DIST + sep)) {
    res.writeHead(403).end();
    return;
  }
  let target = file;
  if (!existsSync(target) || !statSync(target).isFile()) {
    // extension-less pretty URLs: /harness → harness.html
    if (!extname(target) && existsSync(target + '.html')) target += '.html';
    else {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
  }
  const immutable = target.includes(`${sep}assets${sep}`);
  res.writeHead(200, {
    'content-type': TYPES[extname(target)] ?? 'application/octet-stream',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(target).pipe(res);
}

const server = createServer((req, res) => {
  securityHeaders(res);
  const path = (req.url ?? '/').split('?')[0];
  if (path === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, twelveData: Boolean(process.env.TWELVE_DATA_API_KEY) }));
    return;
  }
  if (path === '/api/td/stream') {
    // Keep SSE alive behind proxies/load balancers that drop idle connections, and disable buffering.
    res.setHeader('x-accel-buffering', 'no');
    const ping = setInterval(() => {
      if (res.headersSent && !res.writableEnded) res.write(': ping\n\n');
    }, SSE_KEEPALIVE_MS);
    req.on('close', () => clearInterval(ping));
  }
  try {
    apiMiddleware(req, res, () => serveStatic(req, res));
  } catch {
    if (!res.headersSent) res.writeHead(500).end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[tide] serving ${DIST} on http://${HOST}:${PORT}`);
});

const shutdown = () => server.close(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
