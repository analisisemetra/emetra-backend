// ─── Avisos por Telegram ───
// El administrador crea un bot con @BotFather y pega el token en Ajustes.
// Cada destinatario es un USUARIO del tablero con su teléfono: recibe solo lo que
// puede ver en el tablero (sus entidades visibles; si es jefe de zona, su zona).
// Telegram NO permite que un bot escriba a alguien solo con su número: la persona
// debe abrir el bot una vez. Por eso cada destinatario recibe un ENLACE PERSONAL
// (t.me/bot?start=CODIGO); al abrirlo y apretar "Iniciar" queda vinculado solo.
//
// Avisos para todos:            crisis · medios · denuncias · informe
// Solo para administradores:    fallas · gasto · respaldo
import crypto from 'crypto';
import { query } from './db.js';
import { obtener, guardar } from './ajustes.js';
import { entidadesOcultas, mencionaOculta } from './visibilidad.js';
import { paginasPermitidas } from './paginas.js';

const API = 'https://api.telegram.org/bot';
export const TIPOS_AVISO = {
  crisis: 'Alertas de crisis',
  medios: 'Notas críticas en medios',
  denuncias: 'Denuncias nuevas (resumen diario)',
  urgentes: 'Avisos urgentes (publicación que se incendia, palabras graves)',
  zona: 'Pico de quejas en una zona (a los jefes, solo su zona)',
  informe: 'Resumen semanal (los administradores reciben además el PDF)',
  fallas: 'Fallas del sistema',
  gasto: 'Gasto de IA',
  respaldo: 'Respaldo semanal (archivo con todos los datos)',
};
export const SOLO_ADMIN = ['fallas', 'gasto', 'respaldo'];

function tiposPermitidos(tipos, esAdmin) {
  return (Array.isArray(tipos) ? tipos : []).filter(t => TIPOS_AVISO[t] && (esAdmin || !SOLO_ADMIN.includes(t)));
}

