'use strict';

// Tip candidate quality/source model.
//
// A tip is never trusted just because something submitted it: it must have a
// known category, a confidence at/above the configured floor, and — unless a
// staff member created it manually — at least one source message ID it was
// derived from, so reviewers can check the grounding. Even then it only
// becomes servable after a human approves it (see index.js).

const { config } = require('./config');

const TIP_STATUSES = ['pending', 'approved', 'rejected', 'published'];

function normalizeCategory(value, cfg = config) {
  const category = String(value || 'general').trim().toLowerCase();
  return cfg.categories.includes(category) ? category : null;
}

function normalizeSourceMessageIds(value) {
  if (!Array.isArray(value)) return [];
  const ids = value
    .map((part) => String(part || '').trim())
    .filter((part) => /^\d{17,20}$/.test(part));
  return [...new Set(ids)].slice(0, 50);
}

function normalizeConfidence(value) {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(1, Math.max(0, Math.round(parsed * 100) / 100));
}

function isStaffCreated(createdBy) {
  return String(createdBy || '').startsWith('staff:');
}

// Returns { ok: true, tip } with a normalized candidate, or
// { ok: false, error } with a human-readable refusal reason.
function validateTipCandidate(input = {}, cfg = config) {
  const title = typeof input.title === 'string' ? input.title.trim().slice(0, 200) : '';
  if (!title) return { ok: false, error: 'Missing required field: title' };
  const body = typeof input.body === 'string' ? input.body.trim().slice(0, 2000) : '';
  if (!body) return { ok: false, error: 'Missing required field: body' };

  const category = normalizeCategory(input.category, cfg);
  if (!category) {
    return { ok: false, error: `Unknown category. Allowed: ${cfg.categories.join(', ')}` };
  }

  const createdBy = typeof input.createdBy === 'string' && input.createdBy.trim()
    ? input.createdBy.trim().slice(0, 80)
    : 'muse';

  let confidence = normalizeConfidence(input.confidence);
  if (confidence === null) {
    // Staff writing a tip by hand implicitly vouch for it; automated
    // candidates must state their confidence explicitly.
    if (!isStaffCreated(createdBy)) {
      return { ok: false, error: 'Missing or invalid field: confidence (0-1)' };
    }
    confidence = 1;
  }
  if (confidence < cfg.minConfidence) {
    return {
      ok: false,
      error: `Confidence ${confidence} is below the minimum ${cfg.minConfidence}`,
    };
  }

  const sourceMessageIds = normalizeSourceMessageIds(input.sourceMessageIds);
  if (cfg.requireSources && !isStaffCreated(createdBy) && sourceMessageIds.length === 0) {
    return {
      ok: false,
      error: 'Candidate tips must cite at least one source message ID',
    };
  }

  return {
    ok: true,
    tip: {
      category,
      title,
      body,
      rationale: typeof input.rationale === 'string'
        ? input.rationale.trim().slice(0, 2000) || null
        : null,
      sourceMessageIds,
      confidence,
      createdBy,
    },
  };
}

module.exports = {
  TIP_STATUSES,
  normalizeCategory,
  normalizeSourceMessageIds,
  normalizeConfidence,
  isStaffCreated,
  validateTipCandidate,
};
