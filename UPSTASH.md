# Upstash Redis paso a paso
1. upstash.com -> crear cuenta -> Console -> Redis -> Create Database (nombre portal-siege-ranking, Regional, region cercana a tu servicio de Render, plan Free).
2. En la pagina de la base, seccion REST API: copia UPSTASH_REDIS_REST_URL y UPSTASH_REDIS_REST_TOKEN (token de lectura/escritura).
3. Sube server.js, ranking.js y package.json al repositorio de Render.
4. Render -> tu servicio -> Environment: añade las dos variables -> Save (redeploy).
5. Abre https://TU-SERVICIO.onrender.com/health : rankingStore "upstash", rankingLoaded true.
6. Prueba: curl -X POST URL/score -H "Content-Type: application/json" -d '{"id":"prueba12345","name":"Test","d":"normal","wave":5,"won":false,"lvl":6}'
   y GET URL/ranking?d=normal ; en Upstash > Data Browser aparece ps:rank:normal ; reinicia en Render y confirma que sigue.
