// ─── Capa única para hablar con cualquier IA (Claude, ChatGPT o Grok) ───
// Todo el sistema pide "clasificar" o "redactar" a esta capa, y ella decide qué
// proveedor y modelo usar según lo que el administrador eligió en el panel.
// También lleva la cuenta de cuánto se gasta y respeta el tope mensual.
import { query } from './db.js';
import { obtener, obtenerJSON, yaAvisado, marcarAvisado } from './ajustes.js';
import { avisar } from './telegram.js';
import { mesGT } from './zona-horaria.js';

export const PROVEEDORES = {
  anthropic: { nombre: 'Claude (Anthropic)', llave: 'ia.anthropic.key' },
  openai:    { nombre: 'ChatGPT (OpenAI)',   llave: 'ia.openai.key' },
  xai:       { nombre: 'Grok (xAI)',         llave: 'ia.xai.key' },
};

// Precios conocidos en USD por millón de tokens [entrada, salida].
// Para modelos que no estén aquí, el administrador puede escribir el precio en el panel.
// (Precios publicados por Anthropic; Haiku 5.5 con prompts de hasta 100 mil tokens, que es nuestro caso.)
const PRECIOS_BASE = {
  'claude-haiku-5-5': [0.10, 0.50],
  'claude-haiku-4-5': [1, 5],
  'claude-haiku-4-5-20251001': [1, 5],
  'claude-sonnet-5-5': [2, 10],
  'claude-sonnet-4-6': [3, 15],
};

export class ErrorTope extends Error {}

export async function precioDe(modelo) {
  const propios = await obtenerJSON('ia.precios', {});
  if (propios[modelo]) return propios[modelo];
  if (PRECIOS_BASE[modelo]) return PRECIOS_BASE[modelo];
  const parecido = Object.keys(PRECIOS_BASE).find(k => modelo.startsWith(k));
  return parecido ? PRECIOS_BASE[parecido] : [3, 15]; // desconocido: se asume caro, para no quedarse corto
}

export async function gastoDelMes() {
  const { rows } = await query(`SELECT COALESCE(SUM(costo),0)::float AS c, COUNT(*)::int AS n FROM uso_ia
    WHERE creado_en >= date_trunc('month', now() AT TIME ZONE 'America/Guatemala') AT TIME ZONE 'America/Guatemala'
      AND COALESCE(fuera_de_tope,false) = false`);
  return { costo: rows[0].c, llamadas: rows[0].n };
}

export async function configuracion(tarea) {
  const proveedor = await obtener(`ia.${tarea}.proveedor`);
  const modelo = await obtener(`ia.${tarea}.modelo`);
  const llave = PROVEEDORES[proveedor] ? await obtener(PROVEEDORES[proveedor].llave) : null;
  return { proveedor, modelo, llave };
}

// ¿Hay alguna IA lista para esta tarea?
export async function hayIA(tarea = 'clasificar') {
  const c = await configuracion(tarea);
  return !!(c.llave && c.modelo);
}

async function revisarTope(costoEstimado = 0) {
  const tope = parseFloat(await obtener('ia.tope_mensual')) || 20;
  const { costo } = await gastoDelMes();
  const mes = mesGT();
  if (costo + costoEstimado >= tope) {
    if (!(await yaAvisado('tope100-' + mes))) {
      await marcarAvisado('tope100-' + mes);
      await avisar(`⛔ <b>EMETRA Analítica</b>\nSe alcanzó el tope mensual de IA ($${tope}). El análisis automático de comentarios quedó en pausa hasta que subas el tope en Ajustes o empiece el próximo mes.`, 'gasto');
    }
    throw new ErrorTope(`Se alcanzó el tope mensual de IA ($${tope}).`);
  }
  if (costo >= tope * 0.8 && !(await yaAvisado('tope80-' + mes))) {
    await marcarAvisado('tope80-' + mes);
    await avisar(`⚠️ <b>EMETRA Analítica</b>\nYa se usó el 80% del tope mensual de IA: $${costo.toFixed(2)} de $${tope}.`, 'gasto');
  }
}

