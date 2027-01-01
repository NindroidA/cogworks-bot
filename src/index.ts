import { Client, GatewayIntentBits, Options, Partials, Routes } from 'discord.js';
import dotenv from 'dotenv';
import 'reflect-metadata';
import { handleSlashCommand } from './commands/commands';
import { startFieldSessionCleanup, stopFieldSessionCleanup } from './commands/handlers/application/applicationFields';
import { handleContextMenuCommand } from './commands/handlers/contextMenus';
import { startFieldDraftCleanup, stopFieldDraftCleanup } from './commands/handlers/shared/fieldManagerCore';
import { registerAuditLogEntryCreateHandler } from './events/auditLogEntryCreate';
import { handleAutocomplete } from './events/autocomplete';
import channelDeleteEvent from './events/channelDelete';
import guildCreateEvent from './events/guildCreate';
import guildDeleteEvent from './events/guildDelete';
import guildMemberAddEvent from './events/guildMemberAdd';
import guildMemberRemoveEvent from './events/guildMemberRemove';
import { routeInteraction } from './events/interactionRouter';
import messageCreateEvent from './events/messageCreate';
import messageDeleteEvent from './events/messageDelete';
import messageDeleteBulkEvent from './events/messageDeleteBulk';
import onboardingJoinEvent from './events/onboardingJoin';
import {
  handleReactionRoleAdd,
  handleReactionRoleRemove,
  stopReactionRoleCooldownCleanup,
} from './events/reactionRoleHandler';
import roleDeleteEvent from './events/roleDelete';
import { handleRulesReactionAdd, handleRulesReactionRemove, stopRulesCooldownCleanup } from './events/rulesReaction';
import {
  guildScheduledEventCreate,
  guildScheduledEventDelete,
  guildScheduledEventUpdate,
  guildScheduledEventUserAdd,
  guildScheduledEventUserRemove,
} from './events/scheduledEventHandlers';
import { handleStarboardReactionAdd, handleStarboardReactionRemove } from './events/starboardReaction';
import threadDeleteEvent from './events/threadDelete';
import voiceAnalyticsEvent from './events/voiceAnalytics';
import xpMessageHandler from './events/xpMessageHandler';
import xpVoiceHandler from './events/xpVoiceHandler';
import { AppDataSource } from './typeorm';
import { BotConfig } from './typeorm/entities/BotConfig';
import { BaitChannelConfig } from './typeorm/entities/bait/BaitChannelConfig';
import { BaitChannelLog } from './typeorm/entities/bait/BaitChannelLog';
import { BaitKeyword } from './typeorm/entities/bait/BaitKeyword';
import { IdempotencyKey } from './typeorm/entities/bait/IdempotencyKey';
import { PendingAction } from './typeorm/entities/bait/PendingAction';
import { UserActivity } from './typeorm/entities/UserActivity';
import type { ExtendedClient } from './types/ExtendedClient';
import {
  E,
  enhancedLogger,
  ensureDefaultTicketTypes,
  healthMonitor,
  healthServer,
  INTERVALS,
  LegacyMigrationRunner,
  LogCategory,
  memoryWatchdog,
  rateLimiter,
} from './utils';
import { startSnapshotJob, stopSnapshotJob } from './utils/analytics/snapshotJob';
import { internalApiServer } from './utils/api/internalApiServer';
import { APIConnector } from './utils/apiConnector';
import { BaitChannelManager } from './utils/baitChannel/baitChannelManager';
import { initContentBurstDetector, stopContentBurstDetector } from './utils/baitChannel/contentBurstDetector';
import { JoinVelocityTracker } from './utils/baitChannel/joinVelocityTracker';
import { initRaidModeManager } from './utils/baitChannel/raidModeManager';
import { initRetryQueue, stopRetryQueue } from './utils/baitChannel/retryQueue';
import { startLogCleanup, stopLogCleanup } from './utils/database/logCleanup';
import { baitChannelIdsBackfill } from './utils/database/migrations/baitChannelIdsBackfill';
import { ErrorSeverity, setupGlobalErrorHandlers } from './utils/errorHandler';
import { errorReporter } from './utils/monitoring/errorReporter';
import { setDescription, setStatus } from './utils/profileFunctions';
import { registerGuildCommands } from './utils/setup/commandGating';
import { flushAnalyticsOnShutdown, runInitStep, startPeriodicJobs, stopPeriodicJobs } from './utils/startup';
import { StatusManager } from './utils/status/statusManager';

