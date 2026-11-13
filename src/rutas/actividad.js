// ─── Actividad: cuántos comentarios y reacciones hay, por hora, día, semana, mes o año ───
// Comentarios: se cuentan con su fecha y hora exactas.
// Reacciones (me gusta, me encanta, me enoja… todas juntas): Meta solo da el total por publicación,
// así que se cuentan en la fecha de la publicación.
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo } from '../auth.js';
import { ruta, cacheGet, cacheSet } from '../util.js';
import { leerDias, condFecha } from '../filtros.js';
import { rangoActual } from '../contexto.js';
import { entidadesOcultas, filtrarPorTexto } from '../visibilidad.js';

const L = [requiereLogin, requiereAcuerdo];
const TZ = `'America/Guatemala'`;
const FORMATO = { hora: 'YYYY-MM-DD HH24:00', dia: 'YYYY-MM-DD', semana: 'YYYY-MM-DD', mes: 'YYYY-MM', anio: 'YYYY' };
const TRUNC = { hora: 'hour', dia: 'day', semana: 'week', mes: 'month', anio: 'year' };
const MAX_DIAS_HORA = 14;

// Fecha de la publicación en hora de Guatemala (si solo hay día, se usa el día)
const TS_POST = `COALESCE(p.fecha_hora, (p.fecha::timestamp AT TIME ZONE ${TZ}))`;
// Evita contar dos veces Facebook/Instagram: si ya hay datos de Meta, se ignoran los de la plantilla
const SIN_DUPLICADOS = `NOT (p.red IN ('Facebook','Instagram') AND COALESCE(p.origen,'') <> 'meta'
  AND EXISTS (SELECT 1 FROM publicaciones q WHERE q.origen = 'meta' AND q.red = p.red))`;

function agrupacionPorDefecto(dias) {
  if (!dias) return 'mes';
  if (dias <= 2) return 'hora';
  if (dias <= 60) return 'dia';
  if (dias <= 180) return 'semana';
  return 'mes';
}

// Rellena los huecos para que la gráfica no salte periodos sin actividad
function siguiente(clave, unidad) {
  const [f, h] = clave.split(' ');
  const [y, m, d] = f.split('-').map(Number);
  const t = new Date(Date.UTC(y, (m || 1) - 1, d || 1, h ? parseInt(h) : 0));
  if (unidad === 'hora') t.setUTCHours(t.getUTCHours() + 1);
  else if (unidad === 'dia') t.setUTCDate(t.getUTCDate() + 1);
  else if (unidad === 'semana') t.setUTCDate(t.getUTCDate() + 7);
  else if (unidad === 'mes') t.setUTCMonth(t.getUTCMonth() + 1);
  else t.setUTCFullYear(t.getUTCFullYear() + 1);
  const p = (n) => String(n).padStart(2, '0');
  const iso = `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`;
  return unidad === 'hora' ? `${iso} ${p(t.getUTCHours())}:00` : unidad === 'mes' ? iso.slice(0, 7) : unidad === 'anio' ? iso.slice(0, 4) : iso;
}

