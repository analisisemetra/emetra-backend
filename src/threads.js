// ─── Conexión con Threads (solo visualizaciones y seguidores de la cuenta propia) ───
// Threads tiene su propia conexión, aparte de la de Facebook:
//   1. En la app de Meta se agrega el caso de uso «Threads». Ahí aparecen un ID y una clave de Threads
//      (distintos a los de Facebook); se pegan en Ajustes → Facebook e Instagram.
//   2. En cada página del tablero, «Conectar Threads» abre Threads; se entra con la cuenta de esa página.
//   3. El permiso dura 60 días y el sistema lo renueva solo (cada día revisa; renueva cuando faltan menos de 30).
// Las respuestas de Threads NO se traen (no pasan por la IA): solo publicaciones, visualizaciones y seguidores.
import { pool } from './db.js';
import { obtener } from './ajustes.js';
import { listarPaginas, actualizarPagina, tokenThreadsDe, guardarTokenThreads } from './paginas.js';
import { publicacionesPorActualizar, guardarEstadisticas, guardarSeguidores } from './redes.js';
import { avisar, esc } from './telegram.js';

const PERMISOS = ['threads_basic', 'threads_manage_insights'];
const base = () => process.env.EMETRA_THREADS_BASE_URL || 'https://graph.threads.com';
const VERSION = 'v1.0';

class ErrorThreads extends Error {}
async function pedir(ruta, params = {}, { metodo = 'GET', conVersion = true } = {}) {
  const url = new URL(`${base()}${conVersion ? '/' + VERSION : ''}${ruta}`);
  let r;
  if (metodo === 'POST') r = await fetch(url, { method: 'POST', body: new URLSearchParams(params) });
  else { for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v); r = await fetch(url); }
  const d = await r.json().catch(() => ({}));
  if (d.error || !r.ok) {
    const e = new ErrorThreads(`Threads: ${d.error?.message || d.error_message || r.statusText}`);
    e.codigo = d.error?.code;
    throw e;
  }
  return d;
}

export async function configuracionThreads() {
  return { appId: await obtener('threads.app_id'), secreto: await obtener('threads.app_secret'),
    redirect: `${await obtener('app.url_backend')}/api/threads/callback` };
}

export async function urlConexionThreads(estado) {
  const { appId, secreto, redirect } = await configuracionThreads();
  if (!appId || !secreto) throw new Error('Primero guarda el ID y la clave secreta de Threads (están en la app de Meta → caso de uso Threads).');
  const u = new URL(process.env.EMETRA_THREADS_AUTH_URL || 'https://threads.net/oauth/authorize');
  u.searchParams.set('client_id', appId);
  u.searchParams.set('redirect_uri', redirect);
  u.searchParams.set('scope', PERMISOS.join(','));
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('state', estado);
  return u.toString();
}