dotenv.config({ quiet: true }); // dotenv 17 logs an injection summary by default; keep prod logs clean

// Configure external error reporter. Reads envs once at startup:
//   ERROR_WEBHOOK_URL          — Discord webhook (disables reporter if empty)
//   ERROR_REPORTING_ENABLED    — explicit override ('true' | 'false')
// Dev defaults to disabled; prod defaults to enabled (only takes effect when
// a webhook URL is present). The reporter gains the Discord client later in
// `clientReady` so embeds can include guild-count metadata.
const errorReportingEnabled =
  process.env.ERROR_REPORTING_ENABLED !== undefined
    ? process.env.ERROR_REPORTING_ENABLED.toLowerCase() === 'true'
    : (process.env.RELEASE || 'prod').toLowerCase().trim() !== 'dev';
errorReporter.configure({
  webhookUrl: process.env.ERROR_WEBHOOK_URL,
  enabled: errorReportingEnabled,
  dedupeWindowMs: 60_000,
  maxReportsPerMinute: 10,
  minSeverity: ErrorSeverity.MEDIUM,
});

// Setup global error handlers for unhandled rejections and exceptions
// gracefulShutdown is hoisted — safe to reference before its textual position
setupGlobalErrorHandlers(gracefulShutdown);

// Startup console output is operator-facing, so its text stays in code rather
// than in src/lang.
const ENV_SEPARATOR = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━';

// validate RELEASE env variable
const RELEASE = (process.env.RELEASE || 'prod').toLowerCase().trim();
const IS_DEV = RELEASE === 'dev';

// validate RELEASE value
if (RELEASE !== 'prod' && RELEASE !== 'dev') {
  console.error(
    `Invalid RELEASE value: "${process.env.RELEASE || ''}". Must be "prod" or "dev". Defaulting to "prod".`,
  );
}

let TOKEN = process.env.BOT_TOKEN!; // default production bot token
let CLIENT = process.env.CLIENT_ID!; // default production bot client

// if release is dev, use development bot credentials
if (IS_DEV) {
  // make sure dev credentials exist
  if (!process.env.DEV_BOT_TOKEN || !process.env.DEV_CLIENT_ID) {
    console.error('DEV_BOT_TOKEN and DEV_CLIENT_ID must be set when RELEASE=dev');
    console.error('Please add these to your .env file');
    process.exit(1);
  }

  TOKEN = process.env.DEV_BOT_TOKEN!;
  CLIENT = process.env.DEV_CLIENT_ID!;
  // log that we're using the development bot
  console.log(`${E.dev} Using the Dev Bot!`);
} else {
  // validate production credentials exist
  if (!process.env.BOT_TOKEN || !process.env.CLIENT_ID) {
    console.error(`${E.error} BOT_TOKEN and CLIENT_ID must be set when RELEASE=prod`);
    console.error(`${E.warn} Please add these to your .env file`);
    process.exit(1);
  }
  console.log(`${E.prod} Using Production Bot`);
}

// create new discord client
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildScheduledEvents,
    // GuildModeration (v3.2.0) — required for the auditLogEntryCreate
    // listener (Phase 4) that attributes ban/kick/timeout actions to
    // bot-self vs mod and dedups the mod-supersedes-us race.
    GatewayIntentBits.GuildModeration,
  ],
  partials: [Partials.Message, Partials.Reaction, Partials.User],
  makeCache: Options.cacheWithLimits({
    ...Options.DefaultMakeCacheSettings,
    MessageManager: 100,
    ReactionManager: 0,
    GuildMemberManager: {
      maxSize: 200,
      keepOverLimit: m => m.id === m.client.user!.id,
    },
  }),
  sweepers: {
    ...Options.DefaultSweeperSettings,
    messages: { interval: 3_600, lifetime: 1_800 },
    users: {
      interval: 3_600,
      filter: () => u => u.bot && u.id !== u.client.user!.id,
    },
  },
});

