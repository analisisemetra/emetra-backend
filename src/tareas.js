// ─── Tareas automáticas (corren solas mientras el servidor esté encendido) ───
//   Cada minuto:   vincula a quien abrió su enlace de Telegram y aplica los lotes de IA terminados.
//   Cada 15 min:   trae comentarios de las publicaciones recientes y avisa si una se incendia.
//   Cada hora:     noticias RSS → clasificación → aviso de notas críticas → crisis →
//                  sincronización con Meta (comentarios, visualizaciones y seguidores) → Threads
//                  (visualizaciones y seguidores) → análisis con IA pendiente → ubicar lugares.
//   Cada día 7:00: resumen de denuncias nuevas (a cada jefe, solo su zona).
//   Lunes 7:30:    resumen semanal (cada quien ve lo que su usuario puede ver) +
//                  informe PDF y respaldo de la base a los administradores.
import { conPaginas } from './contexto.js';
import { listarPaginas } from './paginas.js';
import { query } from './db.js';
import { leerTodasLasAlertas } from './leer-alertas.js';
import { clasificarAlertasPendientes } from './clasificador-medios.js';
import { resumenAlDia } from './resumen-ejecutivo.js';
import { evaluarCrisis } from './alertas-crisis.js';
import { sincronizar as sincronizarMeta } from './meta.js';
import { sincronizarThreads } from './threads.js';
import { cicloAnalisis, sincronizarDenuncias, marcarRuidoHistorico } from './ingesta.js';
import { analizarPostsPendientes } from './chapas.js';
import { avisar, enviarArchivo, procesarActualizaciones, esc } from './telegram.js';
import { yaAvisado, marcarAvisado } from './ajustes.js';
import { respaldoCompleto } from './respaldo.js';
import { invalidarCache } from './util.js';
import { zonaCanonica } from './zonas-coordenadas.js';
import { revisarIncendios, revisarPicosZona } from './avisos.js';
import { revisarLotes, revisarTrabajosInterrumpidos } from './analisis-lote.js';
import { informePDF } from './informe-pdf.js';
import { anonimizarAntiguos } from './privacidad.js';

function horaGT() {
  const f = new Intl.DateTimeFormat('es-GT', { timeZone: 'America/Guatemala', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false });
  const p = Object.fromEntries(f.formatToParts(new Date()).map(x => [x.type, x.value]));
  return { fecha: `${p.year}-${p.month}-${p.day}`, hora: parseInt(p.hour), minuto: parseInt(p.minute), lunes: /lun/i.test(p.weekday) };
}

async function paso(nombre, fn) {
  try { return await fn(); } catch (e) { console.error(`[${nombre}]`, e.message); return null; }
}

// Avisa de notas de medios críticas nuevas (una sola vez cada una)
async function avisarNotasCriticas() {
  const { rows } = await query(`SELECT id, medio, titulo, enlace, motivo_medio FROM menciones_alertas
    WHERE sentimiento_medio='contra' AND COALESCE(avisada,false)=false AND creado_en >= now() - interval '2 days' ORDER BY publicado LIMIT 10`);
  for (const n of rows) {
    await avisar(`📰 <b>Nota crítica — ${esc(n.medio || 'medio')}</b>\n${esc(n.titulo)}${n.motivo_medio ? `\n<i>${esc(n.motivo_medio)}</i>` : ''}${n.enlace ? `\n${esc(n.enlace)}` : ''}`, 'medios');
    await query(`UPDATE menciones_alertas SET avisada=true WHERE id=$1`, [n.id]);
  }
  // las viejas o no críticas se marcan para no revisarlas otra vez
  await query(`UPDATE menciones_alertas SET avisada=true WHERE COALESCE(avisada,false)=false AND (sentimiento_medio IS NOT NULL AND sentimiento_medio <> 'contra' OR creado_en < now() - interval '2 days')`);
}

// Corre algo viendo solo la página principal (si hay varias páginas)
async function soloPrincipal(fn) {
  const todas = await listarPaginas();
  const p = todas.find(x => x.principal);
  return todas.length > 1 && p ? conPaginas([p.id], fn) : fn();
}

// Evita que dos sincronizaciones con Meta corran a la vez
let metaCorriendo = false;
async function conCandado(fn) {
  if (metaCorriendo) return null;
  metaCorriendo = true;
  try { return await fn(); } finally { metaCorriendo = false; }
}

