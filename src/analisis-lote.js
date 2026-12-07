// ─── Análisis en lote con descuento ───
// Para trabajos grandes que no tienen prisa (el historial desde enero, o volver a analizar
// los comentarios viejos con la versión nueva del análisis) se usa el modo "lote" de Claude:
// cuesta la mitad y responde en minutos u horas. Siempre con un presupuesto aprobado por el
// administrador, aparte del tope mensual. Los comentarios del día se siguen analizando al momento.
import { query } from './db.js';
import { LOTE, promptComentarios, interpretarRespuesta, hayApiKey, LARGO_PUBLICACION } from './clasificador-ia.js';
import { procesarPendientes } from './ingesta.js';
import { aplicarClasificacion, sincronizarDenuncias, VERSION_ANALISIS } from './ingesta.js';
import { lotesDisponibles, enviarLote, consultarLote, configuracion, precioDe } from './ia.js';
import { obtenerJSON, guardar } from './ajustes.js';
import { avisar } from './telegram.js';
import { invalidarCache } from './util.js';

const SALIDA_POR_PETICION = 2600;   // tokens de respuesta estimados por cada 20 comentarios (con margen)
const PETICIONES_POR_LOTE = 500;
const MARGEN_REAL = 1.15;           // el costo real aprendido se usa con 15% de margen

// Qué comentarios entran en cada tipo de trabajo
const CONDICION = {
  pendientes: `analizado=false AND COALESCE(clasificado_por,'') <> 'en_lote'`,
  reanalisis: `COALESCE(es_ruido,false)=false AND clasificado_por='ia' AND COALESCE(analisis_version,1) < ${VERSION_ANALISIS}`,
};
const NOMBRE = { pendientes: 'Análisis del historial', reanalisis: 'Nuevo análisis de comentarios anteriores' };

// ── Costo real aprendido ──
// La estimación teórica se quedaba corta (se gastaba más de lo aprobado). Cada lote terminado
// guarda lo que de verdad costó cada comentario con ese modelo, y las estimaciones usan el mayor
// de los dos (el real con margen), así el presupuesto aprobado se respeta.
export async function costoRealPorComentario() {
  const { modelo } = await configuracion('clasificar');
  const v = Number((await obtenerJSON('ia.costo_real_lote', {}))[modelo]);
  return v > 0 ? v * MARGEN_REAL : null;
}
async function registrarCostoReal(costo, comentarios) {
  if (!(costo > 0) || !(comentarios > 0)) return;
  const { modelo } = await configuracion('clasificar');
  const todos = await obtenerJSON('ia.costo_real_lote', {});
  const nuevo = costo / comentarios;
  todos[modelo] = todos[modelo] > 0 ? todos[modelo] * 0.5 + nuevo * 0.5 : nuevo;
  await guardar('ia.costo_real_lote', JSON.stringify(todos));
}

// Costo de una petición según el largo REAL de su texto (no un promedio fijo)
async function tarifa(conDescuento) {
  const { modelo } = await configuracion('clasificar');
  const [pin, pout] = await precioDe(modelo);
  const base = (await promptComentarios([])).length;
  const factor = conDescuento ? 0.5 : 1;
  const real = conDescuento ? await costoRealPorComentario() : null;
  const teorico = (caracteres) => ((base + caracteres) / 3.5 * pin + SALIDA_POR_PETICION * pout) / 1e6 * factor;
  // (caracteres del grupo, cuántos comentarios trae)
  return (caracteres, comentarios = LOTE) => Math.max(teorico(caracteres), real ? real * comentarios : 0);
}
// Cada comentario entra al prompt con su número y hasta 400 caracteres; cada publicación distinta, una vez
const largoEnPrompt = (t) => Math.min(400, String(t || '').replace(/\s+/g, ' ').length) + 10;
const largoGrupo = (grupo) => grupo.reduce((s, g) => s + largoEnPrompt(g.texto), 0)
  + [...new Set(grupo.filter(g => g.post).map(g => g.post))].reduce((s, p) => s + Math.min(LARGO_PUBLICACION, p.length) + 10, 0);

// Comentarios de un trabajo, con el texto de su publicación (para dar contexto a la IA). Van agrupados
// por publicación (las más recientes primero) para que cada publicación se mande una sola vez.
const SELECT_CON_PUBLICACION = (condicion) => `SELECT m.id, m.texto,
    (SELECT p.texto FROM publicaciones p WHERE p.post_ref = m.post_ref AND p.texto <> '' LIMIT 1) AS post
  FROM menciones m WHERE ${condicion}
  ORDER BY MAX(m.fecha) OVER (PARTITION BY m.post_ref) DESC NULLS LAST, m.post_ref NULLS LAST, m.id`;

