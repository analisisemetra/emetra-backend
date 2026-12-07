// ─── Proyectos de EMETRA: qué siente la gente de cada uno ───
// Cada proyecto tiene palabras clave. Se buscan como PALABRAS completas y sin acentos
// (así "vivi" no se confunde con "vivir" y "semaforo" encuentra "semáforo").
// Todo sale de los comentarios: no hay datos manuales.
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo, requiereAdmin } from '../auth.js';
import { auditar, ruta, errorPublico, SIN_RUIDO, pct, invalidarCache, cacheGet, cacheSet } from '../util.js';
import { leerDias, condFecha } from '../filtros.js';
import { categoriaDe } from '../categorias-dolor.js';
import { entidadesOcultas, filtrarPorTexto } from '../visibilidad.js';
import { normalizarCulpable } from '../analitica.js';

const L = [requiereLogin, requiereAcuerdo];
const A = [...L, requiereAdmin];
const MINIMO = 5; // menos opiniones que esto = datos insuficientes

const sinAcentos = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const NORM = (col) => `translate(lower(${col}), 'áéíóúüñ', 'aeiouun')`;
const escRegex = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function clavesDe(p) {
  return [...new Set([p.nombre, ...String(p.keywords || '').split(',')].map(k => sinAcentos(k).trim()).filter(k => k.length >= 3))];
}
// Condición SQL "el texto habla de este proyecto"
export function condProyecto(p, params, col = 'texto') {
  const claves = clavesDe(p);
  if (!claves.length) return 'FALSE';
  params.push(`\\m(${claves.map(escRegex).join('|')})\\M`);
  return `${NORM(col)} ~ $${params.length}`;
}
// Para comentarios: hablan del proyecto si lo nombran ellos O si se escribieron en una publicación
// que habla del proyecto (un «excelente trabajo» en una publicación de las bahías cuenta para las bahías).
export function condProyectoComentario(p, params) {
  const claves = clavesDe(p);
  if (!claves.length) return 'FALSE';
  params.push(`\\m(${claves.map(escRegex).join('|')})\\M`);
  const n = params.length;
  return `(${NORM('texto')} ~ $${n} OR post_ref IN (SELECT pp.post_ref FROM publicaciones pp WHERE pp.post_ref IS NOT NULL AND ${NORM('pp.texto')} ~ $${n}))`;
}

