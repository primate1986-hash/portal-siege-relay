# Portal Siege Relay 2.4.1 (relay + ranking global con Upstash)

Servidor de relevo WebSocket del juego (agrupa jugadores por sala y reenvía mensajes; **no ejecuta lógica de juego**, el anfitrión
es la autoridad) y, desde 2.4.0, el **ranking global** en el mismo servicio: un solo despliegue, una sola URL y un solo ping.

## Ranking global (nuevo en 2.4.0)
| Endpoint | Qué hace |
|---|---|
| `POST /score` `{id,name,d,wave,won,lvl}` | Registra la marca. 200 `{ok,rank,stored}`; 400 inválida; 413 >2 KB; 429 límite. |
| `GET /ranking?d=easy\|normal\|hard\|insane` | Top 20 `[{name,wave,won,lvl,t}]` (sin `id` ni IP). Sin caché. |
| `OPTIONS` | Preflight CORS (`*`): imprescindible, el juego se sirve desde otro origen y envía JSON. |

- Un registro por jugador (`id`) y dificultad: solo se reemplaza si mejora (oleada > victoria > nivel > quien llegó antes). Renombrar sí se permite.
- Validación: forma; Insane sin victoria; ganar exige llegar a la oleada 40; máximo 41 oleadas en modos finitos; **el nivel debe ser alcanzable**
  con la curva de experiencia del juego (con 4x de margen para élites, jefes y party). Máx. 5 identificadores por IP y tabla; 10 envíos/min por IP;
  500 marcas por tabla. La hora la pone el servidor.
- **Límite honesto:** el cliente es código público; un cliente modificado puede mandar una marca *plausible* pero falsa. Esto disuade
  lo burdo (nivel 99 en oleada 1, 10.000 oleadas…), no es anti-trampas. Verificar de verdad exigiría repetir la partida en el servidor.

### Persistencia
Tres modos, elegidos automáticamente (ver `stats().store` y `/health` → `rankingStore`):
1. **`upstash`** (recomendado en Render gratuito): define `UPSTASH_REDIS_REST_URL` y `UPSTASH_REDIS_REST_TOKEN` (solo en variables de entorno,
   nunca en el código ni en Git). Las marcas viven en el hash `ps:rank:<dificultad>` (campo = id del jugador, valor = JSON). Se escriben por lotes
   (~1,5 s tras cada marca), con reintentos con espera creciente si Upstash falla; si falla al arrancar, sigue funcionando en memoria y reintenta cargar sin perder las marcas nuevas.
2. **`file`**: `RANK_FILE` (por defecto `./data/ranking.json`). En Render el disco es efímero salvo disco de pago.
3. **`memory`**: `RANK_FILE=off` y sin Upstash.

`/health` añade `rankingStore`, `rankingLoaded`, `rankingPending` y `rankingError` (el error nunca incluye el token).
Al recibir SIGTERM (redeploy) el servidor vacía los pendientes hacia Upstash (máx. 3 s) antes de salir.
Con Upstash configurado el archivo local no se usa, salvo que definas `RANK_FILE` expresamente.
Probado solo contra un servidor Upstash simulado; la primera prueba real es en tu despliegue.

## Otras mejoras recientes (2.3.1)
Faltas leves con ventana de 60 s; `/health` con `startedAt`/`uptimeSec`; `TRUSTED_PROXY_HOPS` (opcional: usa el último valor de `X-Forwarded-For`
añadido por tu proxy, que el cliente no puede falsificar; con 0 se mantiene el comportamiento anterior).

## Migración de anfitrión
El anfitrión publica `checkpoint` (JSON ≤ 220 KiB, caduca a los 5 s); si se desconecta y hay uno reciente se promueve al jugador más antiguo
(`promote` + `host_changed`), si no la sala se cierra. El juego (v1.57+) lo publica cada segundo y procesa `promote`/`host_changed`.
Siguen pendientes pruebas de integración con 2–5 clientes reales.

## Plan gratuito de Render
Se duerme tras 15 min sin tráfico y tarda ~1 min en despertar (el cliente ya reintenta y muestra el progreso). Para evitarlo: plan de pago,
o un ping cada ≤10 min a `https://<tu-servicio>.onrender.com/health` (comprueba antes las condiciones de Render).

## Ejecutar
```bash
npm install
npm start          # PORT lo asigna la plataforma
npm test           # sin red: simula `ws`; incluye ranking.test.js
```
