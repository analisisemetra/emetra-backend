// ─── Cálculos de análisis (los usa el tablero, el informe y los avisos) ───
// Fuente única: TODO sale de la tabla de comentarios ya analizados por la IA
// (menciones), sin el ruido. Así una cifra es la misma en cualquier sección.
import { query } from './db.js';
import { condFecha, condCategoria, condZona, unir } from './filtros.js';
import { SIN_RUIDO, pct } from './util.js';
import { categoriaDe } from './categorias-dolor.js';
import { filtrarPorTexto, mencionaOculta } from './visibilidad.js';
import { analizarAmenazas } from './amenazas.js';

const clamp = (x) => Math.max(0, Math.min(1, x));

// Conteo de sentimiento para una condición
export async function sentimientoDe(cond, params = []) {
  const { rows } = await query(`SELECT sentimiento, COUNT(*)::int AS n FROM menciones WHERE ${SIN_RUIDO} AND ${cond} GROUP BY sentimiento`, params);
  const s = { positivo: 0, negativo: 0, neutro: 0 };
  rows.forEach(r => { if (s[r.sentimiento] !== undefined) s[r.sentimiento] = r.n; });
  const total = s.positivo + s.negativo + s.neutro;
  return { total, conteo: s, positivo: pct(s.positivo, total), negativo: pct(s.negativo, total), neutro: pct(s.neutro, total) };
}

// ── Panorama del periodo ──
export async function panorama(dias) {
  const f = condFecha(dias);
  const sent = await sentimientoDe(f);
  const { rows: [extra] } = await query(`SELECT
      (SELECT COUNT(*)::int FROM menciones WHERE COALESCE(es_ruido,false)=true AND NOT COALESCE(de_la_pagina,false) AND ${f}) AS ruido,
      (SELECT COUNT(*)::int FROM menciones WHERE analizado=false) AS pendientes_ia,
      (SELECT MAX(fecha) FROM menciones WHERE ${SIN_RUIDO}) AS ultimo_comentario,
      (SELECT COUNT(*)::int FROM denuncia_estado d JOIN menciones m ON m.id=d.mencion_id WHERE d.estado <> 'descartada' AND ${condFecha(dias, 'm.fecha')}) AS denuncias,
      (SELECT COUNT(*)::int FROM denuncia_estado d JOIN menciones m ON m.id=d.mencion_id WHERE d.estado='pendiente' AND ${condFecha(dias, 'm.fecha')}) AS denuncias_pendientes`);
  const pubs = await query(`SELECT COUNT(*)::int AS posts, COALESCE(SUM(alcance),0)::bigint AS alcance, COALESCE(SUM(plays),0)::bigint AS plays,
      COALESCE(SUM(likes+comentarios+compartidos),0)::bigint AS interacciones FROM publicaciones WHERE ${condFecha(dias, 'fecha')}`);
  const porRed = await query(`SELECT red, COUNT(*)::int AS total,
      SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
      SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos
    FROM menciones WHERE ${SIN_RUIDO} AND ${f} AND red IS NOT NULL GROUP BY red ORDER BY total DESC`);
  const negs = await query(`SELECT texto FROM menciones WHERE ${SIN_RUIDO} AND ${f} AND sentimiento='negativo' AND texto IS NOT NULL ORDER BY fecha DESC NULLS LAST LIMIT 1500`);
  return {
    dias, sentimiento: sent, totalComentarios: sent.total, ruido: extra.ruido, pendientesIA: extra.pendientes_ia,
    ultimoComentario: extra.ultimo_comentario, denuncias: extra.denuncias, denunciasPendientes: extra.denuncias_pendientes,
    publicaciones: { posts: pubs.rows[0].posts, alcance: Number(pubs.rows[0].alcance), plays: Number(pubs.rows[0].plays), interacciones: Number(pubs.rows[0].interacciones) },
    porRed: porRed.rows.map(r => ({ ...r, pctPositivo: pct(r.positivos, r.total), pctNegativo: pct(r.negativos, r.total) })),
    frases: calcularFrases(negs.rows.map(r => r.texto)),
  };
}

