require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const path = require('path');
const crypto = require('crypto');
const { initializeApp: initializeFirebaseApp, cert } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

// Palabras prohibidas en la nota de un reporte (se comparan sin mayúsculas ni tildes).
// Editá esta lista para agregar o sacar palabras.
const BLOCKED_WORDS = [
  'bono', 'bonus', 'codigo', 'código', 'registrate', 'regístrate', 'casino', 'promo',
  'cupon', 'cupón', 'gratis', 'telegram', 'whatsapp', 'dm', 'privado', 'bet365',
  'codere', 'bplay', 'betsson', 'betano', 'betwarrior', 'jugadon', 'sportsbet',
];

const app = express();
// Render está detrás de un proxy: req.ip tiene que ser la IP real del usuario (rate limit)
app.set('trust proxy', 1);

// Headers de seguridad. La CSP está en modo REPORT-ONLY: no bloquea nada, solo avisa en la consola
// del navegador lo que no esté en la lista. Cuando no haya avisos, se puede pasar a modo estricto.
app.use(
  helmet({
    contentSecurityPolicy: {
      reportOnly: true,
      directives: {
        defaultSrc: ["'self'"],
        // La página tiene scripts y onclick inline; Firebase se carga desde gstatic y Analytics desde Google Tag Manager
        scriptSrc: [
          "'self'",
          "'unsafe-inline'",
          'https://www.gstatic.com',
          'https://www.googletagmanager.com',
          'https://apis.google.com',
          'https://challenges.cloudflare.com', // captcha (Turnstile)
        ],
        scriptSrcAttr: ["'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        // Logos de los equipos (CDN de Sportmonks) y foto de perfil de Google
        imgSrc: ["'self'", 'data:', 'https://cdn.sportmonks.com', 'https://*.googleusercontent.com'],
        connectSrc: [
          "'self'",
          'https://*.googleapis.com', // firestore, identitytoolkit, securetoken, firebaseinstallations
          'https://www.google-analytics.com',
          'https://*.google-analytics.com',
          'https://www.gstatic.com',
        ],
        // Login con Google: Firebase abre un iframe del authDomain
        frameSrc: [
          'https://*.firebaseapp.com',
          'https://accounts.google.com',
          'https://apis.google.com',
          'https://challenges.cloudflare.com', // captcha (Turnstile)
        ],
        formAction: ["'self'", 'https://*.mercadopago.com', 'https://*.mercadopago.com.ar'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'self'"],
        upgradeInsecureRequests: null,
      },
    },
    // El login con Google usa una ventana emergente: con "same-origin" se corta la comunicación con ella
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  })
);

app.use(express.json({ limit: '10kb' }));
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
  // Sin período corriendo (p. ej. entretiempo): el mayor minuto entre los períodos que haya
  const periodMinutes = Array.isArray(fixture.periods)
    ? fixture.periods.map((p) => p?.minutes).filter((n) => typeof n === 'number')
    : [];
  if (periodMinutes.length > 0) return Math.max(...periodMinutes);
  if (typeof fixture.time?.minute === 'number') return fixture.time.minute;
  return 0;
}

const FINISHED_STATES = ['FT', 'AET', 'FT_PEN', 'AWARDED'];

function getStateDev(fixture) {
  return String(fixture.state?.developer_name || fixture.state?.state || '').toUpperCase();
}

// Entretiempo o pausa (HT, BREAK, EXTRA_TIME_BREAK, PEN_BREAK)
function isBreakState(stateDev) {
  return stateDev === 'HT' || stateDev.includes('BREAK');
}

// El estado del partido manda, aunque venga de inplay
function extractStatus(fixture, isLive) {
  const stateDev = getStateDev(fixture);
  if (FINISHED_STATES.includes(stateDev) || stateDev.includes('FT')) return 'FT';
  if (isLive || isBreakState(stateDev) || stateDev.includes('LIVE') || stateDev.includes('INPLAY')) return 'LIVE';
  if (stateDev.includes('FULL_TIME') || stateDev.includes('FINISHED')) return 'FT';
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
  const period = status === 'LIVE' && isBreakState(getStateDev(fixture)) ? 'HT' : null;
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
    period,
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
    if (page === 5) {
      console.warn(
        `[sportmonks] fixtures/between llegó a la página 5 (el máximo)${hasMore ? ': quedaron partidos sin pedir' : ''}`
      );
    }
    page += 1;
  }

  if (SPORTMONKS_LEAGUE_IDS.length > 0) {
    return allFixtures.filter((f) => {
      const lid = String(f.league_id || f.league?.id || '');
      return SPORTMONKS_LEAGUE_IDS.includes(lid);
    });
  }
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
    liveFixtures = liveFixtures.filter((f) => {
      const lid = String(f.league_id || f.league?.id || '');
      return SPORTMONKS_LEAGUE_IDS.includes(lid);
    });
  }

  const inplayMatches = liveFixtures.map((f) => transformSportmonksPayload(f, true));
  const liveMatches = inplayMatches.filter((m) => m.status !== 'FT');
  const currentIds = new Set(liveMatches.map((m) => m.id));
  const now = Date.now();

  // Los que inplay ya marca como terminados entran directo a "recién terminados".
  // Se guarda su última versión, pero las 3 h se cuentan desde la primera vez que se vieron terminados.
  inplayMatches
    .filter((m) => m.status === 'FT')
    .forEach((m) => {
      const prev = recentlyFinished.get(m.id);
      recentlyFinished.set(m.id, { match: m, leftAt: prev ? prev.leftAt : now });
    });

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
  // Hasta hoy + 7 (en UTC, la fecha del servidor): así se cubre el séptimo día completo en hora argentina
  const hoy = new Date();
  const hasta = new Date();
  hasta.setDate(hoy.getDate() + 7);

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

  return [...live, ...finished, ...upcoming];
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

// ===================== Comunidad: reportes de jugadores =====================

// ---- Firebase Admin (credenciales en FIREBASE_SERVICE_ACCOUNT_BASE64) ----
let firebaseReady = false;
let firestore = null;
try {
  const b64 = (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 || '').trim();
  if (!b64) {
    console.warn('⚠️  FIREBASE_SERVICE_ACCOUNT_BASE64 no configurada: los endpoints de reportes responden 503.');
  } else {
    const serviceAccount = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    initializeFirebaseApp({ credential: cert(serviceAccount) });
    firestore = getFirestore();
    firebaseReady = true;
    console.log('🔐 Firebase Admin inicializado.');
  }
} catch (err) {
  // No se loguea el contenido de la credencial, solo el motivo
  console.warn(`⚠️  No se pudo inicializar Firebase Admin (${err.message}): los endpoints de reportes responden 503.`);
}

