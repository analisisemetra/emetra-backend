// ─── Avisos inmediatos por Telegram ───
//   Publicación que se incendia → 15 o más comentarios en contra en su primera hora (se revisa cada 15 min).
//   Pico en una zona           → el triple de quejas de lo normal en 24 horas, con mínimo 5 (al jefe de esa zona).
//   Palabras graves            → atropellado, muerto, fallecido, golpeó, agredió, video, soborno, mordida.
// Los números y las palabras se pueden cambiar en Ajustes.
import { query } from './db.js';
import { obtener, yaAvisado, marcarAvisado } from './ajustes.js';
import { avisar, esc } from './telegram.js';
import { zonaCanonica } from './zonas-coordenadas.js';
import { listarPaginas } from './paginas.js';

const sinAcentos = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const corto = (t, n = 160) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };

async function nombrePagina(id) {
  const todas = await listarPaginas();
  const p = todas.find(x => x.id === id);
  return p && !p.principal && todas.length > 1 ? ` · ${esc(p.nombre)}` : '';
}

// Expresión para las palabras graves: cada palabra acepta sus variantes (muerto/muerta/muertos)
async function expresionGraves(texto = null) {
  const lista = String(texto ?? await obtener('avisos.palabras')).split(',').map(p => sinAcentos(p).trim()).filter(p => p.length >= 3);
  if (!lista.length) return null;
  const raices = lista.map(p => (p.length > 5 ? p.slice(0, -1) : p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(^|[^a-z0-9])(${raices.join('|')})[a-z]{0,3}(?![a-z0-9])`, 'i');
}

// Se llama al guardar comentarios nuevos que llegan de Meta
export async function revisarPalabrasGraves(nuevos) {
  const re = await expresionGraves();
  if (!re) return 0;
  // Solo comentarios de las últimas 3 horas: al conectar una página (o tras una pausa) llegan
  // comentarios de días atrás, y avisar de esos ya no sirve y llenaría Telegram.
  const limite = Date.now() - 3 * 3600e3;
  const recientes = nuevos.filter(c => c.fecha && new Date(c.fecha).getTime() >= limite);
  const graves = recientes.map(c => ({ c, m: sinAcentos(c.texto).match(re) })).filter(x => x.m);
  if (!graves.length) return 0;
  const porPagina = new Map();
  for (const g of graves) { const k = g.c.pagina_id || 0; if (!porPagina.has(k)) porPagina.set(k, []); porPagina.get(k).push(g); }
  for (const [paginaId, lista] of porPagina) {
    const extra = await nombrePagina(paginaId);
    const lineas = lista.slice(0, 5).map(({ c, m }) => `• «${esc(corto(c.texto))}»\n  <i>${esc(c.red || '')} · ${esc(c.autor || 'anónimo')} · palabra: ${esc(m[2])}</i>${c.permalink ? `\n  ${esc(c.permalink)}` : ''}`);
    const mas = lista.length > 5 ? `\n…y ${lista.length - 5} más.` : '';
    await avisar(`🚨 <b>Comentario con palabras graves${extra}</b>\n${lineas.join('\n')}${mas}`, 'urgentes', { paginaId: paginaId || null });
  }
  return graves.length;
}

// Cada 15 minutos: publicaciones de las últimas 24 horas con muchas quejas en su primera hora
export async function revisarIncendios() {
  const umbral = parseInt(await obtener('avisos.incendio')) || 15;
  const { rows } = await query(`SELECT p.post_ref, p.red, p.texto, p.enlace, p.fecha_hora, p.pagina_id,
      COUNT(m.id) FILTER (WHERE m.sentimiento='negativo')::int AS negativos, COUNT(m.id)::int AS total
    FROM publicaciones p JOIN menciones m ON m.post_ref = p.post_ref
    WHERE p.fecha_hora >= now() - interval '24 hours' AND COALESCE(m.es_ruido,false)=false
      AND m.fecha <= p.fecha_hora + interval '1 hour'
    GROUP BY p.post_ref, p.red, p.texto, p.enlace, p.fecha_hora, p.pagina_id
    HAVING COUNT(m.id) FILTER (WHERE m.sentimiento='negativo') >= $1`, [umbral]);
  let enviados = 0;
  for (const p of rows) {
    const marca = 'incendio-' + p.post_ref;
    if (await yaAvisado(marca)) continue;
    await marcarAvisado(marca);
    const extra = await nombrePagina(p.pagina_id);
    await avisar(`🔥 <b>Publicación que se incendia${extra}</b>\n${p.negativos} comentarios en contra (de ${p.total}) en su primera hora.\n«${esc(corto(p.texto, 200))}»${p.enlace ? `\n${esc(p.enlace)}` : ''}`,
      'urgentes', { paginaId: p.pagina_id });
    enviados++;
  }
  return { enviados };
}

// Cada hora: zonas con el triple de quejas de lo normal en 24 horas (página principal)
export async function revisarPicosZona() {
  const factor = parseFloat(await obtener('avisos.pico_factor')) || 3;
  const minimo = parseInt(await obtener('avisos.pico_minimo')) || 5;
  const { rows } = await query(`SELECT zona,
      COUNT(*) FILTER (WHERE fecha >= now() - interval '24 hours')::int AS hoy,
      COUNT(*) FILTER (WHERE fecha < now() - interval '24 hours' AND fecha >= now() - interval '29 days')::int AS antes,
      array_agg(DISTINCT dolor) FILTER (WHERE dolor IS NOT NULL AND fecha >= now() - interval '24 hours') AS dolores
    FROM menciones WHERE sentimiento='negativo' AND COALESCE(es_ruido,false)=false AND zona IS NOT NULL
      AND fecha >= now() - interval '29 days' GROUP BY zona`);
  // Agrupa "zona 5" y "Zona 05" como la misma zona
  const zonas = new Map();
  for (const r of rows) {
    const z = zonaCanonica(r.zona); if (!z) continue;
    const a = zonas.get(z) || { zona: z, hoy: 0, antes: 0, dolores: new Set() };
    a.hoy += r.hoy; a.antes += r.antes; (r.dolores || []).forEach(d => a.dolores.add(d)); zonas.set(z, a);
  }
  const hoyGT = new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);
  const picos = [...zonas.values()].filter(z => {
    const normal = z.antes / 28;  // promedio diario de las 4 semanas anteriores
    return z.hoy >= minimo && z.hoy >= factor * Math.max(normal, 1 / factor);
  });
  let enviados = 0;
  for (const z of picos) {
    const marca = `pico-${z.zona}-${hoyGT}`;
    if (await yaAvisado(marca)) continue;
    await marcarAvisado(marca);
    const normal = Math.round(z.antes / 28 * 10) / 10;
    const texto = `📍 <b>Pico de quejas en ${esc(z.zona)}</b>\n${z.hoy} quejas en las últimas 24 horas (lo normal es ${normal} al día).${z.dolores.size ? `\nLo que más reclaman: ${esc([...z.dolores].slice(0, 3).join(', '))}` : ''}`;
    await avisar((u) => {
      if (u.rol !== 'jefe_zona') return texto;
      const mias = (u.zonas_asignadas || []).map(x => String(zonaCanonica(x) || x).toLowerCase());
      return mias.includes(z.zona.toLowerCase()) ? texto : null; // el jefe solo recibe su zona
    }, 'zona');
    enviados++;
  }
  return { picos: picos.length, enviados };
}

// Prueba: cuántos avisos habrían salido en los últimos 30 días con las palabras actuales (o con otras)
export async function probarPalabras(texto) {
  const re = await expresionGraves(texto);
  if (!re) return { dias: 30, total: 0, porDia: 0, palabras: [] };
  const { rows } = await query(`SELECT texto FROM menciones WHERE origen='meta' AND NOT COALESCE(de_la_pagina,false) AND fecha >= now() - interval '30 days'`);
  const conteo = new Map();
  let total = 0;
  const reGlobal = new RegExp(re.source, 'gi');
  for (const r of rows) {
    const t = sinAcentos(r.texto);
    if (!re.test(t)) continue;
    total++;
    for (const m of t.matchAll(reGlobal)) conteo.set(m[2], (conteo.get(m[2]) || 0) + 1);
  }
  return { dias: 30, comentarios: rows.length, total, porDia: Math.round(total / 30 * 10) / 10,
    palabras: [...conteo.entries()].sort((a, b) => b[1] - a[1]).map(([palabra, n]) => ({ palabra, n })) };
}
