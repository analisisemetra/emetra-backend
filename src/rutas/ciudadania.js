// ─── Ciudadanía: qué siente, a quién culpa, qué pide, cuándo y por qué ───
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo, requiereAdmin } from '../auth.js';
import { auditar, ruta, errorPublico, cacheGet, cacheSet, SIN_RUIDO, invalidarCache } from '../util.js';
import { leerDias, condFecha } from '../filtros.js';
import { ciudadania, emergentes, horario, lineaTiempo, filtroComentarios, ORDEN_DIRIGIDOS, NOMBRE_DIRIGIDO, ETIQUETAS } from '../analitica.js';
import { entidadesOcultas, filtrarPorTexto } from '../visibilidad.js';
import { llamarIA, extraerJSON, hayIA } from '../ia.js';

const L = [requiereLogin, requiereAcuerdo];

function norm(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''); }

async function conteoNarrativas(narr, semanas = 8) {
  const { rows } = await query(`SELECT to_char(date_trunc('week', fecha AT TIME ZONE 'America/Guatemala'),'YYYY-MM-DD') AS semana, texto, resumen
    FROM menciones WHERE ${SIN_RUIDO} AND sentimiento='negativo' AND fecha >= now() - interval '${semanas * 7} days'`);
  const listaSemanas = [...new Set(rows.map(r => r.semana))].sort();
  return narr.map(n => {
    const claves = (n.palabras_clave || []).map(norm).filter(k => k.length >= 3);
    const porSemana = Object.fromEntries(listaSemanas.map(s => [s, 0]));
    let total = 0;
    for (const r of rows) {
      const t = norm(r.texto + ' ' + (r.resumen || ''));
      const hits = claves.filter(k => t.includes(k)).length;
      if (hits >= (claves.length >= 4 ? 2 : 1)) { porSemana[r.semana]++; total++; }
    }
    const serie = listaSemanas.map(s => ({ semana: s, n: porSemana[s] }));
    const ult = serie.at(-1)?.n || 0, prev = serie.at(-2)?.n || 0;
    return { ...n, total, serie, tendencia: ult > prev * 1.3 && ult >= 3 ? 'sube' : ult < prev * 0.7 ? 'baja' : 'estable' };
  });
}

