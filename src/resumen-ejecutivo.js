// ─── Resumen ejecutivo con IA ───
// Junta el estado de la conversación y le pide a la IA (la elegida para
// "redactar") un resumen para leer en 1 minuto. Solo describe lo que pasa:
// NO da recomendaciones; eso lo decide la gerencia con los datos.
import { query } from './db.js';
import { llamarIA, extraerJSON, hayIA } from './ia.js';
import { condFecha } from './filtros.js';
import { SIN_RUIDO } from './util.js';

export async function hayApiKey() { return hayIA('redactar'); }

async function recopilarContexto(dias) {
  const f = condFecha(dias, 'fecha');
  const base = `${SIN_RUIDO} AND ${f}`;
  const ctx = { dias };
  const sent = await query(`SELECT sentimiento, COUNT(*)::int AS n FROM menciones WHERE ${base} GROUP BY sentimiento`);
  ctx.sentimiento = { positivo: 0, negativo: 0, neutro: 0 };
  sent.rows.forEach(r => { if (r.sentimiento) ctx.sentimiento[r.sentimiento] = r.n; });
  ctx.total = ctx.sentimiento.positivo + ctx.sentimiento.negativo + ctx.sentimiento.neutro;
  ctx.dolores = (await query(`SELECT dolor, COUNT(*)::int AS n FROM menciones WHERE ${base} AND dolor IS NOT NULL AND dolor <> '' GROUP BY dolor ORDER BY n DESC LIMIT 15`)).rows;
  ctx.emociones = (await query(`SELECT emocion, COUNT(*)::int AS n FROM menciones WHERE ${base} AND emocion IS NOT NULL GROUP BY emocion ORDER BY n DESC LIMIT 8`)).rows;
  ctx.zonas = (await query(`SELECT zona, COUNT(*)::int AS total, SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos
    FROM menciones WHERE ${base} AND zona IS NOT NULL AND zona <> '' GROUP BY zona ORDER BY negativos DESC LIMIT 8`)).rows;
  ctx.culpables = (await query(`SELECT senalado, COUNT(*)::int AS n FROM menciones WHERE ${base} AND sentimiento='negativo' AND senalado IS NOT NULL GROUP BY senalado ORDER BY n DESC LIMIT 8`)).rows;
  ctx.peticiones = (await query(`SELECT peticion, zona FROM menciones WHERE ${base} AND es_peticion=true AND peticion IS NOT NULL ORDER BY fecha DESC NULLS LAST LIMIT 10`)).rows;
  ctx.intensos = (await query(`SELECT resumen, sentimiento, emocion FROM menciones WHERE ${base} AND resumen IS NOT NULL AND intensidad >= 4 ORDER BY intensidad DESC, id DESC LIMIT 12`)).rows;
  ctx.medios = (await query(`SELECT titulo, medio, sentimiento_medio FROM menciones_alertas WHERE ${condFecha(dias, 'publicado')} ORDER BY publicado DESC NULLS LAST LIMIT 12`)).rows;
  return ctx;
}

function construirPrompt(ctx) {
  const p = (n) => ctx.total ? Math.round(n / ctx.total * 100) : 0;
  const L = [];
  L.push(`Periodo: ${ctx.dias ? `últimos ${ctx.dias} días` : 'todo el histórico'}`);
  L.push(`Comentarios analizados: ${ctx.total}`);
  L.push(`Sentimiento: ${p(ctx.sentimiento.positivo)}% positivo, ${p(ctx.sentimiento.negativo)}% negativo, ${p(ctx.sentimiento.neutro)}% neutro`);
  if (ctx.emociones.length) L.push(`Emociones: ${ctx.emociones.map(e => `${e.emocion} (${e.n})`).join(', ')}`);
  if (ctx.dolores.length) L.push(`Reclamos: ${ctx.dolores.map(d => `${d.dolor} (${d.n})`).join('; ')}`);
  if (ctx.culpables.length) L.push(`A quién culpan: ${ctx.culpables.map(c => `${c.senalado} (${c.n})`).join('; ')}`);
  if (ctx.zonas.length) L.push(`Zonas con más quejas: ${ctx.zonas.map(z => `${z.zona}: ${z.negativos} de ${z.total}`).join('; ')}`);
  if (ctx.peticiones.length) L.push(`Lo que piden: ${ctx.peticiones.map(x => `${x.peticion}${x.zona ? ' (' + x.zona + ')' : ''}`).join('; ')}`);
  if (ctx.intensos.length) L.push(`Comentarios más intensos: ${ctx.intensos.map(i => `${i.resumen} (${i.sentimiento})`).join('; ')}`);
  if (ctx.medios.length) L.push(`Noticias: ${ctx.medios.map(a => `${a.titulo} [${a.medio || ''}, ${a.sentimiento_medio || 'sin clasificar'}]`).join('; ')}`);
  return `Eres el analista de inteligencia de opinión pública de la Gerencia de EMETRA (tránsito de Ciudad de Guatemala). Con los datos de abajo redacta un RESUMEN EJECUTIVO para leer en 1 minuto.

DATOS:
${L.join('\n')}

Español, tono profesional y directo. Solo ANÁLISIS de lo que pasa: NO sugieras acciones ni des recomendaciones. Usa los números y zonas reales. Responde SOLO con este JSON:
{"titular":"máximo 15 palabras","panorama":"2-3 frases","preocupaciones":["3 a 5 focos rojos con su dato"],"positivo":["1 a 3 cosas que funcionan"],"nivel_riesgo":"bajo"|"medio"|"alto"}`;
}

export async function generarResumenEjecutivo(dias = 7) {
  const ctx = await recopilarContexto(dias);
  if (ctx.total === 0) return { vacio: true, mensaje: 'No hay comentarios en este periodo para generar un resumen.' };
  const resumen = extraerJSON(await llamarIA({ tarea: 'redactar', prompt: construirPrompt(ctx), maxTokens: 1500 }));
  resumen.generado_en = new Date().toISOString();
  resumen.total_comentarios = ctx.total;
  resumen.dias = dias;
  return resumen;
}