// Gateway hygiene: surface shard/client errors that discord.js DOES emit,
// instead of leaving them unhandled. Note the Bun-specific @discordjs/ws
// onError TypeError throws *before* discord.js can emit these, so this
// complements (does not replace) the uncaughtException safety net + the
// @discordjs/ws source patch — together they keep transient gateway hiccups
// from crash-looping the bot.
client.on('error', error => {
  enhancedLogger.error('Discord client error', error, LogCategory.SYSTEM);
});
client.on('shardError', (error, shardId) => {
  enhancedLogger.error(`Discord shard ${shardId} error`, error, LogCategory.SYSTEM);
});

// Shared REST client (also used by guildCreate event handler)
import { getRest } from './utils/restClient';

/* init API connector */
if (!process.env.API_URL && !IS_DEV) {
  enhancedLogger.warn('API_URL not set in production — guild webhooks will be disabled', LogCategory.SYSTEM);
}
// Authenticates with COGWORKS_API_TOKEN; falls back (deprecated, warns once) to the bot token.
const apiConnector = new APIConnector(
  process.env.API_URL || (IS_DEV ? 'http://localhost:3001' : ''),
  process.env.COGWORKS_API_TOKEN,
  TOKEN,
);

// Interval ref (set in clientReady, cleared on shutdown); the periodic checkers live in utils/startup.ts
let healthMonitorInterval: ReturnType<typeof setInterval> | null = null;

// listen for interactions
client.on('interactionCreate', async interaction => {
  if (interaction.isChatInputCommand()) {
    client.emit('chatInputCommand', client, interaction);
  } else if (interaction.isAutocomplete()) {
    client.emit('autocomplete', client, interaction);
  } else if (interaction.isMessageContextMenuCommand() || interaction.isUserContextMenuCommand()) {
    await handleContextMenuCommand(client, interaction);
  } else if (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) {
    await routeInteraction(client, interaction);
  }
});

// register event handlers
client.on('chatInputCommand', handleSlashCommand); // handle when slash commands are sent
client.on('autocomplete', handleAutocomplete); // handle autocomplete interactions

// register reaction events (rules acknowledgment + reaction roles)
client.on('messageReactionAdd', (reaction, user) => handleRulesReactionAdd(reaction, user, client));
client.on('messageReactionRemove', (reaction, user) => handleRulesReactionRemove(reaction, user, client));
client.on('messageReactionAdd', (reaction, user) => handleReactionRoleAdd(reaction, user, client));
client.on('messageReactionRemove', (reaction, user) => handleReactionRoleRemove(reaction, user, client));
client.on('messageReactionAdd', (reaction, user) => handleStarboardReactionAdd(reaction, user, client));
client.on('messageReactionRemove', (reaction, user) => handleStarboardReactionRemove(reaction, user, client));

// register message events
// Note: These handlers accept ExtendedClient, which is safe because they only fire
// after the client is ready and managers are attached in the clientReady event.
const extClient = client as ExtendedClient;
client.on(messageCreateEvent.name, message => messageCreateEvent.execute(message, extClient));
client.on(messageDeleteEvent.name, message => messageDeleteEvent.execute(message, extClient));
client.on('messageDeleteBulk', messages => messageDeleteBulkEvent.execute(messages, extClient));

// register guild lifecycle events
client.on(guildCreateEvent.name, guild => guildCreateEvent.execute(guild, client));
client.on(guildDeleteEvent.name, guild => guildDeleteEvent.execute(guild, client));

// register channel/role/thread lifecycle events
client.on(channelDeleteEvent.name, channel => channelDeleteEvent.execute(channel, extClient));
client.on(roleDeleteEvent.name, role => roleDeleteEvent.execute(role, extClient));
client.on(threadDeleteEvent.name, thread => threadDeleteEvent.execute(thread));

// register member lifecycle events
client.on(guildMemberAddEvent.name, member => guildMemberAddEvent.execute(member, extClient));
client.on(guildMemberRemoveEvent.name, member => guildMemberRemoveEvent.execute(member));

// v3.2.0 — real-time audit-log attribution for bait actions
registerAuditLogEntryCreateHandler(client);

