// ─── Conexión con Meta (Facebook e Instagram de la página oficial) ───
// Flujo para el administrador:
//   1. Crea una app en developers.facebook.com y pega el ID y la clave secreta en Ajustes.
//   2. Aprieta "Conectar con Facebook", entra con su cuenta (es administrador de la página)
//      y autoriza. El sistema guarda un token de página que no vence.
//   3. "Probar conexión" (Fase 0): trae unas publicaciones y comentarios de muestra y
//      muestra qué datos llegan (autor, hashtags, chapas, lugar), sin guardar nada.
//   4. Cada hora se sincronizan las publicaciones de los últimos 14 días y sus comentarios.
//   5. El historial desde enero se importa aparte, con estimado de costo y aprobación.
import { query, pool } from './db.js';
import { obtener, guardar, obtenerJSON } from './ajustes.js';
import { guardarMenciones, procesarTodoPendiente } from './ingesta.js';
import { extraerChapas, analizarPostsPendientes } from './chapas.js';
import { avisar, esc } from './telegram.js';
import { configuracion, lotesDisponibles, precioDe } from './ia.js';
import { invalidarCache } from './util.js';
import { fechaGT } from './zona-horaria.js';
import { iniciarAnalisis, costoRealPorComentario } from './analisis-lote.js';
import { promptComentarios, LOTE } from './clasificador-ia.js';
import { listarPaginas, paginaPrincipal, paginasConectadas, tokenDe, guardarToken, actualizarPagina, olvidarPaginas } from './paginas.js';
import { publicacionesPorActualizar, guardarEstadisticas, guardarSeguidores, guardarMovimiento, diasGT } from './redes.js';

const PERMISOS = [
  'pages_show_list', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_engagement',
  'read_insights', 'instagram_basic', 'instagram_manage_comments', 'instagram_manage_insights', 'business_management',
];

async function base() { return `${process.env.EMETRA_GRAPH_BASE_URL || 'https://graph.facebook.com'}/${await obtener('meta.version')}`; }

class ErrorMeta extends Error {}

function errorDe(d) {
  const e = new ErrorMeta(`Meta: ${d.error.message}`);
  e.codigo = d.error.code; e.subcodigo = d.error.error_subcode;
  return e;
}
const espera = (ms) => new Promise(r => setTimeout(r, ms));
// Meta pide pedir menos datos de una vez (código 1 o el mensaje «reduce the amount of data»)
const pideMenos = (e) => e instanceof ErrorMeta && (e.codigo === 1 || /reduce the amount of data/i.test(e.message));
// Límite de llamadas o falla pasajera de Meta: conviene esperar y reintentar
const esPasajero = (e) => e instanceof ErrorMeta && [2, 4, 17, 32, 613].includes(e.codigo);
// El token ya no sirve: no tiene caso seguir con otras publicaciones
export const esTokenPerdido = (e) => e instanceof ErrorMeta && (e.codigo === 190 || e.codigo === 102);

// Pide una dirección completa a Meta; si es una falla pasajera, espera y reintenta (hasta 3 veces)
async function gurl(url) {
  for (let intento = 0; ; intento++) {
    const r = await fetch(url);
    const d = await r.json().catch(() => ({}));
    if (!d.error) return d;
    const e = errorDe(d);
    if (!esPasajero(e) || intento >= 3) throw e;
    await espera(e.codigo === 2 ? 5000 : 60000);
  }
}

async function gget(ruta, params = {}, token) {
  const url = new URL((await base()) + ruta);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  url.searchParams.set('access_token', token);
  return gurl(url.toString());
}
async function gpost(ruta, params = {}, token) {
  const body = new URLSearchParams({ ...params, access_token: token });
  const r = await fetch((await base()) + ruta, { method: 'POST', body });
  const d = await r.json().catch(() => ({}));
  if (d.error) throw new ErrorMeta(`Meta: ${d.error.message}`);
  return d;
}
// Recorre todas las páginas de resultados (con tope de seguridad).
// Si Meta pide pedir menos datos, se vuelve a pedir la misma página con la mitad de resultados (hasta 5).
async function gtodos(ruta, params, token, maximo = 5000) {
  const out = [];
  let limite = Number(params.limit) || 25;
  const primera = new URL((await base()) + ruta);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) primera.searchParams.set(k, v);
  primera.searchParams.set('access_token', token);
  let url = primera.toString();
  while (url) {
    let d;
    for (;;) {
      try { d = await gurl(url); break; }
      catch (e) {
        if (!pideMenos(e) || limite <= 5) throw e;
        limite = Math.max(5, Math.floor(limite / 2));
        const u = new URL(url); u.searchParams.set('limit', String(limite)); url = u.toString();
      }
    }
    out.push(...(d.data || []));
    if (out.length >= maximo || !d.paging?.next) break;
    const sig = new URL(d.paging.next); sig.searchParams.set('limit', String(limite)); url = sig.toString();
  }
  return out.slice(0, maximo);
}

