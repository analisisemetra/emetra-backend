// ─── Datos: cargar Excel, revisar, exportar, respaldo, ocultar comentarios ───
// Todo aquí es SOLO para administradores.
import multer from 'multer';
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo, requiereAdmin } from '../auth.js';
import { auditar, ruta, errorPublico, invalidarCache, SIN_RUIDO } from '../util.js';
import { estadoLimpieza, ejecutarLimpieza } from '../limpieza.js';
import { estimarAnalisis, iniciarAnalisis } from '../analisis-lote.js';
import { leerDias, condFecha } from '../filtros.js';
import { procesarXlsx } from '../procesar-xlsx.js';
import { procesarTodoPendiente } from '../ingesta.js';
import { filtroComentarios } from '../analitica.js';
import { libroExcel, respaldoCompleto, COLS_MENCIONES } from '../respaldo.js';
import { analizarAmenazas } from '../amenazas.js';
import { ocultarComentario } from '../meta.js';
import { listarPaginas } from '../paginas.js';
import { buscarPersona, borrarPersona } from '../privacidad.js';

const A = [requiereLogin, requiereAcuerdo, requiereAdmin];
const subida = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 30 } });

function enviarExcel(res, buffer, nombre) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);
  res.send(buffer);
}
const hoy = () => new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10); // fecha de Guatemala