// Threads regresa con un código: se cambia por un permiso corto (1 hora) y luego por uno de 60 días
export async function procesarCallbackThreads(code, paginaId) {
  const p = (await listarPaginas()).find(x => x.id === Number(paginaId));
  if (!p) throw new Error('Página no encontrada.');
  const { appId, secreto, redirect } = await configuracionThreads();
  const corto = await pedir('/oauth/access_token', { client_id: appId, client_secret: secreto, grant_type: 'authorization_code', redirect_uri: redirect, code: String(code).replace(/#_$/, '') }, { metodo: 'POST', conVersion: false });
  const largo = await pedir('/access_token', { grant_type: 'th_exchange_token', client_secret: secreto, access_token: corto.access_token }, { conVersion: false });
  const yo = await pedir('/me', { fields: 'id,username', access_token: largo.access_token });
  await guardarTokenThreads(p.id, largo.access_token);
  await actualizarPagina(p.id, { threads_id: yo.id, threads_usuario: yo.username || null, threads_error: null, threads_renovado: new Date(),
    threads_vence: new Date(Date.now() + (largo.expires_in || 60 * 86400) * 1000) });
  return { pagina: p.nombre, usuario: yo.username };
}

export async function desconectarThreads(paginaId) {
  const p = (await listarPaginas()).find(x => x.id === Number(paginaId));
  if (!p) throw new Error('Página no encontrada.');
  await guardarTokenThreads(p.id, null);
  await actualizarPagina(p.id, { threads_error: null, threads_vence: null });
  return p;
}

// Renueva el permiso de 60 días cuando faltan menos de 30 (Threads pide que tenga al menos 24 horas)
async function renovarSiToca(p, token) {
  const vence = p.threads_vence ? new Date(p.threads_vence).getTime() : 0;
  const renovado = p.threads_renovado ? new Date(p.threads_renovado).getTime() : 0;
  if (vence - Date.now() > 30 * 864e5 || Date.now() - renovado < 864e5) return token;
  const r = await pedir('/refresh_access_token', { grant_type: 'th_refresh_token', access_token: token }, { conVersion: false });
  await guardarTokenThreads(p.id, r.access_token);
  await actualizarPagina(p.id, { threads_renovado: new Date(), threads_vence: new Date(Date.now() + (r.expires_in || 60 * 86400) * 1000) });
  return r.access_token;
}

async function todas(ruta, params, token, maximo = 300) {
  const out = [];
  let d = await pedir(ruta, { ...params, access_token: token });
  while (true) {
    out.push(...(d.data || []));
    if (out.length >= maximo || !d.paging?.next) break;
    const r = await fetch(d.paging.next); d = await r.json();
    if (d.error) throw new ErrorThreads(`Threads: ${d.error.message}`);
  }
  return out.slice(0, maximo);
}

const valorDe = (m) => { const v = m?.total_value?.value ?? m?.values?.[0]?.value; return typeof v === 'number' ? v : null; };

async function sincronizarUna(p, dias) {
  let token = await tokenThreadsDe(p.id);
  if (!token) return null;
  token = await renovarSiToca(p, token);
  // 1. Publicaciones recientes
  const desde = Math.floor((Date.now() - dias * 864e5) / 1000);
  const hilos = await todas('/me/threads', { fields: 'id,text,timestamp,permalink,media_type', since: desde, limit: 50 }, token);
  for (const h of hilos) {
    if (h.media_type === 'REPOST_FACADE') continue;   // reposteos de otros: no son publicaciones propias
    await pool.query(`INSERT INTO public.publicaciones (post_ref, red, fecha, fecha_hora, texto, enlace, origen, pagina, lugar_procesado, tema, pagina_id)
        VALUES ($1,'Threads',($2::timestamptz AT TIME ZONE 'America/Guatemala')::date,$2,$3,$4,'threads',$5,true,'',$6)
      ON CONFLICT (post_ref) WHERE post_ref IS NOT NULL DO UPDATE SET texto=$3, enlace=$4`,
      ['th:' + h.id, h.timestamp, h.text || '', h.permalink || null, p.nombre, p.id]);
  }
  // 2. Visualizaciones de las que les toca
  let estadisticas = 0;
  for (const x of await publicacionesPorActualizar(p.id, ['Threads'])) {
    try {
      const d = await pedir(`/${x.post_ref.slice(3)}/insights`, { metric: 'views,likes,replies,reposts,quotes,shares', access_token: token });
      const m = Object.fromEntries((d.data || []).map(k => [k.name, valorDe(k)]));
      const comp = ['reposts', 'quotes', 'shares'].map(k => m[k]).filter(v => v != null);
      await guardarEstadisticas(x.post_ref, { vistas: m.views ?? null, likes: m.likes ?? null, comentarios: m.replies ?? null,
        compartidos: comp.length ? comp.reduce((a, b) => a + b, 0) : null });
      estadisticas++;
    } catch (e) { if (e.codigo === 190) throw e; }
  }
  // 3. Seguidores de hoy
  try {
    const d = await pedir(`/${p.threads_id || 'me'}/threads_insights`, { metric: 'followers_count', access_token: token });
    await guardarSeguidores(p.id, 'Threads', valorDe(d.data?.[0]));
  } catch (e) { if (e.codigo === 190) throw e; }
  await actualizarPagina(p.id, { threads_error: null });
  return { publicaciones: hilos.length, estadisticas };
}

// Cada hora, para todas las páginas que tienen Threads conectado
export async function sincronizarThreads({ dias = 14 } = {}) {
  const paginas = (await listarPaginas()).filter(p => p.activa && p.tiene_threads);
  const detalle = [], errores = [];
  for (const p of paginas) {
    try { const r = await sincronizarUna(p, dias); if (r) detalle.push({ pagina: p.nombre, ...r }); }
    catch (e) {
      errores.push(`${p.nombre} (Threads): ${e.message}`);
      if (!p.threads_error) await avisar(`⚠️ <b>EMETRA Analítica</b>\nSe perdió la conexión con Threads de <b>${esc(p.nombre)}</b>: ${esc(e.message)}\nEntra a Ajustes → Facebook e Instagram y vuelve a conectar Threads.`, 'fallas');
      await actualizarPagina(p.id, { threads_error: e.message.slice(0, 300) });
    }
  }
  return { paginas: detalle, errores };
}