// Cuenta las publicaciones que Meta no deja leer (compartidas de otra página, colaboraciones, borradas…).
// Se saltan y se sigue con las demás; si fallan muchas seguidas, el problema es la conexión y se detiene.
function contadorSaltadas(maxSeguidas = 25) {
  const lista = [];
  let seguidas = 0;
  return {
    lista,
    ok() { seguidas = 0; },
    saltar(ref, e) {
      if (esTokenPerdido(e)) throw e;
      lista.push({ ref, error: String(e.message || e).slice(0, 200) });
      if (++seguidas >= maxSeguidas) throw new ErrorMeta(`Meta negó ${seguidas} publicaciones seguidas. Último error: ${e.message}`);
    },
  };
}

// Si Meta dice que el token de una página ya no sirve, se marca y se avisa por Telegram (una vez)
async function manejarErrorToken(e, pagina) {
  if (e instanceof ErrorMeta && (e.codigo === 190 || e.codigo === 102 || e.codigo === 10 || e.codigo === 200)) {
    const antes = pagina?.estado;
    if (pagina) await actualizarPagina(pagina.id, { estado: 'error', ultimo_error: e.message.slice(0, 300) });
    if (antes !== 'error') await avisar(`⚠️ <b>EMETRA Analítica</b>\nSe perdió la conexión con Facebook/Instagram${pagina ? ` de la página <b>${esc(pagina.nombre)}</b>` : ''}: ${esc(e.message)}\nEntra a Ajustes → Meta y vuelve a conectar.`, 'fallas');
  }
}

// ── 1. Conectar (sirve para la página principal y para agregar otras páginas) ──
export async function urlConexion(estado) {
  const appId = await obtener('meta.app_id');
  if (!appId || !(await obtener('meta.app_secret'))) throw new Error('Primero guarda el ID y la clave secreta de la app de Meta.');
  const redirect = `${await obtener('app.url_backend')}/api/meta/callback`;
  const u = new URL(`https://www.facebook.com/${await obtener('meta.version')}/dialog/oauth`);
  u.searchParams.set('client_id', appId);
  u.searchParams.set('redirect_uri', redirect);
  u.searchParams.set('state', estado);
  u.searchParams.set('scope', PERMISOS.join(','));
  u.searchParams.set('response_type', 'code');
  return u.toString();
}

const resumenOpcion = (p, conectadas) => ({ id: p.id, nombre: p.name, instagram: p.instagram_business_account?.username || null,
  yaAgregada: conectadas.find(c => c.fb_page_id === p.id)?.nombre || null });

export async function procesarCallback(code) {
  const appId = await obtener('meta.app_id'), secret = await obtener('meta.app_secret');
  const redirect = `${await obtener('app.url_backend')}/api/meta/callback`;
  const corto = await gget('/oauth/access_token', { client_id: appId, client_secret: secret, redirect_uri: redirect, code }, '');
  const largo = await gget('/oauth/access_token', { grant_type: 'fb_exchange_token', client_id: appId, client_secret: secret, fb_exchange_token: corto.access_token }, '');
  await guardar('meta.user_token', largo.access_token);
  const opciones = await gtodos('/me/accounts', { fields: 'id,name,access_token,instagram_business_account{id,username}', limit: 100 }, largo.access_token, 200);
  if (!opciones.length) throw new Error('Tu cuenta no administra ninguna página, o no se dio permiso a la página al conectar.');
  const principal = await paginaPrincipal();
  // Primera conexión con una sola página: se usa como principal (EMETRA) sin preguntar
  if (opciones.length === 1 && principal && !principal.fb_page_id) { await vincular(principal.id, opciones[0], true); return { elegida: opciones[0].name }; }
  // Si las páginas ya agregadas vienen en la lista, se renueva su token de una vez
  const todas = await listarPaginas();
  for (const o of opciones) { const ya = todas.find(p => p.fb_page_id === o.id); if (ya) await vincular(ya.id, o, ya.principal); }
  await guardar('meta.paginas', JSON.stringify(opciones));
  return { elegir: opciones.map(o => resumenOpcion(o, todas)) };
}

async function vincular(paginaId, p, esPrincipal) {
  await actualizarPagina(paginaId, {
    fb_page_id: p.id, ig_id: p.instagram_business_account?.id || null, ig_usuario: p.instagram_business_account?.username || null,
    estado: 'conectado', ultimo_error: null, activa: true, ...(esPrincipal ? {} : { nombre: p.name }),
  });
  await guardarToken(paginaId, p.access_token);
}

