require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const SPORTMONKS_API_TOKEN = (process.env.SPORTMONKS_API_TOKEN || '').trim();

// Caché en memoria: 15 segundos
const CACHE_TTL_MS = 15000;
let cache = {
  data: [],
  timestamp: null,
  stale: false,
};

// Ligas configuradas (separadas por coma en SPORTMONKS_LEAGUE_IDS)
const SPORTMONKS_LEAGUE_IDS = (process.env.SPORTMONKS_LEAGUE_IDS || '642,82,564,636,8')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// Type IDs de Sportmonks v3 para estadísticas de jugadores
const TYPE_IDS = {
  42: 'shots_total',
  86: 'shots_on_target',
  56: 'fouls_committed',
  57: 'fouls_drawn',
  80: 'passes',
  78: 'tackles',
  8: 'saves',
};

const DEFAULT_PLAYER_STATS = {
  shots_total: 0,
  shots_on_target: 0,
  fouls_committed: 0,
  fouls_drawn: 0,
  passes: 0,
  tackles: 0,
  saves: 0,
};

function hasValidToken() {
  return Boolean(
    SPORTMONKS_API_TOKEN && !SPORTMONKS_API_TOKEN.includes('tu_token_de_sportmonks_aquí')
  );
}

function toISODate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function extractTeamName(participants, location, fallbackIndex) {
  const list = Array.isArray(participants) ? participants : [];
  const match =
    list.find((p) => p?.meta?.location === location) ||
    list[fallbackIndex] ||
    {};

  return (
    match.name ||
    match.short_code ||
    match.participant?.name ||
    (location === 'home' ? 'Equipo Local' : 'Equipo Visitante')
  );
}

function extractScore(scores, location, fallbackScore = 0) {
  const list = Array.isArray(scores) ? scores : [];
  const current = list.find(
    (s) =>
      (s.description === 'CURRENT' || s.type?.developer_name === 'CURRENT') &&
      s.score?.participant === location
  );
  if (typeof current?.score?.goals === 'number') return current.score.goals;
  return typeof fallbackScore === 'number' ? fallbackScore : 0;
}

function extractMinute(fixture, isLive) {
  if (!isLive) return 0;
  const tickingPeriod = Array.isArray(fixture.periods)
    ? fixture.periods.find((p) => p?.ticking)
    : null;
  if (typeof tickingPeriod?.minutes === 'number') return tickingPeriod.minutes;
  if (typeof fixture.time?.minute === 'number') return fixture.time.minute;
  return 0;
}

function extractStatus(fixture, isLive) {
  if (isLive) return 'LIVE';
  const stateDev = String(fixture.state?.developer_name || fixture.state?.state || '').toUpperCase();
  if (stateDev.includes('LIVE') || stateDev.includes('INPLAY')) return 'LIVE';
  if (stateDev.includes('FT') || stateDev.includes('FULL_TIME') || stateDev.includes('FINISHED')) {
    return 'FT';
  }
  return 'SCHEDULED';
}

function extractPlayers(fixture, participants) {
  const lineups = Array.isArray(fixture.lineups) ? fixture.lineups : [];
  if (lineups.length === 0) return [];

  const byPlayer = new Map();

  lineups.forEach((item) => {
    const playerId = String(item.player_id || item.id || '');
    if (!playerId) return;

    const stats = { ...DEFAULT_PLAYER_STATS };
    const details = Array.isArray(item.details) ? item.details : [];

    details.forEach((detail) => {
      const typeId = detail.type_id ?? detail.type?.id;
      const key = TYPE_IDS[typeId];
      const val = detail.data?.value ?? detail.value ?? 0;
      if (key && typeof val === 'number') {
        stats[key] = val;
      }
    });

    const teamObj = Array.isArray(participants)
      ? participants.find((p) => String(p.id) === String(item.team_id))
      : null;

    byPlayer.set(playerId, {
      playerId,
      name:
        item.player_name ||
        item.player?.display_name ||
        item.player?.common_name ||
        item.player?.name ||
        'Jugador',
      team: teamObj?.name || 'Equipo',
      pos: item.position?.code || item.position?.name || 'JUG',
      onPitch: item.type_id !== 12,
      stats,
    });
  });

  const players = [];
  byPlayer.forEach((entry) => {
    players.push({
      id: entry.playerId,
      name: entry.name,
      team: entry.team,
      pos: entry.pos,
      onPitch: entry.onPitch,
      stats: entry.stats,
    });
  });

  return players;
}