const REPORT_STATUSES = ['injured', 'suspended', 'not_called', 'doubtful', 'confirmed_starter'];
const REPORT_SOURCES = ['club', 'journalist', 'press_conference', 'other'];
const REPORT_NOTE_MAX = 140;
const REPORTS_PER_DAY = 5;
const ACCOUNT_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const REPORTS_RATE_LIMIT = 30; // requests por minuto por IP
const REPORTS_DAY_TIMEZONE = 'America/Argentina/Buenos_Aires';
const BLOCKED_TLDS = ['com', 'net', 'bet', 'io', 'ar', 'app', 'co', 'xyz', 'link', 'ly'];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendError(res, status, message) {
  return res.status(status).json({ error: message });
}

// Minúsculas y sin tildes
function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

const BLOCKED_WORDS_SET = new Set(BLOCKED_WORDS.map(normalizeText));
const LINK_REGEX = new RegExp(`(https?|www)|[a-z0-9-]+\\s*\\.\\s*(${BLOCKED_TLDS.join('|')})(?![a-z0-9])`);

// Devuelve el motivo del rechazo, o null si la nota está bien
function getNoteRejectionReason(note) {
  const norm = normalizeText(note);
  if (LINK_REGEX.test(norm)) return 'La nota no puede tener links.';
  if (norm.includes('@')) return 'La nota no puede tener "@".';
  // 7+ dígitos seguidos, también separados por espacios, puntos o guiones (11 2345-6789)
  if (/\d{7,}/.test(norm.replace(/(?<=\d)[\s.-]+(?=\d)/g, ''))) {
    return 'La nota no puede tener números de teléfono.';
  }
  const words = norm.split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((w) => BLOCKED_WORDS_SET.has(w))) return 'La nota tiene palabras no permitidas.';
  return null;
}

// Fecha del día (YYYY-MM-DD) en hora argentina, para el límite diario
function getReportDayKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: REPORTS_DAY_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

// Busca el partido en lo que el servidor ya tiene en caché (sin llamar a Sportmonks)
function findCachedMatch(matchId) {
  const id = String(matchId);
  const byId = (m) => String(m.id) === id;
  return (
    liveCache.data.find(byId) ||
    [...recentlyFinished.values()].map((e) => e.match).find(byId) ||
    upcomingCache.data.find(byId) ||
    null
  );
}

// ---- Rate limit en memoria por IP (ventana de 1 minuto). Cada ruta tiene su propio contador. ----
function createIpRateLimiter(maxPerMinute) {
  const hits = new Map(); // ip -> { windowStart, count }
  setInterval(() => {
    const now = Date.now();
    hits.forEach((entry, ip) => {
      if (now - entry.windowStart >= 60 * 1000) hits.delete(ip);
    });
  }, 60 * 1000).unref();

  return function ipRateLimiter(req, res, next) {
    const ip = req.ip || 'unknown';
    const now = Date.now();
    const entry = hits.get(ip);
    if (!entry || now - entry.windowStart >= 60 * 1000) {
      hits.set(ip, { windowStart: now, count: 1 });
      return next();
    }
    entry.count += 1;
    if (entry.count > maxPerMinute) {
      return sendError(res, 429, 'Demasiadas solicitudes. Probá de nuevo en un minuto.');
    }
    return next();
  };
}

const reportsRateLimiter = createIpRateLimiter(REPORTS_RATE_LIMIT); // /api/reports: 30 por minuto por IP

function requireFirebase(_req, res, next) {
  if (!firebaseReady) return sendError(res, 503, 'La comunidad no está disponible en este momento.');
  return next();
}

// Lee "Authorization: Bearer <idToken>" y lo verifica con Firebase
async function requireAuth(req, res, next) {
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return sendError(res, 401, 'Tenés que iniciar sesión.');
  try {
    req.user = await getAuth().verifyIdToken(match[1].trim());
    return next();
  } catch (_err) {
    return sendError(res, 401, 'Sesión inválida o vencida. Volvé a iniciar sesión.');
  }
}

async function isAdmin(uid) {
  const snap = await firestore.doc(`admins/${uid}`).get();
  return snap.exists;
}

async function requireAdmin(req, res, next) {
  try {
    if (!(await isAdmin(req.user.uid))) return sendError(res, 403, 'Solo un administrador puede hacer esto.');
    return next();
  } catch (err) {
    console.error('Error verificando admin:', err.message);
    return sendError(res, 500, 'Error al verificar permisos.');
  }
}

// ---- Emails descartables: no se aceptan en el registro (lo controla la página) ni en la comunidad ----
const DISPOSABLE_DOMAINS = [
  '10mail.org', '10minutemail.com', '10minutemail.net', 'anonbox.net', 'burnermail.io', 'byom.de',
  'discard.email', 'dispostable.com', 'dropmail.me', 'emailfake.com', 'emailondeck.com', 'fakeinbox.com',
  'fakemail.net', 'getairmail.com', 'getnada.com', 'grr.la', 'guerrillamail.biz', 'guerrillamail.com',
  'guerrillamail.de', 'guerrillamail.net', 'guerrillamail.org', 'guerrillamailblock.com', 'harakirimail.com',
  'inboxkitten.com', 'jetable.org', 'mail.gw', 'mail.tm', 'mailcatch.com', 'maildrop.cc', 'mailinator.com',
  'mailnesia.com', 'mailpoof.com', 'mailsac.com', 'minuteinbox.com', 'mintemail.com', 'moakt.com', 'mohmal.com',
  'mytemp.email', 'nada.email', 'pokemail.net', 'sharklasers.com', 'spam4.me', 'spamgourmet.com', 'temp-mail.io',
  'temp-mail.org', 'tempail.com', 'tempmail.com', 'tempmail.net', 'tempmail.plus', 'tempmailo.com', 'tempr.email',
  'throwawaymail.com', 'tmail.ws', 'tmpmail.net', 'tmpmail.org', 'trashmail.com', 'trashmail.de', 'trashmail.net',
  'yopmail.com', 'yopmail.fr', 'yopmail.net',
];
const DISPOSABLE_EMAIL_MESSAGE = 'Usá un email permanente para participar en la comunidad.';

