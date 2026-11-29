# Portal Siege · servidor de relevo

Servidor mínimo (Node 18+, **sin dependencias**) para el modo online. Solo reparte mensajes entre el anfitrión y los invitados de cada sala; no ejecuta lógica de juego.

## Probarlo en tu PC
```
node server.js
```
Escucha en el puerto 2567 (o el de la variable `PORT`). Abre `http://localhost:2567` y debe decir "Portal Siege relay OK".
Para jugar contra él en local, abre el juego con `?relay=ws://TU-IP-LOCAL:2567`.

## Desplegarlo gratis en Render (desde el móvil o el PC)
1. Sube esta carpeta (`server.js`, `package.json`, `README.md`) a un repositorio de GitHub.
2. En render.com: **New → Web Service** → conecta ese repositorio.
3. Configuración: Runtime **Node**, Build Command vacío (o `npm install`), Start Command `node server.js`, plan **Free**.
4. Cuando termine, Render te da una dirección como `https://portal-siege-relay.onrender.com`. Para el juego usa la misma con **wss**: `wss://portal-siege-relay.onrender.com`.

También sirve Railway, Fly.io o cualquier hosting que admita WebSockets.

## Conectar el juego al servidor
Opción A (rápida, sin editar código): abre el juego una vez con la dirección al final, por ejemplo
`https://tu-juego.pages.dev/?relay=wss://portal-siege-relay.onrender.com`
El navegador la recuerda para las siguientes veces.

Opción B: edita `MP_RELAY_URL` al principio de `js/27-multiplayer.js` (y vuelve a generar el HTML único).

## Notas
- En el plan gratis de Render el servidor se duerme tras ~15 min sin uso: la primera conexión puede tardar hasta 1 minuto (el juego lo avisa y espera hasta 70 s).
- El juego en sí debe abrirse por HTTPS (GitHub Pages, Cloudflare Pages…) para poder usar `wss://`. Si lo abres como archivo local en Android, `wss://` también funciona.
- Límite de tasa: 300 mensajes por segundo y conexión (el juego usa ~15 por segundo).
- Límites: 500 salas, 8 conexiones por sala (el juego usa 5), mensajes de hasta 512 KB.
