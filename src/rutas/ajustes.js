// ─── Ajustes del administrador: llaves de APIs, IA, Google, Telegram y Meta ───
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo, requiereAdmin, firmarEstado, verificarEstado } from '../auth.js';
import { auditar, ruta, errorPublico, invalidarCache } from '../util.js';
import { obtener, guardar, estadoLlave, EDITABLES_PANEL, obtenerJSON } from '../ajustes.js';
import { PROVEEDORES, listarModelos, gastoDelMes, configuracion } from '../ia.js';
import { usoGoogleMes } from '../lugares.js';
import * as tg from '../telegram.js';
import * as meta from '../meta.js';
import * as threads from '../threads.js';
import { paginasPermitidas, actualizarPagina } from '../paginas.js';
import { categoriasNoticias, CATEGORIAS_BASE } from '../clasificador-medios.js';
import { probarPalabras } from '../avisos.js';

const L = [requiereLogin, requiereAcuerdo];
const A = [...L, requiereAdmin];

// Dirección del tablero a la que se vuelve después de conectar con Facebook.
// Solo se aceptan los orígenes permitidos (los mismos de CORS) o localhost.
function paginaDeRegreso(referer) {
  try {
    const u = new URL(String(referer || ''));
    const permitidos = (process.env.CORS_ORIGIN || 'https://analisisemetra.github.io').split(',').map(x => x.trim());
    const ok = (permitidos.includes('*') && u.protocol === 'https:') || permitidos.includes(u.origin) || ['localhost', '127.0.0.1'].includes(u.hostname);
    return ok ? u.origin + u.pathname : null;
  } catch { return null; }
}

