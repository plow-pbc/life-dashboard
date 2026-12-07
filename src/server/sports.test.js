import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseScoreboard,
  fetchSports,
  createSportsFetcher,
  cacheLogos,
  logoKey,
  normalizeLeague,
  scheduleAsScoreboard,
} from './sports.js';

const NOW = new Date('2026-10-15T12:00:00Z');

// A minimal ESPN-shaped scoreboard: one live game SF@SEA. `leagues` carries the
// scoreboard-level label the tile shows above the matchup.
function scoreboard(events, leagues = [{ abbreviation: 'NFL' }]) {
  return { events, leagues };
}

function event({
  id = '1',
  date = '2026-10-15T20:00Z',
  away = { abbr: 'SF', score: '14' },
  home = { abbr: 'SEA', score: '10' },
  state = 'in',
  shortDetail = 'Q2 7:30',
  // ESPN does not guarantee a competitor order; `order` lets a test put the
  // away competitor first in the array to prove parse keys off homeAway, not
  // position. Default 'home-first' matches ESPN's common ordering.
  order = 'home-first',
}) {
  const logo = (t) => (t.logo === undefined ? `https://a.espncdn.com/${t.abbr}.png` : t.logo);
  const homeC = { homeAway: 'home', team: { abbreviation: home.abbr, logo: logo(home) }, score: home.score };
  const awayC = { homeAway: 'away', team: { abbreviation: away.abbr, logo: logo(away) }, score: away.score };
  return {
    id,
    date,
    status: { type: { state, shortDetail } },
    competitions: [
      { competitors: order === 'away-first' ? [awayC, homeC] : [homeC, awayC] },
    ],
  };
}

describe('parseScoreboard', () => {
  it('keeps games the target team is in, flattened to the tile shape', () => {
    const games = parseScoreboard(scoreboard([event({})]), 'SF', NOW);
    expect(games).toHaveLength(1);
    expect(games[0]).toMatchObject({
      id: '1',
      away: { abbr: 'SF', score: 14 },
      home: { abbr: 'SEA', score: 10 },
      state: 'in',
      detail: 'Q2 7:30',
    });
  });

  it('matches the team regardless of abbreviation case', () => {
    expect(parseScoreboard(scoreboard([event({})]), 'sf', NOW)).toHaveLength(1);
  });

  it('keys away/home off the homeAway flag, NOT competitor array order', () => {
    // Same game, two array orders. Away (SF) is first in one, second in the
    // other; the parsed shape must be identical — away-is-SF, home-is-SEA — so
    // the tile always renders away-left/home-right. Covers live + scheduled.
    for (const state of ['in', 'pre', 'post']) {
      const homeFirst = parseScoreboard(scoreboard([event({ state, order: 'home-first' })]), 'SF', NOW)[0];
      const awayFirst = parseScoreboard(scoreboard([event({ state, order: 'away-first' })]), 'SF', NOW)[0];
      expect(awayFirst.away.abbr).toBe('SF'); // away-first in the array, still the away side
      expect(awayFirst.home.abbr).toBe('SEA');
      expect(awayFirst.away.score).toBe(14);
      expect(awayFirst.home.score).toBe(10);
      // Array order must not change a single field of the parsed game.
      expect(awayFirst).toEqual(homeFirst);
    }
  });

  it('drops games the team is not in', () => {
    expect(parseScoreboard(scoreboard([event({})]), 'LAR', NOW)).toHaveLength(0);
  });

  it('nulls a missing/empty pre-game score', () => {
    const g = parseScoreboard(
      scoreboard([event({ state: 'pre', shortDetail: 'Sat 7:30 PM', away: { abbr: 'SF', score: '' }, home: { abbr: 'SEA', score: undefined } })]),
      'SF',
      NOW,
    );
    expect(g[0].away.score).toBeNull();
    expect(g[0].home.score).toBeNull();
  });

  it('excludes games outside the ~14-day window', () => {
    const far = event({ id: '2', date: '2026-12-25T20:00Z' });
    expect(parseScoreboard(scoreboard([far]), 'SF', NOW)).toHaveLength(0);
  });

  it('tolerates malformed events without throwing', () => {
    const junk = scoreboard([{}, { competitions: [{}] }, { competitions: [{ competitors: [] }] }]);
    expect(parseScoreboard(junk, 'SF', NOW)).toEqual([]);
  });

  it('returns [] when the payload has no events array', () => {
    expect(parseScoreboard({}, 'SF', NOW)).toEqual([]);
  });

  it('exposes a CSP-safe local logo path keyed by the remote URL, plus the source URL', () => {
    const g = parseScoreboard(scoreboard([event({})]), 'SF', NOW)[0];
    const url = 'https://a.espncdn.com/SF.png';
    expect(g.away.logo).toBe(`api/sports/logo/${logoKey(url)}`);
    expect(g.away.logoUrl).toBe(url);
    // The local path is same-origin (no scheme/host) so the kiosk CSP allows it.
    expect(g.away.logo).not.toMatch(/^https?:/);
  });

  it('nulls the logo when the team has none', () => {
    const g = parseScoreboard(
      scoreboard([event({ away: { abbr: 'SF', score: '1', logo: null } })]),
      'SF',
      NOW,
    )[0];
    expect(g.away.logo).toBeNull();
    expect(g.away.logoUrl).toBeNull();
  });

  it('carries the scoreboard league label on each game', () => {
    const g = parseScoreboard(scoreboard([event({})], [{ abbreviation: 'WNBA' }]), 'SF', NOW)[0];
    expect(g.league).toBe('WNBA');
  });

  it('falls back to the league name, else null', () => {
    expect(parseScoreboard(scoreboard([event({})], [{ name: 'FIFA World Cup 2026' }]), 'SF', NOW)[0].league).toBe(
      'FIFA World Cup 2026',
    );
    expect(parseScoreboard(scoreboard([event({})], []), 'SF', NOW)[0].league).toBeNull();
  });
});

