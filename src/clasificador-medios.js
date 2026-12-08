// ─── Clasificador de noticias ───
// Cada nota lleva dos medidas y una categoría:
//   postura hacia EMETRA/PMT → favor / informativo_propio / contra / neutral
//   tono de la noticia       → buena / neutra / mala (un accidente es mala noticia aunque hable bien de la PMT)
//   categoría                → una de las 11 de abajo (editables en Ajustes)
// Además agrupa la misma noticia publicada por varios medios en una sola "historia".
// Usa la IA elegida para "clasificar" (son pocas notas al día: cuesta centavos).
import { pool } from './db.js';
import { llamarIA, extraerJSON, hayIA, ErrorTope } from './ia.js';
import { medioDeEnlace } from './medios.js';
import { obtener } from './ajustes.js';
import { registrarLugar, lugarDe } from './lugares.js';
import { zonaCanonica } from './zonas-coordenadas.js';

const LOTE = 15;
export const VERSION_CLASIF = 2;
export const CATEGORIAS_BASE = ['Accidentes', 'Operativos', 'Multas y sanciones', 'Obras y cierres viales', 'Tráfico y congestionamiento',
  'Transporte público', 'Proyectos de EMETRA', 'Corrupción y denuncias', 'Declaraciones de funcionarios', 'Emergencias y clima', 'Otros'];
export async function categoriasNoticias() {
  const propias = String((await obtener('medios.categorias')) || '').split(',').map(c => c.trim()).filter(Boolean);
  const lista = propias.length ? propias : CATEGORIAS_BASE;
  return lista.includes('Otros') ? lista : [...lista, 'Otros'];
}
export async function hayApiKey() { return hayIA('clasificar'); }

async function clasificarLote(items, categorias) {
  const lista = items.map((it, i) => `${i + 1}. "${it.titulo}"${it.resumen ? ' — ' + String(it.resumen).slice(0, 200) : ''}`).join('\n');
  const prompt = `Eres analista de medios para EMETRA/PMT (tránsito de Ciudad de Guatemala). Para cada titular/resumen de noticia, clasifica cómo trata a EMETRA, la PMT o sus funcionarios.

- postura: una de estas 4:
  · "favor" — cobertura positiva, destaca logros o buen trabajo, con juicio favorable del medio.
  · "informativo_propio" — nota informativa (accidente, operativo, comunicado) basada en lo que EMETRA/PMT publicó en sus redes o comunicó oficialmente ("según informó la PMT…"). Cuenta como BUENO aunque el tema sea serio.
  · "contra" — crítica, denuncia, señala fallas, corrupción o cuestiona a la institución.
  · "neutral" — informativa sin relación con contenido propio, o mención de pasada sin juicio.
- motivo: por qué, en máximo 8 palabras
- tono: si la noticia en sí es "buena" (logro, mejora, ayuda), "mala" (accidente, muerte, caos, denuncia) o "neutra", sin importar si deja bien o mal a EMETRA/PMT
- categoria: de qué trata, una de: ${categorias.map(t => `"${t}"`).join(', ')} (los proyectos de EMETRA son VIVI, Aerómetro, motovías, bahías antibloqueo, semáforos, educación vial, etc.)
- zona: zona de la Ciudad de Guatemala que menciona (ej. "Zona 10"), o null
- referencia: lugar, calle o colonia que menciona (ej. "Calzada Roosevelt", "El Trébol", "Colonia La Florida"), o null
- municipio: si el hecho ocurre fuera de la Ciudad de Guatemala, el municipio; si no, null

Noticias:
${lista}

Responde SOLO con un arreglo JSON, un objeto por noticia, en el mismo orden y con "n" = el número de la noticia: [{"n":1,"postura":"...","motivo":"...","tono":"...","categoria":"...","zona":null,"referencia":null,"municipio":null}]`;
  // Las noticias son pocas y cuestan centavos: se clasifican aunque el análisis de comentarios ya haya
  // llegado al tope mensual (si no, se quedaban sin clasificar el resto del mes). Su gasto se registra aparte.
  const r = extraerJSON(await llamarIA({ tarea: 'clasificar', prompt, maxTokens: 1200, fueraDeTope: true }));
  const respuestas = Array.isArray(r) ? r : (r && typeof r === "object" ? [r] : []);
  // Cada respuesta va a su nota por su número; si la IA se saltó alguna, no se corre el orden.
  // Sin números, solo se confía en el orden cuando vienen todas.
  if (respuestas.length && respuestas.every(x => Number.isInteger(Number(x?.n)))) {
    const porNumero = new Map(respuestas.map(x => [Number(x.n), x]));
    return items.map((_, i) => porNumero.get(i + 1));
  }
  return respuestas.length === items.length ? respuestas : items.map(() => undefined);
}

