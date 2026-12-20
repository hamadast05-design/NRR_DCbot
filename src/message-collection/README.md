# Shared Message Collection

One privacy-sensitive collector core, reused by every NR:R Bot feature that
learns from community messages:

- `src/muse-feedback` — community feedback for Muse (PR #1)
- `src/noam-ai` — Noam knowledge collection (planned reuse, PR #2)
- `src/game-advice` — gameplay advice/tips (planned, PR #3)

## What the core owns

- Channel allowlisting (threads under allowlisted channels included)
- Sensitive-content filtering (emails, card-like numbers, tokens, passwords,
  private keys, phone numbers are never stored)
- Bot/webhook/DM/private-channel exclusion (guild messages from humans only)
- Opt-out checks before storing
- Edit/delete sync (edits that become ineligible delete the stored copy)
- Bounded historical backfill with per-channel and day caps

## What each feature owns

- Its own config: master/collection switches, data-use notice gate,
  allowlisted channels, retention period
- Its own tables and opt-out list
- Its own commands, APIs, and review flows

## Usage

```js
const { createCollector } = require('../message-collection');

const collector = createCollector({
  isReady: () => collectionReady(), // switches + notice + allowlist
  channelIds: config.channelIds,
  guildId: config.guildId, // optional
  store: {
    isOptedOut,   // (userId) => Promise<boolean>
    storeMessage, // (record) => Promise<void>, upsert by messageId
    deleteMessage // (messageId) => Promise<number>
  },
  backfillMaxDays: 30,
  backfillMaxPerChannel: 1000,
});

await collector.collectMessage(message);
await collector.handleMessageUpdate(oldMessage, newMessage);
await collector.handleMessageDelete(message);
await collector.backfill(guild, { days: 14 }); // admin-gate this in the caller
```

Records handed to `storeMessage` are plain objects: `messageId`, `guildId`,
`channelId`, `parentChannelId`, `authorId`, `authorUsername`, `content`,
`replyToMessageId`, `attachmentsCount`, `createdAt`, `editedAt`.