describe('logoKey', () => {
  it('is stable and distinct per URL (sha1 hex, route-id-safe)', () => {
    const a = logoKey('https://a.espncdn.com/SF.png');
    expect(a).toMatch(/^[0-9a-f]{40}$/);
    expect(logoKey('https://a.espncdn.com/SF.png')).toBe(a);
    expect(logoKey('https://a.espncdn.com/SEA.png')).not.toBe(a);
  });
});

describe('cacheLogos', () => {
  async function tmpDir() {
    return mkdtemp(join(tmpdir(), 'sports-logos-'));
  }
  const pngRes = (bytes = [0x89, 0x50, 0x4e, 0x47]) => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => Uint8Array.from(bytes).buffer,
    headers: { get: () => 'image/png' },
  });

  it('downloads each referenced logo into logosDir under its key, with a type sidecar', async () => {
    const logosDir = await tmpDir();
    const games = parseScoreboard(scoreboard([event({})]), 'SF', NOW);
    const fetchImpl = vi.fn(async () => pngRes());
    await cacheLogos(games, { logosDir, fetchImpl });

    const awayKey = logoKey('https://a.espncdn.com/SF.png');
    expect(Buffer.from(await readFile(join(logosDir, awayKey)))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(await readFile(join(logosDir, `${awayKey}.type`), 'utf8')).toBe('image/png');
    // Both teams' logos fetched; none twice.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('skips a logo already cached on disk (no refetch)', async () => {
    const logosDir = await tmpDir();
    const games = parseScoreboard(scoreboard([event({})]), 'SF', NOW);
    await mkdir(logosDir, { recursive: true });
    // Pre-seed both logos so the cacher finds them present.
    for (const side of [games[0].away, games[0].home]) {
      await writeFile(join(logosDir, logoKey(side.logoUrl)), 'cached');
    }
    const fetchImpl = vi.fn(async () => pngRes());
    await cacheLogos(games, { logosDir, fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('skips a failed download without throwing (tile falls back to the abbr)', async () => {
    const logosDir = await tmpDir();
    const games = parseScoreboard(scoreboard([event({})]), 'SF', NOW);
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 503 }));
    await expect(cacheLogos(games, { logosDir, fetchImpl })).resolves.toBeUndefined();
  });

  it('is a no-op with no logosDir', async () => {
    const fetchImpl = vi.fn();
    await cacheLogos(parseScoreboard(scoreboard([event({})]), 'SF', NOW), { fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('writes atomically — no leftover .tmp, only the final files', async () => {
    const logosDir = await tmpDir();
    const games = parseScoreboard(scoreboard([event({})]), 'SF', NOW);
    await cacheLogos(games, { logosDir, fetchImpl: vi.fn(async () => pngRes()) });
    const files = await readdir(logosDir);
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false);
    // Two logos + their two .type sidecars, nothing half-written.
    expect(files.filter((f) => !f.endsWith('.type')).length).toBe(2);
    expect(files.filter((f) => f.endsWith('.type')).length).toBe(2);
  });

  it('refuses a non-ESPN logo URL (SSRF guard) but still caches the ESPN one', async () => {
    const logosDir = await tmpDir();
    const games = parseScoreboard(
      scoreboard([
        event({ away: { abbr: 'SF', score: '1', logo: 'http://169.254.169.254/latest/meta-data' } }),
      ]),
      'SF',
      NOW,
    );
    const fetchImpl = vi.fn(async () => pngRes());
    await cacheLogos(games, { logosDir, fetchImpl });
    // Only the home side's ESPN URL is fetched; the metadata-service URL is refused.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith('https://a.espncdn.com/SEA.png', expect.anything());
  });
});

describe('normalizeLeague', () => {
  it('rewrites a well-known wrong slug to the one ESPN serves', () => {
    expect(normalizeLeague('ncaa')).toEqual({ league: 'college-football', supported: true });
    expect(normalizeLeague('nwsl')).toEqual({ league: 'usa.nwsl', supported: true });
  });

  it('passes a correct slug through unchanged', () => {
    expect(normalizeLeague('nfl')).toEqual({ league: 'nfl', supported: true });
    expect(normalizeLeague('college-football')).toEqual({ league: 'college-football', supported: true });
  });

  it('is case/space-insensitive on the input slug', () => {
    expect(normalizeLeague('  NCAA ')).toEqual({ league: 'college-football', supported: true });
  });

  it('flags a league ESPN has no feed for as unsupported', () => {
    expect(normalizeLeague('pwhl')).toEqual({ league: 'pwhl', supported: false });
  });
});

describe('fetchSports', () => {
  it('returns [] for an empty followed-teams list (no fetch)', async () => {
    const fetchImpl = vi.fn();
    expect(await fetchSports([], { now: NOW, fetchImpl })).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('aggregates games across feeds and caps at the limit, sorted by date', async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (url.includes('/nfl/')) {
        return json(scoreboard([
          event({ id: 'a', date: '2026-10-16T20:00Z' }),
          event({ id: 'b', date: '2026-10-15T20:00Z' }),
        ]));
      }
      return json(scoreboard([event({ id: 'c', date: '2026-10-17T20:00Z', away: { abbr: 'GS', score: '0' }, home: { abbr: 'LAL', score: '0' } })]));
    });
    const games = await fetchSports(
      [
        { abbr: 'SF', sport: 'football', league: 'nfl' },
        { abbr: 'GS', sport: 'basketball', league: 'nba' },
      ],
      { now: NOW, limit: 3, fetchImpl },
    );
    expect(games.map((g) => g.id)).toEqual(['b', 'a', 'c']);
  });

  it('skips one bad feed without failing the others', async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (url.includes('/nfl/')) return { ok: false, status: 503 };
      return json(scoreboard([event({ id: 'c', away: { abbr: 'GS', score: '1' }, home: { abbr: 'LAL', score: '2' } })]));
    });
    const games = await fetchSports(
      [
        { abbr: 'SF', sport: 'football', league: 'nfl' },
        { abbr: 'GS', sport: 'basketball', league: 'nba' },
      ],
      { now: NOW, fetchImpl },
    );
    expect(games.map((g) => g.id)).toEqual(['c']);
  });

  it('fetches the CORRECTED slug for a well-known typo (ncaa → college-football)', async () => {
    const urls = [];
    const fetchImpl = vi.fn(async (url) => {
      urls.push(url);
      return json(scoreboard([event({ id: 'g', away: { abbr: 'UCLA', score: '0' }, home: { abbr: 'USC', score: '0' } })]));
    });
    const games = await fetchSports(
      [{ abbr: 'UCLA', sport: 'football', league: 'ncaa' }],
      { now: NOW, fetchImpl },
    );
    expect(urls[0]).toContain('/football/college-football/');
    expect(urls[0]).not.toContain('/ncaa/');
    expect(games.map((g) => g.id)).toEqual(['g']);
  });

  it('asks ESPN for every FBS game, not only the ranked ones, for college football', async () => {
    const fetchImpl = vi.fn(async () => json(scoreboard([])));
    await fetchSports([{ abbr: 'OKST', sport: 'football', league: 'ncaa' }], { now: NOW, fetchImpl });
    expect(fetchImpl.mock.calls[0][0]).toBe(
      'https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?groups=80',
    );
  });

  it('leaves other leagues\' scoreboard request unchanged', async () => {
    const fetchImpl = vi.fn(async () => json(scoreboard([])));
    await fetchSports([{ abbr: 'SF', sport: 'football', league: 'nfl' }], { now: NOW, fetchImpl });
    expect(fetchImpl.mock.calls[0][0]).toBe(
      'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard',
    );
  });

  describe('college team schedules', () => {
    // An ESPN team-schedule event: status lives on the competition, the score
    // is { displayValue }, and the logo sits in team.logos[].
    function schedEvent({ id, date, away, home, state = 'pre', score }) {
      const c = (abbr, homeAway) => ({
        homeAway,
        team: { abbreviation: abbr, logos: [{ href: `https://a.espncdn.com/ncaa/${abbr}.png` }] },
        ...(score ? { score: { value: Number(score), displayValue: score } } : {}),
      });
      return {
        id,
        date,
        competitions: [
          { status: { type: { state, shortDetail: 'Sat 4:15 PM' } }, competitors: [c(home, 'home'), c(away, 'away')] },
        ],
      };
    }
    const feedsFor = (scoreboardEvents, scheduleEvents) =>
      vi.fn(async (url) =>
        url.includes('/schedule')
          ? json({ events: scheduleEvents })
          : json(scoreboard(scoreboardEvents, [{ abbreviation: 'NCAAF' }])),
      );
    const OKST = [{ abbr: 'OKST', sport: 'football', league: 'ncaa' }];

    it("reads the team's schedule after the scoreboard", async () => {
      const fetchImpl = feedsFor([], []);
      await fetchSports(OKST, { now: NOW, fetchImpl });
      expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
        'https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?groups=80',
        'https://site.api.espn.com/apis/site/v2/sports/football/college-football/teams/OKST/schedule',
        'https://site.api.espn.com/apis/site/v2/sports/football/college-football/teams/OKST/schedule?seasontype=3',
      ]);
    });

    it("shows a men's basketball game from the team's schedule, read by ESPN id", async () => {
      const fetchImpl = vi.fn(async (url) =>
        url.endsWith('/teams/24/schedule')
          ? json({ events: [schedEvent({ id: '90', date: '2026-10-20T03:00Z', away: 'UNCO', home: 'STAN' })] })
          : json(url.includes('/schedule') ? { events: [] } : scoreboard([])),
      );
      const games = await fetchSports(
        [{ abbr: 'STAN', id: '24', sport: 'basketball', league: 'mens-college-basketball' }],
        { now: NOW, fetchImpl },
      );
      expect(fetchImpl.mock.calls[0][0]).toBe(
        'https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard?groups=50',
      );
      expect(games.map((g) => [g.id, g.league])).toEqual([['90', 'NCAAM']]);
    });

    it('shows a postseason game from the postseason schedule', async () => {
      const bowl = schedEvent({ id: '95', date: '2026-10-24T00:30Z', away: 'ORST', home: 'OKST' });
      const fetchImpl = vi.fn(async (url) =>
        json(url.endsWith('?seasontype=3') ? { events: [bowl] } : url.includes('/schedule') ? { events: [] } : scoreboard([])),
      );
      const games = await fetchSports(OKST, { now: NOW, fetchImpl });
      expect(games.map((g) => g.id)).toEqual(['95']);
    });

    it('adds later games from the schedule and keeps one copy of a game in both feeds', async () => {
      const tonight = event({ id: '70', date: '2026-10-15T23:00Z', away: { abbr: 'OKST', score: '7' }, home: { abbr: 'ASU', score: '3' } });
      const fetchImpl = feedsFor(
        [tonight],
        [
          schedEvent({ id: '70', date: '2026-10-15T23:00Z', away: 'OKST', home: 'ASU', state: 'in', score: '0' }),
          schedEvent({ id: '77', date: '2026-10-22T23:00Z', away: 'KU', home: 'OKST' }),
        ],
      );
      const games = await fetchSports(OKST, { now: NOW, fetchImpl });
      expect(games.map((g) => g.id)).toEqual(['70', '77']);
      // The scoreboard's copy of the shared game wins.
      expect(games[0].away.score).toBe(7);
      expect(games[1]).toMatchObject({
        league: 'NCAAF',
        state: 'pre',
        away: { abbr: 'KU', score: null, logoUrl: 'https://a.espncdn.com/ncaa/KU.png' },
        home: { abbr: 'OKST' },
      });
    });

    it('drops schedule finals and games outside the window', async () => {
      const fetchImpl = feedsFor(
        [],
        [
          schedEvent({ id: 'old', date: '2026-10-11T23:00Z', away: 'TTU', home: 'OKST', state: 'post', score: '27' }),
          schedEvent({ id: 'far', date: '2026-11-30T23:00Z', away: 'OKST', home: 'BYU' }),
          schedEvent({ id: 'next', date: '2026-10-18T23:00Z', away: 'OKST', home: 'ASU' }),
        ],
      );
      expect((await fetchSports(OKST, { now: NOW, fetchImpl })).map((g) => g.id)).toEqual(['next']);
    });

    it("prefers another team's scoreboard copy over a schedule copy when the first team's scoreboard fails", async () => {
      // OKST and ASU are both followed and play each other. OKST is listed
      // first and its scoreboard read fails; ASU's scoreboard has the live score.
      const fetchImpl = vi.fn(async (url) => {
        if (url.includes('/schedule')) {
          return json({ events: [schedEvent({ id: '70', date: '2026-10-15T23:00Z', away: 'OKST', home: 'ASU', state: 'pre' })] });
        }
        if (fetchImpl.mock.calls.filter(([u]) => u.includes('/scoreboard')).length === 1) {
          return { ok: false, status: 503 };
        }
        return json(scoreboard(
          [event({ id: '70', date: '2026-10-15T23:00Z', away: { abbr: 'OKST', score: '21' }, home: { abbr: 'ASU', score: '17' }, state: 'in', shortDetail: 'Q3 4:12' })],
          [{ abbreviation: 'NCAAF' }],
        ));
      });
      const games = await fetchSports(
        [
          { abbr: 'OKST', sport: 'football', league: 'ncaa' },
          { abbr: 'ASU', sport: 'football', league: 'ncaa' },
        ],
        { now: NOW, fetchImpl },
      );
      expect(games).toHaveLength(1);
      expect(games[0]).toMatchObject({ id: '70', state: 'in', detail: 'Q3 4:12', away: { score: 21 }, home: { score: 17 } });
    });

    it('keeps the scoreboard games when the schedule feed fails', async () => {
      const fetchImpl = vi.fn(async (url) =>
        url.includes('/schedule')
          ? { ok: false, status: 500 }
          : json(scoreboard([event({ id: 's', away: { abbr: 'OKST', score: '0' }, home: { abbr: 'ASU', score: '0' } })])),
      );
      expect((await fetchSports(OKST, { now: NOW, fetchImpl })).map((g) => g.id)).toEqual(['s']);
    });

    it('still caps the merged list', async () => {
      const weekly = Array.from({ length: 12 }, (_, i) =>
        schedEvent({ id: `w${i}`, date: `2026-10-${String(16 + i % 12).padStart(2, '0')}T20:00Z`, away: 'OKST', home: `T${i}` }),
      );
      expect(await fetchSports(OKST, { now: NOW, fetchImpl: feedsFor([], weekly) })).toHaveLength(9);
    });

    it('reshapes junk schedule payloads to no events', () => {
      expect(scheduleAsScoreboard(null, 'NCAAF')).toEqual({ events: [], leagues: [{ abbreviation: 'NCAAF' }] });
      expect(parseScoreboard(scheduleAsScoreboard({ events: [{}, { competitions: [{}] }] }, 'NCAAF'), 'OKST', NOW)).toEqual([]);
    });
  });

  it('does not spend a request on an ESPN-unsupported league', async () => {
    const fetchImpl = vi.fn(async () => json(scoreboard([event({ id: 'x' })])));
    const games = await fetchSports(
      [{ abbr: 'GSV', sport: 'hockey', league: 'pwhl' }],
      { now: NOW, fetchImpl },
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(games).toEqual([]);
  });

  it('collapses a duplicate game two followed teams share', async () => {
    const shared = event({ id: 'dup', away: { abbr: 'SF', score: '3' }, home: { abbr: 'GS', score: '4' } });
    const fetchImpl = vi.fn(async () => json(scoreboard([shared])));
    const games = await fetchSports(
      [
        { abbr: 'SF', sport: 'a', league: 'x' },
        { abbr: 'GS', sport: 'b', league: 'y' },
      ],
      { now: NOW, fetchImpl },
    );
    expect(games).toHaveLength(1);
  });
});