// como: 'principal' (EMETRA) o 'adicional' (otra página para analizar por separado)
export async function elegirPagina(fbId, como = 'adicional') {
  const opciones = await obtenerJSON('meta.paginas', []);
  const p = opciones.find(x => x.id === fbId);
  if (!p) throw new Error('Esa página ya no está en la lista. Vuelve a conectar.');
  const todas = await listarPaginas();
  const ya = todas.find(x => x.fb_page_id === fbId);
  if (como === 'principal') {
    const principal = todas.find(x => x.principal);
    if (ya && !ya.principal) throw new Error(`Esa página ya está agregada como «${ya.nombre}». Quítala primero si quieres que sea la principal.`);
    await vincular(principal.id, p, true);
  } else if (ya) {
    await vincular(ya.id, p, ya.principal);
  } else {
    const { rows } = await query(`INSERT INTO paginas (nombre, principal, estado) VALUES ($1, false, 'conectado') RETURNING id`, [p.name]);
    olvidarPaginas();
    await vincular(rows[0].id, p, false);
  }
  return { elegida: p.name };
}

export async function desconectar(paginaId) {
  const p = paginaId ? (await listarPaginas()).find(x => x.id === Number(paginaId)) : await paginaPrincipal();
  if (!p) throw new Error('Página no encontrada.');
  await guardarToken(p.id, null);
  await actualizarPagina(p.id, { estado: 'desconectado', ultimo_error: null });
  return p;
}

// Quitar una página adicional. Si borrarDatos, se eliminan también sus comentarios y publicaciones.
export async function eliminarPagina(paginaId, borrarDatos = false) {
  const p = (await listarPaginas()).find(x => x.id === Number(paginaId));
  if (!p) throw new Error('Página no encontrada.');
  if (p.principal) throw new Error('La página principal no se puede quitar; solo desconectar.');
  const [m, pu] = await Promise.all([
    query('SELECT COUNT(*)::int AS n FROM menciones WHERE pagina_id=$1', [p.id]),
    query('SELECT COUNT(*)::int AS n FROM publicaciones WHERE pagina_id=$1', [p.id])]);
  if (!borrarDatos && (m.rows[0].n || pu.rows[0].n)) throw new Error(`La página tiene ${m.rows[0].n} comentarios y ${pu.rows[0].n} publicaciones guardados. Confirma si también quieres borrarlos.`);
  await query('DELETE FROM menciones WHERE pagina_id=$1', [p.id]);
  await query('DELETE FROM publicaciones WHERE pagina_id=$1', [p.id]);
  await query('DELETE FROM seguidores WHERE pagina_id=$1', [p.id]);
  await query('UPDATE usuarios SET paginas_visibles = array_remove(paginas_visibles, $1)', [p.id]);
  await query('DELETE FROM paginas WHERE id=$1', [p.id]);
  olvidarPaginas();
  invalidarCache();
  return { nombre: p.nombre, comentarios: m.rows[0].n, publicaciones: pu.rows[0].n };
}

export async function estadoMeta() {
  const paginas = await listarPaginas();
  const principal = paginas.find(p => p.principal) || {};
  const conteos = (await pool.query(`SELECT pagina_id, COUNT(*)::int AS n FROM menciones GROUP BY 1`)).rows; // sin filtro de página
  const todas = paginas;
  return {
    // compatibilidad: estado de la página principal
    estado: principal.tiene_token ? principal.estado : 'desconectado',
    pagina: principal.fb_page_id ? principal.nombre : null,
    instagram: principal.ig_usuario,
    ultimaSync: principal.ultima_sync,
    ultimoError: principal.ultimo_error,
    paginas: paginas.map(p => ({ id: p.id, nombre: p.nombre, principal: p.principal, activa: p.activa, conectada: p.tiene_token && p.estado === 'conectado',
      estado: p.tiene_token ? p.estado : (p.fb_page_id ? 'desconectado' : 'sin_conectar'), facebook: !!p.fb_page_id, instagram: p.ig_usuario,
      ultimaSync: p.ultima_sync, ultimoError: p.ultimo_error, comentarios: conteos.find(c => c.pagina_id === p.id)?.n || 0,
      estadisticasError: p.estadisticas_error,
      threads: p.tiene_threads ? { usuario: p.threads_usuario, vence: p.threads_vence, error: p.threads_error } : null })),
    paginasPorElegir: (await obtenerJSON('meta.paginas', [])).map(o => resumenOpcion(o, todas)),
    redirectUri: `${await obtener('app.url_backend')}/api/meta/callback`,
  };
}

async function credenciales(paginaId) {
  const p = paginaId ? (await listarPaginas()).find(x => x.id === Number(paginaId)) : await paginaPrincipal();
  if (!p) throw new Error('Página no encontrada.');
  const token = await tokenDe(p.id);
  if (!token || !p.fb_page_id) throw new Error(`La página «${p.nombre}» no está conectada con Meta.`);
  return { token, pageId: p.fb_page_id, igId: p.ig_id, pagina: p };
}