// ── Comparación contra el periodo anterior de la misma duración ──
export async function comparativo(dias) {
  if (!dias) return null;
  const medir = async (desplazar) => {
    const s = await sentimientoDe(condFecha(dias, 'fecha', desplazar));
    const { rows: [x] } = await query(`SELECT
        (SELECT COUNT(*)::int FROM denuncia_estado d JOIN menciones m ON m.id=d.mencion_id WHERE d.estado <> 'descartada' AND ${condFecha(dias, 'm.fecha', desplazar)}) AS denuncias,
        (SELECT COUNT(*)::int FROM menciones_alertas WHERE ${condFecha(dias, 'publicado', desplazar)}) AS noticias,
        (SELECT COUNT(*)::int FROM menciones_alertas WHERE sentimiento_medio IN ('favor','informativo_propio') AND ${condFecha(dias, 'publicado', desplazar)}) AS noticias_buenas,
        (SELECT ROUND(AVG(intensidad)::numeric,2) FROM menciones WHERE sentimiento='negativo' AND ${SIN_RUIDO} AND ${condFecha(dias, 'fecha', desplazar)}) AS enojo`);
    return { comentarios: s.total, positivo: s.positivo, negativo: s.negativo, neutro: s.neutro, denuncias: x.denuncias, noticias: x.noticias,
      noticiasFavorables: pct(x.noticias_buenas, x.noticias), enojo: x.enojo ? Number(x.enojo) : null };
  };
  const actual = await medir(0), anterior = await medir(dias);
  const delta = {};
  for (const k of Object.keys(actual)) delta[k] = (actual[k] != null && anterior[k] != null) ? Math.round((actual[k] - anterior[k]) * 100) / 100 : null;
  return { dias, actual, anterior, delta };
}

// ── Termómetro de riesgo (0 a 100) para las últimas 24 horas ──
export async function riesgo() {
  const { rows: [h] } = await query(`SELECT COUNT(*)::int AS total, SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS neg
    FROM menciones WHERE ${SIN_RUIDO} AND fecha >= now() - interval '24 hours'`);
  const { rows: [b] } = await query(`SELECT COUNT(*)::int AS total, COUNT(DISTINCT fecha::date)::int AS dias FROM menciones
    WHERE ${SIN_RUIDO} AND fecha >= now() - interval '30 days' AND fecha < now() - interval '24 hours'`);
  const { rows: [m] } = await query(`SELECT COUNT(*)::int AS total, SUM(CASE WHEN sentimiento_medio='contra' THEN 1 ELSE 0 END)::int AS contra
    FROM menciones_alertas WHERE publicado >= now() - interval '3 days' AND sentimiento_medio IS NOT NULL`);
  const { rows: [c] } = await query(`SELECT COUNT(*)::int AS n FROM alertas_crisis WHERE creado_en >= now() - interval '72 hours'`);
  const am = await analizarAmenazas({ dias: 2 });
  const hostiles = am.cuentas.filter(x => x.bando === 'hostil').length;

  const pctNeg = h.total ? h.neg / h.total : 0;
  const promedio = b.dias ? b.total / b.dias : 0;
  const ratio = promedio ? h.total / promedio : (h.total ? 1 : 0);
  const comp = {
    negatividad: Math.round(30 * clamp((pctNeg - 0.25) / 0.5)),
    volumen: Math.round(20 * clamp((ratio - 1) / 2)),
    hostilidad: Math.round(20 * clamp(hostiles / 5)),
    medios: m.total >= 2 ? Math.round(20 * clamp((m.contra / m.total) / 0.5)) : 0,
    crisis: Math.min(10, c.n * 5),
  };
  const puntaje = Object.values(comp).reduce((a, x) => a + x, 0);
  const serie = (await query(`SELECT to_char((fecha AT TIME ZONE 'America/Guatemala')::date,'YYYY-MM-DD') AS dia, COUNT(*)::int AS total,
      SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos
    FROM menciones WHERE ${SIN_RUIDO} AND fecha >= now() - interval '14 days' GROUP BY 1 ORDER BY 1`)).rows
    .map(r => ({ ...r, pctNegativo: pct(r.negativos, r.total) }));
  return {
    puntaje, nivel: puntaje >= 60 ? 'alto' : puntaje >= 30 ? 'medio' : 'bajo', componentes: comp,
    datos: { comentarios24h: h.total, pctNegativo24h: Math.round(pctNeg * 100), promedioDiario: Math.round(promedio * 10) / 10,
      hostilesActivas: hostiles, noticias3d: m.total, noticiasContra3d: m.contra, crisis72h: c.n },
    pocoVolumen: h.total < 5, serie,
  };
}