export const ERROR_IA = 'Sin clasificar (error IA)';
const POSTURAS = ['favor', 'contra', 'neutral', 'informativo_propio'];
// Pendientes de siempre: nuevas o con la versión anterior. «Sin clasificar» también incluye las que la IA no pudo clasificar.
const COND_PENDIENTE = `(sentimiento_medio IS NULL OR clasif_version IS DISTINCT FROM ${VERSION_CLASIF})`;
const COND_SIN_CLASIFICAR = `(${COND_PENDIENTE} OR motivo_medio = '${ERROR_IA}')`;

export async function contarSinClasificar() {
  const { rows: [r] } = await pool.query(`SELECT COUNT(*)::int AS n FROM menciones_alertas WHERE ${COND_SIN_CLASIFICAR}`);
  return r.n;
}
export async function idsSinClasificar() {
  return (await pool.query(`SELECT id FROM menciones_alertas WHERE ${COND_SIN_CLASIFICAR} ORDER BY creado_en DESC`)).rows.map(r => r.id);
}

// Guarda lo que dijo la IA de una nota. Devuelve false si la respuesta no sirve (falta o postura inválida).
async function guardarClasificacion(nota, r, categorias) {
  if (!r || !POSTURAS.includes(r.postura)) return false;
  const tema = categorias.find(c => c.toLowerCase() === String(r.categoria || '').toLowerCase()) || 'Otros';
  const tono = ['buena', 'neutra', 'mala'].includes(r.tono) ? r.tono : 'neutra';
  const lugar = lugarDe({ referencia: r.referencia });
  const lugarId = lugar ? await registrarLugar({ texto: lugar.texto, tipo: lugar.tipo, zona: r.zona, municipio: r.municipio }) : null;
  await pool.query(`UPDATE menciones_alertas SET sentimiento_medio=$1, motivo_medio=$2, tema=$3, zona=$4, lugar_texto=$5, lugar_id=$6, tono=$7, clasif_version=${VERSION_CLASIF} WHERE id=$8`,
    [r.postura, String(r.motivo || '').slice(0, 150), tema, zonaCanonica(r.zona) || null, lugar?.texto || r.municipio || null, lugarId, tono, nota.id]);
  return true;
}
async function marcarError(id) {
  await pool.query(`UPDATE menciones_alertas SET sentimiento_medio=COALESCE(sentimiento_medio,'neutral'), motivo_medio=$1, clasif_version=${VERSION_CLASIF} WHERE id=$2`, [ERROR_IA, id]);
}

// Clasifica las pendientes (cada hora, hasta 150) o, si se pasan `ids`, exactamente esas notas
// (botón «Reclasificar» en Noticias). Si un grupo falla o la IA deja notas sin respuesta, esas se
// intentan una por una; solo las que vuelven a fallar quedan como «Sin clasificar (error IA)».
export async function clasificarAlertasPendientes({ ids = null } = {}) {
  // primero, ponerle nombre de medio a lo que no lo tenga (gratis, sin IA)
  const { rows: sinMedio } = await pool.query(`SELECT id, enlace, fuente_nombre FROM menciones_alertas WHERE medio IS NULL LIMIT 2000`);
  for (const r of sinMedio) await pool.query(`UPDATE menciones_alertas SET medio=$1 WHERE id=$2`, [medioDeEnlace(r.enlace, r.fuente_nombre), r.id]);

  await agruparHistorias();
  if (!(await hayApiKey())) return { clasificadas: 0, errores: 0, sinIA: true };
  const categorias = await categoriasNoticias();
  const { rows: pendientes } = ids
    ? await pool.query(`SELECT id, titulo, resumen FROM menciones_alertas WHERE id = ANY($1) ORDER BY creado_en DESC`, [ids])
    : await pool.query(`SELECT id, titulo, resumen FROM menciones_alertas WHERE ${COND_PENDIENTE}
        ORDER BY (sentimiento_medio IS NULL) DESC, creado_en DESC LIMIT 150`);
  let clasificadas = 0, errores = 0;
  for (let i = 0; i < pendientes.length; i += LOTE) {
    const grupo = pendientes.slice(i, i + LOTE);
    let resultados = null;
    try { resultados = await clasificarLote(grupo, categorias); }
    catch (e) {
      if (e instanceof ErrorTope) break;
      console.error('Clasificando medios, error en lote:', e.message);
    }
    const fallidas = [];
    for (let j = 0; j < grupo.length; j++) {
      if (resultados && await guardarClasificacion(grupo[j], resultados[j], categorias)) clasificadas++;
      else fallidas.push(grupo[j]);
    }
    for (const nota of fallidas) {
      let ok = false;
      if (grupo.length > 1) {
        try { ok = await guardarClasificacion(nota, (await clasificarLote([nota], categorias))[0], categorias); }
        catch (e) { console.error('Clasificando medios, nota', nota.id, e.message); }
      }
      if (ok) clasificadas++; else { await marcarError(nota.id); errores++; }
    }
  }
  return { clasificadas, errores };
}

