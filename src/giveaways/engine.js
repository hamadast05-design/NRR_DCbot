const { randomInt } = require('node:crypto');

const MAX_DURATION_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_TOTAL_WEIGHT = 2 ** 48 - 1;

function parseDuration(input, now = Date.now()) {
  const value = String(input || '').trim().toLowerCase();
  const match = value.match(/^(\d{1,5})\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days|w|week|weeks)$/);
  if (!match) {
    throw new Error('Use a duration such as 30m, 6h, 2d, or 1w.');
  }

  const amount = Number(match[1]);
  const unit = match[2];
  const multipliers = {
    s: 1000, sec: 1000, secs: 1000,
    m: 60000, min: 60000, mins: 60000,
    h: 3600000, hr: 3600000, hrs: 3600000,
    d: 86400000, day: 86400000, days: 86400000,
    w: 604800000, week: 604800000, weeks: 604800000,
  };
  const durationMs = amount * multipliers[unit];
  if (!Number.isSafeInteger(durationMs) || durationMs < 60000 || durationMs > MAX_DURATION_MS) {
    throw new Error('Giveaway duration must be between 1 minute and 365 days.');
  }
  return new Date(now + durationMs);
}

function chooseWinners(entries, winnerCount, mode = 'weighted', excludedUserIds = []) {
  const pool = entries
    .filter(entry => entry && entry.user_id)
    .map(entry => ({
      userId: String(entry.user_id),
      weight: mode === 'unique' ? 1 : Math.max(1, Math.min(10000, Number(entry.entry_count) || 1)),
    }));

  const unique = new Map();
  for (const entry of pool) {
    if (!unique.has(entry.userId)) unique.set(entry.userId, entry);
  }
  const excluded = new Set(excludedUserIds.map(String));
  const candidates = [...unique.values()].filter(entry => !excluded.has(entry.userId));
  const winners = [];
  const count = Math.min(Math.max(0, Number(winnerCount) || 0), candidates.length);

  while (winners.length < count && candidates.length) {
    const totalWeight = candidates.reduce((sum, entry) => sum + entry.weight, 0);
    if (!Number.isSafeInteger(totalWeight) || totalWeight <= 0 || totalWeight > MAX_TOTAL_WEIGHT) {
      throw new Error('Entry weights exceed the safe selection limit.');
    }

    let ticket = randomInt(totalWeight);
    let selectedIndex = candidates.length - 1;
    for (let index = 0; index < candidates.length; index++) {
      ticket -= candidates[index].weight;
      if (ticket < 0) {
        selectedIndex = index;
        break;
      }
    }
    winners.push(candidates[selectedIndex].userId);
    candidates.splice(selectedIndex, 1);
  }

  return winners;
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [
    days ? days + 'd' : null,
    hours ? hours + 'h' : null,
    minutes ? minutes + 'm' : null,
    seconds ? seconds + 's' : null,
  ].filter(Boolean).join(' ') || '0s';
}

module.exports = { parseDuration, chooseWinners, formatDuration };