// ── ¿A quién culpan? (normaliza nombres parecidos) ──
const SINONIMOS = [
  ['PMT', /\b(pmt|polic[ií]a municipal|polic[ií]a mt|policia de transito|polic[ií]as? de tr[aá]nsito|tr[aá]nsito|transitos?)\b/i],
  ['Agentes', /\b(agentes?|polic[ií]as?|oficiales?|azulitos?)\b/i],
  ['EMETRA', /\bemetra\b/i],
  ['Municipalidad', /\b(muni(cipalidad)?|alcald[ií]a|alcalde|quiñ[oó]nez)\b/i],
  ['Motoristas', /\b(motoristas?|motos?|motociclistas?|repartidores?)\b/i],
  ['Pilotos de bus / transporte', /\b(pilotos?|buses|camionetas?|transporte|transmetro|transurbano|ruteros?)\b/i],
  ['Conductores', /\b(conductores?|automovilistas?|choferes?|carros?)\b/i],
  ['Gobierno', /\b(gobierno|presidente|ministerio|pnc|provial|civ)\b/i],
  ['Vendedores / informales', /\b(vendedores?|ventas|informales?|apartadores?|cuidacarros?)\b/i],
];
export function normalizarCulpable(s) {
  const t = String(s || '').trim();
  if (!t) return null;
  for (const [nombre, re] of SINONIMOS) if (re.test(t)) return nombre;
  return t.charAt(0).toUpperCase() + t.slice(1);
}