export default function (app) {
  app.get('/api/actividad', ...L, ruta(async (req, res) => {
    let dias = leerDias(req);
    let agrupar = FORMATO[req.query.agrupar] ? req.query.agrupar : agrupacionPorDefecto(dias);
    let aviso = null;
    if (agrupar === 'hora' && rangoActual() && rangoActual().dias > MAX_DIAS_HORA) { aviso = `Por hora solo se pueden ver rangos de hasta ${MAX_DIAS_HORA} días; se muestra por día.`; agrupar = 'dia'; }
    else if (agrupar === 'hora' && !rangoActual() && (!dias || dias > MAX_DIAS_HORA)) { aviso = `Por hora se muestran solo los últimos ${MAX_DIAS_HORA} días.`; dias = MAX_DIAS_HORA; }
    const red = req.query.red ? String(req.query.red) : null;
    const clave = `actividad:${dias}:${agrupar}:${red}:${req.usuario.id}`; // la caché ya distingue página y rango
    const enCache = cacheGet(clave); if (enCache) return res.json(enCache);

    const params = []; let condRedM = 'TRUE', condRedP = 'TRUE';
    if (red) { params.push(red); condRedM = `m.red = $1`; condRedP = `p.red = $1`; }
    const periodoM = `to_char(date_trunc('${TRUNC[agrupar]}', m.fecha AT TIME ZONE ${TZ}), '${FORMATO[agrupar]}')`;
    const periodoP = `to_char(date_trunc('${TRUNC[agrupar]}', ${TS_POST} AT TIME ZONE ${TZ}), '${FORMATO[agrupar]}')`;
    const whereM = `m.fecha IS NOT NULL AND NOT COALESCE(m.de_la_pagina,false) AND ${condFecha(dias, 'm.fecha')} AND ${condRedM}`;
    // Por hora solo sirven las publicaciones con hora exacta
    const whereP = `${agrupar === 'hora' ? 'p.fecha_hora IS NOT NULL' : `(p.fecha_hora IS NOT NULL OR p.fecha IS NOT NULL)`} AND ${condFecha(dias, TS_POST)} AND ${condRedP} AND ${SIN_DUPLICADOS}`;

    const [com, pub, horaM, horaP, semM, semP, redesM, redesP, top] = await Promise.all([
      query(`SELECT ${periodoM} AS periodo, COUNT(*)::int AS comentarios,
          SUM(CASE WHEN NOT COALESCE(m.es_ruido,false) AND m.sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
          SUM(CASE WHEN NOT COALESCE(m.es_ruido,false) AND m.sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos,
          SUM(CASE WHEN COALESCE(m.es_ruido,false) THEN 1 ELSE 0 END)::int AS ruido,
          COALESCE(SUM(m.likes),0)::int AS likes_comentarios
        FROM menciones m WHERE ${whereM} GROUP BY 1 ORDER BY 1`, params),
      query(`SELECT ${periodoP} AS periodo, COUNT(*)::int AS publicaciones, COALESCE(SUM(p.likes),0)::bigint AS reacciones,
          COALESCE(SUM(p.compartidos),0)::bigint AS compartidos, COALESCE(SUM(p.comentarios),0)::bigint AS comentarios_post
        FROM publicaciones p WHERE ${whereP} GROUP BY 1 ORDER BY 1`, params),
      query(`SELECT EXTRACT(HOUR FROM m.fecha AT TIME ZONE ${TZ})::int AS hora, COUNT(*)::int AS n FROM menciones m WHERE ${whereM} GROUP BY 1`, params),
      query(`SELECT EXTRACT(HOUR FROM p.fecha_hora AT TIME ZONE ${TZ})::int AS hora, COUNT(*)::int AS n, AVG(p.likes)::float AS promedio
        FROM publicaciones p WHERE p.fecha_hora IS NOT NULL AND ${condFecha(dias, 'p.fecha_hora')} AND ${condRedP} AND ${SIN_DUPLICADOS} GROUP BY 1`, params),
      query(`SELECT EXTRACT(ISODOW FROM m.fecha AT TIME ZONE ${TZ})::int AS dia, COUNT(*)::int AS n FROM menciones m WHERE ${whereM} GROUP BY 1`, params),
      query(`SELECT EXTRACT(ISODOW FROM ${TS_POST} AT TIME ZONE ${TZ})::int AS dia, COUNT(*)::int AS n, AVG(p.likes)::float AS promedio
        FROM publicaciones p WHERE ${whereP} GROUP BY 1`, params),
      query(`SELECT m.red, COUNT(*)::int AS comentarios, COALESCE(SUM(m.likes),0)::int AS likes_comentarios FROM menciones m WHERE ${whereM} AND m.red IS NOT NULL GROUP BY 1`, params),
      query(`SELECT p.red, COUNT(*)::int AS publicaciones, COALESCE(SUM(p.likes),0)::bigint AS reacciones, COALESCE(SUM(p.compartidos),0)::bigint AS compartidos
        FROM publicaciones p WHERE ${whereP} AND p.red IS NOT NULL GROUP BY 1`, params),
      query(`SELECT p.post_ref, p.red, p.fecha, p.fecha_hora, p.texto, p.enlace, p.likes::bigint AS reacciones, p.comentarios::bigint AS comentarios, p.compartidos::bigint AS compartidos
        FROM publicaciones p WHERE ${whereP} ORDER BY p.likes DESC NULLS LAST LIMIT 10`, params),
    ]);

    // Unir comentarios y publicaciones en una sola serie, sin huecos
    const mapa = new Map();
    const vacio = (periodo) => ({ periodo, comentarios: 0, positivos: 0, negativos: 0, neutros: 0, ruido: 0, likesComentarios: 0, publicaciones: 0, reacciones: 0, compartidos: 0, comentariosPost: 0 });
    for (const r of com.rows) {
      const x = mapa.get(r.periodo) || vacio(r.periodo);
      Object.assign(x, { comentarios: r.comentarios, positivos: r.positivos, negativos: r.negativos, ruido: r.ruido, neutros: r.comentarios - r.positivos - r.negativos - r.ruido, likesComentarios: r.likes_comentarios });
      mapa.set(r.periodo, x);
    }
    for (const r of pub.rows) {
      const x = mapa.get(r.periodo) || vacio(r.periodo);
      Object.assign(x, { publicaciones: r.publicaciones, reacciones: Number(r.reacciones), compartidos: Number(r.compartidos), comentariosPost: Number(r.comentarios_post) });
      mapa.set(r.periodo, x);
    }
    const claves = [...mapa.keys()].sort();
    const serie = [];
    if (claves.length) {
      let k = claves[0]; const fin = claves[claves.length - 1];
      for (let i = 0; i < 5000 && k <= fin; i++) { serie.push(mapa.get(k) || vacio(k)); k = siguiente(k, agrupar); }
    }

    const suma = (campo) => serie.reduce((s, x) => s + x[campo], 0);
    const totComentarios = suma('comentarios'), totPub = suma('publicaciones'), totReac = suma('reacciones');
    const pico = serie.reduce((a, x) => (x.comentarios > (a?.comentarios || 0) ? x : a), null);
    const picoReac = serie.reduce((a, x) => (x.reacciones > (a?.reacciones || 0) ? x : a), null);

    const hM = new Map(horaM.rows.map(r => [r.hora, r.n])), hP = new Map(horaP.rows.map(r => [r.hora, r]));
    const dM = new Map(semM.rows.map(r => [r.dia, r.n])), dP = new Map(semP.rows.map(r => [r.dia, r]));
    const rP = new Map(redesP.rows.map(r => [r.red, r]));
    const redes = [...new Set([...redesM.rows.map(r => r.red), ...redesP.rows.map(r => r.red)])];

    const salida = {
      agrupar, dias, aviso, serie,
      totales: {
        comentarios: totComentarios, likesComentarios: suma('likesComentarios'), ruido: suma('ruido'),
        publicaciones: totPub, reacciones: totReac, compartidos: suma('compartidos'),
        reaccionesPorPublicacion: totPub ? Math.round(totReac / totPub) : 0,
        periodos: serie.length, comentariosPorPeriodo: serie.length ? Math.round(totComentarios / serie.length) : 0,
        picoComentarios: pico ? { periodo: pico.periodo, n: pico.comentarios } : null,
        picoReacciones: picoReac ? { periodo: picoReac.periodo, n: picoReac.reacciones } : null,
      },
      horaDelDia: Array.from({ length: 24 }, (_, h) => ({ hora: h, comentarios: hM.get(h) || 0, publicaciones: hP.get(h)?.n || 0, reaccionesPromedio: Math.round(hP.get(h)?.promedio || 0) })),
      diaSemana: Array.from({ length: 7 }, (_, i) => ({ dia: i + 1, comentarios: dM.get(i + 1) || 0, publicaciones: dP.get(i + 1)?.n || 0, reaccionesPromedio: Math.round(dP.get(i + 1)?.promedio || 0) })),
      porRed: redes.map(r => {
        const m = redesM.rows.find(x => x.red === r) || {}, p = rP.get(r) || {};
        const pubs = p.publicaciones || 0, reac = Number(p.reacciones || 0);
        return { red: r, comentarios: m.comentarios || 0, likesComentarios: m.likes_comentarios || 0, publicaciones: pubs, reacciones: reac, compartidos: Number(p.compartidos || 0), reaccionesPorPublicacion: pubs ? Math.round(reac / pubs) : 0 };
      }).sort((a, b) => (b.comentarios + b.reacciones) - (a.comentarios + a.reacciones)),
      topPublicaciones: filtrarPorTexto(top.rows.map(r => ({ ...r, reacciones: Number(r.reacciones || 0), comentarios: Number(r.comentarios || 0), compartidos: Number(r.compartidos || 0) })), 'texto', await entidadesOcultas(req.usuario)),
    };
    cacheSet(clave, salida);
    res.json(salida);
  }));
}
