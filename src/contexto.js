// ─── Contexto de cada petición: qué páginas de redes está viendo el usuario ───
// Se guarda con AsyncLocalStorage para que TODAS las consultas de la petición
// se filtren solas por página, sin tener que tocar cada consulta del tablero.
import { AsyncLocalStorage } from 'node:async_hooks';

export const contexto = new AsyncLocalStorage();

// Lista de ids de página que se están viendo, o null = sin filtro (todas)
export function paginasActuales() { return contexto.getStore()?.paginas || null; }

// Rango de fechas elegido en el tablero ("desde–hasta"), o null = se usan los últimos N días
export function rangoActual() { return contexto.getStore()?.rango || null; }

// Lee ?desde=AAAA-MM-DD&hasta=AAAA-MM-DD (máximo 5 años). Devuelve null si no vienen o no sirven.
export function leerRango(desde, hasta) {
  const ok = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || '')) && !isNaN(new Date(x + 'T00:00:00Z'));
  if (!ok(desde) || !ok(hasta)) return null;
  const a = new Date(desde + 'T00:00:00Z'), b = new Date(hasta + 'T00:00:00Z');
  if (b < a || (b - a) / 864e5 > 1830) return null;
  return { desde, hasta, dias: Math.round((b - a) / 864e5) + 1 };
}

// Corre una función con otro contexto (otra página u otro rango), sin perder lo demás
export function conContexto(cambios, fn) { return contexto.run({ ...(contexto.getStore() || {}), ...cambios }, fn); }

// Corre una función viendo solo ciertas páginas (para tareas automáticas por página)
export function conPaginas(ids, fn) { return contexto.run({ paginas: ids && ids.length ? ids.map(Number) : null }, fn); }
