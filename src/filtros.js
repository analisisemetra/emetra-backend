// ─── Filtros compartidos (fechas, categoría de dolor, zona) ───
// Un solo lugar para armar las condiciones SQL de los filtros del tablero,
// para que TODAS las secciones filtren exactamente igual.
import { mapaCategorias, normDolor } from './categorias-dolor.js';
import { rangoActual } from './contexto.js';

// Lee ?dias=N (últimos N días). Sin parámetro o inválido = todo el histórico.
// Si el tablero eligió un rango "desde–hasta", devuelve los días de ese rango.
export function leerDias(req) {
  const r = rangoActual(); if (r) return r.dias;
  const d = parseInt(req.query.dias, 10);
  return Number.isInteger(d) && d > 0 && d <= 3650 ? d : null;
}

// Condición de fecha para una columna. `desplazar` corre la ventana hacia atrás
// (sirve para el periodo anterior al comparar: mismos días, justo antes).
// Los números ya vienen validados como enteros, por eso van directo en el SQL.
// Con un rango "desde–hasta" elegido en el tablero, se usa ese rango (en hora de Guatemala)
// y el periodo anterior es el de la misma cantidad de días justo antes.
export function condFecha(dias, col = 'fecha', desplazar = 0) {
  const r = rangoActual();
  if (r) {
    const off = parseInt(desplazar, 10) || 0;
    const ini = `(DATE '${r.desde}' - ${off})::timestamp AT TIME ZONE 'America/Guatemala'`;
    const fin = `(DATE '${r.hasta}' + 1 - ${off})::timestamp AT TIME ZONE 'America/Guatemala'`;
    return `(${col} >= ${ini} AND ${col} < ${fin})`;
  }
  if (!dias) return 'TRUE';
  const d = parseInt(dias, 10), off = parseInt(desplazar, 10) || 0;
  if (off > 0) return `(${col} >= now() - interval '${d + off} days' AND ${col} < now() - interval '${off} days')`;
  return `(${col} >= now() - interval '${d} days')`;
}

// Condición "el dolor pertenece a esta categoría" usando las mismas claves
// de categorias-dolor.js. Agrega los valores a `params` y devuelve el SQL.
export function condCategoria(cat, params, col = 'dolor') {
  const claves = mapaCategorias()[cat];
  if (!claves) return null;
  const partes = claves.map(k => {
    params.push(`%${normDolor(k)}%`);
    return `translate(lower(${col}), 'áéíóúüñ', 'aeiouun') LIKE $${params.length}`;
  });
  return `(${col} IS NOT NULL AND (${partes.join(' OR ')}))`;
}

// Condición "esta mención es de la Zona N" tolerando variaciones de escritura
// ("zona 5", "Zona 05", "ZONA  5"). Devuelve null si el texto no trae número de zona.
export function condZona(zona, params, col = 'zona') {
  const m = String(zona || '').match(/(\d{1,2})/);
  if (!m) return null;
  params.push(`^\\s*zona\\s*0*${parseInt(m[1], 10)}\\s*$`);
  return `(${col} ~* $${params.length})`;
}

// Une condiciones ignorando las vacías
export function unir(...conds) {
  const c = conds.filter(Boolean);
  return c.length ? c.join(' AND ') : 'TRUE';
}