export default function (app) {
  // Lo que el navegador necesita (la llave de Maps se protege por dominio en Google)
  app.get('/api/config-publica', ...L, ruta(async (req, res) => {
    res.json({ mapsKey: await obtener('google.maps_key') || null });
  }));

  // Cuántos avisos de palabras graves habrían llegado en los últimos 30 días (para ajustar la lista)
  app.get('/api/avisos/probar', ...A, ruta(async (req, res) => {
    res.json(await probarPalabras(req.query.palabras != null ? String(req.query.palabras).slice(0, 2000) : null));
  }));

  app.get('/api/ajustes', ...A, ruta(async (req, res) => {
    const llaves = {};
    for (const [p, def] of Object.entries(PROVEEDORES)) llaves[p] = { nombre: def.nombre, ...(await estadoLlave(def.llave)) };
    res.json({
      ia: {
        llaves,
        clasificar: await configuracion('clasificar').then(c => ({ proveedor: c.proveedor, modelo: c.modelo })),
        redactar: await configuracion('redactar').then(c => ({ proveedor: c.proveedor, modelo: c.modelo })),
        tope: parseFloat(await obtener('ia.tope_mensual')),
        precios: await obtenerJSON('ia.precios', {}),
        gastoMes: await gastoDelMes(),
      },
      google: {
        maps: { configurada: !!(await obtener('google.maps_key')), valor: await obtener('google.maps_key') || '' },
        geocoding: await estadoLlave('google.geocoding_key'),
        tope: parseInt(await obtener('google.tope_mensual')),
        usoMes: await usoGoogleMes(),
      },
      telegram: {
        token: await estadoLlave('telegram.bot_token'),
        bot: await obtener('telegram.bot_usuario'),
        tipos: tg.TIPOS_AVISO, soloAdmin: tg.SOLO_ADMIN,
      },
      meta: {
        appId: await obtener('meta.app_id') || '',
        secreto: await estadoLlave('meta.app_secret'),
        version: await obtener('meta.version'),
        ...(await meta.estadoMeta()),
        threadsApp: { appId: await obtener('threads.app_id') || '', secreto: await estadoLlave('threads.app_secret'),
          redirectUri: (await threads.configuracionThreads()).redirect },
      },
      app: { urlFrontend: await obtener('app.url_frontend'), urlBackend: await obtener('app.url_backend') },
      avisos: { incendio: parseInt(await obtener('avisos.incendio')), picoFactor: parseFloat(await obtener('avisos.pico_factor')),
        picoMinimo: parseInt(await obtener('avisos.pico_minimo')), palabras: await obtener('avisos.palabras') },
      noticias: { categorias: await categoriasNoticias(), deFabrica: CATEGORIAS_BASE },
    });
  }));

  app.put('/api/ajustes', ...A, ruta(async (req, res) => {
    const cambios = req.body || {};
    const hechos = [];
    for (const [clave, valor] of Object.entries(cambios)) {
      if (!EDITABLES_PANEL.includes(clave)) throw errorPublico('No se puede cambiar: ' + clave);
      if (clave === 'ia.tope_mensual' && (isNaN(parseFloat(valor)) || parseFloat(valor) < 0)) throw errorPublico('El tope debe ser un número.');
      if (clave.endsWith('.proveedor') && !PROVEEDORES[valor]) throw errorPublico('Proveedor de IA inválido.');
      if (clave === 'avisos.incendio' && !(parseInt(valor) >= 3)) throw errorPublico('El umbral de publicación que se incendia debe ser 3 o más.');
      if (clave === 'avisos.pico_factor' && !(parseFloat(valor) >= 1.5)) throw errorPublico('El pico de zona debe ser al menos 1.5 veces lo normal.');
      if (clave === 'avisos.pico_minimo' && !(parseInt(valor) >= 1)) throw errorPublico('El mínimo de quejas debe ser 1 o más.');
      if (clave === 'medios.categorias' && String(valor).trim() && String(valor).split(',').filter(x => x.trim()).length < 2) throw errorPublico('Deja al menos dos categorías (o vacío para usar las de fábrica).');
      await guardar(clave, typeof valor === 'string' ? valor.trim() : valor, req.usuario.usuario);
      hechos.push(clave);
    }
    // Si cambian las categorías de noticias, se vuelven a catalogar las notas (cuesta centavos)
    if (cambios['medios.categorias'] !== undefined) await query(`UPDATE menciones_alertas SET clasif_version=NULL`);
    if (cambios['telegram.bot_token']) { try { await tg.verificarBot(); } catch (e) { throw errorPublico('El token de Telegram no funcionó: ' + e.message); } }
    // nunca se escribe el valor de una llave en la auditoría
    await auditar('[AJUSTES]', `${req.usuario.usuario} cambió: ${hechos.join(', ')}`, req.usuario.usuario);
    res.json({ ok: true, cambiados: hechos });
  }));

  // Probar una llave de IA y ver qué modelos ofrece
  app.get('/api/ajustes/modelos/:proveedor', ...A, ruta(async (req, res) => {
    try { res.json({ modelos: await listarModelos(req.params.proveedor) }); }
    catch (e) { throw errorPublico(e.message); }
  }));

  // ── Telegram: destinatarios ──
  app.get('/api/telegram/destinatarios', ...A, ruta(async (req, res) => {
    try { await tg.procesarActualizaciones(); } catch { /* sin token o sin red: se muestra lo que haya */ }
    res.json(await tg.listarDestinatarios());
  }));
  app.post('/api/telegram/destinatarios', ...A, ruta(async (req, res) => {
    if (!req.body?.usuarioId) throw errorPublico('Elige el usuario del tablero de esta persona.');
    let id;
    try { id = await tg.crearDestinatario(req.body, req.usuario.usuario); } catch (e) { throw errorPublico(e.message); }
    await auditar('[TELEGRAM]', `${req.usuario.usuario} agregó un destinatario de avisos (usuario ${req.body.usuarioId})`, req.usuario.usuario);
    res.status(201).json((await tg.listarDestinatarios()).find(d => d.id === id));
  }));
  app.patch('/api/telegram/destinatarios/:id', ...A, ruta(async (req, res) => {
    try { await tg.editarDestinatario(parseInt(req.params.id), req.body || {}); } catch (e) { throw errorPublico(e.message); }
    res.json({ ok: true });
  }));
  app.delete('/api/telegram/destinatarios/:id', ...A, ruta(async (req, res) => {
    await tg.borrarDestinatario(parseInt(req.params.id));
    await auditar('[TELEGRAM]', `${req.usuario.usuario} quitó un destinatario de avisos`, req.usuario.usuario);
    res.json({ ok: true });
  }));
  app.post('/api/telegram/destinatarios/:id/prueba', ...A, ruta(async (req, res) => {
    try { await tg.enviarPrueba(parseInt(req.params.id)); } catch (e) { throw errorPublico(e.message); }
    res.json({ ok: true });
  }));

  // ── Meta (Facebook e Instagram) ──
  app.post('/api/meta/iniciar', ...A, ruta(async (req, res) => {
    // Se recuerda desde qué página del tablero se pidió, para volver ahí después de Facebook
    const volver = paginaDeRegreso(req.body?.volver) || paginaDeRegreso(req.headers.referer);
    try { res.json({ url: await meta.urlConexion(firmarEstado({ admin: req.usuario.id, tipo: 'meta', volver })) }); }
    catch (e) { throw errorPublico(e.message); }
  }));
  // Facebook regresa aquí después de que el administrador autoriza (no lleva sesión del tablero)
  app.get('/api/meta/callback', ruta(async (req, res) => {
    let front = await obtener('app.url_frontend');
    const volver = (estado, msg) => res.redirect(`${front}#ajustes?meta=${estado}&msg=${encodeURIComponent(msg || '')}`);
    try {
      const est = verificarEstado(String(req.query.state || ''));
      if (est.volver) front = est.volver;
      if (est.tipo !== 'meta') throw new Error('Estado inválido');
      const { rows } = await query(`SELECT rol FROM usuarios WHERE id=$1`, [est.admin]);
      if (rows[0]?.rol !== 'admin') throw new Error('Solo un administrador puede conectar Meta.');
    } catch { return volver('error', 'El enlace de conexión venció o no es válido. Intenta de nuevo.'); }
    if (req.query.error) return volver('error', req.query.error_description || 'Se canceló la conexión.');
    try {
      const r = await meta.procesarCallback(String(req.query.code || ''));
      await auditar('[META]', `Se conectó la cuenta de Meta${r.elegida ? ': ' + r.elegida : ''}`, 'admin');
      return volver(r.elegir ? 'elegir' : 'ok', r.elegida ? `Conectado a ${r.elegida}` : 'Elige la página');
    } catch (e) { return volver('error', e.message); }
  }));
  // Elegir una página de la lista: como principal (EMETRA) o como página adicional
  app.post('/api/meta/elegir', ...A, ruta(async (req, res) => {
    const como = req.body?.como === 'principal' ? 'principal' : 'adicional';
    let r;
    try { r = await meta.elegirPagina(String(req.body?.id || ''), como); } catch (e) { throw errorPublico(e.message); }
    await auditar('[META]', `${req.usuario.usuario} agregó la página ${r.elegida} (${como})`, req.usuario.usuario);
    invalidarCache();
    res.json(r);
  }));
  app.post('/api/meta/desconectar', ...A, ruta(async (req, res) => {
    let p;
    try { p = await meta.desconectar(req.body?.paginaId); } catch (e) { throw errorPublico(e.message); }
    await auditar('[META]', `${req.usuario.usuario} desconectó la página ${p.nombre}`, req.usuario.usuario);
    res.json({ ok: true });
  }));
  // Fase 0: prueba sin guardar nada
  app.post('/api/meta/probar', ...A, ruta(async (req, res) => {
    try { res.json(await meta.probarConexion(req.body?.paginaId)); } catch (e) { throw errorPublico(e.message); }
  }));
  app.post('/api/meta/sincronizar', ...A, ruta(async (req, res) => {
    let r = { posts: 0, nuevos: 0, errores: [] };
    try { r = await meta.sincronizar(); if (r.omitido) r = { posts: 0, nuevos: 0, errores: [] }; }
    catch (e) { r.errores = [e.message]; }
    const t = await threads.sincronizarThreads().catch(e => ({ paginas: [], errores: [e.message] }));
    r.posts += t.paginas.reduce((s, x) => s + x.publicaciones, 0);
    r.errores = [...(r.errores || []), ...t.errores];
    invalidarCache();
    if (r.errores.length && !r.posts && !r.nuevos) throw errorPublico(r.errores.join(' · '));
    res.json(r);
  }));

  // ── Threads (cada página puede tener su cuenta de Threads) ──
  app.post('/api/threads/iniciar', ...A, ruta(async (req, res) => {
    const paginaId = parseInt(req.body?.paginaId, 10);
    if (!paginaId) throw errorPublico('Indica la página.');
    const volver = paginaDeRegreso(req.body?.volver) || paginaDeRegreso(req.headers.referer);
    try { res.json({ url: await threads.urlConexionThreads(firmarEstado({ admin: req.usuario.id, tipo: 'threads', paginaId, volver })) }); }
    catch (e) { throw errorPublico(e.message); }
  }));
  app.get('/api/threads/callback', ruta(async (req, res) => {
    let front = await obtener('app.url_frontend');
    const volver = (estado, msg) => res.redirect(`${front}#ajustes?meta=${estado}&msg=${encodeURIComponent(msg || '')}`);
    let est;
    try {
      est = verificarEstado(String(req.query.state || ''));
      if (est.volver) front = est.volver;
      if (est.tipo !== 'threads') throw new Error('Estado inválido');
      const { rows } = await query(`SELECT rol FROM usuarios WHERE id=$1`, [est.admin]);
      if (rows[0]?.rol !== 'admin') throw new Error('Solo un administrador puede conectar Threads.');
    } catch { return volver('error', 'El enlace de conexión venció o no es válido. Intenta de nuevo.'); }
    if (req.query.error) return volver('error', req.query.error_description || 'Se canceló la conexión con Threads.');
    try {
      const r = await threads.procesarCallbackThreads(String(req.query.code || ''), est.paginaId);
      await auditar('[THREADS]', `Se conectó Threads @${r.usuario || ''} a la página ${r.pagina}`, 'admin');
      return volver('ok', `Threads conectado${r.usuario ? ': @' + r.usuario : ''}`);
    } catch (e) { return volver('error', e.message); }
  }));
  app.post('/api/threads/desconectar', ...A, ruta(async (req, res) => {
    let p;
    try { p = await threads.desconectarThreads(req.body?.paginaId); } catch (e) { throw errorPublico(e.message); }
    await auditar('[THREADS]', `${req.usuario.usuario} desconectó Threads de la página ${p.nombre}`, req.usuario.usuario);
    res.json({ ok: true });
  }));
  app.post('/api/meta/historial/estimar', ...A, ruta(async (req, res) => {
    const desde = req.body?.desde || '2026-01-01';
    try { res.json(await meta.estimarHistorial(desde, req.body?.paginaId)); } catch (e) { throw errorPublico(e.message); }
  }));
  app.post('/api/meta/historial/importar', ...A, ruta(async (req, res) => {
    const { desde, presupuesto } = req.body || {};
    const p = parseFloat(presupuesto);
    if (!desde || isNaN(p) || p <= 0) throw errorPublico('Indica la fecha y el presupuesto aprobado.');
    try {
      const id = await meta.iniciarHistorial(desde, p, req.usuario.usuario, req.body?.paginaId);
      await auditar('[META]', `${req.usuario.usuario} aprobó importar el historial desde ${desde} con presupuesto de $${p}`, req.usuario.usuario);
      res.json({ ok: true, trabajo: id });
    } catch (e) { throw errorPublico(e.message); }
  }));
  // ── Páginas que se analizan ──
  // Lista para el selector del tablero: solo las que el usuario puede ver
  app.get('/api/paginas', ...L, ruta(async (req, res) => {
    const permitidas = await paginasPermitidas(req.usuario);
    res.json(permitidas.map(p => ({ id: p.id, nombre: p.nombre, principal: p.principal })));
  }));
  app.patch('/api/paginas/:id', ...A, ruta(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const cambios = {};
    if (typeof req.body?.nombre === 'string' && req.body.nombre.trim()) cambios.nombre = req.body.nombre.trim().slice(0, 80);
    if (typeof req.body?.activa === 'boolean') cambios.activa = req.body.activa;
    await actualizarPagina(id, cambios);
    await auditar('[PAGINA]', `${req.usuario.usuario} editó la página ${id}`, req.usuario.usuario);
    res.json({ ok: true });
  }));
  app.delete('/api/paginas/:id', ...A, ruta(async (req, res) => {
    const borrarDatos = req.body?.borrarDatos === true;
    if (borrarDatos && req.body?.confirmar !== 'BORRAR') throw errorPublico('Para borrar también sus datos escribe BORRAR.');
    let r;
    try { r = await meta.eliminarPagina(req.params.id, borrarDatos); } catch (e) { throw errorPublico(e.message); }
    await auditar('[PAGINA]', `${req.usuario.usuario} quitó la página ${r.nombre}${borrarDatos ? ` y borró ${r.comentarios} comentarios y ${r.publicaciones} publicaciones` : ''}`, req.usuario.usuario);
    res.json({ ok: true, ...r });
  }));

  // Importaciones y análisis en lote. Cada importación muestra lo que de verdad se analizó y gastó en
  // su análisis (que corre aparte, en lote); ese análisis no se repite como otra fila.
  app.get('/api/trabajos', ...A, ruta(async (req, res) => {
    const { rows } = await query(`SELECT * FROM trabajos ORDER BY creado_en DESC LIMIT 15`);
    const ligados = rows.filter(t => t.tipo === 'historial_meta' && t.datos?.analisis).map(t => Number(t.datos.analisis));
    const lotes = new Map(ligados.length
      ? (await query(`SELECT id, estado, datos FROM trabajos WHERE id = ANY($1)`, [ligados])).rows.map(l => [l.id, l]) : []);
    const vista = (t) => {
      const d = t.datos || {};
      if (t.tipo === 'analisis_lote') {
        return { posts: null, comentarios: d.total ?? d.enviados ?? 0, analizados: d.aplicados || 0, gastado: d.gastado || 0, presupuesto: d.presupuesto ?? 0,
          quedanFuera: d.quedanFuera || 0 };
      }
      const l = lotes.get(Number(d.analisis));
      return { posts: d.posts || 0, comentarios: d.comentarios || 0, analizados: l ? (l.datos?.aplicados || 0) : 0, gastado: l ? (l.datos?.gastado || 0) : 0,
        presupuesto: d.presupuesto ?? 0, analisisEstado: l ? (l.estado === 'terminado' ? 'terminado' : (l.datos?.fase || l.estado)) : null,
        porAnalizar: l ? Math.max(0, (l.datos?.total || 0) - (l.datos?.aplicados || 0)) : 0, quedanFuera: l?.datos?.quedanFuera || 0,
        saltadas: d.saltadas || 0 };
    };
    res.json(rows.filter(t => !(t.tipo === 'analisis_lote' && ligados.includes(t.id))).slice(0, 10).map(t => ({ ...t, vista: vista(t) })));
  }));
}