describe('createSportsFetcher', () => {
  it('primes an empty list to [] (not null) so the tile can say "No upcoming games"', async () => {
    const store = createSportsFetcher({
      teams: [],
      fetchImpl: vi.fn(),
      setIntervalImpl: () => ({ unref() {} }),
    });
    expect(store.get()).toBeNull();
    await store.ready();
    expect(store.get()).toEqual([]);
  });

  it('serves fetched games from get() after priming', async () => {
    // createSportsFetcher uses the real clock (no injected `now`), so date the
    // event at today — a fixed past date would silently fall out of the 14-day
    // window as the calendar advances and flake this test.
    const fetchImpl = vi.fn(async () => json(scoreboard([event({ id: 'a', date: new Date().toISOString() })])));
    const store = createSportsFetcher({
      teams: [{ abbr: 'SF', sport: 'football', league: 'nfl' }],
      fetchImpl,
      setIntervalImpl: () => ({ unref() {} }),
    });
    await store.ready();
    expect(store.get()).toHaveLength(1);
  });

  it('strips the server-only logoUrl from the served snapshot, keeping the local logo path', async () => {
    // Dated at today for the same reason as the priming test above (real clock).
    const fetchImpl = vi.fn(async () => json(scoreboard([event({ id: 'a', date: new Date().toISOString() })])));
    const store = createSportsFetcher({
      teams: [{ abbr: 'SF', sport: 'football', league: 'nfl' }],
      fetchImpl,
      setIntervalImpl: () => ({ unref() {} }),
    });
    await store.ready();
    const g = store.get()[0];
    expect(g.away).not.toHaveProperty('logoUrl');
    expect(g.home).not.toHaveProperty('logoUrl');
    expect(g.away.logo).toMatch(/^api\/sports\/logo\//);
  });
});

function json(body) {
  return { ok: true, status: 200, json: async () => body };
}