// Cada 15 minutos: trae lo nuevo de las publicaciones recientes y revisa si alguna se incendia
async function tareaRapida() {
  await paso('META RAPIDA', () => conCandado(() => sincronizarMeta({ dias: 2, rapida: true })));
  await paso('INCENDIOS', revisarIncendios);
}

let horariaCorriendo = false;
export async function tareaHoraria() {
  if (horariaCorriendo) return;
  horariaCorriendo = true;
  try {
    const r = await paso('ALERTAS', leerTodasLasAlertas);
    if (r?.nuevas) console.log(`[ALERTAS] ${r.nuevas} noticias nuevas`);
    await paso('MEDIOS', clasificarAlertasPendientes);
    await paso('AVISO MEDIOS', avisarNotasCriticas);
    await paso('META', () => conCandado(() => sincronizarMeta()));
    await paso('THREADS', () => sincronizarThreads());
    await paso('POSTS', () => analizarPostsPendientes(100));
    await paso('ANALISIS', cicloAnalisis);
    await paso('DENUNCIAS', sincronizarDenuncias);
    // Las alertas de crisis y los resúmenes son de la página principal (EMETRA)
    const cr = await paso('CRISIS', () => soloPrincipal(() => evaluarCrisis(false)));
    if (cr?.generada) console.log('[CRISIS] Nueva alerta:', cr.alerta.titulo);
    await paso('PICOS ZONA', () => soloPrincipal(revisarPicosZona));
    // El resumen ejecutivo se renueva solo una vez al día (de la página principal, últimos 7 días)
    await paso('RESUMEN EJECUTIVO', () => soloPrincipal(() => resumenAlDia()));
    invalidarCache();
  } finally { horariaCorriendo = false; }
}

// Resumen diario de denuncias nuevas (personalizado por persona)
async function resumenDenuncias() {
  const { rows } = await query(`SELECT d.zona, COUNT(*)::int AS n, array_agg(DISTINCT m.dolor) FILTER (WHERE m.dolor IS NOT NULL) AS dolores
    FROM denuncia_estado d JOIN menciones m ON m.id=d.mencion_id
    WHERE m.creado_en >= now() - interval '24 hours' AND d.estado='pendiente' GROUP BY d.zona ORDER BY n DESC`);
  if (!rows.length) return;
  await avisar((usuario) => {
    let lista = rows;
    if (usuario.rol === 'jefe_zona') {
      const mias = (usuario.zonas_asignadas || []).map(z => z.toLowerCase());
      lista = rows.filter(r => mias.includes(String(zonaCanonica(r.zona) || r.zona || '').toLowerCase()));
      if (!lista.length) return null;
    }
    const total = lista.reduce((s, r) => s + r.n, 0);
    const lineas = lista.slice(0, 10).map(r => `• ${esc(r.zona || 'Sin zona')}: ${r.n}${r.dolores?.length ? ' — ' + esc(r.dolores.slice(0, 2).join(', ')) : ''}`).join('\n');
    return `📍 <b>Denuncias nuevas (últimas 24 h)</b>\n${total} denuncia(s) pendiente(s)${usuario.rol === 'jefe_zona' ? ' en tu zona' : ''}:\n${lineas}`;
  }, 'denuncias');
}

// Resumen semanal: cada destinatario recibe solo lo que puede ver
async function resumenSemanal() {
  const { armarInforme } = await import('./rutas/resumen.js');
  await avisar(async (usuario) => {
    const inf = await armarInforme(7, usuario);
    const p = inf.panorama, c = inf.comparativo;
    const flecha = (d) => d == null ? '' : d > 0 ? ` (▲${d})` : d < 0 ? ` (▼${Math.abs(d)})` : ' (=)';
    const dol = inf.dolores.slice(0, 3).map(d => `${d.dolor} (${d.n})`).join(', ') || '—';
    const culp = inf.ciudadania.culpables.slice(0, 3).map(x => `${x.senalado} (${x.n})`).join(', ') || '—';
    const zon = inf.zonas.slice(0, 3).map(z => `${z.zona} (${z.negativos})`).join(', ') || '—';
    return `📊 <b>Resumen semanal — EMETRA Analítica</b>
Comentarios: <b>${p.totalComentarios}</b>${flecha(c?.delta?.comentarios)}
Negativos: <b>${p.sentimiento.negativo}%</b>${flecha(c?.delta?.negativo)} · Positivos: ${p.sentimiento.positivo}%
Lo que más duele: ${esc(dol)}
A quién culpan: ${esc(culp)}
Zonas con más quejas: ${esc(zon)}
Medios: ${inf.medios.total.total} notas, ${inf.medios.total.contra} críticas
Alertas de crisis: ${inf.crisis.length}
Denuncias pendientes: ${p.denunciasPendientes}`;
  }, 'informe');
}

