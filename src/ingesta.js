// ─── Entrada única de comentarios (Excel de TikTok/X o conexión con Meta) ───
// Todo comentario nuevo pasa por aquí:
//   1. Se descarta el ruido (etiquetas, emojis sueltos, risas, spam) sin gastar IA.
//   2. Se guarda con una clasificación básica inmediata (para que el tablero no espere).
//   3. La IA lo analiza a fondo; si se llegó al tope de gasto, queda pendiente.
//   4. Se registra su lugar (colonia/dirección) para ubicarlo en el mapa.
//   5. Si es una denuncia, se asigna al jefe de su zona.
// Nunca se analiza dos veces el mismo comentario.
import { query } from './db.js';
import { detectarRuido } from './ruido.js';
import { clasificarSentimiento, detectarZona, detectarDolor } from './sentimiento.js';
import { clasificarConIA, hayApiKey } from './clasificador-ia.js';
import { ErrorTope } from './ia.js';
import { registrarLugar, lugarDe, geocodificarPendientes } from './lugares.js';
import { zonaCanonica } from './zonas-coordenadas.js';
import { invalidarCache } from './util.js';
import { paginaPrincipal } from './paginas.js';
import { revisarPalabrasGraves } from './avisos.js';
import { cargarExclusiones, estaExcluido } from './privacidad.js';

// Versión del análisis de IA (2 = con postura hacia EMETRA, sarcasmo y defensores;
// 3 = con el contexto de la publicación, a quién va dirigido y etiquetas: sugerencia, denuncia, alerta, consulta)
export const VERSION_ANALISIS = 3;

// Comentarios que hablan del podcast «Tráfico sin censura» o que se escribieron en una publicación del podcast
const RE_PODCAST = `trafico\\s*sin\\s*censura`;

const COLS = ['carga_id','autor','profile_id','username','red','fecha','likes','texto','permalink','sentimiento','confianza','zona','dolor',
  'followers','bio','ubicacion','verificado','es_ruido','analizado','clasificado_por','post_ref','plataforma_id','origen','pagina_id','de_la_pagina','parent_id'];

