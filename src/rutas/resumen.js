// ─── Resumen (panorama), comparación, riesgo, resumen ejecutivo, estadísticas, informe ───
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo, requiereAdmin } from '../auth.js';
import { auditar, ruta, cacheGet, cacheSet, SIN_RUIDO } from '../util.js';
import { leerDias, condFecha } from '../filtros.js';
import { panorama, comparativo, riesgo, dolores, ciudadania, emergentes } from '../analitica.js';
import { generarResumenEjecutivo, hayApiKey } from '../resumen-ejecutivo.js';
import { entidadesOcultas, veTodo } from '../visibilidad.js';
import { ambienteMedios, sentimientoNoticias, condFuentesVisibles } from '../clasificador-medios.js';
import { analizarAmenazas } from '../amenazas.js';
import { gastoDelMes } from '../ia.js';

const L = [requiereLogin, requiereAcuerdo];

async function cacheado(clave, fn) {
  const c = cacheGet(clave); if (c) return c;
  const v = await fn(); cacheSet(clave, v); return v;
}

export async function armarInforme(dias, usuario) {
  const ocultas = usuario ? await entidadesOcultas(usuario) : [];
  const ocultasIds = ocultas.map(o => o.id);
  const params = [];
  const condVis = condFuentesVisibles(ocultasIds, params);
  const am = await analizarAmenazas({ dias });
  const zonas = (await query(`SELECT zona, COUNT(*)::int AS total, SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos
    FROM menciones WHERE ${SIN_RUIDO} AND ${condFecha(dias)} AND zona IS NOT NULL GROUP BY zona ORDER BY negativos DESC LIMIT 8`)).rows;
  return {
    generado: new Date().toISOString(), dias,
    panorama: await panorama(dias),
    comparativo: await comparativo(dias),
    dolores: (await dolores(dias)).categorias.slice(0, 8),
    ciudadania: await ciudadania(dias, ocultas),
    emergentes: await emergentes(dias),
    zonas,
    medios: { total: await sentimientoNoticias({ condFecha: condFecha(dias, 'publicado'), condVis, params }), ranking: (await ambienteMedios({ condFecha: condFecha(dias, 'publicado'), condVis, params })).slice(0, 8) },
    amenazas: am.resumen,
    crisis: (await query(`SELECT titulo, severidad, explicacion, creado_en FROM alertas_crisis WHERE ${condFecha(dias, 'creado_en')} ORDER BY creado_en DESC`)).rows,
    bitacora: (await query(`SELECT fecha, tipo, titulo, zona FROM bitacora WHERE ${condFecha(dias, 'fecha')} ORDER BY fecha`)).rows,
    denuncias: (await query(`SELECT d.estado, COUNT(*)::int AS n FROM denuncia_estado d JOIN menciones m ON m.id=d.mencion_id WHERE ${condFecha(dias, 'm.fecha')} GROUP BY 1`)).rows,
  };
}

