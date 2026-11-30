require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const SPORTMONKS_API_TOKEN = process.env.SPORTMONKS_API_TOKEN;

// Caché en memoria: 15 segundos según requisito de despliegue en Render
const CACHE_TTL_MS = 15000;
let cache = { data: [], timestamp: null, stale: true };

// Ligas del plan Starter (trial) — parametrizable por variable de entorno SPORTMONKS_LEAGUE_IDS
const SPORTMONKS_LEAGUE_IDS = (process.env.SPORTMONKS_LEAGUE_IDS || '648,82,564,636,8')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

/**
 * Sportmonks API v3 — Type IDs para estadísticas de jugadores (Football).
 * NOTA: Revisá estos IDs según tu plan de Sportmonks, ya que pueden variar
 * ligeramente entre planes (Demo / Core / Pro).
 */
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

function toISODate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function fetchSportmonksFixturesBetween(startDate, endDate) {
  if (!SPORTMONKS_API_TOKEN || SPORTMONKS_API_TOKEN.includes('tu_token_de_sportmonks_aquí')) {
    return [];
  }

  try {
    const url = new URL(`https://api.sportmonks.com/v3/football/fixtures/between/${startDate}/${endDate}`);
    url.searchParams.set('api_token', SPORTMONKS_API_TOKEN);
    url.searchParams.set('include', 'participants;league;state');

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    const res = await fetch(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!res.ok) return [];
    const json = await res.json();
    const fixtures = json.data || [];

    // Filtrar por ligas configuradas si el plan lo permite (Sportmonks no filtra por league_id en este endpoint
    // en todos los planes, así que aplicamos el filtro en backend para reducir ruido)
    if (SPORTMONKS_LEAGUE_IDS.length > 0) {
      const filtered = fixtures.filter(f => {
        const lid = String(f.league_id || f.league?.id || '');
        return SPORTMONKS_LEAGUE_IDS.includes(lid);
      });
      console.log(`[sportmonks] fixtures/between crudos: ${fixtures.length}, filtrados por liga (${SPORTMONKS_LEAGUE_IDS.join(',')}): ${filtered.length}`);
      return filtered;
    }

    console.log(`[sportmonks] fixtures/between crudos: ${fixtures.length}`);
    return fixtures;
  } catch (err) {
    console.warn('[sportmonks] fixtures/between error:', err.message);
    return [];
  }
}

/**
 * Extrae el nombre real de un equipo desde la estructura de participants de Sportmonks v3.
 * Revisa name, short_code y meta?.location para evitar nombres genéricos.
 */
function extractTeamName(participant, fallback) {
  if (!participant) return fallback || 'Equipo';
  // participant puede ser un objeto con { name, short_code, meta: { location: 'home|away' } }
  // o directamente { name: '...' }
  const name = participant.name || participant.short_code || null;
  if (name) return name;
  // A veces viene anidado en participant.team.name
  if (participant.team && participant.team.name) return participant.team.name;
  if (participant.team && participant.team.short_code) return participant.team.short_code;
  return fallback || 'Equipo';
}

/**
 * Transforma un fixture crudo de Sportmonps v3 al formato interno de la app.
 * @param {Object} fixture - Fixture crudo de la API
 * @param {boolean} isLive - Si proviene de livescores/inplay
 * @returns {Object} Partido mapeado con estado, minuto/starting_at y jugadores
 */
