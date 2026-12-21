# Muse Feedback Module

An isolated module that lets Muse act as a feedback-focused second
Community Manager for Nations Roleplay: Remastered: it collects community
feedback from explicitly allowlisted channels, exposes it to Muse through a
private bridge API, and brings Muse's digests/proposals back for human
approve/reject. Collection runs on the shared core in
`src/message-collection`, which Noam AI (PR #2) and the future game-advice
feature (PR #3) are intended to reuse with their own config and tables.

**Everything is off by default.** Merging and deploying this module changes
nothing until the variables below are set in Railway.

## How it works

1. **Collector** (`collector.js`, over `src/message-collection`) — stores
   messages only from the selected channels (threads under them included).
   Channels are chosen with the `/muse-feedback-channels` picker and stored
   in Postgres; `MUSE_FEEDBACK_CHANNEL_IDS` is only an env fallback. Bots, webhooks,
   DMs, private channels, empty messages, and sensitive-looking content
   (emails, card-like numbers, tokens, passwords, phone numbers) are never
   stored. Edits update the copy (or delete it if it becomes ineligible);
   deletions remove it. Members can opt out at any time.
2. **Bridge API** (`bridge.js`) — Node built-in `http`, Bearer-secret auth.
   Muse reads collected feedback, submits digests/proposals, and uses the
   private-channel conversation relay below. The bridge never posts to
   Discord itself; posting happens through injected callbacks that only
   ever target the private feedback/review channel.
3. **Approval flow** (`index.js`) — proposals are posted to the private
   feedback/review channel (default ID stored in `config.js`;
   `MUSE_FEEDBACK_REVIEW_CHANNEL_ID` overrides) with Approve/Reject buttons
   (Manage Server only), pinging Alfadil (`DEFAULT_OWNER_USER_ID` in
   `config.js`; `MUSE_FEEDBACK_OWNER_USER_ID` overrides). Proposals can be
   feedback-derived or Muse's own independent ideas (`kind: "brainstorm"`,
   rendered as such). Approving **only records the decision**; nothing
   public posts or executes without Alfadil's approval.
4. **Channel picker** (`channel-picker.js`) — `/muse-feedback-channels`
   (Manage Server only, ephemeral) opens a Components V2 menu listing every
   community-readable text/announcement/forum channel, 25 per select menu
   and 3 menus per page with Prev/Next pagination. Community-readable
   means @everyone ("Public") **or the Verified role** ("Verified only")
   can view the channel — most NR:R community channels grant View to
   Verified instead of @everyone, so @everyone-only eligibility would
   only offer the official channels. The Verified role is resolved by ID
   only (`DEFAULT_VERIFIED_ROLE_ID` in `config.js`, since its name is not
   exactly "Verified"; `MUSE_FEEDBACK_VERIFIED_ROLE_ID` overrides). If
   that role ID is not found in the guild, the picker warns and falls
   back to @everyone-readable channels only rather than guessing. Channels
   readable only by staff/other roles, logs-looking channels and the
   review channel are never offered and are re-validated server-side on
   Save. Saving persists to `muse_feedback_config` and applies
   immediately; Clear + Save stores an empty selection. The collector
   itself is purely allowlist-based and needed no change for this.
5. **Private-channel conversation relay** (`chat.js`) — in the private
   feedback channel only, Alfadil (exact owner user ID) can mention the
   bot or reply to one of its messages to talk to Muse: ask for
   analytics, brainstorm, or give direction. The bot stores the prompt
   (👀 reaction = queued; ⏳ = queue full at 20 pending) and Muse polls
   the bridge, then replies through it; the bot posts the answer as a
   reply to Alfadil's message. Muse can also initiate messages in that
   channel (digests, independent brainstorm notes) without a prompt.
   Everyone else, other channels, and DMs are ignored, and private-channel
   chatter that doesn't address the bot is never stored or collected.
   **Latency is honest:** Muse is an external agent polling on a
   schedule, so replies and autonomous proposals arrive on Muse's check
   cadence — this is not an instant in-bot model.

Storage is the bot's existing Postgres, in this module's own tables only:
`muse_feedback_messages`, `muse_feedback_optouts`, `muse_feedback_digests`,
`muse_feedback_proposals`, `muse_feedback_runs`, `muse_feedback_config`,
`muse_feedback_chat_messages` (chat prompts/replies, pruned with the same
retention window).

## Activation checklist

1. Publish a server-wide data-use notice (template below).
2. Set `MUSE_FEEDBACK_ENABLED=true` in Railway, deploy, then run
   `/muse-feedback-channels` in Discord and select the community channels to
   analyse (stored in Postgres; no channel-ID variable needed). The review
   channel already defaults to the ID in `config.js`.
3. Set the remaining Railway variables:
   - `MUSE_FEEDBACK_NOTICE_ACKNOWLEDGED=true` (only after step 1)
   - `MUSE_FEEDBACK_COLLECTION_ENABLED=true`
   - Optionally `MUSE_FEEDBACK_GUILD_ID=<NRR guild ID>`,
     `MUSE_FEEDBACK_CHANNEL_IDS` (env fallback, overridden by the picker),
     `MUSE_FEEDBACK_REVIEW_CHANNEL_ID` (override), and
     `MUSE_FEEDBACK_VERIFIED_ROLE_ID` (Verified-role override; the
     repo-stored default ID is used when unset)
4. For the bridge (later, when Muse should connect):
   - Expose a public domain/URL for the service. The bridge listens on
     `MUSE_FEEDBACK_BRIDGE_PORT`, else `PORT` (Railway), else `SERVER_PORT`
     (bot-hosting.net primary port), default 3000, bound to `0.0.0.0`.
   - `MUSE_FEEDBACK_BRIDGE_ENABLED=true`
   - `MUSE_FEEDBACK_BRIDGE_SECRET=<long random secret, 24+ characters>`
     Set it in Railway and give it to Muse through a secure flow — never
     commit it or paste it in chat/Discord.
5. Optionally backfill recent history: `!muse-feedback-backfill 14`
   (Manage Server; bounded by `MUSE_FEEDBACK_BACKFILL_MAX_DAYS`, default 30,
   and `MUSE_FEEDBACK_BACKFILL_MAX_PER_CHANNEL`, default 1000).

To stop everything instantly, set `MUSE_FEEDBACK_ENABLED=false` (or just
`MUSE_FEEDBACK_COLLECTION_ENABLED=false` to stop collecting while keeping
opt-out commands and the bridge available).

## Commands

- `/muse-feedback-channels` — Components V2 channel picker (Manage Server).
- `!muse-feedback-optout` — opt out; deletes your stored messages.
- `!muse-feedback-optin` — opt back in.
- `!muse-feedback-status` — module/collection status and counts (Manage Server).
- `!muse-feedback-backfill [days]` — bounded historical collection from
  allowlisted channels (Manage Server).

## Bridge API

All routes except `GET /health` require `Authorization: Bearer <secret>`.

| Route | Purpose |
| --- | --- |
| `GET /health` | Liveness + enabled flags (no data) |
| `GET /feedback/stats` | Counts: messages, authors, channels, opt-outs, pending proposals |
| `GET /feedback/messages?since=&until=&channel_id=&limit=` | Collected messages, oldest first, max 500 |
| `GET /feedback/digests?limit=` | Previous digests |
| `POST /feedback/digests` | `{title, body, period_start?, period_end?}` |
| `GET /feedback/proposals?status=&limit=` | Proposals, optionally filtered by status |
| `POST /feedback/proposals` | `{kind?, title, body, rationale?}` — posts for review in the private channel, pinging Alfadil |
| `GET /feedback/chat?status=pending&limit=` | Pending chat prompts oldest first + last ~10 answered exchanges as context |
| `POST /feedback/chat/:id/reply` | `{body}` — posts Muse's answer as a reply in the private channel; 409 if already answered |
| `POST /feedback/chat/messages` | `{body, ping_owner?}` — Muse-initiated message, private channel only |
| `POST /feedback/runs` | `{run_type, status?, detail?}` — audit trail for Muse's runs |

## Data-use notice template

> **Feedback collection notice:** Messages posted in our designated feedback
> channels may be collected and reviewed with AI assistance to summarise
> community feedback and propose improvements/events for staff review.
> Sensitive content is filtered, stored messages are deleted after 90 days,
> and you can opt out at any time with `!muse-feedback-optout`, which also
> deletes your stored messages. Nothing is posted or acted on without staff
> approval.

Adjust the retention period in the notice if `MUSE_FEEDBACK_RETENTION_DAYS`
is changed from the default 90.

## Testing

```sh
node scripts/muse-feedback-smoke-test.js
```

Covers config parsing (including the default review channel), collector
eligibility/sensitive filtering, opt-out behaviour with a fake store,
bridge auth/routes with a fake store, chat-relay detection/idempotency/
chunking with fakes, and channel-picker selection
validation, >25-channel menu chunking/pagination, and selection
persistence load/save with a fake store. No live Discord or database
needed (discord.js builders are exercised locally).
