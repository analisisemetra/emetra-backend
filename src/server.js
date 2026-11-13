// ─── Servidor EMETRA Analítica ───
// Arma el servidor, aplica la seguridad y monta las rutas de cada sección.
// La lógica vive en los módulos de /rutas y en los archivos de cada tema.
import './zona-horaria.js';   // primero: todo en hora de Guatemala
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { inicializarBase } from './init-db.js';
import { tareasDeArranque, iniciarTareas } from './tareas.js';

import rutasPublicas from './rutas/publico.js';
import rutasCuenta from './rutas/cuenta.js';
import rutasUsuarios from './rutas/usuarios.js';
import rutasEntidades from './rutas/entidades.js';
import rutasResumen from './rutas/resumen.js';
import rutasCiudadania from './rutas/ciudadania.js';
import rutasTerritorio from './rutas/territorio.js';
import rutasComunicacion from './rutas/comunicacion.js';
import rutasMedios from './rutas/medios.js';
import rutasAmenazas from './rutas/amenazas.js';
import rutasDatos from './rutas/datos.js';
import rutasAjustes from './rutas/ajustes.js';
import rutasActividad from './rutas/actividad.js';
import rutasProyectos from './rutas/proyectos.js';
import rutasComparar from './rutas/comparar.js';
import rutasInicio from './rutas/inicio.js';
import rutasRedes from './rutas/redes.js';

dotenv.config();

// Sin estas variables el servidor no puede funcionar de forma segura
for (const v of ['DATABASE_URL', 'JWT_SECRET']) {
  if (!process.env[v]) { console.error(`✗ Falta la variable de entorno ${v}. Configúrala en Railway → Variables.`); process.exit(1); }
}

const app = express();
app.set('trust proxy', 1); // Railway está detrás de un proxy: así se ve la IP real (para el límite de intentos)
app.disable('x-powered-by');

// Solo la página del tablero puede hablar con este servidor.
// En Railway se puede cambiar con CORS_ORIGIN (varias separadas por coma).
const ORIGENES = (process.env.CORS_ORIGIN || 'https://analisisemetra.github.io').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin(origen, cb) {
    if (!origen || ORIGENES.includes('*') || ORIGENES.includes(origen)) return cb(null, true);
    return cb(null, false);
  },
}));
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

rutasPublicas(app);
rutasCuenta(app);
rutasUsuarios(app);
rutasEntidades(app);
rutasResumen(app);
rutasCiudadania(app);
rutasTerritorio(app);
rutasComunicacion(app);
rutasMedios(app);
rutasAmenazas(app);
rutasDatos(app);
rutasAjustes(app);
rutasActividad(app);
rutasProyectos(app);
rutasComparar(app);
rutasInicio(app);
rutasRedes(app);

app.use('/api', (req, res) => res.status(404).json({ error: 'Ruta no encontrada.' }));
app.use((err, req, res, next) => {
  console.error('[ERROR]', err);
  if (err?.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'Archivo demasiado grande (máximo 15 MB).' });
  res.status(500).json({ error: 'Error del servidor.' });
});

const PORT = process.env.PORT || 4000;
inicializarBase()
  .then(async () => {
    app.listen(PORT, () => {
      console.log(`✓ EMETRA Analítica corriendo en el puerto ${PORT}`);
      console.log(`  Orígenes permitidos: ${ORIGENES.join(', ')}`);
    });
    tareasDeArranque().then(() => console.log('✓ Tareas de arranque listas'));
    if (process.env.SIN_TAREAS !== '1') iniciarTareas();
  })
  .catch((e) => {
    console.error('✗ No se pudo inicializar la base de datos:', e);
    process.exit(1);
  });
