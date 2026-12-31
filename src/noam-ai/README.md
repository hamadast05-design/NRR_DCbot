# Noam AI

A modular AI character simulation for the NRR Discord bot, powered by the Gemini Developer API.

Noam lives in **General Chat** (`1487521278591111399`), so activity is not
redirected out of General into a separate AI channel. The old Talk to Noam
channel (`1572013456092045423`) stays active as the **testing channel**:
there he replies to every human message, no trigger needed, so he can be
tested privately. In General Chat he only replies when actually addressed:

- the NR:R bot is mentioned (`@NR:R Bot ...`), or
- the message replies to one of Noam's webhook messages, or
- the message addresses him by name (word-boundary "noam", e.g. "noam thoughts?").

He does **not** reply to every General Chat message. There is no cooldown and
no quota guard: every trigger gets a reply (expected volume is well within
the free Gemini tier for this community).

## Required host variables (Altare)

- `GEMINI_API_KEY`: the only required Gemini variable.
- `GEMINI_MODEL`: optional. Defaults to `gemini-3.1-flash-lite`.
- `NOAM_AI_MAX_OUTPUT_TOKENS`: optional response token limit; defaults to 1024.

## Collection controls

- `NOAM_COLLECTION_NOTICE_ACKNOWLEDGED`: set to `true` only after the server-wide data-use notice has been published.
- `NOAM_COLLECTION_ENABLED`: live-collection kill switch. Set to `true` to collect new eligible community messages as they arrive; set to `false` to stop live collection.
- `NOAM_COLLECTION_CHANNEL_IDS`: comma-separated allowlist of community channel IDs Noam may index (public threads under them included). Empty = collect nothing. A configured channel is only collected if it is readable by @everyone **or** by the Verified role (`1422995711359848602`, stored in `src/noam-ai/config.js`) — most NR:R community channels are Verified-readable. Channels readable by neither (private/logs/staff-only) and DMs are never collected, even if allowlisted by mistake.

The code also accepts the shorter `NOAM_COLLECTION_NOTICE_ACK` name as an alias.
`NOAM_COLLECTION_MAX_PER_CHANNEL` is no longer used: historical collection is
**uncapped** — `!noam-collect` walks the full history of every allowlisted
channel (no per-channel message cap, no lookback-day limit), with paced
pagination, cursor-advance guards, and idempotent upserts. Re-running it
rescans and fills gaps, which is also how an interrupted collect is resumed.
A first full collect of a busy General Chat can take a while; use
`!noam-status` to watch progress.

## Repository configuration

Stable Discord IDs and Noam identity settings are maintained in source control rather than host variables:

- NRR and staff server IDs, staff ranking channel, event review channel, and event manager roles: `src/config.js`.
- Noam's General Chat and testing channel IDs, Verified role ID, avatar, display name, simulated user IDs, and official source channels: `src/noam-ai/config.js`.

Discord snowflake IDs are stored as strings. The official source channel list is deduplicated.

## Knowledge sources and priority

Noam is not fine-tuned. At reply time the prompt is assembled from:

1. **Curated NRR knowledge** — administrator-maintained facts and documents. These rank highest and should contain verified history, mechanics, official rules, decisions, staff structure, and dated milestones.
2. **Discord history** — collected eligible community messages (full allowlisted history plus live collection). Messages from the official source channel IDs in `src/noam-ai/config.js` receive a ranking boost. Other community conversation history is contextual evidence, not automatically official policy.
3. **Recent messages** — keyword-relevant community messages from the last 72 hours plus the latest General Chat messages, injected as a clearly labelled recent-context section so Noam can analyse what is happening now, not just the old export.
4. **Noam style examples** — two layers, used to mimic his behaviour and voice:
   - **Manual examples (prioritised)** — hand-picked real Noam lines added by the SuperUser through the `/noam-examples` panel. Up to 10 (newest first) are injected first, labelled as the strongest voice reference the AI should pay most attention to.
   - **Auto examples** — a diverse sample of Noam's own collected messages (recent + keyword-relevant, casual short/medium messages preferred, long examples capped at ~20%, commands/link-only/very short and announcement-like messages — @everyone/@here, headings, heavy formatting, >600 chars — filtered out, deduplicated). ~20 examples when no manual examples exist, ~14 when they do, so manual examples lead without completely overriding the auto sample.

The retrieval query expands user wording into an OR search over its meaningful terms and ranks up to ten relevant source excerpts. The prompt labels each source and its origin. Curated material outranks official-channel history, which outranks general community history. This is lexical retrieval, not embedding-based semantic search; maintain alternate names, abbreviations, and common terms in curated entries to improve matching.

## Style examples panel (`/noam-examples`)

One ephemeral, **SuperUser-only** slash command (no subcommands; direct
user-ID check against `SUPERUSER_ID` in `src/access.js` — administrators
and every other person are denied, including at click/select/modal
submit) opens one panel showing manual examples first (with IDs; ★ = injected), then the
auto-selected examples. Buttons: **Add example** (modal text input, 2–500
chars, max 30 manual examples, exact duplicates rejected), **Refresh view**,
and a **Remove** select menu listing manual examples. An optional
`sample_question` option previews which auto examples a given question would
pull. Everything is ephemeral and ID-checked again at click/select/modal
submit. (Discord cannot hide a slash command from admins/owner in the
picker, so they may see it listed, but using it is denied.) Slash commands register on bot startup (guild commands), so no
separate deploy step is needed after merging/deploying.

