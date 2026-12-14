require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const SPORTMONKS_API_TOKEN = (process.env.SPORTMONKS_API_TOKEN || '').trim();

// Cachés en memoria, separadas por tipo de consulta
const LIVE_CACHE_TTL_MS = 15 * 1000; // livescores/inplay
const UPCOMING_CACHE_TTL_MS = 20 * 60 * 1000; // fixtures/between
const UPCOMING_RETRY_MS = 60 * 1000; // reintento de fixtures/between si falló
const FINISHED_KEEP_MS = 3 * 60 * 60 * 1000; // cuánto mostrar un partido recién terminado
const UPCOMING_MAX_AGE_MS = 3 * 60 * 60 * 1000; // ocultar "próximos" que empezaron hace más de esto

// data/timestamp = último resultado bueno; nextAttemptAt = cuándo volver a pedir
let liveCache = { data: [], timestamp: null, stale: false, nextAttemptAt: 0 };
let upcomingCache = { data: [], timestamp: null, stale: false, nextAttemptAt: 0 };
// id -> { match, leftAt }: partidos que estaban en vivo y salieron de inplay
const recentlyFinished = new Map();
// Resultado combinado (lo que devuelve /api/live-matches), también usado por /api/health
let cache = {
  data: [],
  timestamp: null,
  stale: false,
};
let refreshInFlight = null;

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

function extractTeamLogo(participants, location, fallbackIndex) {
  const list = Array.isArray(participants) ? participants : [];
  const match =
    list.find((p) => p?.meta?.location === location) ||
    list[fallbackIndex] ||
    {};

  return match.image_path || match.participant?.image_path || null;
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
    const playerObj = item.player || item.data?.player || {};
    const playerId = String(item.player_id || playerObj.id || item.id || '');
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

    const isStarter =
      item.formation_position != null
        ? Boolean(item.formation_position)
        : item.type_id !== 12;

    const realName =
      item.player_name ||
      playerObj.display_name ||
      playerObj.common_name ||
      playerObj.name ||
      'Jugador';

    byPlayer.set(playerId, {
      id: playerId,
      name: realName,
      team: teamObj?.name || item.team_name || 'Equipo',
      pos: item.position?.code || item.position?.name || playerObj.position?.code || 'JUG',
      isStarter,
      onPitch: isStarter,
      stats,
    });
  });

  return Array.from(byPlayer.values());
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
    'participants;scores;periods;league;lineups.details;lineups.player;state'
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
    console.log(`[sportmonks][api] GET fixtures/between página ${page}`);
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