// También cuenta los subdominios (x.mailinator.com)
function isDisposableEmail(email) {
  const domain = String(email || '').trim().toLowerCase().split('@')[1] || '';
  return Boolean(domain) && DISPOSABLE_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`));
}

// ---- Captcha (Cloudflare Turnstile). Sin las dos variables se saltea (para no romper local) ----
const TURNSTILE_SITE_KEY = (process.env.TURNSTILE_SITE_KEY || '').trim();
const TURNSTILE_SECRET_KEY = (process.env.TURNSTILE_SECRET_KEY || '').trim();
const CAPTCHA_ENABLED = Boolean(TURNSTILE_SITE_KEY && TURNSTILE_SECRET_KEY);
const CAPTCHA_RATE_LIMIT = 20; // POST /api/verify-captcha: 20 por minuto por IP
const CAPTCHA_ERROR_MESSAGE = 'No pudimos verificar que no seas un robot. Probá de nuevo.';
if (!CAPTCHA_ENABLED) {
  console.warn('⚠️  Captcha desactivado: faltan TURNSTILE_SITE_KEY o TURNSTILE_SECRET_KEY (se saltea la verificación).');
}

// Valida un token de Turnstile contra Cloudflare. Cada token sirve una sola vez.
async function verifyTurnstileToken(token) {
  if (!CAPTCHA_ENABLED) return true;
  const response = String(token || '').trim();
  if (!response || response.length > 2048) return false;
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret: TURNSTILE_SECRET_KEY, response }).toString(),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => null);
    if (!data?.success) console.warn('[captcha] token rechazado:', (data?.['error-codes'] || []).join(', ') || res.status);
    return Boolean(data?.success);
  } catch (err) {
    console.error('[captcha] no se pudo validar con Cloudflare:', err.message);
    return false;
  }
}

// GET /api/public-config: datos públicos que necesita la página (nunca secretos)
app.get('/api/public-config', (_req, res) => {
  res.json({
    disposableDomains: DISPOSABLE_DOMAINS,
    turnstileSiteKey: CAPTCHA_ENABLED ? TURNSTILE_SITE_KEY : null,
  });
});

// POST /api/verify-captcha { token }: la página lo llama antes de crear la cuenta
app.post('/api/verify-captcha', createIpRateLimiter(CAPTCHA_RATE_LIMIT), async (req, res) => {
  if (!CAPTCHA_ENABLED) return res.json({ ok: true, skipped: true });
  const valid = await verifyTurnstileToken(req.body?.token);
  if (!valid) return sendError(res, 400, CAPTCHA_ERROR_MESSAGE);
  return res.json({ ok: true });
});

app.use('/api/reports', reportsRateLimiter);

// POST /api/reports: publicar un reporte de jugador
app.post('/api/reports', requireFirebase, requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    // a) Baneado
    const bannedSnap = await firestore.doc(`banned/${uid}`).get();
    if (bannedSnap.exists) return sendError(res, 403, 'Tu cuenta no puede publicar reportes.');
    if (isDisposableEmail(req.user.email)) return sendError(res, 403, DISPOSABLE_EMAIL_MESSAGE);

    const official = await isAdmin(uid);
    const userRecord = await getAuth().getUser(uid);

    if (!official) {
      // b) Email verificado o login con Google
      const isGoogle = req.user.firebase?.sign_in_provider === 'google.com';
      if (!req.user.email_verified && !isGoogle) {
        return sendError(res, 403, 'Verificá tu email para publicar');
      }
      // c) Cuenta con 24 h o más
      const createdMs = Date.parse(userRecord.metadata?.creationTime || '');
      if (!Number.isFinite(createdMs) || Date.now() - createdMs < ACCOUNT_MIN_AGE_MS) {
        return sendError(res, 403, 'Tu cuenta tiene que tener al menos 24 h para publicar');
      }
      // Normas de la comunidad aceptadas
      const userDoc = await firestore.doc(`users/${uid}`).get();
      if (!userDoc.exists || !userDoc.data()?.acceptedRulesAt) {
        return sendError(res, 403, 'Aceptá las normas de la comunidad para publicar');
      }
    }

    // Validación del body
    const matchId = String(body.matchId ?? '').trim();
    const playerId = String(body.playerId ?? '').trim();
    const status = String(body.status ?? '').trim();
    const source = String(body.source ?? '').trim();
    if (!matchId || !playerId) return sendError(res, 400, 'Faltan matchId o playerId.');
    if (!REPORT_STATUSES.includes(status)) return sendError(res, 400, 'Estado no válido.');
    if (!REPORT_SOURCES.includes(source)) return sendError(res, 400, 'Fuente no válida.');

    if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') {
      return sendError(res, 400, 'La nota tiene que ser texto.');
    }
    const note = String(body.note || '').trim();
    if (note.length > REPORT_NOTE_MAX) {
      return sendError(res, 400, `La nota puede tener hasta ${REPORT_NOTE_MAX} caracteres.`);
    }
    const noteReason = note ? getNoteRejectionReason(note) : null;
    if (noteReason) return sendError(res, 400, noteReason);

    // Partido y jugador: solo de la caché del servidor; los nombres nunca salen del body
    const match = findCachedMatch(matchId);
    if (!match) return sendError(res, 404, 'Partido no encontrado.');
    const player = (Array.isArray(match.players) ? match.players : []).find(
      (p) => String(p.id) === playerId
    );
    if (!player) return sendError(res, 404, 'Jugador no encontrado en ese partido.');

    // Captcha: al final de los controles, para no gastar el token en un pedido que igual se rechaza
    if (!(await verifyTurnstileToken(body.captchaToken))) return sendError(res, 403, CAPTCHA_ERROR_MESSAGE);

    const emailPrefix = String(userRecord.email || req.user.email || '').split('@')[0];
    const authorName =
      String(userRecord.displayName || req.user.name || '').trim() || emailPrefix || 'Usuario';

    const statsRef = firestore.doc(`userStats/${uid}`);
    const reportRef = firestore.collection('reports').doc();
    const duplicateQuery = firestore
      .collection('reports')
      .where('authorUid', '==', uid)
      .where('matchId', '==', String(match.id))
      .where('playerId', '==', String(player.id))
      .where('status', '==', status)
      .limit(1);
    const day = getReportDayKey();

    await firestore.runTransaction(async (tx) => {
      // Los admins no tienen límite diario: ni se lee ni se actualiza userStats
      const [statsSnap, duplicateSnap] = await Promise.all([
        official ? null : tx.get(statsRef),
        tx.get(duplicateQuery),
      ]);

      // e) Mismo usuario + partido + jugador + estado
      if (!duplicateSnap.empty) throw new HttpError(409, 'Ya publicaste ese reporte para este jugador.');

      // d) Máximo 5 por día (salvo admins)
      if (!official) {
        const stats = statsSnap.exists ? statsSnap.data() : {};
        const count = stats.day === day ? Number(stats.count || 0) : 0;
        if (count >= REPORTS_PER_DAY) {
          throw new HttpError(429, `Llegaste al máximo de ${REPORTS_PER_DAY} reportes por día.`);
        }
        tx.set(statsRef, { day, count: count + 1 });
      }
      tx.set(reportRef, {
        matchId: String(match.id),
        matchLabel: `${match.home} vs ${match.away}`,
        kickoff: match.starting_at || null,
        playerId: String(player.id),
        playerName: player.name || '',
        teamName: player.team || '',
        status,
        source,
        note,
        authorUid: uid,
        authorName,
        official,
        confirms: 0,
        denies: 0,
        flags: 0,
        hidden: false,
        createdAt: FieldValue.serverTimestamp(),
      });
    });

    console.log(`[reports] nuevo reporte ${reportRef.id} (${status}) de ${uid}`);
    return res.status(201).json({ id: reportRef.id });
  } catch (err) {
    if (err instanceof HttpError) return sendError(res, err.status, err.message);
    console.error('Error en POST /api/reports:', err.message);
    return sendError(res, 500, 'No se pudo publicar el reporte.');
  }
});

// ---- Etapa 2: votos, flags y moderación ----
const VOTE_HIDE_MIN_DENIES = 5; // con 5+ "es falso" y más del doble que "confirmo", se oculta
const FLAG_HIDE_MIN = 3; // con 3+ reportes de abuso, se oculta

// Barreras para votar y reportar: no baneado y email verificado o Google (los admins no necesitan verificar)
async function checkParticipationBarriers(req) {
  const uid = req.user.uid;
  const bannedSnap = await firestore.doc(`banned/${uid}`).get();
  if (bannedSnap.exists) throw new HttpError(403, 'Tu cuenta no puede participar en la comunidad.');
  if (isDisposableEmail(req.user.email)) throw new HttpError(403, DISPOSABLE_EMAIL_MESSAGE);
  const userIsAdmin = await isAdmin(uid);
  const isGoogle = req.user.firebase?.sign_in_provider === 'google.com';
  if (!userIsAdmin && !req.user.email_verified && !isGoogle) {
    throw new HttpError(403, 'Verificá tu email para participar');
  }
  return { userIsAdmin };
}

function getReportRef(id) {
  const reportId = String(id || '').trim();
  if (!reportId || reportId.includes('/')) throw new HttpError(400, 'Reporte no válido.');
  return firestore.collection('reports').doc(reportId);
}

// GET /api/me: para que la interfaz sepa si el usuario es admin
app.get('/api/me', requireFirebase, requireAuth, async (req, res) => {
  try {
    return res.json({ uid: req.user.uid, admin: await isAdmin(req.user.uid) });
  } catch (err) {
    console.error('Error en GET /api/me:', err.message);
    return sendError(res, 500, 'No se pudo leer tu cuenta.');
  }
});

// POST /api/reports/:id/vote { value: 'confirm' | 'deny' }
app.post('/api/reports/:id/vote', requireFirebase, requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const value = String(req.body?.value ?? '').trim();
    if (value !== 'confirm' && value !== 'deny') return sendError(res, 400, 'Voto no válido.');
    const reportRef = getReportRef(req.params.id);
    await checkParticipationBarriers(req);

    const voteRef = reportRef.collection('votes').doc(uid);
    const result = await firestore.runTransaction(async (tx) => {
      const [reportSnap, voteSnap] = await Promise.all([tx.get(reportRef), tx.get(voteRef)]);
      if (!reportSnap.exists || reportSnap.data().hidden === true) {
        throw new HttpError(404, 'Reporte no encontrado.');
      }
      const report = reportSnap.data();
      if (report.authorUid === uid) throw new HttpError(403, 'No podés votar tu propio reporte.');

      const prev = voteSnap.exists ? voteSnap.data().value : null;
      if (prev === value) {
        throw new HttpError(409, value === 'confirm' ? 'Ya confirmaste este reporte.' : 'Ya marcaste este reporte como falso.');
      }

      let confirms = Number(report.confirms || 0);
      let denies = Number(report.denies || 0);
      if (prev === 'confirm') confirms = Math.max(0, confirms - 1);
      if (prev === 'deny') denies = Math.max(0, denies - 1);
      if (value === 'confirm') confirms += 1;
      else denies += 1;

      const hide = !report.official && denies >= VOTE_HIDE_MIN_DENIES && denies > confirms * 2;
      tx.set(voteRef, { value, votedAt: FieldValue.serverTimestamp() });
      tx.update(reportRef, { confirms, denies, ...(hide ? { hidden: true } : {}) });
      return { confirms, denies, hidden: hide };
    });

    return res.json(result);
  } catch (err) {
    if (err instanceof HttpError) return sendError(res, err.status, err.message);
    console.error('Error en POST /api/reports/:id/vote:', err.message);
    return sendError(res, 500, 'No se pudo registrar tu voto.');
  }
});

// POST /api/reports/:id/flag: reporte de abuso (uno por usuario)
app.post('/api/reports/:id/flag', requireFirebase, requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const reportRef = getReportRef(req.params.id);
    await checkParticipationBarriers(req);

    const flagRef = reportRef.collection('flags').doc(uid);
    const result = await firestore.runTransaction(async (tx) => {
      const [reportSnap, flagSnap] = await Promise.all([tx.get(reportRef), tx.get(flagRef)]);
      if (!reportSnap.exists || reportSnap.data().hidden === true) {
        throw new HttpError(404, 'Reporte no encontrado.');
      }
      const report = reportSnap.data();
      if (report.authorUid === uid) throw new HttpError(403, 'No podés reportar tu propio reporte.');
      if (flagSnap.exists) throw new HttpError(409, 'Ya reportaste este reporte.');

      const flags = Number(report.flags || 0) + 1;
      const hide = !report.official && flags >= FLAG_HIDE_MIN;
      tx.set(flagRef, { flaggedAt: FieldValue.serverTimestamp() });
      tx.update(reportRef, { flags, ...(hide ? { hidden: true } : {}) });
      return { flags, hidden: hide };
    });

    return res.json(result);
  } catch (err) {
    if (err instanceof HttpError) return sendError(res, err.status, err.message);
    console.error('Error en POST /api/reports/:id/flag:', err.message);
    return sendError(res, 500, 'No se pudo enviar el reporte de abuso.');
  }
});

// POST /api/reports/:id/restore: solo admin
app.post('/api/reports/:id/restore', requireFirebase, requireAuth, requireAdmin, async (req, res) => {
  try {
    const reportRef = getReportRef(req.params.id);
    const snap = await reportRef.get();
    if (!snap.exists) return sendError(res, 404, 'Reporte no encontrado.');
    const authorUid = String(snap.data().authorUid || '');
    if (authorUid && (await firestore.doc(`banned/${authorUid}`).get()).exists) {
      return sendError(res, 409, 'El autor está baneado');
    }
    // Se borran también los reportes de abuso ya hechos, para que el contador arranque de cero de verdad
    await firestore.recursiveDelete(reportRef.collection('flags'));
    await reportRef.update({ hidden: false, flags: 0 });
    console.log(`[reports] reporte ${reportRef.id} restaurado por ${req.user.uid}`);
    return res.json({ ok: true });
  } catch (err) {
    if (err instanceof HttpError) return sendError(res, err.status, err.message);
    console.error('Error en POST /api/reports/:id/restore:', err.message);
    return sendError(res, 500, 'No se pudo restaurar el reporte.');
  }
});

// DELETE /api/reports/:id: solo admin
app.delete('/api/reports/:id', requireFirebase, requireAuth, requireAdmin, async (req, res) => {
  try {
    const ref = getReportRef(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return sendError(res, 404, 'Reporte no encontrado.');
    // Borra el reporte con sus subcolecciones (votes y flags), para no dejar documentos huérfanos
    await firestore.recursiveDelete(ref);
    console.log(`[reports] reporte ${ref.id} borrado por ${req.user.uid}`);
    return res.json({ ok: true });
  } catch (err) {
    if (err instanceof HttpError) return sendError(res, err.status, err.message);
    console.error('Error en DELETE /api/reports:', err.message);
    return sendError(res, 500, 'No se pudo borrar el reporte.');
  }
});

// POST /api/admin/ban: solo admin. Banea y oculta todos los reportes del usuario.
app.post('/api/admin/ban', requireFirebase, requireAuth, requireAdmin, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const uid = String(body.uid ?? '').trim();
    const reason = String(body.reason ?? '').trim().slice(0, 300);
    if (!uid || uid.includes('/')) return sendError(res, 400, 'Falta un uid válido.');
    if (uid === req.user.uid) return sendError(res, 400, 'No podés banearte a vos mismo.');
    if (await isAdmin(uid)) return sendError(res, 400, 'No se puede banear a un administrador.');

    await firestore.doc(`banned/${uid}`).set({
      bannedAt: FieldValue.serverTimestamp(),
      reason,
      bannedBy: req.user.uid,
    });

    const reportsSnap = await firestore.collection('reports').where('authorUid', '==', uid).get();
    const docs = reportsSnap.docs;
    for (let i = 0; i < docs.length; i += 450) {
      const batch = firestore.batch();
      docs.slice(i, i + 450).forEach((d) => batch.update(d.ref, { hidden: true }));
      await batch.commit();
    }

    console.log(`[reports] usuario ${uid} baneado por ${req.user.uid}; ${docs.length} reportes ocultos`);
    return res.json({ ok: true, hiddenReports: docs.length });
  } catch (err) {
    console.error('Error en POST /api/admin/ban:', err.message);
    return sendError(res, 500, 'No se pudo banear al usuario.');
  }
});

// ===================== Suscripción Pro (Mercado Pago, preapproval sin plan) =====================
const MP_API = 'https://api.mercadopago.com';
const MP_ACCESS_TOKEN = (process.env.MP_ACCESS_TOKEN || '').trim();
const MP_WEBHOOK_SECRET = (process.env.MP_WEBHOOK_SECRET || '').trim();
const MP_PRICE_ARS = Number(process.env.MP_PRICE_ARS || 0);
const MP_TEST_PAYER_EMAIL = (process.env.MP_TEST_PAYER_EMAIL || '').trim();
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
const MP_ENABLED = process.env.MP_ENABLED === 'true';
const MP_ONLY_ADMINS = process.env.MP_ONLY_ADMINS === 'true';
const MP_CONFIGURED = Boolean(MP_ACCESS_TOKEN) && Boolean(MP_WEBHOOK_SECRET) && MP_PRICE_ARS > 0 && Boolean(PUBLIC_URL);
const BILLING_ENDED_STATUSES = ['cancelled', 'paused'];
const SUBSCRIBE_RATE_LIMIT = 10; // POST /api/billing/subscribe: pedidos por minuto por IP
const SUBSCRIBE_LOCK_MS = 2 * 60 * 1000; // candado mientras se crea una suscripción (vence solo si algo falla)

if (MP_ENABLED && !MP_CONFIGURED) {
  console.warn('⚠️  MP_ENABLED=true pero faltan MP_ACCESS_TOKEN, MP_WEBHOOK_SECRET, MP_PRICE_ARS o PUBLIC_URL: la suscripción queda deshabilitada.');
}

function isBillingEnabled() {
  return MP_ENABLED && MP_CONFIGURED && firebaseReady;
}

// Llamada a la API de Mercado Pago. Si responde error, se loguea el body completo.
async function mpFetch(method, apiPath, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(MP_API + apiPath, {
      method,
      headers: {
        Authorization: `Bearer ${MP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_err) {
      data = { raw: text };
    }
    if (!res.ok) {
      console.error(`[mp] ${method} ${apiPath} → HTTP ${res.status}: ${text}`);
    }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    console.error(`[mp] ${method} ${apiPath} falló: ${err.message}`);
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

function isValidUid(uid) {
  return typeof uid === 'string' && uid.length > 0 && uid.length <= 128 && !uid.includes('/');
}

function isPastDate(value) {
  const ms = Date.parse(value || '');
  return Number.isFinite(ms) && ms <= Date.now();
}

const BILLING_RESYNC_MS = 24 * 60 * 60 * 1000; // una suscripción autorizada se vuelve a consultar cada 24 h

// updatedAt puede ser un Timestamp de Firestore o un texto ISO
function getTimestampMs(value) {
  if (value && typeof value.toMillis === 'function') return value.toMillis();
  const ms = Date.parse(value || '');
  return Number.isFinite(ms) ? ms : null;
}

// ¿Hay que consultar a Mercado Pago antes de responder el estado?
function needsBillingSync(billing) {
  if (!billing?.preapprovalId || billing.status === 'cancelled') return false;
  if (billing.status !== 'authorized') return true;
  // Autorizada: si pasó la fecha del cobro o hace más de 24 h que no se consulta
  // (por si la cancelaron desde Mercado Pago y el webhook no llegó)
  const updatedMs = getTimestampMs(billing.updatedAt);
  return isPastDate(billing.nextPaymentDate) || updatedMs === null || Date.now() - updatedMs > BILLING_RESYNC_MS;
}

// GET /api/billing/config: público
app.get('/api/billing/config', (_req, res) => {
  res.json({
    enabled: isBillingEnabled(),
    priceArs: MP_PRICE_ARS > 0 ? MP_PRICE_ARS : 0,
    onlyAdmins: MP_ONLY_ADMINS,
  });
});

// POST /api/billing/subscribe: crea la suscripción (pending) y devuelve el link de pago
app.post('/api/billing/subscribe', createIpRateLimiter(SUBSCRIBE_RATE_LIMIT), requireFirebase, requireAuth, async (req, res) => {
  let billingRef = null;
  let locked = false;
  try {
    if (!isBillingEnabled()) return sendError(res, 503, 'La suscripción Pro todavía no está disponible.');
    const uid = req.user.uid;
    if (MP_ONLY_ADMINS && !(await isAdmin(uid))) {
      return sendError(res, 403, 'La suscripción Pro todavía no está disponible para tu cuenta.');
    }

    const userSnap = await firestore.doc(`users/${uid}`).get();
    if (userSnap.exists && userSnap.data()?.plan === 'pro') {
      return sendError(res, 409, 'Ya tenés el plan Pro.');
    }

    const payerEmail = MP_TEST_PAYER_EMAIL || req.user.email || '';
    if (!payerEmail) return sendError(res, 400, 'Tu cuenta no tiene un email para la suscripción.');

    // Candado por usuario: si ya se está creando una suscripción (dos clics seguidos), no se crea otra.
    // Va en un campo aparte (creatingUntil) para no pisar el estado real de la suscripción anterior.
    billingRef = firestore.doc(`billing/${uid}`);
    const previousData = await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(billingRef);
      const data = snap.exists ? snap.data() : {};
      if (Number(data.creatingUntil || 0) > Date.now()) {
        throw new HttpError(409, 'Ya estamos creando tu suscripción. Esperá unos segundos.');
      }
      tx.set(billingRef, { creatingUntil: Date.now() + SUBSCRIBE_LOCK_MS }, { merge: true });
      return data;
    });
    locked = true;

    // Si ya hay una suscripción creada, primero se sincroniza para no generar otra encima
    const previousId = String(previousData.preapprovalId || '');
    if (previousId) {
      const previous = await syncPreapproval(previousId);
      if (!previous.found && previous.httpStatus !== 404) {
        return sendError(res, 502, 'No se pudo verificar tu suscripción anterior. Probá de nuevo en un rato.');
      }
      if (previous.found && previous.status === 'authorized') {
        return sendError(res, 409, 'Ya tenés una suscripción activa.');
      }
      if (previous.found && previous.status === 'pending') {
        const cancelled = await mpFetch('PUT', `/preapproval/${encodeURIComponent(previousId)}`, { status: 'cancelled' });
        if (!cancelled.ok) {
          return sendError(res, 502, 'No se pudo cerrar tu suscripción anterior sin pagar. Probá de nuevo en un rato.');
        }
        console.log(`[mp] suscripción pendiente anterior de ${uid} cancelada: ${previousId}`);
      }
    }

    const result = await mpFetch('POST', '/preapproval', {
      reason: 'Stats Tracker Pro',
      external_reference: uid,
      payer_email: payerEmail,
      back_url: `${PUBLIC_URL}/?pago=ok`,
      status: 'pending',
      auto_recurring: {
        frequency: 1,
        frequency_type: 'months',
        transaction_amount: MP_PRICE_ARS,
        currency_id: 'ARS',
      },
    });

    const initPoint = result.data?.init_point;
    if (!result.ok || !result.data?.id || !initPoint) {
      return sendError(res, 502, 'Mercado Pago no pudo crear la suscripción. Probá de nuevo en un rato.');
    }

    // set sin merge: reemplaza el documento y con eso también libera el candado
    await billingRef.set({
      preapprovalId: String(result.data.id),
      status: 'pending',
      nextPaymentDate: null,
      proUntil: null,
      createdAt: FieldValue.serverTimestamp(),
    });

    locked = false;

    console.log(`[mp] suscripción creada para ${uid}: ${result.data.id}`);
    return res.json({ initPoint });
  } catch (err) {
    if (err instanceof HttpError) return sendError(res, err.status, err.message);
    console.error('Error en POST /api/billing/subscribe:', err.message);
    return sendError(res, 500, 'No se pudo iniciar la suscripción.');
  } finally {
    // Si se cortó antes de crear la suscripción, se libera el candado (si falla, vence solo a los 2 minutos)
    if (locked && billingRef) {
      await billingRef.set({ creatingUntil: FieldValue.delete() }, { merge: true }).catch((err) => {
        console.error('[mp] no se pudo liberar el candado de suscripción:', err.message);
      });
    }
  }
});

