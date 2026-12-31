'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isYearClosed, YEAR_END, ROLE_ID } = require('../src/og-2026-logic');

test('2026 OG ranking stays closed until the UTC year boundary', () => {
  assert.equal(isYearClosed(YEAR_END - 1), false);
  assert.equal(isYearClosed(YEAR_END), true);
  assert.equal(isYearClosed(YEAR_END + 1), true);
});

test('2026 OG role uses the configured NRR role ID', () => {
  assert.equal(ROLE_ID, '1588235704700248137');
});
