/**
 * Leave confirmation before a guild purge (v3.17.5).
 *
 * guildDelete used to delete all of a server's data on the event alone. The event isn't
 * proof (discord.js 14.29+ also emits it when a reconnect list leaves a server out), and
 * neither is one "Unknown Guild" reply. Only two agreeing answers from Discord count as
 * "left"; anything else keeps the data and is asked again later.
 *
 * Strategy: a fake REST client answers per route, and `wait` is injected, so nothing
 * touches the network or a real timer.
 */

import { describe, expect, test } from 'bun:test';
import { GUILD_LEAVE_RECHECK_DELAYS } from '../../../../src/utils/constants';
import {
  checkGuildMembership,
  confirmGuildLeft,
  type GuildLookupRest,
  type GuildMembership,
} from '../../../../src/utils/offboarding/guildLeaveCheck';
import { apiError, GUILD } from '../archive/fakeDiscord';

const LOWER = '100000000000000000';
const HIGHER = '100000000000000009';

/** `guild` and `list` answer the two lookups: an Error is thrown, anything else is returned. */
function makeRest(answers: { guild: unknown; list?: unknown }) {
  const calls: string[] = [];
  const rest: GuildLookupRest = {
    get: async (route, options) => {
      calls.push(options?.query ? `${route}?${options.query}` : route);
      const answer = route === '/users/@me/guilds' ? answers.list : answers.guild;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { rest, calls };
}

describe('checkGuildMembership', () => {
  const left = (list: unknown, code = 10004) => makeRest({ guild: apiError(code), list });

  test('left: the lookup says Unknown Guild and the bot has no server from that id on', async () => {
    const { rest, calls } = left([]);
    expect(await checkGuildMembership(GUILD, rest)).toBe('left');
    expect(calls).toEqual([`/guilds/${GUILD}`, `/users/@me/guilds?after=${LOWER}&limit=200`]);
  });

  test("left: the bot's list only holds servers with a higher id", async () => {
    expect(await checkGuildMembership(GUILD, left([{ id: HIGHER }]).rest)).toBe('left');
  });

  test('ids are compared as whole numbers: no lost digits, and any length', async () => {
    const { rest, calls } = left([]);
    await checkGuildMembership('1234567890123456789', rest);
    expect(calls[1]).toBe('/users/@me/guilds?after=1234567890123456788&limit=200');

    const shorterId = '99999999999999999';
    expect(await checkGuildMembership(shorterId, left([{ id: LOWER }]).rest)).toBe('left');
  });

  test('left: Missing Access counts like Unknown Guild when the list agrees', async () => {
    expect(await checkGuildMembership(GUILD, left([], 50001).rest)).toBe('left');
  });

  test('member: the lookup returns the server, so the list is not needed', async () => {
    const { rest, calls } = makeRest({ guild: { id: GUILD } });
    expect(await checkGuildMembership(GUILD, rest)).toBe('member');
    expect(calls).toEqual([`/guilds/${GUILD}`]);
  });

  test('member: Unknown Guild is overruled when the list still holds the server', async () => {
    expect(await checkGuildMembership(GUILD, left([{ id: GUILD }]).rest)).toBe('member');
    expect(await checkGuildMembership(GUILD, left([{ id: HIGHER }, { id: GUILD }]).rest)).toBe('member');
  });

  test.each([
    ['a 5xx without a Discord error code', Object.assign(new Error('Service Unavailable'), { status: 503 })],
    ['an invalid token', Object.assign(new Error('401: Unauthorized'), { code: 0, status: 401 })],
    ['a network error', Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' })],
    ['a timeout', new Error('The operation was aborted')],
    ['an unrelated Discord error', apiError(10003)],
  ])('unknown: the lookup fails with %s, and the list is not trusted alone', async (_name, error) => {
    const { rest, calls } = makeRest({ guild: error, list: [] });
    expect(await checkGuildMembership(GUILD, rest)).toBe('unknown');
    expect(calls).toHaveLength(1);
  });

  test.each([
    ['fails', new Error('Service Unavailable')],
    ['says Missing Access', apiError(50001)],
    ['is not a list', { message: 'maintenance' }],
    ['ignores the starting id', [{ id: HIGHER }, { id: LOWER }]],
    ['holds an entry without an id', [{}]],
  ])('unknown: the lookup says Unknown Guild but the list %s', async (_name, list) => {
    expect(await checkGuildMembership(GUILD, left(list).rest)).toBe('unknown');
  });
});

describe('confirmGuildLeft', () => {
  /** Answers in order; the last one repeats. */
  function script(...answers: GuildMembership[]) {
    const waits: number[] = [];
    let checks = 0;
    return {
      waits,
      checks: () => checks,
      deps: {
        checkMembership: async () => answers[Math.min(checks++, answers.length - 1)],
        wait: async (ms: number) => {
          waits.push(ms);
        },
      },
    };
  }
  const [first, second] = GUILD_LEAVE_RECHECK_DELAYS;

  test('asks again after 1 min, 10 min, 1 h, 6 h and 24 h', () => {
    expect([...GUILD_LEAVE_RECHECK_DELAYS]).toEqual([60_000, 600_000, 3_600_000, 21_600_000, 86_400_000]);
  });

  test('a confirmed leave is returned at once, without waiting', async () => {
    const s = script('left');
    expect(await confirmGuildLeft(GUILD, s.deps)).toBe('left');
    expect(s.waits).toEqual([]);
  });

  test('still a member is asked twice before it counts', async () => {
    const s = script('member');
    expect(await confirmGuildLeft(GUILD, s.deps)).toBe('member');
    expect(s.waits).toEqual([first]);
    expect(s.checks()).toBe(2);
  });

  test("a real leave is still found when Discord's first answer lags behind", async () => {
    const s = script('member', 'left');
    expect(await confirmGuildLeft(GUILD, s.deps)).toBe('left');
    expect(s.waits).toEqual([first]);
  });

  test('keeps asking while Discord is down, then confirms', async () => {
    const s = script('unknown', 'unknown', 'left');
    expect(await confirmGuildLeft(GUILD, s.deps)).toBe('left');
    expect(s.waits).toEqual([first, second]);
  });

  test('gives up as unknown after the last delay, never as left', async () => {
    const s = script('unknown');
    expect(await confirmGuildLeft(GUILD, s.deps)).toBe('unknown');
    expect(s.waits).toEqual([...GUILD_LEAVE_RECHECK_DELAYS]);
    expect(s.checks()).toBe(GUILD_LEAVE_RECHECK_DELAYS.length + 1);
  });

  test('an older check that steps aside leaves the newer one to finish', async () => {
    const wake: Array<() => void> = [];
    let answer: GuildMembership = 'unknown';
    const deps = {
      checkMembership: async () => answer,
      wait: () => new Promise<void>(resolve => wake.push(resolve)),
    };

    const older = confirmGuildLeft(GUILD, deps);
    const newer = confirmGuildLeft(GUILD, deps);
    await Bun.sleep(0);
    answer = 'left';
    wake[0]();
    expect(await older).toBe('superseded');
    wake[1]();
    expect(await newer).toBe('left');
  });

  test('a newer leave event for the same server takes over from one that is waiting', async () => {
    const wake: Array<() => void> = [];
    let answer: GuildMembership = 'unknown';
    const checked: string[] = [];
    const deps = {
      checkMembership: async (id: string) => {
        checked.push(id);
        return answer;
      },
      wait: () => new Promise<void>(resolve => wake.push(resolve)),
    };

    const older = confirmGuildLeft(GUILD, deps);
    const other = confirmGuildLeft(HIGHER, deps);
    await Bun.sleep(0);
    expect(wake).toHaveLength(2);

    answer = 'left';
    expect(await confirmGuildLeft(GUILD, deps)).toBe('left');
    checked.length = 0;
    for (const resolve of wake) resolve();

    expect(await older).toBe('superseded');
    expect(await other).toBe('left'); // another server's check is untouched
    expect(checked).toEqual([HIGHER]);
  });
});