// ── Lecturas ──
const CAMPOS_POST = 'id,message,created_time,permalink_url,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)';
const CAMPOS_COM_FB = 'id,message,created_time,from{id,name},like_count,permalink_url,parent{id}';
const CAMPOS_MEDIA = 'id,caption,timestamp,permalink,like_count,comments_count,media_type';
const CAMPOS_COM_IG = 'id,text,timestamp,username,like_count,from{id,username},replies{id,text,timestamp,username,like_count,from{id,username}}';

async function postsFacebook({ desde, maximo = 2000 }, c) {
  return gtodos(`/${c.pageId}/posts`, { fields: CAMPOS_POST, limit: 50, since: desde ? Math.floor(fechaGT(desde).getTime() / 1000) : undefined }, c.token, maximo);
}
async function comentariosFacebook(postId, c, maximo = 10000) {
  return gtodos(`/${postId}/comments`, { fields: CAMPOS_COM_FB, filter: 'stream', limit: 100 }, c.token, maximo);
}
async function mediaInstagram({ desde, maximo = 1000 }, c) {
  if (!c.igId) return [];
  const todo = await gtodos(`/${c.igId}/media`, { fields: CAMPOS_MEDIA, limit: 50 }, c.token, maximo);
  return desde ? todo.filter(m => new Date(m.timestamp) >= fechaGT(desde)) : todo;
}
async function comentariosInstagram(mediaId, c, maximo = 10000) {
  const top = await gtodos(`/${mediaId}/comments`, { fields: CAMPOS_COM_IG, limit: 50 }, c.token, maximo);
  const planos = [];
  for (const k of top) { planos.push(k); for (const r of (k.replies?.data || [])) planos.push({ ...r, parent: k.id }); }
  return planos;
}
// ── Estadísticas de las publicaciones propias (visualizaciones) ──
// Meta cambió las medidas en 2025-2026: en Facebook «alcance» pasó a ser «espectadores únicos»
// (post_total_media_view_unique) y las impresiones a «visualizaciones» (post_media_view);
// en Instagram las impresiones pasaron a «views». Se prueban los nombres nuevos y, si no existen, los viejos.
const valorDe = (m) => { const v = m?.total_value?.value ?? m?.values?.[0]?.value; return typeof v === 'number' ? v : null; };
const esPermiso = (e) => e instanceof ErrorMeta && (e.codigo === 10 || e.codigo === 200 || /permission|permiso/i.test(e.message));

async function metricaFB(postId, nombres, c) {
  for (const metrica of nombres) {
    try { const v = valorDe((await gget(`/${postId}/insights`, { metric: metrica }, c.token)).data?.[0]); if (v != null) return v; }
    catch (e) { if (e.codigo === 190) throw e; /* medida no disponible: se intenta la siguiente */ }
  }
  return null;
}
async function estadisticasFB(postId, c) {
  return {
    vistas: await metricaFB(postId, ['post_media_view'], c),
    alcance: await metricaFB(postId, ['post_total_media_view_unique', 'post_impressions_unique'], c),
  };
}
async function estadisticasIG(mediaId, c) {
  const leer = (d) => Object.fromEntries((d.data || []).map(m => [m.name, valorDe(m)]));
  let m;
  try { m = leer(await gget(`/${mediaId}/insights`, { metric: 'views,reach,saved,shares' }, c.token)); }
  catch (e) {
    if (esPermiso(e) || e.codigo === 190) throw e;
    m = {};   // alguna medida no aplica a este tipo de publicación: se piden una por una
    for (const k of ['views', 'reach', 'saved', 'shares']) {
      try { Object.assign(m, leer(await gget(`/${mediaId}/insights`, { metric: k }, c.token))); } catch { /* no aplica */ }
    }
  }
  return { vistas: m.views ?? null, alcance: m.reach ?? null, guardados: m.saved ?? null, compartidos: m.shares ?? null };
}

// Pide las estadísticas de las publicaciones que les toca (ver redes.js). Nunca detiene la sincronización.
export async function actualizarEstadisticas(c) {
  let hechas = 0, error = null;
  for (const p of await publicacionesPorActualizar(c.pagina.id, ['Facebook', 'Instagram'])) {
    const id = p.post_ref.slice(3);
    try {
      if (p.red === 'Facebook') await guardarEstadisticas(p.post_ref, await estadisticasFB(id, c));
      else if (c.igId) await guardarEstadisticas(p.post_ref, await estadisticasIG(id, c));
      hechas++;
    } catch (e) {
      if (e.codigo === 190) throw e;
      error = esPermiso(e) && p.red === 'Instagram'
        ? 'Falta el permiso de estadísticas de Instagram: vuelve a conectar la página con «Agregar o reconectar páginas».'
        : `Estadísticas: ${e.message}`.slice(0, 300);
      if (esPermiso(e)) break;
    }
  }
  await actualizarPagina(c.pagina.id, { estadisticas_error: error });
  return hechas;
}

