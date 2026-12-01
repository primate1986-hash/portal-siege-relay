# Portal Siege Relay v2.2

Servidor WebSocket para Portal Siege: Survivor v0.89.1.

## Despliegue

```bash
npm install
npm start
```

Render/Railway asignan `PORT`. La ruta `/health` devuelve JSON con versión, conexiones y salas.

## Política de salas

- Solo las salas públicas aparecen en el directorio.
- Las salas privadas no publican nombre, anfitrión ni estado; se accede únicamente con el código de 5 caracteres.
- Las salas públicas se pueden abrir desde el directorio o con su código.
- Máximo 5 jugadores por sala (anfitrión incluido), 200 salas y 1000 conexiones.
- Una sala se cierra y todos los sockets invitados se cierran cuando se desconecta el anfitrión.
- Desconectar o expulsar un invitado actualiza el recuento y avisa al anfitrión.

## Límites y validaciones

- Payload WebSocket máximo: 256 KiB; datos retransmitidos máximo: 220 KiB.
- Limitación de frecuencia por conexión y por IP para lista, creación y entrada.
- Heartbeat ping/pong cada 25 segundos.
- Mensajes retransmitidos deben pertenecer al protocolo conocido (`p`, `hit`, `st`, `pk`, `dp`, `hl`, `pt_*`, `tr_*`, etc.).
- El servidor relay valida el sobre y el tamaño, pero no simula combate: el anfitrión aplica controles adicionales a posiciones, daño, estados, curación y objetos.

## Verificación

```bash
npm test
```

La prueba de clientes reales debe ejecutarse después de instalar `ws`, tanto localmente como contra la URL pública desplegada. El relay es transporte, no un servidor de juego autoritativo: la validación del anfitrión no elimina por completo trampas si un cliente modificado controla su propio estado.
