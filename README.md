# Portal Siege Relay 2.3.1

Servidor de relevo WebSocket del juego: agrupa jugadores por sala y reenvía mensajes. **No ejecuta lógica de juego**
(el anfitrión es la autoridad; el relay solo comprueba forma, tamaño y frecuencia de los mensajes).

## Qué cambia en 2.3.1
- **Faltas leves con ventana de 60 s.** Antes `ws.bad` no se reiniciaba nunca: una sesión larga con fallos esporádicos acababa en expulsión.
  Ahora las faltas solo cuentan si ocurren dentro de la misma ventana de 60 s; una ráfaga sigue expulsando igual.
- **`GET /health` con `startedAt` y `uptimeSec`**: sirve para el ping de mantenimiento y para distinguir un arranque en frío reciente.
- **`TRUSTED_PROXY_HOPS` (opcional).** Por defecto (0) se mantiene el comportamiento anterior: IP = primer valor de `X-Forwarded-For`,
  que un cliente puede falsificar para saltarse los límites de crear/unirse. Si tu proxy añade la IP real al final de la cabecera
  (lo habitual), fija `TRUSTED_PROXY_HOPS=1` y se usará ese valor, que el cliente no controla. Comprueba antes cómo envía la cabecera tu
  proveedor (en Render: variable de entorno en el panel del servicio).
- Versión coherente en cabecera, `package.json`, `/health` y el log de arranque.

## Migración de anfitrión
El anfitrión publica `checkpoint` (JSON ≤ 220 KiB, caduca a los 5 s). Si el anfitrión se desconecta y hay uno reciente, se promueve al
jugador conectado más antiguo (`promote` + `host_changed`); si no, la sala se cierra. El juego (v1.57+) ya publica un checkpoint cada
segundo y procesa `promote` / `host_changed`. Siguen pendientes las pruebas de integración con 2–5 clientes reales y desconexiones en
distintos momentos.

## Plan gratuito de Render
El servicio se duerme tras 15 min sin tráfico y tarda ~1 min en despertar (el cliente ya reintenta y muestra el progreso).
Para evitarlo: plan de pago, o un ping cada ≤10 min a `https://<tu-servicio>.onrender.com/health` (comprueba antes las condiciones de Render).

## Ejecutar
```bash
npm install
npm start          # PORT lo asigna la plataforma
npm test           # no necesita red: simula `ws`
```
Las pruebas deben ejecutarse desde esta carpeta (cargan `./server.js`).