export default function (app) {
  app.get('/api/ciudadania', ...L, ruta(async (req, res) => {
    const dias = leerDias(req);
    const ocultas = await entidadesOcultas(req.usuario);
    const clave = `ciudadania:${dias}:${ocultas.map(o => o.id).join(',')}`;
    let d = cacheGet(clave);
    if (!d) { d = await ciudadania(dias, ocultas); cacheSet(clave, d); }
    res.json(d);
  }));

  app.get('/api/emergentes', ...L, ruta(async (req, res) => {
    const dias = leerDias(req) || 7;
    const c = cacheGet('emergentes:' + dias) || await emergentes(dias);
    cacheSet('emergentes:' + dias, c);
    res.json(c);
  }));

  app.get('/api/horario', ...L, ruta(async (req, res) => res.json(await horario(leerDias(req)))));

  app.get('/api/linea-tiempo', ...L, ruta(async (req, res) => {
    const ocultas = await entidadesOcultas(req.usuario);
    const lt = await lineaTiempo(leerDias(req) || 30, ocultas.map(o => o.id));
    lt.eventos = filtrarPorTexto(lt.eventos, 'titulo', ocultas);
    res.json(lt);
  }));

  // ── Narrativas: historias que se repiten en las quejas (las agrupa la IA) ──
  app.get('/api/narrativas', ...L, ruta(async (req, res) => {
    const { rows } = await query(`SELECT * FROM narrativas ORDER BY generado_en DESC LIMIT 1`);
    if (!rows[0]) return res.json(null);
    const ocultas = await entidadesOcultas(req.usuario);
    const lista = filtrarPorTexto(await conteoNarrativas(rows[0].contenido.narrativas || []), 'descripcion', ocultas);
    res.json({ generado_en: rows[0].generado_en, dias: rows[0].dias, narrativas: lista });
  }));
  app.post('/api/narrativas', ...L, requiereAdmin, ruta(async (req, res) => {
    if (!(await hayIA('redactar'))) throw errorPublico('No hay IA configurada para redactar.');
    const dias = parseInt(req.body?.dias) || 30;
    const { rows } = await query(`SELECT COALESCE(resumen, left(texto, 160)) AS t FROM menciones
      WHERE ${SIN_RUIDO} AND sentimiento='negativo' AND ${condFecha(dias)} ORDER BY random() LIMIT 400`);
    if (rows.length < 20) throw errorPublico('Hay muy pocas quejas en el periodo para encontrar narrativas (mínimo 20).');
    const prompt = `Estas son quejas ciudadanas sobre el tránsito en Ciudad de Guatemala (EMETRA/PMT), resumidas:
${rows.map((r, i) => `${i + 1}. ${String(r.t).replace(/\s+/g, ' ')}`).join('\n')}

Agrúpalas en 4 a 8 NARRATIVAS: historias o ideas que la gente repite (ej. "solo multan para recaudar", "doble moral con vehículos oficiales"). Solo describe, no recomiendes. Responde SOLO con JSON:
{"narrativas":[{"nombre":"máximo 6 palabras","descripcion":"una frase","palabras_clave":["5 a 8 palabras o frases cortas que la identifiquen, en minúsculas y sin tildes"],"peso":"porcentaje aproximado de las quejas, número"}]}`;
    const r = extraerJSON(await llamarIA({ tarea: 'redactar', prompt, maxTokens: 1500 }));
    await query(`INSERT INTO narrativas (contenido, dias) VALUES ($1,$2)`, [JSON.stringify(r), dias]);
    await auditar('[NARRATIVAS]', `${req.usuario.usuario} generó narrativas (${dias} días)`, req.usuario.usuario);
    res.json({ ok: true, narrativas: await conteoNarrativas(r.narrativas || []) });
  }));

  // ── Buscador de comentarios (paginado) ──
  app.get('/api/buscar', ...L, ruta(async (req, res) => {
    const params = [];
    const where = filtroComentarios(req.query, params);
    const pagina = Math.max(1, parseInt(req.query.pagina) || 1);
    const limite = Math.min(parseInt(req.query.limite) || 50, 200);
    const orden = req.query.orden === 'intensidad' ? 'intensidad DESC NULLS LAST, fecha DESC NULLS LAST' : 'fecha DESC NULLS LAST, id DESC';
    const total = (await query(`SELECT COUNT(*)::int AS n FROM menciones WHERE ${where}`, params)).rows[0].n;
    const { rows } = await query(`SELECT id, red, fecha, autor, username, texto, permalink, post_ref, sentimiento, confianza, emocion, tema_ia AS tema,
        intensidad, resumen, dolor, senalado, es_peticion, peticion, sobre_agente, zona, colonia, direccion, municipio, oculto, plataforma_id IS NOT NULL AND origen='meta' AS se_puede_ocultar,
        dirigido, etiquetas
      FROM menciones WHERE ${where} ORDER BY ${orden} LIMIT ${limite} OFFSET ${(pagina - 1) * limite}`, params);
    const ocultas = await entidadesOcultas(req.usuario);
    res.json({ datos: filtrarPorTexto(rows, 'texto', ocultas), total, pagina, paginas: Math.max(1, Math.ceil(total / limite)) });
  }));
  app.get('/api/opciones-filtro', ...L, ruta(async (req, res) => {
    const redes = (await query(`SELECT DISTINCT red FROM menciones WHERE red IS NOT NULL ORDER BY 1`)).rows.map(r => r.red);
    const temas = (await query(`SELECT DISTINCT tema_ia FROM menciones WHERE tema_ia IS NOT NULL ORDER BY 1`)).rows.map(r => r.tema_ia);
    const emociones = (await query(`SELECT DISTINCT emocion FROM menciones WHERE emocion IS NOT NULL ORDER BY 1`)).rows.map(r => r.emocion);
    const colonias = (await query(`SELECT colonia, COUNT(*)::int AS n FROM menciones WHERE colonia IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 300`)).rows.map(r => r.colonia);
    res.json({ redes, temas, emociones, colonias,
      dirigidos: ORDEN_DIRIGIDOS.map(k => ({ clave: k, nombre: NOMBRE_DIRIGIDO[k] })),
      etiquetas: Object.entries(ETIQUETAS).map(([clave, nombre]) => ({ clave, nombre })) });
  }));

  // ── Calidad de la IA: revisión semanal de 20 comentarios al azar ──
  app.get('/api/calidad-ia', ...L, ruta(async (req, res) => {
    const { rows: [r] } = await query(`SELECT COUNT(*)::int AS revisados,
        SUM(CASE WHEN sentimiento_ia = sentimiento_humano THEN 1 ELSE 0 END)::int AS aciertos
      FROM revision_ia WHERE revisado_en >= now() - interval '90 days'`);
    const semana = (await query(`SELECT COUNT(*)::int AS n FROM revision_ia WHERE revisado_en >= date_trunc('week', now())`)).rows[0].n;
    const errores = (await query(`SELECT sentimiento_ia, sentimiento_humano, COUNT(*)::int AS n FROM revision_ia
      WHERE sentimiento_ia <> sentimiento_humano AND revisado_en >= now() - interval '90 days' GROUP BY 1,2 ORDER BY 3 DESC`)).rows;
    res.json({ revisados: r.revisados, aciertos: r.aciertos || 0, acierto: r.revisados ? Math.round((r.aciertos || 0) / r.revisados * 100) : null, revisadosEstaSemana: semana, metaSemanal: 20, errores });
  }));
  // Muestra para revisar: cada comentario viene con su publicación, para decidir con el contexto
  app.get('/api/calidad-ia/muestra', ...L, requiereAdmin, ruta(async (req, res) => {
    const { rows } = await query(`SELECT m.id, m.texto, m.red, m.sentimiento, m.emocion, m.tema_ia AS tema, m.resumen, m.dirigido, m.etiquetas,
        m.permalink, p.texto AS post_texto, p.enlace AS post_enlace, p.fecha AS post_fecha
      FROM menciones m LEFT JOIN publicaciones p ON p.post_ref = m.post_ref
      WHERE ${SIN_RUIDO.replace(/\b(es_ruido|de_la_pagina)\b/g, 'm.$1')} AND m.clasificado_por='ia' AND m.revisado=false
        AND NOT EXISTS (SELECT 1 FROM revision_ia r WHERE r.mencion_id=m.id)
      ORDER BY random() LIMIT 20`);
    res.json(rows);
  }));
  // Guarda (o corrige) la revisión de un comentario. Se puede cambiar cuantas veces haga falta:
  // siempre se conserva lo que dijo la IA la primera vez, para medir su acierto.
  app.post('/api/calidad-ia/revisar', ...L, requiereAdmin, ruta(async (req, res) => {
    const { id, sentimiento, dirigido } = req.body || {};
    if (sentimiento != null && !['positivo', 'negativo', 'neutro'].includes(sentimiento)) throw errorPublico('Sentimiento inválido.');
    if (dirigido != null && !ORDEN_DIRIGIDOS.includes(dirigido)) throw errorPublico('Valor inválido para «a quién va dirigido».');
    if (sentimiento == null && dirigido == null) throw errorPublico('No hay nada que guardar.');
    const { rows: [m] } = await query(`SELECT id, texto, sentimiento, dirigido FROM menciones WHERE id=$1`, [id]);
    if (!m) throw errorPublico('Comentario no encontrado.', 404);
    const { rows: [prev] } = await query(`SELECT id, sentimiento_ia, sentimiento_humano, dirigido_ia, dirigido_humano FROM revision_ia WHERE mencion_id=$1 ORDER BY id LIMIT 1`, [id]);
    const sentIA = prev ? prev.sentimiento_ia : m.sentimiento;
    const dirIA = prev ? (prev.dirigido_ia ?? (prev.dirigido_humano == null ? m.dirigido : null)) : m.dirigido;
    const sentHum = sentimiento ?? prev?.sentimiento_humano ?? m.sentimiento;
    const dirHum = dirigido ?? prev?.dirigido_humano ?? null;
    if (prev) {
      await query(`UPDATE revision_ia SET sentimiento_humano=$1, dirigido_ia=$2, dirigido_humano=$3, revisado_por=$4, actualizado_en=now() WHERE id=$5`,
        [sentHum, dirIA, dirHum, req.usuario.usuario, prev.id]);
    } else {
      await query(`INSERT INTO revision_ia (mencion_id, sentimiento_ia, sentimiento_humano, dirigido_ia, dirigido_humano, texto, revisado_por) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, sentIA, sentHum, dirIA, dirHum, m.texto, req.usuario.usuario]);
    }
    if (sentimiento != null) await query(`UPDATE menciones SET sentimiento=$1, confianza=1, revisado=true WHERE id=$2`, [sentimiento, id]);
    if (dirigido != null) await query(`UPDATE menciones SET dirigido=$1, dirigido_revisado=true WHERE id=$2`, [dirigido, id]);
    invalidarCache();
    res.json({ ok: true, coincidio: sentIA === sentHum, coincidioDirigido: dirHum == null ? null : dirIA === dirHum });
  }));
}
