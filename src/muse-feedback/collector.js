'use strict';

// Muse feedback collector: a thin adapter over the shared message-collection
// core (src/message-collection), bound to this module's config and tables.
// The same core is intended for Noam AI (PR #2) and game advice (PR #3), so
// privacy behaviour stays identical across features.

const { config, collectionReady } = require('./config');
const core = require('../message-collection');

function defaultStore() {
  return require('./database');
}

function boundCollector(cfg, store) {
  return core.createCollector({
    isReady: () => collectionReady(cfg),
    channelIds: cfg.channelIds,
    guildId: cfg.guildId,
    store,
    backfillMaxDays: cfg.backfillMaxDays,
    backfillMaxPerChannel: cfg.backfillMaxPerChannel,
  });
}

function isEligibleMessage(message, cfg = config) {
  return core.isEligibleMessage(message, { channelIds: cfg.channelIds, guildId: cfg.guildId });
}

async function collectMessage(message, { cfg = config, store = defaultStore() } = {}) {
  return boundCollector(cfg, store).collectMessage(message);
}

async function handleMessageUpdate(oldMessage, newMessage, { cfg = config, store = defaultStore() } = {}) {
  return boundCollector(cfg, store).handleMessageUpdate(oldMessage, newMessage);
}

async function handleMessageDelete(message, { store = defaultStore() } = {}) {
  return boundCollector(config, store).handleMessageDelete(message);
}

async function backfill(guild, { cfg = config, store = defaultStore(), days } = {}) {
  return boundCollector(cfg, store).backfill(guild, { days });
}

module.exports = {
  hasSensitivePattern: core.hasSensitivePattern,
  channelAllowlisted: (message, cfg = config) => core.channelAllowlisted(message, cfg.channelIds),
  isEligibleMessage,
  serializeMessage: core.serializeMessage,
  collectMessage,
  handleMessageUpdate,
  handleMessageDelete,
  backfill,
};
