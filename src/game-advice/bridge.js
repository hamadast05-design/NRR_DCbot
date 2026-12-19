'use strict';

// Bridge API for game-advice: Muse (outside Discord) reads collected
// gameplay messages and submits candidate tips; staff approve/reject in
// Discord. Creating a tip never posts advice publicly — the injected onTip
// callback only posts it to the staff review channel.
//
// IMPORTANT (port clash): the muse-feedback bridge already listens on
// Railway's PORT. A second standalone server here would fight it, so the
// preferred integration is mounting createGameAdviceRouter() on that bridge
// (a few lines in muse-feedback/bridge.js, left as a follow-up wiring step).
// startBridge() below only listens standalone when explicitly enabled with
// its own GAME_ADVICE_BRIDGE_PORT, e.g. for local testing.
//
// Auth/body helpers are copied from muse-feedback/bridge.js; once a shared
// bridge core exists they should be imported from there instead.

const http = require('http');
const crypto = require('crypto');
const { config } = require('./config');
const { validateTipCandidate, normalizeCategory } = require('./tips');

const MAX_BODY_BYTES = 256 * 1024;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 120;

function secretMatches(provided, expected) {
  if (!provided || !expected) return false;
  const providedHash = crypto.createHash('sha256').update(String(provided)).digest();
  const expectedHash = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// Returns an async (req, res) => boolean handler: true if it handled the
// request (path under /game-advice/), false to let the host bridge continue.
function createGameAdviceRouter({ cfg = config, store, onTip = null } = {}) {
  if (!store) throw new Error('createGameAdviceRouter requires a store');
  const hitsByIp = new Map();

  function rateLimited(req) {
    const now = Date.now();
    const ip = req.socket.remoteAddress || 'unknown';
    const hits = (hitsByIp.get(ip) || []).filter((at) => now - at < RATE_LIMIT_WINDOW_MS);
    hits.push(now);
    hitsByIp.set(ip, hits);
    return hits.length > RATE_LIMIT_MAX;
  }

  return async function gameAdviceRouter(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/game-advice/')) return false;
    const route = `${req.method} ${url.pathname}`;

    try {
      if (rateLimited(req)) {
        sendJson(res, 429, { error: 'Rate limit exceeded' });
        return true;
      }
      const auth = String(req.headers.authorization || '');
      const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
      if (!secretMatches(token, cfg.bridgeSecret)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return true;
      }

      if (route === 'GET /game-advice/stats') {
        sendJson(res, 200, { stats: await store.stats() });
        return true;
      }

      if (route === 'GET /game-advice/messages') {
        const messages = await store.listMessages({
          since: url.searchParams.get('since') || null,
          until: url.searchParams.get('until') || null,
          channelId: url.searchParams.get('channel_id') || null,
          limit: url.searchParams.get('limit') || 200,
        });
        sendJson(res, 200, { messages });
        return true;
      }

      if (route === 'GET /game-advice/tips') {
        const tips = await store.listTips({
          status: url.searchParams.get('status') || null,
          category: url.searchParams.get('category') || null,
          limit: url.searchParams.get('limit') || 50,
        });
        sendJson(res, 200, { tips });
        return true;
      }

      if (route === 'GET /game-advice/tips/random') {
        const rawCategory = url.searchParams.get('category');
        const category = rawCategory ? normalizeCategory(rawCategory, cfg) : null;
        if (rawCategory && !category) {
          sendJson(res, 400, { error: `Unknown category. Allowed: ${cfg.categories.join(', ')}` });
          return true;
        }
        const tip = await store.randomServableTip({ category });
        sendJson(res, 200, { tip });
        return true;
      }

      if (route === 'POST /game-advice/tips') {
        const body = await readJsonBody(req);
        const validation = validateTipCandidate({
          category: body.category,
          title: body.title,
          body: body.body,
          rationale: body.rationale,
          sourceMessageIds: body.source_message_ids,
          confidence: body.confidence,
          createdBy: typeof body.created_by === 'string' && body.created_by.trim()
            ? body.created_by
            : 'muse',
        }, cfg);
        if (!validation.ok) {
          sendJson(res, 400, { error: validation.error });
          return true;
        }
        const tip = await store.createTip(validation.tip);
        let reviewPosted = false;
        if (onTip && !tip.duplicate) {
          try {
            reviewPosted = Boolean(await onTip(tip));
          } catch (error) {
            console.error('[GameAdvice] Failed to post tip for review:', error);
          }
        }
        sendJson(res, tip.duplicate ? 200 : 201, { tip, reviewPosted });
        return true;
      }

      if (route === 'POST /game-advice/runs') {
        const body = await readJsonBody(req);
        const runType = typeof body.run_type === 'string' ? body.run_type.trim().slice(0, 80) : '';
        if (!runType) {
          sendJson(res, 400, { error: 'Missing required field: run_type' });
          return true;
        }
        const run = await store.recordRun({
          runType,
          status: typeof body.status === 'string' && body.status.trim()
            ? body.status.trim().slice(0, 40)
            : 'completed',
          detail: body.detail && typeof body.detail === 'object' ? body.detail : {},
        });
        sendJson(res, 201, { run });
        return true;
      }

      sendJson(res, 404, { error: 'Not found' });
      return true;
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error('[GameAdvice] Bridge error:', error);
      sendJson(res, status, { error: status >= 500 ? 'Internal error' : error.message });
      return true;
    }
  };
}

// Standalone server, mainly for local testing. In production prefer mounting
// the router on the muse-feedback bridge (single Railway PORT).
function createBridgeServer({ cfg = config, store, onTip = null } = {}) {
  const router = createGameAdviceRouter({ cfg, store, onTip });
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (`${req.method} ${url.pathname}` === 'GET /health') {
      return sendJson(res, 200, {
        ok: true,
        module: 'game-advice',
        enabled: cfg.enabled,
        collectionEnabled: cfg.collectionEnabled,
        allowlistedChannels: cfg.channelIds.length,
      });
    }
    if (await router(req, res)) return;
    sendJson(res, 404, { error: 'Not found' });
  });
}

function startBridge({ cfg = config, store, onTip = null } = {}) {
  if (!cfg.enabled || !cfg.bridgeEnabled) {
    console.log('[GameAdvice] Standalone bridge disabled (mount the router on the muse-feedback bridge in production).');
    return null;
  }
  if (!cfg.bridgeSecret || cfg.bridgeSecret.length < 24) {
    console.warn('[GameAdvice] Bridge not started: bridge secret is missing or shorter than 24 characters.');
    return null;
  }
  if (!cfg.bridgePort) {
    console.warn('[GameAdvice] Bridge not started: set GAME_ADVICE_BRIDGE_PORT to a free port, or mount the router on the muse-feedback bridge.');
    return null;
  }
  const server = createBridgeServer({ cfg, store: store || require('./database'), onTip });
  server.listen(cfg.bridgePort, () => {
    console.log(`[GameAdvice] Standalone bridge listening on port ${cfg.bridgePort}.`);
  });
  server.on('error', (error) => console.error('[GameAdvice] Bridge server error:', error));
  return server;
}

module.exports = { createGameAdviceRouter, createBridgeServer, startBridge, secretMatches };