export async function ciudadania(dias, ocultas = []) {
  const f = `${SIN_RUIDO} AND ${condFecha(dias)}`;
  // A quién culpan (solo comentarios negativos)
  const culp = await query(`SELECT senalado, COUNT(*)::int AS n, ROUND(AVG(intensidad)::numeric,1) AS intensidad FROM menciones
    WHERE ${f} AND sentimiento='negativo' AND senalado IS NOT NULL AND senalado <> '' GROUP BY senalado`);
  const agrup = new Map();
  for (const r of culp.rows) {
    if (mencionaOculta(r.senalado, ocultas)) continue;
    const k = normalizarCulpable(r.senalado); if (!k) continue;
    const a = agrup.get(k) || { senalado: k, n: 0, sumaInt: 0 };
    a.n += r.n; a.sumaInt += (Number(r.intensidad) || 0) * r.n; agrup.set(k, a);
  }
  const culpables = [...agrup.values()].map(a => ({ senalado: a.senalado, n: a.n, intensidad: a.n ? Math.round(a.sumaInt / a.n * 10) / 10 : null }))
    .sort((a, b) => b.n - a.n).slice(0, 12);

  // Nivel de enojo: intensidad promedio de lo negativo, por semana
  const enojo = (await query(`SELECT to_char(date_trunc('week', fecha AT TIME ZONE 'America/Guatemala'),'YYYY-MM-DD') AS semana,
      ROUND(AVG(intensidad)::numeric,2)::float AS intensidad, COUNT(*)::int AS n,
      SUM(CASE WHEN intensidad >= 4 THEN 1 ELSE 0 END)::int AS fuertes
    FROM menciones WHERE ${f} AND sentimiento='negativo' AND intensidad IS NOT NULL AND fecha IS NOT NULL GROUP BY 1 ORDER BY 1`)).rows;
  const { rows: [enojoTotal] } = await query(`SELECT ROUND(AVG(intensidad)::numeric,2)::float AS promedio, COUNT(*)::int AS n,
      SUM(CASE WHEN intensidad >= 4 THEN 1 ELSE 0 END)::int AS fuertes
    FROM menciones WHERE ${f} AND sentimiento='negativo' AND intensidad IS NOT NULL`);

  // Emociones en el tiempo
  const emocionesSemana = (await query(`SELECT to_char(date_trunc('week', fecha AT TIME ZONE 'America/Guatemala'),'YYYY-MM-DD') AS semana, emocion, COUNT(*)::int AS n
    FROM menciones WHERE ${f} AND emocion IS NOT NULL AND fecha IS NOT NULL GROUP BY 1,2 ORDER BY 1`)).rows;
  const emocionesTotal = (await query(`SELECT emocion, COUNT(*)::int AS n FROM menciones WHERE ${f} AND emocion IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`)).rows;

  // ¿Muchos o pocos? Concentración de lo negativo en pocas cuentas
  const porCuenta = (await query(`SELECT COALESCE(profile_id, username, autor) AS cuenta, MAX(autor) AS autor, MAX(red) AS red, COUNT(*)::int AS n
    FROM menciones WHERE ${f} AND sentimiento='negativo' AND COALESCE(profile_id, username, autor) IS NOT NULL GROUP BY 1 ORDER BY n DESC`)).rows;
  const totalNeg = porCuenta.reduce((s, r) => s + r.n, 0);
  const top10 = porCuenta.slice(0, 10).reduce((s, r) => s + r.n, 0);
  const cuentasPara50 = (() => { let acc = 0; for (let i = 0; i < porCuenta.length; i++) { acc += porCuenta[i].n; if (acc >= totalNeg / 2) return i + 1; } return porCuenta.length; })();
  const concentracion = {
    negativosConAutor: totalNeg, cuentas: porCuenta.length, top10Pct: pct(top10, totalNeg), cuentasPara50,
    pctCuentasPara50: pct(cuentasPara50, porCuenta.length),
    lectura: !totalNeg ? 'Sin datos' : pct(top10, totalNeg) >= 40 ? 'Concentrado: pocas cuentas generan buena parte de lo negativo'
      : pct(top10, totalNeg) >= 20 ? 'Mixto: hay un grupo de cuentas muy activas, pero el malestar está repartido' : 'Repartido: el malestar viene de muchas personas distintas',
    top: porCuenta.slice(0, 10).map(r => ({ autor: r.autor, red: r.red, n: r.n })),
  };

  // Lo que la gente pide
  const peticionesZona = (await query(`SELECT COALESCE(zona,'Sin zona') AS zona, COUNT(*)::int AS n FROM menciones
    WHERE ${f} AND (es_peticion=true OR (es_peticion IS NULL AND emocion='exigencia')) GROUP BY 1 ORDER BY 2 DESC LIMIT 15`)).rows;
  const peticiones = (await query(`SELECT id, peticion, texto, zona, colonia, red, fecha, permalink FROM menciones
    WHERE ${f} AND es_peticion=true AND peticion IS NOT NULL ORDER BY fecha DESC NULLS LAST LIMIT 40`)).rows;
  const peticionesAgrup = agruparTextos(peticiones.map(p => p.peticion)).slice(0, 12);

  // ¿Molestos con EMETRA o con el problema? (solo comentarios con el análisis nuevo)
  const POSTURA = `CASE WHEN postura IN ('contra','critico') THEN 'contra' WHEN postura IN ('favor','aliado') THEN 'favor' WHEN postura='problema' THEN 'problema' ELSE 'neutral' END`;
  const { rows: [mo] } = await query(`SELECT COUNT(*)::int AS total,
      SUM(CASE WHEN ${POSTURA}='contra' THEN 1 ELSE 0 END)::int AS contra,
      SUM(CASE WHEN ${POSTURA}='problema' THEN 1 ELSE 0 END)::int AS problema,
      SUM(CASE WHEN sarcasmo THEN 1 ELSE 0 END)::int AS sarcasmo
    FROM menciones WHERE ${f} AND sentimiento='negativo' AND analisis_version >= 2`);
  const molestia = { analizados: mo.total, contraEmetra: mo.contra, conElProblema: mo.problema, otros: mo.total - mo.contra - mo.problema,
    pctContra: pct(mo.contra, mo.total), pctProblema: pct(mo.problema, mo.total), sarcasmo: mo.sarcasmo };
  // Quién defiende a EMETRA en las conversaciones
  const defensores = (await query(`SELECT COALESCE(profile_id, username, autor) AS cuenta, MAX(autor) AS autor, MAX(red) AS red, COUNT(*)::int AS n
    FROM menciones WHERE ${f} AND defiende=true AND COALESCE(profile_id, username, autor) IS NOT NULL GROUP BY 1 ORDER BY n DESC LIMIT 10`)).rows;
  const { rows: [def] } = await query(`SELECT COUNT(*)::int AS n FROM menciones WHERE ${f} AND defiende=true`);
  const ejemplosDefensa = (await query(`SELECT id, texto, autor, red, fecha, permalink, sentimiento FROM menciones WHERE ${f} AND defiende=true ORDER BY fecha DESC NULLS LAST LIMIT 8`)).rows;

  // ¿A quién va dirigido? Sentimiento por separado de EMETRA, la PMT y Héctor Flores (y de lo que no es de ellos)
  const dirigidos = (await query(`SELECT dirigido, COUNT(*)::int AS total,
      SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
      SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos,
      SUM(CASE WHEN municipio IS NOT NULL THEN 1 ELSE 0 END)::int AS fuera
    FROM menciones WHERE ${f} AND dirigido IS NOT NULL GROUP BY 1`)).rows;
  const porDirigido = ORDEN_DIRIGIDOS
    .filter(k => !(k === 'hector_flores' && mencionaOculta('Héctor Flores', ocultas)))
    .map(k => { const r = dirigidos.find(x => x.dirigido === k) || { total: 0, positivos: 0, negativos: 0, fuera: 0 };
      const o = r.positivos + r.negativos;
      return { clave: k, nombre: NOMBRE_DIRIGIDO[k], total: r.total, positivos: r.positivos, negativos: r.negativos, neutros: r.total - o,
        pctPositivo: pct(r.positivos, r.total), pctNegativo: pct(r.negativos, r.total), aceptacion: o >= 5 ? pct(r.positivos, o) : null, fueraCapital: r.fuera }; });

  return { dias, culpables, enojo: { promedio: enojoTotal.promedio, negativos: enojoTotal.n, fuertes: enojoTotal.fuertes, porSemana: enojo },
    emociones: { total: emocionesTotal, porSemana: emocionesSemana }, concentracion, molestia, porDirigido,
    defensores: { comentarios: def.n, cuentas: defensores.map(d => ({ autor: d.autor, red: d.red, n: d.n })), ejemplos: filtrarPorTexto(ejemplosDefensa, 'texto', ocultas) },
    peticiones: { porZona: peticionesZona, frecuentes: peticionesAgrup, recientes: filtrarPorTexto(peticiones, 'texto', ocultas).slice(0, 20) } };
}