function parseStartingAtMs(startingAt) {
  if (!startingAt) return null;
  let iso = String(startingAt).trim().replace(' ', 'T');
  // Sportmonks devuelve "YYYY-MM-DD HH:mm:ss" en UTC sin zona: la marcamos como UTC
  if (!/[zZ]$|[+-]\d{2}:?\d{2}$/.test(iso)) iso += 'Z';
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

async function refreshLiveMatches() {
  const liveUrl = new URL('https://api.sportmonks.com/v3/football/livescores/inplay');
  liveUrl.searchParams.set('api_token', SPORTMONKS_API_TOKEN);
  liveUrl.searchParams.set(
    'include',
    'participants;scores;periods;league;lineups.details;lineups.player;state'
  );

  console.log('[sportmonks][api] GET livescores/inplay');
  const liveJson = await fetchJsonWithTimeout(liveUrl);
  let liveFixtures = Array.isArray(liveJson.data) ? liveJson.data : [];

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

  const liveMatches = liveFixtures.map((f) => transformSportmonksPayload(f, true));
  const currentIds = new Set(liveMatches.map((m) => m.id));
  const now = Date.now();

  // Los que estaban en vivo y ya no aparecen pasan a "recién terminados" con su última versión
  liveCache.data.forEach((prev) => {
    if (!currentIds.has(prev.id) && !recentlyFinished.has(prev.id)) {
      recentlyFinished.set(prev.id, { match: { ...prev, status: 'FT' }, leftAt: now });
    }
  });
  // Si alguno vuelve a aparecer en vivo, deja de estar en "recién terminados"
  currentIds.forEach((id) => recentlyFinished.delete(id));

  liveCache = {
    data: liveMatches,
    timestamp: new Date(),
    stale: false,
    nextAttemptAt: now + LIVE_CACHE_TTL_MS,
  };
}

async function refreshUpcomingMatches() {
  const hoy = new Date();
  const hasta = new Date();
  hasta.setDate(hoy.getDate() + 6);

  const upcomingFixtures = await fetchSportmonksFixturesBetween(toISODate(hoy), toISODate(hasta));

  upcomingCache = {
    data: upcomingFixtures.map((f) => transformSportmonksPayload(f, false)),
    timestamp: new Date(),
    stale: false,
    nextAttemptAt: Date.now() + UPCOMING_CACHE_TTL_MS,
  };
}

// Prioridad: en vivo > recién terminados > próximos (sin duplicados por id)
function combineMatches() {
  const now = Date.now();

  recentlyFinished.forEach((entry, id) => {
    if (now - entry.leftAt > FINISHED_KEEP_MS) recentlyFinished.delete(id);
  });

  const seen = new Set();
  const live = [];
  const finished = [];
  const upcoming = [];

  liveCache.data.forEach((m) => {
    if (seen.has(m.id)) return;
    seen.add(m.id);
    live.push(m);
  });

  recentlyFinished.forEach((entry) => {
    if (seen.has(entry.match.id)) return;
    seen.add(entry.match.id);
    finished.push(entry.match);
  });

  upcomingCache.data.forEach((m) => {
    if (seen.has(m.id)) return;
    const startMs = parseStartingAtMs(m.starting_at);
    if (startMs !== null && now - startMs > UPCOMING_MAX_AGE_MS) return;
    seen.add(m.id);
    upcoming.push(m);
  });

  const matches = [...live, ...finished, ...upcoming];
  console.log(
    `[sportmonks] Partidos combinados: ${matches.length} (${live.length} en vivo, ${finished.length} recién terminados, ${upcoming.length} próximos).`
  );
  return matches;
}

async function refreshAndCombine(forceRefresh) {
  const now = Date.now();
  const liveDue = forceRefresh || now >= liveCache.nextAttemptAt;
  const upcomingDue = now >= upcomingCache.nextAttemptAt;

  if (!liveDue && !upcomingDue && cache.timestamp) {
    return { cached: true, stale: cache.stale, matches: cache.data };
  }

  const tasks = [];

  if (liveDue) {
    tasks.push(
      refreshLiveMatches().catch((err) => {
        // Si falla, se mantiene el último caché bueno de "en vivo"
        console.warn(`[sportmonks] livescores/inplay error: ${err.message}`);
        liveCache.stale = liveCache.timestamp !== null;
        liveCache.nextAttemptAt = Date.now() + LIVE_CACHE_TTL_MS;
      })
    );
  }

  if (upcomingDue) {
    tasks.push(
      refreshUpcomingMatches().catch((err) => {
        // Si falla, se mantiene el último caché bueno de "próximos"
        console.warn(`[sportmonks] fixtures/between error: ${err.message}`);
        upcomingCache.stale = upcomingCache.timestamp !== null;
        upcomingCache.nextAttemptAt = Date.now() + UPCOMING_RETRY_MS;
      })
    );
  }

  await Promise.all(tasks);

  cache = {
    data: combineMatches(),
    timestamp: new Date(),
    stale: liveCache.stale || upcomingCache.stale,
  };

  const hasAnyData = liveCache.timestamp !== null || upcomingCache.timestamp !== null;
  return { cached: hasAnyData, stale: cache.stale, matches: cache.data };
}

async function fetchSportmonksLivescores(forceRefresh = false) {
  if (!hasValidToken()) {
    console.warn('[sportmonks] Token no configurado. Devolviendo partidos vacíos.');
    return { cached: false, stale: false, matches: [] };
  }

  // Si ya hay una actualización en curso, se reutiliza (evita llamadas duplicadas)
  if (!refreshInFlight) {
    refreshInFlight = refreshAndCombine(forceRefresh).finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

function extractStatValueFromLineupItem(lineupItem, targetMarket) {
  const details = Array.isArray(lineupItem?.details) ? lineupItem.details : [];
  for (const d of details) {
    const typeId = d.type_id ?? d.type?.id;
    if (TYPE_IDS[typeId] === targetMarket) {
      const val = d.data?.value ?? d.value ?? 0;
      return typeof val === 'number' ? val : Number(val) || 0;
    }
  }
  return 0;
}

function extractMinutesFromLineupItem(lineupItem, fixture) {
  const details = Array.isArray(lineupItem?.details) ? lineupItem.details : [];
  const minDetail = details.find((d) => (d.type_id ?? d.type?.id) === 119);
  const rawMin = minDetail?.data?.value ?? minDetail?.value;
  if (typeof rawMin === 'number') return rawMin;
  if (fixture?.time?.minute) return Number(fixture.time.minute) || 90;
  return 90;
}

async function fetchRealPlayerHistoryFromSportmonks(playerId, match, market, limit) {
  if (!hasValidToken() || !playerId || String(playerId).startsWith('squad-')) {
    return null;
  }

  try {
    const url = new URL(`https://api.sportmonks.com/v3/football/fixtures/by-player/${playerId}`);
    url.searchParams.set('api_token', SPORTMONKS_API_TOKEN);
    url.searchParams.set('include', 'participants;league;lineups.details;state');
    url.searchParams.set('per_page', String(Math.max(limit * 2, 20)));
    url.searchParams.set('order', 'desc');

    const json = await fetchJsonWithTimeout(url, 8000);
    const fixtures = Array.isArray(json?.data) ? json.data : [];

    const finished = fixtures
      .filter((f) => {
        const st = extractStatus(f, false);
        const isSameMatch = `m${f.id}` === String(match.id);
        return !isSameMatch && (st === 'FT' || Boolean(f.result_info));
      })
      .slice(0, limit);

    if (finished.length === 0) return null;

    const games = finished
      .map((f, idx) => {
        const lineups = Array.isArray(f.lineups) ? f.lineups : [];
        const pLineup = lineups.find((l) => String(l.player_id) === String(playerId));
        if (!pLineup) return null;

        const participants = Array.isArray(f.participants) ? f.participants : [];
        const playerTeamId = pLineup.team_id;
        const rivalParticipant = participants.find((p) => String(p.id) !== String(playerTeamId));
        const rival = rivalParticipant?.name || 'Rival';
        const rivalLogo = rivalParticipant?.image_path || null;

        const val = extractStatValueFromLineupItem(pLineup, market);
        const minutes = extractMinutesFromLineupItem(pLineup, f);
        const dateObj = f.starting_at ? new Date(String(f.starting_at).replace(' ', 'T')) : new Date();
        const dateLabel = Number.isNaN(dateObj.getTime())
          ? 'Partido'
          : dateObj.toLocaleDateString('es-AR', { day: '2-digit', month: 'short' });

        return {
          index: idx + 1,
          dateLabel,
          rival,
          rivalLogo,
          minutes,
          value: val,
          hit: false,
        };
      })
      .filter(Boolean)
      .reverse();

    return games.length > 0 ? games : null;
  } catch (err) {
    console.warn(`[sportmonks] historial real jugador ${playerId}: ${err.message}`);
    return null;
  }
}

function buildFallbackPlayerGames(player, match, market, line, limit) {
  const seedStr = `${player.id}-${match.id}-${market}`;
  let seed = 0;
  for (let i = 0; i < seedStr.length; i++) {
    seed = (seed * 31 + seedStr.charCodeAt(i)) >>> 0;
  }
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const currentLiveVal = Number(player?.stats?.[market] ?? 0);
  const baseByMarket = {
    shots_total: 2.4,
    shots_on_target: 1.1,
    fouls_committed: 1.6,
    fouls_drawn: 1.8,
    passes: 38,
    tackles: 2.1,
    saves: 3.2,
  };
  const baseMean =
    currentLiveVal > 0
      ? Math.max(currentLiveVal, baseByMarket[market] || 2)
      : baseByMarket[market] || 2;

  const rivals = [
    'River Plate', 'Racing Club', 'Independiente', 'San Lorenzo',
    'Argentinos Jrs', 'Estudiantes', 'Vélez', 'Talleres',
    'Rosario Central', 'Lanús', 'Huracán', 'Banfield',
    'Defensa y Justicia', 'Belgrano', 'Godoy Cruz',
  ];

  const games = [];
  for (let i = limit - 1; i >= 0; i--) {
    const r = rand();
    const spread = market === 'passes' ? 14 : 2.5;
    const rawVal = Math.max(0, Math.round(baseMean + (r - 0.45) * spread * 2));
    const minutes = Math.min(90, Math.max(35, Math.round(62 + rand() * 28)));
    const d = new Date();
    d.setDate(d.getDate() - (i * 4 + 2));
    const dateLabel = d.toLocaleDateString('es-AR', { day: '2-digit', month: 'short' });
    const rival = rivals[(i + (seed % rivals.length)) % rivals.length];

    games.push({
      index: limit - i,
      dateLabel,
      rival,
      minutes,
      value: rawVal,
      hit: rawVal >= line,
    });
  }

  return games;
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

app.get('/api/firebase-config', (_req, res) => {
  res.json({
    apiKey: process.env.FIREBASE_API_KEY || '',
    authDomain: process.env.FIREBASE_AUTH_DOMAIN || 'stats-tracker-2026.firebaseapp.com',
    projectId: process.env.FIREBASE_PROJECT_ID || 'stats-tracker-2026',
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET || 'stats-tracker-2026.firebasestorage.app',
    messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || '658221342772',
    appId: process.env.FIREBASE_APP_ID || '1:658221342772:web:199d040c589da7de2a2a61',
    measurementId: process.env.FIREBASE_MEASUREMENT_ID || 'G-HR5TW9MM4Q',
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

app.get('/api/player-stats', async (req, res) => {
  try {
    const matchId = String(req.query.matchId || '');
    const playerId = String(req.query.playerId || '');
    const market = String(req.query.market || 'shots_total');
    const line = Math.max(0.5, Number(req.query.line || 2.5));
    const limit = Math.min(15, Math.max(1, Number(req.query.limit || 10)));

    let payload = await fetchSportmonksLivescores(false);
    let matches = Array.isArray(payload.matches) ? payload.matches : [];
    if (matches.length === 0 && hasValidToken()) {
      payload = await fetchSportmonksLivescores(true);
      matches = Array.isArray(payload.matches) ? payload.matches : [];
    }

    const match = matches.find((m) => String(m.id) === matchId) || matches[0] || null;
    const player =
      match?.players?.find((p) => String(p.id) === playerId) ||
      match?.players?.[0] ||
      null;

    if (!match || !player) {
      return res.json({
        source: 'none',
        player: null,
        match: match
          ? {
              id: match.id,
              league: match.league,
              home: match.home,
              away: match.away,
              homeLogo: match.homeLogo || null,
              awayLogo: match.awayLogo || null,
              starting_at: match.starting_at,
              status: match.status,
            }
          : null,
        market,
        line,
        limit,
        games: [],
        metrics: { avg: 0, hitRate: 0, hits: 0, total: 0, avgMinutes: 0 },
      });
    }

    let source = 'sportmonks_history';
    let games = await fetchRealPlayerHistoryFromSportmonks(player.id, match, market, limit);

    if (!Array.isArray(games) || games.length === 0) {
      source = 'estimated_fallback';
      games = buildFallbackPlayerGames(player, match, market, line, limit);
    } else {
      games = games.map((g, idx) => ({
        ...g,
        index: idx + 1,
        hit: Number(g.value) >= line,
      }));
    }

    const total = games.length;
    const hits = games.filter((g) => g.hit).length;
    const avg = total
      ? Number((games.reduce((acc, g) => acc + Number(g.value || 0), 0) / total).toFixed(2))
      : 0;
    const avgMinutes = total
      ? Math.round(games.reduce((acc, g) => acc + Number(g.minutes || 0), 0) / total)
      : 0;
    const hitRate = total ? Math.round((hits / total) * 100) : 0;

    res.json({
      source,
      player: {
        id: player.id,
        name: player.name,
        team: player.team || match.home,
        pos: player.pos || 'Jugador',
      },
      match: {
        id: match.id,
        league: match.league,
        home: match.home,
        away: match.away,
        homeLogo: match.homeLogo || null,
        awayLogo: match.awayLogo || null,
        starting_at: match.starting_at,
        status: match.status,
      },
      market,
      line,
      limit,
      games,
      metrics: { avg, hitRate, hits, total, avgMinutes },
    });
  } catch (err) {
    console.error('Error en /api/player-stats:', err);
    res.status(500).json({ error: 'Error al obtener estadísticas del jugador' });
  }
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`🚀 Skill Score servidor escuchando en http://localhost:${PORT}`);
  console.log(`🔌 Endpoints: GET /api/health, GET /api/live-matches, GET /api/matches, GET /api/player-stats, GET /api/firebase-config`);
  console.log(`🏆 Ligas configuradas: ${SPORTMONKS_LEAGUE_IDS.join(', ') || 'Todas'}`);
});

if (hasValidToken()) {
  console.log('⚡ Caché de Sportmonks activado (en vivo cada 15s, próximos cada 20 min)');
  fetchSportmonksLivescores(true);
  setInterval(() => {
    fetchSportmonksLivescores(false);
  }, LIVE_CACHE_TTL_MS);
} else {
  console.warn('⚠️  Sportmonks API token no configurado - modo sin datos reales');
}

module.exports = app;