const MP_WEBHOOK_MAX_AGE_MS = 10 * 60 * 1000; // avisos con ts de más de 10 minutos se rechazan

// ts del header: Mercado Pago lo manda en segundos o en milisegundos según el aviso
function parseMpTimestampMs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? n * 1000 : n;
}

// Firma del aviso: HMAC-SHA256 de "id:{data.id};request-id:{x-request-id};ts:{ts};".
// Devuelve '' si está bien, o el motivo del rechazo.
function verifyMpSignature(req) {
  if (!MP_WEBHOOK_SECRET) return 'firma inválida';
  let ts = '';
  let v1 = '';
  String(req.headers['x-signature'] || '')
    .split(',')
    .forEach((part) => {
      const [key, ...rest] = part.split('=');
      const value = rest.join('=').trim();
      if (key.trim() === 'ts') ts = value;
      if (key.trim() === 'v1') v1 = value;
    });
  if (!ts || !/^[0-9a-f]+$/i.test(v1)) return 'firma inválida';

  let dataId = String(req.query['data.id'] ?? '');
  if (/^[a-z0-9]+$/i.test(dataId)) dataId = dataId.toLowerCase();
  const requestId = String(req.headers['x-request-id'] || '');

  // Si falta data.id o x-request-id, esa parte no va en el manifest
  let manifest = '';
  if (dataId) manifest += `id:${dataId};`;
  if (requestId) manifest += `request-id:${requestId};`;
  manifest += `ts:${ts};`;

  const expected = Buffer.from(crypto.createHmac('sha256', MP_WEBHOOK_SECRET).update(manifest).digest('hex'), 'hex');
  const received = Buffer.from(v1, 'hex');
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) return 'firma inválida';

  // El ts va firmado: si el aviso es viejo (o viene del futuro), se rechaza para que no se pueda reenviar
  const tsMs = parseMpTimestampMs(ts);
  if (tsMs === null || Math.abs(Date.now() - tsMs) > MP_WEBHOOK_MAX_AGE_MS) return 'aviso vencido';
  return '';
}