// Agrupa textos cortos parecidos (normalizados) y los cuenta
function agruparTextos(lista) {
  const m = new Map();
  for (const t of lista) {
    const k = String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, '').trim();
    if (!k) continue;
    const a = m.get(k) || { texto: t, n: 0 }; a.n++; m.set(k, a);
  }
  return [...m.values()].sort((a, b) => b.n - a.n);
}

// ── Temas que despegan: esta ventana contra la anterior ──
export async function emergentes(dias = 7) {
  const f0 = `${SIN_RUIDO} AND ${condFecha(dias)}`, f1 = `${SIN_RUIDO} AND ${condFecha(dias, 'fecha', dias)}`;
  const contar = async (cond) => {
    const { rows } = await query(`SELECT dolor, tema_ia FROM menciones WHERE ${cond} AND sentimiento <> 'positivo'`);
    const cat = new Map();
    for (const r of rows) { const c = categoriaDe(r.dolor) || (r.tema_ia && r.tema_ia !== 'otro' ? r.tema_ia : null); if (c) cat.set(c, (cat.get(c) || 0) + 1); }
    return cat;
  };
  const a = await contar(f0), b = await contar(f1);
  const temas = [...new Set([...a.keys(), ...b.keys()])].map(t => {
    const actual = a.get(t) || 0, anterior = b.get(t) || 0;
    return { tema: t, actual, anterior, cambio: actual - anterior, crecimiento: anterior ? Math.round((actual - anterior) / anterior * 100) : (actual ? null : 0), nuevo: anterior === 0 && actual > 0 };
  }).filter(x => x.actual >= 3 && x.cambio > 0).sort((x, y) => y.cambio - x.cambio).slice(0, 10);
  // Palabras que crecen
  const textos = async (cond) => (await query(`SELECT texto FROM menciones WHERE ${cond} AND sentimiento='negativo' LIMIT 2000`)).rows.map(r => r.texto);
  const fa = new Map(calcularFrases(await textos(f0), 200).map(x => [x.frase, x.n]));
  const fb = new Map(calcularFrases(await textos(f1), 200).map(x => [x.frase, x.n]));
  const palabras = [...fa.entries()].map(([frase, n]) => ({ frase, actual: n, anterior: fb.get(frase) || 0 }))
    .filter(x => x.actual >= 3 && x.actual >= (x.anterior * 2)).sort((x, y) => (y.actual - y.anterior) - (x.actual - x.anterior)).slice(0, 15);
  return { dias, temas, palabras };
}