// Foto diaria de seguidores de Facebook e Instagram (y ganados/perdidos de ayer en Instagram)
export async function fotoSeguidores(c) {
  try {
    const fb = await gget(`/${c.pageId}`, { fields: 'followers_count,fan_count' }, c.token);
    await guardarSeguidores(c.pagina.id, 'Facebook', fb.followers_count ?? fb.fan_count);
  } catch (e) { if (e.codigo === 190) throw e; }
  if (!c.igId) return;
  try {
    const ig = await gget(`/${c.igId}`, { fields: 'followers_count' }, c.token);
    await guardarSeguidores(c.pagina.id, 'Instagram', ig.followers_count);
  } catch (e) { if (e.codigo === 190) throw e; }
  try {
    const { hoy, ayer } = diasGT();
    const d = await gget(`/${c.igId}/insights`, { metric: 'follows_and_unfollows', period: 'day', metric_type: 'total_value', breakdown: 'follow_type',
      since: Math.floor(fechaGT(ayer).getTime() / 1000), until: Math.floor(fechaGT(hoy).getTime() / 1000) }, c.token);
    const res = d.data?.[0]?.total_value?.breakdowns?.[0]?.results || [];
    const de = (t) => res.find(r => r.dimension_values?.[0] === t)?.value ?? null;
    if (res.length) await guardarMovimiento(c.pagina.id, 'Instagram', ayer, de('FOLLOWER'), de('NON_FOLLOWER'));
  } catch { /* Instagram solo lo da a cuentas con 100 seguidores o más, y con el permiso de estadísticas */ }
}

// ── 2. Prueba de conexión (Fase 0): no guarda nada ──
export async function probarConexion(paginaId) {
  const c = await credenciales(paginaId);
  const reporte = { pagina: c.pagina.nombre, instagram: c.pagina.ig_usuario || null, facebook: [], instagramMuestras: [], conclusiones: [] };
  const posts = await gget(`/${c.pageId}/posts`, { fields: CAMPOS_POST, limit: 5 }, c.token).then(d => d.data || []);
  let conAutor = 0, totalCom = 0, conChapa = 0;
  for (const p of posts) {
    const coms = await gget(`/${p.id}/comments`, { fields: CAMPOS_COM_FB, filter: 'stream', limit: 10 }, c.token).then(d => d.data || []);
    totalCom += coms.length;
    conAutor += coms.filter(k => k.from?.id).length;
    const chapas = extraerChapas(p.message);
    if (chapas.length) conChapa++;
    reporte.facebook.push({
      texto: String(p.message || '').slice(0, 280), fecha: p.created_time, enlace: p.permalink_url, chapas,
      reacciones: p.reactions?.summary?.total_count ?? null, comentariosTotal: p.comments?.summary?.total_count ?? null,
      comentarios: coms.slice(0, 5).map(k => ({ texto: k.message, autor: k.from?.name || null, autorId: k.from?.id || null, fecha: k.created_time })),
    });
  }
  if (c.igId) {
    const medias = await gget(`/${c.igId}/media`, { fields: CAMPOS_MEDIA, limit: 3 }, c.token).then(d => d.data || []);
    for (const m of medias) {
      const coms = await gget(`/${m.id}/comments`, { fields: 'id,text,timestamp,username,from{id,username}', limit: 10 }, c.token).then(d => d.data || []).catch(() => []);
      reporte.instagramMuestras.push({ texto: String(m.caption || '').slice(0, 200), fecha: m.timestamp, enlace: m.permalink,
        comentarios: coms.slice(0, 5).map(k => ({ texto: k.text, autor: k.username || k.from?.username || null })) });
    }
  }
  reporte.conclusiones.push(totalCom === 0 ? 'Las publicaciones de muestra no tienen comentarios todavía.'
    : conAutor === totalCom ? `✓ Facebook entrega quién comentó (${conAutor} de ${totalCom}). Amenazas y reincidentes funcionarán con datos de Facebook.`
    : conAutor === 0 ? `✗ Facebook NO entrega quién comentó (0 de ${totalCom}). El análisis de cuentas hostiles solo podrá usar Instagram, TikTok y X.`
    : `△ Facebook entrega el autor solo en ${conAutor} de ${totalCom} comentarios.`);
  reporte.conclusiones.push(conChapa ? `✓ Se detectaron chapas en ${conChapa} de ${posts.length} publicaciones.` : `△ No se detectaron chapas (#chapa) en las ${posts.length} publicaciones de muestra.`);
  reporte.conclusiones.push(c.igId ? '✓ La cuenta de Instagram está vinculada a la página.' : '✗ No hay cuenta de Instagram de empresa vinculada a esta página.');
  // ¿Llegan las visualizaciones?
  if (posts[0]) {
    const e = await estadisticasFB(posts[0].id, c).catch(() => ({}));
    reporte.conclusiones.push(e.vistas != null || e.alcance != null ? `✓ Facebook entrega las visualizaciones (${e.vistas ?? e.alcance} en la última publicación).` : '△ Facebook no entregó visualizaciones de la última publicación (puede tardar unas horas en una publicación nueva).');
  }
  if (c.igId && reporte.instagramMuestras.length) {
    const m = (await gget(`/${c.igId}/media`, { fields: 'id', limit: 1 }, c.token).catch(() => ({}))).data?.[0];
    if (m) {
      try { const e = await estadisticasIG(m.id, c); reporte.conclusiones.push(e.vistas != null || e.alcance != null ? '✓ Instagram entrega las visualizaciones.' : '△ Instagram aún no tiene visualizaciones de la última publicación (pueden tardar hasta 48 horas).'); }
      catch (e) { reporte.conclusiones.push(esPermiso(e) ? '✗ Falta el permiso de estadísticas de Instagram: vuelve a conectar con «Agregar o reconectar páginas».' : `△ Instagram: ${e.message}`); }
    }
  }
  await actualizarPagina(c.pagina.id, { estado: 'conectado', ultimo_error: null });
  return reporte;
}

