require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const SPORTMONKS_API_TOKEN = process.env.SPORTMONKS_API_TOKEN;

// Caché en memoria: 15 segundos según requisito de despliegue en Render
let cache = { data: [], timestamp: null, stale: true };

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
    url.searchParams.set('include', 'participants;league');

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    const res = await fetch(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!res.ok) return [];
    const json = await res.json();
    return json.data || [];
  } catch (err) {
    return [];
  }
}

function mapSportmonksFixtureToMatch(fixture, isLive) {
  const leagueName = fixture.league?.name || fixture.league || 'Liga Desconocida';
  const homeTeam = fixture.home_team?.name || 'Equipo Local';
  const awayTeam = fixture.away_team?.name || 'Equipo Visitante';
  const matchId = 'm' + fixture.id;

  if (isLive) {
    const homeScore = fixture.home_score ?? 0;
    const awayScore = fixture.away_score ?? 0;
    const minute = fixture.minute ?? 0;

    const players = [];
    const participants = fixture.participants || [];

    participants.forEach(p => {
      const playerId = (p.player && p.player.id) ? p.player.id : (p.id || null);
      const playerName = (p.player && p.player.name) ? p.player.name : (p.name || 'Jugador');
      const playerTeam = (p.team && p.team.name) ? p.team.name : (p.team?.original_name || homeTeam);
      const position = p.position || p.pos || 'UNK';
      const onPitch = p.on_pitch || p.onPitch || false;

      const stats = { ...DEFAULT_PLAYER_STATS };

      if (fixture.lineups && fixture.lineups.details && Array.isArray(fixture.lineups.details)) {
        fixture.lineups.details.forEach(detail => {
          const detailBelongsToPlayer = detail.player_id == playerId || !detail.player_id;
          if (!detailBelongsToPlayer || !detail.stats) return;

          const mappedKey = TYPE_IDS[detail.type_id];
          if (!mappedKey) return;

          const s = detail.stats;
          if (mappedKey === 'shots_total') stats.shots_total = s.total ?? s.value ?? 0;
          if (mappedKey === 'shots_on_target') stats.shots_on_target = s.on_target ?? s.total ?? s.value ?? 0;
          if (mappedKey === 'fouls_committed') stats.fouls_committed = s.fouls_committed ?? s.value ?? 0;
          if (mappedKey === 'fouls_drawn') stats.fouls_drawn = s.fouls_drawn ?? s.value ?? 0;
          if (mappedKey === 'passes') stats.passes = s.passes ?? s.total ?? s.value ?? 0;
          if (mappedKey === 'tackles') stats.tackles = s.tackles ?? s.value ?? 0;
          if (mappedKey === 'saves') stats.saves = s.saves ?? s.value ?? 0;
        });
      }

      if (p.stats) {
        if (p.stats.shots_total !== undefined) stats.shots_total = p.stats.shots_total;
        if (p.stats.shots_on_target !== undefined) stats.shots_on_target = p.stats.shots_on_target;
        if (p.stats.fouls_committed !== undefined) stats.fouls_committed = p.stats.fouls_committed;
        if (p.stats.fouls_drawn !== undefined) stats.fouls_drawn = p.stats.fouls_drawn;
        if (p.stats.passes !== undefined) stats.passes = p.stats.passes;
        if (p.stats.tackles !== undefined) stats.tackles = p.stats.tackles;
        if (p.stats.saves !== undefined) stats.saves = p.stats.saves;
      }

      players.push({
        id: String(playerId),
        name: playerName,
        team: playerTeam,
        pos: position,
        onPitch: Boolean(onPitch),
        stats,
      });
    });

    return {
      id: matchId,
      league: leagueName,
      home: homeTeam,
      away: awayTeam,
      scoreHome: homeScore,
      scoreAway: awayScore,
      minute: minute,
      starting_at: fixture.starting_at || null,
      status: fixture.status || 'LIVE',
      players,
    };
  }

  // Upcoming / scheduled fixture
  return {
    id: matchId,
    league: leagueName,
    home: homeTeam,
    away: awayTeam,
    scoreHome: 0,
    scoreAway: 0,
    minute: 0,
    starting_at: fixture.starting_at || null,
    status: 'SCHEDULED',
    players: [],
  };
}

async function fetchSportmonksLivescores() {
  if (!SPORTMONKS_API_TOKEN || SPORTMONKS_API_TOKEN.includes('tu_token_de_sportmonks_aquí')) {
    return { cached: false, stale: false, matches: [] };
  }

  try {
    // 1) Partidos en vivo
    // Ligas del plan Starter (trial): 648, 82, 564, 636, 8 — el filtro por league_id se aplica en Sportmonks
    // vía parámetro 'filters' si el plan lo permite; por ahora se traen todos y el frontend filtra por nombre.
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
        console.log('[sportmonks] livescores/inplay devolvió 0 partidos en vivo. Revisá plan y type_ids.');
      }
    } else {
      console.warn(`[sportmonks] livescores/inplay HTTP ${liveRes.status}. Posible token inválido o include no permitido.`);
    }

    // 2) Fixtures de hoy y mañana (próximos)
    const hoy = new Date();
    const manana = new Date();
    manana.setDate(hoy.getDate() + 1);
    const upcomingFixtures = await fetchSportmonksFixturesBetween(toISODate(hoy), toISODate(manana));
    if (upcomingFixtures.length === 0) {
      console.log('[sportmonks] fixtures/between devolvió 0 próximos para hoy/mañana.');
    }

    // 3) Mapear y combinar: EN VIVO primero, luego PRÓXIMOS
    const liveMatches = liveFixtures.map(f => mapSportmonksFixtureToMatch(f, true));
    const upcomingMatches = upcomingFixtures.map(f => mapSportmonksFixtureToMatch(f, false));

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