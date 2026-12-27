# NRR Giveaways

A native giveaway system for NRR_DCbot. The feature is intentionally isolated in this directory and is being developed on `feature/giveaway-management`.

## Confirmed product decisions

- Only members with Discord Administrator permission may manage giveaways.
- Each giveaway chooses either weighted entries or unique-member entries.
- Announcement, winner DM, and ending messages are configurable per giveaway.
- PostgreSQL is the source of truth; no active giveaway state is kept only in process memory.
- Public giveaway posts and the private management dashboard use Discord Components V2.

## Data model

- `nrr_giveaways`: configuration, lifecycle state, public message reference, and winner IDs.
- `nrr_giveaway_entries`: one row per member per giveaway, with a bounded entry weight.
- `nrr_giveaway_audit`: management actions and structured details.

## Winner selection

Weighted mode treats each member's `entry_count` as their weight. Unique mode gives every participant exactly one ticket. Winners are selected without replacement using Node's cryptographic `randomInt`, so a member cannot win multiple slots in the same draw.

## Lifecycle

Giveaways move through `draft -> active -> ending -> ended`, or to `cancelled`. The intermediate `ending` state is a database claim that prevents two scheduler ticks or two staff actions from selecting winners twice. The scheduler and recovery path will be wired in the next implementation step.

## Planned dashboard pages

- Home
- Create giveaway
- Active giveaways
- Giveaway history
- Global defaults and logging settings

Creation settings include prize, duration, winner count, channel, host, entry mode, bonus entries, announcement and winner DM templates, role/message/boost requirements, winner roles, image, and accent color.