export default function (app) {
  // Varios Excel de una vez (TikTok, X, o cualquier export de ExportComments)
  app.post('/api/cargar', ...A, subida.any(), ruta(async (req, res) => {
    const archivos = req.files?.length ? req.files : [];
    if (!archivos.length) throw errorPublico('No se recibió ningún archivo.');
    const resultados = [];
    // A qué página pertenecen los comentarios (por defecto, la principal: EMETRA)
    let paginaId = null;
    if (req.body?.paginaId) {
      paginaId = parseInt(req.body.paginaId, 10);
      if (!(await listarPaginas()).some(p => p.id === paginaId)) throw errorPublico('Página no válida.');
    }
    for (const f of archivos) {
      try {
        const r = await procesarXlsx(f.buffer, { archivo: f.originalname, subidoPor: req.usuario.usuario, paginaId });
        resultados.push({ ok: true, ...r });
      } catch (e) {
        resultados.push({ ok: false, archivo: f.originalname, error: e.publico || e.message });
      }
    }
    const nuevos = resultados.reduce((s, r) => s + (r.nuevos || 0), 0);
    await auditar('[CARGA]', `${req.usuario.usuario} subió ${archivos.length} archivo(s): ${nuevos} comentarios nuevos`, req.usuario.usuario);
    invalidarCache();
    res.json({ resultados, nuevos });
  }));
  app.get('/api/cargas', ...A, ruta(async (req, res) => {
    res.json((await query('SELECT * FROM cargas ORDER BY creado_en DESC LIMIT 200')).rows);
  }));

  // Analizar ahora lo pendiente (por si se pausó por tope o no había llave)
  app.post('/api/analizar-pendientes', ...A, ruta(async (req, res) => {
    const r = await procesarTodoPendiente();
    invalidarCache();
    res.json(r);
  }));

  // Ocultar / mostrar un comentario en la página de Facebook o Instagram
  app.post('/api/menciones/:id/ocultar', ...A, ruta(async (req, res) => {
    const { rows } = await query(`SELECT * FROM menciones WHERE id=$1`, [req.params.id]);
    const m = rows[0]; if (!m) throw errorPublico('Comentario no encontrado.', 404);
    if (m.origen !== 'meta' || !m.plataforma_id) throw errorPublico('Solo se pueden ocultar comentarios que llegaron por la conexión con Meta.');
    const ocultar = req.body?.ocultar !== false;
    try { await ocultarComentario(m, ocultar); } catch (e) { throw errorPublico(e.message); }
    await auditar('[OCULTAR]', `${req.usuario.usuario} ${ocultar ? 'ocultó' : 'volvió a mostrar'} en ${m.red} el comentario de ${m.autor || 'desconocido'}: "${String(m.texto).slice(0, 80)}"`, req.usuario.usuario);
    res.json({ ok: true, oculto: ocultar });
  }));

  // ── Exportar a Excel (solo administradores) ──
  app.get('/api/exportar/:seccion', ...A, ruta(async (req, res) => {
    const s = req.params.seccion, dias = leerDias(req);
    let hojas;
    if (s === 'comentarios') {
      const params = []; const where = filtroComentarios(req.query, params);
      hojas = [{ nombre: 'Comentarios', filas: (await query(`SELECT ${COLS_MENCIONES} FROM menciones WHERE ${where} ORDER BY fecha DESC NULLS LAST LIMIT 50000`, params)).rows }];
    } else if (s === 'denuncias') {
      hojas = [{ nombre: 'Denuncias', filas: (await query(`SELECT m.id, m.fecha, m.red, d.zona, m.colonia, m.direccion, m.dolor, m.senalado AS a_quien_culpa, m.texto, m.permalink,
        d.estado, u.nombre AS asignada_a, d.atendida_en, d.atendida_por, d.nota FROM denuncia_estado d JOIN menciones m ON m.id=d.mencion_id LEFT JOIN usuarios u ON u.id=d.asignada_a
        WHERE ${condFecha(dias, 'm.fecha')} ORDER BY m.fecha DESC NULLS LAST`)).rows }];
    } else if (s === 'zonas' || s === 'colonias') {
      hojas = [{ nombre: 'Colonias', filas: (await query(`SELECT zona, colonia, COUNT(*)::int AS comentarios, SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos
        FROM menciones WHERE ${SIN_RUIDO} AND ${condFecha(dias)} AND (zona IS NOT NULL OR colonia IS NOT NULL) GROUP BY 1,2 ORDER BY 4 DESC`)).rows }];
    } else if (s === 'amenazas') {
      const r = await analizarAmenazas({ dias });
      hojas = [{ nombre: 'Cuentas', filas: r.cuentas.map(c => ({ autor: c.autor, usuario: c.username, red: c.red, puntaje: c.puntaje, nivel: c.nivel, bando: c.bando, comentarios: c.comentarios, negativos: c.negativos, seguidores: c.followers, enlace: c.enlace })) },
        { nombre: 'Red', filas: r.red.aristas }, { nombre: 'Amplificadores', filas: r.amplificadores.map(a => ({ autor: a.autor, red: a.red, seguidores: a.followers, negativos: a.negativos, impacto: a.impacto })) }];
    } else if (s === 'medios') {
      hojas = [{ nombre: 'Noticias', filas: (await query(`SELECT publicado, medio, titulo, enlace, sentimiento_medio AS postura, motivo_medio AS motivo FROM menciones_alertas
        WHERE ${condFecha(dias, 'publicado')} ORDER BY publicado DESC NULLS LAST`)).rows }];
    } else if (s === 'chapas') {
      hojas = [{ nombre: 'Chapas', filas: (await query(`SELECT c AS chapa, p.fecha, p.red, p.tipo_hecho, p.zona, p.colonia, p.lugar_texto, p.texto, p.enlace, p.likes, p.comentarios
        FROM publicaciones p CROSS JOIN LATERAL unnest(p.chapas) AS c WHERE ${condFecha(dias, 'p.fecha')} ORDER BY c, p.fecha`)).rows }];
    } else if (s === 'publicacion') {
      const ref = String(req.query.ref || '');
      const post = (await query(`SELECT post_ref, red, fecha, texto, enlace, likes, comentarios, compartidos, alcance, chapas, tipo_hecho, zona, colonia FROM publicaciones WHERE post_ref=$1`, [ref])).rows;
      hojas = [{ nombre: 'Publicación', filas: post },
        { nombre: 'Comentarios', filas: (await query(`SELECT ${COLS_MENCIONES} FROM menciones WHERE post_ref=$1 ORDER BY fecha`, [ref])).rows }];
    } else if (s === 'bitacora') {
      hojas = [{ nombre: 'Bitácora', filas: (await query(`SELECT * FROM bitacora WHERE ${condFecha(dias, 'fecha')} ORDER BY fecha`)).rows }];
    } else throw errorPublico('Sección desconocida.', 404);
    await auditar('[EXPORTAR]', `${req.usuario.usuario} descargó Excel de ${s}${dias ? ` (${dias} días)` : ''}`, req.usuario.usuario);
    enviarExcel(res, libroExcel(hojas), `emetra-${s}-${hoy()}.xlsx`);
  }));

  // ── Respaldo completo ──
  app.get('/api/respaldo', ...A, ruta(async (req, res) => {
    const redes = req.query.redes ? String(req.query.redes).split(',') : null;
    const buf = await respaldoCompleto({ redes });
    await query(`INSERT INTO ajustes (clave, valor) VALUES ('respaldo.ultimo', $1) ON CONFLICT (clave) DO UPDATE SET valor=$1, actualizado_en=now()`,
      [JSON.stringify({ en: new Date().toISOString(), redes: redes || 'todo', por: req.usuario.usuario })]);
    await auditar('[RESPALDO]', `${req.usuario.usuario} descargó el respaldo${redes ? ' de ' + redes.join(', ') : ' completo'}`, req.usuario.usuario);
    enviarExcel(res, buf, `emetra-respaldo${redes ? '-' + redes.join('-').toLowerCase() : ''}-${hoy()}.xlsx`);
  }));

  // ── Empezar de cero con Facebook e Instagram (TikTok y X NO se tocan) ──
  // Exige haber descargado el respaldo de Facebook/Instagram en las últimas 24 horas.
  app.get('/api/datos/conteo-meta', ...A, ruta(async (req, res) => {
    const { rows } = await query(`SELECT red, origen, COUNT(*)::int AS n FROM menciones GROUP BY 1,2 ORDER BY 1,2`);
    const resp = (await query(`SELECT valor FROM ajustes WHERE clave='respaldo.ultimo'`)).rows[0];
    res.json({ conteo: rows, ultimoRespaldo: resp ? JSON.parse(resp.valor) : null });
  }));
  app.post('/api/datos/borrar-facebook-instagram', ...A, ruta(async (req, res) => {
    if (req.body?.confirmar !== 'BORRAR') throw errorPublico('Escribe BORRAR para confirmar.');
    const resp = (await query(`SELECT valor FROM ajustes WHERE clave='respaldo.ultimo'`)).rows[0];
    const r = resp ? JSON.parse(resp.valor) : null;
    const reciente = r && (Date.now() - new Date(r.en).getTime() < 24 * 3600 * 1000);
    if (!reciente) throw errorPublico('Primero descarga el respaldo (hace menos de 24 horas). Es la única copia de esos comentarios.');
    const { rowCount } = await query(`DELETE FROM menciones WHERE red IN ('Facebook','Instagram') AND COALESCE(origen,'excel') <> 'meta'`);
    await auditar('[BORRADO]', `${req.usuario.usuario} borró ${rowCount} comentarios de Facebook/Instagram cargados por Excel (TikTok y X intactos)`, req.usuario.usuario);
    invalidarCache();
    res.json({ ok: true, borrados: rowCount });
  }));

  // ── Análisis en lote con descuento (historial pendiente o volver a analizar lo anterior) ──
  app.get('/api/analisis/estimar', ...A, ruta(async (req, res) => {
    try { res.json(await estimarAnalisis(String(req.query.alcance || 'reanalisis'))); } catch (e) { throw errorPublico(e.message); }
  }));
  app.post('/api/analisis/lote', ...A, ruta(async (req, res) => {
    const alcance = String(req.body?.alcance || ''), presupuesto = parseFloat(req.body?.presupuesto);
    if (isNaN(presupuesto) || presupuesto <= 0) throw errorPublico('Indica el presupuesto aprobado.');
    let id;
    try { id = await iniciarAnalisis({ alcance, presupuesto, usuario: req.usuario.usuario }); } catch (e) { throw errorPublico(e.message); }
    await auditar('[IA]', `${req.usuario.usuario} aprobó el análisis en lote (${alcance}) con presupuesto de $${presupuesto}`, req.usuario.usuario);
    res.json({ ok: true, trabajo: id });
  }));

  // ── Privacidad: borrar los comentarios de una persona que lo pidió (y no volver a traerlos) ──
  // Va bajo /api/datos/ para buscar en TODAS las páginas, sin el filtro del selector.
  app.get('/api/datos/privacidad/buscar', ...A, ruta(async (req, res) => {
    res.json(await buscarPersona(req.query.q));
  }));
  app.post('/api/datos/privacidad/borrar', ...A, ruta(async (req, res) => {
    const { red, profileId, autor, motivo, confirmar } = req.body || {};
    if (confirmar !== 'BORRAR') throw errorPublico('Escribe BORRAR para confirmar.');
    let r;
    try { r = await borrarPersona({ red, profileId, autor }, motivo, req.usuario.usuario); } catch (e) { throw errorPublico(e.message); }
    await auditar('[PRIVACIDAD]', `${req.usuario.usuario} borró ${r.borrados} comentarios de ${autor || profileId} (${red}) a pedido de la persona${motivo ? ': ' + String(motivo).slice(0, 120) : ''}`, req.usuario.usuario);
    invalidarCache();
    res.json(r);
  }));

  // ── Limpieza de datos manuales antiguos (plantilla, credibilidad manual, actores, chapas con nombre) ──
  // Todo sale de los comentarios. Exige respaldo reciente porque borra para siempre.
  app.get('/api/datos/limpieza', ...A, ruta(async (req, res) => {
    res.json(await estadoLimpieza());
  }));
  app.post('/api/datos/limpieza', ...A, ruta(async (req, res) => {
    if (req.body?.confirmar !== 'BORRAR') throw errorPublico('Escribe BORRAR para confirmar.');
    const resp = (await query(`SELECT valor FROM ajustes WHERE clave='respaldo.ultimo'`)).rows[0];
    const r = resp ? JSON.parse(resp.valor) : null;
    if (!(r && r.redes === 'todo' && Date.now() - new Date(r.en).getTime() < 24 * 3600 * 1000)) {
      throw errorPublico('Primero descarga el respaldo completo (hace menos de 24 horas).');
    }
    const hecho = await ejecutarLimpieza();
    await auditar('[LIMPIEZA]', `${req.usuario.usuario} quitó los datos manuales antiguos: ${hecho.resumen}`, req.usuario.usuario);
    invalidarCache();
    res.json({ ok: true, ...hecho });
  }));
}
