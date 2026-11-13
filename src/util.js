// ─── Utilidades compartidas: caché, auditoría, manejo de errores ───
import { query } from './db.js';
import { paginasActuales, rangoActual } from './contexto.js';

// Caché simple en memoria para lecturas pesadas. Se invalida completa cuando
// cambian los datos (carga de comentarios, sincronización con Meta, ediciones).
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map();
// La clave incluye las páginas que se están viendo, para no mezclar EMETRA con otras páginas
const conPagina = (clave) => { const r = rangoActual(); return `${(paginasActuales() || ['todas']).join(',')}|${r ? r.desde + '_' + r.hasta : ''}|${clave}`; };
export function cacheGet(clave) {
  const e = cache.get(conPagina(clave));
  if (e && Date.now() - e.ts < CACHE_TTL_MS) return e.data;
  return null;
}
export function cacheSet(clave, data) { cache.set(conPagina(clave), { data, ts: Date.now() }); }
export function invalidarCache() { cache.clear(); }

// Registra una acción en la auditoría (quién hizo qué).
export async function auditar(etiqueta, texto, usuario) {
  try { await query('INSERT INTO auditoria (etiqueta, texto, usuario) VALUES ($1,$2,$3)', [etiqueta, texto, usuario]); }
  catch (e) { console.error('No se pudo auditar:', e.message); }
}

// Envuelve un handler async para que cualquier error responda 500 en vez de
// tumbar el proceso o dejar la petición colgada.
export function ruta(fn) {
  return async (req, res, next) => {
    try { await fn(req, res, next); }
    catch (e) {
      if (!e.publico) console.error(`[${req.method} ${req.path}]`, e);
      if (!res.headersSent) res.status(e.status || 500).json({ error: e.publico || 'Error del servidor. Intenta de nuevo.' });
    }
  };
}

// Error con mensaje que sí se puede mostrar al usuario
export function errorPublico(mensaje, status = 400) {
  const e = new Error(mensaje); e.publico = mensaje; e.status = status; return e;
}

// Porcentaje redondeado seguro
export function pct(n, total) { return total ? Math.round((n / total) * 100) : 0; }

// Condición estándar para excluir el ruido (etiquetas, emojis sueltos, spam)
export const SIN_RUIDO = 'COALESCE(es_ruido,false) = false';