export async function estimarAnalisis(alcance) {
  if (!CONDICION[alcance]) throw new Error('Tipo de análisis desconocido.');
  const { rows: [r] } = await query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(LEAST(400, length(texto)) + 10), 0)::bigint AS caracteres,
      COUNT(DISTINCT post_ref)::int AS publicaciones FROM menciones WHERE ${CONDICION[alcance]}`);
  const conDescuento = await lotesDisponibles();
  const peticiones = Math.ceil(r.n / LOTE);
  const costoDe = await tarifa(conDescuento);
  const caracteres = Number(r.caracteres) + r.publicaciones * (LARGO_PUBLICACION + 10);
  // costo = peticiones × (prompt base + salida) + el texto real de comentarios y publicaciones
  const teorico = peticiones ? peticiones * costoDe(0, 0) + (costoDe(caracteres, 0) - costoDe(0, 0)) : 0;
  const real = conDescuento ? await costoRealPorComentario() : null;
  const costo = Math.max(teorico, real ? real * r.n : 0);
  const corriendo = await trabajoEnCurso(alcance);
  return { alcance, nombre: NOMBRE[alcance], comentarios: r.n, costoEstimado: Math.round(costo * 100) / 100, conDescuento,
    conCostoReal: !!real, enCurso: corriendo ? corriendo.datos : null };
}

// ¿Ya hay un análisis en lote de este tipo corriendo? (para no mandar ni cobrar lo mismo dos veces)
async function trabajoEnCurso(alcance) {
  const { rows } = await query(`SELECT id, datos FROM trabajos WHERE tipo='analisis_lote' AND estado='corriendo' AND datos->>'alcance' = $1 ORDER BY id DESC LIMIT 1`, [alcance]);
  return rows[0] || null;
}

async function actualizar(id, cambios, estado) {
  await query(`UPDATE trabajos SET datos = datos || $1::jsonb, estado=COALESCE($2, estado), actualizado_en=now() WHERE id=$3`,
    [JSON.stringify(cambios), estado || null, id]);
}

// Arranca un trabajo. Devuelve el id del trabajo.
export async function iniciarAnalisis({ alcance, presupuesto, usuario, pagina = null, importacion = null }) {
  if (!(await hayApiKey())) throw new Error('No hay IA configurada (Ajustes → APIs e IA).');
  if (!CONDICION[alcance]) throw new Error('Tipo de análisis desconocido.');
  // Los pendientes que ya van en un lote quedan apartados ('en_lote'), así que otro lote de pendientes
  // no los cobra dos veces y puede correr a la vez (por ejemplo, dos importaciones seguidas).
  // El reanálisis no aparta nada: ese sí debe esperar a que termine el anterior.
  if (alcance === 'reanalisis' && await trabajoEnCurso(alcance)) throw new Error('Ya hay un análisis en lote de este tipo en curso. Espera a que termine (te avisa por Telegram) antes de lanzar otro.');
  const { rows: [t] } = await query(`INSERT INTO trabajos (tipo, estado, datos, creado_por) VALUES ('analisis_lote','corriendo',$1,$2) RETURNING id`,
    [JSON.stringify({ alcance, nombre: NOMBRE[alcance], presupuesto, pagina, importacion, enviados: 0, aplicados: 0, gastado: 0, fase: 'preparando', inicio: new Date().toISOString() }), usuario]);

  // Sin Claude no hay lotes: se analiza con la llamada normal, deteniéndose al llegar al presupuesto aprobado
  if (!(await lotesDisponibles())) {
    if (alcance === 'reanalisis') {
      await actualizar(t.id, { fase: 'no disponible' }, 'error');
      throw new Error('El análisis con descuento solo está disponible con Claude. Cambia la IA de «clasificar» a Claude en Ajustes.');
    }
    await query(`UPDATE menciones SET clasificado_por='basico' WHERE clasificado_por='historial'`);
    analizarSinLote(t.id, presupuesto)
      .catch(e => actualizar(t.id, { fase: 'error', error: e.message }, 'error'));
    return t.id;
  }

  // Se toman los comentarios (los más recientes primero) mientras el costo estimado con su largo real
  // quepa en el presupuesto aprobado.
  const costoDe = await tarifa(true);
  const { rows: todos } = await query(SELECT_CON_PUBLICACION(CONDICION[alcance]));
  const grupos = [];
  let estimado = 0;
  for (let j = 0; j < todos.length; j += LOTE) {
    const grupo = todos.slice(j, j + LOTE);
    const c = costoDe(largoGrupo(grupo), grupo.length);
    if (estimado + c > presupuesto) break;
    estimado += c; grupos.push(grupo);
  }
  const rows = grupos.flat();
  if (!rows.length) {
    await query(`UPDATE menciones SET clasificado_por='basico' WHERE clasificado_por='historial'`);
    await actualizar(t.id, { fase: 'terminado', mensaje: 'No había comentarios para analizar (o el presupuesto no alcanzó).' }, 'terminado');
    return t.id;
  }
  await actualizar(t.id, { estimado: Math.round(estimado * 100) / 100, total: rows.length, quedanFuera: todos.length - rows.length });
  // Los pendientes quedan apartados para que el análisis de cada hora no los cobre dos veces
  if (alcance === 'pendientes') {
    await query(`UPDATE menciones SET clasificado_por='en_lote' WHERE id = ANY($1)`, [rows.map(r => r.id)]);
    // Lo que no alcanzó el presupuesto vuelve a la cola normal (dentro del tope mensual)
    await query(`UPDATE menciones SET clasificado_por='basico' WHERE clasificado_por='historial'`);
  }

  let enviados = 0;
  try {
    const porLote = PETICIONES_POR_LOTE;
    for (let i = 0; i < grupos.length; i += porLote) {
      const tramo = grupos.slice(i, i + porLote);
      const peticiones = [];
      for (let j = 0; j < tramo.length; j++) {
        peticiones.push({ id: `t${t.id}-${i + j}`, prompt: await promptComentarios(tramo[j].map(g => ({ texto: g.texto, post: g.post }))), maxTokens: 4000, ids: tramo[j].map(g => g.id) });
      }
      const idLote = await enviarLote('clasificar', peticiones);
      for (const p of peticiones) await query(`INSERT INTO lotes_ia (trabajo_id, lote, custom_id, ids) VALUES ($1,$2,$3,$4)`, [t.id, idLote, p.id, p.ids]);
      enviados += tramo.reduce((s, g) => s + g.length, 0);
      await actualizar(t.id, { enviados, fase: 'en proceso' });
    }
  } catch (e) {
    if (alcance === 'pendientes') await query(`UPDATE menciones SET clasificado_por='basico' WHERE clasificado_por='en_lote' AND id = ANY($1)`, [rows.slice(enviados).map(r => r.id)]);
    await actualizar(t.id, { fase: enviados ? 'en proceso' : 'error', error: e.message }, enviados ? null : 'error');
    if (!enviados) throw e;
  }
  return t.id;
}

// Sin lotes (ChatGPT o Grok): se analiza por tandas y se para al llegar al presupuesto
async function analizarSinLote(id, presupuesto) {
  const inicio = new Date();
  let aplicados = 0, gastado = 0;
  await actualizar(id, { fase: 'en proceso' });
  while (gastado < presupuesto) {
    const r = await procesarPendientes({ limite: 100, fueraDeTope: true });
    aplicados += r.analizados || 0;
    const { rows: [g] } = await query(`SELECT COALESCE(SUM(costo),0)::float AS c FROM uso_ia WHERE fuera_de_tope AND creado_en >= $1`, [inicio]);
    gastado = g.c;
    await actualizar(id, { aplicados, gastado: Math.round(gastado * 100) / 100 });
    if (r.sinIA || !r.analizados) break;
  }
  await actualizar(id, { fase: gastado >= presupuesto ? 'terminado (se llegó al presupuesto)' : 'terminado' }, 'terminado');
  await avisar(`✅ <b>EMETRA Analítica</b>\nAnálisis terminado: ${aplicados} comentarios por $${gastado.toFixed(2)}${gastado >= presupuesto ? ' (se llegó al presupuesto aprobado; lo que falta se analiza poco a poco dentro del tope mensual)' : ''}.`, 'gasto');
}

// Al arrancar el servidor: los trabajos que quedaron "corriendo" por un reinicio se cierran o se avisan
export async function revisarTrabajosInterrumpidos() {
  // Lotes ya enviados a Claude siguen vivos (se aplican solos); los que no tienen lotes pendientes se cierran
  await query(`UPDATE trabajos t SET estado='terminado', datos = datos || '{"fase":"terminado"}'::jsonb, actualizado_en=now()
    WHERE tipo='analisis_lote' AND estado='corriendo' AND EXISTS (SELECT 1 FROM lotes_ia l WHERE l.trabajo_id=t.id)
      AND NOT EXISTS (SELECT 1 FROM lotes_ia l WHERE l.trabajo_id=t.id AND l.estado='enviado')`);
  const { rows } = await query(`UPDATE trabajos t SET estado='error', error='Se interrumpió porque el servidor se reinició.', actualizado_en=now()
    WHERE estado='corriendo' AND (tipo <> 'analisis_lote' OR NOT EXISTS (SELECT 1 FROM lotes_ia l WHERE l.trabajo_id=t.id))
    RETURNING tipo, datos`);
  if (!rows.length) return;
  const { rows: [h] } = await query(`SELECT COUNT(*)::int AS n FROM menciones WHERE clasificado_por='historial'`);
  await avisar(`⚠️ <b>EMETRA Analítica</b>\nUn reinicio del servidor interrumpió: ${rows.map(r => r.datos?.nombre || (r.tipo === 'historial_meta' ? 'importación del historial' : r.tipo)).join(', ')}.${h.n ? `\n${h.n} comentarios importados esperan su análisis: Datos → Volver a analizar con IA → «Solo pendientes».` : ''}\nPuedes volver a lanzarlo; lo ya guardado no se repite.`, 'fallas');
}

// Cada minuto: aplica los lotes que la IA ya terminó
let revisando = false;
export async function revisarLotes() {
  if (revisando) return { aplicados: 0 };
  revisando = true;
  let aplicados = 0;
  try {
    const { rows: lotes } = await query(`SELECT lote, MIN(trabajo_id) AS trabajo FROM lotes_ia WHERE estado='enviado' GROUP BY lote`);
    for (const l of lotes) {
      const r = await consultarLote('clasificar', l.lote);
      if (!r.terminado) continue;
      const porId = new Map(r.resultados.map(x => [x.id, x]));
      const { rows: peticiones } = await query(`SELECT id, custom_id, ids FROM lotes_ia WHERE lote=$1 AND estado='enviado'`, [l.lote]);
      let enEste = 0;
      for (const p of peticiones) {
        const res = porId.get(p.custom_id);
        let clas = null;
        if (res?.ok) { try { clas = interpretarRespuesta(res.texto, p.ids.length); } catch { clas = null; } }
        if (clas) for (let j = 0; j < p.ids.length; j++) { if (await aplicarClasificacion(p.ids[j], clas[j])) enEste++; }
        else await query(`UPDATE menciones SET clasificado_por='basico' WHERE clasificado_por IN ('en_lote','historial') AND id = ANY($1)`, [p.ids]); // vuelve a la cola normal
        await query(`UPDATE lotes_ia SET estado=$1 WHERE id=$2`, [clas ? 'aplicado' : 'fallido', p.id]);
      }
      aplicados += enEste;
      // Lo que de verdad costó cada comentario: sirve para que la próxima estimación no se quede corta
      try { await registrarCostoReal(r.costo, peticiones.reduce((s, p) => s + p.ids.length, 0)); } catch (e) { console.error('[LOTES] costo real:', e.message); }
      const { rows: [tr] } = await query(`SELECT datos FROM trabajos WHERE id=$1`, [l.trabajo]);
      const d = tr?.datos || {};
      await actualizar(l.trabajo, { aplicados: (d.aplicados || 0) + enEste, gastado: Math.round(((d.gastado || 0) + r.costo) * 100) / 100 });
      const { rows: [quedan] } = await query(`SELECT COUNT(*)::int AS n FROM lotes_ia WHERE trabajo_id=$1 AND estado='enviado'`, [l.trabajo]);
      if (!quedan.n) {
        await actualizar(l.trabajo, { fase: 'terminado' }, 'terminado');
        const { rows: [fin] } = await query(`SELECT datos FROM trabajos WHERE id=$1`, [l.trabajo]);
        await avisar(`✅ <b>EMETRA Analítica</b>\n${fin.datos.nombre} terminado: ${fin.datos.aplicados} comentarios analizados por $${(fin.datos.gastado || 0).toFixed(2)} (con descuento).`, 'gasto');
      }
    }
    if (aplicados) { await sincronizarDenuncias(); invalidarCache(); }
  } finally { revisando = false; }
  return { aplicados };
}