function transformSportmonksPayload(fixture, isLive) {
  const league = fixture.league || {};
  const leagueName = league.name || fixture.league_name || 'Liga Desconocida';
  const leagueId = String(league.id || fixture.league_id || '');
  const matchId = 'm' + fixture.id;

  // --- Nombres de equipos desde participants (estructura real de Sportmonks v3) ---
  const participants = Array.isArray(fixture.participants) ? fixture.participants : [];
  let homeTeam = 'Equipo Local';
  let awayTeam = 'Equipo Visitante';

  participants.forEach(p => {
    const loc = (p.meta && p.meta.location) ? String(p.meta.location).toLowerCase() : '';
    const name = extractTeamName(p, '');
    if (loc === 'home' || loc === 'h') homeTeam = name || homeTeam;
    else if (loc === 'away' || loc === 'a') awayTeam = name || awayTeam;
    // Si no hay meta.location, intentamos deducir por orden (primero home, segundo away)
    else if (!loc) {
      if (homeTeam === 'Equipo Local') homeTeam = name || homeTeam;
      else if (awayTeam === 'Equipo Visitante') awayTeam = name || awayTeam;
    }
  });

  // Fallback a campos planos si participants no trajo nada útil
  if (homeTeam === 'Equipo Local' && fixture.home_team) homeTeam = fixture.home_team.name || fixture.home_team.short_code || homeTeam;
  if (awayTeam === 'Equipo Visitante' && fixture.away_team) awayTeam = fixture.away_team.name || fixture.away_team.short_code || awayTeam;

  const starting_at = fixture.starting_at || null;
  const minute = isLive ? (fixture.minute ?? 0) : 0;

  // Detectar estado: LIVE / SCHEDULED / FT / etc.
  let status = 'SCHEDULED';
  if (isLive) {
    status = fixture.status || fixture.state?.name || 'LIVE';
  } else {
    status = fixture.status || fixture.state?.name || 'SCHEDULED';
  }
  if (!status || status === '') status = isLive ? 'LIVE' : 'SCHEDULED';

  // --- Jugadores desde lineups.details (solo para partidos en vivo con alineaciones) ---
  const players = [];
  if (isLive && fixture.lineups && fixture.lineups.details && Array.isArray(fixture.lineups.details)) {
    // Agrupar detalles por player_id para evitar duplicados
    const byPlayer = new Map();
    fixture.lineups.details.forEach(detail => {
      const pid = String(detail.player_id || '');
      if (!pid) return;
      if (!byPlayer.has(pid)) byPlayer.set(pid, { playerId: pid, stats: { ...DEFAULT_PLAYER_STATS }, name: detail.player_name || 'Jugador', team: '', pos: 'UNK' });
      const entry = byPlayer.get(pid);
      const mappedKey = TYPE_IDS[detail.type_id];
      if (!mappedKey || !detail.stats) return;
      const s = detail.stats;
      if (mappedKey === 'shots_total') entry.stats.shots_total = s.total ?? s.value ?? 0;
      if (mappedKey === 'shots_on_target') entry.stats.shots_on_target = s.on_target ?? s.total ?? s.value ?? 0;
      if (mappedKey === 'fouls_committed') entry.stats.fouls_committed = s.fouls_committed ?? s.value ?? 0;
      if (mappedKey === 'fouls_drawn') entry.stats.fouls_drawn = s.fouls_drawn ?? s.value ?? 0;
      if (mappedKey === 'passes') entry.stats.passes = s.passes ?? s.total ?? s.value ?? 0;
      if (mappedKey === 'tackles') entry.stats.tackles = s.tackles ?? s.value ?? 0;
      if (mappedKey === 'saves') entry.stats.saves = s.saves ?? s.value ?? 0;
      if (detail.player_name) entry.name = detail.player_name;
      if (detail.player_position) entry.pos = detail.player_position;
      if (detail.team_id) entry.team = String(detail.team_id);
    });

    byPlayer.forEach(entry => {
      players.push({
        id: entry.playerId,
        name: entry.name,
        team: entry.team,
        pos: entry.pos,
        onPitch: true,
        stats: entry.stats,
      });
    });
  }

  return {
    id: matchId,
    league: leagueName,
    league_id: leagueId,
    home: homeTeam,
    away: awayTeam,
    scoreHome: isLive ? (fixture.home_score ?? 0) : 0,
    scoreAway: isLive ? (fixture.away_score ?? 0) : 0,
    minute: minute,
    starting_at: starting_at,
    status: status,
    players: players,
  };
}