// Guarda comentarios nuevos. Devuelve { insertados, duplicados, ruido }
export async function guardarMenciones(registros, { cargaId = null, red, origen = 'excel', paginaId = null, reservar = false }) {
  let insertados = 0, ruido = 0;
  const pagina = paginaId || (await paginaPrincipal())?.id || null;
  // Quien pidió que se borraran sus comentarios no se vuelve a guardar
  const excluidas = await cargarExclusiones();
  const totalRecibidos = registros.length;
  registros = registros.filter(r => !estaExcluido(r, red, excluidas));
  const filas = registros.map(r => {
    // Las respuestas de la propia página no son opinión ciudadana: se guardan aparte (para medir
    // cuánto y qué tan rápido responde la página) y no pasan por la IA ni cuentan en el análisis.
    const rd = r.deLaPagina ? { ruido: true, motivo: 'pagina' } : detectarRuido(r.texto);
    if (rd.ruido) ruido++;
    const b = clasificarSentimiento(r.texto);
    return [cargaId, r.autor || null, r.profileId || null, r.username || null, r.red || red, r.fecha || null, r.likes || 0,
      r.texto, r.permalink || null, rd.ruido ? 'neutro' : b.sentimiento, rd.ruido ? 1 : b.confianza,
      detectarZona(r.texto), rd.ruido ? null : detectarDolor(r.texto),
      r.followers ?? null, r.bio || null, r.ubicacion || null, r.verificado ?? null,
      rd.ruido, rd.ruido, r.deLaPagina ? 'pagina' : rd.ruido ? 'ruido:' + rd.motivo : reservar ? 'historial' : 'basico', r.postRef || null, r.plataformaId || null, origen, pagina,
      !!r.deLaPagina, r.parentId || null];
  });
  const LOTE = 100;
  const nuevos = [];
  for (let i = 0; i < filas.length; i += LOTE) {
    const lote = filas.slice(i, i + LOTE);
    const ph = lote.map((_, fi) => `(${COLS.map((__, ci) => `$${fi * COLS.length + ci + 1}`).join(',')})`).join(',');
    const r = await query(
      `INSERT INTO menciones (${COLS.join(',')}) VALUES ${ph}
       ON CONFLICT (red, plataforma_id) WHERE plataforma_id IS NOT NULL
         -- Los likes de un comentario siguen creciendo; y si la persona editó su comentario, se guarda
         -- el texto nuevo y se vuelve a analizar.
         DO UPDATE SET likes = GREATEST(menciones.likes, EXCLUDED.likes), texto = EXCLUDED.texto,
           analizado = CASE WHEN EXCLUDED.texto IS DISTINCT FROM menciones.texto AND NOT COALESCE(menciones.es_ruido, false) THEN false ELSE menciones.analizado END,
           clasificado_por = CASE WHEN EXCLUDED.texto IS DISTINCT FROM menciones.texto AND NOT COALESCE(menciones.es_ruido, false) THEN 'basico' ELSE menciones.clasificado_por END,
           intentos_ia = CASE WHEN EXCLUDED.texto IS DISTINCT FROM menciones.texto THEN 0 ELSE menciones.intentos_ia END
         WHERE EXCLUDED.likes > menciones.likes OR EXCLUDED.texto IS DISTINCT FROM menciones.texto
       RETURNING id, texto, red, autor, permalink, post_ref, pagina_id, fecha, de_la_pagina, (xmax = 0) AS es_nuevo`, lote.flat());
    const recien = r.rows.filter(x => x.es_nuevo);
    insertados += recien.length;
    nuevos.push(...recien.filter(x => !x.de_la_pagina));
  }
  invalidarCache();
  // Aviso inmediato si un comentario nuevo trae palabras graves (atropellado, video, mordida…)
  if (nuevos.length && origen === 'meta' && !reservar) { try { await revisarPalabrasGraves(nuevos); } catch (e) { console.error('Palabras graves:', e.message); } }
  return { insertados, duplicados: filas.length - insertados, ruido, excluidos: totalRecibidos - filas.length };
}

// Analiza con IA los comentarios que aún no se analizan. Devuelve el resumen.
export async function procesarPendientes({ limite = 500, fueraDeTope = false } = {}) {
  if (!(await hayApiKey())) return { analizados: 0, sinIA: true };
  const { rows } = await query(`SELECT m.id, m.texto, m.post_ref,
      (SELECT p.texto FROM publicaciones p WHERE p.post_ref = m.post_ref AND p.texto <> '' LIMIT 1) AS post
    FROM menciones m WHERE m.analizado=false AND COALESCE(m.clasificado_por,'') NOT IN ('en_lote','historial') ORDER BY m.id LIMIT $1`, [limite]);
  if (!rows.length) return { analizados: 0 };
  // Los de la misma publicación juntos: así cada publicación va una sola vez como contexto
  rows.sort((a, b) => String(a.post_ref || '~').localeCompare(String(b.post_ref || '~')) || a.id - b.id);
  let clas, pausado = false;
  try {
    clas = await clasificarConIA(rows.map(r => ({ texto: r.texto, post: r.post })), { fueraDeTope });
  } catch (e) {
    if (!(e instanceof ErrorTope)) throw e;
    clas = e.parcial || []; pausado = true;
  }
  let analizados = 0;
  const fallidos = [];
  for (let i = 0; i < clas.length; i++) {
    if (clas[i] === undefined) { fallidos.push(rows[i].id); continue; }   // la IA falló: se reintenta después
    if (await aplicarClasificacion(rows[i].id, clas[i])) analizados++;
  }
  // Tras 3 intentos fallidos, el comentario se queda con la clasificación básica (para no reintentar sin fin)
  if (fallidos.length) {
    const { rows: rendidos } = await query(`UPDATE menciones SET intentos_ia = COALESCE(intentos_ia,0) + 1 WHERE id = ANY($1) RETURNING id, intentos_ia`, [fallidos]);
    for (const r of rendidos) if (r.intentos_ia >= 3) await aplicarClasificacion(r.id, null);
  }
  await sincronizarDenuncias();
  invalidarCache();
  return { analizados, pendientes: rows.length - analizados, pausado, fallidos: fallidos.length };
}