// Lee la suscripción en Mercado Pago y actualiza billing/{uid} y users/{uid} (idempotente).
// La usan el webhook, GET /api/billing/status y POST /api/billing/subscribe.
// Devuelve { found: true, uid, status } o { found: false, httpStatus }.
async function syncPreapproval(preapprovalId) {
  const result = await mpFetch('GET', `/preapproval/${encodeURIComponent(preapprovalId)}`);
  if (!result.ok || !result.data) return { found: false, httpStatus: result.status };
  const pre = result.data;
  const uid = String(pre.external_reference || '');
  if (!isValidUid(uid)) {
    console.warn(`[mp] preapproval ${pre.id} sin external_reference válido`);
    return { found: false, httpStatus: 0 };
  }
  const done = (status) => ({ found: true, uid, status });

  const billingRef = firestore.doc(`billing/${uid}`);
  const billingSnap = await billingRef.get();
  const billing = billingSnap.exists ? billingSnap.data() : {};
  const isCurrent = !billing.preapprovalId || String(billing.preapprovalId) === String(pre.id);
  const status = String(pre.status || '');
  const nextPaymentDate = pre.next_payment_date || null;

  if (status === 'authorized') {
    // Si el usuario ya tiene OTRA suscripción autorizada (verificada en Mercado Pago), se cancela esta para no cobrar dos veces
    if (billing.preapprovalId && !isCurrent && billing.status === 'authorized') {
      const other = await mpFetch('GET', `/preapproval/${encodeURIComponent(billing.preapprovalId)}`);
      if (other.ok && other.data?.status === 'authorized') {
        const cancelled = await mpFetch('PUT', `/preapproval/${encodeURIComponent(pre.id)}`, { status: 'cancelled' });
        console.warn(
          `[mp] ${uid} ya tiene la suscripción ${billing.preapprovalId} autorizada: la duplicada ${pre.id} ${cancelled.ok ? 'se canceló' : 'NO se pudo cancelar'}`
        );
        return done(cancelled.ok ? 'cancelled' : status);
      }
    }

    // Una suscripción autorizada pasa a ser la vigente, aunque se haya creado otra después
    const batch = firestore.batch();
    batch.set(firestore.doc(`users/${uid}`), { plan: 'pro', planSelected: true }, { merge: true });
    batch.set(
      billingRef,
      { preapprovalId: String(pre.id), status, nextPaymentDate, proUntil: null, updatedAt: FieldValue.serverTimestamp() },
      { merge: true }
    );
    await batch.commit();
    console.log(`[mp] ${uid} Pro activo (preapproval ${pre.id})`);
    return done(status);
  }

  if (!isCurrent) {
    console.log(`[mp] aviso de una suscripción anterior de ${uid} (${pre.id}, ${status}): se ignora`);
    return done(status);
  }

  if (BILLING_ENDED_STATUSES.includes(status)) {
    // Si ya había una fecha de fin (p. ej. al cancelar desde la app), se mantiene
    const alreadyEnded = BILLING_ENDED_STATUSES.includes(billing.status) && billing.proUntil;
    const proUntil = alreadyEnded ? billing.proUntil : nextPaymentDate || new Date().toISOString();
    await billingRef.set(
      { preapprovalId: String(pre.id), status, nextPaymentDate, proUntil, updatedAt: FieldValue.serverTimestamp() },
      { merge: true }
    );
    console.log(`[mp] ${uid} suscripción ${status}, Pro hasta ${proUntil}`);
    return done(status);
  }

  await billingRef.set(
    { preapprovalId: String(pre.id), status, nextPaymentDate, updatedAt: FieldValue.serverTimestamp() },
    { merge: true }
  );
  return done(status);
}

