# EMETRA Analítica — servidor

Servidor del tablero EMETRA Analítica (Node.js + PostgreSQL), pensado para Railway.

- Arranca con `npm start`. Al iniciar crea o actualiza la base sola, sin borrar datos.
- Variables en Railway: `DATABASE_URL` (la pone Railway), `JWT_SECRET` (obligatoria),
  `CLAVE_CIFRADO` (recomendada, cifra las llaves de APIs), `NODE_ENV=production`.
  `CORS_ORIGIN` es opcional: por defecto solo acepta https://analisisemetra.github.io
- Las llaves de IA, Google, Meta, Threads y Telegram se ingresan desde el tablero (Ajustes), no aquí.
- Todo trabaja en hora de Guatemala aunque Railway use la hora internacional: no hay que configurar nada.
- Deja **una sola copia** (réplica) del servidor en Railway: las tareas automáticas corren dentro de él,
  y con dos copias los avisos y análisis se repetirían.
- Nunca subas a GitHub un archivo `.env` ni la carpeta `node_modules`.

La guía paso a paso de instalación está en el documento «EMETRA Analítica — Guía de instalación».