// ── Guardado ──
async function guardarPost({ ref, red, texto, fechaHora, enlace, likes, comentarios, compartidos, alcance }, c) {
  await query(`
    INSERT INTO publicaciones (post_ref, red, fecha, fecha_hora, texto, enlace, likes, comentarios, compartidos, alcance, chapas, origen, pagina, lugar_procesado, tema, pagina_id)
    VALUES ($1,$2,($3::timestamptz AT TIME ZONE 'America/Guatemala')::date,$3,$4,$5,$6,$7,$8,COALESCE($9,0),$10,'meta',$11,false,'',$12)
    ON CONFLICT (post_ref) WHERE post_ref IS NOT NULL DO UPDATE SET likes=$6, comentarios=$7, compartidos=GREATEST(publicaciones.compartidos, $8),
      alcance=GREATEST(publicaciones.alcance, COALESCE($9,0)), texto=$4, chapas=$10`,
    [ref, red, fechaHora, texto || '', enlace, likes || 0, comentarios || 0, compartidos || 0, alcance, extraerChapas(texto), c.pagina.nombre, c.pagina.id]);
}

async function importarComentariosFB(post, c, reservar = false) {
  const coms = await comentariosFacebook(post.id, c);
  const regs = coms.filter(k => k.message).map(k => ({
    texto: k.message, autor: k.from?.name || null, profileId: k.from?.id || null, fecha: k.created_time, likes: k.like_count || 0,
    permalink: k.permalink_url || null, plataformaId: k.id, postRef: 'fb:' + post.id, red: 'Facebook',
    deLaPagina: !!k.from?.id && k.from.id === c.pageId, parentId: k.parent?.id || null,
  }));
  const g = regs.length ? await guardarMenciones(regs, { red: 'Facebook', origen: 'meta', paginaId: c.pagina.id, reservar }) : { insertados: 0 };
  await query(`UPDATE publicaciones SET comentarios_sync_en=now() WHERE post_ref=$1`, ['fb:' + post.id]);
  return g.insertados;
}
async function importarComentariosIG(media, c, reservar = false) {
  const coms = await comentariosInstagram(media.id, c);
  const regs = coms.filter(k => k.text).map(k => ({
    texto: k.text, autor: k.username || k.from?.username || null, username: k.username || k.from?.username || null,
    profileId: k.from?.id || k.username || null, fecha: k.timestamp, likes: k.like_count || 0,
    permalink: media.permalink, plataformaId: k.id, postRef: 'ig:' + media.id, red: 'Instagram',
    deLaPagina: (!!c.igId && k.from?.id === c.igId) || (!!c.pagina.ig_usuario && (k.username || k.from?.username) === c.pagina.ig_usuario),
    parentId: k.parent || null,
  }));
  const g = regs.length ? await guardarMenciones(regs, { red: 'Instagram', origen: 'meta', paginaId: c.pagina.id, reservar }) : { insertados: 0 };
  await query(`UPDATE publicaciones SET comentarios_sync_en=now() WHERE post_ref=$1`, ['ig:' + media.id]);
  return g.insertados;
}

// ── 4. Sincronización periódica (cada hora) ──
export async function sincronizar({ dias = 14, rapida = false } = {}) {
  const paginas = await paginasConectadas();
  if (!paginas.length) return { omitido: true };
  let posts = 0, nuevos = 0;
  const detalle = [], errores = [];
  for (const pg of paginas) {
    let c;
    try {
      c = await credenciales(pg.id);
      const r = await sincronizarPagina(c, dias, rapida);
      posts += r.posts; nuevos += r.nuevos;
      detalle.push({ pagina: pg.nombre, ...r });
      await actualizarPagina(pg.id, { ultima_sync: new Date(), estado: 'conectado', ultimo_error: null });
    } catch (e) {
      await manejarErrorToken(e, pg);
      errores.push(`${pg.nombre}: ${e.message}`);
    }
  }
  if (!detalle.length && errores.length) throw new Error(errores.join(' · '));
  await analizarPostsPendientes();
  const a = await procesarTodoPendiente();
  invalidarCache();
  return { posts, nuevos, analizados: a.analizados, pausado: a.pausado, paginas: detalle, errores };
}