async function llamarProveedor({ proveedor, modelo, llave }, prompt, maxTokens) {
  if (proveedor === 'anthropic') {
    const r = await fetch((process.env.EMETRA_IA_BASE_URL || 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': llave, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: modelo, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(`Claude respondió ${r.status}: ${d?.error?.message || ''}`.slice(0, 300)); e.status = r.status; throw e; }
    return {
      texto: (d.content || []).map(b => b.text || '').join(''),
      entrada: d.usage?.input_tokens || 0, salida: d.usage?.output_tokens || 0,
    };
  }
  if (proveedor === 'openai' || proveedor === 'xai') {
    const url = proveedor === 'openai' ? 'https://api.openai.com/v1/chat/completions' : 'https://api.x.ai/v1/chat/completions';
    const cuerpo = { model: modelo, messages: [{ role: 'user', content: prompt }] };
    if (proveedor === 'openai') cuerpo.max_completion_tokens = maxTokens; else cuerpo.max_tokens = maxTokens;
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${llave}` },
      body: JSON.stringify(cuerpo),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(`${PROVEEDORES[proveedor].nombre} respondió ${r.status}: ${d?.error?.message || ''}`.slice(0, 300)); e.status = r.status; throw e; }
    return {
      texto: d.choices?.[0]?.message?.content || '',
      entrada: d.usage?.prompt_tokens || 0, salida: d.usage?.completion_tokens || 0,
    };
  }
  throw new Error('Proveedor de IA desconocido: ' + proveedor);
}

// Llamada principal. tarea: 'clasificar' (barato, masivo) o 'redactar' (resúmenes, alertas).
// opciones.fueraDeTope: para el historial que el administrador aprobó aparte.
export async function llamarIA({ tarea, prompt, maxTokens = 1500, fueraDeTope = false }) {
  const conf = await configuracion(tarea);
  if (!conf.llave) throw new Error(`No hay llave configurada para ${PROVEEDORES[conf.proveedor]?.nombre || conf.proveedor}.`);
  const [pin, pout] = await precioDe(conf.modelo);
  const estimado = ((prompt.length / 3.5) * pin + maxTokens * 0.5 * pout) / 1e6;
  if (!fueraDeTope) await revisarTope(estimado);

  let resp;
  try {
    resp = await llamarProveedor(conf, prompt, maxTokens);
  } catch (e) {
    // Si el modelo de redacción por defecto no existe en esta cuenta, intenta con el anterior
    if (e.status === 404 && conf.proveedor === 'anthropic' && conf.modelo === 'claude-sonnet-5-5') {
      conf.modelo = 'claude-sonnet-4-6';
      resp = await llamarProveedor(conf, prompt, maxTokens);
    } else throw e;
  }
  const [pin2, pout2] = await precioDe(conf.modelo);
  const costo = (resp.entrada * pin2 + resp.salida * pout2) / 1e6;
  await query(`INSERT INTO uso_ia (proveedor, modelo, tarea, tokens_in, tokens_out, costo, fuera_de_tope) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [conf.proveedor, conf.modelo, tarea, resp.entrada, resp.salida, costo, fueraDeTope]);
  return resp.texto;
}

// ── Lotes con descuento (Message Batches de Anthropic: 50% más barato, listos en minutos u horas) ──
// Solo Claude ofrece esto; con ChatGPT o Grok se usa la llamada normal.
const DESCUENTO_LOTE = 0.5;
const baseAnthropic = () => process.env.EMETRA_IA_BASE_URL || 'https://api.anthropic.com';
const cabecerasAnthropic = (llave) => ({ 'Content-Type': 'application/json', 'x-api-key': llave, 'anthropic-version': '2023-06-01' });

export async function lotesDisponibles(tarea = 'clasificar') {
  const c = await configuracion(tarea);
  return c.proveedor === 'anthropic' && !!c.llave;
}
// peticiones: [{ id, prompt, maxTokens }] → id del lote
export async function enviarLote(tarea, peticiones) {
  const c = await configuracion(tarea);
  if (c.proveedor !== 'anthropic') throw new Error('Los lotes con descuento solo están disponibles con Claude.');
  const r = await fetch(baseAnthropic() + '/v1/messages/batches', {
    method: 'POST', headers: cabecerasAnthropic(c.llave),
    body: JSON.stringify({ requests: peticiones.map(p => ({ custom_id: p.id, params: { model: c.modelo, max_tokens: p.maxTokens, messages: [{ role: 'user', content: p.prompt }] } })) }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Claude (lote) respondió ${r.status}: ${d?.error?.message || ''}`.slice(0, 300));
  return d.id;
}
// Estado del lote. Si terminó, devuelve los resultados y registra el gasto (fuera del tope mensual).
export async function consultarLote(tarea, idLote) {
  const c = await configuracion(tarea);
  const r = await fetch(`${baseAnthropic()}/v1/messages/batches/${idLote}`, { headers: cabecerasAnthropic(c.llave) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Claude (lote) respondió ${r.status}: ${d?.error?.message || ''}`.slice(0, 300));
  if (d.processing_status !== 'ended') return { terminado: false, conteo: d.request_counts || null };
  const rr = await fetch(d.results_url, { headers: cabecerasAnthropic(c.llave) });
  const lineas = (await rr.text()).split('\n').filter(Boolean);
  const [pin, pout] = await precioDe(c.modelo);
  let entrada = 0, salida = 0;
  const resultados = lineas.map(l => {
    const x = JSON.parse(l);
    const ok = x.result?.type === 'succeeded';
    const u = x.result?.message?.usage || {};
    entrada += u.input_tokens || 0; salida += u.output_tokens || 0;
    return { id: x.custom_id, ok, texto: ok ? (x.result.message.content || []).map(b => b.text || '').join('') : null };
  });
  const costo = (entrada * pin + salida * pout) / 1e6 * DESCUENTO_LOTE;
  await query(`INSERT INTO uso_ia (proveedor, modelo, tarea, tokens_in, tokens_out, costo, fuera_de_tope) VALUES ($1,$2,$3,$4,$5,$6,true)`,
    [c.proveedor, c.modelo, tarea + ' (lote)', entrada, salida, costo]);
  return { terminado: true, resultados, costo };
}

// Extrae el primer JSON (arreglo u objeto) de la respuesta, aunque venga con texto alrededor
export function extraerJSON(texto) {
  let t = String(texto || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  try { return JSON.parse(t); } catch {}
  const ini = Math.min(...['[', '{'].map(c => { const i = t.indexOf(c); return i < 0 ? Infinity : i; }));
  if (ini === Infinity) throw new Error('La IA no devolvió JSON');
  const cierre = t[ini] === '[' ? ']' : '}';
  const fin = t.lastIndexOf(cierre);
  return JSON.parse(t.slice(ini, fin + 1));
}

// Lista los modelos disponibles de un proveedor (para elegir en el panel y probar la llave)
export async function listarModelos(proveedor) {
  const llave = await obtener(PROVEEDORES[proveedor]?.llave);
  if (!llave) throw new Error('Primero guarda la llave.');
  let url, headers;
  if (proveedor === 'anthropic') { url = (process.env.EMETRA_IA_BASE_URL || 'https://api.anthropic.com') + '/v1/models?limit=100'; headers = { 'x-api-key': llave, 'anthropic-version': '2023-06-01' }; }
  else if (proveedor === 'openai') { url = 'https://api.openai.com/v1/models'; headers = { Authorization: `Bearer ${llave}` }; }
  else if (proveedor === 'xai') { url = 'https://api.x.ai/v1/models'; headers = { Authorization: `Bearer ${llave}` }; }
  else throw new Error('Proveedor desconocido');
  const r = await fetch(url, { headers });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`La llave no funcionó (${r.status}): ${d?.error?.message || ''}`.slice(0, 200));
  let ids = (d.data || []).map(m => m.id);
  if (proveedor === 'openai') ids = ids.filter(id => /^(gpt|o\d|chatgpt)/.test(id) && !/(audio|realtime|image|tts|transcribe|search|embedding)/.test(id));
  return ids.sort();
}
