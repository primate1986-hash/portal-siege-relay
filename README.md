# Portal Siege: Survivor — reconexión v0.99 / Relay v2.4

Esta entrega añade una ventana de reconexión de **60 segundos** para jugadores invitados (no anfitriones) que pierdan temporalmente su conexión durante una partida.

## Comportamiento

- Al detectar que un invitado perdió la conexión, el relay reserva su plaza y su PID lógico durante 60 segundos.
- El anfitrión conserva el proxy del jugador, su pertenencia a parties y cualquier sesión de comercio abierta.
- El héroe desconectado deja de ser objetivo de los monstruos durante el periodo de reserva.
- El cliente intenta reconectar automáticamente y también muestra el botón **RECONECTAR**.
- Al regresar, el jugador recupera su plaza y PID; el anfitrión vuelve a asociar el socket y continúa la partida.
- Si el minuto expira, el relay envía `peer_out`; el juego elimina al jugador, actualiza parties y cancela intercambios que dependían de él.
- La plaza reservada sigue contando para el máximo de 5 jugadores.
- Si el anfitrión migra durante esos 60 segundos, la reserva y el token de reconexión se conservan en el relay y el nuevo anfitrión puede aceptar al jugador cuando regrese.

## Archivos

- `Portal_Siege_Survivor_v0_99_reconnect.html`: juego actualizado.
- `server.js`: relay v2.4 con reserva temporal y reanudación segura mediante token aleatorio de 256 bits.
- `relay-sim.test.js`: pruebas del relay, incluida reconexión normal, expiración y reconexión después de migrar el anfitrión.
- `package.json`: dependencias y comandos.

## Despliegue

1. Actualiza el servicio relay con los archivos `server.js` y `package.json` de esta entrega (incluye `relay-sim.test.js` si deseas ejecutar pruebas en el entorno de build).
2. El comando de inicio continúa siendo `npm start`.
3. Comprueba `/health`: debe informar `version: 2.4.0`.
4. Después, distribuye el HTML v0.99 a todos los jugadores. La reconexión requiere **ambos lados**: HTML v0.99 y relay v2.4.

No se ha desplegado nada en Render desde esta entrega.

## Pruebas

```bash
npm install
npm test
node --check server.js
```

La prueba automatizada usa un tiempo de gracia reducido mediante `PS_RESUME_GRACE_MS=100` para comprobar la expiración rápidamente. En producción el valor predeterminado es 60.000 ms.

## Alcance y limitaciones

- La reconexión está diseñada para cortes de red mientras la app/juego permanece abierto en el dispositivo. Si el usuario cierra o fuerza la detención de la app, el estado local del héroe no está serializado para reconstruir una sesión desde cero.
- El anfitrión saliente sigue la lógica ya existente de host migration; esta reserva de 60 segundos se aplica a los jugadores invitados.
- Las reservas viven en memoria del relay; si Render reinicia el proceso, las salas y sus reservas se pierden como ocurre con las salas actuales.