// Guarda una publicación de Facebook y sus comentarios. Devuelve cuántos comentarios nuevos entraron.
async function procesarPostFB(p, c, reservar = false) {
  await guardarPost({ ref: 'fb:' + p.id, red: 'Facebook', texto: p.message, fechaHora: p.created_time, enlace: p.permalink_url,
    likes: p.reactions?.summary?.total_count, comentarios: p.comments?.summary?.total_count, compartidos: p.shares?.count, alcance: null }, c);
  return (p.comments?.summary?.total_count || 0) > 0 ? importarComentariosFB(p, c, reservar) : 0;
}
async function procesarMediaIG(m, c, reservar = false) {
  await guardarPost({ ref: 'ig:' + m.id, red: 'Instagram', texto: m.caption, fechaHora: m.timestamp, enlace: m.permalink,
    likes: m.like_count, comentarios: m.comments_count, compartidos: 0, alcance: null }, c);
  return (m.comments_count || 0) > 0 ? importarComentariosIG(m, c, reservar) : 0;
}

async function sincronizarPagina(c, dias, rapida = false) {
  const desde = new Date(Date.now() - dias * 86400000).toISOString();
  let posts = 0, nuevos = 0;
  const s = contadorSaltadas();
  for (const p of await postsFacebook({ desde, maximo: 500 }, c)) {
    try { nuevos += await procesarPostFB(p, c); posts++; s.ok(); } catch (e) { s.saltar('fb:' + p.id, e); }
  }
  for (const m of await mediaInstagram({ desde, maximo: 300 }, c)) {
    try { nuevos += await procesarMediaIG(m, c); posts++; s.ok(); } catch (e) { s.saltar('ig:' + m.id, e); }
  }
  if (s.lista.length) console.warn(`[META] ${c.pagina.nombre}: se saltaron ${s.lista.length} publicaciones que Meta no deja leer (${s.lista[0].error})`);
  // La revisión completa (cada hora) también trae visualizaciones y seguidores; la rápida (cada 15 min) no
  let estadisticas = 0;
  if (!rapida) { estadisticas = await actualizarEstadisticas(c); await fotoSeguidores(c); }
  return { posts, nuevos, estadisticas, saltadas: s.lista.length };
}

// ── 5. Historial desde una fecha: primero se estima, luego se aprueba ──
async function costoPorComentario() {
  const { modelo } = await configuracion('clasificar');
  const [pin, pout] = await precioDe(modelo);
  const lote = await lotesDisponibles();
  // Entrada: su parte de las instrucciones (que van una vez por cada 20) + el comentario + su parte de la publicación.
  // Salida: ~130 tokens por comentario. En lote, mitad de precio.
  const entrada = (await promptComentarios([])).length / 3.5 / LOTE + 50;
  const teorico = (entrada * pin + 130 * pout) / 1e6 * (lote ? 0.5 : 1);
  // Si ya hubo análisis en lote, se usa lo que de verdad costó (con margen), si es mayor
  const real = lote ? await costoRealPorComentario() : null;
  return Math.max(teorico, real || 0);
}

export async function estimarHistorial(desde, paginaId) {
  const c = await credenciales(paginaId);
  const posts = await postsFacebook({ desde, maximo: 5000 }, c);
  let comentarios = posts.reduce((s, p) => s + (p.comments?.summary?.total_count || 0), 0);
  const medias = await mediaInstagram({ desde, maximo: 3000 }, c);
  comentarios += medias.reduce((s, m) => s + (m.comments_count || 0), 0);
  const conIA = Math.round(comentarios * 0.8); // ~20% suele ser ruido y no pasa por IA
  const costo = conIA * (await costoPorComentario());
  return { desde, pagina: c.pagina.nombre, publicacionesFacebook: posts.length, publicacionesInstagram: medias.length, comentarios, comentariosConIA: conIA, costoEstimado: Math.round(costo * 100) / 100 };
}

