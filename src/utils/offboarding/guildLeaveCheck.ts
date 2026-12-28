/**
 * Confirms with Discord that the bot really left a server before its data is deleted.
 *
 * A `guildDelete` event alone isn't proof: discord.js 14.29+ also emits it for a cached
 * server that is missing from Discord's list after a reconnect. Neither is one failed
 * lookup: `GET /guilds/:id` has answered "Unknown Guild" for a server the bot was still
 * in (discord/discord-api-docs#8445). The deletion can't be undone, so it needs two
 * answers that agree: that lookup, and the bot's own server list.
 */

import { type RESTGetAPICurrentUserGuildsResult, Routes } from 'discord.js';
import { GUILD_LEAVE_RECHECK_DELAYS } from '../constants';
import { enhancedLogger, LogCategory } from '../monitoring/enhancedLogger';
import { getRest } from '../restClient';
import { sleep } from '../time';

/** `unknown`: Discord didn't answer, or its answers don't settle it. */
export type GuildMembership = 'left' | 'member' | 'unknown';

/** `superseded`: a newer leave event for the same server took over. */
export type GuildLeaveOutcome = GuildMembership | 'superseded';

/** The one REST method used here, so tests can pass a fake. */
export interface GuildLookupRest {
  get(route: `/${string}`, options?: { query?: URLSearchParams }): Promise<unknown>;
}

export interface GuildLeaveCheckDeps {
  checkMembership: (guildId: string) => Promise<GuildMembership>;
  wait: (ms: number) => Promise<void>;
}

/** Unknown Guild, and Missing Access: Discord's answer for the same case until 2023. */
const NOT_IN_GUILD_CODES = new Set<unknown>([10004, 50001]);

/** Whether the bot's own server list holds the server. Null when the reply can't tell. */
async function isInOwnGuildList(rest: GuildLookupRest, guildId: string): Promise<boolean | null> {
  // The list is sorted by id, so the first server after `guildId - 1` is this one, if it's there.
  const after = (BigInt(guildId) - 1n).toString();
  const query = new URLSearchParams({ after, limit: '1' });
  const guilds = (await rest.get(Routes.userGuilds(), { query })) as RESTGetAPICurrentUserGuildsResult;
  if (!Array.isArray(guilds)) return null;
  if (guilds.length === 0) return false;
  if (guilds[0].id === guildId) return true;
  // A lower id means Discord didn't apply `after`, so the server could still be on another page.
  return BigInt(guilds[0].id) > BigInt(guildId) ? false : null;
}

/**
 * Ask Discord once whether the bot is in the server. Uses raw REST on purpose:
 * `client.guilds.fetch` would cache a server without its channels and roles, and
 * /bot-health reads a missing cache entry as proof that the object was deleted.
 */
export async function checkGuildMembership(guildId: string, rest?: GuildLookupRest): Promise<GuildMembership> {
  try {
    const api = rest ?? getRest();
    try {
      await api.get(Routes.guild(guildId));
      return 'member';
    } catch (error) {
      if (!NOT_IN_GUILD_CODES.has((error as { code?: unknown } | null)?.code)) throw error;
    }
    const listed = await isInOwnGuildList(api, guildId);
    if (listed === null) return 'unknown';
    return listed ? 'member' : 'left';
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    enhancedLogger.warn(
      `Could not ask Discord whether the bot is still in guild ${guildId}: ${reason}`,
      LogCategory.API,
    );
    return 'unknown';
  }
}

/** The newest check per server, so an older one that is still waiting steps aside. */
const latestCheck = new Map<string, symbol>();

/**
 * Settle whether the bot left the server, asking again after each of
 * `GUILD_LEAVE_RECHECK_DELAYS` while Discord can't say. `left` is returned right after
 * Discord confirmed it. `member` needs a second look, because Discord's answer can lag
 * just after a real leave. Waiting checks live in memory, so a restart drops them.
 */
export async function confirmGuildLeft(
  guildId: string,
  deps: GuildLeaveCheckDeps = { checkMembership: checkGuildMembership, wait: sleep },
): Promise<GuildLeaveOutcome> {
  const check = Symbol(guildId);
  latestCheck.set(guildId, check);
  try {
    let membership = await deps.checkMembership(guildId);
    for (const delay of GUILD_LEAVE_RECHECK_DELAYS) {
      if (membership === 'left') break;
      enhancedLogger.warn(
        `Not deleting data for guild ${guildId} yet: Discord has not confirmed that the bot left. Checking again in ${delay / 60_000} min`,
        LogCategory.GUILD_LIFECYCLE,
        { guildId, membership },
      );
      await deps.wait(delay);
      if (latestCheck.get(guildId) !== check) return 'superseded';
      membership = await deps.checkMembership(guildId);
      if (membership === 'member') break;
    }
    return latestCheck.get(guildId) === check ? membership : 'superseded';
  } finally {
    if (latestCheck.get(guildId) === check) latestCheck.delete(guildId);
  }
}