// Guarda la clasificación de la IA de un comentario. Si una persona ya corrigió su
// sentimiento (revisión semanal), se respeta lo que dijo la persona.
export async function aplicarClasificacion(id, c) {
  if (!c) { await query(`UPDATE menciones SET analizado=true, clasificado_por=COALESCE(NULLIF(clasificado_por,'basico'),'basico') WHERE id=$1`, [id]); return false; }
  const lugar = lugarDe(c);
  let lugarId = null;
  if (lugar) lugarId = await registrarLugar({ texto: lugar.texto, tipo: lugar.tipo, zona: c.zona, municipio: c.municipio });
  else if (c.municipio) lugarId = await registrarLugar({ texto: c.municipio, tipo: 'referencia', municipio: c.municipio });
  await query(
    `UPDATE menciones SET sentimiento=CASE WHEN revisado THEN sentimiento ELSE $1 END, confianza=CASE WHEN revisado THEN confianza ELSE $2 END,
       emocion=$3, tema_ia=$4, intensidad=$5, resumen=$6,
       dolor=COALESCE($7, dolor), postura=$8, senalado=$9, sobre_agente=$10, es_peticion=$11, peticion=$12,
       zona=COALESCE($13, zona), colonia=$14, direccion=$15, lugar_texto=$16, municipio=$17, lugar_id=$18,
       sarcasmo=$19, defiende=$20, analisis_version=${VERSION_ANALISIS},
       dirigido=CASE WHEN COALESCE(dirigido_revisado,false) THEN dirigido ELSE $22 END,
       etiquetas=(SELECT ARRAY(SELECT DISTINCT unnest($23::text[] || CASE WHEN translate(lower(menciones.texto),'áéíóú','aeiou') ~ '${RE_PODCAST}'
           OR EXISTS (SELECT 1 FROM publicaciones p WHERE p.post_ref = menciones.post_ref AND translate(lower(p.texto),'áéíóú','aeiou') ~ '${RE_PODCAST}')
         THEN ARRAY['trafico_sin_censura'] ELSE ARRAY[]::text[] END))),
       analizado=true, clasificado_por='ia' WHERE id=$21`,
    [c.sentimiento, c.confianza, c.emocion, c.tema, c.intensidad, c.resumen, c.dolor, c.postura, c.senalado,
     c.sobre_agente, c.es_peticion, c.peticion, zonaCanonica(c.zona) || c.zona, c.colonia, c.direccion,
     lugar?.texto || null, c.municipio, lugarId, c.sarcasmo, c.defiende, id, c.dirigido || null, c.etiquetas || []]);
  return true;
}

// Procesa todo lo pendiente en tandas (para cargas grandes)
export async function procesarTodoPendiente(opciones = {}) {
  let total = 0;
  for (let vuelta = 0; vuelta < 200; vuelta++) {
    const r = await procesarPendientes(opciones);
    total += r.analizados || 0;
    if (r.sinIA || r.pausado || !r.analizados) return { analizados: total, pausado: !!r.pausado, sinIA: !!r.sinIA };
  }
  return { analizados: total };
}