// A qué usuario corresponde un pago: por la suscripción o por external_reference
async function resolvePaymentUid(payment) {
  const preapprovalId = String(
    payment.metadata?.preapproval_id || payment.point_of_interaction?.transaction_data?.subscription_id || ''
  );
  if (preapprovalId) {
    const snap = await firestore.collection('billing').where('preapprovalId', '==', preapprovalId).limit(1).get();
    if (!snap.empty) return snap.docs[0].id;
  }
  const ext = String(payment.external_reference || '');
  if (isValidUid(ext) && (await firestore.doc(`billing/${ext}`).get()).exists) return ext;
  return '';
}

// Pago: se guarda en el historial (también los rechazados). Mismo id → mismo documento.
async function handlePaymentNotification(paymentId) {
  const result = await mpFetch('GET', `/v1/payments/${encodeURIComponent(paymentId)}`);
  if (!result.ok || !result.data) return;
  const payment = result.data;
  const uid = await resolvePaymentUid(payment);
  if (!uid) {
    console.warn(`[mp] pago ${payment.id} sin usuario asociado: no se guarda`);
    return;
  }
  await firestore.doc(`billing/${uid}/payments/${String(payment.id)}`).set(
    {
      status: payment.status || '',
      statusDetail: payment.status_detail || '',
      amount: Number(payment.transaction_amount || 0),
      currency: payment.currency_id || '',
      date: payment.date_approved || payment.date_created || null,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  console.log(`[mp] pago ${payment.id} de ${uid}: ${payment.status}`);
}

// POST /api/mp/webhook: la firma usa solo query y headers. Se responde 200 enseguida y se procesa después.
app.post('/api/mp/webhook', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  // Nunca se loguean la clave secreta, el token ni la firma: solo si vino
  console.log('[mp-webhook] recibido', {
    query: req.query,
    type: body.type || req.query.type || null,
    topic: body.topic || req.query.topic || null,
    tieneFirma: Boolean(req.headers['x-signature']),
  });

  if (!firebaseReady || !MP_ACCESS_TOKEN || !MP_WEBHOOK_SECRET) {
    console.warn('[mp-webhook] error: Mercado Pago o Firebase no están configurados (503)');
    return sendError(res, 503, 'Servicio no disponible.');
  }
  const rejection = verifyMpSignature(req);
  if (rejection) {
    console.warn(`[mp-webhook] ${rejection} (x-request-id: ${req.headers['x-request-id'] || '-'})`);
    return sendError(res, 401, rejection === 'aviso vencido' ? 'Aviso vencido.' : 'Firma inválida.');
  }

  const type = String(body.type || req.query.type || req.query.topic || '');
  // Solo el id de la query va firmado: el del body no se usa
  const id = String(req.query['data.id'] || '');
  res.sendStatus(200);

  setImmediate(async () => {
    try {
      if (!id) {
        console.warn(`[mp-webhook] ok, pero sin id (${type || 'sin tipo'}): no se procesa`);
        return;
      }
      if (type === 'subscription_preapproval') {
        const result = await syncPreapproval(id);
        console.log(`[mp-webhook] ok: ${type} ${id} → ${result.found ? result.status : `no se pudo leer (HTTP ${result.httpStatus})`}`);
      } else if (type === 'payment') {
        await handlePaymentNotification(id);
        console.log(`[mp-webhook] ok: ${type} ${id}`);
      } else {
        console.log(`[mp-webhook] ok: tipo ${type || 'desconocido'} ${id}, no se procesa`);
      }
    } catch (err) {
      console.error(`[mp-webhook] error procesando ${type} ${id}:`, err.message);
    }
  });
});

// GET /api/billing/status: estado de la suscripción; si terminó y pasó la fecha, vuelve a Free
app.get('/api/billing/status', requireFirebase, requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const billingRef = firestore.doc(`billing/${uid}`);
    let billingSnap = await billingRef.get();

    // Plan B por si el webhook no llega: se consulta a Mercado Pago si la suscripción no está autorizada ni cancelada,
    // o si está autorizada pero pasó la fecha del cobro o hace más de 24 h que no se revisa
    const stored = billingSnap.exists ? billingSnap.data() : null;
    if (MP_ACCESS_TOKEN && needsBillingSync(stored)) {
      try {
        const result = await syncPreapproval(String(stored.preapprovalId));
        if (result.found && result.status !== stored.status) {
          console.log(`[mp] ${uid} sincronizado desde /api/billing/status: ${stored.status} → ${result.status}`);
        }
        billingSnap = await billingRef.get();
      } catch (err) {
        console.error(`[mp] no se pudo sincronizar la suscripción de ${uid}:`, err.message);
      }
    }

    const userSnap = await firestore.doc(`users/${uid}`).get();
    const billing = billingSnap.exists ? billingSnap.data() : null;
    let plan = userSnap.exists && userSnap.data()?.plan === 'pro' ? 'pro' : 'free';

    if (billing && plan === 'pro' && BILLING_ENDED_STATUSES.includes(billing.status) && isPastDate(billing.proUntil)) {
      await firestore.doc(`users/${uid}`).set({ plan: 'free' }, { merge: true });
      plan = 'free';
      console.log(`[mp] ${uid} volvió a Free (Pro hasta ${billing.proUntil})`);
    }

    return res.json({
      plan,
      status: billing?.status || 'none',
      preapprovalId: billing?.preapprovalId || null,
      nextPaymentDate: billing?.nextPaymentDate || null,
      proUntil: billing?.proUntil || null,
    });
  } catch (err) {
    console.error('Error en GET /api/billing/status:', err.message);
    return sendError(res, 500, 'No se pudo consultar tu suscripción.');
  }
});

