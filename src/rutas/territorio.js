// ─── Territorio: mapa, zonas, colonias, esquinas, denuncias, bitácora y chapas ───
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo, requiereAdmin, esAdmin } from '../auth.js';
import { auditar, ruta, errorPublico, invalidarCache, SIN_RUIDO, pct } from '../util.js';
import { leerDias, condFecha, condCategoria, condZona, unir } from '../filtros.js';
import { ZONAS_COORDENADAS, zonaCanonica } from '../zonas-coordenadas.js';
import { confirmarLugar, geocodificarPendientes, usoGoogleMes } from '../lugares.js';
import { categoriaDe } from '../categorias-dolor.js';
import { entidadesOcultas, filtrarPorTexto } from '../visibilidad.js';
import { normalizarCulpable } from '../analitica.js';
import { fechaGT } from '../zona-horaria.js';

const L = [requiereLogin, requiereAcuerdo];
const A = [...L, requiereAdmin];
const MIN_SENTIMIENTO_CHAPA = 15; // menos comentarios que esto = "datos insuficientes"

function topCategoria(dolores) {
  const m = new Map();
  for (const d of dolores) { const c = categoriaDe(d); if (c) m.set(c, (m.get(c) || 0) + 1); }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => ({ dolor: k, n }));
}

export default function (app) {
  // ── Datos del mapa: zonas, colonias, puntos exactos, fuera de la capital ──
  app.get('/api/mapa', ...L, ruta(async (req, res) => {
    const params = [];
    const conds = [SIN_RUIDO, condFecha(leerDias(req), 'm.fecha')];
    if (req.query.capa !== 'todos') conds.push(`m.sentimiento='negativo'`);
    if (req.query.categoria) conds.push(condCategoria(req.query.categoria, params, 'm.dolor'));
    if (req.query.tema) { params.push(req.query.tema); conds.push(`m.tema_ia = $${params.length}`); }
    const where = unir(...conds);
    // por zona
    const zonasRaw = (await query(`SELECT m.zona, COUNT(*)::int AS total FROM menciones m WHERE ${where} AND m.zona IS NOT NULL GROUP BY 1`, params)).rows;
    const zonas = new Map();
    for (const r of zonasRaw) { const z = zonaCanonica(r.zona); if (!z) continue; const a = zonas.get(z) || { zona: z, total: 0, ...ZONAS_COORDENADAS[z] }; a.total += r.total; zonas.set(z, a); }
    // por colonia (con coordenadas del lugar confirmado)
    const colonias = (await query(`SELECT m.colonia, MAX(m.zona) AS zona, COUNT(*)::int AS total, AVG(m.lat) AS lat, AVG(m.lng) AS lng,
        array_agg(m.dolor) FILTER (WHERE m.dolor IS NOT NULL) AS dolores
      FROM menciones m WHERE ${where} AND m.colonia IS NOT NULL AND m.lat IS NOT NULL AND m.municipio IS NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 300`, params)).rows
      .map(c => ({ colonia: c.colonia, zona: zonaCanonica(c.zona) || c.zona, total: c.total, lat: c.lat, lng: c.lng, topDolores: topCategoria(c.dolores || []) }));
    // puntos exactos (direcciones y referencias ubicadas)
    const puntos = (await query(`SELECT l.id, l.texto_original AS lugar, l.tipo, l.zona, l.colonia, l.lat, l.lng, COUNT(*)::int AS total
      FROM menciones m JOIN lugares l ON l.id = m.lugar_id WHERE ${where} AND l.estado='confirmado' AND l.tipo IN ('direccion','referencia') GROUP BY l.id ORDER BY total DESC LIMIT 500`, params)).rows;
    const fuera = (await query(`SELECT COALESCE(m.municipio,'Otro') AS municipio, COUNT(*)::int AS n FROM menciones m WHERE ${where} AND m.municipio IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`, params)).rows;
    const { rows: [sin] } = await query(`SELECT
        SUM(CASE WHEN m.zona IS NULL AND m.lat IS NULL AND m.municipio IS NULL THEN 1 ELSE 0 END)::int AS sin_ubicar,
        COUNT(*)::int AS total FROM menciones m WHERE ${where}`, params);
    const porConfirmar = (await query(`SELECT COUNT(*)::int AS n FROM lugares WHERE estado='por_confirmar'`)).rows[0].n;
    const publicaciones = (await query(`SELECT post_ref, red, fecha, texto, enlace, chapas, tipo_hecho, zona, colonia, lat, lng FROM publicaciones
      WHERE lat IS NOT NULL AND ${condFecha(leerDias(req), 'fecha')} ORDER BY fecha DESC LIMIT 300`)).rows;
    res.json({ zonas: [...zonas.values()].sort((a, b) => b.total - a.total), colonias, puntos, fueraCapital: fuera, sinUbicar: sin.sin_ubicar, total: sin.total, porConfirmar, publicaciones });
  }));

  // ── Catálogo de colonias por zona (se arma solo con lo que la gente menciona) ──
  app.get('/api/colonias', ...L, ruta(async (req, res) => {
    const { rows } = await query(`SELECT colonia, zona, COUNT(*)::int AS total,
        SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos, MAX(fecha) AS ultima
      FROM menciones WHERE ${SIN_RUIDO} AND ${condFecha(leerDias(req))} AND colonia IS NOT NULL AND municipio IS NULL GROUP BY 1,2`);
    const acum = new Map();
    for (const r of rows) {
      const z = zonaCanonica(r.zona) || 'Sin zona';
      const k = r.colonia.toLowerCase() + '|' + z;
      const a = acum.get(k) || { colonia: r.colonia, zona: z, total: 0, negativos: 0, ultima: null };
      a.total += r.total; a.negativos += r.negativos; if (!a.ultima || r.ultima > a.ultima) a.ultima = r.ultima; acum.set(k, a);
    }
    const porZona = {};
    for (const c of acum.values()) (porZona[c.zona] ||= []).push(c);
    for (const z of Object.keys(porZona)) porZona[z].sort((a, b) => b.negativos - a.negativos);
    res.json({ porZona, total: acum.size });
  }));

  // ── Ficha de una colonia: sus quejas ordenadas, tendencia, esquinas ──
  app.get('/api/colonia', ...L, ruta(async (req, res) => {
    const nombre = String(req.query.nombre || '').trim();
    if (!nombre) throw errorPublico('Falta el nombre de la colonia.');
    const params = [nombre];
    let where = `${SIN_RUIDO} AND lower(colonia) = lower($1) AND ${condFecha(leerDias(req))}`;
    if (req.query.zona) { const c = condZona(req.query.zona, params); if (c) where += ' AND ' + c; }
    const base = (await query(`SELECT sentimiento, dolor, senalado, emocion, intensidad FROM menciones WHERE ${where}`, params)).rows;
    const cats = new Map(); const culp = new Map(); let pos = 0, neg = 0, neu = 0;
    for (const r of base) {
      if (r.sentimiento === 'positivo') pos++; else if (r.sentimiento === 'negativo') neg++; else neu++;
      const c = categoriaDe(r.dolor) || (r.dolor ? 'Otros' : null);
      if (c && r.sentimiento === 'negativo') cats.set(c, (cats.get(c) || 0) + 1);
      if (r.senalado && r.sentimiento === 'negativo') { const k = normalizarCulpable(r.senalado); culp.set(k, (culp.get(k) || 0) + 1); }
    }
    const ocultas = await entidadesOcultas(req.usuario);
    const tendencia = (await query(`SELECT to_char(date_trunc('week', fecha AT TIME ZONE 'America/Guatemala'),'YYYY-MM-DD') AS semana, COUNT(*)::int AS total,
        SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos FROM menciones WHERE ${where} AND fecha IS NOT NULL GROUP BY 1 ORDER BY 1`, params)).rows;
    const esquinas = (await query(`SELECT l.texto_original AS lugar, l.tipo, COUNT(*)::int AS n FROM lugares l
      JOIN (SELECT lugar_id FROM menciones WHERE ${where}) m ON l.id = m.lugar_id
      WHERE l.tipo IN ('direccion','referencia') GROUP BY 1,2 ORDER BY 3 DESC LIMIT 10`, params)).rows;
    const comentarios = (await query(`SELECT id, fecha, red, autor, texto, sentimiento, dolor, direccion, permalink FROM menciones WHERE ${where} ORDER BY fecha DESC NULLS LAST LIMIT 40`, params)).rows;
    res.json({
      colonia: nombre, total: base.length, sentimiento: { positivo: pct(pos, base.length), negativo: pct(neg, base.length), neutro: pct(neu, base.length), negativos: neg },
      quejas: [...cats.entries()].map(([dolor, n]) => ({ dolor, n })).sort((a, b) => b.n - a.n),
      culpables: filtrarPorTexto([...culp.entries()].map(([senalado, n]) => ({ senalado, n })).sort((a, b) => b.n - a.n), 'senalado', ocultas),
      tendencia, esquinas, comentarios: filtrarPorTexto(comentarios, 'texto', ocultas),
    });
  }));

  // ── Esquinas / lugares que más se repiten ──
  app.get('/api/esquinas', ...L, ruta(async (req, res) => {
    const { rows } = await query(`SELECT l.id, l.texto_original AS lugar, l.tipo, l.zona, l.colonia, l.lat, l.lng, l.estado,
        COUNT(*)::int AS total, SUM(CASE WHEN m.sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos,
        array_agg(m.dolor) FILTER (WHERE m.dolor IS NOT NULL) AS dolores, MAX(m.fecha) AS ultima
      FROM menciones m JOIN lugares l ON l.id = m.lugar_id
      WHERE COALESCE(m.es_ruido,false)=false AND ${condFecha(leerDias(req), 'm.fecha')} AND l.tipo IN ('direccion','referencia') AND l.estado <> 'fuera_capital' AND l.estado <> 'descartado'
      GROUP BY l.id ORDER BY negativos DESC, total DESC LIMIT 25`);
    res.json(rows.map(r => ({ ...r, dolores: undefined, topDolores: topCategoria(r.dolores || []) })));
  }));

  // ── Lugares por confirmar (solo administrador) ──
  app.get('/api/lugares', ...A, ruta(async (req, res) => {
    const estado = req.query.estado || 'por_confirmar';
    const { rows } = await query(`SELECT * FROM lugares WHERE estado=$1 ORDER BY menciones DESC LIMIT 200`, [estado]);
    const conteo = (await query(`SELECT estado, COUNT(*)::int AS n FROM lugares GROUP BY 1`)).rows;
    res.json({ lugares: rows, conteo, busquedasGoogleMes: await usoGoogleMes() });
  }));
  app.patch('/api/lugares/:id', ...A, ruta(async (req, res) => {
    await confirmarLugar(parseInt(req.params.id), req.body || {}, req.usuario.usuario);
    await auditar('[LUGAR]', `${req.usuario.usuario} confirmó/editó el lugar ${req.params.id}`, req.usuario.usuario);
    invalidarCache();
    res.json({ ok: true });
  }));
  app.post('/api/lugares/ubicar', ...A, ruta(async (req, res) => {
    const r = await geocodificarPendientes(200);
    invalidarCache();
    res.json(r);
  }));

  // ── Denuncias con seguimiento (los jefes marcan las de su zona) ──
  app.get('/api/denuncias', ...L, ruta(async (req, res) => {
    const params = [];
    const conds = [condFecha(leerDias(req), 'm.fecha')];
    if (req.query.zona) conds.push(condZona(req.query.zona, params, 'd.zona'));
    if (req.query.estado) { params.push(req.query.estado); conds.push(`d.estado = $${params.length}`); }
    else conds.push(`d.estado <> 'descartada'`);   // las descartadas solo se ven si se piden
    if (req.query.colonia) { params.push(req.query.colonia); conds.push(`lower(m.colonia) = lower($${params.length})`); }
    if (req.query.mias === '1') { params.push(req.usuario.id); conds.push(`d.asignada_a = $${params.length}`); }
    const where = unir(...conds);
    const pagina = Math.max(1, parseInt(req.query.pagina) || 1), limite = Math.min(parseInt(req.query.limite) || 50, 200);
    const total = (await query(`SELECT COUNT(*)::int AS n FROM denuncia_estado d JOIN menciones m ON m.id=d.mencion_id WHERE ${where}`, params)).rows[0].n;
    const { rows } = await query(`SELECT d.mencion_id AS id, d.estado, d.zona, d.nota, d.atendida_en, d.atendida_por, u.nombre AS asignada_a_nombre, d.asignada_a,
        m.fecha, m.red, m.autor, m.texto, m.permalink, m.dolor, m.senalado, m.colonia, m.direccion, m.lugar_texto, m.lat, m.lng, m.intensidad
      FROM denuncia_estado d JOIN menciones m ON m.id=d.mencion_id LEFT JOIN usuarios u ON u.id=d.asignada_a
      WHERE ${where} ORDER BY (d.estado='pendiente') DESC, m.fecha DESC NULLS LAST LIMIT ${limite} OFFSET ${(pagina - 1) * limite}`, params);
    const misZonas = (req.usuario.zonas_asignadas || []).map(z => z.toLowerCase());
    const datos = rows.map(r => ({ ...r, puedoMarcar: esAdmin(req.usuario) || (req.usuario.rol === 'jefe_zona' && misZonas.includes(String(r.zona || '').toLowerCase())) }));
    res.json({ datos: filtrarPorTexto(datos, 'texto', await entidadesOcultas(req.usuario)), total, pagina, paginas: Math.max(1, Math.ceil(total / limite)) });
  }));
  app.patch('/api/denuncias/:id', ...L, ruta(async (req, res) => {
    const { rows } = await query(`SELECT * FROM denuncia_estado WHERE mencion_id=$1`, [req.params.id]);
    const d = rows[0]; if (!d) throw errorPublico('Denuncia no encontrada.', 404);
    const misZonas = (req.usuario.zonas_asignadas || []).map(z => z.toLowerCase());
    const puede = esAdmin(req.usuario) || (req.usuario.rol === 'jefe_zona' && misZonas.includes(String(d.zona || '').toLowerCase()));
    if (!puede) throw errorPublico('Solo puedes marcar denuncias de tu zona.', 403);
    const estado = req.body.estado;
    if (!['pendiente', 'atendida', 'descartada'].includes(estado)) throw errorPublico('Estado inválido.');
    if (estado === 'descartada' && !esAdmin(req.usuario)) throw errorPublico('Solo un administrador puede descartar una denuncia.', 403);
    await query(`UPDATE denuncia_estado SET estado=$1, nota=COALESCE($2, nota), atendida_en=CASE WHEN $1='atendida' THEN now() ELSE NULL END,
      atendida_por=CASE WHEN $1='atendida' THEN $3 ELSE NULL END, actualizado_en=now() WHERE mencion_id=$4`,
      [estado, req.body.nota ? String(req.body.nota).slice(0, 500) : null, req.usuario.nombre, req.params.id]);
    await auditar('[DENUNCIA]', `${req.usuario.usuario} marcó la denuncia ${req.params.id} como ${estado}`, req.usuario.usuario);
    invalidarCache();
    res.json({ ok: true });
  }));
  app.get('/api/denuncias/tiempos', ...L, ruta(async (req, res) => {
    const { rows } = await query(`SELECT COALESCE(d.zona,'Sin zona') AS zona, COUNT(*)::int AS total,
        SUM(CASE WHEN d.estado='atendida' THEN 1 ELSE 0 END)::int AS atendidas,
        SUM(CASE WHEN d.estado='pendiente' THEN 1 ELSE 0 END)::int AS pendientes,
        ROUND(AVG(EXTRACT(EPOCH FROM (d.atendida_en - m.fecha))/3600) FILTER (WHERE d.estado='atendida' AND m.fecha IS NOT NULL)::numeric, 1)::float AS horas_promedio,
        MAX(u.nombre) AS jefe
      FROM denuncia_estado d JOIN menciones m ON m.id=d.mencion_id LEFT JOIN usuarios u ON u.id=d.asignada_a
      WHERE ${condFecha(leerDias(req), 'm.fecha')} GROUP BY 1 ORDER BY pendientes DESC`);
    res.json(rows);
  }));

  // ── Bitácora de hechos (operativos, declaraciones, cierres…) ──
  app.get('/api/bitacora', ...L, ruta(async (req, res) => {
    const { rows } = await query(`SELECT * FROM bitacora WHERE ${condFecha(leerDias(req), 'fecha')} ORDER BY fecha DESC LIMIT 300`);
    res.json(rows);
  }));
  app.post('/api/bitacora', ...A, ruta(async (req, res) => {
    const { fecha, tipo, titulo, descripcion, zona, colonia, lugar_texto } = req.body || {};
    if (!titulo || !fecha) throw errorPublico('Faltan fecha y título.');
    const { rows } = await query(`INSERT INTO bitacora (fecha, tipo, titulo, descripcion, zona, colonia, lugar_texto, creado_por) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [fechaGT(fecha), tipo || 'operativo', titulo.trim(), descripcion || null, zonaCanonica(zona), colonia || null, lugar_texto || null, req.usuario.usuario]);
    await auditar('[BITACORA]', `${req.usuario.usuario} registró: ${titulo}`, req.usuario.usuario);
    invalidarCache();
    res.status(201).json(rows[0]);
  }));
  app.patch('/api/bitacora/:id', ...A, ruta(async (req, res) => {
    const { rows } = await query(`SELECT * FROM bitacora WHERE id=$1`, [req.params.id]);
    const b = rows[0]; if (!b) throw errorPublico('No encontrado.', 404);
    const x = req.body || {};
    const upd = await query(`UPDATE bitacora SET fecha=$1, tipo=$2, titulo=$3, descripcion=$4, zona=$5, colonia=$6, lugar_texto=$7 WHERE id=$8 RETURNING *`,
      [x.fecha ? fechaGT(x.fecha) : b.fecha, x.tipo ?? b.tipo, x.titulo ?? b.titulo, x.descripcion ?? b.descripcion, x.zona !== undefined ? zonaCanonica(x.zona) : b.zona, x.colonia ?? b.colonia, x.lugar_texto ?? b.lugar_texto, b.id]);
    invalidarCache();
    res.json(upd.rows[0]);
  }));
  app.delete('/api/bitacora/:id', ...A, ruta(async (req, res) => {
    await query(`DELETE FROM bitacora WHERE id=$1`, [req.params.id]);
    invalidarCache();
    res.json({ ok: true });
  }));
  // ¿Funcionó? Compara la zona N días antes y N días después del hecho
  app.get('/api/bitacora/:id/efecto', ...L, ruta(async (req, res) => {
    const { rows } = await query(`SELECT * FROM bitacora WHERE id=$1`, [req.params.id]);
    const b = rows[0]; if (!b) throw errorPublico('No encontrado.', 404);
    const n = Math.min(parseInt(req.query.dias) || 7, 60);
    const params = [b.fecha, n];
    let zonaCond = 'TRUE';
    if (b.zona) { const c = condZona(b.zona, params); if (c) zonaCond = c; }
    const medir = async (antes) => (await query(`SELECT COUNT(*)::int AS total,
        SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos,
        SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos
      FROM menciones WHERE ${SIN_RUIDO} AND ${zonaCond} AND ${antes
        ? `fecha >= $1::timestamptz - ($2 || ' days')::interval AND fecha < $1::timestamptz`
        : `fecha >= $1::timestamptz AND fecha < $1::timestamptz + ($2 || ' days')::interval`}`, params)).rows[0];
    const antes = await medir(true), despues = await medir(false);
    const pn = (x) => pct(x.negativos, x.total);
    const termino = new Date(b.fecha).getTime() + n * 86400000 < Date.now();
    res.json({ hecho: b, dias: n, zona: b.zona || 'Toda la ciudad', antes: { ...antes, pctNegativo: pn(antes) }, despues: { ...despues, pctNegativo: pn(despues) },
      cambioNegativo: pn(despues) - pn(antes), periodoCompleto: termino,
      lectura: (antes.total < 5 || despues.total < 5) ? 'Pocos comentarios en la zona para sacar una conclusión.'
        : pn(despues) < pn(antes) - 5 ? 'Después del hecho bajó la proporción de quejas en la zona.'
        : pn(despues) > pn(antes) + 5 ? 'Después del hecho subió la proporción de quejas en la zona.' : 'Sin cambio notable en la proporción de quejas.' });
  }));

  // ── Chapas: en qué zonas trabaja cada agente y cómo reacciona la gente ──
  app.get('/api/chapas', ...L, ruta(async (req, res) => {
    const f = condFecha(leerDias(req), 'p.fecha');
    const { rows } = await query(`SELECT c AS numero, COUNT(DISTINCT p.id)::int AS hechos, array_agg(DISTINCT p.zona) FILTER (WHERE p.zona IS NOT NULL) AS zonas,
        MAX(p.fecha) AS ultimo, array_agg(p.tipo_hecho) AS tipos
      FROM publicaciones p, unnest(p.chapas) c WHERE ${f} GROUP BY c ORDER BY hechos DESC`);
    const sent = (await query(`SELECT c AS numero, COUNT(m.id)::int AS comentarios,
        SUM(CASE WHEN m.sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos,
        SUM(CASE WHEN m.sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
        SUM(CASE WHEN m.sobre_agente AND m.sentimiento='negativo' THEN 1 ELSE 0 END)::int AS agente_negativos,
        SUM(CASE WHEN m.sobre_agente AND m.sentimiento='positivo' THEN 1 ELSE 0 END)::int AS agente_positivos
      FROM publicaciones p CROSS JOIN LATERAL unnest(p.chapas) AS c JOIN menciones m ON m.post_ref = p.post_ref AND COALESCE(m.es_ruido,false)=false
      WHERE ${f} GROUP BY c`)).rows;
    const porNum = new Map(sent.map(s => [s.numero, s]));
    res.json(rows.map(r => {
      const s = porNum.get(r.numero) || { comentarios: 0, negativos: 0, positivos: 0, agente_negativos: 0, agente_positivos: 0 };
      const tipos = {}; for (const t of r.tipos || []) if (t) tipos[t] = (tipos[t] || 0) + 1;
      return { numero: r.numero, porConfirmar: r.hechos < 2, hechos: r.hechos, zonas: r.zonas || [], ultimo: r.ultimo, tipos,
        comentarios: s.comentarios, suficiente: s.comentarios >= MIN_SENTIMIENTO_CHAPA,
        pctNegativo: s.comentarios >= MIN_SENTIMIENTO_CHAPA ? pct(s.negativos, s.comentarios) : null,
        pctPositivo: s.comentarios >= MIN_SENTIMIENTO_CHAPA ? pct(s.positivos, s.comentarios) : null,
        sobreAgente: { negativos: s.agente_negativos, positivos: s.agente_positivos } };
    }));
  }));
  app.get('/api/chapas/:numero', ...L, ruta(async (req, res) => {
    const num = String(parseInt(req.params.numero, 10));
    const f = condFecha(leerDias(req), 'p.fecha');
    const posts = (await query(`SELECT p.post_ref, p.red, p.fecha, p.fecha_hora, p.texto, p.enlace, p.tipo_hecho, p.zona, p.colonia, p.lugar_texto, p.lat, p.lng,
        p.likes, p.comentarios, p.compartidos FROM publicaciones p WHERE $1 = ANY(p.chapas) AND ${f} ORDER BY p.fecha DESC NULLS LAST`, [num])).rows;
    const refs = posts.map(p => p.post_ref).filter(Boolean);
    const coms = refs.length ? (await query(`SELECT id, post_ref, fecha, red, autor, texto, sentimiento, emocion, sobre_agente, resumen, permalink
      FROM menciones WHERE post_ref = ANY($1) AND COALESCE(es_ruido,false)=false ORDER BY fecha DESC NULLS LAST`, [refs])).rows : [];
    const zonas = {}, colonias = {}, tipos = {}, porSemana = {};
    for (const p of posts) {
      if (p.zona) zonas[p.zona] = (zonas[p.zona] || 0) + 1;
      if (p.colonia) colonias[p.colonia] = (colonias[p.colonia] || 0) + 1;
      if (p.tipo_hecho) tipos[p.tipo_hecho] = (tipos[p.tipo_hecho] || 0) + 1;
      const sem = p.fecha ? new Date(p.fecha).toISOString().slice(0, 10) : null;
      if (sem) porSemana[sem] = (porSemana[sem] || 0) + 1;
    }
    const n = coms.length, neg = coms.filter(c => c.sentimiento === 'negativo').length, pos = coms.filter(c => c.sentimiento === 'positivo').length;
    const ocultas = await entidadesOcultas(req.usuario);
    res.json({
      numero: num, porConfirmar: posts.length < 2, hechos: posts.length,
      zonas: Object.entries(zonas).map(([zona, n]) => ({ zona, n })).sort((a, b) => b.n - a.n),
      colonias: Object.entries(colonias).map(([colonia, n]) => ({ colonia, n })).sort((a, b) => b.n - a.n),
      tipos, actividad: Object.entries(porSemana).map(([dia, n]) => ({ dia, n })).sort((a, b) => a.dia.localeCompare(b.dia)),
      sentimiento: { comentarios: n, suficiente: n >= MIN_SENTIMIENTO_CHAPA, minimo: MIN_SENTIMIENTO_CHAPA,
        pctNegativo: n >= MIN_SENTIMIENTO_CHAPA ? pct(neg, n) : null, pctPositivo: n >= MIN_SENTIMIENTO_CHAPA ? pct(pos, n) : null,
        nota: 'Refleja la reacción al hecho publicado, no necesariamente la actuación del agente.' },
      sobreAgente: filtrarPorTexto(coms.filter(c => c.sobre_agente), 'texto', ocultas).slice(0, 40),
      publicaciones: posts.slice(0, 60),
    });
  }));

}
