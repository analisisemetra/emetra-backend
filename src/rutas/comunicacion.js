// ─── Comunicación: qué publicaciones generan apoyo o rechazo, ficha por publicación, proyectos ───
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo, requiereAdmin } from '../auth.js';
import { auditar, ruta, errorPublico, SIN_RUIDO, pct } from '../util.js';
import { leerDias, condFecha } from '../filtros.js';
import { llamarIA, extraerJSON, hayIA } from '../ia.js';
import { categoriaDe } from '../categorias-dolor.js';
import { entidadesOcultas, filtrarPorTexto } from '../visibilidad.js';
import { normalizarCulpable } from '../analitica.js';

const L = [requiereLogin, requiereAcuerdo];
const A = [...L, requiereAdmin];
const MIN_COMENTARIOS = 5;

export default function (app) {
  app.get('/api/comunicacion', ...L, ruta(async (req, res) => {
    const dias = leerDias(req);
    // Publicaciones con el sentimiento de SUS comentarios (no solo likes)
    const posts = (await query(`SELECT m.post_ref, COUNT(*)::int AS comentarios,
        SUM(CASE WHEN m.sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
        SUM(CASE WHEN m.sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos,
        MAX(m.red) AS red, MIN(m.fecha) AS primer_comentario, MAX(m.permalink) AS enlace_comentario,
        MAX(p.texto) AS texto, MAX(p.enlace) AS enlace, MAX(p.fecha) AS fecha, MAX(p.tipo_hecho) AS tipo_hecho,
        MAX(p.likes) AS likes, MAX(p.alcance) AS alcance, MAX(p.vistas) AS vistas, MAX(array_to_string(p.chapas, ',')) AS chapas
      FROM menciones m LEFT JOIN publicaciones p ON p.post_ref = m.post_ref
      WHERE COALESCE(m.es_ruido,false)=false AND m.post_ref IS NOT NULL AND ${condFecha(dias, 'm.fecha')}
      GROUP BY m.post_ref HAVING COUNT(*) >= ${MIN_COMENTARIOS}`)).rows.map(p => ({
        ...p, pctPositivo: pct(p.positivos, p.comentarios), pctNegativo: pct(p.negativos, p.comentarios),
        balance: pct(p.positivos, p.comentarios) - pct(p.negativos, p.comentarios), chapas: p.chapas ? p.chapas.split(',').filter(Boolean) : [],
        alcance: p.alcance ? Number(p.alcance) : null, vistas: p.vistas != null ? Number(p.vistas) : null, likes: p.likes ? Number(p.likes) : null }));
    const apoyo = [...posts].sort((a, b) => b.balance - a.balance || b.comentarios - a.comentarios).slice(0, 10);
    const rechazo = [...posts].sort((a, b) => a.balance - b.balance || b.comentarios - a.comentarios).slice(0, 10);
    // Por tipo de hecho publicado
    const porTipo = new Map();
    for (const p of posts) { const t = p.tipo_hecho || 'sin clasificar'; const a = porTipo.get(t) || { tipo: t, posts: 0, comentarios: 0, positivos: 0, negativos: 0 };
      a.posts++; a.comentarios += p.comentarios; a.positivos += p.positivos; a.negativos += p.negativos; porTipo.set(t, a); }
    // Sentimiento por red
    const porRed = (await query(`SELECT red, COUNT(*)::int AS total,
        SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
        SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos,
        SUM(CASE WHEN sentimiento='neutro' THEN 1 ELSE 0 END)::int AS neutros
      FROM menciones WHERE ${SIN_RUIDO} AND ${condFecha(dias)} AND red IS NOT NULL GROUP BY red ORDER BY total DESC`)).rows
      .map(r => ({ ...r, pctPositivo: pct(r.positivos, r.total), pctNegativo: pct(r.negativos, r.total), pctNeutro: pct(r.neutros, r.total) }));
    // Mejor hora (solo si las publicaciones traen hora: llegan así desde Meta)
    const horas = (await query(`SELECT EXTRACT(HOUR FROM fecha_hora AT TIME ZONE 'America/Guatemala')::int AS hora, COUNT(*)::int AS posts,
        ROUND(AVG(likes + comentarios + compartidos))::int AS interaccion_promedio, ROUND(AVG(NULLIF(alcance,0)))::int AS alcance_promedio
      FROM publicaciones WHERE fecha_hora IS NOT NULL AND ${condFecha(dias, 'fecha_hora')} GROUP BY 1 ORDER BY 1`)).rows;
    res.json({ apoyo, rechazo, totalPublicacionesConComentarios: posts.length, minimoComentarios: MIN_COMENTARIOS,
      porTipo: [...porTipo.values()].map(t => ({ ...t, pctPositivo: pct(t.positivos, t.comentarios), pctNegativo: pct(t.negativos, t.comentarios) })).sort((a, b) => b.posts - a.posts),
      porRed, mejorHora: { disponible: horas.length > 0, horas } });
  }));

  // ── Ficha por publicación: contexto + análisis de sus comentarios ──
  app.get('/api/posts/ficha', ...L, ruta(async (req, res) => {
    const ref = String(req.query.ref || '');
    if (!ref) throw errorPublico('Falta la publicación.');
    const post = (await query(`SELECT * FROM publicaciones WHERE post_ref=$1`, [ref])).rows[0] || null;
    const coms = (await query(`SELECT id, fecha, red, autor, texto, sentimiento, emocion, dolor, senalado, es_peticion, peticion, zona, colonia, intensidad, resumen, sobre_agente, permalink, oculto, origen, plataforma_id
      FROM menciones WHERE post_ref=$1 AND COALESCE(es_ruido,false)=false ORDER BY fecha NULLS LAST`, [ref])).rows;
    const ruido = (await query(`SELECT COUNT(*)::int AS n FROM menciones WHERE post_ref=$1 AND es_ruido=true AND NOT COALESCE(de_la_pagina,false)`, [ref])).rows[0].n;
    const respuestasPagina = (await query(`SELECT COUNT(*)::int AS n FROM menciones WHERE post_ref=$1 AND de_la_pagina=true`, [ref])).rows[0].n;
    if (!post && !coms.length) throw errorPublico('Publicación no encontrada.', 404);
    const cuenta = (campo, f = x => x) => { const m = new Map(); for (const c of coms) { const v = f(c[campo]); if (v) m.set(v, (m.get(v) || 0) + 1); } return [...m.entries()].map(([k, n]) => ({ k, n })).sort((a, b) => b.n - a.n); };
    const n = coms.length;
    const s = { positivo: coms.filter(c => c.sentimiento === 'positivo').length, negativo: coms.filter(c => c.sentimiento === 'negativo').length };
    s.neutro = n - s.positivo - s.negativo;
    const ocultas = await entidadesOcultas(req.usuario);
    res.json({
      ref, post, ruido, respuestasPagina,
      analisis: {
        comentarios: n, sentimiento: { ...s, pctPositivo: pct(s.positivo, n), pctNegativo: pct(s.negativo, n), pctNeutro: pct(s.neutro, n) },
        emociones: cuenta('emocion'), quejas: cuenta('dolor', d => categoriaDe(d) || d),
        culpables: filtrarPorTexto(cuenta('senalado', normalizarCulpable).map(x => ({ senalado: x.k, n: x.n })), 'senalado', ocultas),
        zonas: cuenta('zona'), colonias: cuenta('colonia'),
        peticiones: coms.filter(c => c.es_peticion && c.peticion).map(c => c.peticion),
        sobreAgente: coms.filter(c => c.sobre_agente).length,
      },
      resumenIA: post?.resumen_ia || null,
      comentarios: filtrarPorTexto(coms, 'texto', ocultas),
    });
  }));
  app.post('/api/posts/resumen', ...A, ruta(async (req, res) => {
    const ref = String(req.body?.ref || '');
    if (!(await hayIA('redactar'))) throw errorPublico('No hay IA configurada para redactar.');
    const post = (await query(`SELECT * FROM publicaciones WHERE post_ref=$1`, [ref])).rows[0];
    const coms = (await query(`SELECT texto, sentimiento FROM menciones WHERE post_ref=$1 AND COALESCE(es_ruido,false)=false ORDER BY likes DESC NULLS LAST, fecha LIMIT 150`, [ref])).rows;
    if (coms.length < 3) throw errorPublico('Esta publicación tiene muy pocos comentarios para resumir.');
    const prompt = `Publicación de la PMT/EMETRA (tránsito de Ciudad de Guatemala):
"${String(post?.texto || '(sin texto)').slice(0, 800)}"

Comentarios de la gente (${coms.length}):
${coms.map((c, i) => `${i + 1}. [${c.sentimiento}] ${String(c.texto).replace(/\s+/g, ' ').slice(0, 250)}`).join('\n')}

Resume QUÉ DICE LA GENTE en esta publicación. Solo describe, no recomiendes. Responde SOLO con JSON:
{"resumen":"2-3 frases","temas":["3 a 5 temas principales con su peso aproximado"],"tono":"una frase sobre el tono general"}`;
    const r = extraerJSON(await llamarIA({ tarea: 'redactar', prompt, maxTokens: 700 }));
    if (post) await query(`UPDATE publicaciones SET resumen_ia=$1, resumen_ia_en=now() WHERE post_ref=$2`, [JSON.stringify(r), ref]);
    await auditar('[POST]', `${req.usuario.usuario} generó el resumen de una publicación`, req.usuario.usuario);
    res.json(r);
  }));

  // ── ¿La página responde? Cuántos comentarios responde, qué tan rápido y si el ánimo mejora después ──
  app.get('/api/comunicacion/respuestas', ...L, ruta(async (req, res) => {
    const dias = leerDias(req);
    // Comentarios ciudadanos que llegaron por Meta (sin las respuestas de la propia página)
    const ciud = (a) => `${a}.origen='meta' AND NOT COALESCE(${a}.de_la_pagina,false) AND COALESCE(${a}.es_ruido,false)=false AND ${condFecha(dias, a + '.fecha')}`;
    const porRed = (await query(`
      WITH resp AS (SELECT parent_id, MIN(fecha) AS primera FROM menciones WHERE de_la_pagina=true AND parent_id IS NOT NULL GROUP BY parent_id)
      SELECT c.red, COUNT(*)::int AS hilos, COUNT(r.parent_id)::int AS respondidos,
        ROUND(AVG(EXTRACT(EPOCH FROM (r.primera - c.fecha))/3600) FILTER (WHERE r.parent_id IS NOT NULL)::numeric, 1)::float AS horas,
        COUNT(*) FILTER (WHERE c.sentimiento='negativo')::int AS negativos,
        COUNT(r.parent_id) FILTER (WHERE c.sentimiento='negativo')::int AS negativos_respondidos
      FROM menciones c LEFT JOIN resp r ON r.parent_id = c.plataforma_id
      WHERE ${ciud('c')} AND c.parent_id IS NULL
      GROUP BY c.red ORDER BY c.red`)).rows;
    const { rows: [an] } = await query(`
      WITH primera AS (SELECT post_ref, MIN(fecha) AS f FROM menciones WHERE de_la_pagina=true GROUP BY post_ref)
      SELECT COUNT(*) FILTER (WHERE m.fecha < p.f)::int AS antes, COUNT(*) FILTER (WHERE m.fecha < p.f AND m.sentimiento='negativo')::int AS neg_antes,
        COUNT(*) FILTER (WHERE m.fecha >= p.f)::int AS despues, COUNT(*) FILTER (WHERE m.fecha >= p.f AND m.sentimiento='negativo')::int AS neg_despues,
        COUNT(DISTINCT m.post_ref)::int AS publicaciones
      FROM menciones m JOIN primera p ON p.post_ref = m.post_ref WHERE ${ciud('m')}`);
    const t = porRed.reduce((a, r) => ({ hilos: a.hilos + r.hilos, respondidos: a.respondidos + r.respondidos, neg: a.neg + r.negativos, negResp: a.negResp + r.negativos_respondidos,
      horasPond: a.horasPond + (r.horas || 0) * r.respondidos }), { hilos: 0, respondidos: 0, neg: 0, negResp: 0, horasPond: 0 });
    const suficiente = an.antes >= 10 && an.despues >= 10;
    res.json({
      hilos: t.hilos, respondidos: t.respondidos, pctRespondidos: pct(t.respondidos, t.hilos), quejasRespondidas: pct(t.negResp, t.neg),
      horasPromedio: t.respondidos ? Math.round(t.horasPond / t.respondidos * 10) / 10 : null,
      animo: { publicaciones: an.publicaciones, suficiente, negativoAntes: pct(an.neg_antes, an.antes), negativoDespues: pct(an.neg_despues, an.despues), antes: an.antes, despues: an.despues },
      porRed: porRed.map(r => ({ ...r, pctRespondidos: pct(r.respondidos, r.hilos) })),
    });
  }));

  // ── ¿Cómo cambia el ánimo después de cada anuncio? 24 h antes vs 24 h y 72 h después ──
  app.get('/api/comunicacion/anuncios', ...L, ruta(async (req, res) => {
    const dias = leerDias(req);
    const nr = `COALESCE(m.es_ruido,false)=false`;
    const { rows } = await query(`SELECT p.post_ref, p.red, p.texto, p.enlace, p.fecha_hora, p.likes, p.tipo_hecho, x.*
      FROM publicaciones p CROSS JOIN LATERAL (
        SELECT COUNT(*) FILTER (WHERE m.fecha < p.fecha_hora)::int AS n_antes,
          COUNT(*) FILTER (WHERE m.fecha < p.fecha_hora AND m.sentimiento='negativo')::int AS neg_antes,
          COUNT(*) FILTER (WHERE m.fecha >= p.fecha_hora AND m.fecha < p.fecha_hora + interval '24 hours')::int AS n_24,
          COUNT(*) FILTER (WHERE m.fecha >= p.fecha_hora AND m.fecha < p.fecha_hora + interval '24 hours' AND m.sentimiento='negativo')::int AS neg_24,
          COUNT(*) FILTER (WHERE m.fecha >= p.fecha_hora + interval '24 hours')::int AS n_72,
          COUNT(*) FILTER (WHERE m.fecha >= p.fecha_hora + interval '24 hours' AND m.sentimiento='negativo')::int AS neg_72,
          COUNT(*) FILTER (WHERE m.post_ref = p.post_ref)::int AS propios,
          COUNT(*) FILTER (WHERE m.post_ref = p.post_ref AND m.sentimiento='negativo')::int AS propios_neg,
          COUNT(*) FILTER (WHERE m.post_ref = p.post_ref AND m.sentimiento='positivo')::int AS propios_pos
        FROM menciones m WHERE ${nr} AND m.fecha >= p.fecha_hora - interval '24 hours' AND m.fecha < p.fecha_hora + interval '72 hours') x
      WHERE p.fecha_hora IS NOT NULL AND ${condFecha(dias, 'p.fecha_hora')} ORDER BY p.fecha_hora DESC LIMIT 40`);
    const MIN = 8;
    const ocultas = await entidadesOcultas(req.usuario);
    res.json(filtrarPorTexto(rows.map(r => {
      const antes = r.n_antes >= MIN ? pct(r.neg_antes, r.n_antes) : null;
      const a24 = r.n_24 >= MIN ? pct(r.neg_24, r.n_24) : null;
      const a72 = r.n_72 >= MIN ? pct(r.neg_72, r.n_72) : null;
      return { post_ref: r.post_ref, red: r.red, texto: r.texto, enlace: r.enlace, fecha: r.fecha_hora, reacciones: Number(r.likes || 0), tipo_hecho: r.tipo_hecho,
        negativoAntes: antes, negativo24: a24, negativo72: a72, cambio24: antes != null && a24 != null ? a24 - antes : null, cambio72: antes != null && a72 != null ? a72 - antes : null,
        comentarios: r.propios, aFavor: pct(r.propios_pos, r.propios), enContra: pct(r.propios_neg, r.propios), terminado: Date.now() - new Date(r.fecha_hora).getTime() > 72 * 3600e3 };
    }), 'texto', ocultas));
  }));
}
