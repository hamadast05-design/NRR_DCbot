'use strict';

const ROLE_ID = '1588235704700248137';
// NRR's 2026 recognition year follows Saudi Arabia's calendar (UTC+3).
// Jan 1 00:00 KSA = Dec 31 21:00 UTC of the previous year.
const YEAR_START = Date.UTC(2025, 11, 31, 21, 0, 0);
const YEAR_END = Date.UTC(2026, 11, 31, 21, 0, 0);

function isYearClosed(now = Date.now()) {
  return Number(now) >= YEAR_END;
}

module.exports = { ROLE_ID, YEAR_START, YEAR_END, isYearClosed };