function transformSportmonksPayload(fixture, isLive) {
  const league = fixture.league || {};
  const leagueName = league.name || fixture.league_name || 'Liga Desconocida';
  const leagueId = String(league.id || fixture.league_id || '');
  const participants = Array.isArray(fixture.participants) ? fixture.participants : [];

  const homeTeam = extractTeamName(participants, 'home', 0);
  const awayTeam = extractTeamName(participants, 'away', 1);
  const status = extractStatus(fixture, isLive);
  const minute = extractMinute(fixture, status === 'LIVE');
  const startingAt = fixture.starting_at || null;

  const homeLogo = extractTeamLogo(participants, 'home', 0);
  const awayLogo = extractTeamLogo(participants, 'away', 1);

  const scoreHome =
    status === 'LIVE' || status === 'FT'
      ? extractScore(fixture.scores, 'home', fixture.home_score ?? 0)
      : 0;
  const scoreAway =
    status === 'LIVE' || status === 'FT'
      ? extractScore(fixture.scores, 'away', fixture.away_score ?? 0)
      : 0;

return {
    id: `m${fixture.id}`,
    league: leagueName,
    league_id: leagueId,
    home: homeTeam,
    away: awayTeam,
    homeLogo,
    awayLogo,
    scoreHome,
    scoreAway,
    minute,
    starting_at: startingAt,
    status,
    players: extractPlayers(fixture, participants),
  };
}

function extractTeamLogo(participants, location, fallbackIndex) {
  const list = Array.isArray(participants) ? participants : [];
  const match =
    list.find((p) => p?.meta?.location === location) ||
    list[fallbackIndex] ||
    {};

  return match.image_path || match.participant?.image_path || null;
}