// POST /api/billing/cancel: cancela en Mercado Pago; sigue Pro hasta el próximo cobro
app.post('/api/billing/cancel', requireFirebase, requireAuth, async (req, res) => {
  try {
    if (!MP_ACCESS_TOKEN) return sendError(res, 503, 'La suscripción Pro no está disponible en este momento.');
    const uid = req.user.uid;
    const billingRef = firestore.doc(`billing/${uid}`);
    const billingSnap = await billingRef.get();
    const billing = billingSnap.exists ? billingSnap.data() : null;
    if (!billing?.preapprovalId) return sendError(res, 404, 'No tenés una suscripción activa.');
    if (BILLING_ENDED_STATUSES.includes(billing.status)) {
      return sendError(res, 409, 'Tu suscripción ya está cancelada.');
    }

    const preapprovalPath = `/preapproval/${encodeURIComponent(billing.preapprovalId)}`;
    // La fecha del próximo cobro se lee antes de cancelar (después puede no venir)
    const current = await mpFetch('GET', preapprovalPath);
    const result = await mpFetch('PUT', preapprovalPath, { status: 'cancelled' });
    if (!result.ok) return sendError(res, 502, 'Mercado Pago no pudo cancelar la suscripción. Probá de nuevo en un rato.');

    const proUntil =
      current.data?.next_payment_date ||
      result.data?.next_payment_date ||
      billing.nextPaymentDate ||
      new Date().toISOString();
    await billingRef.set(
      { status: 'cancelled', proUntil, updatedAt: FieldValue.serverTimestamp() },
      { merge: true }
    );
    console.log(`[mp] ${uid} canceló la suscripción; Pro hasta ${proUntil}`);
    return res.json({ status: 'cancelled', proUntil });
  } catch (err) {
    console.error('Error en POST /api/billing/cancel:', err.message);
    return sendError(res, 500, 'No se pudo cancelar la suscripción.');
  }
});

