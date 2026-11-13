// ─── Credibilidad calculada (sale sola de comentarios, denuncias y noticias) ───
// Cuatro partes, de 0 a 100. Con pocos datos, esa parte dice "pocos datos" (null):
//   Respuesta      → qué parte de las quejas responde la página en Facebook/Instagram y qué tan rápido
//                    (solo instituciones; EMETRA = todas las quejas, otras = las que la mencionan).
//   Transparencia  → al revés de cuánto se le asocia con corrupción o doble moral.
//   Consistencia   → qué tan estable es su sentimiento semana a semana.
//   Medios         → % de notas a favor o informativas que la mencionan.
// El puntaje es el promedio de las partes que tengan datos suficientes (mínimo 2 partes).
// (La aprobación no entra: el sentimiento de las instituciones se registra a mano.)
import { query } from './db.js';
import { condFecha } from './filtros.js';
import { SIN_RUIDO, pct } from './util.js';

const MIN_MENCIONES = 20, MIN_QUEJAS = 10, MIN_NOTAS = 3, MIN_SEMANAS = 3;
const sinAcentos = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const NORM = (col) => `translate(lower(${col}), 'áéíóúüñ', 'aeiouun')`;
const escRegex = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const acotar = (v) => Math.max(0, Math.min(100, Math.round(v)));

// Una entidad es institución (EMETRA, PMT) o persona (gerente, vocero)
export const esInstitucion = (e) => /instituci|marca|conjunto/i.test(e.tipo || '') || /emetra|pmt|polic/i.test(sinAcentos(e.nombre));

export function clavesEntidad(e) {
  const claves = [e.nombre, ...String(e.handles || '').split(/[,\s]+/).map(h => h.replace(/^@/, '')), ...String(e.keywords || '').split(',')];
  return [...new Set(claves.map(sinAcentos).filter(k => k.length >= 3))];
}
// Condición SQL "el texto habla de esta entidad" (palabras completas, sin acentos)
export function condEntidad(e, params, col = 'texto') {
  const claves = clavesEntidad(e);
  if (!claves.length) return 'FALSE';
  params.push(`\\m(${claves.map(escRegex).join('|')})\\M`);
  return `${NORM(col)} ~ $${params.length}`;
}

const RE_CORRUPCION = `(corrup|mordida|soborn|coima|ladron|ladrones|robo|roban|doble moral|vehiculo oficial|carro oficial|extorsi)`;

// La entidad "dueña" de la página (EMETRA) responde por todas las quejas; las demás instituciones
// (ej. Policía MT) por las quejas que las mencionan o que hablan de un agente.
const esLaPagina = (e) => /marca|conjunto/i.test(e.tipo || '') || /emetra/.test(sinAcentos(e.nombre));

async function respuesta(e, dias, desplazar) {
  const p = [];
  let cond = 'TRUE';
  if (!esLaPagina(e)) {
    cond = condEntidad(e, p, 'c.texto');
    if (/polic|pmt|agente/.test(sinAcentos(e.nombre))) cond = `(${cond} OR c.sobre_agente IS TRUE)`;
  }
  const { rows: [r] } = await query(`
    WITH resp AS (SELECT parent_id, MIN(fecha) AS primera FROM menciones WHERE de_la_pagina=true AND parent_id IS NOT NULL GROUP BY parent_id)
    SELECT COUNT(*)::int AS quejas, COUNT(r.parent_id)::int AS respondidas,
      AVG(EXTRACT(EPOCH FROM (r.primera - c.fecha))/3600) FILTER (WHERE r.parent_id IS NOT NULL)::float AS horas
    FROM menciones c LEFT JOIN resp r ON r.parent_id = c.plataforma_id
    WHERE c.origen='meta' AND NOT COALESCE(c.de_la_pagina,false) AND COALESCE(c.es_ruido,false)=false AND c.parent_id IS NULL
      AND c.sentimiento='negativo' AND ${condFecha(dias, 'c.fecha', desplazar)} AND ${cond}`, p);
  if (r.quejas < MIN_QUEJAS) return { valor: null, detalle: `${r.quejas} ${r.quejas === 1 ? 'queja' : 'quejas'} en Facebook/Instagram (se necesitan ${MIN_QUEJAS})` };
  const pctR = pct(r.respondidas, r.quejas);
  // Rapidez: responder en 2 horas o menos vale 100; en 48 horas o más, 0
  const rapidez = r.horas == null ? 0 : acotar(100 - (r.horas - 2) / (48 - 2) * 100);
  return { valor: acotar(0.7 * pctR + 0.3 * rapidez), detalle: `la página respondió ${pctR}% de ${r.quejas} quejas${r.horas != null ? ` · ${r.horas < 1 ? Math.round(r.horas * 60) + ' min' : Math.round(r.horas) + ' h'} en promedio` : ''}` };
}

