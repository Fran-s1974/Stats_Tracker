require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const SPORTMONKS_API_TOKEN = process.env.SPORTMONKS_API_TOKEN;

let cache = { data: [], timestamp: null, stale: true };

// Sportmonks Type IDs mapping (v3)
// 42: Shots Total, 86: Shots On Target, 56: Fouls Committed, 80: Passes, 78: Tackles
const TYPE_IDS = { 42: 'SHOTS_TOTAL', 86: 'SHOTS_ON_TARGET', 56: 'FOULS_COMMITTED', 80: 'PASSES', 78: 'TACKLES' };

async function fetchSportmonksLivescores() {
  if (!SPORTMONKS_API_TOKEN || SPORTMONKS_API_TOKEN.includes('tu_token_de_sportmonks_aquí')) {
    return { cached: false, matches: [] };
  }
  try {
    const url = new URL('https://api.sportmonks.com/v3/football/livescores/inplay');
    url.searchParams.set('api_token', SPORTMONKS_API_TOKEN);
    url.searchParams.set('include', 'participants;scores;periods;league;lineups.details');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(url.toString(), { headers: { Accept: 'application/json' } });
    clearTimeout(timeoutId);
    if (!res.ok) {
      if (cache.data && cache.data.length > 0) return { cached: true, stale: true, matches: cache.data };
      return { cached: false, matches: [] };
    }
    const json = await res.json();
    const matches = json.data?.map(fixture => {
      const leagueName = fixture.league?.name || fixture.league || 'Liga Desconocida';
      const homeTeam = fixture.home_team?.name || 'Equipo Local';
      const awayTeam = fixture.away_team?.name || 'Equipo Visitante';
      const homeScore = fixture.home_score ?? 0;
      const awayScore = fixture.away_score ?? 0;
      const minute = fixture.minute ?? 0;
      const matchId = 'm' + fixture.id;
      const players = [];
      const participants = fixture.participants || [];
      participants.forEach(p => {
        const playerId = p.player?.id || p.id;
        const playerName = p.player?.name || p.name || 'Jugador';
        const playerTeam = p.team?.name || p.team?.original_name || homeTeam;
        const position = p.position || p.pos || 'UNK';
        const onPitch = p.on_pitch || p.onPitch || false;
        const stats = { shots_total: 0, shots_on_target: 0, fouls_committed: 0, fouls_drawn: 0, passes: 0, tackles: 0, saves: 0 };
        if (fixture.lineups && fixture.lineups.details) {
          const detail = fixture.lineups.details.find(d => d.type_id);
          if (detail && detail.stats) {
            if (detail.type_id === 42) stats.shots_total = detail.stats.total || 0;
            if (detail.type_id === 86) stats.shots_on_target = detail.stats.on_target || 0;
            if (detail.type_id === 56) stats.fouls_committed = detail.stats.fouls_committed || 0;
            if (detail.type_id === 80) stats.passes = detail.stats.passes || 0;
            if (detail.type_id === 78) stats.tackles = detail.stats.tackles || 0;
          }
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
          id: playerId.toString(),
          name: playerName,
          team: playerTeam,
          pos: position,
          onPitch: !!onPitch,
          stats: { ...stats }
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
        status: fixture.status || 'LIVE',
        players: players
      };
    }) || [];
    cache = { data: matches, timestamp: new Date(), stale: false };
    return { cached: true, stale: false, matches: matches };
  } catch (err) {
    if (cache.data && cache.data.length > 0) return { cached: true, stale: true, matches: cache.data };
    return { cached: false, matches: [] };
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