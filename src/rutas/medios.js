// ─── Medios: fuentes RSS, cascada de noticias, ambiente, brecha medios–calle, crisis ───
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo, requiereAdmin } from '../auth.js';
import { auditar, ruta, errorPublico, invalidarCache, SIN_RUIDO, pct } from '../util.js';
import { leerDias, condFecha } from '../filtros.js';
import { leerTodasLasAlertas } from '../leer-alertas.js';
import { clasificarAlertasPendientes, ambienteMedios, sentimientoNoticias, condFuentesVisibles, contarSinClasificar, idsSinClasificar, hayApiKey } from '../clasificador-medios.js';
import { evaluarCrisis } from '../alertas-crisis.js';
import { entidadesOcultas, filtrarPorTexto } from '../visibilidad.js';

const L = [requiereLogin, requiereAcuerdo];
const A = [...L, requiereAdmin];

async function visibilidad(req) {
  const ocultas = await entidadesOcultas(req.usuario);
  const params = [];
  return { ocultas, params, condVis: condFuentesVisibles(ocultas.map(o => o.id), params) };
}

let reclasificando = null;   // { total } mientras corre la reclasificación de noticias

export default function (app) {
  app.get('/api/fuentes', ...A, ruta(async (req, res) => {
    const { rows } = await query(`SELECT f.*, e.nombre AS entidad_nombre FROM fuentes_rss f LEFT JOIN entidades e ON e.id=f.entidad_id ORDER BY f.creado_en`);
    res.json(rows);
  }));
  app.post('/api/fuentes', ...A, ruta(async (req, res) => {
    const { nombre, url, entidad_id } = req.body || {};
    if (!nombre || !url) throw errorPublico('Falta nombre o enlace.');
    if (!/^https?:\/\//i.test(url)) throw errorPublico('El enlace debe empezar con http(s)://');
    const { rows } = await query('INSERT INTO fuentes_rss (nombre, url, entidad_id) VALUES ($1,$2,$3) RETURNING *', [nombre.trim(), url.trim(), entidad_id || null]);
    await auditar('[FUENTE]', `${req.usuario.usuario} agregó la fuente ${nombre}`, req.usuario.usuario);
    res.status(201).json(rows[0]);
  }));
  app.patch('/api/fuentes/:id', ...A, ruta(async (req, res) => {
    const { nombre, url, entidad_id, activa } = req.body || {};
    await query(`UPDATE fuentes_rss SET nombre=COALESCE($1,nombre), url=COALESCE($2,url), entidad_id=$3, activa=COALESCE($4,activa) WHERE id=$5`,
      [nombre ?? null, url ?? null, entidad_id ?? null, typeof activa === 'boolean' ? activa : null, req.params.id]);
    res.json({ ok: true });
  }));
  app.delete('/api/fuentes/:id', ...A, ruta(async (req, res) => {
    await query('DELETE FROM fuentes_rss WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  }));
  app.post('/api/alertas/refrescar', ...A, ruta(async (req, res) => {
    const r = await leerTodasLasAlertas();
    let clasificadas = 0, crisis = null;
    try { clasificadas = (await clasificarAlertasPendientes()).clasificadas || 0; } catch (e) { console.error('Clasificar medios:', e.message); }
    try { crisis = await evaluarCrisis(false); } catch (e) { console.error('Evaluar crisis:', e.message); }
    invalidarCache();
    res.json({ ...r, clasificadas, crisis: crisis?.generada ? crisis.alerta : null });
  }));

  // Noticias que la IA no ha clasificado (nuevas, de la versión anterior o con error) y botón para reclasificarlas.
  // Corre en segundo plano; mientras tanto se puede seguir usando el tablero.
  app.get('/api/medios/sin-clasificar', ...A, ruta(async (req, res) => {
    res.json({ total: await contarSinClasificar(), enCurso: !!reclasificando, sinIA: !(await hayApiKey()) });
  }));
  app.post('/api/medios/reclasificar', ...A, ruta(async (req, res) => {
    if (!(await hayApiKey())) throw errorPublico('No hay IA configurada (Ajustes → APIs e IA).');
    if (reclasificando) return res.json({ ok: true, enCurso: true, pendientes: reclasificando.total });
    const ids = await idsSinClasificar();
    if (!ids.length) return res.json({ ok: true, pendientes: 0 });
    reclasificando = { total: ids.length };
    clasificarAlertasPendientes({ ids })
      .then(r => console.log(`[MEDIOS] Reclasificadas ${r.clasificadas} de ${ids.length} (${r.errores} con error)`))
      .catch(e => console.error('[MEDIOS] Reclasificar:', e.message))
      .finally(() => { reclasificando = null; invalidarCache(); });
    res.json({ ok: true, pendientes: ids.length });
  }));

  // Cascada de noticias (paginada)
  app.get('/api/alertas', ...L, ruta(async (req, res) => {
    const { ocultas, params, condVis } = await visibilidad(req);
    const conds = [condVis, condFecha(leerDias(req), 'COALESCE(a.publicado, a.creado_en)')];
    if (req.query.postura) { params.push(req.query.postura); conds.push(`a.sentimiento_medio = $${params.length}`); }
    if (req.query.medio) { params.push(req.query.medio); conds.push(`a.medio = $${params.length}`); }
    if (req.query.tema) { params.push(req.query.tema); conds.push(`a.tema = $${params.length}`); }
    if (req.query.zona) { params.push(req.query.zona); conds.push(`a.zona = $${params.length}`); }
    if (req.query.tono) { params.push(req.query.tono); conds.push(`a.tono = $${params.length}`); }
    if (req.query.historia) { params.push(parseInt(req.query.historia)); conds.push(`a.historia_id = $${params.length}`); }
    if (req.query.texto) { params.push('%' + String(req.query.texto).slice(0, 80) + '%'); conds.push(`(a.titulo ILIKE $${params.length} OR a.resumen ILIKE $${params.length})`); }
    const where = conds.join(' AND ');
    const pagina = Math.max(1, parseInt(req.query.pagina) || 1), limite = Math.min(parseInt(req.query.limite) || 40, 200);
    const total = (await query(`SELECT COUNT(*)::int AS n FROM menciones_alertas a WHERE ${where}`, params)).rows[0].n;
    const { rows } = await query(`SELECT a.id, a.medio, a.fuente_nombre, a.titulo, a.enlace, a.resumen, a.publicado, a.leida, a.sentimiento_medio, a.motivo_medio, a.tema, a.tono, a.historia_id, a.zona, a.lugar_texto,
        (SELECT COUNT(DISTINCT b.medio)::int FROM menciones_alertas b WHERE b.historia_id = a.historia_id) AS medios_historia
      FROM menciones_alertas a WHERE ${where} ORDER BY a.publicado DESC NULLS LAST, a.creado_en DESC LIMIT ${limite} OFFSET ${(pagina - 1) * limite}`, params);
    res.json({ datos: filtrarPorTexto(rows, 'titulo', ocultas), total, pagina, paginas: Math.max(1, Math.ceil(total / limite)) });
  }));
  app.get('/api/alertas/nuevas', ...L, ruta(async (req, res) => {
    const { params, condVis } = await visibilidad(req);
    const n = (await query(`SELECT COUNT(*)::int AS n FROM menciones_alertas a WHERE a.leida=false AND ${condVis}`, params)).rows[0].n;
    const c = (await query(`SELECT COUNT(*)::int AS n FROM alertas_crisis WHERE leida=false`)).rows[0].n;
    res.json({ nuevas: n, crisis: c });
  }));
  app.post('/api/alertas/marcar-leidas', ...L, ruta(async (req, res) => {
    await query('UPDATE menciones_alertas SET leida=true WHERE leida=false');
    res.json({ ok: true });
  }));
  app.get('/api/medios-ambiente', ...L, ruta(async (req, res) => {
    const { ocultas, params, condVis } = await visibilidad(req);
    const lista = await ambienteMedios({ condFecha: condFecha(leerDias(req), 'a.publicado'), condVis, params });
    res.json(filtrarPorTexto(lista, 'medio', ocultas));
  }));
  app.get('/api/alertas-sentimiento', ...L, ruta(async (req, res) => {
    const { params, condVis } = await visibilidad(req);
    res.json(await sentimientoNoticias({ condFecha: condFecha(leerDias(req), 'a.publicado'), condVis, params }));
  }));

  // ── ¿Qué domina los titulares? Por semana, mes o año, con la historia más cubierta ──
  app.get('/api/medios-dominio', ...L, ruta(async (req, res) => {
    const agrupar = ['semana', 'mes', 'anio'].includes(req.query.agrupar) ? req.query.agrupar : 'semana';
    const unidad = { semana: 'week', mes: 'month', anio: 'year' }[agrupar];
    const formato = { semana: 'YYYY-MM-DD', mes: 'YYYY-MM', anio: 'YYYY' }[agrupar];
    const cuantos = { semana: 12, mes: 12, anio: 5 }[agrupar];
    const { ocultas, params, condVis } = await visibilidad(req);
    const F = `COALESCE(a.publicado, a.creado_en)`;
    const per = `to_char(date_trunc('${unidad}', ${F} AT TIME ZONE 'America/Guatemala'), '${formato}')`;
    const desde = `date_trunc('${unidad}', now() AT TIME ZONE 'America/Guatemala') - interval '${cuantos - 1} ${unidad}'`;
    const base = `${condVis} AND a.tema IS NOT NULL AND (${F} AT TIME ZONE 'America/Guatemala') >= ${desde}`;
    const filas = (await query(`SELECT ${per} AS periodo, a.tema AS categoria, COUNT(*)::int AS notas, COUNT(DISTINCT a.historia_id)::int AS historias,
        SUM(CASE WHEN a.sentimiento_medio IN ('favor','informativo_propio') THEN 1 ELSE 0 END)::int AS favor,
        SUM(CASE WHEN a.sentimiento_medio='contra' THEN 1 ELSE 0 END)::int AS contra,
        SUM(CASE WHEN a.tono='buena' THEN 1 ELSE 0 END)::int AS buenas,
        SUM(CASE WHEN a.tono='mala' THEN 1 ELSE 0 END)::int AS malas
      FROM menciones_alertas a WHERE ${base} GROUP BY 1,2 ORDER BY 1`, params)).rows;
    const periodos = [...new Set(filas.map(f => f.periodo))].sort();
    const actual = periodos[periodos.length - 1] || null, anterior = periodos[periodos.length - 2] || null;
    const total = (p) => filas.filter(f => f.periodo === p).reduce((s, f) => s + f.notas, 0);
    const tA = total(actual), tB = total(anterior);
    const categorias = [...new Set(filas.map(f => f.categoria))];
    const resumen = categorias.map(cat => {
      const a = filas.find(f => f.periodo === actual && f.categoria === cat) || { notas: 0, historias: 0, favor: 0, contra: 0, buenas: 0, malas: 0 };
      const b = filas.find(f => f.periodo === anterior && f.categoria === cat) || { notas: 0 };
      const pA = pct(a.notas, tA), pB = anterior ? pct(b.notas, tB) : null;
      return { categoria: cat, notas: a.notas, historias: a.historias, pct: pA, cambio: pB == null ? null : pA - pB,
        favor: a.favor, contra: a.contra, buenas: a.buenas, malas: a.malas };
    }).filter(c => c.notas > 0).sort((x, y) => y.notas - x.notas);
    // Historias más cubiertas del periodo actual (cuántos medios distintos la publicaron)
    const historias = actual ? (await query(`SELECT a.historia_id, MIN(a.titulo) FILTER (WHERE a.id = a.historia_id) AS titulo_base, MAX(a.titulo) AS titulo,
        COUNT(*)::int AS notas, COUNT(DISTINCT a.medio)::int AS medios, array_agg(DISTINCT a.medio) FILTER (WHERE a.medio IS NOT NULL) AS lista_medios,
        MODE() WITHIN GROUP (ORDER BY a.tema) AS categoria, MODE() WITHIN GROUP (ORDER BY a.sentimiento_medio) AS postura,
        MODE() WITHIN GROUP (ORDER BY a.tono) AS tono, MAX(a.enlace) AS enlace, MIN(${F}) AS primera
      FROM menciones_alertas a WHERE ${base} AND ${per} = '${actual}' AND a.historia_id IS NOT NULL
      GROUP BY a.historia_id ORDER BY COUNT(DISTINCT a.medio) DESC, COUNT(*) DESC LIMIT 8`, params)).rows : [];
    res.json({
      agrupar, periodos, actual, anterior, totalActual: tA, totalAnterior: tB, resumen,
      serie: periodos.map(p => ({ periodo: p, total: total(p), categorias: Object.fromEntries(filas.filter(f => f.periodo === p).map(f => [f.categoria, f.notas])) })),
      historias: filtrarPorTexto(historias.map(h => ({ ...h, titulo: h.titulo_base || h.titulo })), 'titulo', ocultas),
    });
  }));

  // De qué hablan las noticias: por tema y por zona
  app.get('/api/medios-temas', ...L, ruta(async (req, res) => {
    const { params, condVis } = await visibilidad(req);
    const f = condFecha(leerDias(req), 'COALESCE(a.publicado, a.creado_en)');
    const temas = (await query(`SELECT COALESCE(a.tema,'sin clasificar') AS tema, COUNT(*)::int AS total,
        SUM(CASE WHEN a.sentimiento_medio='contra' THEN 1 ELSE 0 END)::int AS contra,
        SUM(CASE WHEN a.sentimiento_medio IN ('favor','informativo_propio') THEN 1 ELSE 0 END)::int AS buenas
      FROM menciones_alertas a WHERE ${f} AND ${condVis} GROUP BY 1 ORDER BY 2 DESC`, params)).rows;
    const zonas = (await query(`SELECT a.zona, COUNT(*)::int AS total FROM menciones_alertas a WHERE ${f} AND ${condVis} AND a.zona IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`, params)).rows;
    const lugares = (await query(`SELECT l.texto_original AS lugar, l.zona, l.lat, l.lng, COUNT(*)::int AS total FROM menciones_alertas a JOIN lugares l ON l.id=a.lugar_id
      WHERE ${f} AND ${condVis} AND l.estado='confirmado' GROUP BY 1,2,3,4 ORDER BY 5 DESC LIMIT 100`, params)).rows;
    res.json({ temas, zonas, lugares });
  }));

  // Brecha medios–calle: % favorable en medios vs % positivo de la gente, por semana
  app.get('/api/brecha', ...L, ruta(async (req, res) => {
    const dias = leerDias(req) || 90;
    const { params, condVis } = await visibilidad(req);
    const medios = (await query(`SELECT to_char(date_trunc('week', a.publicado AT TIME ZONE 'America/Guatemala'),'YYYY-MM-DD') AS semana, COUNT(*)::int AS total,
        SUM(CASE WHEN a.sentimiento_medio IN ('favor','informativo_propio') THEN 1 ELSE 0 END)::int AS buenas,
        SUM(CASE WHEN a.sentimiento_medio='contra' THEN 1 ELSE 0 END)::int AS contra
      FROM menciones_alertas a WHERE a.publicado IS NOT NULL AND a.sentimiento_medio IS NOT NULL AND ${condFecha(dias, 'a.publicado')} AND ${condVis} GROUP BY 1`, params)).rows;
    const calle = (await query(`SELECT to_char(date_trunc('week', fecha AT TIME ZONE 'America/Guatemala'),'YYYY-MM-DD') AS semana, COUNT(*)::int AS total,
        SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
        SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos
      FROM menciones WHERE ${SIN_RUIDO} AND fecha IS NOT NULL AND ${condFecha(dias)} GROUP BY 1`)).rows;
    const semanas = [...new Set([...medios.map(m => m.semana), ...calle.map(c => c.semana)])].sort();
    const mm = new Map(medios.map(m => [m.semana, m])), cc = new Map(calle.map(c => [c.semana, c]));
    const serie = semanas.map(s => {
      const m = mm.get(s), c = cc.get(s);
      const medFav = m && m.total >= 2 ? pct(m.buenas, m.total) : null;
      const calleNeg = c && c.total >= 10 ? pct(c.negativos, c.total) : null;
      const callePos = c && c.total >= 10 ? pct(c.positivos, c.total) : null;
      return { semana: s, mediosFavorables: medFav, notas: m?.total || 0, callePositivo: callePos, calleNegativo: calleNeg, comentarios: c?.total || 0,
        alerta: medFav != null && calleNeg != null && medFav >= 60 && calleNeg >= 50 ? 'Medios favorables, pero la gente molesta'
          : medFav != null && callePos != null && medFav <= 30 && callePos >= 40 ? 'Medios críticos, pero la gente lo ve bien' : null };
    });
    res.json({ serie });
  }));

  // Alertas de crisis
  app.get('/api/alertas-crisis', ...L, ruta(async (req, res) => {
    const { rows } = await query(`SELECT * FROM alertas_crisis WHERE ${condFecha(leerDias(req), 'creado_en')} ORDER BY creado_en DESC LIMIT 30`);
    res.json(filtrarPorTexto(rows, 'explicacion', await entidadesOcultas(req.usuario)));
  }));
  app.post('/api/alertas-crisis/evaluar', ...A, ruta(async (req, res) => res.json(await evaluarCrisis(true))));
  app.patch('/api/alertas-crisis/:id', ...L, ruta(async (req, res) => {
    await query('UPDATE alertas_crisis SET leida=true WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  }));
}
