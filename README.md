# Portal Siege: Survivor — reconexión v0.99 / Relay v2.8

Esta entrega añade una ventana de reconexión de **60 segundos** para jugadores invitados (no anfitriones) que pierdan temporalmente su conexión durante una partida.

## Comportamiento

- Al detectar que un invitado perdió la conexión, el relay reserva su plaza y su PID lógico durante 60 segundos.
- El anfitrión conserva el proxy del jugador, su pertenencia a parties y cualquier sesión de comercio abierta.
- El héroe desconectado permanece en el mundo: los monstruos pueden atacarlo y matarlo durante el periodo de reserva.
- El cliente intenta reconectar automáticamente y también muestra el botón **RECONECTAR**.
- Al regresar, el jugador recupera su plaza y PID; el anfitrión vuelve a asociar el socket y continúa la partida.
- Si el minuto expira, el relay envía `peer_out`; el juego elimina al jugador, actualiza parties y cancela intercambios que dependían de él.
- La plaza reservada sigue contando para el máximo de 5 jugadores.
- Si el anfitrión migra durante esos 60 segundos, la reserva y el token de reconexión se conservan en el relay y el nuevo anfitrión puede aceptar al jugador cuando regrese.

## Archivos

- `Portal_Siege_Survivor_v1_01_reconnect_sync.html`: juego actualizado (usar el HTML v1.01 de la entrega integrada).
- `server.js`: relay v2.8 con reserva temporal y reanudación segura mediante token aleatorio de 256 bits.
- `relay-sim.test.js`: pruebas del relay, incluida reconexión normal, expiración y reconexión después de migrar el anfitrión.
- `package.json`: dependencias y comandos.

## Despliegue

1. Actualiza el servicio relay con los archivos `server.js` y `package.json` de esta entrega (incluye `relay-sim.test.js` si deseas ejecutar pruebas en el entorno de build).
2. El comando de inicio continúa siendo `npm start`.
3. Comprueba `/health`: debe informar `version: 2.8.0`.
4. Mantén el HTML v1.01 en todos los jugadores. Para corregir los rechazos prematuros de reconexión, actualiza el relay a v2.6; no es necesario cambiar el HTML solo por esta corrección del servidor.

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


### Corrección v2.6: reconexión inmediata

Si Android cambia entre Wi-Fi y datos, o una app vuelve del segundo plano, el WebSocket anterior puede tardar en cerrarse en el servidor. La v2.4 rechazaba el token mientras ese socket siguiera dentro de `room.peers`, aunque solo hubieran pasado unos segundos. La v2.6 valida el mismo token también contra peers activos, sustituye la conexión anterior y conserva el ID de transporte. El anfitrión recibe `peer_pause` seguido de `peer_resume` para volver a enlazar el proxy existente.


## Migración de anfitrión reforzada en v2.6

- La migración ya no rechaza un checkpoint solo por tener más de 5 segundos. En móviles, el anfitrión puede quedar suspendido en segundo plano y el relay detecta el cierre después.
- El último checkpoint válido se conserva como respaldo hasta que el nuevo anfitrión publique uno nuevo. Esto permite una segunda migración inmediata.
- El mensaje `promote` incluye `checkpointAgeMs` y `checkpointStale` para diagnóstico. El cliente v1.01 ignora estos campos adicionales y sigue leyendo `checkpoint` y `peers`.
- Si nunca se publicó un checkpoint, el relay no inventa el estado de la partida y la migración no puede completarse.
- Un checkpoint antiguo puede provocar retroceso al último estado guardado; es preferible a expulsar automáticamente a todos los jugadores.

## Migración con confirmación y sucesión v2.7 (base de Fase 1)

La fase 1 añade un protocolo de promoción confirmado:

- El relay ordena candidatos conectados por antigüedad de conexión (primero el más antiguo).
- El candidato recibe `promote` con el checkpoint y la generación propuesta, restaura el mundo y responde `promote_ack`.
- La sala no anuncia `host_changed` ni entrega autoridad hasta recibir el ACK de la generación y del socket candidato correctos.
- Si el candidato se desconecta o no confirma en 7 segundos, el relay prueba el siguiente candidato. El tiempo se puede ajustar con `PS_PROMOTION_ACK_MS` (mínimo 1 segundo).
- Los mensajes iniciales del candidato se mantienen en una cola limitada mientras se confirma la migración; los mensajes de jugadores que llegan durante ese intervalo se entregan al sucesor después del ACK.
- Cada migración confirmada incrementa `hostGeneration`; ACKs atrasados o de otro candidato se rechazan.

El HTML debe actualizarse junto con `server.js`: el cliente ahora envía `promote_ack` después de restaurar el checkpoint y enlazar a los jugadores existentes. El endpoint `/health` informa `version: 2.8.0`.

### Despliegue v2.8

1. Sustituye en el servicio relay `server.js` y `package.json` por los de esta entrega.
2. Publica el HTML actualizado en el sitio desde el que entran los jugadores.
3. Ejecuta `npm test`; deben pasar las pruebas de ACK, candidato alternativo y timeout.
4. Comprueba `/health` y confirma `version: 2.8.0`.

No se ha desplegado automáticamente en Render.


## Protección de datos y eventos v2.8

### Dos checkpoints de respaldo

- El relay conserva el checkpoint válido más reciente y el anterior.
- Un checkpoint nuevo solo reemplaza los anteriores si pasa la validación de versión, generación, estructura esencial, límites de colecciones y tamaño.
- Si el checkpoint principal no supera la validación en el cliente sucesor, se intenta restaurar el respaldo anterior.
- Si ninguno es válido, el cliente no confirma la promoción y el relay puede probar con el siguiente candidato; nunca debe inventar un mundo vacío.

### Validación antes de restaurar

El relay y el cliente comprueban los campos esenciales del formato v1: fecha y generación, oleada, temporizadores, vida del núcleo, colas y colecciones del mundo. También se limitan el tamaño y la cantidad de elementos para evitar restauraciones con datos anómalos.

### Prevención de eventos duplicados

- El cliente añade un identificador único a acciones de juego mutables (`hit`, `st`, `pk`, `dp`, `hl`, `pt_*` y `tr_*`).
- El relay recuerda los identificadores por jugador y sala, y descarta una repetición antes de reenviarla o ponerla en cola durante una migración.
- La memoria de deduplicación está acotada a 8.192 eventos por sala y expira por antigüedad. Los mensajes de posición y apariencia no se deduplican porque son actualizaciones continuas, no acciones transaccionales.

### Despliegue v2.8

1. Sustituye `server.js` y `package.json` en el servicio del relay.
2. Actualiza el HTML del juego para que los clientes generen identificadores de evento y puedan restaurar el checkpoint alternativo.
3. Ejecuta `npm test` antes de desplegar. El endpoint `/health` debe informar `version: 2.8.0`.
4. Todos los jugadores deben cargar el HTML actualizado para que la deduplicación de acciones esté activa en sus mensajes.

La deduplicación reside en memoria del relay y no es una garantía de exactamente-una-vez después de reiniciar el proceso completo. Los checkpoints siguen siendo la recuperación del estado de juego; la persistencia duradera entre reinicios del servidor sería una fase separada.