// ── ¿Cuándo se queja la gente? (día de la semana × hora, hora de Guatemala) ──
export async function horario(dias) {
  const { rows } = await query(`SELECT EXTRACT(ISODOW FROM fecha AT TIME ZONE 'America/Guatemala')::int AS dia,
      EXTRACT(HOUR FROM fecha AT TIME ZONE 'America/Guatemala')::int AS hora, COUNT(*)::int AS total,
      SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos
    FROM menciones WHERE ${SIN_RUIDO} AND fecha IS NOT NULL AND ${condFecha(dias)} GROUP BY 1,2`);
  const pubs = (await query(`SELECT EXTRACT(ISODOW FROM fecha_hora AT TIME ZONE 'America/Guatemala')::int AS dia,
      EXTRACT(HOUR FROM fecha_hora AT TIME ZONE 'America/Guatemala')::int AS hora, COUNT(*)::int AS posts,
      ROUND(AVG(likes + comentarios + compartidos))::int AS interaccion
    FROM publicaciones WHERE fecha_hora IS NOT NULL AND ${condFecha(dias, 'fecha_hora')} GROUP BY 1,2`)).rows;
  return { celdas: rows, publicaciones: pubs, hayHoraDePublicaciones: pubs.length > 0 };
}

// ── Línea de tiempo con lo que movió el sentimiento ──
export async function lineaTiempo(dias = 30, ocultasIds = []) {
  const f = condFecha(dias);
  const serie = (await query(`SELECT to_char((fecha AT TIME ZONE 'America/Guatemala')::date,'YYYY-MM-DD') AS dia, COUNT(*)::int AS total,
      SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
      SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos,
      SUM(CASE WHEN sentimiento='neutro' THEN 1 ELSE 0 END)::int AS neutros
    FROM menciones WHERE ${SIN_RUIDO} AND fecha IS NOT NULL AND ${f} GROUP BY 1 ORDER BY 1`)).rows;
  // Picos: días con negativos muy por encima de lo normal del periodo
  const negs = serie.map(d => d.negativos);
  const media = negs.reduce((a, x) => a + x, 0) / (negs.length || 1);
  const desv = Math.sqrt(negs.reduce((a, x) => a + (x - media) ** 2, 0) / (negs.length || 1));
  const umbral = Math.max(5, media + 1.5 * desv);
  const eventos = [];
  for (const d of serie) {
    if (d.negativos >= umbral) {
      const top = (await query(`SELECT dolor, COUNT(*)::int AS n FROM menciones WHERE ${SIN_RUIDO} AND sentimiento='negativo'
        AND (fecha AT TIME ZONE 'America/Guatemala')::date = $1::date AND dolor IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 1`, [d.dia])).rows[0];
      eventos.push({ dia: d.dia, tipo: 'pico', titulo: `Pico negativo: ${d.negativos} quejas${top ? ' — sobre todo "' + top.dolor + '"' : ''}` });
    }
  }
  const params = [];
  let condVis = 'TRUE';
  if (ocultasIds.length) { params.push(ocultasIds); condVis = `(a.fuente_id IS NULL OR NOT EXISTS (SELECT 1 FROM fuentes_rss fr WHERE fr.id=a.fuente_id AND fr.entidad_id = ANY($1)))`; }
  const noticias = (await query(`SELECT to_char((publicado AT TIME ZONE 'America/Guatemala')::date,'YYYY-MM-DD') AS dia, titulo, medio, sentimiento_medio, enlace
    FROM menciones_alertas a WHERE publicado IS NOT NULL AND ${condFecha(dias, 'publicado')} AND ${condVis} AND sentimiento_medio IN ('favor','contra','informativo_propio')
    ORDER BY publicado`, params)).rows;
  for (const n of noticias) eventos.push({ dia: n.dia, tipo: 'noticia', postura: n.sentimiento_medio, titulo: `${n.medio || 'Medio'}: ${n.titulo}`, enlace: n.enlace });
  const crisis = (await query(`SELECT to_char((creado_en AT TIME ZONE 'America/Guatemala')::date,'YYYY-MM-DD') AS dia, titulo, severidad FROM alertas_crisis WHERE ${condFecha(dias, 'creado_en')}`)).rows;
  for (const c of crisis) eventos.push({ dia: c.dia, tipo: 'crisis', titulo: c.titulo, severidad: c.severidad });
  const bit = (await query(`SELECT to_char((fecha AT TIME ZONE 'America/Guatemala')::date,'YYYY-MM-DD') AS dia, titulo, tipo AS subtipo, zona FROM bitacora WHERE ${condFecha(dias, 'fecha')}`)).rows;
  for (const b of bit) eventos.push({ dia: b.dia, tipo: 'bitacora', subtipo: b.subtipo, titulo: `${b.titulo}${b.zona ? ' (' + b.zona + ')' : ''}` });
  eventos.sort((a, b) => a.dia.localeCompare(b.dia));
  return { serie, eventos };
}