// register onboarding join event (sends DM onboarding flow to new members)
client.on(onboardingJoinEvent.name, member => onboardingJoinEvent.execute(member, extClient));

// register XP event handlers
client.on('messageCreate', message => xpMessageHandler.execute(message, extClient));
client.on('voiceStateUpdate', (oldState, newState) => xpVoiceHandler.execute(oldState, newState, extClient));
client.on('voiceStateUpdate', (oldState, newState) => voiceAnalyticsEvent.execute(oldState, newState));

// register scheduled event handlers
client.on(guildScheduledEventCreate.name, event => guildScheduledEventCreate.execute(event, client));
client.on(guildScheduledEventUpdate.name, (oldEvent, newEvent) =>
  guildScheduledEventUpdate.execute(oldEvent, newEvent, client),
);
client.on(guildScheduledEventDelete.name, event => guildScheduledEventDelete.execute(event, client));
client.on(guildScheduledEventUserAdd.name, (event, user) => guildScheduledEventUserAdd.execute(event, user));
client.on(guildScheduledEventUserRemove.name, (event, user) => guildScheduledEventUserRemove.execute(event, user));

// once we ready, LEGGO
client.once('clientReady', async () => {
  // initialize health monitor first
  healthMonitor.initialize(client);

  // attach client to error reporter so embeds can include guild count
  errorReporter.setClient(client);

  // THEN initialize health server
  healthServer.initialize(client);
  const HEALTH_PORT = parseInt(process.env.HEALTH_PORT || '3003', 10);
  healthServer.start(HEALTH_PORT);

  // log that we logged in
  console.log(`${E.ready} Logged in as: ${client.user?.tag}`);
  enhancedLogger.info(`Bot started successfully: ${client.user?.tag}`, LogCategory.SYSTEM, {
    environment: IS_DEV ? 'development' : 'production',
    guilds: client.guilds.cache.size,
    users: client.users.cache.size,
    healthPort: HEALTH_PORT,
  });

  // log environment info
  console.log(ENV_SEPARATOR);
  console.log(`${E.list} Environment: ${IS_DEV ? `${E.wrench} DEVELOPMENT` : `${E.prod} PRODUCTION`}`);
  console.log(`${E.bot} Bot: ${client.user?.tag}`);
  console.log(`${E.id} Client ID: ${CLIENT}`);
  console.log(ENV_SEPARATOR);

  // Each step below is isolated: a failure is logged and the rest still run,
  // so one DB hiccup can't leave the internal API, timers or watchdog off.
  // Fast local steps first; slow or external ones (raid restore, API
  // registration, command registration) last.

  // Bait channel manager + join velocity tracker, attached to the client as
  // soon as they're ready — messageCreate skips bait tracking until they are
  // (the ticket activity update runs either way).
  await runInitStep('bait channel manager', async () => {
    const baitChannelManager = new BaitChannelManager(
      client,
      AppDataSource.getRepository(BaitChannelConfig),
      AppDataSource.getRepository(BaitChannelLog),
      AppDataSource.getRepository(UserActivity),
      AppDataSource.getRepository(PendingAction),
      AppDataSource.getRepository(BaitKeyword),
      AppDataSource.getRepository(IdempotencyKey),
    );
    await baitChannelManager.initialize();
    baitChannelManager.startActivityFlush();

    const joinVelocityTracker = new JoinVelocityTracker();
    joinVelocityTracker.startCleanupInterval();
    baitChannelManager.setJoinVelocityTracker(joinVelocityTracker);

    extClient.baitChannelManager = baitChannelManager;
    extClient.joinVelocityTracker = joinVelocityTracker;
    console.log(`${E.target} Bait Channel Manager initialized`);
    enhancedLogger.info('Bait channel manager initialized', LogCategory.SYSTEM);
  });

  // retry queue picks up actions that returned 'queued' from the executor
  // (Discord 429/5xx, network); grace rows left without a timer are dropped
  // without acting
  await runInitStep('bait retry queue', () =>
    initRetryQueue({
      client,
      pendingActionRepo: AppDataSource.getRepository(PendingAction),
      idempotencyRepo: AppDataSource.getRepository(IdempotencyKey),
      logRepo: AppDataSource.getRepository(BaitChannelLog),
    }).start(),
  );

  // raid mode manager — guild-wide lockdown when bait actions stack rapidly.
  // Created now; its boot-time lockdown restore runs near the end.
  const raidMgr = initRaidModeManager({
    configRepo: AppDataSource.getRepository(BaitChannelConfig),
    logRepo: AppDataSource.getRepository(BaitChannelLog),
  });
  raidMgr.setGuildFetcher(async (id: string) => client.guilds.fetch(id).catch(() => null));

  // content-burst detector — same content posted in N channels in M seconds
  await runInitStep('content burst detector', () => initContentBurstDetector());

  // status manager (constructed synchronously, so the internal API's status
  // routes have it even if the initial presence update fails)
  const statusManager = new StatusManager(client, IS_DEV);
  extClient.statusManager = statusManager;
  healthMonitor.setStatusManager(statusManager);
  await runInitStep('initial presence', () => statusManager.updatePresence()); // Set initial presence from DB
  enhancedLogger.info('Status manager initialized', LogCategory.SYSTEM);

  // set bot profile customizations (with dev mode indicator)
  await runInitStep('bot profile', () => {
    setDescription(client, IS_DEV);
    setStatus(client, IS_DEV);
  });

  // Initialize internal API server (for dashboard integration)
  if (process.env.COGWORKS_INTERNAL_API_TOKEN) {
    await runInitStep('internal API server', async () => {
      internalApiServer.initialize(client);

      const { registerStatusHandlers } = await import('./utils/api/handlers/statusHandlers');
      internalApiServer.registerLateRoutes(routes => registerStatusHandlers(client, statusManager, routes));

      const INTERNAL_API_PORT = Number.parseInt(process.env.BOT_INTERNAL_PORT || '3002', 10);
      internalApiServer.start(INTERNAL_API_PORT);
    });
  }

  await runInitStep('periodic jobs', () => {
    // start periodic health status logging (every 5 minutes)
    healthMonitorInterval = setInterval(async () => {
      await healthMonitor.logHealthStatus();
    }, INTERVALS.HEALTH_STATUS);

    // start daily log cleanup (bait channel logs: 90d, announcement logs: 365d)
    startLogCleanup();

    // start per-minute cleanup loops for interactive field editors. Previously
    // these ticked at module-import time; now they start here so importing the
    // modules doesn't kick off timers in tests/tooling.
    startFieldDraftCleanup();
    startFieldSessionCleanup();

    // rateLimiter's internal cleanup timer is deferred here too — v3.1.x
    // init-coupling cleanup.
    rateLimiter.startCleanup();

    // weekly bait summary, ticket auto-close, SLA breach alerts, event reminders
    startPeriodicJobs(client);

    // Start daily analytics snapshot job (midnight UTC)
    startSnapshotJob(client);
    enhancedLogger.info('Analytics snapshot job scheduled', LogCategory.SYSTEM);
    enhancedLogger.info('Periodic health monitoring started (5 minute intervals)', LogCategory.SYSTEM);
  });

  // Initialize memory watchdog — register tracked maps and start
  await runInitStep('memory watchdog', () => {
    memoryWatchdog.setClient(client);
    memoryWatchdog.trackMap('rateLimiter', () => rateLimiter.getSize());
    const baitMaps = extClient.baitChannelManager?.getTrackedMaps() ?? {};
    for (const name of Object.keys(baitMaps)) {
      memoryWatchdog.trackMap(`bait.${name}`, () => extClient.baitChannelManager.getTrackedMaps()[name]);
    }
    memoryWatchdog.start();
    enhancedLogger.info('Memory watchdog started', LogCategory.SYSTEM);
  });

  // connect to API server (skip in dev mode, and when API_URL is unset, which
  // was already warned about at boot). Not awaited: registration keeps
  // retrying in the background until ninsys-api answers.
  if (IS_DEV) {
    console.log(`${E.wrench} Skipping API connection in development mode`);
    enhancedLogger.info('Skipping API connection in development mode', LogCategory.SYSTEM);
  } else if (process.env.API_URL) {
    void apiConnector.connect(client).then(connected => {
      if (connected) {
        console.log(`${E.ok} Successfully connected to API`);
        enhancedLogger.info('Connected to API server successfully', LogCategory.API);
      } else {
        console.warn(`${E.warn} Bot will continue running, but API features may be unavailable`);
        enhancedLogger.warn('API registration failed, continuing and retrying in the background', LogCategory.API);
      }
    });
  }

  // Boot-time recovery for raid lockdowns the bot was running before
  // shutdown. Re-applies permission overwrites — idempotent on the
  // Discord side, so doubly-locked channels are a no-op.
  await runInitStep('raid lockdown restore', () => raidMgr.restoreActiveLockdowns());

  // Register commands for guilds the bot is in but have no BotConfig
  // (e.g., after /bot-reset or if the bot was added while offline)
  await runInitStep('unconfigured guild commands', async () => {
    const botConfigRepo = AppDataSource.getRepository(BotConfig);
    const configuredGuildIds = new Set((await botConfigRepo.find()).map(c => c.guildId));
    const unconfiguredGuilds = client.guilds.cache.filter(g => !configuredGuildIds.has(g.id));
    if (unconfiguredGuilds.size > 0) {
      const results = await Promise.allSettled(
        // Filtered per guild — with no config yet, only always-visible commands register.
        unconfiguredGuilds.map(guild => registerGuildCommands(guild.id)),
      );
      const registered = results.filter(r => r.status === 'fulfilled').length;
      if (registered > 0) {
        enhancedLogger.info(`Registered commands for ${registered} unconfigured guild(s)`, LogCategory.SYSTEM);
      }
    }
  });

  // just a lil line for the console
  console.log('------------------------------\n');
});