// Errores del body (JSON mal formado o más de 10 kb) en las rutas de la API
app.use('/api', (err, _req, res, next) => {
  if (err?.type === 'entity.too.large') return sendError(res, 413, 'El pedido es demasiado grande.');
  if (err?.type === 'entity.parse.failed') return sendError(res, 400, 'El cuerpo del pedido no es JSON válido.');
  return next(err);
});

app.use(express.static(path.join(__dirname, 'public')));

// GET /api/health: público responde solo { status: 'ok' }; el detalle, solo para un admin autenticado
app.get('/api/health', async (req, res) => {
  let showDetail = false;
  const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (match && firebaseReady) {
    try {
      const decoded = await getAuth().verifyIdToken(match[1].trim());
      showDetail = await isAdmin(decoded.uid);
    } catch (_err) {
      showDetail = false;
    }
  }
  if (!showDetail) return res.json({ status: 'ok' });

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

app.listen(PORT, () => {
  console.log(`🚀 Stats Tracker servidor escuchando en http://localhost:${PORT}`);
  console.log(`🔌 Endpoints: GET /api/health, GET /api/live-matches, GET /api/me, GET /api/public-config, POST /api/verify-captcha, POST /api/reports, POST /api/reports/:id/vote, POST /api/reports/:id/flag, POST /api/reports/:id/restore, DELETE /api/reports/:id, POST /api/admin/ban, GET /api/billing/config, POST /api/billing/subscribe, GET /api/billing/status, POST /api/billing/cancel, POST /api/mp/webhook`);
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