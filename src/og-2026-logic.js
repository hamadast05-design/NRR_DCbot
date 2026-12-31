'use strict';

const ROLE_ID = '1588235704700248137';
const YEAR_START = Date.UTC(2026, 0, 1);
const YEAR_END = Date.UTC(2027, 0, 1);

function isYearClosed(now = Date.now()) {
  return Number(now) >= YEAR_END;
}

module.exports = { ROLE_ID, YEAR_START, YEAR_END, isYearClosed };