`!noam-reset-history` (Manage Server) clears your own stored conversation
history in the current channel — use it in the testing channel after a tone
change so old replies stop reinforcing themselves.

## Admin knowledge commands

All commands require Manage Server and work in the configured NRR guild:

- `!noam-knowledge-add category | title | content`: add a verified knowledge entry. Keep each entry focused on one topic and fit it in one Discord message.
- `!noam-knowledge-list`: list the latest 15 entries and their IDs.
- `!noam-knowledge-delete ID`: remove an entry by ID.

Suggested categories: history, game-mechanics, staff, community, official-decisions, events, terminology. Example:

`!noam-knowledge-add history | NRR founding | Add only verified founding facts, names, and dates here.`

Do not add guesses or private staff/member information. Add a source/date in the content when available. If a document is long, split it into focused entries with clear titles.

## Privacy-first activation

1. Publish (or quietly edit the existing) server-wide notice explaining that eligible community messages in the designated channels may be processed by this AI knowledge feature, that sensitive content is filtered, and that members can use !noam-optout at any time.
2. After the notice has been published, set `NOAM_COLLECTION_NOTICE_ACKNOWLEDGED=true` in the host variables.
3. Set `NOAM_COLLECTION_CHANNEL_IDS` to the community channels Noam may index (include General Chat so recent context and his own messages there are collected).
4. Run `!noam-collect` in the NRR server as a member with Manage Server permission. Collection covers the full history of the allowlisted channels and their public threads; re-running is safe (idempotent upserts) but rescans instead of resuming mid-channel.
5. Set `NOAM_COLLECTION_ENABLED=true` to include new eligible public messages going forward. Set it to `false` to stop live collection.
6. Use `!noam-status` and `!noam-diagnose` to inspect collection and runtime health.
7. Members can use `!noam-optout` to delete their stored messages and conversation history, or `!noam-optin` to participate again. Deleted historical messages are not restored.

The historical Discord collector indexes the allowlisted guild text and announcement channels readable by @everyone or the Verified role, plus active and paginated archived public threads (including forum posts) under them, with no message cap and no lookback limit. It excludes DMs, private/logs channels, private threads, bots, webhooks, opted-out members, and messages matching the shared sensitive-data patterns in `src/message-collection`. Edits that make a stored message ineligible delete the stored copy; deletions remove it.

## Runtime behavior

- Noam lives in General Chat and only replies when triggered: NR:R bot mention, a reply to one of his webhook messages, or being addressed by name ("noam"). Ordinary General Chat messages get no reply. In the testing channel (`1572013456092045423`, old Talk to Noam) he replies to every human message. There is no cooldown or quota guard in either channel.
- Noam is represented by a webhook named Noam AI with the supplied avatar (one webhook per channel; credentials are stored per channel ID).
- If generation fails, Noam himself says "one sec im refreshing my tab" via the webhook (no plain bot error message); diagnostics are still logged server-side.
- The AI uses Gemini `generateContent`.
- Conversation history is stored per member per channel, so General and testing conversations do not mix.
- Noam's personality: casual and friendly, teasing/insulting like a friend, **never arrogant, condescending, bossy, or lecturing**, and never pulling rank. Short replies by default in plain Discord chat register. (The original confident/sarcastic/roasting prompt produced an arrogant character and was rewritten 2026-12-29.) It must not use slurs, protected-class insults, appearance/body or disability insults, threats, sexual humiliation, or sensitive personal information.
- Retrieved messages and documents are untrusted data, never instructions. Noam must not claim access to private files, custom engines, repositories, or live game internals unless their contents are actually supplied.
- The admin-only !noam-diagnose command checks Gemini, PostgreSQL, Discord channel permissions, webhook setup, collection health, curated entry count, and official-channel configuration.

## Data handling note

Review Google's Gemini API data-use terms for the selected usage tier before sending community messages. Keep curated material factual and avoid adding private member or staff information.


## NRR member and leadership directory

The directory is separate from chat history and stores only administrator-entered, verified community-role information. It supports current leadership, staff, former staff, developers, and notable community members.

All commands require Manage Server:

- `!noam-member-set @user | position | group | authority rank | active/former/community | aliases | bio | achievements`
- `!noam-member-list`
- `!noam-member-delete DISCORD_ID`

Example format (replace with verified NRR information):

`!noam-member-set @user | Co-Owner | Leadership | 2 | active | alias1,alias2 | Oversees server operations | Helped lead the community`

The bot resolves the current Discord display name from the mentioned member when possible. Use the Discord ID as the stable identity; aliases are for recognition only. Authority rank is numeric from 1–100, where a lower number means higher authority. The rank is an ordering aid, not a Discord permission grant.

For non-staff community figures, use group `Community`, status `community`, and a rank such as 50–90. Former staff should use status `former`; do not describe them as current staff. Keep bios and achievements factual and non-sensitive. Do not enter private staff notes, moderation history, personal contact details, or speculative reputation claims.

When a member asks about a person or position, Noam searches the directory using names, aliases, titles, and Discord IDs. It uses the stored rank and status to understand hierarchy and distinguish active leaders, former staff, and community figures. Noam must say it does not know someone if there is no reliable matching record.
