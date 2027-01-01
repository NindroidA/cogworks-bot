# Cogworks Bot - CLAUDE.md

## Quick Reference
- **Stack**: Discord.js v14 + TypeScript + TypeORM + MySQL
- **Runtime**: Bun
- **Deployment**: Docker containers
- **Branches**: `main` (production)
- **Version**: 3.14.4 (see `package.json` — this line drifts; trust the package)

## Critical Rules

### Multi-Server Data Isolation
**CRITICAL**: All database operations MUST be guild-scoped to prevent cross-server data leaks.
- Every entity has a `guildId` column with index: `@Index(['guildId'])`
- Always filter queries by `guildId`: `await repo.find({ where: { guildId } })`
- Use helper from `src/utils/database/guildQueries.ts` for safe queries

```typescript
// CRITICAL BUG - Query matches user across ALL guilds
const archivedTicket = await archivedTicketRepo.findOneBy({ createdBy });

// CORRECT - Guild-scoped query
const archivedTicket = await archivedTicketRepo.findOneBy({ guildId, createdBy });
```

### Deletion Order: Discord First, Then DB
Always delete Discord objects before database records to prevent orphaned objects:
```typescript
import { verifiedChannelDelete, verifiedThreadDelete, buildErrorMessage } from '../utils';

// Delete Discord first → verify → then DB
const result = await verifiedChannelDelete(channel, { guildId, label: 'ticket channel' });
if (!result.success) {
  // Don't delete from DB — Discord object still exists
  await interaction.reply({ content: buildErrorMessage('Failed to delete the channel.') });
  return;
}
// Now safe to remove from DB
await repo.remove(entity);
```
- Helpers: `verifiedMessageDelete`, `verifiedChannelDelete`, `verifiedThreadDelete`, `verifiedMessageDeleteById`
- Each returns `{ success, alreadyGone, error? }` — "already gone" (10003/10008) counts as success
- `buildErrorMessage(msg)` appends a bug report link for unexpected failures
- Source: `src/utils/discord/verifiedDelete.ts`

## Architecture

### Layering rule

```
events ─┬─► utils ◄─┬─ commands/handlers
        │           │
        └─► entities (typeorm/) ◄────────┘
```

`events/*` and `commands/handlers/*` both depend on `utils/*` and `typeorm/entities/*`. Cross-cutting workflows (close ticket, archive application, XP config caching, etc.) belong in `utils`, not in a slash-command handler — both events and slash commands then call into the same util.

**Documented exception — dispatch:** the autocomplete + interaction-route dispatchers (`src/events/autocomplete.ts`, `src/events/ticket/interactionRoutes.ts`, `src/events/application/interactionRoutes.ts`, `src/events/typeFieldsInteraction.ts`, `src/events/applicationFieldsInteraction.ts`) DO import handler functions from `commands/handlers`. That's intentional — they exist precisely to route Discord interactions to the right per-command handler. Don't try to "fix" the dependency direction by moving handlers to utils; the per-command logic lives with its slash command builder, and the dispatcher is the bridge.

Entities never import from utils (the entity is the data shape; the runtime helper consumes the shape). If you find an entity importing a util-side type, the type belongs with the entity — see `typeorm/entities/ticket/routingTypes.ts` for the pattern.

### Command Handler Pattern
All commands follow this structure (see `src/commands/commands.ts`):
```typescript
// 1. Global rate limit check (30 cmd/min per user)
// 2. Guild validation
// 3. BotConfig check (except NO_CONFIG_ROUTES: /bot-setup, /bot-reset, /bot-health)
// 4. Route to handler in src/commands/handlers/
// 5. Record metrics: healthMonitor.recordCommand(commandName, executionTime, failed)
```

### Subcommand Group Pattern
Commands with many subcommands use **subcommand groups** (Discord limit: 25 per level):
```typescript
// Builder: /ticket type add, /ticket sla stats, /baitchannel escalation enable
builder.addSubcommandGroup(group => group.setName('type').setDescription('...').addSubcommand(...))

// Router: use getSubcommandGroup() + getSubcommand()
const group = interaction.options.getSubcommandGroup(true);
const subcommand = interaction.options.getSubcommand();
const handler = TICKET_GROUP_ROUTES[group]?.[subcommand];
```
Commands using groups: `ticket` (5 groups), `baitchannel` (6 groups), `application`, `event`, `announcement`, `automod`, `role`.