// Frases/palabras recurrentes (bigramas) en una lista de textos
export function calcularFrases(textos, limite = 25) {
  const stop = new Set(['que','de','la','el','los','las','un','una','y','o','a','en','con','por','para','se','su','sus','lo','le','les','del','al','es','son','no','si','ya','me','mi','te','tu','como','mas','pero','muy','este','esta','eso','esa','hay','han','ha','esta','estan','solo','ni','yo','ellos','nos','porque','cuando','donde','aqui','asi','todo','todos','tienen','hacen','hace','ser','estos','estas','tambien','cada','bien','sino','entonces','ahora','siempre','nada','otro','otra','sobre','desde','hasta','pues','verdad','gente']);
  const conteo = new Map();
  for (const t of textos) {
    const p = String(t).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9ñ ]/g, ' ').split(/\s+/).filter(w => w.length > 3 && !stop.has(w));
    for (let i = 0; i < p.length - 1; i++) { const bi = p[i] + ' ' + p[i + 1]; conteo.set(bi, (conteo.get(bi) || 0) + 1); }
    for (const w of new Set(p)) conteo.set(w, (conteo.get(w) || 0) + 1);
  }
  return [...conteo.entries()].filter(([, v]) => v >= 2).sort((a, b) => b[1] - a[1]).slice(0, limite).map(([frase, n]) => ({ frase, n }));
}