// Qué es una "denuncia": una queja (comentario negativo ya analizado por la IA) que PIDE algo
// concreto o da un LUGAR EXACTO (dirección, esquina/referencia o colonia). Una queja general
// ("qué tráfico", "la PMT no sirve") no es denuncia: se ve en Opinión, pero nadie tiene que atenderla.
// También es denuncia lo que la IA marca como tal (reporta un problema concreto causado por otros), aunque
// el comentario no sea negativo hacia la PMT (ej. «cinco motos en la banqueta frente al Burger King»).
export const COND_DENUNCIA = `COALESCE(m.es_ruido,false)=false AND NOT COALESCE(m.de_la_pagina,false) AND m.clasificado_por='ia'
  AND ((m.sentimiento='negativo' AND (m.es_peticion IS TRUE OR m.direccion IS NOT NULL OR m.colonia IS NOT NULL OR m.lugar_id IS NOT NULL))
    OR 'denuncia' = ANY(COALESCE(m.etiquetas, '{}')))`;

const NOTA_AUTO = 'Descartada sola: no pide algo concreto ni da un lugar exacto';

// Cada denuncia nueva recibe su registro de seguimiento y se asigna al jefe de su zona (si hay uno).
export async function sincronizarDenuncias() {
  await query(`
    INSERT INTO denuncia_estado (mencion_id, zona, asignada_a)
    SELECT m.id, m.zona,
      (SELECT u.id FROM usuarios u WHERE u.rol='jefe_zona' AND u.activo IS NOT FALSE
         AND EXISTS (SELECT 1 FROM unnest(u.zonas_asignadas) z WHERE lower(z) = lower(m.zona)) LIMIT 1)
    FROM menciones m
    WHERE ${COND_DENUNCIA}
      AND m.pagina_id IS NOT DISTINCT FROM (SELECT id FROM paginas WHERE principal LIMIT 1)  -- denuncias: solo de EMETRA
      AND NOT EXISTS (SELECT 1 FROM denuncia_estado d WHERE d.mencion_id = m.id)`);
  // Las pendientes que ya no cumplen la regla se descartan solas; si después la IA dice que sí
  // cumplen (por ejemplo al volver a analizar), vuelven a quedar pendientes. Las atendidas no se tocan.
  await query(`
    UPDATE denuncia_estado d SET estado='descartada', nota=$1, actualizado_en=now()
    FROM menciones m WHERE m.id = d.mencion_id AND d.estado='pendiente' AND NOT (${COND_DENUNCIA})`, [NOTA_AUTO]);
  await query(`
    UPDATE denuncia_estado d SET estado='pendiente', nota=NULL, actualizado_en=now()
    FROM menciones m WHERE m.id = d.mencion_id AND d.estado='descartada' AND d.nota=$1 AND ${COND_DENUNCIA}`, [NOTA_AUTO]);
  // Reasigna las que no tienen jefe si ya se nombró uno para esa zona
  await query(`
    UPDATE denuncia_estado d SET asignada_a = u.id
    FROM usuarios u
    WHERE d.asignada_a IS NULL AND d.estado='pendiente' AND u.rol='jefe_zona' AND u.activo IS NOT FALSE
      AND EXISTS (SELECT 1 FROM unnest(u.zonas_asignadas) z WHERE lower(z) = lower(d.zona))`);
}

// Revisa comentarios viejos que nunca pasaron por el filtro de ruido
export async function marcarRuidoHistorico() {
  const { rows } = await query(`SELECT id, texto FROM menciones WHERE es_ruido IS NULL LIMIT 5000`);
  const ids = rows.filter(r => detectarRuido(r.texto).ruido).map(r => r.id);
  if (ids.length) await query(`UPDATE menciones SET es_ruido=true WHERE id = ANY($1)`, [ids]);
  if (rows.length) await query(`UPDATE menciones SET es_ruido=false WHERE es_ruido IS NULL AND id = ANY($1)`, [rows.map(r => r.id)]);
  return { revisados: rows.length, ruido: ids.length };
}

// Ciclo de mantenimiento: analizar pendientes + ubicar lugares
export async function cicloAnalisis() {
  const a = await procesarTodoPendiente();
  const g = await geocodificarPendientes(100);
  return { ...a, geocodificados: g.procesados };
}