// ── Historias: la misma noticia en varios medios cuenta una sola vez ──
// Dos titulares son la misma historia si comparten la mayoría de sus palabras importantes
// y salieron con menos de 3 días de diferencia. Sin IA (gratis).
const VACIAS = new Set('para como este esta estos estas desde sobre entre hasta luego tras ante bajo contra durante mediante segun porque cuando donde quien quienes cual cuales tiene tienen sera fueron fue habia hace hacen tambien solo mismo misma otros otras todo toda todos todas despues antes ahora aqui alli guatemala ciudad capital'.split(' '));
const palabras = (t) => new Set(String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length >= 4 && !VACIAS.has(w)));
function parecido(a, b) {
  if (!a.size || !b.size) return 0;
  let comunes = 0; for (const w of a) if (b.has(w)) comunes++;
  return comunes / Math.min(a.size, b.size);
}
export async function agruparHistorias() {
  const { rows: sin } = await pool.query(`SELECT id, titulo, COALESCE(publicado, creado_en) AS f FROM menciones_alertas WHERE historia_id IS NULL ORDER BY COALESCE(publicado, creado_en), id LIMIT 3000`);
  for (const n of sin) {
    const { rows: vecinas } = await pool.query(`SELECT id, titulo, historia_id FROM menciones_alertas
      WHERE historia_id IS NOT NULL AND id <> $1 AND COALESCE(publicado, creado_en) BETWEEN $2::timestamptz - interval '3 days' AND $2::timestamptz + interval '3 days'`, [n.id, n.f]);
    const pa = palabras(n.titulo);
    let mejor = null, puntos = 0;
    for (const v of vecinas) { const p = parecido(pa, palabras(v.titulo)); if (p > puntos) { puntos = p; mejor = v; } }
    await pool.query(`UPDATE menciones_alertas SET historia_id=$1 WHERE id=$2`, [mejor && puntos >= 0.6 && pa.size >= 3 ? mejor.historia_id : n.id, n.id]);
  }
  return { agrupadas: sin.length };
}

// Condición SQL para respetar las noticias ligadas a entidades ocultas
export function condFuentesVisibles(ocultasIds, params) {
  if (!ocultasIds.length) return 'TRUE';
  params.push(ocultasIds);
  return `(a.fuente_id IS NULL OR NOT EXISTS (SELECT 1 FROM fuentes_rss f WHERE f.id = a.fuente_id AND f.entidad_id = ANY($${params.length})))`;
}

// Ranking de medios con su favorabilidad
export async function ambienteMedios({ condFecha = 'TRUE', condVis = 'TRUE', params = [] } = {}) {
  const { rows } = await pool.query(`
    SELECT a.medio, COUNT(*)::int AS total,
      SUM(CASE WHEN sentimiento_medio='favor' THEN 1 ELSE 0 END)::int AS favor,
      SUM(CASE WHEN sentimiento_medio='informativo_propio' THEN 1 ELSE 0 END)::int AS informativo,
      SUM(CASE WHEN sentimiento_medio='contra' THEN 1 ELSE 0 END)::int AS contra,
      SUM(CASE WHEN sentimiento_medio='neutral' THEN 1 ELSE 0 END)::int AS neutral,
      MAX(publicado) AS ultima
    FROM menciones_alertas a
    WHERE a.medio IS NOT NULL AND sentimiento_medio IS NOT NULL AND ${condFecha} AND ${condVis}
    GROUP BY a.medio ORDER BY total DESC`, params);
  return rows.map(r => {
    const t = r.total || 1;
    const postura = (r.favor + r.informativo) / t >= 0.5 ? 'favor' : r.contra / t >= 0.5 ? 'contra' : 'neutral';
    return { medio: r.medio, total: r.total, favor: r.favor, informativo: r.informativo, contra: r.contra, neutral: r.neutral,
      pctFavor: Math.round(r.favor / t * 100), pctInformativo: Math.round(r.informativo / t * 100),
      pctContra: Math.round(r.contra / t * 100), pctNeutral: Math.round(r.neutral / t * 100), postura, ultima: r.ultima };
  });
}

export async function sentimientoNoticias({ condFecha = 'TRUE', condVis = 'TRUE', params = [] } = {}) {
  const { rows } = await pool.query(`
    SELECT SUM(CASE WHEN sentimiento_medio='favor' THEN 1 ELSE 0 END)::int AS favor,
      SUM(CASE WHEN sentimiento_medio='informativo_propio' THEN 1 ELSE 0 END)::int AS informativo,
      SUM(CASE WHEN sentimiento_medio='contra' THEN 1 ELSE 0 END)::int AS contra,
      SUM(CASE WHEN sentimiento_medio='neutral' THEN 1 ELSE 0 END)::int AS neutral,
      COUNT(*)::int AS total
    FROM menciones_alertas a WHERE sentimiento_medio IS NOT NULL AND ${condFecha} AND ${condVis}`, params);
  const r = rows[0];
  return { total: r.total || 0, favor: r.favor || 0, informativo: r.informativo || 0, contra: r.contra || 0, neutral: r.neutral || 0 };
}
