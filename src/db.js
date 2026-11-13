// ─── Conexión a PostgreSQL ───
import pg from 'pg';
import dotenv from 'dotenv';
import { paginasActuales } from './contexto.js';
dotenv.config();

const { Pool } = pg;

// En la nube (Railway, Render, etc.) la conexión suele requerir SSL.
const enProduccion = process.env.NODE_ENV === 'production' || process.env.PGSSL === 'true';


// Todo el sistema trabaja en hora de Guatemala, sin importar dónde esté el servidor
// (Railway usa la hora internacional). Así "hoy", "esta semana" y las fechas sin hora cuadran.
export const ZONA_HORARIA = 'America/Guatemala';
const opciones = {
  connectionString: process.env.DATABASE_URL,
  ssl: enProduccion ? { rejectUnauthorized: false } : false,
  options: `-c timezone=${ZONA_HORARIA}`,   // cada conexión nace en hora de Guatemala
};

// Pool normal: escrituras, tareas automáticas y cualquier consulta sin filtro de página.
export const pool = new Pool(opciones);

// Pool de lectura por página. Cada conexión de este pool tiene vistas temporales
// "menciones" y "publicaciones" que solo muestran las páginas elegidas
// (PostgreSQL busca primero las vistas temporales). Así cada sección del tablero
// queda filtrada por página sin cambiar sus consultas.
// Si las vistas no se pudieran crear, la consulta FALLA (nunca muestra datos de otras páginas).
const poolPorPagina = new Pool({ ...opciones, max: 8 });
const VISTAS = `
  CREATE TEMP VIEW menciones AS SELECT * FROM public.menciones
    WHERE pagina_id = ANY (string_to_array(current_setting('emetra.paginas', true), ',')::int[]);
  CREATE TEMP VIEW publicaciones AS SELECT * FROM public.publicaciones
    WHERE pagina_id = ANY (string_to_array(current_setting('emetra.paginas', true), ',')::int[]);
  CREATE TEMP VIEW seguidores AS SELECT * FROM public.seguidores
    WHERE pagina_id = ANY (string_to_array(current_setting('emetra.paginas', true), ',')::int[]);`;
const listas = new WeakSet();   // conexiones que ya tienen sus vistas

// Ayudante para todas las consultas. Si la petición está viendo ciertas páginas,
// usa el pool filtrado; si no, el normal.
export async function query(text, params) {
  const ids = paginasActuales();
  if (!ids) return pool.query(text, params);
  const c = await poolPorPagina.connect();
  try {
    if (!listas.has(c)) {
      try { await c.query(VISTAS); listas.add(c); }
      catch (e) { c.release(true); throw new Error('No se pudo preparar el filtro por página: ' + e.message); }
    }
    await c.query(`SELECT set_config('emetra.paginas', $1, false)`, [ids.join(',')]);
    return await c.query(text, params);
  } finally { if (listas.has(c)) c.release(); }
}
