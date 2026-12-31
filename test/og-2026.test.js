'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isYearClosed, YEAR_START, YEAR_END, ROLE_ID } = require('../src/og-2026-logic');

test('2026 OG ranking follows the Saudi calendar year boundary', () => {
  assert.equal(new Date(YEAR_START).toISOString(), '2025-12-31T21:00:00.000Z');
  assert.equal(new Date(YEAR_END).toISOString(), '2026-12-31T21:00:00.000Z');
  assert.equal(isYearClosed(YEAR_END - 1), false);
  assert.equal(isYearClosed(YEAR_END), true);
  assert.equal(isYearClosed(YEAR_END + 1), true);
});

test('2026 OG role uses the configured NRR role ID', () => {
  assert.equal(ROLE_ID, '1588235704700248137');
});
