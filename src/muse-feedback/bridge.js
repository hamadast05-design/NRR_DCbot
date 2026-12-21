'use strict';

// Private bridge API between Muse (outside Discord) and the bot.
//
// - Node built-in http only; no new dependency.
// - Every route except GET /health requires `Authorization: Bearer <secret>`.
// - It never posts to Discord itself. Creating a proposal invokes the
//   injected onProposal callback (review channel, pinging Alfadil), and
//   chat replies / Muse-initiated messages go through the injected chat
//   service, which posts ONLY in the private feedback/review channel.
// - The store is injectable for smoke tests.

const http = require('http');
const crypto = require('crypto');
const { config } = require('./config');
const { createChatService } = require('./chat');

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

function requireString(body, field, maxLength) {
  const value = typeof body?.[field] === 'string' ? body[field].trim() : '';
  if (!value) throw Object.assign(new Error(`Missing required field: ${field}`), { status: 400 });
  return value.slice(0, maxLength);
}

function optionalDate(body, field) {
  if (!body?.[field]) return null;
  const date = new Date(body[field]);
  if (Number.isNaN(date.getTime())) {
    throw Object.assign(new Error(`Invalid date field: ${field}`), { status: 400 });
  }
  return date;
}

function createBridgeServer({ cfg = config, store, onProposal = null, chatService = null } = {}) {
  if (!store) throw new Error('createBridgeServer requires a store');
  const hitsByIp = new Map();

  function rateLimited(req) {
    const now = Date.now();
    const ip = req.socket.remoteAddress || 'unknown';
    const hits = (hitsByIp.get(ip) || []).filter((at) => now - at < RATE_LIMIT_WINDOW_MS);
    hits.push(now);
    hitsByIp.set(ip, hits);
    return hits.length > RATE_LIMIT_MAX;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const route = `${req.method} ${url.pathname}`;

      if (route === 'GET /health') {
        return sendJson(res, 200, {
          ok: true,
          module: 'muse-feedback',
          enabled: cfg.enabled,
          collectionEnabled: cfg.collectionEnabled,
          allowlistedChannels: cfg.channelIds.length,
        });
      }

      if (rateLimited(req)) return sendJson(res, 429, { error: 'Rate limit exceeded' });

      const auth = String(req.headers.authorization || '');
      const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
      if (!secretMatches(token, cfg.bridgeSecret)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }

      if (route === 'GET /feedback/stats') {
        return sendJson(res, 200, { stats: await store.stats() });
      }

      if (route === 'GET /feedback/messages') {
        const messages = await store.listMessages({
          since: url.searchParams.get('since') || null,
          until: url.searchParams.get('until') || null,
          channelId: url.searchParams.get('channel_id') || null,
          limit: url.searchParams.get('limit') || 200,
        });
        return sendJson(res, 200, { messages });
      }

      if (route === 'GET /feedback/digests') {
        return sendJson(res, 200, { digests: await store.listDigests(url.searchParams.get('limit') || 20) });
      }

      if (route === 'POST /feedback/digests') {
        const body = await readJsonBody(req);
        const digest = await store.createDigest({
          title: requireString(body, 'title', 200),
          body: requireString(body, 'body', 20000),
          periodStart: optionalDate(body, 'period_start'),
          periodEnd: optionalDate(body, 'period_end'),
        });
        return sendJson(res, 201, { digest });
      }

      if (route === 'GET /feedback/proposals') {
        const proposals = await store.listProposals({
          status: url.searchParams.get('status') || null,
          limit: url.searchParams.get('limit') || 50,
        });
        return sendJson(res, 200, { proposals });
      }

      if (route === 'POST /feedback/proposals') {
        const body = await readJsonBody(req);
        const proposal = await store.createProposal({
          kind: typeof body.kind === 'string' && body.kind.trim() ? body.kind.trim().slice(0, 40) : 'idea',
          title: requireString(body, 'title', 200),
          body: requireString(body, 'body', 8000),
          rationale: typeof body.rationale === 'string' ? body.rationale.trim().slice(0, 4000) || null : null,
        });
        let reviewPosted = false;
        if (onProposal) {
          try {
            reviewPosted = Boolean(await onProposal(proposal));
          } catch (error) {
            console.error('[MuseFeedback] Failed to post proposal for review:', error);
          }
        }
        return sendJson(res, 201, { proposal, reviewPosted });
      }


      if (route === 'GET /feedback/chat') {
        if (!chatService) return sendJson(res, 503, { error: 'Chat relay not available' });
        const status = url.searchParams.get('status') || 'pending';
        if (!['pending', 'answered', 'failed'].includes(status)) {
          return sendJson(res, 400, { error: 'Invalid status' });
        }
        const result = await chatService.listPending({
          status,
          limit: url.searchParams.get('limit') || 20,
        });
        return sendJson(res, 200, result);
      }

      const chatReplyMatch = url.pathname.match(/^\/feedback\/chat\/(\d+)\/reply$/);
      if (req.method === 'POST' && chatReplyMatch) {
        if (!chatService) return sendJson(res, 503, { error: 'Chat relay not available' });
        const body = await readJsonBody(req);
        const result = await chatService.replyToPrompt(
          chatReplyMatch[1],
          requireString(body, 'body', 20000),
        );
        return sendJson(res, 201, result);
      }

      if (route === 'POST /feedback/chat/messages') {
        if (!chatService) return sendJson(res, 503, { error: 'Chat relay not available' });
        const body = await readJsonBody(req);
        const result = await chatService.sendMessage(
          requireString(body, 'body', 20000),
          { pingOwner: body.ping_owner === true },
        );
        return sendJson(res, 201, result);
      }

      if (route === 'POST /feedback/runs') {
        const body = await readJsonBody(req);
        const run = await store.recordRun({
          runType: requireString(body, 'run_type', 80),
          status: typeof body.status === 'string' && body.status.trim() ? body.status.trim().slice(0, 40) : 'completed',
          detail: body.detail && typeof body.detail === 'object' ? body.detail : {},
        });
        return sendJson(res, 201, { run });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error('[MuseFeedback] Bridge error:', error);
      return sendJson(res, status, { error: status >= 500 ? 'Internal error' : error.message });
    }
  });

  return server;
}

function startBridge({ cfg = config, store, onProposal = null, chatService = null, postChatReply = null, postChatMessage = null } = {}) {
  if (!cfg.enabled || !cfg.bridgeEnabled) {
    console.log('[MuseFeedback] Bridge disabled.');
    return null;
  }
  if (!cfg.bridgeSecret || cfg.bridgeSecret.length < 24) {
    console.warn('[MuseFeedback] Bridge not started: MUSE_FEEDBACK_BRIDGE_SECRET is missing or shorter than 24 characters.');
    return null;
  }
  const resolvedStore = store || require('./database');
  const resolvedChat = chatService || ((postChatReply || postChatMessage)
    ? createChatService({
      store: resolvedStore,
      postReply: postChatReply,
      postMessage: postChatMessage,
      reviewChannelId: cfg.reviewChannelId,
    })
    : null);
  const server = createBridgeServer({ cfg, store: resolvedStore, onProposal, chatService: resolvedChat });
  server.listen(cfg.bridgePort, '0.0.0.0', () => {
    console.log(`[MuseFeedback] Bridge listening on port ${cfg.bridgePort}.`);
  });
  server.on('error', (error) => console.error('[MuseFeedback] Bridge server error:', error));
  return server;
}

module.exports = { createBridgeServer, startBridge, secretMatches };
