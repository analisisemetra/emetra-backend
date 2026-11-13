// ─── Inicio: las respuestas rápidas del día, en una sola llamada (pensado para el celular) ───
// Cada tarjeta responde una pregunta: ¿cómo nos ven?, ¿qué está quemando?, ¿dónde se quejan?,
// ¿qué dicen los medios?, ¿qué proyecto preocupa? Más lo propio de cada rol:
// el jefe de zona ve su zona y el administrador el estado del sistema.
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo, esAdmin } from '../auth.js';
import { ruta, cacheGet, cacheSet, SIN_RUIDO, pct } from '../util.js';
import { leerDias, condFecha } from '../filtros.js';
import { panorama, comparativo, riesgo } from '../analitica.js';
import { medirProyectos } from './proyectos.js';
import { zonaCanonica } from '../zonas-coordenadas.js';
import { entidadesOcultas, mencionaOculta } from '../visibilidad.js';
import { condFuentesVisibles } from '../clasificador-medios.js';
import { gastoDelMes } from '../ia.js';
import { obtener } from '../ajustes.js';
import { listarPaginas } from '../paginas.js';
import { categoriaDe } from '../categorias-dolor.js';

const L = [requiereLogin, requiereAcuerdo];

async function cacheado(clave, fn) { const c = cacheGet(clave); if (c) return c; const v = await fn(); cacheSet(clave, v); return v; }

