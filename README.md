# Portal Siege Relay 2.3 — base de migración de anfitrión

Esta entrega incorpora la **base de protocolo** para migrar la autoridad del relay:

- El anfitrión puede publicar `checkpoint` con un objeto JSON de hasta 220 KiB.
- El checkpoint caduca a los 5 segundos.
- Si el anfitrión se desconecta y existe un checkpoint reciente, el relay promueve al jugador conectado más antiguo.
- El nuevo anfitrión recibe `promote` con el checkpoint y la lista de conexiones restantes.
- Los demás jugadores reciben `host_changed`.
- El checkpoint se consume durante la promoción. El nuevo anfitrión debe publicar otro antes de que pueda ocurrir una segunda migración.
- Si no hay checkpoint reciente, el relay cierra la sala como medida segura.

## Importante: integración del juego pendiente

**Esta versión no está lista para desplegarse como migración completa de Portal Siege.** El HTML `Portal_Siege_Survivor_v0_97_fix(1).html` todavía no publica checkpoints completos ni procesa `promote` / `host_changed`. Por tanto, esta entrega prueba el mecanismo de elección y transferencia del relay, pero no restaura todavía el mundo de juego ni las estructuras de party y comercio.

Antes del despliegue hay que integrar en el HTML, de forma coordinada:

1. Serialización y restauración verificable del estado del mundo (oleada, núcleo, monstruos, proyectiles, drops, temporizadores y autoridad).
2. Reasignación de los identificadores lógicos de jugadores y proxies.
3. Transferencia de parties, invitaciones, líder y rotación de botín.
4. Transferencia de sesiones de comercio y escrow. Si se desconecta uno de los dos comerciantes, el intercambio debe abortarse y devolver el escrow; si solo se va el anfitrión, la sesión debe continuar.
5. Pruebas de integración con 2–5 clientes y desconexiones en distintos momentos.

## Ejecutar pruebas

```bash
npm install
npm test
```

Las pruebas deben ejecutarse desde esta carpeta. El test carga `./server.js` (no `../server.js`).
