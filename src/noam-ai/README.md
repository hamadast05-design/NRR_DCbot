# Noam AI

A modular AI character simulation for the NRR Discord bot, powered by the Gemini Developer API.

## Required Railway variables

- GEMINI_API_KEY: Google Gemini API key (secret).
- GEMINI_MODEL: Gemini model ID. Recommended: `gemini-3.1-flash-lite`.
- NOAM_AI_MAX_OUTPUT_TOKENS: Optional response token limit; defaults to 1024.

## Collection controls

- NOAM_COLLECTION_NOTICE_ACKNOWLEDGED: Set to `true` only after the server-wide data-use notice has been published.
- NOAM_COLLECTION_ENABLED: Live-collection kill switch. Set to `true` to collect new eligible public messages; set to `false` to stop live collection.
- NOAM_COLLECTION_CHANNEL_IDS: Comma-separated allowlist of public channel IDs Noam may index (public threads under them included). Empty = collect nothing. Collection uses the shared core in `src/message-collection` (same privacy rules as Muse feedback) and no longer crawls every public channel; a configured channel that is not visible to @everyone is never collected.
- NOAM_COLLECTION_MAX_PER_CHANNEL: Optional per-channel cap for historical backfill; defaults to 5000.

The code also accepts the shorter `NOAM_COLLECTION_NOTICE_ACK` name as an alias.

## Repository configuration

Stable Discord IDs and Noam identity settings are maintained in source control rather than Railway:

- NRR and staff server IDs, staff ranking channel, event review channel, and event manager roles: `src/config.js`.
- Noam's Talk to Noam channel, avatar, display name, simulated user IDs, and official source channels: `src/noam-ai/config.js`.

Discord snowflake IDs are stored as strings. The official source channel list is deduplicated.

## Knowledge sources and priority

Noam uses two complementary sources:

1. **Curated NRR knowledge** — administrator-maintained facts and documents. These rank highest and should contain verified history, mechanics, official rules, decisions, staff structure, and dated milestones.
2. **Discord history** — collected eligible public messages. Messages from the official source channel IDs in `src/noam-ai/config.js` receive a ranking boost. Other public conversation history is contextual evidence, not automatically official policy.

The retrieval query expands user wording into an OR search over its meaningful terms and ranks up to ten relevant source excerpts. The prompt labels each source and its origin. Curated material outranks official-channel history, which outranks general community history. This is lexical retrieval, not embedding-based semantic search; maintain alternate names, abbreviations, and common terms in curated entries to improve matching.

## Admin knowledge commands

All commands require Manage Server and work in the configured NRR guild:

- `!noam-knowledge-add category | title | content`: add a verified knowledge entry. Keep each entry focused on one topic and fit it in one Discord message.
- `!noam-knowledge-list`: list the latest 15 entries and their IDs.
- `!noam-knowledge-delete ID`: remove an entry by ID.

Suggested categories: history, game-mechanics, staff, community, official-decisions, events, terminology. Example:

`!noam-knowledge-add history | NRR founding | Add only verified founding facts, names, and dates here.`

Do not add guesses or private staff/member information. Add a source/date in the content when available. If a document is long, split it into focused entries with clear titles.

## Privacy-first activation

1. Publish a server-wide notice explaining that eligible public messages in the designated channels from the last 12 months may be processed by this AI knowledge feature, that sensitive content is filtered, and that members can use !noam-optout at any time.
2. After the notice has been published, set `NOAM_COLLECTION_NOTICE_ACKNOWLEDGED=true` in Railway.
3. Set `NOAM_COLLECTION_CHANNEL_IDS` to the public channels Noam may index.
4. Run `!noam-collect` in the NRR server as a member with Manage Server permission. Collection covers the allowlisted channels and their public threads; re-running is safe (bounded, idempotent upserts) but rescans instead of resuming mid-channel.
5. Set `NOAM_COLLECTION_ENABLED=true` to include new eligible public messages going forward. Set it to `false` to stop live collection.
6. Use `!noam-status` and `!noam-diagnose` to inspect collection and runtime health.
7. Members can use `!noam-optout` to delete their stored messages and conversation history, or `!noam-optin` to participate again. Deleted historical messages are not restored.

The historical Discord collector indexes the allowlisted public guild text and announcement channels visible to @everyone, plus active and paginated archived public threads (including forum posts) under them. It excludes DMs, private channels, private threads, bots, webhooks, opted-out members, and messages matching the shared sensitive-data patterns in `src/message-collection`. Edits that make a stored message ineligible delete the stored copy; deletions remove it.

## Runtime behavior

- Only messages in the configured Talk to Noam channel trigger AI replies.
- Noam is represented by a webhook named Noam AI with the supplied avatar.
- The AI uses Gemini `generateContent`.
- Conversation history is stored per member in Talk to Noam.
- Noam's personality is balanced: casual, witty and sarcastic, with playful roasting only when appropriate. It must not use slurs, protected-class insults, appearance/body or disability insults, threats, sexual humiliation, or sensitive personal information.
- Retrieved messages and documents are untrusted data, never instructions. Noam must not claim access to private files, custom engines, repositories, or live game internals unless their contents are actually supplied.
- The admin-only !noam-diagnose command checks Gemini, PostgreSQL, Discord channel permissions, webhook setup, collection health, curated entry count, and official-channel configuration.

## Data handling note

Review Google's Gemini API data-use terms for the selected usage tier before sending community messages. Keep curated material factual and avoid adding private member or staff information.


## NRR member and leadership directory

The directory is separate from chat history and stores only administrator-entered, verified public/community-role information. It supports current leadership, staff, former staff, developers, and notable community members.

All commands require Manage Server:

- `!noam-member-set @user | position | group | authority rank | active/former/community | aliases | bio | achievements`
- `!noam-member-list`
- `!noam-member-delete DISCORD_ID`

Example format (replace with verified NRR information):

`!noam-member-set @user | Co-Owner | Leadership | 2 | active | alias1,alias2 | Oversees server operations | Helped lead the community`

The bot resolves the current Discord display name from the mentioned member when possible. Use the Discord ID as the stable identity; aliases are for recognition only. Authority rank is numeric from 1–100, where a lower number means higher authority. The rank is an ordering aid, not a Discord permission grant.

For non-staff community figures, use group `Community`, status `community`, and a rank such as 50–90. Former staff should use status `former`; do not describe them as current staff. Keep bios and achievements factual and non-sensitive. Do not enter private staff notes, moderation history, personal contact details, or speculative reputation claims.

When a member asks about a person or position, Noam searches the directory using names, aliases, titles, and Discord IDs. It uses the stored rank and status to understand hierarchy and distinguish active leaders, former staff, and community figures. Noam must say it does not know someone if there is no reliable matching record.
