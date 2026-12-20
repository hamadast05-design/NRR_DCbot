# Game Advice Module (foundation)

Foundation for a future NR:R Bot feature that gives game advice/tips learned
from messages players send about in-game gameplay. This PR builds the safe
pipeline only — **not** an autonomous advice poster:

1. **Collect** gameplay messages from explicitly allowlisted channels, with
   the same privacy gates as `src/muse-feedback` (off by default, kill
   switch, data-use-notice acknowledgement, sensitive-content filtering,
   opt-outs, retention, bounded admin backfill). Collection goes through
   `collector.js`, an adapter over the shared core at
   `src/message-collection/` (see "Shared collector core" below).
2. **Candidate tips** are submitted with a quality/source model: category,
   confidence, and the source message IDs they were derived from
   (`tips.js`). Candidates below the confidence floor, in unknown
   categories, or (for non-staff) without sources are refused.
3. **Human review**: candidates are posted to a staff review channel with
   Approve/Reject buttons (Manage Server only).
4. **Serving**: approved tips are served only when a player explicitly asks
   with `!game-tip [category]` (alias `!tip`), with a per-user cooldown.
   First serve flips `approved → published` and counts serves.
   **Automatic posting is not implemented** and would need its own explicit
   switch and approval in a later PR.

Storage is the bot's existing Postgres, in this module's own tables only:
`game_advice_messages`, `game_advice_optouts`, `game_advice_tips`,
`game_advice_runs`. Tip statuses: `pending → approved/rejected`, then
`approved → published` on first serve.

## Shared collector core

`collector.js` is a thin adapter over the shared core in
`src/message-collection` (PR #1), bound to this module's config and tables
via `createCollector({ isReady, channelIds, guildId, store, ... })` — the
same privacy behaviour as muse-feedback and Noam AI.

## Opt-out decision

This module keeps its own `game_advice_optouts` table and its own
`!game-advice-optout` command, but **also honours muse-feedback opt-outs**:
a member who opted out of feedback collection is not collected here either.
The reverse is not automatic (`!game-advice-optout` does not delete feedback
messages). If the shared core later provides one opt-out registry, both
modules should switch to it.

## Bridge API and the port clash

`bridge.js` exports `createGameAdviceRouter()` — an async handler for paths
under `/game-advice/` — plus a standalone server for local testing. In
production, **mount the router on the muse-feedback bridge**: that bridge
already owns Railway's single `PORT`, so a second standalone listener would
clash. Standalone listening therefore requires both
`GAME_ADVICE_BRIDGE_ENABLED=true` and an explicit free
`GAME_ADVICE_BRIDGE_PORT`. The secret falls back to
`MUSE_FEEDBACK_BRIDGE_SECRET` if `GAME_ADVICE_BRIDGE_SECRET` is unset.

All routes require `Authorization: Bearer <secret>`:

| Route | Purpose |
| --- | --- |
| `GET /game-advice/stats` | Message/author/channel counts, opt-outs, tip counts |
| `GET /game-advice/messages?since=&until=&channel_id=&limit=` | Collected gameplay messages, max 500 |
| `GET /game-advice/tips?status=&category=&limit=` | Tips, optionally filtered |
| `GET /game-advice/tips/random?category=` | One servable tip (records a serve) |
| `POST /game-advice/tips` | `{category, title, body, rationale?, source_message_ids, confidence, created_by?}` → pending candidate, posted for review |
| `POST /game-advice/runs` | `{run_type, status?, detail?}` — audit trail |

## Commands

- `!game-tip [category]` / `!tip [category]` — serve a random approved tip.
- `!game-advice-optout` / `!game-advice-optin` — collection opt-out/in
  (opt-out deletes your stored gameplay messages).
- `!game-tip-add category | title | body` — staff manual candidate
  (Manage Server; still pending review).
- `!game-advice-status` — module/collection/tip status (Manage Server).
- `!game-advice-backfill [days]` — bounded historical collection from
  allowlisted channels (Manage Server).

Default categories: `general, beginner, combat, economy, diplomacy,
nation-building, events` (override with `GAME_ADVICE_CATEGORIES`).

## Activation checklist

1. Publish/extend the server-wide data-use notice to cover gameplay-message
   collection for tips (template below). If the feedback notice already
   covers this purpose and channels, Alfadil may reuse its acknowledgement —
   that is a policy call, not a code one.
2. Set Railway variables:
   - `GAME_ADVICE_ENABLED=true`
   - `GAME_ADVICE_NOTICE_ACKNOWLEDGED=true` (only after step 1)
   - `GAME_ADVICE_CHANNEL_IDS=<comma-separated gameplay channel IDs>`
   - `GAME_ADVICE_COLLECTION_ENABLED=true`
   - `GAME_ADVICE_REVIEW_CHANNEL_ID=<staff review channel ID>`
   - Optionally `GAME_ADVICE_GUILD_ID`, `GAME_ADVICE_CATEGORIES`,
     `GAME_ADVICE_MIN_CONFIDENCE`
3. Bridge: mount the router on the muse-feedback bridge (preferred) or set
   `GAME_ADVICE_BRIDGE_ENABLED=true` + `GAME_ADVICE_BRIDGE_PORT` +
   secret in Railway variables only — never commit or paste it in chat.
4. Optionally backfill: `!game-advice-backfill 14`.

To stop everything instantly, set `GAME_ADVICE_ENABLED=false` (or just
`GAME_ADVICE_COLLECTION_ENABLED=false` to stop collecting while keeping
opt-out commands and tip serving available).

## Data-use notice template

> **Gameplay tips notice:** Messages posted in our designated gameplay
> channels may be collected and reviewed with AI assistance to draft game
> tips for staff review. Sensitive content is filtered, stored messages are
> deleted after 90 days, and you can opt out at any time with
> `!game-advice-optout`, which also deletes your stored messages. Tips are
> only served after staff approval, when a player asks with `!game-tip`.

Adjust the retention period if `GAME_ADVICE_RETENTION_DAYS` differs from 90.

## Testing

```sh
node scripts/game-advice-smoke-test.js
```

Covers config gates, tip validation (category/confidence/sources), collector
eligibility/opt-out/edit/delete via the shared core, and bridge
auth/routes with a fake store. No Discord or
database needed.