export default function (app) {
  app.get('/api/inicio', ...L, ruta(async (req, res) => {
    const dias = leerDias(req);
    const ocultas = await entidadesOcultas(req.usuario);
    const f = `${SIN_RUIDO} AND ${condFecha(dias)}`;

    // ¿Cómo nos ven?
    const [p, c, r] = await Promise.all([
      cacheado('panorama:' + dias, () => panorama(dias)),
      dias ? cacheado('comparativo:' + dias, () => comparativo(dias)) : null,
      cacheado('riesgo', riesgo),
    ]);
    const { rows: [mo] } = await query(`SELECT COUNT(*)::int AS n, SUM(CASE WHEN postura IN ('contra','critico') THEN 1 ELSE 0 END)::int AS contra
      FROM menciones WHERE ${f} AND sentimiento='negativo' AND analisis_version >= 2`);
    const opinion = {
      comentarios: p.totalComentarios, negativo: p.sentimiento.negativo, positivo: p.sentimiento.positivo, neutro: p.sentimiento.neutro,
      cambioNegativo: c && c.anterior.comentarios > 0 ? c.delta.negativo : null,
      contraEmetra: mo.n >= 10 ? pct(mo.contra, mo.n) : null,
      riesgo: { puntaje: r.puntaje, nivel: r.nivel },
    };

    // ¿Qué está quemando? (lo más urgente ahora)
    let quema = null;
    const crisis = (await query(`SELECT id, titulo, explicacion, severidad, creado_en FROM alertas_crisis WHERE leida=false AND creado_en >= now() - interval '48 hours' ORDER BY creado_en DESC LIMIT 1`)).rows[0];
    if (crisis && !mencionaOculta(crisis.titulo + ' ' + crisis.explicacion, ocultas)) quema = { tipo: 'crisis', titulo: crisis.titulo, detalle: crisis.explicacion, cuando: crisis.creado_en };
    if (!quema) {
      const post = (await query(`SELECT p.post_ref, p.texto, p.red, COUNT(*) FILTER (WHERE m.sentimiento='negativo')::int AS negativos, COUNT(*)::int AS total
        FROM menciones m JOIN publicaciones p ON p.post_ref = m.post_ref
        WHERE COALESCE(m.es_ruido,false)=false AND m.fecha >= now() - interval '24 hours'
        GROUP BY p.post_ref, p.texto, p.red HAVING COUNT(*) FILTER (WHERE m.sentimiento='negativo') >= 5
        ORDER BY 4 DESC LIMIT 1`)).rows[0];
      if (post && !mencionaOculta(post.texto, ocultas)) quema = { tipo: 'publicacion', titulo: String(post.texto || 'Publicación').slice(0, 120), detalle: `${post.negativos} comentarios en contra en las últimas 24 horas (de ${post.total})`, ref: post.post_ref };
    }
    if (!quema) {
      const tema = (await query(`SELECT dolor, COUNT(*)::int AS n FROM menciones WHERE ${SIN_RUIDO} AND sentimiento='negativo' AND fecha >= now() - interval '24 hours' AND dolor IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 5`)).rows;
      const top = tema.map(t => ({ c: categoriaDe(t.dolor) || t.dolor, n: t.n })).sort((a, b) => b.n - a.n)[0];
      quema = top && top.n >= 3 ? { tipo: 'tema', titulo: top.c, detalle: `${top.n} quejas en las últimas 24 horas` } : { tipo: 'calma', titulo: 'Nada urgente', detalle: 'No hay publicaciones con muchas quejas ni alertas en las últimas 24 horas.' };
    }

    // ¿Dónde se quejan?
    const zonasRaw = (await query(`SELECT zona, colonia, dolor FROM menciones WHERE ${f} AND sentimiento='negativo' AND zona IS NOT NULL`)).rows;
    const zonas = new Map();
    for (const z of zonasRaw) {
      const k = zonaCanonica(z.zona); if (!k) continue;
      const a = zonas.get(k) || { zona: k, n: 0, colonias: new Map(), quejas: new Map() };
      a.n++;
      if (z.colonia) a.colonias.set(z.colonia, (a.colonias.get(z.colonia) || 0) + 1);
      const cat = categoriaDe(z.dolor); if (cat) a.quejas.set(cat, (a.quejas.get(cat) || 0) + 1);
      zonas.set(k, a);
    }
    const ordenZonas = [...zonas.values()].sort((a, b) => b.n - a.n);
    const top = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(x => x[0]);
    const donde = ordenZonas.length ? { zona: ordenZonas[0].zona, quejas: ordenZonas[0].n, colonias: top(ordenZonas[0].colonias), queReclaman: top(ordenZonas[0].quejas),
      siguientes: ordenZonas.slice(1, 3).map(z => ({ zona: z.zona, n: z.n })) } : null;

    // ¿Qué dicen los medios?
    const params = [];
    const condVis = condFuentesVisibles(ocultas.map(o => o.id), params);
    const fm = `${condVis} AND ${condFecha(dias, 'COALESCE(a.publicado, a.creado_en)')}`;
    const { rows: [me] } = await query(`SELECT COUNT(*)::int AS notas, SUM(CASE WHEN a.sentimiento_medio='contra' THEN 1 ELSE 0 END)::int AS contra,
        SUM(CASE WHEN a.sentimiento_medio IN ('favor','informativo_propio') THEN 1 ELSE 0 END)::int AS favor FROM menciones_alertas a WHERE ${fm}`, params);
    const cat = (await query(`SELECT a.tema AS categoria, COUNT(*)::int AS n FROM menciones_alertas a WHERE ${fm} AND a.tema IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 1`, params)).rows[0];
    const hist = (await query(`SELECT MIN(a.titulo) FILTER (WHERE a.id = a.historia_id) AS titulo, MAX(a.titulo) AS otro, COUNT(DISTINCT a.medio)::int AS medios
      FROM menciones_alertas a WHERE ${fm} AND a.historia_id IS NOT NULL GROUP BY a.historia_id ORDER BY 3 DESC, COUNT(*) DESC LIMIT 1`, params)).rows[0];
    const medios = { notas: me.notas, contra: me.contra, favor: me.favor, categoria: cat ? { nombre: cat.categoria, pct: pct(cat.n, me.notas) } : null,
      historia: hist && hist.medios >= 2 && !mencionaOculta(hist.titulo || hist.otro, ocultas) ? { titulo: hist.titulo || hist.otro, medios: hist.medios } : null };

    // ¿Qué proyecto preocupa?
    const proyectos = (await cacheado('proyectos-inicio:' + dias, () => medirProyectos(dias))).filter(x => x.medido.suficiente);
    const proy = proyectos.length ? {
      peor: [...proyectos].sort((a, b) => a.medido.aceptacion - b.medido.aceptacion)[0],
      mejor: [...proyectos].sort((a, b) => b.medido.aceptacion - a.medido.aceptacion)[0],
    } : null;

    const salida = { opinion, quema, donde, medios, proyectos: proy && { peor: { nombre: proy.peor.nombre, aceptacion: proy.peor.medido.aceptacion, comentarios: proy.peor.medido.comentarios },
      mejor: { nombre: proy.mejor.nombre, aceptacion: proy.mejor.medido.aceptacion } } };

    // Jefe de zona: su zona primero
    if (req.usuario.rol === 'jefe_zona') {
      const mias = (req.usuario.zonas_asignadas || []).map(z => zonaCanonica(z) || z);
      const { rows: [d] } = await query(`SELECT COUNT(*) FILTER (WHERE d.estado='pendiente')::int AS pendientes,
          COUNT(*) FILTER (WHERE d.estado='atendida' AND d.atendida_en >= now() - interval '7 days')::int AS atendidas_semana
        FROM denuncia_estado d WHERE lower(d.zona) = ANY($1)`, [mias.map(z => z.toLowerCase())]);
      const suyas = mias.map(z => zonas.get(z)).filter(Boolean);
      salida.miZona = { zonas: mias, pendientes: d.pendientes, atendidasSemana: d.atendidas_semana,
        quejas: suyas.reduce((s, z) => s + z.n, 0), queReclaman: suyas.length ? top(suyas[0].quejas) : [] };
    }
    // Administrador: estado del sistema
    if (esAdmin(req.usuario)) {
      const g = await gastoDelMes();
      const tope = parseFloat(await obtener('ia.tope_mensual')) || 20;
      const { rows: [s] } = await query(`SELECT
          (SELECT COUNT(*)::int FROM menciones WHERE analizado=false) AS pendientes_ia,
          (SELECT COUNT(*)::int FROM lugares WHERE estado='por_confirmar') AS lugares,
          (SELECT COUNT(*)::int FROM trabajos WHERE estado='corriendo') AS trabajos`);
      const paginas = await listarPaginas();
      salida.sistema = { gasto: Math.round(g.costo * 100) / 100, tope, pctGasto: pct(g.costo, tope), pendientesIA: s.pendientes_ia, lugaresPorConfirmar: s.lugares,
        trabajos: s.trabajos, paginasConError: paginas.filter(x => x.estado === 'error').map(x => x.nombre) };
    }
    res.json(salida);
  }));
}