// Informe semanal en PDF: solo a los administradores
async function informeSemanalPDF() {
  const { armarInforme } = await import('./rutas/resumen.js');
  const inf = await armarInforme(7, null);
  const buf = await informePDF(7, inf);
  const f = horaGT().fecha;
  await enviarArchivo(buf, `emetra-informe-semanal-${f}.pdf`, `Informe semanal de EMETRA Analítica (${f}).`, 'informe', { soloAdmin: true });
}

async function respaldoSemanal() {
  const buf = await respaldoCompleto();
  const f = horaGT().fecha;
  // Telegram no acepta archivos de más de 50 MB: si el respaldo creció, se avisa para bajarlo del tablero
  if (buf.length > 45 * 1024 * 1024) {
    await avisar(`💾 <b>Respaldo semanal</b>\nEl respaldo ya pesa ${Math.round(buf.length / 1048576)} MB y Telegram no acepta archivos tan grandes. Descárgalo desde el tablero: Datos → Respaldo → Respaldo completo.`, 'respaldo');
    return;
  }
  await enviarArchivo(buf, `emetra-respaldo-${f}.xlsx`, `Respaldo semanal de EMETRA Analítica (${f}). Guárdalo en un lugar seguro: contiene todos los datos.`, 'respaldo');
}

async function tareasProgramadas() {
  const t = horaGT();
  // De madrugada: lo que cumple 3 años se anonimiza (lo promete la política de privacidad)
  if (t.hora === 3 && !(await yaAvisado('anonimizar-' + t.fecha))) {
    await marcarAvisado('anonimizar-' + t.fecha);
    await paso('ANONIMIZAR', anonimizarAntiguos);
  }
  if (t.hora === 7 && !(await yaAvisado('denuncias-' + t.fecha))) {
    await marcarAvisado('denuncias-' + t.fecha);
    await paso('DENUNCIAS DIARIAS', () => soloPrincipal(resumenDenuncias));
  }
  if (t.lunes && (t.hora > 7 || (t.hora === 7 && t.minuto >= 30)) && t.hora < 12 && !(await yaAvisado('semanal-' + t.fecha))) {
    await marcarAvisado('semanal-' + t.fecha);
    await paso('RESUMEN SEMANAL', () => soloPrincipal(resumenSemanal));
    await paso('INFORME PDF', () => soloPrincipal(informeSemanalPDF));
    await paso('RESPALDO SEMANAL', respaldoSemanal);
  }
}

// Una vez al arrancar: poner al día lo que quedó pendiente de versiones anteriores
export async function tareasDeArranque() {
  await paso('TRABAJOS INTERRUMPIDOS', revisarTrabajosInterrumpidos);
  await paso('RUIDO', async () => { for (let i = 0; i < 20; i++) { const r = await marcarRuidoHistorico(); if (!r.revisados) break; } });
  await paso('DENUNCIAS', sincronizarDenuncias);
  await paso('MEDIOS', clasificarAlertasPendientes);
  await paso('RESUMEN EJECUTIVO', () => soloPrincipal(() => resumenAlDia()));
}

export function iniciarTareas() {
  setInterval(() => paso('TELEGRAM', procesarActualizaciones), 60 * 1000);
  setInterval(() => paso('LOTES IA', revisarLotes), 60 * 1000);
  setInterval(tareaRapida, 15 * 60 * 1000);
  setInterval(() => paso('PROGRAMADAS', tareasProgramadas), 5 * 60 * 1000);
  setInterval(tareaHoraria, 60 * 60 * 1000);
  setTimeout(tareaHoraria, 2 * 60 * 1000); // una primera vuelta poco después de arrancar
}