### Language System
Use centralized `lang` module (NOT hardcoded strings):
```typescript
import { lang } from '../utils';
lang.ticket.created;            // lang.<file>.<key>, mirroring src/lang/en/<file>.json
lang.ticket.setup.createTicket; // nested JSON objects are nested keys
```
Strings live in `src/lang/en/*.json`; add new user-facing text there. The `Language` type (`src/lang/types.ts`) is derived from those files, so a new key needs only the JSON edit (a new JSON file also needs one line in `src/lang/en/index.ts`). English is the only shipped locale. The locale machinery stays for future translations: a translation is a partial JSON set (only translated keys) plus one `LOCALE_REGISTRY` entry in `src/lang/index.ts`, and a Proxy falls back to English for everything else (`getGuildLang(guildId)` resolves a guild's locale; see `src/lang/TRANSLATING.md`). The `/bot-setup` Language button only shows when more than one locale is registered. Don't add untranslated copies of the English files.

`tests/unit/lang/keys.test.ts` scans `src/` for the keys the code reads (its header lists the patterns it follows) and fails on a read of a missing key, a key nothing reads, an `fmt` call whose params don't match the string's placeholders, a `.replace('{x}', …)` on a lang string, and a numbered `{0}` in the JSON. `deadKeys.allowlist.json` beside it is empty, so every key in `src/lang/en` must be read: delete or use a key the test reports as dead, never add one to the list.

Values go into a string through named placeholders: `"Tag **{tag}** added to {channel}."` is filled with `fmt(tl.add.success, { tag, channel })` (`src/lang/fmt.ts`, exported from `utils`), and the object's keys must be exactly the string's placeholders. Don't fill a lang string with `.replace('{x}', …)` and don't use numbered `{0}` placeholders: the key-check test fails on both.

### Error Handling
```typescript
// Pre-reply: log + send a user-facing error embed
await handleInteractionError(interaction, error, 'Custom context message');

// Post-deferReply cleanup: log only (caller follows up with editReply)
import { logHandlerError } from '../utils';
} catch (error) {
  logHandlerError('Memory tag-add', error, { guildId });
  await interaction.editReply({ content: tl.tags.add.error });
}

// For non-interaction code
const { category, severity } = classifyError(error);
logError({ category, severity, message: 'Description', error, context });

// User-facing errors with bug report link
import { buildErrorMessage } from '../utils';
await interaction.reply({ content: buildErrorMessage('Something went wrong.') });
```
- ErrorCategory: `DATABASE`, `PERMISSIONS`, `VALIDATION`, `CONFIGURATION`, `EXTERNAL_API`, `UNKNOWN`
- ErrorSeverity: `LOW`, `MEDIUM`, `HIGH`, `CRITICAL`
- `handleInteractionError` vs `logHandlerError`: the former logs AND replies with an error embed (use pre-reply); the latter logs only (use post-`deferReply` when the handler still wants to control its own `editReply` body).

**Modal Timeout Feedback** — Use `notifyModalTimeout(interaction)` in `awaitModalSubmit` catch blocks:
```typescript
const modal = await interaction.awaitModalSubmit({ time: 300_000 })
    .catch(async () => { await notifyModalTimeout(interaction); return null; });
if (!modal) return;
```

### Rate Limiting
Multi-level protection via `src/utils/security/rateLimiter.ts`:
```typescript
const key = createRateLimitKey.user(userId, 'ticket-create');
const check = rateLimiter.check(key, RateLimits.TICKET_CREATE);
if (!check.allowed) { /* deny */ }
```

### Permission Validation
Prefer the `guard*` wrappers from `utils/interactions` over the raw `require*` validators — they reply ephemerally and return `{ allowed }` in one line. Use feature-scoped guards when the action is in the `FEATURES` catalog (see `src/utils/validation/featurePermission.ts`); reserve `guardAdmin` / `guardOwner` for meta-features (`/bot-setup`, `/bot-reset`, `/bot-health`, `/data-export`, `/status`).

```typescript
import { guardAdmin, guardOwner, guardFeatureAccess, guardFeatureRateLimit } from '../utils';

// Admin (legacy / meta-features)
const guard = await guardAdmin(interaction);
if (!guard.allowed) return;

// Bot owner only (status commands, dev tools)
const guard = await guardOwner(interaction);
if (!guard.allowed) return;

// Feature-scoped — preferred for anything in FEATURES
const guard = await guardFeatureAccess(interaction, 'tickets', 'manage');
if (!guard.allowed) return;

// Feature + rate limit (drop-in for guardAdminRateLimit)
const guard = await guardFeatureRateLimit(interaction, 'tickets', 'manage', {
  action: 'ticket-create',
  limit: RateLimits.TICKET_CREATE,
});
if (!guard.allowed) return;
```

Levels: `'use'` (read-only / view), `'manage'` (mutate config / per-item CRUD), `'admin'` (GDPR-scoped or destructive). Higher levels satisfy lower ones. Unconfigured guilds fall back to admin-only via `hasFeatureAccess`. Raw validators (`requireAdmin`, `hasRole`, `hasPermission`, `hasAnyPermission`, `requireBotOwner`) are still exported but should be reserved for cases the wrappers don't cover (e.g. permission overwrite assembly, non-interaction code paths).

### Input Sanitization
Use helpers from `src/utils/validation/inputSanitizer.ts`:
```typescript
import { sanitizeUserInput, escapeDiscordMarkdown, validateSnowflake, truncateWithNotice } from '../utils';

const clean = sanitizeUserInput(rawInput, { escapeMarkdown: true, maxLength: 2048 });
```
**Decision Framework:**
- User content displayed as-is in its own section → NO escaping
- User content inserted WITHIN a markdown structure → Escape
- User content used in embed fields → No escaping (Discord handles it)

### Constants Module
All magic numbers centralized in `src/utils/constants.ts`:
```typescript
import { CACHE_TTL, INTERVALS, RETENTION_DAYS, MAX, TEXT_LIMITS } from '../utils';
```

### Shared REST Client
```typescript
import { CLIENT_ID, getRest } from '../utils/restClient';
await getRest().put(...); // lazy — constructs the REST client on first call
```

### Lazy Repository Pattern
Use `lazyRepo()` for deferred repository initialization (avoids accessing DataSource before it's ready):
```typescript
import { lazyRepo } from '../utils/database/lazyRepo';
const ticketRepo = lazyRepo(TicketConfig);
// Use ticketRepo like AppDataSource.getRepository(TicketConfig) — same API
```
Existing modules use it at module scope; new modules shouldn't, because the cached repository breaks test isolation (see Testing).

### Interaction Helpers
Standardized patterns for common Discord interaction flows (`src/utils/interactions/`):
```typescript
import { guardAdminRateLimit, awaitConfirmation, showAndAwaitModal, RateLimits, TIMEOUTS } from '../utils';

// Combined admin + rate limit guard (replaces 8-12 lines of boilerplate)
const guard = await guardAdminRateLimit(interaction, {
  action: 'ticket-create',
  limit: RateLimits.TICKET_CREATE,
  scope: 'user', // or 'guild', 'userGuild'
});
if (!guard.allowed) return;

// Standardized confirm/cancel button flow
const result = await awaitConfirmation(interaction, {
  message: 'Delete this item?',
  confirmStyle: ButtonStyle.Danger,
});
if (!result) return; // cancelled or timed out
await result.interaction.editReply({ content: 'Deleted!' });

// Modal show + await + timeout notification
const submit = await showAndAwaitModal(interaction, modal);
if (!submit) return; // timed out, user notified automatically
```

### Client-Attached Managers
BaitChannelManager and StatusManager are attached to the Discord client via `ExtendedClient`:
```typescript
import type { ExtendedClient } from '../types/ExtendedClient';
const { baitChannelManager, statusManager } = client as ExtendedClient;
```

### Health Check & Repair (`/bot-health`)
`/bot-health check` reports what's wrong with a guild's saved settings; `/bot-health repair` fixes what it safely can. Engine: `src/utils/health/`. Command: `src/commands/handlers/botHealth/` (`target.ts` holds the owner `guild-id` lookup and the rate-limit slots). Dashboard endpoints: see **Bot health** under Internal API below.

**Checks** (`health/checks/<feature>.ts`, collected in `registry.ts`; the runner never writes):
- `defineCheck({ id, system, entities, names, isConfigured?, restPriority? }, (ctx, emit) => findings)`. `emit(name, severity, repair, at)` builds the finding `<id>.<name>`. Severity: `block` (feature broken), `degraded` (partly broken), `cosmetic` (hygiene). Repair class: `auto` (deterministic, loses nothing), `confirm` (the admin picks it in the preview), `manual` (the text says what to do).
- `CheckContext` (`context.ts`): the runner loads each declared entity once per run with a guild-scoped `find` (new entities go in `HEALTH_ENTITIES`). `rowsOf(ctx, entity)` throws for an undeclared entity or a failed load, and the check becomes a single `<id>.error` finding. Discord REST lookups go through `ctx.rest`, one budget per run (`HEALTH_REST_BUDGET`: 4 at a time, 5 s each, 60 calls, optional per-label cap); a skipped call is listed in `report.notChecked`. `restPriority: 'low'` runs a check with only cosmetic lookups last.
- `refs.ts` classifies a reference as `ok`, `missing`, `inaccessible` or `unknown` (5xx, 429, timeout, guild unavailable). **Only `missing` is proof**, so emit `auto`/`confirm` only on it. Roles and non-thread channels resolve from the guild cache (a miss is proof while the guild is available). An id that may be an archived thread needs `mayBeThread` plus a `ctx.rest` lookup (`checks/refHelpers.ts`: `threadStatus` and `messageStatus`, which only call Discord in deep mode). Never decide with `safeChannelFetch`, which returns null on any error (no access would read as deleted), and never use `client.channels.fetch`.

**Repair pipeline** (`health/repair/`): planner → applier → store.
- `planRepairs(report, ctx, { keys?, classes? })` (`planner.ts`) is a dry run over the rows the check loaded (`runHealthCheckWithContext` returns them). It never writes or mutates `ctx`, and returns `fixes` (the preview), `steps` (writes) and `unsupported` (with a reason). All fixes on one row merge into one step, a delete absorbs that row's sets, and a parent delete absorbs its children's steps (menu → options, memory forum → items and tags). Fixes are picked by `findingKey` (`keys.ts`: sha1 of code, target and sorted params), which stays stable across re-checks. The command re-plans the picked keys on the preview's rows; the API always re-checks first.
- Each row step carries a `guard`: the loaded value of every column it changes, plus the columns it depends on. `applyRepairPlan` (`applier.ts`) takes the per-guild in-process lock (`lock.ts`; `RepairBusyError`; one process, no sharding, shared by the command and the API) and runs sets → deletes → inserts → commands. Right before each write, `verifyProof` (`verify.ts`) re-proves that the step's channel, role, thread or message is still `missing`: `ok` gives `skipped-not-missing`, and anything else gives `skipped-unverified` with no write. A failed step is recorded and the rest still run. If anything applied, the guild caches, bait caches and the command refresh are flushed once. Then one audit row goes to the target guild (`command:bot-health:repair` or, from the API, `bot-health.repair`).
- `store.ts` writes only while the guard still holds. Scalar guards become one conditional UPDATE/DELETE (null → `IsNull()`; 0 rows affected → `stale` or `gone`). JSON guards, cascades and `ReactionRoleOption` (no guildId; owned through its menu) run in a transaction with `SELECT … FOR UPDATE` and `isDeepStrictEqual`. A where without `guildId`, or an empty guard, throws. Inserts are insert-ignore (`exists`).
- Saved memory text has no other copy, so memory deletes (`memory.forum.missing`, `memory.item.thread_missing`, `memory.item.orphan`) are always `confirm`, even where the check rates them auto.

**Shared cleanup patches.** `src/utils/cleanup/refPatches.ts` holds the pure per-entity patch for a deleted channel, role, message or thread (`REF_PATCHES[kind][entity](row, id)`). The delete-event cleaners (`refCleaners.ts`) and the ref repairs both apply it, so an event and a repair fix a reference the same way. Change that behaviour there, once.

**Adding a check:** write it with `defineCheck` in the feature's module (a new module also goes into `CHECKS` in `registry.ts`). Add `findings["<id>.<name>"]` and `findings["<id>.error"]` to `src/lang/en/health.json`. `registry.test.ts` requires one string per code and no extras, each a full sentence; `.error` strings end "Try again later."; `/command option:` mentions must exist; and no string may promise a repair, because fix marks come from the plan. The first check for a system makes it a `system` choice: add the system to `HealthSystem`/`HEALTH_SYSTEMS` if it's new, take it off `HEALTH_SYSTEMS_NOT_CHECKED` (`systems.ts`), and give it a `command.systems` label. That changes the slash command, so regenerate the contract. Test with `makeCheckContext` and `makeFakeGuild` (`tests/helpers`).

**Adding a repair:**
- For a deleted object, reuse or add its patch in `REF_PATCHES`, then add a `ref(kind, entity, fields, { proof?, confirm?, keeps? })` entry to `REF_REPAIRS` (`refRepairs.ts`). `fields` limits which columns it may change; use `proof: 'thread'` when the id may be an archived thread.
- For anything else, add an entry to `FIELD_REPAIRS` (`fieldRepairs.ts`): a row patch (`setTo`, `deleteRow` or `{ entity, fields, guards?, patch }`), an insert, or the `registerGuildCommands` command.
- Either way, add the label as `repair.actions.<code>` in `health.json` (read via `repairLabel`). Then list the code in `tests/unit/utils/health/repair/coverage.test.ts`: every code a check emits as auto or confirm goes in `REPAIRABLE_TODAY` and needs an action or a `DEFERRED` entry, every action needs a label, and every label needs an action. Add a planner case, and for field repairs a round trip in `fieldRepairs.test.ts` (plan → apply on `makeRepairDb` → re-check → finding gone).

**Rate limits:** `BOT_HEALTH_ACTIONS` (`rateLimiter.ts`) names the per-guild slots that the command and the internal API share: check 1/min, deep 1/10 min, repair 5/hour (a deep repair also takes the deep slot). The bot owner bypasses them in the command. A run whose check fails gets its slots back (`rateLimiter.refund`).

**Not automated yet, on purpose:**
- The `DEFERRED` codes: `*.panel.message_missing` (re-posting is a Discord action), custom-field input problems (`too_many_fields`, `field_*`), `memory.tag.duplicate` and `memory.tag.not_in_forum`.
- Discord changes: registering commands is the only Discord action a repair takes.
- The bait channel, which has no checks yet.
- Still open (tracked in #94): an archive-tag backfill repair that retires `/migrate`; a `GuildPermission` cleaner in `roleDelete` (until then, the repair removes grants for deleted roles); and the dashboard health page.

## Database

### TypeORM Patterns
```typescript
@Entity({ name: 'tickets' })
@Index(['guildId', 'status'])
export class Ticket {
    @PrimaryGeneratedColumn()
    id: number;

    @Column()
    guildId: string;  // REQUIRED on all multi-guild entities
}
```

### Data Source Access
```typescript
import { AppDataSource } from '../typeorm';
const repo = AppDataSource.getRepository(Ticket);
```

### All Entities
```
src/typeorm/entities/
├── AuditLog.ts           # Dashboard action audit log (90-day TTL)
├── BotConfig.ts          # Per-guild bot configuration
├── GuildPermission.ts    # Feature-based permission overrides (v3.1.3)
├── SetupState.ts         # Persistent setup dashboard state (v3)
├── StaffRole.ts          # Staff/saved roles (table: staff_roles)
├── UserActivity.ts       # User activity tracking
├── analytics/            # AnalyticsConfig, AnalyticsSnapshot
├── announcement/         # AnnouncementConfig, AnnouncementLog, AnnouncementTemplate
├── application/          # ApplicationConfig, ArchivedApplicationConfig, Position, Application, ArchivedApplication
├── bait/                 # BaitChannelConfig, BaitChannelLog, BaitKeyword, JoinEvent, PendingAction, IdempotencyKey
├── event/                # EventConfig, EventTemplate, EventReminder
├── import/               # ImportLog
├── memory/               # MemoryConfig, MemoryItem, MemoryTag
├── onboarding/           # OnboardingConfig, OnboardingCompletion
├── reactionRole/         # ReactionRoleMenu, ReactionRoleOption (CASCADE)
├── rules/                # RulesConfig
├── shared/               # CustomInputField (interface, not an entity)
├── starboard/            # StarboardConfig, StarboardEntry
├── status/               # BotStatus (singleton, PrimaryColumn id=1), StatusIncident
├── ticket/               # TicketConfig, ArchivedTicketConfig, Ticket, ArchivedTicket,
│                         #   CustomTicketType, UserTicketRestriction
└── xp/                   # XPConfig, XPUser, XPRoleReward
```

### Library versions held back
**mysql2 stays at `~3.25.0`.** From 3.26.0 on, mysql2 won't fetch the server's public key over a connection without TLS. A `caching_sha2_password` user (the MySQL 8 default) then can't log in (`PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`). MySQL caches recent logins, so the deploy still looks healthy and the bot loses its database after the next MySQL restart. Before raising the range, choose how the bot logs in (`ssl`, `serverPublicKey` or `allowPublicKeyRetrieval` in the DataSource's `extra`) and test it right after a MySQL restart.

**discord.js stays at `~14.27.0`.** From 14.29.0 on, a full reconnect (not a resume) emits `guildDelete` for every cached server that is missing from Discord's list, and drops it from `client.guilds.cache`. 14.28.x doesn't do this. `src/events/guildDelete.ts` no longer deletes data on that event alone (see GDPR Compliance), but two background jobs would still treat the server's channels as gone: ticket auto-close (`src/utils/ticket/autoClose.ts`) and event reminders (`src/utils/event/reminderChecker.ts`). Before going to 14.29 or later, make both skip a server that isn't in `client.guilds.cache`, as `src/utils/baitChannel/weeklySummary.ts` does.

Both holds also have an `allowedVersions` rule in `renovate.json`.

### Migrations
In **dev** mode (`RELEASE=dev`), `synchronize: true` auto-syncs. In **prod**, `migrationsRun: true` runs pending migrations.
```bash
bun run migration:generate src/typeorm/migrations/$(date +%s)000-DescriptiveName
bun run migration:run
bun run migration:revert
```

### Legacy Data Migrations
Application-level migrations run on startup for semantic data transforms:
```typescript
import { LegacyMigrationRunner } from '../utils/database/legacyMigration';
const runner = new LegacyMigrationRunner({ concurrency: 5 });
runner.register(myMigration);
await runner.runAll(guildIds);
```

## Development

### Environment Variables
- `RELEASE=dev` → `DEV_BOT_TOKEN` + `DEV_CLIENT_ID` (separate bot)
- `RELEASE=prod` → `BOT_TOKEN` + `CLIENT_ID` (production)
- `MYSQL_DB_HOST` / `MYSQL_DB_PORT` / `MYSQL_DB_USERNAME` / `MYSQL_DB_PASSWORD` / `MYSQL_DB_DATABASE` — DataSource connection
- `MAINTENANCE_MODE=true` — Lightweight mode, no DB, replies with maintenance message (see `src/maintenance.ts`)
- `BOT_OWNER_ID` — Required for `/status` commands
- `DEV_GUILD_ID` — Skips API webhooks and join velocity for this guild
- `COGWORKS_INTERNAL_API_TOKEN` — Bearer token for internal API
- `BOT_INTERNAL_PORT` — Internal API port (default: 3002)
- `BOT_INTERNAL_HOST` — Interface the internal API + health server bind to (default `0.0.0.0`; `127.0.0.1` recommended once ninsys-api is confirmed to reach the bot via localhost with host networking)
- `HEALTH_PORT` — Health server port
- `APPEAL_HMAC_SECRET` — 32+ byte random secret (v3.2.0). Required only when any guild has `BaitChannelConfig.enableAppealLink=true`; signed appeal URLs are silently omitted from DMs when missing.
- `ERROR_WEBHOOK_URL` / `ERROR_REPORTING_ENABLED` — Discord error-reporter webhook (v3.1.1; default on in prod, off in dev)
- `STATUS_CHANNEL_ID` — Channel for the status manager's persistent embed
- `MEMORY_ALERT_CHANNEL_ID` — Memory watchdog alert channel (falls back to `STATUS_CHANNEL_ID`); tunables: `MEMORY_WARN_HEAP_PCT`, `MEMORY_CRIT_HEAP_PCT`, `MEMORY_MAP_WARN_SIZE`
- `MEMORY_THRESHOLD_MB` — Health-check memory threshold (healthMonitor/healthServer, default 512)
- `API_URL` — External dashboard API endpoint (apiConnector + guild webhooks)
- `COGWORKS_API_TOKEN` — Bearer secret apiConnector sends to ninsys-api (must match ninsys-api's). Unset → deprecated fallback to the Discord bot token, with one startup warning
- `DASHBOARD_URL` — Base URL for user-facing dashboard links (`/dashboard` command, profile embeds)
- `NODE_ENV` — Log level / file logging / colorization (enhancedLogger)

### Build & Run
```bash
bun run dev        # Development with watch mode
bun run build      # Compile TypeScript to dist/
bun run start      # Production: run directly with Bun
bun test           # Unit tests (Bun test runner)
```

### Linting & Formatting (Biome)
```bash
bun run check      # Lint + format check (CI-friendly)
bun run check:fix  # Lint + format with auto-fix
```
Config: `biome.json` — single quotes, semicolons, trailing commas, 120 char line width.

### Docker
```bash
docker build -t cogworks-bot .
docker compose up -d
docker compose logs -f cogworks-bot
```

### Health Monitoring
```typescript
healthMonitor.initialize(client);
healthServer.start(HEALTH_PORT);
// GET /health, /health/ready, /health/live
```

### Enhanced Logging
```typescript
import { enhancedLogger, LogCategory } from './utils';
enhancedLogger.info('Bot started', LogCategory.SYSTEM, { guilds: count });
enhancedLogger.error('Query failed', error, LogCategory.DATABASE);
```
Categories: `SYSTEM`, `DATABASE`, `COMMAND_EXECUTION`, `ERROR`, `API`, `SECURITY`, `GUILD_LIFECYCLE`, `RATE_LIMIT`, `PERMISSION`, `PERFORMANCE`

## File Organization

### Directory Structure
```
src/
├── commands/
│   ├── builders/           # SlashCommandBuilder definitions
│   ├── handlers/           # Command execution logic (grouped by feature)
│   │   ├── analytics/      # /analytics command: overview, growth, channels, hours, setup
│   │   ├── announcement/   # handler, setup, templates
│   │   ├── application/    # applicationSetup, applicationFields, applicationPosition
│   │   ├── archive/        # cleanup (export + delete archived data)
│   │   ├── baitChannel/    # setup, detection, keywords, stats, settings, etc.
│   │   ├── botHealth/      # /bot-health check + repair: target (owner guild-id, rate-limit slots), render (summary, pages, fix marks, JSON export), repair + repairRender (preview, confirm menu, results)
│   │   ├── botSetup/       # Unified setup dashboard (v3)
│   │   │   ├── index.ts          # Dashboard controller
│   │   │   ├── setupDashboard.ts # Embed builder + state detection
│   │   │   └── systemFlows.ts    # Per-system auto-create + config flows
│   │   ├── contextMenus/   # Right-click context menu commands
│   │   ├── dev/            # devSuite, devTest, scaffold, workflows
│   │   ├── memory/         # add, capture, update, delete, tags, manageTags, setup
│   │   ├── reactionRole/   # create, add, remove, edit, delete, list, validate
│   │   ├── rules/          # setup
│   │   ├── shared/         # fieldManagerCore (generic field management)
│   │   ├── ticket/         # typeAdd, typeEdit, workflow, emailImport, setup, etc.
│   │   ├── botReset.ts     # Factory reset with archive + cleanup
│   │   └── ...
│   ├── commands.ts         # Central routing hub
│   └── commandList.ts      # Command registration list
├── events/                 # Discord event handlers
│   ├── channelDelete.ts    # Thin wrapper: cleanChannelRefs + command refresh
│   ├── messageDelete.ts    # Thin wrapper: bait handleMessageDelete + cleanMessageRefs
│   ├── roleDelete.ts       # Thin wrapper: cleanRoleRefs
│   ├── threadDelete.ts     # Thin wrapper: cleanThreadRefs
│   ├── guildDelete.ts      # GDPR: full data purge, once Discord confirms the bot left
│   └── ...
├── lang/                   # en/*.json strings, derived Language type, fmt()
├── typeorm/
│   ├── entities/           # Database models (see entity list above)
│   ├── migrations/         # TypeORM migrations
│   └── index.ts            # DataSource configuration
├── utils/
│   ├── analytics/          # activityTracker, snapshot query helpers
│   ├── announcement/       # preview builders, send orchestration
│   ├── api/                # Internal API server, router, handlers, guildWebhook, helpers
│   ├── application/        # closeWorkflow (archiveAndCloseApplication)
│   ├── archive/            # archiveExporter (export + delete archived data)
│   ├── automod/            # automod rules + feature setup
│   ├── baitChannel/        # BaitChannelManager + whitelist + keyword helpers
│   ├── cleanup/            # refCleaners (per-entity config cleanup for deleted channels/roles/messages/threads), refPatches (the pure per-entity patches they apply)
│   ├── database/           # guildQueries, logCleanup, legacyMigration, lazyRepo, statusFlip, configCache
│   ├── discord/            # verifiedDelete (deletion with verification + bug report)
│   ├── health/             # /bot-health engine: checks/, runner, context (row loader, REST budget), repair/ (planner, applier, store, lock, verify, ref + field repair tables)
│   ├── event/              # event template + reminder helpers
│   ├── import/             # mee6 / bot-import helpers (some deferred)
│   ├── interactions/       # guardHelper, confirmHelper, modalHelper (standardized patterns)
│   ├── memory/             # threadHelpers (memory starter-message clamp, archived-thread tag edits)
│   ├── monitoring/         # enhancedLogger, healthMonitor, healthServer, memoryWatchdog, errorReporter
│   ├── offboarding/        # archiveCompiler, messageCleanup (for bot-reset), guildLeaveCheck (for guildDelete)
│   ├── onboarding/         # onboarding flow helpers
│   ├── reactionRole/       # menu + option persistence helpers
│   ├── rules/              # rulesCache (invalidateRulesCache lives here — v3.1.6)
│   ├── security/           # rateLimiter
│   ├── setup/              # channelCreator, channelDefaults, channelFormatDetector, configStatusEmbed
│   ├── status/             # statusManager (client-attached)
│   ├── ticket/             # autoClose, slaChecker, smartRouter, closeWorkflow, claimAndArchive, builtinTypes, transcriptBuilder, transcriptPoster
│   ├── validation/         # permissionValidator, featurePermission, inputSanitizer, validators
│   ├── workflow/           # cross-feature workflow helpers
│   ├── xp/                 # xp calc + role reward helpers
│   ├── apiConnector.ts     # External API client (dashboard sync)
│   ├── collectors.ts       # createButtonCollector, createSelectMenuCollector
│   ├── colors.ts           # Brand color constants
│   ├── constants.ts        # CACHE_TTL, INTERVALS, RETENTION_DAYS, MAX, TEXT_LIMITS
│   ├── emojis.ts           # Emoji constants
│   ├── errorHandler.ts     # classifyError, handleInteractionError
│   ├── fetchAllMessages.ts # fetchMessagesAsTranscript (v3.1.8)
│   ├── forumTagManager.ts  # ensureForumTag helpers
│   ├── time.ts             # sleep, toUnixSeconds, nowUnixSeconds (v3.11.1)
│   ├── modalComponents.ts  # Shared modal field helpers
│   ├── profileFunctions.ts # Per-request performance profiling
│   ├── reactionCooldown.ts # Reaction add throttling
│   ├── restClient.ts       # Shared REST client (lazy getRest)
│   ├── types.ts            # Shared TS interfaces
│   └── index.ts            # Barrel (keep imports direct inside utils/ to avoid cycles)
└── index.ts                # Main entry point
```

### Auto-Channel Creation System (v3)
When users choose "Create Channels For Me" in bot-setup, channels are auto-created with guild format matching:
- **Config file**: `src/utils/setup/channelDefaults.ts` — editable names, emojis, types per system
- **Creator**: `src/utils/setup/channelCreator.ts` — creates categories + channels at bottom of server
- **Format detector**: `src/utils/setup/channelFormatDetector.ts` — detects emoji/casing/separator patterns
- **System flows**: `src/commands/handlers/botSetup/systemFlows.ts` — full setup (channels + embeds + tags)

### Delete Event Handlers
Automatic config cleanup when Discord objects are deleted. The per-entity cleaner tables live in `src/utils/cleanup/refCleaners.ts`; the event files are thin wrappers:
- `channelDelete` → `cleanChannelRefs` — 15 cleaners: clears references in 13 config entities (TicketConfig, BaitChannelConfig, StarboardConfig, XPConfig, etc.) and closes open Tickets/Applications in the channel; the event then calls `requestGuildCommandRefresh`
- `messageDelete` and `messageDeleteBulk` → `cleanMessageRefs` — clears tracked messageIds in 8 entities (each cleaner capped at 10 s)
- `roleDelete` → `cleanRoleRefs` — clears role references in 10 entities (BotConfig, RulesConfig, ReactionRoleOption, StaffRole, TicketConfig, etc.)
- `threadDelete` → `cleanThreadRefs` — deletes orphaned MemoryItems

Most cleaners get their change from the pure patch for their entity in `src/utils/cleanup/refPatches.ts` (`REF_PATCHES[kind][entity](row, id)` → `null`, `{ set }` or `{ remove: true, cascade? }`; it never mutates the row) and keep only the query, write, cache flush and log; bait, event, analytics, the rules role and ticket routing rules still mutate inline. Keep `refPatches.ts` free of repositories, caches and the logger. Each runner uses `Promise.allSettled` and logs a failure under the cleaner's name. Cleaners call `AppDataSource.getRepository` on every run (no module-scope `lazyRepo`), which is the seam the event suites patch.

### Bait Channel Subsystem (v3.2.0)
Honeypot moderation engine. Per-message flow:

```text
messageCreate
  → BaitChannelManager.handleMessage
  → analyzeSuspicion (15-flag scoring, 0-100)
  → contentBurstDetector.recordMessage  (cross-channel; +30 if bursting)
  → grace period setTimeout OR executeAction immediately
  → executeBanAction(opts, idempotencyRepo)
      ↳ INSERT IGNORE into idempotency_keys (dedup)
      ↳ guild.bans.create(userId, {deleteMessageSeconds, reason})  [REST]
      ↳ retryQueue.enqueue on 'queued'  /  dead-letter after 3 attempts
  → raidModeManager.recordTrigger (sticky lockdown if N actions in M sec)
  → sendDmNotification (5s race; DmResult.failureReason)
  → logToChannel (owner-DM fallback on failure)
  → logAction (persist BaitChannelLog row with audit columns)

GuildAuditLogEntryCreate event (separate)
  → confirmSelfAction: patch BaitChannelLog.discordAuditLogId + actionConfirmedAt
  → handleModSupersedes: cancel pending_actions + write idempotency key + mark log 'superseded-by-mod'
  → handleUnban: patch BaitChannelLog.unbannedAt / unbannedBy
```

Module map (`src/utils/baitChannel/`):
- `baitChannelManager.ts` — orchestrator; per-guild config cache; grace timers
- `channelList.ts` — `getBaitChannelIds`/`setBaitChannels`: single owner of the `channelIds`/legacy `channelId` column pair (v3.15.3) — all list reads/writes go through these; the raw legacy column is read directly only as the warning-banner home
- `banExecutor.ts` — REST executor + idempotency claim (use this, never `member.ban()` directly)
- `auditReason.ts` — structured `cogworks:bait score=N ch=#X flags=[…]` reason
- `retryQueue.ts` — 5s/30s/5min backoff + dead-letter; orphaned grace row sweep
- `raidModeManager.ts` — sticky lockdown; `enterRaidMode` / `releaseRaidMode` / `getStatus`
- `contentBurstDetector.ts` — same-content-in-N-channels in M sec
- `appealToken.ts` — HMAC-SHA256 signed appeal URLs (requires `APPEAL_HMAC_SECRET`)
- `joinVelocityTracker.ts`, `urlAnalyzer.ts`, `usernameAnalyzer.ts` — pre-v3.2.0 helpers

Required intent: `GatewayIntentBits.GuildModeration` for `auditLogEntryCreate`.

### Forum Tag System
Forum tags should **accumulate**, not replace:
```typescript
const existingTags = thread.appliedTags || [];
const mergedTags = [...existingTags, newTagId];
thread.edit({ appliedTags: mergedTags });
```

### Internal API (v3.0.0)
HTTP server on port 3002 for dashboard. Auth: Bearer token with timing-safe comparison.
- Pattern: `POST /internal/guilds/:guildId/<feature>/<action>`
- Handlers: `src/utils/api/handlers/` — tickets, applications, announcements, memory, rules, reactionRoles, guilds, config, setup, analytics, baitChannel, commands, maintenance, permissions, status, botHealth
- Route keys that start with `/internal/` are top-level (`GET /internal/guilds`, `GET /internal/health`); every other key is guild-scoped, reachable only as `/internal/guilds/:guildId/<key>` after the bot-in-guild check. A guild handler's `guildId` comes from the path: never read one from the body.
- **Bot health** (`botHealthHandlers.ts`, the dashboard side of `/bot-health`). Every fresh check takes a per-guild slot under `BOT_HEALTH_ACTIONS` (`rateLimiter.ts`, shared with the command), and a slot is refunded when what it paid for didn't run:
  - `GET /internal/guilds/:guildId/bot-health/report?system=&deep=0|1` → `{ report, plan: { fixes, unsupported } }`. Each finding gains `key`, `text` (Discord markdown), `fixable` and `label`; a fix's change value longer than 200 characters of JSON arrives cut off with `…` (`utils/health/repair/serialize.ts`). Cached 60 s per (guild, system, deep), 200 reports at most; a repair drops the guild's reports, and a check that started before it is never cached. An uncached deep check takes the deep slot (429 when refused).
  - `POST /internal/guilds/:guildId/bot-health/repair` `{ keys?, auto?, dryRun?, system?, deep?, triggeredBy }` always checks afresh and plans `keys` plus, with `auto`, every automatic fix *that* check finds; send `keys` to apply exactly what was previewed. `dryRun` takes the check slot (1/min) and returns the `steps` (before/after), writing nothing. Otherwise `triggeredBy` (a user id) is required: it takes a repair slot (kept when there was nothing to write), applies with source `dashboard` under the guild's repair lock (409 while one runs), and returns `results`, `counts`, the re-checked `report` and `plan` (null when that check failed) and `keysNotFound`. A deep POST also takes the deep slot unless the API took it within the slot's window, so a deep report, deep dry run and deep repair cost one deep slot; the check after a repair runs deep only while the deep slot is free.
- **Body field validation**: Use helpers from `src/utils/api/helpers.ts` — never use `as string` casts on `body` fields:
```typescript
import { requireString, optionalString, requireNumber, optionalNumber, requireBoolean, optionalStringArray } from '../helpers';

const channelId = requireString(body, 'channelId');    // throws 400 if missing/not string
const color = optionalString(body, 'color') ?? '#5865F2'; // undefined if absent, 400 if wrong type
const triggeredBy = optionalString(body, 'triggeredBy');   // for audit logs
```

## Common Pitfalls

### Don't
- Hardcode strings (use `lang` module)
- Query without `guildId` filter (causes data leaks)
- Delete DB record before Discord object (use verified deletion helpers)
- Replace forum tags (use tag accumulation pattern)
- Use deprecated `ephemeral: true` (use `flags: [MessageFlags.Ephemeral]`)
- Use `requireAdmin()` with truthy check (use `.allowed` property)
- Use raw `requireAdmin`/`requireBotOwner` and format your own reply (use `guardAdmin`/`guardOwner` wrappers — same shape, one line)
- Use `guardAdmin` when the action is in the `FEATURES` catalog (use `guardFeatureAccess`/`guardFeatureRateLimit` so the webapp permission UI is load-bearing)
- Create new REST instances (use shared `getRest()` from `restClient.ts`)
- Use `as string` casts on API request body fields (use `requireString`/`optionalString` from `api/helpers`)
- Write manual `requireAdmin` + `rateLimiter.check` boilerplate (use `guardAdminRateLimit` from `utils/interactions`)
- Swallow errors silently with `catch {}` (at minimum log with `enhancedLogger`)
- Use deprecated `fetchReply: true` (use `withResponse: true`)
- Use `member.ban()` / `member.kick()` directly in bait paths (use `executeBanAction()` from `utils/baitChannel/banExecutor.ts` — REST-based, idempotent, leave-tolerant. v3.2.0+)
- Add new bait actions outside `executeAction` / `executeBanAction` (bypasses idempotency key + retry queue, breaks audit-log correlation)

### Do
- Use `claimAndArchiveTicket()` (`utils/ticket/claimAndArchive`) for Discord-side ticket closes; it wraps `archiveAndCloseTicket()` (`utils/ticket/closeWorkflow`) with `claimClose`/`releaseClose`, so a failed archive reverts the status instead of stranding the ticket
- Use `verifiedChannelDelete`/`verifiedThreadDelete` for Discord deletions
- Use `buildErrorMessage()` for user-facing error messages
- Fetch repositories lazily: `AppDataSource.getRepository` inside the function in new modules (existing modules keep their module-scope `lazyRepo()`)
- Use `MessageFlags.Ephemeral` for error/info replies
- Record command metrics with `healthMonitor.recordCommand()`
- Import from `src/utils/index.ts` barrel (exports all utilities)
- Use `import type` for types that could cause circular dependencies
- Use constants from `src/utils/constants.ts` instead of magic numbers
- Use `isValidSnowflake()` from `api/helpers` for snowflake validation (single source of truth)

## Testing

- Runner: `bun test` (no separate config or preload — `tests/setup.ts` exists but is not wired).
- Run: `bun test` or `bun run test:watch`
- Tests: `tests/unit/` — commands, contract, events, handlers, utils (plus `tests/integration/` and `tests/manual/`)
- Imports: use `from 'bun:test'` (NOT `from '@jest/globals'` — Jest was removed in v3.1.35).
- Mocking: prefer hand-rolled fakes / `mock.module(...)` from `bun:test`. `jest.fn()` / `jest.spyOn()` work via Bun's compatibility shim. `jest.mock()` is NOT supported — use `mock.module()` instead.
- **Gate**: everything below must be green before a PR goes up (CI runs the same checks):
  ```bash
  bun install --frozen-lockfile && bun run test && bun run check && bun run build && bun run build:contract && bun run check:contract && bun run check:changelog
  ```
  `check:contract` passes only after the regenerated `contract/cogworks-contract.json` is committed. Don't pipe test output through `head`/`grep` in a way that hides a failing exit code.
- **Bun is pinned to 1.4.5 in four places that move together:** both `FROM` lines of the `Dockerfile` (what production runs), `bun-version` in `.github/workflows/ci.yml` and `constraints.bun` in `renovate.json`. A Renovate PR titled `[security]` for Bun changes `ci.yml` only, so the live bot would stay on the old version: change the Dockerfile too. Bun 1.3 read the real clock inside fake-timer callbacks and blocked deep imports (`typeorm/util/...`). 1.4.5 does neither, but keep injecting `now` into date logic and keep deep imports out.
- **`lazyRepo` caches the first repository it sees, across test files.** A module-scope `lazyRepo` keeps whichever fake the first suite patched into `AppDataSource.getRepository`. Suites that drive such a module share one stub per entity and swap its behaviour (`tests/helpers/sharedBotConfigRepo.ts` for BotConfig). New modules don't add a module-scope `lazyRepo`: call `AppDataSource.getRepository` inside the function, or take the repository as a parameter.
- **`mock.module` is process-wide.** A new module shouldn't top-level import modules that other suites mock: the cache modules (`rulesCache`, `menuCache`, and `offboarding/guildCaches`, which pulls them in), `setup/commandGating` and `api/handlers/auditHelper`. Load them lazily with `await import(...)` and let tests inject fakes (see `withDefaults` in `utils/health/repair/applier.ts`).
- **File order:** some suites fail under `bun test --randomize`, even on clean main (#62). CI's fixed order passes. Don't add new order dependencies.
- **Lang keys:** `tests/unit/lang/keys.test.ts` fails on a missing or dead key and on `fmt()` params that don't match the string's placeholders (see Language System). The dead-key allowlist stays empty.

## Releases
Every PR bumps `package.json`'s version: patch for fixes, docs and internal work, minor for user-facing features. It also adds a `## [x.y.z] - YYYY-MM-DD` entry at the top of `CHANGELOG.md` (Keep a Changelog sections) and regenerates the contract (`bun run build:contract`, which records the bot version). `check:changelog` fails when the top entry doesn't match the version, and `check:contract` fails when the committed contract is stale. A merge to `main` deploys after CI, and the deploy posts the top changelog entry to Discord, so write it for server admins.

## Security

### Rate Limits
- Ticket creation: 3/hour per user
- Application: 2/day per user
- Announcements: 5/hour per user
- Bot setup: 5/hour per guild
- Data export: 1/24h per guild
- Health check: 1/min per guild, deep 1/10min (owner bypass)
- Health repair: 5/hour per guild; deep also takes the deep check slot (owner bypass; a failed check refunds via `rateLimiter.refund`)
- Global: 30 cmd/min per user

### Permission Levels
| Level | Access |
|-------|--------|
| **Bot Owner** | Status commands, `/bot-health check` and `repair` on any server (`BOT_OWNER_ID`) |
| **Admin** | All setup + management + data export |
| **Staff** | Ticket replies, limited moderation |

### GDPR Compliance
- `/data-export` — Admin-only data export
- `/bot-reset` — Factory reset with archive DM + command unregistration
- Auto-deletion on guild leave via `guildDelete.ts`, after `confirmGuildLeft` (`utils/offboarding/guildLeaveCheck.ts`) returns `left`:
  - The event alone isn't proof, and neither is one "Unknown Guild" reply. Both `GET /guilds/:id` and the bot's own server list (`GET /users/@me/guilds`) must say the bot is out.
  - While Discord can't say, the data stays and the bot asks again after each of `GUILD_LEAVE_RECHECK_DELAYS` (1 min to 24 h). If Discord never confirms, `logError` asks for manual cleanup (it also reaches the error webhook).
  - "Still a member" must hold for a second check, 1 minute later. The checks then end, the data stays, and the handler logs a warning.
  - Waiting checks live in memory. If the bot restarts first, that server's data stays, as it does when the bot is removed while offline.
  - Don't look a server up with `client.guilds.fetch` for this: it caches a server without channels, and a later re-invite then emits `guildAvailable` instead of `guildCreate`.
