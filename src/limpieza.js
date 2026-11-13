// ─── Limpieza de datos manuales antiguos ───
// Desde la versión 2 todo sale de los comentarios. Lo único manual es el sentimiento
// mensual de las instituciones y la bitácora. Estas tablas y columnas quedaron de la
// plantilla de métricas y de registros a mano; se borran SOLO cuando el administrador
// lo pide desde Datos, después de descargar el respaldo completo (que las incluye).
import { pool } from './db.js';

export const TABLAS_ANTIGUAS = [
  ['credibilidad', 'Credibilidad manual'],
  ['credibilidad_historico', 'Historial de credibilidad manual'],
  ['actores', 'Actores'],
  ['chapas', 'Nombres de chapas'],
  ['noticias', 'Noticias manuales (versión 1)'],
  ['zonas', 'Plantilla: zonas'],
  ['denuncias', 'Plantilla: denuncias'],
  ['proyectos_metricas', 'Plantilla: proyectos'],
  ['crisis_diaria', 'Plantilla: crisis diaria'],
  ['engagement_canal', 'Plantilla: engagement por canal'],
  ['sentimiento_tema', 'Plantilla: sentimiento por tema'],
  ['sentimiento_semanal', 'Plantilla: sentimiento semanal'],
];
const COLUMNAS_PROYECTOS = ['aceptacion', 'menciones', 'pos', 'neg', 'neu', 'tendencia'];

async function existe(tabla) {
  const { rows } = await pool.query(`SELECT to_regclass($1) IS NOT NULL AS hay`, ['public.' + tabla]);
  return rows[0].hay;
}

// Qué queda por limpiar (para mostrarlo antes de confirmar)
export async function estadoLimpieza() {
  const tablas = [];
  for (const [t, nombre] of TABLAS_ANTIGUAS) {
    if (!(await existe(t))) continue;
    const n = (await pool.query(`SELECT COUNT(*)::int AS n FROM ${t}`)).rows[0].n;
    tablas.push({ tabla: t, nombre, filas: n });
  }
  const plantilla = (await pool.query(`SELECT COUNT(*)::int AS n FROM publicaciones WHERE COALESCE(origen,'plantilla')='plantilla'`)).rows[0].n;
  const cols = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name='proyectos' AND column_name = ANY($1)`, [COLUMNAS_PROYECTOS])).rows.map(r => r.column_name);
  return { pendiente: tablas.length > 0 || plantilla > 0 || cols.length > 0, tablas, publicacionesPlantilla: plantilla, columnasProyectos: cols };
}

// Hojas extra para el respaldo: todo lo que la limpieza borraría
export async function hojasAntiguas() {
  const hojas = [];
  for (const [t, nombre] of TABLAS_ANTIGUAS) {
    if (await existe(t)) hojas.push({ nombre: nombre.replace(/[:\\/?*[\]]/g, '').slice(0, 31), filas: (await pool.query(`SELECT * FROM ${t}`)).rows });
  }
  return hojas;
}

export async function ejecutarLimpieza() {
  const antes = await estadoLimpieza();
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const pub = await c.query(`DELETE FROM publicaciones WHERE COALESCE(origen,'plantilla')='plantilla'`);
    for (const { tabla } of antes.tablas) await c.query(`DROP TABLE IF EXISTS ${tabla}`);
    for (const col of antes.columnasProyectos) await c.query(`ALTER TABLE proyectos DROP COLUMN IF EXISTS ${col}`);
    await c.query('COMMIT');
    return {
      publicacionesBorradas: pub.rowCount, tablasBorradas: antes.tablas.map(t => t.nombre),
      resumen: `${pub.rowCount} publicaciones de la plantilla y ${antes.tablas.length} tablas antiguas`,
    };
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally { c.release(); }
}