async function fetchSportmonksLivescores() {
  if (!SPORTMONKS_API_TOKEN || SPORTMONKS_API_TOKEN.includes('tu_token_de_sportmonks_aquí')) {
    console.warn('[sportmonks] Token no configurado. Devolviendo partidos vacíos.');
    return { cached: false, stale: false, matches: [] };
  }

  const now = Date.now();
  // Respetar TTL de caché de 15 segundos
  if (!cache.stale && cache.timestamp && (now - cache.timestamp.getTime()) < CACHE_TTL_MS && cache.data.length > 0) {
    return { cached: true, stale: false, matches: cache.data };
  }

  try {
    // 1) Partidos en vivo
    const liveUrl = new URL('https://api.sportmonks.com/v3/football/livescores/inplay');
    liveUrl.searchParams.set('api_token', SPORTMONKS_API_TOKEN);
    liveUrl.searchParams.set('include', 'participants;scores;periods;league;lineups.details;state');

    const liveController = new AbortController();
    const liveTimeout = setTimeout(() => liveController.abort(), 10000);

    const liveRes = await fetch(liveUrl.toString(), {
      headers: { Accept: 'application/json' },
      signal: liveController.signal,
    });
    clearTimeout(liveTimeout);

    let liveFixtures = [];
    if (liveRes.ok) {
      const liveJson = await liveRes.json();
      liveFixtures = liveJson.data || [];
      if (liveFixtures.length === 0) {
        console.log('[sportmonks] livescores/inplay devolvió 0 partidos en vivo.');
      }
    } else {
      console.warn(`[sportmonks] livescores/inplay HTTP ${liveRes.status}. Posible token inválido o include no permitido.`);
    }

    // Filtrar inplay por ligas configuradas
    if (SPORTMONKS_LEAGUE_IDS.length > 0) {
      const before = liveFixtures.length;
      liveFixtures = liveFixtures.filter(f => {
        const lid = String(f.league_id || f.league?.id || '');
        return SPORTMONKS_LEAGUE_IDS.includes(lid);
      });
      console.log(`[sportmonks] livescores/inplay crudos: ${before}, filtrados por liga (${SPORTMONKS_LEAGUE_IDS.join(',')}): ${liveFixtures.length}`);
    } else {
      console.log(`[sportmonks] livescores/inplay crudos: ${liveFixtures.length}`);
    }

    // 2) Fixtures de hoy y mañana (próximos)
    const hoy = new Date();
    const manana = new Date();
    manana.setDate(hoy.getDate() + 1);
    const upcomingFixtures = await fetchSportmonksFixturesBetween(toISODate(hoy), toISODate(manana));

    // 3) Mapear y combinar: EN VIVO primero, luego PRÓXIMOS
    const liveMatches = liveFixtures.map(f => transformSportmonksPayload(f, true));
    const upcomingMatches = upcomingFixtures.map(f => transformSportmonksPayload(f, false));

    // Evitar duplicados: si un partido en vivo también aparece en fixtures, quedarse con la versión en vivo
    const liveIds = new Set(liveMatches.map(m => m.id));
    const upcomingUnique = upcomingMatches.filter(m => !liveIds.has(m.id));

    const matches = [...liveMatches, ...upcomingUnique];

    if (matches.length === 0) {
      console.log('[sportmonks] Resultado combinado vacío: ni partidos en vivo ni próximos. El frontend mostrará el mensaje de "sin partidos disponibles".');
    } else {
      console.log(`[sportmonks] Partidos combinados: ${matches.length} (${liveMatches.length} en vivo, ${upcomingUnique.length} próximos).`);
    }

    cache = { data: matches, timestamp: new Date(), stale: false };

    return { cached: true, stale: false, matches };
  } catch (err) {
    console.warn('[sportmonks] fetchSportmonksLivescores error:', err.message);
    if (cache.data && cache.data.length > 0) {
      return { cached: true, stale: true, matches: cache.data };
    }
    return { cached: false, stale: false, matches: [] };
  }
}

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (_req, res) => {
  const ageSeconds = cache.timestamp ? (Date.now() - cache.timestamp.getTime()) / 1000 : null;
  res.json({ status: 'ok', serverTime: new Date().toISOString(), port: PORT, hasSportmonksToken: Boolean(SPORTMONKS_API_TOKEN && !SPORTMONKS_API_TOKEN.includes('tu_token_de_sportmonks_aquí')), cache: { dataCount: cache.data ? cache.data.length : 0, timestamp: cache.timestamp?.toISOString() || null, ageSeconds, stale: cache.stale || false } });
});

app.get('/api/live-matches', async (_req, res) => {
  const result = await fetchSportmonksLivescores();
  res.json({ cached: result.cached, matches: result.matches || [], stale: result.stale || false, timestamp: new Date().toISOString() });
});

app.get('/api/matches', async (_req, res) => {
  const result = await fetchSportmonksLivescores();
  res.json({ cached: result.cached, matches: result.matches || [], stale: result.stale || false, timestamp: new Date().toISOString() });
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => { console.log('🚀 Skill Score servidor escuchando en http://localhost:' + PORT); console.log('🔌 Endpoints: GET /api/health, GET /api/live-matches'); });

if (SPORTMONKS_API_TOKEN && !SPORTMONKS_API_TOKEN.includes('tu_token_de_sportmonks_aquí')) {
  console.log('⚡ Caché de Sportmonks activado (polling cada 15s)');
  setInterval(() => { fetchSportmonksLivescores(); }, 15000);
  fetchSportmonksLivescores();
} else { console.warn('⚠️  Sportmonks API token no configurado - modo demo'); }

module.exports = app;