let trabajoCorriendo = false;
export async function iniciarHistorial(desde, presupuesto, usuario, paginaId) {
  if (trabajoCorriendo) throw new Error('Ya hay una importación en curso.');
  const c = await credenciales(paginaId);
  const { rows } = await query(`INSERT INTO trabajos (tipo, estado, datos, creado_por) VALUES ('historial_meta','corriendo',$1,$2) RETURNING id`,
    [JSON.stringify({ desde, presupuesto, pagina: c.pagina.nombre, posts: 0, comentarios: 0, analizados: 0, inicio: new Date().toISOString() }), usuario]);
  const id = rows[0].id;
  correrHistorial(id, desde, presupuesto, c).catch(async (e) => {
    await query(`UPDATE trabajos SET estado='error', error=$1, actualizado_en=now() WHERE id=$2`, [e.message, id]);
    await manejarErrorToken(e, c.pagina);
  });
  return id;
}

async function actualizarTrabajo(id, cambios, estado) {
  await query(`UPDATE trabajos SET datos = datos || $1::jsonb, estado=COALESCE($2, estado), actualizado_en=now() WHERE id=$3`, [JSON.stringify(cambios), estado || null, id]);
}

async function correrHistorial(id, desde, presupuesto, c) {
  trabajoCorriendo = true;
  let posts = 0, comentarios = 0, detenido = null;
  const s = contadorSaltadas();
  const avance = () => ({ posts, comentarios, saltadas: s.lista.length, ejemplosSaltadas: s.lista.slice(-5) });
  try {
    // 1. Importar. Una publicación que Meta no deja leer se salta; solo se detiene si se pierde la
    //    conexión o si fallan muchas seguidas. Aun así, lo que ya entró se analiza (paso 2).
    try {
      for (const p of await postsFacebook({ desde, maximo: 5000 }, c)) {
        try { comentarios += await procesarPostFB(p, c, true); s.ok(); } catch (e) { s.saltar('fb:' + p.id, e); }
        if (++posts % 20 === 0) await actualizarTrabajo(id, avance());
      }
      for (const m of await mediaInstagram({ desde, maximo: 3000 }, c)) {
        try { comentarios += await procesarMediaIG(m, c, true); s.ok(); } catch (e) { s.saltar('ig:' + m.id, e); }
        if (++posts % 20 === 0) await actualizarTrabajo(id, avance());
      }
    } catch (e) { detenido = e; }
    await actualizarTrabajo(id, { ...avance(), fase: 'analizando' });
    try { await analizarPostsPendientes(500); } catch (e) { console.error('[HISTORIAL] publicaciones:', e.message); }

    // 2. El análisis de lo importado va en lote con descuento, dentro del presupuesto aprobado
    let loteId = null;
    try { loteId = await iniciarAnalisis({ alcance: 'pendientes', presupuesto, usuario: 'historial', pagina: c.pagina.nombre, importacion: id }); }
    catch (e) {
      await actualizarTrabajo(id, { aviso: e.message });
      await query(`UPDATE menciones SET clasificado_por='basico' WHERE clasificado_por='historial'`); // vuelve a la cola normal
    }
    await actualizarPagina(c.pagina.id, { ultima_sync: new Date() });
    invalidarCache();
    const saltadas = s.lista.length ? ` Se saltaron ${s.lista.length} publicaciones que Meta no deja leer.` : '';
    if (detenido) {
      await query(`UPDATE trabajos SET estado='error', error=$1, datos = datos || $2::jsonb, actualizado_en=now() WHERE id=$3`,
        [detenido.message, JSON.stringify({ fase: 'detenido', analisis: loteId }), id]);
      await manejarErrorToken(detenido, c.pagina);
      await avisar(`⚠️ <b>EMETRA Analítica</b>\nLa importación del historial de ${esc(c.pagina.nombre)} se detuvo: ${esc(detenido.message)}\nAlcanzaron a entrar ${posts} publicaciones y ${comentarios} comentarios nuevos${loteId ? ', que ya se están analizando' : ''}.${saltadas}`, 'fallas');
      return;
    }
    await actualizarTrabajo(id, { fase: 'terminado', analisis: loteId }, 'terminado');
    await avisar(`✅ <b>EMETRA Analítica</b>\nTerminó la importación del historial de Facebook e Instagram de ${esc(c.pagina.nombre)}: ${posts} publicaciones y ${comentarios} comentarios nuevos.${saltadas} El análisis con IA sigue en lote (con descuento) y avisará al terminar.`, 'gasto');
  } finally { trabajoCorriendo = false; }
}

// ── Ocultar un comentario en la página (solo administradores; queda en auditoría) ──
export async function ocultarComentario(mencion, ocultar = true) {
  const c = await credenciales(mencion.pagina_id);
  if (mencion.red === 'Facebook') await gpost(`/${mencion.plataforma_id}`, { is_hidden: String(ocultar) }, c.token);
  else if (mencion.red === 'Instagram') await gpost(`/${mencion.plataforma_id}`, { hide: String(ocultar) }, c.token);
  else throw new Error('Solo se pueden ocultar comentarios de Facebook o Instagram conectados.');
  await query(`UPDATE menciones SET oculto=$1 WHERE id=$2`, [ocultar, mencion.id]);
}