async function fetchJsonWithTimeout(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} - ${body.slice(0, 200)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSportmonksFixturesBetween(startDate, endDate) {
  const baseUrl = new URL(
    `https://api.sportmonks.com/v3/football/fixtures/between/${startDate}/${endDate}`
  );
  baseUrl.searchParams.set('api_token', SPORTMONKS_API_TOKEN);
  baseUrl.searchParams.set(
    'include',
    'participants;scores;periods;league;lineups.details;state'
  );
  if (SPORTMONKS_LEAGUE_IDS.length > 0) {
    baseUrl.searchParams.set('filters', `fixtureLeagues:${SPORTMONKS_LEAGUE_IDS.join(',')}`);
  }

  let page = 1;
  const allFixtures = [];
  let hasMore = true;

  while (hasMore && page <= 5) {
    const pageUrl = new URL(baseUrl.toString());
    pageUrl.searchParams.set('page', String(page));
    const json = await fetchJsonWithTimeout(pageUrl);
    const items = Array.isArray(json.data) ? json.data : [];
    allFixtures.push(...items);

    const nextPage = json.pagination?.next_page;
    hasMore = Boolean(nextPage);
    page += 1;
  }

  if (SPORTMONKS_LEAGUE_IDS.length > 0) {
    const before = allFixtures.length;
    const filtered = allFixtures.filter((f) => {
      const lid = String(f.league_id || f.league?.id || '');
      return SPORTMONKS_LEAGUE_IDS.includes(lid);
    });
    console.log(
      `[sportmonks] fixtures/between (${startDate}..${endDate}) crudos: ${before}, filtrados: ${filtered.length}`
    );
    return filtered;
  }

  console.log(
    `[sportmonks] fixtures/between (${startDate}..${endDate}) crudos: ${allFixtures.length}`
  );
  return allFixtures;
}

async function fetchSportmonksLivescores(forceRefresh = false) {
  if (!hasValidToken()) {
    console.warn('[sportmonks] Token no configurado. Devolviendo partidos vacíos.');
    return { cached: false, stale: false, matches: [] };
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    !cache.stale &&
    cache.timestamp &&
    now - cache.timestamp.getTime() < CACHE_TTL_MS &&
    Array.isArray(cache.data)
  ) {
    return { cached: true, stale: false, matches: cache.data };
  }

  try {
    // 1) Partidos en vivo
    const liveUrl = new URL('https://api.sportmonks.com/v3/football/livescores/inplay');
    liveUrl.searchParams.set('api_token', SPORTMONKS_API_TOKEN);
    liveUrl.searchParams.set(
      'include',
      'participants;scores;periods;league;lineups.details;state'
    );

    let liveFixtures = [];
    try {
      const liveJson = await fetchJsonWithTimeout(liveUrl);
      liveFixtures = Array.isArray(liveJson.data) ? liveJson.data : [];
    } catch (liveErr) {
      console.warn(`[sportmonks] livescores/inplay error: ${liveErr.message}`);
    }

    if (SPORTMONKS_LEAGUE_IDS.length > 0) {
      const before = liveFixtures.length;
      liveFixtures = liveFixtures.filter((f) => {
        const lid = String(f.league_id || f.league?.id || '');
        return SPORTMONKS_LEAGUE_IDS.includes(lid);
      });
      console.log(
        `[sportmonks] livescores/inplay crudos: ${before}, filtrados: ${liveFixtures.length}`
      );
    } else {
      console.log(`[sportmonks] livescores/inplay crudos: ${liveFixtures.length}`);
    }

    // 2) Próximos 7 días (hoy hasta +6 días) para cubrir filtros diarios y semanales
    const hoy = new Date();
    const hasta = new Date();
    hasta.setDate(hoy.getDate() + 6);

    let upcomingFixtures = [];
    try {
      upcomingFixtures = await fetchSportmonksFixturesBetween(
        toISODate(hoy),
        toISODate(hasta)
      );
    } catch (upcomingErr) {
      console.warn(`[sportmonks] fixtures/between error: ${upcomingErr.message}`);
    }

    // 3) Mapear y combinar (EN VIVO primero, luego PRÓXIMOS sin duplicados)
    const liveMatches = liveFixtures.map((f) => transformSportmonksPayload(f, true));
    const upcomingMatches = upcomingFixtures.map((f) => transformSportmonksPayload(f, false));

    const liveIds = new Set(liveMatches.map((m) => m.id));
    const upcomingUnique = upcomingMatches.filter((m) => !liveIds.has(m.id));

    const matches = [...liveMatches, ...upcomingUnique];
    console.log(
      `[sportmonks] Partidos combinados: ${matches.length} (${liveMatches.length} en vivo, ${upcomingUnique.length} próximos).`
    );

    cache = {
      data: matches,
      timestamp: new Date(),
      stale: false,
    };

    return { cached: true, stale: false, matches };
  } catch (err) {
    console.warn('[sportmonks] fetchSportmonksLivescores error:', err.message);
    if (Array.isArray(cache.data) && cache.data.length > 0) {
      cache.stale = true;
      return { cached: true, stale: true, matches: cache.data };
    }
    return { cached: false, stale: false, matches: [] };
  }
}

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (_req, res) => {
  const ageSeconds = cache.timestamp
    ? Number(((Date.now() - cache.timestamp.getTime()) / 1000).toFixed(1))
    : null;

  res.json({
    status: 'ok',
    serverTime: new Date().toISOString(),
    port: PORT,
    leagues: SPORTMONKS_LEAGUE_IDS,
    hasSportmonksToken: hasValidToken(),
    cache: {
      dataCount: Array.isArray(cache.data) ? cache.data.length : 0,
      timestamp: cache.timestamp ? cache.timestamp.toISOString() : null,
      ageSeconds,
      stale: Boolean(cache.stale),
    },
  });
});

app.get('/api/live-matches', async (_req, res) => {
  const result = await fetchSportmonksLivescores(false);
  res.json({
    cached: result.cached,
    matches: result.matches || [],
    stale: result.stale || false,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/matches', async (_req, res) => {
  const result = await fetchSportmonksLivescores(false);
  res.json({
    cached: result.cached,
    matches: result.matches || [],
    stale: result.stale || false,
    timestamp: new Date().toISOString(),
  });
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`🚀 Skill Score servidor escuchando en http://localhost:${PORT}`);
  console.log(`🔌 Endpoints: GET /api/health, GET /api/live-matches, GET /api/matches`);
  console.log(`🏆 Ligas configuradas: ${SPORTMONKS_LEAGUE_IDS.join(', ') || 'Todas'}`);
});

if (hasValidToken()) {
  console.log('⚡ Caché de Sportmonks activado (polling cada 15s)');
  fetchSportmonksLivescores(true);
  setInterval(() => {
    fetchSportmonksLivescores(false);
  }, CACHE_TTL_MS);
} else {
  console.warn('⚠️  Sportmonks API token no configurado - modo sin datos reales');
}

module.exports = app;

// Fin de server.js