// ── Dolores agrupados en categorías ──
export async function dolores(dias) {
  const { rows } = await query(`SELECT dolor, sentimiento, COUNT(*)::int AS n FROM menciones WHERE ${SIN_RUIDO} AND ${condFecha(dias)} AND dolor IS NOT NULL AND dolor <> '' GROUP BY 1,2`);
  const acum = new Map(); let otros = 0;
  for (const r of rows) {
    const c = categoriaDe(r.dolor);
    if (!c) { otros += r.n; continue; }
    const a = acum.get(c) || { dolor: c, n: 0, positivos: 0, negativos: 0, neutros: 0 };
    a.n += r.n; if (r.sentimiento === 'positivo') a.positivos += r.n; else if (r.sentimiento === 'negativo') a.negativos += r.n; else a.neutros += r.n;
    acum.set(c, a);
  }
  const lista = [...acum.values()].sort((a, b) => b.n - a.n);
  return { categorias: lista, otros };
}

// Filtros de comentarios reutilizables (buscador, exportar, ficha de colonia)
// A quién va dirigido un comentario (análisis versión 3)
export const ORDEN_DIRIGIDOS = ['emetra', 'pmt', 'hector_flores', 'municipalidad', 'gobierno', 'pnc', 'otra_entidad', 'ciudadanos', 'ninguno'];
export const NOMBRE_DIRIGIDO = { emetra: 'EMETRA', pmt: 'PMT', hector_flores: 'Héctor Flores', municipalidad: 'Municipalidad', gobierno: 'Gobierno central',
  pnc: 'PNC', otra_entidad: 'Otras entidades', ciudadanos: 'Otros conductores y vecinos', ninguno: 'A nadie en particular' };
export const ETIQUETAS = { sugerencia: 'Sugerencia', denuncia: 'Denuncia', alerta: 'Alerta o riesgo', consulta: 'Consulta', trafico_sin_censura: 'Tráfico sin censura' };

export function filtroComentarios(q, params) {
  const conds = [SIN_RUIDO, condFecha(q.dias ? parseInt(q.dias) : null)];
  if (q.texto) { params.push(`%${String(q.texto).slice(0, 100)}%`); conds.push(`(texto ILIKE $${params.length} OR autor ILIKE $${params.length} OR resumen ILIKE $${params.length})`); }
  if (q.red) { params.push(q.red); conds.push(`red = $${params.length}`); }
  if (q.sentimiento) { params.push(q.sentimiento); conds.push(`sentimiento = $${params.length}`); }
  if (q.tema) { params.push(q.tema); conds.push(`tema_ia = $${params.length}`); }
  if (q.emocion) { params.push(q.emocion); conds.push(`emocion = $${params.length}`); }
  if (q.zona) conds.push(condZona(q.zona, params));
  if (q.colonia) { params.push(q.colonia); conds.push(`lower(colonia) = lower($${params.length})`); }
  if (q.categoria) conds.push(condCategoria(q.categoria, params));
  if (q.culpable) { params.push(`%${q.culpable}%`); conds.push(`senalado ILIKE $${params.length}`); }
  if (q.peticion === '1') conds.push('es_peticion = true');
  if (q.agente === '1') conds.push('sobre_agente = true');
  if (q.post) { params.push(q.post); conds.push(`post_ref = $${params.length}`); }
  if (q.dirigido && ORDEN_DIRIGIDOS.includes(q.dirigido)) { params.push(q.dirigido); conds.push(`dirigido = $${params.length}`); }
  if (q.etiqueta && ETIQUETAS[q.etiqueta]) { params.push(q.etiqueta); conds.push(`$${params.length} = ANY(COALESCE(etiquetas,'{}'))`); }
  if (q.fuera === '1') conds.push('municipio IS NOT NULL');
  if (q.fuera === '0') conds.push('municipio IS NULL');
  if (q.chapa) { params.push(String(q.chapa)); conds.push(`post_ref IN (SELECT post_ref FROM publicaciones WHERE $${params.length} = ANY(chapas) AND post_ref IS NOT NULL)`); }
  return unir(...conds);
}