export default function (app) {
  app.get('/api/panorama', ...L, ruta(async (req, res) => {
    const dias = leerDias(req);
    res.json(await cacheado('panorama:' + dias, () => panorama(dias)));
  }));

  app.get('/api/comparativo', ...L, ruta(async (req, res) => {
    const dias = leerDias(req) || 7;
    res.json(await cacheado('comparativo:' + dias, () => comparativo(dias)));
  }));

  app.get('/api/riesgo', ...L, ruta(async (req, res) => {
    res.json(await cacheado('riesgo', riesgo));
  }));

  app.get('/api/estadisticas', ...L, ruta(async (req, res) => {
    const dias = leerDias(req);
    res.json(await cacheado('estadisticas:' + dias, async () => {
      const f = `${SIN_RUIDO} AND ${condFecha(dias)}`;
      const semanal = (await query(`SELECT to_char(date_trunc('week', fecha AT TIME ZONE 'America/Guatemala'),'YYYY-MM-DD') AS semana,
          SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
          SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos,
          SUM(CASE WHEN sentimiento='neutro' THEN 1 ELSE 0 END)::int AS neutros
        FROM menciones WHERE ${f} AND fecha IS NOT NULL GROUP BY 1 ORDER BY 1`)).rows;
      const porTema = (await query(`SELECT tema_ia AS tema, COUNT(*)::int AS n,
          SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
          SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos,
          SUM(CASE WHEN sentimiento='neutro' THEN 1 ELSE 0 END)::int AS neutros,
          ROUND(AVG(intensidad)::numeric,1)::float AS intensidad
        FROM menciones WHERE ${f} AND tema_ia IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`)).rows;
      const plataformas = (await query(`SELECT red, COUNT(*)::int AS posts, COALESCE(SUM(alcance),0)::bigint AS alcance, COALESCE(SUM(plays),0)::bigint AS plays,
          COALESCE(SUM(likes+comentarios+compartidos),0)::bigint AS interacciones FROM publicaciones WHERE red <> '' AND ${condFecha(dias, 'fecha')} GROUP BY red ORDER BY alcance DESC`)).rows
        .map(r => ({ ...r, alcance: Number(r.alcance), plays: Number(r.plays), interacciones: Number(r.interacciones) }));
      const temasPublicados = (await query(`SELECT tema, COUNT(*)::int AS posts, COALESCE(SUM(alcance),0)::bigint AS alcance, COALESCE(SUM(likes+comentarios+compartidos),0)::bigint AS interacciones
        FROM publicaciones WHERE tema <> '' AND ${condFecha(dias, 'fecha')} GROUP BY tema ORDER BY alcance DESC`)).rows.map(r => ({ ...r, alcance: Number(r.alcance), interacciones: Number(r.interacciones) }));
      const intensos = (await query(`SELECT id, resumen, sentimiento, emocion, tema_ia AS tema, intensidad, autor, red, texto, permalink, fecha
        FROM menciones WHERE ${f} AND resumen IS NOT NULL AND intensidad >= 4 ORDER BY intensidad DESC, fecha DESC NULLS LAST LIMIT 30`)).rows;
      return { semanal, porTema, plataformas, temasPublicados, dolores: await dolores(dias), intensos };
    }));
  }));

  // Resumen ejecutivo: solo lo ven quienes tienen acceso a todas las entidades
  app.get('/api/resumen-ejecutivo', ...L, ruta(async (req, res) => {
    if (!veTodo(req.usuario)) return res.json({ restringido: true });
    const { rows } = await query(`SELECT contenido, generado_en FROM resumen_ejecutivo ORDER BY generado_en DESC LIMIT 1`);
    res.json(rows[0] ? { ...rows[0].contenido, generado_en: rows[0].generado_en } : null);
  }));
  app.post('/api/resumen-ejecutivo', ...L, requiereAdmin, ruta(async (req, res) => {
    if (!(await hayApiKey())) return res.status(400).json({ error: 'No hay IA configurada para redactar. Configúrala en Ajustes.' });
    const dias = leerDias(req) || parseInt(req.body?.dias) || 7;
    const r = await generarResumenEjecutivo(dias);
    if (!r.vacio) {
      await query(`INSERT INTO resumen_ejecutivo (contenido) VALUES ($1)`, [JSON.stringify(r)]);
      await query(`DELETE FROM resumen_ejecutivo WHERE id NOT IN (SELECT id FROM resumen_ejecutivo ORDER BY generado_en DESC LIMIT 20)`);
      await auditar('[RESUMEN]', `${req.usuario.usuario} generó resumen ejecutivo (${dias} días)`, req.usuario.usuario);
    }
    res.json(r);
  }));

  // Informe para imprimir/PDF (solo administradores pueden descargarlo)
  app.get('/api/informe', ...L, requiereAdmin, ruta(async (req, res) => {
    const dias = leerDias(req) || 7;
    await auditar('[INFORME]', `${req.usuario.usuario} generó el informe de ${dias} días`, req.usuario.usuario);
    res.json(await armarInforme(dias, req.usuario));
  }));

  // Gasto de IA del mes (visible en el encabezado para administradores)
  app.get('/api/uso', ...L, requiereAdmin, ruta(async (req, res) => {
    const g = await gastoDelMes();
    const porTarea = (await query(`SELECT tarea, proveedor, modelo, COUNT(*)::int AS llamadas, ROUND(SUM(costo)::numeric,4)::float AS costo
      FROM uso_ia WHERE creado_en >= date_trunc('month', now()) GROUP BY 1,2,3 ORDER BY costo DESC`)).rows;
    const google = (await query(`SELECT COUNT(*)::int AS n FROM uso_google WHERE creado_en >= date_trunc('month', now())`)).rows[0].n;
    res.json({ ia: { ...g, porTarea }, google });
  }));
}