// Graceful shutdown handler
let isShuttingDown = false;
async function gracefulShutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`${E.shutdown} Shutting down bot...`);
  enhancedLogger.info(`Received ${signal}, shutting down gracefully`, LogCategory.SYSTEM);

  // stop cleanup intervals
  stopFieldDraftCleanup();
  stopFieldSessionCleanup();
  stopReactionRoleCooldownCleanup();
  stopRulesCooldownCleanup();
  stopLogCleanup();
  stopSnapshotJob();
  stopPeriodicJobs();
  healthMonitor.stopPeriodicChecks();
  rateLimiter.destroy();
  memoryWatchdog.stop();
  if (healthMonitorInterval) clearInterval(healthMonitorInterval);

  // persist today's analytics counters so far (the midnight job adds the rest)
  await flushAnalyticsOnShutdown(client);

  // stop bait channel activity flush and write remaining buffer to DB
  const extClient = client as ExtendedClient;
  if (extClient.baitChannelManager) {
    extClient.baitChannelManager.stopActivityFlush();
    await extClient.baitChannelManager.flushActivityBuffer();
  }

  // stop the bait retry queue (pending rows resume on next boot)
  stopRetryQueue();

  // stop the content burst detector
  stopContentBurstDetector();

  // destroy join velocity tracker (clear interval + free memory)
  if (extClient.joinVelocityTracker) {
    extClient.joinVelocityTracker.destroy();
  }

  // stop servers
  await internalApiServer.stop();
  await healthServer.stop();

  if (!IS_DEV) {
    await apiConnector.disconnect();
  }

  // flush any pending logs
  await enhancedLogger.flush();

  // dethrone the king
  void client.destroy();
  process.exit(0);
}