async function medirEntidad(e, dias, desplazar = 0) {
  const p = [];
  const ce = condEntidad(e, p);
  const base = `${SIN_RUIDO} AND ${condFecha(dias, 'fecha', desplazar)} AND ${ce}`;
  const { rows: [m] } = await query(`SELECT COUNT(*)::int AS total,
      SUM(CASE WHEN ${NORM("COALESCE(texto,'') || ' ' || COALESCE(dolor,'')")} ~ '${RE_CORRUPCION}' THEN 1 ELSE 0 END)::int AS corrupcion
    FROM menciones WHERE ${base}`, p);
  // Transparencia
  let transparencia;
  if (m.total < MIN_MENCIONES) transparencia = { valor: null, detalle: `${m.total} ${m.total === 1 ? 'mención' : 'menciones'} (se necesitan ${MIN_MENCIONES})` };
  else { const pc = pct(m.corrupcion, m.total); transparencia = { valor: acotar(100 - pc * 5), detalle: `${pc}% de sus menciones la asocian con corrupción` }; }
  // Consistencia: % negativo por semana (8 semanas hacia atrás desde el final del periodo)
  const semanas = (await query(`SELECT date_trunc('week', fecha AT TIME ZONE 'America/Guatemala') AS s, COUNT(*)::int AS n,
      SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS neg
    FROM menciones WHERE ${SIN_RUIDO} AND ${condFecha(Math.max(dias || 56, 56), 'fecha', desplazar)} AND fecha IS NOT NULL AND ${ce}
    GROUP BY 1 HAVING COUNT(*) >= 5 ORDER BY 1 DESC LIMIT 8`, p)).rows;
  let consistencia;
  if (semanas.length < MIN_SEMANAS) consistencia = { valor: null, detalle: `${semanas.length} ${semanas.length === 1 ? 'semana' : 'semanas'} con datos (se necesitan ${MIN_SEMANAS})` };
  else {
    const v = semanas.map(s => s.neg / s.n * 100), media = v.reduce((a, b) => a + b, 0) / v.length;
    const desv = Math.sqrt(v.reduce((a, b) => a + (b - media) ** 2, 0) / v.length);
    consistencia = { valor: acotar(100 - desv * 3), detalle: `el % de quejas varía ±${Math.round(desv)} puntos entre semanas` };
  }
  // Medios
  const pm = [];
  const cm = condEntidad(e, pm, "COALESCE(titulo,'') || ' ' || COALESCE(resumen,'')");
  const { rows: [n] } = await query(`SELECT COUNT(*)::int AS total,
      SUM(CASE WHEN sentimiento_medio IN ('favor','informativo_propio') THEN 1 ELSE 0 END)::int AS buenas
    FROM menciones_alertas WHERE sentimiento_medio IS NOT NULL AND ${condFecha(dias, 'COALESCE(publicado, creado_en)', desplazar)} AND ${cm}`, pm);
  const medios = n.total < MIN_NOTAS ? { valor: null, detalle: `${n.total} ${n.total === 1 ? 'nota' : 'notas'} (se necesitan ${MIN_NOTAS})` }
    : { valor: pct(n.buenas, n.total), detalle: `${n.buenas} de ${n.total} notas a favor o informativas` };
  // Respuesta (solo instituciones)
  const resp = esInstitucion(e) ? await respuesta(e, dias, desplazar) : { valor: null, aplica: false, detalle: 'No aplica a personas' };
  const partes = { respuesta: resp, transparencia, consistencia, medios };
  const conDatos = Object.values(partes).filter(x => x.valor != null);
  // El puntaje necesita al menos 2 partes con datos; si no, dice "pocos datos"
  return { menciones: m.total, partes, puntaje: conDatos.length >= 2 ? Math.round(conDatos.reduce((s, x) => s + x.valor, 0) / conDatos.length) : null };
}

// Credibilidad de todas las entidades visibles, con el cambio contra el periodo anterior
export async function credibilidad(entidades, dias) {
  const d = dias || 30;
  const salida = [];
  for (const e of entidades) {
    const actual = await medirEntidad(e, d, 0);
    const anterior = await medirEntidad(e, d, d);
    salida.push({ id: e.id, nombre: e.nombre, tipo: e.tipo, institucion: esInstitucion(e), ...actual,
      cambio: actual.puntaje != null && anterior.puntaje != null ? actual.puntaje - anterior.puntaje : null });
  }
  return salida.sort((a, b) => (b.puntaje ?? -1) - (a.puntaje ?? -1));
}
