// ─── Ajustes del sistema y llaves de APIs (solo el administrador las cambia) ───
// Las llaves se guardan CIFRADAS en la base (AES-256-GCM). La clave de cifrado
// sale de la variable CLAVE_CIFRADO o, si no existe, de JWT_SECRET. Nunca se
// devuelven completas al navegador: solo "configurada" y los últimos 4 caracteres.
//
// Si una llave también está en las variables de Railway (ej. ANTHROPIC_API_KEY),
// la que se guarde desde el panel tiene prioridad; si no hay en el panel, se usa
// la de Railway. Así nada de lo que ya funciona se rompe.
import crypto from 'crypto';
import { query } from './db.js';

function claveMaestra() {
  const base = process.env.CLAVE_CIFRADO || process.env.JWT_SECRET || '';
  return crypto.createHash('sha256').update('emetra-ajustes:' + base).digest();
}
export function cifrar(texto) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', claveMaestra(), iv);
  const enc = Buffer.concat([c.update(String(texto), 'utf8'), c.final()]);
  return [iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}
export function descifrar(guardado) {
  try {
    const [iv, tag, enc] = String(guardado).split('.');
    const d = crypto.createDecipheriv('aes-256-gcm', claveMaestra(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
  } catch { return null; } // la clave maestra cambió: hay que volver a ingresar la llave
}

// Qué ajustes existen, si son secretos, y su respaldo en variables de entorno
export const DEFINICION = {
  'ia.anthropic.key':        { secreto: true,  env: 'ANTHROPIC_API_KEY' },
  'ia.openai.key':           { secreto: true,  env: 'OPENAI_API_KEY' },
  'ia.xai.key':              { secreto: true,  env: 'XAI_API_KEY' },
  'ia.clasificar.proveedor': { secreto: false, defecto: 'anthropic' },
  'ia.clasificar.modelo':    { secreto: false, defecto: 'claude-haiku-4-5-20251001' },
  'ia.redactar.proveedor':   { secreto: false, defecto: 'anthropic' },
  'ia.redactar.modelo':      { secreto: false, defecto: 'claude-sonnet-5-5' },
  'ia.tope_mensual':         { secreto: false, defecto: '20' },
  'ia.precios':              { secreto: false, defecto: '{}' }, // {"modelo":[entrada, salida]} USD por millón
  'google.maps_key':         { secreto: false, env: 'GOOGLE_MAPS_KEY' },  // va al navegador (se protege por dominio)
  'google.geocoding_key':    { secreto: true,  env: 'GOOGLE_GEOCODING_KEY' },
  'google.tope_mensual':     { secreto: false, defecto: '5000' },       // búsquedas de direcciones al mes
  'meta.app_id':             { secreto: false, env: 'META_APP_ID' },
  'meta.app_secret':         { secreto: true,  env: 'META_APP_SECRET' },
  'meta.version':            { secreto: false, defecto: 'v25.0' },
  'threads.app_id':          { secreto: false, env: 'THREADS_APP_ID' },     // Threads tiene su propio ID y clave en la app de Meta
  'threads.app_secret':      { secreto: true,  env: 'THREADS_APP_SECRET' },
  'meta.user_token':         { secreto: true },
  'meta.page_token':         { secreto: true },
  'meta.page_id':            { secreto: false },
  'meta.page_nombre':        { secreto: false },
  'meta.ig_id':              { secreto: false },
  'meta.ig_usuario':         { secreto: false },
  'meta.paginas':            { secreto: true },  // lista temporal de páginas para elegir (con tokens)
  'meta.estado':             { secreto: false, defecto: 'desconectado' },
  'meta.ultima_sync':        { secreto: false },
  'meta.ultimo_error':       { secreto: false },
  'telegram.bot_token':      { secreto: true,  env: 'TELEGRAM_BOT_TOKEN' },
  'telegram.offset':         { secreto: false, defecto: '0' },
  'telegram.bot_usuario':    { secreto: false },
  'app.url_frontend':        { secreto: false, defecto: 'https://analisisemetra.github.io/emetra-panel/' },
  'app.url_backend':         { secreto: false, defecto: 'https://sentinela-emetra.up.railway.app' },
  'avisos.marcas':           { secreto: false, defecto: '{}' }, // para no repetir el mismo aviso
  'avisos.incendio':         { secreto: false, defecto: '15' },  // comentarios en contra en la primera hora
  'avisos.pico_factor':      { secreto: false, defecto: '3' },   // veces lo normal
  'avisos.pico_minimo':      { secreto: false, defecto: '5' },   // mínimo de quejas en 24 h
  'avisos.palabras':         { secreto: false, defecto: 'atropellado, muerto, fallecido, golpeó, agredió, video, soborno, mordida' },
  'medios.categorias':       { secreto: false, defecto: '' },    // categorías de noticias (vacío = las de fábrica)
  'ia.costo_real_lote':      { secreto: false, defecto: '{}' },  // {"modelo": costo real por comentario en lote}, se aprende solo
};

// Las que el administrador puede escribir desde el panel
export const EDITABLES_PANEL = [
  'ia.anthropic.key', 'ia.openai.key', 'ia.xai.key',
  'ia.clasificar.proveedor', 'ia.clasificar.modelo', 'ia.redactar.proveedor', 'ia.redactar.modelo',
  'ia.tope_mensual', 'ia.precios',
  'google.maps_key', 'google.geocoding_key', 'google.tope_mensual',
  'meta.app_id', 'meta.app_secret', 'meta.version', 'threads.app_id', 'threads.app_secret',
  'telegram.bot_token',
  'avisos.incendio', 'avisos.pico_factor', 'avisos.pico_minimo', 'avisos.palabras', 'medios.categorias',
];

let memoria = null, memoriaTs = 0;
async function cargar() {
  if (memoria && Date.now() - memoriaTs < 30000) return memoria;
  const { rows } = await query('SELECT clave, valor, cifrado FROM ajustes');
  memoria = {};
  for (const r of rows) memoria[r.clave] = r.cifrado ? descifrar(r.valor) : r.valor;
  memoriaTs = Date.now();
  return memoria;
}

// Lee un ajuste: panel → variable de entorno → valor por defecto
export async function obtener(clave) {
  const m = await cargar();
  const def = DEFINICION[clave] || {};
  if (m[clave] !== undefined && m[clave] !== null && m[clave] !== '') return m[clave];
  if (def.env && process.env[def.env]) return process.env[def.env];
  return def.defecto ?? null;
}
export async function obtenerJSON(clave, defecto) {
  try { const v = await obtener(clave); return v ? JSON.parse(v) : defecto; } catch { return defecto; }
}

export async function guardar(clave, valor, usuario = 'sistema') {
  const def = DEFINICION[clave];
  if (!def) throw new Error('Ajuste desconocido: ' + clave);
  if (valor === null || valor === undefined || valor === '') {
    await query('DELETE FROM ajustes WHERE clave=$1', [clave]);
  } else {
    const v = typeof valor === 'string' ? valor : JSON.stringify(valor);
    await query(
      `INSERT INTO ajustes (clave, valor, cifrado, actualizado_por, actualizado_en) VALUES ($1,$2,$3,$4,now())
       ON CONFLICT (clave) DO UPDATE SET valor=$2, cifrado=$3, actualizado_por=$4, actualizado_en=now()`,
      [clave, def.secreto ? cifrar(v) : v, !!def.secreto, usuario]);
  }
  memoria = null;
}

// Estado de una llave para mostrar en el panel sin revelarla
export async function estadoLlave(clave) {
  const m = await cargar();
  const def = DEFINICION[clave] || {};
  const delPanel = m[clave];
  if (delPanel === null && (await query('SELECT 1 FROM ajustes WHERE clave=$1', [clave])).rowCount) {
    return { configurada: false, error: 'Hay que volver a ingresarla (cambió la clave de cifrado).' };
  }
  if (delPanel) return { configurada: true, origen: 'panel', final: String(delPanel).slice(-4) };
  if (def.env && process.env[def.env]) return { configurada: true, origen: 'railway', final: String(process.env[def.env]).slice(-4) };
  return { configurada: false };
}

// Marca de "ya avisé de esto" para no repetir el mismo aviso por Telegram
export async function yaAvisado(marca) {
  const m = await obtenerJSON('avisos.marcas', {});
  return !!m[marca];
}
export async function marcarAvisado(marca) {
  const m = await obtenerJSON('avisos.marcas', {});
  m[marca] = new Date().toISOString();
  // conserva solo las últimas 200 marcas
  const ordenadas = Object.entries(m).sort((a, b) => b[1].localeCompare(a[1])).slice(0, 200);
  await guardar('avisos.marcas', JSON.stringify(Object.fromEntries(ordenadas)));
}
