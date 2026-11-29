# Skill Score — Backend con Caché para Sportmonks

Proyecto organizado con separación clara entre **frontend** (`frontend/`) y **backend** (`server/`).
El token de Sportmonks vive exclusivamente en el servidor (`.env`), nunca se expone al navegador.

## Estructura de carpetas

```
skillScore/
├── .env              # Variables de entorno reales (no subir a git)
├── .env.example      # Plantilla de variables de entorno
├── .gitignore        # Archivos ignorados por git
├── package.json      # Dependencias y scripts
├── README.md         # Este archivo
├── frontend/
│   └── index.html    # Interfaz visual (sin cambios de lógica)
└── server/
    ├── index.js      # Servidor Express + rutas API
    └── cache.js      # Caché en memoria + polling a Sportmonks
```

## 1. Instalar dependencias

Desde la carpeta raíz del proyecto:

```powershell
# Instalar dependencias (express, dotenv)
npm install
```

## 2. Configurar variables de entorno

Copia el archivo de ejemplo y rellena tu token:

```powershell
# Crear .env a partir del ejemplo
copy .env.example .env
```

Luego edita `.env` y coloca tu token real de Sportmonks:

```ini
PORT=3000
SPORTMONKS_API_TOKEN=tu_token_aqui
NODE_ENV=development
```

> ⚠️ Nunca compartas ni subas el archivo `.env` a un repositorio público.

## 3. Arrancar el servidor

```powershell
# Modo producción
npm start

# Modo desarrollo (mismo comando por ahora)
npm run dev
```

El servidor quedará escuchando en: `http://localhost:3000`

## 4. Endpoints disponibles

| Método | Endpoint | Descripción |
|--------|----------|-------------|
| `GET` | `/` | Sirve el frontend (`frontend/index.html`) |
| `GET` | `/api/health` | Estado del servidor y del caché (sin exponer token) |
| `GET` | `/api/live-matches` | Devuelve los partidos en vivo desde caché |

### Ejemplo: `/api/health`

```json
{
  "status": "ok",
  "serverTime": "2026-11-27T19:00:00.000Z",
  "port": 3000,
  "hasToken": true,
  "cache": {
    "data": { ... },
    "timestamp": "2026-11-27T18:59:45.123Z",
    "ageSeconds": 15,
    "error": null,
    "isStale": false
  }
}
```

### Ejemplo: `/api/live-matches`

```json
{
  "source": "cache",
  "data": { "data": [ { "id": 19146701, "name": "Celtic vs Kilmarnock", ... } ] },
  "timestamp": "2026-11-27T18:59:45.123Z",
  "ageSeconds": 10,
  "error": null,
  "isStale": false
}
```

## 5. Cómo funciona el caché

1. Al arrancar, el servidor hace una petición inmediata a Sportmonks (`/v3/football/livescores/inplay`).
2. Cada **17 segundos** (configurable en `server/index.js`) vuelve a consultar Sportmonks en segundo plano.
3. Cuando el frontend llama a `GET /api/live-matches`, el servidor responde **inmediatamente** con los datos en caché, sin gastar cuota de Sportmonks por cada usuario.
4. Si Sportmonks falla o responde lento, el servidor sigue devolviendo el último dato disponible (con `isStale: true`) y registra el error internamente sin revelar el token.

## 6. Conectar el frontend (pendiente)

Por ahora el `index.html` mantiene su simulador manual. Cuando estés listo para conectarlo al backend:

1. Reemplaza las llamadas simuladas por `fetch('/api/live-matches')`.
2. Usa `hasToken` y `isStale` del health para mostrar estados de conexión.
3. El token nunca viaja al navegador; todo pasa por tu servidor.