export function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function llamar(metodo, cuerpo, token = null) {
  token = token || await obtener('telegram.bot_token');
  if (!token) throw new Error('Falta el token del bot de Telegram.');
  const r = await fetch(`${API}${token}/${metodo}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo || {}),
  });
  const d = await r.json().catch(() => ({}));
  if (!d.ok) throw new Error(d.description || `Telegram respondió ${r.status}`);
  return d.result;
}

export async function verificarBot(token = null) {
  const yo = await llamar('getMe', {}, token);
  await guardar('telegram.bot_usuario', yo.username);
  return { usuario: yo.username, nombre: yo.first_name };
}

// Destinatarios activos y vinculados que tienen este tipo de aviso, con su usuario del tablero
async function destinos(tipo) {
  const { rows } = await query(`
    SELECT d.*, u.id AS u_id, u.rol, u.zonas_asignadas, u.entidades_visibles, u.paginas_visibles, u.nombre AS u_nombre
    FROM destinatarios_telegram d JOIN usuarios u ON u.id = d.usuario_id
    WHERE d.activo = true AND d.chat_id IS NOT NULL AND u.activo IS NOT FALSE AND $1 = ANY(d.tipos)
      AND (u.rol = 'admin' OR NOT ($1 = ANY($2::text[])))`, [tipo, SOLO_ADMIN]);
  return rows.map(r => ({ ...r, usuario: { id: r.u_id, rol: r.rol, zonas_asignadas: r.zonas_asignadas, entidades_visibles: r.entidades_visibles, paginas_visibles: r.paginas_visibles, nombre: r.u_nombre } }));
}

// Envía un aviso. `contenido` puede ser texto o una función (usuario) => texto|null
// para personalizarlo (ej. denuncias solo de la zona del jefe). Si el texto habla
// de una entidad que esa persona no puede ver, a esa persona no se le envía.
// Nunca lanza error: un aviso que falla no rompe el proceso que lo generó.
// opciones.paginaId: solo lo reciben quienes pueden ver esa página en el tablero.
export async function avisar(contenido, tipo = 'fallas', { paginaId = null } = {}) {
  try {
    if (!(await obtener('telegram.bot_token'))) return { enviados: 0, motivo: 'no_configurado' };
    let enviados = 0;
    for (const d of await destinos(tipo)) {
      try {
        if (paginaId && !(await paginasPermitidas(d.usuario)).some(p => p.id === Number(paginaId))) continue;
        const texto = typeof contenido === 'function' ? await contenido(d.usuario) : contenido;
        if (!texto) continue;
        const ocultas = await entidadesOcultas(d.usuario);
        if (mencionaOculta(texto, ocultas)) continue;
        await llamar('sendMessage', { chat_id: d.chat_id, text: String(texto).slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true });
        enviados++;
      } catch (e) {
        console.error('[TELEGRAM]', d.u_nombre, e.message);
        if (/blocked|chat not found|deactivated/i.test(e.message)) await query(`UPDATE destinatarios_telegram SET chat_id=NULL, vinculado_en=NULL WHERE id=$1`, [d.id]);
      }
    }
    return { enviados };
  } catch (e) {
    console.error('[TELEGRAM]', e.message);
    return { enviados: 0, motivo: e.message };
  }
}

// Envía un archivo (respaldo, solo administradores). Telegram acepta hasta 50 MB.
export async function enviarArchivo(buffer, nombre, leyenda, tipo = 'respaldo', { soloAdmin = true } = {}) {
  try {
    const token = await obtener('telegram.bot_token');
    if (!token) return { enviados: 0, motivo: 'no_configurado' };
    if (buffer.length > 49 * 1024 * 1024) return { enviados: 0, motivo: 'muy_grande' };
    let enviados = 0;
    for (const d of await destinos(tipo)) {
      if (soloAdmin && d.rol !== 'admin') continue; // los archivos (respaldo, informe PDF) solo van a administradores
      const fd = new FormData();
      fd.append('chat_id', String(d.chat_id));
      if (leyenda) fd.append('caption', String(leyenda).slice(0, 1000));
      fd.append('document', new Blob([buffer]), nombre);
      const r = await fetch(`${API}${token}/sendDocument`, { method: 'POST', body: fd });
      const j = await r.json().catch(() => ({}));
      if (j.ok) enviados++; else console.error('[TELEGRAM archivo]', d.u_nombre, j.description);
    }
    return { enviados };
  } catch (e) {
    console.error('[TELEGRAM archivo]', e.message);
    return { enviados: 0, motivo: e.message };
  }
}

// ── Destinatarios ──
export async function enlaceDe(codigo) {
  let bot = await obtener('telegram.bot_usuario');
  if (!bot && await obtener('telegram.bot_token')) { try { bot = (await verificarBot()).usuario; } catch { bot = null; } }
  return bot ? `https://t.me/${bot}?start=${codigo}` : null;
}

export async function listarDestinatarios() {
  const { rows } = await query(`SELECT d.*, u.nombre AS u_nombre, u.usuario AS u_usuario, u.rol FROM destinatarios_telegram d
    LEFT JOIN usuarios u ON u.id = d.usuario_id ORDER BY d.creado_en`);
  const out = [];
  for (const d of rows) out.push({
    id: d.id, usuarioId: d.usuario_id, nombre: d.u_nombre || d.nombre, usuario: d.u_usuario, rol: d.rol, cargo: d.cargo, telefono: d.telefono,
    tipos: tiposPermitidos(d.tipos, d.rol === 'admin'), activo: d.activo, vinculado: !!d.chat_id, vinculadoEn: d.vinculado_en,
    enlace: await enlaceDe(d.codigo), sinUsuario: !d.usuario_id,
  });
  return out;
}

async function usuarioDe(id) {
  const { rows } = await query(`SELECT id, nombre, rol FROM usuarios WHERE id=$1`, [id]);
  if (!rows[0]) throw new Error('Elige el usuario del tablero de esta persona.');
  return rows[0];
}

export async function crearDestinatario({ usuarioId, cargo, telefono, tipos }, creadoPor) {
  const u = await usuarioDe(parseInt(usuarioId));
  const esAdmin = u.rol === 'admin';
  const t = tiposPermitidos(Array.isArray(tipos) ? tipos : Object.keys(TIPOS_AVISO), esAdmin);
  const codigo = crypto.randomBytes(9).toString('base64url');
  const { rows } = await query(`INSERT INTO destinatarios_telegram (nombre, cargo, telefono, codigo, tipos, administrador, usuario_id, creado_por)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [u.nombre, cargo ? String(cargo).slice(0, 80) : null, telefono ? String(telefono).replace(/[^\d+ ]/g, '').slice(0, 20) : null, codigo, t, esAdmin, u.id, creadoPor]);
  return rows[0].id;
}

export async function editarDestinatario(id, { cargo, telefono, tipos, activo }) {
  const { rows } = await query(`SELECT d.*, u.rol FROM destinatarios_telegram d LEFT JOIN usuarios u ON u.id=d.usuario_id WHERE d.id=$1`, [id]);
  if (!rows[0]) throw new Error('Destinatario no encontrado.');
  const t = tiposPermitidos(Array.isArray(tipos) ? tipos : rows[0].tipos, rows[0].rol === 'admin');
  await query(`UPDATE destinatarios_telegram SET cargo=COALESCE($1,cargo), telefono=COALESCE($2,telefono), tipos=$3, activo=COALESCE($4,activo) WHERE id=$5`,
    [cargo ?? null, telefono ?? null, t, typeof activo === 'boolean' ? activo : null, id]);
}

export async function borrarDestinatario(id) {
  await query(`DELETE FROM destinatarios_telegram WHERE id=$1`, [id]);
}

// Revisa quién abrió su enlace personal y lo vincula. Corre cada minuto.
export async function procesarActualizaciones() {
  if (!(await obtener('telegram.bot_token'))) return { vinculados: 0 };
  const offset = parseInt(await obtener('telegram.offset')) || 0;
  const updates = await llamar('getUpdates', { offset, limit: 100, timeout: 0, allowed_updates: ['message'] });
  let vinculados = 0, ultimo = offset;
  for (const u of updates) {
    ultimo = Math.max(ultimo, u.update_id + 1);
    const m = u.message;
    const txt = m?.text || '';
    const cod = txt.match(/^\/start\s+([\w-]+)/)?.[1];
    if (!cod || !m.chat?.id) {
      if (m?.chat?.id && /^\/start/.test(txt)) await llamar('sendMessage', { chat_id: m.chat.id, text: 'Hola. Para recibir avisos de EMETRA Analítica, abre el enlace personal que te envió el administrador.' }).catch(() => {});
      continue;
    }
    const { rows } = await query(`UPDATE destinatarios_telegram SET chat_id=$1, vinculado_en=now() WHERE codigo=$2 AND activo=true RETURNING nombre, tipos`, [String(m.chat.id), cod]);
    if (rows[0]) {
      vinculados++;
      const lista = rows[0].tipos.map(t => '• ' + (TIPOS_AVISO[t] || t)).join('\n');
      await llamar('sendMessage', { chat_id: m.chat.id, parse_mode: 'HTML', text: `✅ <b>${esc(rows[0].nombre)}</b>, quedaste vinculado a los avisos de <b>EMETRA Analítica</b>.\nRecibirás:\n${esc(lista)}\n\nEsta información es de uso exclusivamente institucional.` }).catch(() => {});
    } else {
      await llamar('sendMessage', { chat_id: m.chat.id, text: 'Ese enlace no es válido o fue desactivado. Pide uno nuevo al administrador.' }).catch(() => {});
    }
  }
  if (ultimo !== offset) await guardar('telegram.offset', String(ultimo));
  return { vinculados };
}

export async function enviarPrueba(id) {
  const { rows } = await query(`SELECT * FROM destinatarios_telegram WHERE id=$1`, [id]);
  const d = rows[0];
  if (!d?.chat_id) throw new Error('Esa persona todavía no abrió su enlace.');
  await llamar('sendMessage', { chat_id: d.chat_id, parse_mode: 'HTML', text: `🔔 <b>Prueba — EMETRA Analítica</b>\nLos avisos te están llegando bien, ${esc(d.nombre)}.` });
}