export async function medir(p, dias) {
  const params = [];
  const c = condProyectoComentario(p, params);
  const actual = (await query(`SELECT COUNT(*)::int AS total,
      SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
      SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos
    FROM menciones WHERE ${SIN_RUIDO} AND ${condFecha(dias)} AND ${c}`, params)).rows[0];
  const anterior = dias ? (await query(`SELECT COUNT(*)::int AS total,
      SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
      SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos
    FROM menciones WHERE ${SIN_RUIDO} AND ${condFecha(dias, 'fecha', dias)} AND ${c}`, params)).rows[0] : null;
  const serie = (await query(`SELECT to_char(date_trunc('week', fecha AT TIME ZONE 'America/Guatemala'), 'YYYY-MM-DD') AS semana, COUNT(*)::int AS total,
      SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
      SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos
    FROM menciones WHERE ${SIN_RUIDO} AND fecha IS NOT NULL AND ${condFecha(dias || 365)} AND ${c} GROUP BY 1 ORDER BY 1`, params)).rows;
  const pp = [];
  const cp = condProyecto(p, pp);
  const posts = (await query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(likes),0)::bigint AS reacciones, COALESCE(SUM(compartidos),0)::bigint AS compartidos
    FROM publicaciones WHERE ${condFecha(dias, 'COALESCE(fecha_hora, fecha::timestamptz)')} AND ${cp}`, pp)).rows[0];
  const acep = (x) => { const o = (x?.positivos || 0) + (x?.negativos || 0); return o >= MINIMO ? pct(x.positivos, o) : null; };
  const a = acep(actual), b = acep(anterior);
  return {
    comentarios: actual.total, positivos: actual.positivos || 0, negativos: actual.negativos || 0,
    neutros: actual.total - (actual.positivos || 0) - (actual.negativos || 0),
    pctPositivo: pct(actual.positivos, actual.total), pctNegativo: pct(actual.negativos, actual.total),
    aceptacion: a, suficiente: a !== null, minimo: MINIMO,
    anterior: anterior ? { comentarios: anterior.total, aceptacion: b } : null,
    cambio: a !== null && b !== null ? a - b : null,
    serie: serie.map(s => ({ ...s, aceptacion: s.positivos + s.negativos >= 3 ? pct(s.positivos, s.positivos + s.negativos) : null })),
    publicaciones: { n: posts.n, reacciones: Number(posts.reacciones), compartidos: Number(posts.compartidos) },
  };
}

// Todos los proyectos medidos (para el informe)
export async function medirProyectos(dias) {
  const { rows } = await query('SELECT * FROM proyectos ORDER BY creado_en, id');
  const salida = [];
  for (const p of rows) salida.push({ id: p.id, nombre: p.nombre, medido: await medir(p, dias) });
  return salida;
}

export default function (app) {
  app.get('/api/proyectos', ...L, ruta(async (req, res) => {
    const dias = leerDias(req);
    const clave = `proyectos:${dias}`;
    const enCache = cacheGet(clave); if (enCache) return res.json(enCache);
    const { rows } = await query('SELECT * FROM proyectos ORDER BY creado_en, id');
    const salida = [];
    for (const p of rows) salida.push({ id: p.id, nombre: p.nombre, keywords: p.keywords, palabras: clavesDe(p), medido: await medir(p, dias) });
    cacheSet(clave, salida);
    res.json(salida);
  }));

  // Detalle de un proyecto: qué dicen, qué piden, dónde, y los comentarios
  app.get('/api/proyectos/:id/detalle', ...L, ruta(async (req, res) => {
    const p = (await query('SELECT * FROM proyectos WHERE id=$1', [req.params.id])).rows[0];
    if (!p) throw errorPublico('Proyecto no encontrado.', 404);
    const dias = leerDias(req);
    const params = [];
    const where = `${SIN_RUIDO} AND ${condFecha(dias)} AND ${condProyectoComentario(p, params)}`;
    const coms = (await query(`SELECT id, fecha, red, autor, texto, sentimiento, emocion, dolor, senalado, es_peticion, peticion, zona, colonia, intensidad, permalink, post_ref, likes
      FROM menciones WHERE ${where} ORDER BY fecha DESC NULLS LAST LIMIT 2000`, params)).rows;
    const cuenta = (lista, campo, f = x => x) => { const m = new Map(); for (const c of lista) { const v = f(c[campo]); if (v) m.set(v, (m.get(v) || 0) + 1); } return [...m.entries()].map(([k, n]) => ({ k, n })).sort((a, b) => b.n - a.n); };
    const negativos = coms.filter(c => c.sentimiento === 'negativo'), positivos = coms.filter(c => c.sentimiento === 'positivo');
    const ocultas = await entidadesOcultas(req.usuario);
    const pp = [];
    const posts = (await query(`SELECT post_ref, red, fecha, fecha_hora, texto, enlace, likes, comentarios, compartidos FROM publicaciones
      WHERE ${condFecha(dias, 'COALESCE(fecha_hora, fecha::timestamptz)')} AND ${condProyecto(p, pp)} ORDER BY likes DESC NULLS LAST LIMIT 10`, pp)).rows;
    res.json({
      proyecto: { id: p.id, nombre: p.nombre, palabras: clavesDe(p) },
      medido: await medir(p, dias),
      emociones: cuenta(coms, 'emocion'),
      quejas: cuenta(negativos, 'dolor', d => categoriaDe(d) || d).slice(0, 8),
      culpables: filtrarPorTexto(cuenta(negativos, 'senalado', normalizarCulpable).map(x => ({ senalado: x.k, n: x.n })), 'senalado', ocultas).slice(0, 6),
      peticiones: cuenta(coms.filter(c => c.es_peticion), 'peticion').slice(0, 8),
      zonas: cuenta(coms, 'zona').slice(0, 8),
      porRed: cuenta(coms, 'red'),
      masPositivos: filtrarPorTexto(positivos.sort((a, b) => (b.likes || 0) - (a.likes || 0)).slice(0, 8), 'texto', ocultas),
      masNegativos: filtrarPorTexto(negativos.sort((a, b) => (b.intensidad || 0) - (a.intensidad || 0) || (b.likes || 0) - (a.likes || 0)).slice(0, 8), 'texto', ocultas),
      recientes: filtrarPorTexto(coms.slice(0, 40), 'texto', ocultas),
      publicaciones: filtrarPorTexto(posts.map(x => ({ ...x, likes: Number(x.likes || 0), comentarios: Number(x.comentarios || 0), compartidos: Number(x.compartidos || 0) })), 'texto', ocultas),
    });
  }));

  // ── Administración de proyectos ──
  app.post('/api/proyectos', ...A, ruta(async (req, res) => {
    const { nombre, keywords } = req.body || {};
    if (!nombre || !String(nombre).trim()) throw errorPublico('Falta el nombre.');
    const { rows } = await query(`INSERT INTO proyectos (nombre, keywords) VALUES ($1,$2) RETURNING *`,
      [String(nombre).trim().slice(0, 80), String(keywords || '').slice(0, 1000)]);
    await auditar('[PROYECTO]', `${req.usuario.usuario} agregó el proyecto ${nombre}`, req.usuario.usuario);
    invalidarCache();
    res.status(201).json(rows[0]);
  }));
  app.patch('/api/proyectos/:id', ...A, ruta(async (req, res) => {
    const { rows } = await query('SELECT * FROM proyectos WHERE id=$1', [req.params.id]);
    const p = rows[0]; if (!p) throw errorPublico('No encontrado.', 404);
    const upd = await query(`UPDATE proyectos SET nombre=$1, keywords=$2 WHERE id=$3 RETURNING *`,
      [String(req.body.nombre ?? p.nombre).trim().slice(0, 80) || p.nombre, String(req.body.keywords ?? p.keywords ?? '').slice(0, 1000), p.id]);
    await auditar('[PROYECTO]', `${req.usuario.usuario} actualizó ${p.nombre}`, req.usuario.usuario);
    invalidarCache();
    res.json(upd.rows[0]);
  }));
  app.delete('/api/proyectos/:id', ...A, ruta(async (req, res) => {
    const { rows } = await query('DELETE FROM proyectos WHERE id=$1 RETURNING nombre', [req.params.id]);
    if (rows[0]) await auditar('[PROYECTO]', `${req.usuario.usuario} quitó el proyecto ${rows[0].nombre}`, req.usuario.usuario);
    invalidarCache();
    res.json({ ok: true });
  }));
}