// Handle shutdown signals
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// main function to do all the things
async function main() {
  // Maintenance mode — lightweight startup, no DB
  if (process.env.MAINTENANCE_MODE === 'true') {
    const { startMaintenanceMode } = await import('./maintenance');
    await startMaintenanceMode();
    return;
  }

  try {
    const startupStart = Date.now();

    // remove any global application commands (skip in dev — saves ~2-5s API call)
    if (!IS_DEV) {
      await getRest().put(Routes.applicationCommands(CLIENT), { body: [] });
      console.log(`${E.ok} Global commands cleared (${Date.now() - startupStart}ms)`);
    }

    // initialize typeORM shtuff
    const dbStart = Date.now();
    await AppDataSource.initialize();
    console.log(`${E.ok} Database connected (${Date.now() - dbStart}ms)`);

    // get all guild ids that have done the bot setup
    const botConfigRepo = AppDataSource.getRepository(BotConfig);
    const botConfigs = await botConfigRepo.find();

    // ensure default ticket types for all guilds (migration) — concurrent so
    // startup cost doesn't grow linearly with guild count; one guild failing
    // still doesn't block the others.
    await Promise.allSettled(
      botConfigs.map(config =>
        ensureDefaultTicketTypes(config.guildId).catch(error => {
          enhancedLogger.error(
            `Failed to ensure default ticket types for guild ${config.guildId}`,
            error as Error,
            LogCategory.DATABASE,
            {
              guildId: config.guildId,
            },
          );
        }),
      ),
    );

    // Run legacy data migrations (after TypeORM sync, before command registration)
    const guildIds = botConfigs.map(c => c.guildId);
    if (guildIds.length > 0) {
      try {
        const migrationRunner = new LegacyMigrationRunner({
          concurrency: 5,
          dryRun: false,
        });
        migrationRunner.register(baitChannelIdsBackfill);

        const report = await migrationRunner.runAll(guildIds);
        const totalChanges = report.results.reduce((sum, r) => sum + r.totalChanges, 0);

        if (totalChanges > 0) {
          enhancedLogger.info('Legacy data migrations completed', LogCategory.DATABASE, {
            totalChanges,
            durationMs: report.durationMs,
          });
        }

        // Log warnings for failed migrations (don't block startup)
        for (const result of report.results) {
          for (const failure of result.failures) {
            enhancedLogger.warn(
              `Legacy migration '${result.migrationId}' failed for guild ${failure.guildId}: ${failure.error}`,
              LogCategory.DATABASE,
            );
          }
        }
      } catch (error) {
        enhancedLogger.warn('Legacy migration runner failed — continuing startup', LogCategory.DATABASE, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // log all startup info together before enhanced logging
    if (botConfigs.length > 0) {
      // nosemgrep: javascript.lang.security.audit.unsafe-formatstring.unsafe-formatstring
      console.log(`Found Configs: ${botConfigs.length}`);
    } else {
      console.warn('No bot configs found!');
    }

    // register commands for each guild in the database (in parallel),
    // filtered to each guild's enabled modules
    const registrationResults = await Promise.allSettled(
      botConfigs.map(config =>
        registerGuildCommands(config.guildId).then(() => {
          // nosemgrep: javascript.lang.security.audit.unsafe-formatstring.unsafe-formatstring
          console.log(`Registered commands for guild: ${config.guildId}`);
        }),
      ),
    );
    for (let i = 0; i < registrationResults.length; i++) {
      const result = registrationResults[i];
      if (result.status === 'rejected') {
        // nosemgrep: javascript.lang.security.audit.unsafe-formatstring.unsafe-formatstring
        console.error(`Failed to register commands for guild ${botConfigs[i].guildId}:`, result.reason);
      }
    }

    // now log everything to enhanced logger after console messages are done
    enhancedLogger.info('Database connection established', LogCategory.DATABASE);

    if (botConfigs.length > 0) {
      enhancedLogger.info(`Found ${botConfigs.length} guild configurations`, LogCategory.SYSTEM, {
        configCount: botConfigs.length,
      });
    } else {
      enhancedLogger.warn('No guild configurations found', LogCategory.SYSTEM);
    }

    enhancedLogger.info('Command registration complete', LogCategory.SYSTEM, {
      guildsRegistered: botConfigs.length,
    });

    // log in
    const loginStart = Date.now();
    await client.login(TOKEN);
    console.log(`${E.ok} Logged in (${Date.now() - loginStart}ms, total: ${Date.now() - startupStart}ms)`);
    enhancedLogger.info('Bot logged in successfully', LogCategory.SYSTEM);
  } catch (error) {
    // if there's an error on startup, log it, and exit
    console.error('Startup Error: ', error);
    enhancedLogger.critical('Fatal error during bot startup', error as Error, LogCategory.ERROR);
    process.exit(1);
  }
}

// NOW LEGGOOOOOOO
void main();
