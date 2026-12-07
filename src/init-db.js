// ─── Inicialización de la base de datos ───
// Crea las tablas y columnas que falten y carga los datos iniciales.
// NUNCA borra datos existentes: solo agrega lo nuevo. Se ejecuta sola al arrancar.
import bcrypt from 'bcryptjs';
import { pool } from './db.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS usuarios (
  id          SERIAL PRIMARY KEY,
  nombre      TEXT NOT NULL,
  usuario     TEXT UNIQUE NOT NULL,
  email       TEXT,
  avatar      TEXT,
  rol         TEXT NOT NULL,
  pass_hash   TEXT NOT NULL,
  permisos    TEXT[] NOT NULL DEFAULT '{}',
  creado_en   TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS entidades (
  id          SERIAL PRIMARY KEY,
  nombre      TEXT NOT NULL,
  tipo        TEXT,
  handles     TEXT,
  keywords    TEXT,
  icono       TEXT,
  es_base     BOOLEAN DEFAULT false,
  creado_en   TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS proyectos (
  id          SERIAL PRIMARY KEY,
  nombre      TEXT NOT NULL,
  creado_en   TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS auditoria (
  id          SERIAL PRIMARY KEY,
  etiqueta    TEXT,
  texto       TEXT,
  usuario     TEXT,
  creado_en   TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cargas (
  id            SERIAL PRIMARY KEY,
  archivo       TEXT,
  fuente_url    TEXT,
  total         INTEGER DEFAULT 0,
  positivos     INTEGER DEFAULT 0,
  negativos     INTEGER DEFAULT 0,
  neutros       INTEGER DEFAULT 0,
  dudosos       INTEGER DEFAULT 0,
  subido_por    TEXT,
  creado_en     TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS menciones (
  id            SERIAL PRIMARY KEY,
  carga_id      INTEGER REFERENCES cargas(id) ON DELETE CASCADE,
  autor         TEXT,
  profile_id    TEXT,
  username      TEXT,
  red           TEXT,
  fecha         TIMESTAMPTZ,
  likes         INTEGER DEFAULT 0,
  texto         TEXT,
  permalink     TEXT,
  sentimiento   TEXT,
  confianza     REAL DEFAULT 0,
  revisado      BOOLEAN DEFAULT false,
  zona          TEXT,
  dolor         TEXT,
  followers     INTEGER,
  bio           TEXT,
  ubicacion     TEXT,
  verificado    BOOLEAN,
  creado_en     TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sentimiento_mensual (
  id          SERIAL PRIMARY KEY,
  entidad_id  INTEGER REFERENCES entidades(id) ON DELETE CASCADE,
  anio        INTEGER NOT NULL,
  mes         INTEGER NOT NULL,
  positivo    INTEGER DEFAULT 0,
  negativo    INTEGER DEFAULT 0,
  neutro      INTEGER DEFAULT 0,
  creado_en   TIMESTAMPTZ DEFAULT now(),
  UNIQUE(entidad_id, anio, mes)
);
CREATE TABLE IF NOT EXISTS resumen_ejecutivo (
  id            SERIAL PRIMARY KEY,
  contenido     JSONB NOT NULL,
  generado_en   TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS publicaciones (
  id            SERIAL PRIMARY KEY,
  fecha         DATE,
  red           TEXT,
  tema          TEXT,
  texto         TEXT,
  alcance       BIGINT DEFAULT 0,
  plays         BIGINT DEFAULT 0,
  likes         BIGINT DEFAULT 0,
  comentarios   BIGINT DEFAULT 0,
  compartidos   BIGINT DEFAULT 0,
  creado_en     TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS fuentes_rss (
  id            SERIAL PRIMARY KEY,
  nombre        TEXT NOT NULL,
  url           TEXT NOT NULL,
  activa        BOOLEAN DEFAULT true,
  creado_en     TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS menciones_alertas (
  id            SERIAL PRIMARY KEY,
  fuente_id     INTEGER REFERENCES fuentes_rss(id) ON DELETE CASCADE,
  fuente_nombre TEXT,
  titulo        TEXT,
  enlace        TEXT,
  resumen       TEXT,
  publicado     TIMESTAMPTZ,
  guid          TEXT UNIQUE,
  leida         BOOLEAN DEFAULT false,
  sentimiento_medio TEXT,
  motivo_medio  TEXT,
  creado_en     TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS alertas_crisis (
  id            SERIAL PRIMARY KEY,
  tipo          TEXT,
  severidad     TEXT DEFAULT 'media',
  titulo        TEXT,
  explicacion   TEXT,
  recomendacion TEXT,
  leida         BOOLEAN DEFAULT false,
  creado_en     TIMESTAMPTZ DEFAULT now()
);

-- ───────── NUEVO: ajustes, llaves y uso de APIs ─────────
CREATE TABLE IF NOT EXISTS ajustes (
  clave           TEXT PRIMARY KEY,
  valor           TEXT,
  cifrado         BOOLEAN DEFAULT false,
  actualizado_por TEXT,
  actualizado_en  TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS uso_ia (
  id            SERIAL PRIMARY KEY,
  creado_en     TIMESTAMPTZ DEFAULT now(),
  proveedor     TEXT,
  modelo        TEXT,
  tarea         TEXT,
  tokens_in     INTEGER DEFAULT 0,
  tokens_out    INTEGER DEFAULT 0,
  costo         NUMERIC(12,6) DEFAULT 0,
  fuera_de_tope BOOLEAN DEFAULT false
);
CREATE TABLE IF NOT EXISTS uso_google (
  id            SERIAL PRIMARY KEY,
  creado_en     TIMESTAMPTZ DEFAULT now(),
  tipo          TEXT,
  texto         TEXT
);

-- ───────── NUEVO: lugares (colonias, direcciones, referencias) ─────────
CREATE TABLE IF NOT EXISTS lugares (
  id              SERIAL PRIMARY KEY,
  texto_norm      TEXT UNIQUE NOT NULL,
  texto_original  TEXT,
  tipo            TEXT,            -- colonia | direccion | referencia
  zona            TEXT,            -- "Zona 7"
  colonia         TEXT,
  municipio       TEXT,
  lat             DOUBLE PRECISION,
  lng             DOUBLE PRECISION,
  estado          TEXT DEFAULT 'pendiente', -- pendiente | confirmado | por_confirmar | fuera_capital | no_encontrado | descartado
  fuente          TEXT,            -- google | manual | zona
  candidatos      JSONB,
  menciones       INTEGER DEFAULT 0,
  confirmado_por  TEXT,
  creado_en       TIMESTAMPTZ DEFAULT now(),
  actualizado_en  TIMESTAMPTZ DEFAULT now()
);

-- ───────── NUEVO: seguimiento de denuncias, bitácora, chapas ─────────
CREATE TABLE IF NOT EXISTS denuncia_estado (
  mencion_id    INTEGER PRIMARY KEY REFERENCES menciones(id) ON DELETE CASCADE,
  estado        TEXT DEFAULT 'pendiente',  -- pendiente | atendida | descartada
  zona          TEXT,
  asignada_a    INTEGER REFERENCES usuarios(id) ON DELETE SET NULL,
  nota          TEXT,
  atendida_en   TIMESTAMPTZ,
  atendida_por  TEXT,
  actualizado_en TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS bitacora (
  id            SERIAL PRIMARY KEY,
  fecha         TIMESTAMPTZ NOT NULL,
  tipo          TEXT DEFAULT 'operativo', -- operativo | declaracion | cierre | accidente | evento | otro
  titulo        TEXT NOT NULL,
  descripcion   TEXT,
  zona          TEXT,
  colonia       TEXT,
  lugar_texto   TEXT,
  creado_por    TEXT,
  creado_en     TIMESTAMPTZ DEFAULT now()
);

-- ───────── NUEVO: destinatarios de avisos por Telegram ─────────
CREATE TABLE IF NOT EXISTS destinatarios_telegram (
  id            SERIAL PRIMARY KEY,
  nombre        TEXT NOT NULL,
  cargo         TEXT,
  telefono      TEXT,
  codigo        TEXT UNIQUE NOT NULL,     -- va en el enlace personal t.me/bot?start=CODIGO
  chat_id       TEXT,                     -- se llena solo cuando la persona abre el enlace
  tipos         TEXT[] DEFAULT '{informe}',
  administrador BOOLEAN DEFAULT false,
  usuario_id    INTEGER REFERENCES usuarios(id) ON DELETE CASCADE, -- su usuario del tablero: define qué puede recibir
  activo        BOOLEAN DEFAULT true,
  vinculado_en  TIMESTAMPTZ,
  creado_por    TEXT,
  creado_en     TIMESTAMPTZ DEFAULT now()
);

-- ───────── NUEVO: calidad de la IA y narrativas ─────────
CREATE TABLE IF NOT EXISTS revision_ia (
  id                 SERIAL PRIMARY KEY,
  mencion_id         INTEGER REFERENCES menciones(id) ON DELETE CASCADE,
  sentimiento_ia     TEXT,
  sentimiento_humano TEXT,
  texto              TEXT,
  revisado_por       TEXT,
  revisado_en        TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS narrativas (
  id            SERIAL PRIMARY KEY,
  contenido     JSONB NOT NULL,
  dias          INTEGER,
  generado_en   TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS trabajos (
  id            SERIAL PRIMARY KEY,
  tipo          TEXT,
  estado        TEXT DEFAULT 'pendiente', -- pendiente | corriendo | terminado | error | pausado
  datos         JSONB DEFAULT '{}',
  error         TEXT,
  creado_por    TEXT,
  creado_en     TIMESTAMPTZ DEFAULT now(),
  actualizado_en TIMESTAMPTZ DEFAULT now()
);

-- ───────── Columnas nuevas en tablas existentes (no se pierde nada) ─────────
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS zonas_asignadas TEXT[] DEFAULT '{}';
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS entidades_visibles INTEGER[];
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS acepto_acuerdo_en TIMESTAMPTZ;
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS acepto_acuerdo_ip TEXT;
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS debe_cambiar_pass BOOLEAN DEFAULT false;
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS activo BOOLEAN DEFAULT true;
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS ultimo_acceso TIMESTAMPTZ;

ALTER TABLE menciones ADD COLUMN IF NOT EXISTS username TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS red TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS dolor TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS followers INTEGER;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS bio TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS ubicacion TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS verificado BOOLEAN;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS direccion TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS senalado TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS emocion TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS tema_ia TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS intensidad INTEGER;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS resumen TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS postura TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS es_ruido BOOLEAN;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS es_peticion BOOLEAN;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS intentos_ia SMALLINT DEFAULT 0;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS anonimizado BOOLEAN DEFAULT false;
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS sesion INTEGER DEFAULT 0;
-- Personas o comentarios que pidieron ser borrados: no se vuelven a guardar al sincronizar
CREATE TABLE IF NOT EXISTS exclusiones (
  id SERIAL PRIMARY KEY, red TEXT, autor_id TEXT, autor TEXT, plataforma_id TEXT, motivo TEXT,
  creado_por TEXT, creado_en TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS peticion TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS sobre_agente BOOLEAN;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS colonia TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS lugar_texto TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS municipio TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS lugar_id INTEGER;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS post_ref TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS plataforma_id TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS origen TEXT DEFAULT 'excel';
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS oculto BOOLEAN DEFAULT false;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS analizado BOOLEAN DEFAULT true;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS clasificado_por TEXT;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS geo_revisado BOOLEAN DEFAULT false;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS sarcasmo BOOLEAN;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS defiende BOOLEAN;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS analisis_version INTEGER;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS de_la_pagina BOOLEAN DEFAULT false;
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS parent_id TEXT;

ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS post_ref TEXT;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS enlace TEXT;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS fecha_hora TIMESTAMPTZ;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS chapas TEXT[] DEFAULT '{}';
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS zona TEXT;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS colonia TEXT;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS lugar_texto TEXT;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS lugar_id INTEGER;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS tipo_hecho TEXT;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS origen TEXT DEFAULT 'plantilla';
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS pagina TEXT;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS resumen_ia JSONB;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS resumen_ia_en TIMESTAMPTZ;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS comentarios_sync_en TIMESTAMPTZ;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS lugar_procesado BOOLEAN DEFAULT false;

ALTER TABLE menciones_alertas ADD COLUMN IF NOT EXISTS sentimiento_medio TEXT;
ALTER TABLE menciones_alertas ADD COLUMN IF NOT EXISTS motivo_medio TEXT;
ALTER TABLE menciones_alertas ADD COLUMN IF NOT EXISTS medio TEXT;
ALTER TABLE fuentes_rss ADD COLUMN IF NOT EXISTS entidad_id INTEGER;
ALTER TABLE fuentes_rss ADD COLUMN IF NOT EXISTS fallos INTEGER DEFAULT 0;
ALTER TABLE fuentes_rss ADD COLUMN IF NOT EXISTS ultimo_error TEXT;
ALTER TABLE fuentes_rss ADD COLUMN IF NOT EXISTS ultima_lectura TIMESTAMPTZ;
ALTER TABLE proyectos ADD COLUMN IF NOT EXISTS keywords TEXT;
ALTER TABLE alertas_crisis ADD COLUMN IF NOT EXISTS notificada BOOLEAN DEFAULT false;
ALTER TABLE destinatarios_telegram ADD COLUMN IF NOT EXISTS usuario_id INTEGER REFERENCES usuarios(id) ON DELETE CASCADE;
ALTER TABLE menciones_alertas ADD COLUMN IF NOT EXISTS avisada BOOLEAN DEFAULT false;
ALTER TABLE menciones_alertas ADD COLUMN IF NOT EXISTS tema TEXT;
ALTER TABLE menciones_alertas ADD COLUMN IF NOT EXISTS tono TEXT;
ALTER TABLE menciones_alertas ADD COLUMN IF NOT EXISTS clasif_version INTEGER;
ALTER TABLE menciones_alertas ADD COLUMN IF NOT EXISTS historia_id INTEGER;
ALTER TABLE menciones_alertas ADD COLUMN IF NOT EXISTS zona TEXT;
ALTER TABLE menciones_alertas ADD COLUMN IF NOT EXISTS lugar_texto TEXT;
ALTER TABLE menciones_alertas ADD COLUMN IF NOT EXISTS lugar_id INTEGER;

-- ───────── Varias páginas de redes (EMETRA y otras que administra el administrador) ─────────
CREATE TABLE IF NOT EXISTS paginas (
  id             SERIAL PRIMARY KEY,
  nombre         TEXT NOT NULL,
  principal      BOOLEAN DEFAULT false,   -- EMETRA: recibe también los Excel de TikTok y X
  activa         BOOLEAN DEFAULT true,
  fb_page_id     TEXT UNIQUE,
  ig_id          TEXT,
  ig_usuario     TEXT,
  token_cifrado  TEXT,
  estado         TEXT DEFAULT 'sin_conectar', -- sin_conectar | conectado | error | desconectado
  ultimo_error   TEXT,
  ultima_sync    TIMESTAMPTZ,
  creado_en      TIMESTAMPTZ DEFAULT now()
);
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS pagina_id INTEGER;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS pagina_id INTEGER;
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS paginas_visibles INTEGER[];
CREATE INDEX IF NOT EXISTS idx_menciones_pagina ON menciones(pagina_id);
CREATE INDEX IF NOT EXISTS idx_publicaciones_pagina ON publicaciones(pagina_id);

-- Registro de vistas (quién abrió qué sección)
CREATE TABLE IF NOT EXISTS vistas (
  id          SERIAL PRIMARY KEY,
  usuario_id  INTEGER,
  usuario     TEXT,
  seccion     TEXT,
  pagina      TEXT,
  creado_en   TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_vistas_usuario ON vistas(usuario_id, creado_en);

-- Lotes de análisis con descuento (la IA los procesa en unas horas a mitad de precio)
CREATE TABLE IF NOT EXISTS lotes_ia (
  id           SERIAL PRIMARY KEY,
  trabajo_id   INTEGER,
  lote         TEXT NOT NULL,          -- id del lote en el proveedor de IA
  custom_id    TEXT NOT NULL,
  ids          INTEGER[] NOT NULL,     -- comentarios que van en esa petición
  estado       TEXT DEFAULT 'enviado', -- enviado | aplicado | fallido
  creado_en    TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lotes_ia_lote ON lotes_ia(lote, estado);

-- Estadísticas de cada publicación propia (visualizaciones) y Threads de cada página
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS vistas BIGINT;          -- veces que se vio
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS guardados BIGINT;
ALTER TABLE publicaciones ADD COLUMN IF NOT EXISTS metricas_en TIMESTAMPTZ; -- última vez que se pidieron a la red
ALTER TABLE paginas ADD COLUMN IF NOT EXISTS estadisticas_error TEXT;      -- p. ej. falta el permiso de estadísticas de Instagram
ALTER TABLE paginas ADD COLUMN IF NOT EXISTS threads_id TEXT;
ALTER TABLE paginas ADD COLUMN IF NOT EXISTS threads_usuario TEXT;
ALTER TABLE paginas ADD COLUMN IF NOT EXISTS threads_token_cifrado TEXT;
ALTER TABLE paginas ADD COLUMN IF NOT EXISTS threads_vence TIMESTAMPTZ;
ALTER TABLE paginas ADD COLUMN IF NOT EXISTS threads_renovado TIMESTAMPTZ;
ALTER TABLE paginas ADD COLUMN IF NOT EXISTS threads_error TEXT;

-- Seguidores de cada cuenta, una foto por día (Facebook, Instagram y Threads solos; TikTok y X a mano)
CREATE TABLE IF NOT EXISTS seguidores (
  id          SERIAL PRIMARY KEY,
  pagina_id   INTEGER NOT NULL,
  red         TEXT NOT NULL,
  fecha       DATE NOT NULL,
  total       INTEGER NOT NULL,
  ganados     INTEGER,               -- solo donde la red lo entrega (Instagram)
  perdidos    INTEGER,
  origen      TEXT DEFAULT 'api',    -- api | manual
  usuario     TEXT,
  creado_en   TIMESTAMPTZ DEFAULT now(),
  UNIQUE (pagina_id, red, fecha)
);

-- ───────── Análisis versión 3: a quién va dirigido y etiquetas ─────────
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS dirigido TEXT;                 -- emetra | pmt | hector_flores | municipalidad | gobierno | pnc | otra_entidad | ciudadanos | ninguno
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS dirigido_revisado BOOLEAN DEFAULT false;  -- una persona lo corrigió: la IA ya no lo cambia
ALTER TABLE menciones ADD COLUMN IF NOT EXISTS etiquetas TEXT[];              -- sugerencia | denuncia | alerta | consulta | trafico_sin_censura
ALTER TABLE revision_ia ADD COLUMN IF NOT EXISTS dirigido_ia TEXT;
ALTER TABLE revision_ia ADD COLUMN IF NOT EXISTS dirigido_humano TEXT;
ALTER TABLE revision_ia ADD COLUMN IF NOT EXISTS actualizado_en TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_menciones_dirigido ON menciones(dirigido);
CREATE INDEX IF NOT EXISTS idx_menciones_etiquetas ON menciones USING GIN (etiquetas);
CREATE INDEX IF NOT EXISTS idx_revision_mencion ON revision_ia(mencion_id);

-- ───────── Índices para que el tablero siga rápido con muchos datos ─────────
CREATE INDEX IF NOT EXISTS idx_menciones_carga ON menciones(carga_id);
CREATE INDEX IF NOT EXISTS idx_menciones_sent ON menciones(sentimiento);
CREATE INDEX IF NOT EXISTS idx_menciones_dudoso ON menciones(revisado) WHERE confianza < 0.6;
CREATE INDEX IF NOT EXISTS idx_menciones_fecha ON menciones(fecha);
CREATE INDEX IF NOT EXISTS idx_menciones_post ON menciones(post_ref);
CREATE INDEX IF NOT EXISTS idx_menciones_lugar ON menciones(lugar_id);
CREATE INDEX IF NOT EXISTS idx_menciones_pendientes ON menciones(id) WHERE analizado = false;
CREATE UNIQUE INDEX IF NOT EXISTS idx_menciones_plataforma ON menciones(red, plataforma_id) WHERE plataforma_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_publicaciones_ref ON publicaciones(post_ref) WHERE post_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_alertas_publicado ON menciones_alertas(publicado);
CREATE INDEX IF NOT EXISTS idx_alertas_historia ON menciones_alertas(historia_id);
CREATE INDEX IF NOT EXISTS idx_uso_ia_fecha ON uso_ia(creado_en);
`;

const USUARIOS = [
  { nombre: 'Carlos Méndez', usuario: 'admin', email: 'cmendez@emetra.gob.gt', avatar: 'CM', rol: 'admin', pass: 'emetra2026' },
  { nombre: 'Ana Gálvez', usuario: 'supervisor', email: 'agalvez@emetra.gob.gt', avatar: 'AG', rol: 'lectura', pass: 'pmt123' },
  { nombre: 'Luis Pérez', usuario: 'analista', email: 'lperez@emetra.gob.gt', avatar: 'LP', rol: 'lectura', pass: 'vial456' },
  { nombre: 'María Solís', usuario: 'lectura', email: 'msolis@emetra.gob.gt', avatar: 'MS', rol: 'lectura', pass: 'solo789' },
];
const ENTIDADES = [
  { nombre: 'Policía MT', tipo: 'Institución', handles: '@policia_mt', keywords: 'PMT, tránsito, operativo, multa', icono: 'PM', es_base: true },
  { nombre: 'Amílcar Montejo', tipo: 'Funcionario / Vocería', handles: '@amilcarmontejo', keywords: 'vocero, Montejo, vial', icono: 'AM', es_base: true },
  { nombre: 'EMETRA', tipo: 'Marca / Conjunto', handles: '@emetragt', keywords: 'EMETRA, movilidad, semáforo', icono: 'EM', es_base: true },
];

// Migraciones que solo deben correr una vez (se marcan en la tabla ajustes)
async function migracionUnica(clave, fn) {
  const { rowCount } = await pool.query('SELECT 1 FROM ajustes WHERE clave=$1', ['migracion.' + clave]);
  if (rowCount) return;
  await fn();
  await pool.query(`INSERT INTO ajustes (clave, valor) VALUES ($1,'hecho') ON CONFLICT (clave) DO NOTHING`, ['migracion.' + clave]);
  console.log('→ Migración aplicada:', clave);
}

// La página principal (EMETRA) siempre existe. Si ya había una página de Meta conectada,
// se pasa a esta tabla. Todo lo que no tenga página (Excel de TikTok/X, datos viejos) es de EMETRA.
async function asegurarPaginaPrincipal() {
  let { rows } = await pool.query('SELECT id FROM paginas WHERE principal LIMIT 1');
  if (!rows.length) {
    const aj = async (k) => (await pool.query('SELECT valor FROM ajustes WHERE clave=$1', [k])).rows[0]?.valor || null;
    const pageId = await aj('meta.page_id'), estado = await aj('meta.estado');
    rows = (await pool.query(`INSERT INTO paginas (nombre, principal, fb_page_id, ig_id, ig_usuario, token_cifrado, estado, ultima_sync)
      VALUES ($1, true, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [(await aj('meta.page_nombre')) || 'EMETRA', pageId, await aj('meta.ig_id'), await aj('meta.ig_usuario'), await aj('meta.page_token'),
       pageId ? (estado === 'error' ? 'error' : 'conectado') : 'sin_conectar', await aj('meta.ultima_sync')])).rows;
    console.log('→ Página principal creada.');
  }
  const id = rows[0].id;
  await pool.query('UPDATE menciones SET pagina_id=$1 WHERE pagina_id IS NULL', [id]);
  await pool.query('UPDATE publicaciones SET pagina_id=$1 WHERE pagina_id IS NULL', [id]);
  // Lo que se guarde sin decir de qué página es, va a la principal
  await pool.query(`ALTER TABLE menciones ALTER COLUMN pagina_id SET DEFAULT ${parseInt(id)}`);
  await pool.query(`ALTER TABLE publicaciones ALTER COLUMN pagina_id SET DEFAULT ${parseInt(id)}`);
}

// Proyectos que son la columna vertebral de EMETRA (se agregan si faltan; el administrador puede agregar más)
const PROYECTOS_BASE = [
  ['Aplicación VIVI', 'vivi, app vivi, aplicacion vivi, aplicación vivi'],
  ['Bahías antibloqueo', 'antibloqueo, anti bloqueo, anti-bloqueo, bahia antibloqueo, bahias antibloqueo, cuadro amarillo, bloquear la interseccion'],
  ['Modificaciones viales', 'modificacion vial, modificaciones viales, cambio de via, cambio de sentido, cambio vial, cambios viales, reordenamiento vial, contraflujo, nuevo sentido'],
  ['Semáforos', 'semaforo, semaforos, semaforizacion, semaforizado, semaforizada'],
  ['Aerómetro', 'aerometro, teleferico'],
  ['Motovías', 'motovia, motovias, carril de motos, carril para motos, carril exclusivo de motos'],
  ['Educación vial', 'educacion vial, cultura vial, charla vial, charlas viales, educador vial, educadores viales'],
];
async function asegurarProyectosBase() {
  // Diciembre 2026: el Bulevar Liberación se mide como un proyecto más (solo se agrega si no existe)
  await migracionUnica('proyectos_base_v2_liberacion', async () => {
    const { rows } = await pool.query(`SELECT id FROM proyectos WHERE translate(lower(nombre),'áéíóúü','aeiouu') LIKE '%liberacion%'`);
    if (!rows.length) await pool.query(`INSERT INTO proyectos (nombre, keywords) VALUES ($1,$2)`,
      ['Bulevar Liberación', 'bulevar liberacion, boulevard liberacion, blvd liberacion, bulevar de la liberacion, boulevard de la liberacion, paso a desnivel liberacion']);
  });
  await migracionUnica('proyectos_base_v1', async () => {
    for (const [nombre, keywords] of PROYECTOS_BASE) {
      const clave = nombre.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const { rows } = await pool.query(`SELECT id FROM proyectos WHERE translate(lower(nombre),'áéíóúü','aeiouu') = $1`, [clave]);
      if (rows.length) await pool.query('UPDATE proyectos SET keywords=$1 WHERE id=$2', [keywords, rows[0].id]);
      else await pool.query(`INSERT INTO proyectos (nombre, keywords) VALUES ($1,$2)`, [nombre, keywords]);
    }
  });
}

export async function inicializarBase() {
  await pool.query(SCHEMA);

  // Roles nuevos: Administrador / Jefe de zona / Lectura.
  // Quien era administrador o tenía el permiso de configuración queda como administrador;
  // el resto queda como lectura (solo ver).
  await migracionUnica('roles_v2', async () => {
    await pool.query(`UPDATE usuarios SET rol='admin' WHERE rol ~* 'admin' OR 'config' = ANY(permisos)`);
    await pool.query(`UPDATE usuarios SET rol='lectura' WHERE rol NOT IN ('admin','jefe_zona','lectura')`);
  });
  // Los comentarios que ya existían quedan marcados como analizados y de origen Excel
  await migracionUnica('menciones_origen_v1', async () => {
    await pool.query(`UPDATE menciones SET origen='excel' WHERE origen IS NULL`);
    await pool.query(`UPDATE menciones SET analizado=true WHERE analizado IS NULL`);
    await pool.query(`UPDATE menciones SET clasificado_por = CASE WHEN emocion IS NOT NULL THEN 'ia' ELSE 'basico' END WHERE clasificado_por IS NULL`);
  });

  // El personaje principal debe existir como entidad para poder ocultarlo a quien no deba verlo
  await migracionUnica('entidad_hector_v1', async () => {
    const { rowCount } = await pool.query(`SELECT 1 FROM entidades WHERE lower(nombre) LIKE '%flores%'`);
    if (!rowCount) await pool.query(`INSERT INTO entidades (nombre, tipo, handles, keywords, icono, es_base) VALUES ('Héctor Flores','Gerente General','','Héctor Flores, gerente EMETRA','HF',true)`);
  });

  // El acuerdo cambió (marca de agua y registro de vistas): todos lo vuelven a aceptar
  await migracionUnica('acuerdo_2026_11', async () => {
    await pool.query(`UPDATE usuarios SET acepto_acuerdo_en=NULL`);
  });
  // Los avisos nuevos (urgentes y picos por zona) se agregan a quien ya recibía avisos
  await migracionUnica('avisos_v2', async () => {
    await pool.query(`UPDATE destinatarios_telegram d SET tipos = ARRAY(SELECT DISTINCT unnest(d.tipos || ARRAY['urgentes','zona']))`);
  });
  await asegurarPaginaPrincipal();
  await asegurarProyectosBase();

  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM usuarios');
  if (rows[0].n > 0) {
    console.log('→ Base ya inicializada, se conserva lo existente.');
    return;
  }
  console.log('→ Sembrando datos iniciales...');
  for (const u of USUARIOS) {
    const hash = await bcrypt.hash(u.pass, 10);
    await pool.query(
      `INSERT INTO usuarios (nombre, usuario, email, avatar, rol, pass_hash, permisos, debe_cambiar_pass) VALUES ($1,$2,$3,$4,$5,$6,'{}',true)`,
      [u.nombre, u.usuario, u.email, u.avatar, u.rol, hash]);
  }
  for (const e of ENTIDADES) {
    await pool.query(`INSERT INTO entidades (nombre, tipo, handles, keywords, icono, es_base) VALUES ($1,$2,$3,$4,$5,$6)`,
      [e.nombre, e.tipo, e.handles, e.keywords, e.icono, e.es_base]);
  }
  console.log('✓ Datos iniciales cargados.');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  inicializarBase()
    .then(() => { console.log('✓ Listo.'); return pool.end(); })
    .catch((e) => { console.error('✗ Error:', e); process.exit(1); });
}
