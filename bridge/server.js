'use strict';
// Local bridge between Claude Code hooks and the touch screen.
// Listens on 127.0.0.1 only. No dependencies.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { RelayState } = require('./state');

const WIDGET_DIR = path.join(__dirname, '..', 'widget');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
const MAX_BODY = 2 * 1024 * 1024;

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function normalizeCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function createBridge({ port = 4517, token, holdSeconds = 90, lan = false, state = new RelayState(), log = () => {} } = {}) {
  if (!token) throw new Error('A pairing token is required');
  const pairing = normalizeCode(token);
  const clients = new Set();
  let failures = 0;
  let lockedUntil = 0;

  const isLocalHost = (host) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host || '');

  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return false;
    try {
      const u = new URL(origin);
      return u.protocol === 'http:' && isLocalHost(u.host) && u.host === req.headers.host;
    } catch {
      return false;
    }
  }

  function presentedToken(req, url) {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) return auth.slice(7);
    return req.headers['x-edge-relay-token'] || url.searchParams.get('token') || '';
  }

  /** The page served by this bridge is trusted. Everything else must present the pairing code. */
  function authorized(req, url) {
    if (sameOrigin(req)) return true;
    // A same-origin GET (EventSource, fetch) sends no Origin header; trust the fetch metadata instead.
    if (!req.headers.origin && req.headers['sec-fetch-site'] === 'same-origin') return true;
    const given = normalizeCode(presentedToken(req, url));
    if (!given) return false;
    if (Date.now() < lockedUntil) return false;
    if (safeEqual(given, pairing)) {
      failures = 0;
      return true;
    }
    failures += 1;
    if (failures >= 10) {
      lockedUntil = Date.now() + 60_000;
      failures = 0;
      log('Too many wrong pairing codes. Locked for one minute.');
    }
    return false;
  }

  function cors(req, res) {
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-edge-relay-token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
    }
  }

  function json(res, status, body) {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new Error('too large'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
        } catch (e) {
          reject(e);
        }
      });
      req.on('error', reject);
    });
  }

  // ---- live updates -------------------------------------------------------
  let flushTimer = null;
  function broadcast() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      const frame = `event: state\ndata: ${JSON.stringify(state.snapshot())}\n\n`;
      for (const res of clients) res.write(frame);
    }, 30);
  }
  state.on('change', broadcast);

  const keepAlive = setInterval(() => {
    for (const res of clients) res.write(': ping\n\n');
    state.prune();
  }, 15_000);
  keepAlive.unref();

  function openStream(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 2000\nevent: state\ndata: ${JSON.stringify(state.snapshot())}\n\n`);
    clients.add(res);
    req.on('close', () => {
      clients.delete(res);
      // Nobody is looking at a screen any more, so stop holding questions.
      if (clients.size === 0) state.releaseAll();
    });
  }

  // ---- hooks --------------------------------------------------------------
  async function handleHook(req, res) {
    let evt;
    try {
      evt = await readBody(req);
    } catch {
      return json(res, 400, { error: 'bad json' });
    }
    const machine = req.headers['x-edge-relay-machine'];
    if (typeof machine === 'string' && machine) evt.machine_name = machine.slice(0, 60);
    const wantsHold = evt.hook_event_name === 'PermissionRequest' && clients.size > 0 && holdSeconds > 0;
    const pending = state.apply(evt, { hold: wantsHold });
    if (!pending) return json(res, 200, {});

    const approvalId = pending.approvalId;
    const timer = setTimeout(() => state.decide(approvalId, 'terminal'), holdSeconds * 1000);
    const onClose = () => state.abandon(approvalId);
    res.on('close', onClose);

    const decision = await pending;
    clearTimeout(timer);
    res.off('close', onClose);
    if (res.writableEnded || res.destroyed) return;
    if (decision === 'allow' || decision === 'deny') {
      const out = { behavior: decision };
      if (decision === 'deny') out.message = 'Denied from the Edge Relay touch screen.';
      return json(res, 200, { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: out } });
    }
    return json(res, 200, {}); // no decision: Claude Code asks in the terminal as usual
  }

  // ---- static widget files -----------------------------------------------
  function serveStatic(url, res) {
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    const file = path.normalize(path.join(WIDGET_DIR, rel));
    if (!file.startsWith(WIDGET_DIR + path.sep)) return json(res, 403, { error: 'forbidden' });
    fs.readFile(file, (err, data) => {
      if (err) return json(res, 404, { error: 'not found' });
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(data);
    });
  }

  const server = http.createServer((req, res) => {
    // Refuse requests that reached us under another name (DNS rebinding). With network access on, other
    // machines address us by name or IP, and everything that matters needs the pairing code instead.
    if (!lan && !isLocalHost(req.headers.host)) return json(res, 403, { error: 'forbidden host' });

    const url = new URL(req.url, 'http://localhost');
    cors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    const p = url.pathname;
    if (req.method === 'GET' && p === '/health') return json(res, 200, { ok: true, name: 'edge-relay' });

    const needsAuth = p === '/hooks' || p === '/events' || p.startsWith('/api/');
    if (needsAuth && !authorized(req, url)) return json(res, 401, { error: 'pairing code required' });

    if (req.method === 'POST' && p === '/hooks') return void handleHook(req, res);
    if (req.method === 'GET' && p === '/events') return openStream(req, res);
    if (req.method === 'GET' && p === '/api/state') return json(res, 200, state.snapshot());

    let m = p.match(/^\/api\/approvals\/([\w-]+)$/);
    if (req.method === 'POST' && m) {
      return void readBody(req)
        .then((body) => {
          const decision = body && body.decision;
          if (!['allow', 'deny', 'terminal'].includes(decision)) return json(res, 400, { error: 'bad decision' });
          const ok = state.decide(m[1], decision);
          json(res, ok ? 200 : 404, { ok });
        })
        .catch(() => json(res, 400, { error: 'bad json' }));
    }

    m = p.match(/^\/api\/sessions\/([\w-]+)\/dismiss$/);
    if (req.method === 'POST' && m) return json(res, 200, { ok: state.dismiss(m[1]) });

    if (req.method === 'GET') return serveStatic(url, res);
    return json(res, 404, { error: 'not found' });
  });

  return {
    state,
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => resolve(server.address().port));
      }),
    close: () =>
      new Promise((resolve) => {
        clearInterval(keepAlive);
        state.releaseAll();
        for (const res of clients) res.end();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

module.exports = { createBridge, normalizeCode };
