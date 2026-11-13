// ─── Comparar: dos periodos cualquiera, o dos páginas lado a lado ───
// Usa las mismas medidas del tablero; cada lado se calcula con su propio rango o página.
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo } from '../auth.js';
import { ruta, errorPublico, SIN_RUIDO, pct } from '../util.js';
import { leerDias, condFecha } from '../filtros.js';
import { conContexto, leerRango } from '../contexto.js';
import { panorama, dolores } from '../analitica.js';
import { filtroDePeticion, listarPaginas } from '../paginas.js';
import { zonaCanonica } from '../zonas-coordenadas.js';
import { entidadesOcultas, filtrarPorTexto } from '../visibilidad.js';

const L = [requiereLogin, requiereAcuerdo];

// Las medidas de un lado (con el contexto ya puesto: página y rango)
async function medidas(dias, ocultas) {
  const p = await panorama(dias);
  const f = `${SIN_RUIDO} AND ${condFecha(dias)}`;
  const { rows: [e] } = await query(`SELECT ROUND(AVG(intensidad)::numeric, 1)::float AS enojo,
      SUM(CASE WHEN postura IN ('contra','critico') THEN 1 ELSE 0 END)::int AS contra,
      COUNT(*) FILTER (WHERE analisis_version >= 2)::int AS con_postura
    FROM menciones WHERE ${f} AND sentimiento='negativo'`);
  const { rows: [pub] } = await query(`SELECT COUNT(*)::int AS publicaciones, COALESCE(SUM(likes),0)::bigint AS reacciones
    FROM publicaciones WHERE ${condFecha(dias, 'COALESCE(fecha_hora, fecha::timestamptz)')}`);
  const zonasRaw = (await query(`SELECT zona, COUNT(*)::int AS n FROM menciones WHERE ${f} AND sentimiento='negativo' AND zona IS NOT NULL GROUP BY zona`)).rows;
  const zonas = new Map();
  for (const z of zonasRaw) { const k = zonaCanonica(z.zona); if (k) zonas.set(k, (zonas.get(k) || 0) + z.n); }
  const culp = (await query(`SELECT senalado, COUNT(*)::int AS n FROM menciones WHERE ${f} AND sentimiento='negativo' AND senalado IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 5`)).rows;
  const { rows: [med] } = await query(`SELECT COUNT(*)::int AS notas, SUM(CASE WHEN sentimiento_medio='contra' THEN 1 ELSE 0 END)::int AS contra
    FROM menciones_alertas WHERE ${condFecha(dias, 'COALESCE(publicado, creado_en)')}`);
  return {
    comentarios: p.totalComentarios, positivo: p.sentimiento.positivo, negativo: p.sentimiento.negativo, neutro: p.sentimiento.neutro,
    enojo: e.enojo, contraEmetra: e.con_postura ? pct(e.contra, e.con_postura) : null,
    denuncias: p.denuncias, publicaciones: pub.publicaciones, reacciones: Number(pub.reacciones),
    notas: med.notas, notasEnContra: med.contra || 0,
    quejas: (await dolores(dias)).categorias.slice(0, 5).map(d => ({ nombre: d.dolor, n: d.n })),
    zonas: [...zonas.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([nombre, n]) => ({ nombre, n })),
    culpables: filtrarPorTexto(culp.map(c => ({ nombre: c.senalado, n: c.n })), 'nombre', ocultas),
  };
}

export default function (app) {
  // modo=periodos: aDesde, aHasta, bDesde, bHasta (AAAA-MM-DD)
  // modo=paginas:  a, b (id de página o "todas"), con el periodo elegido arriba
  app.get('/api/comparar', ...L, ruta(async (req, res) => {
    const ocultas = await entidadesOcultas(req.usuario);
    if (req.query.modo === 'paginas') {
      const todas = await listarPaginas();
      const nombre = (v) => v === 'todas' ? 'Todas las páginas' : (todas.find(p => String(p.id) === String(v))?.nombre || 'Página');
      const lado = async (v) => {
        const paginas = await filtroDePeticion(req.usuario, String(v));
        if (v !== 'todas' && paginas && !paginas.includes(Number(v))) throw errorPublico('No tienes acceso a esa página.', 403);
        return conContexto({ paginas }, () => medidas(leerDias(req), ocultas));
      };
      const [a, b] = [await lado(req.query.a), await lado(req.query.b)];
      return res.json({ modo: 'paginas', a: { titulo: nombre(req.query.a), ...a }, b: { titulo: nombre(req.query.b), ...b } });
    }
    const ra = leerRango(req.query.aDesde, req.query.aHasta), rb = leerRango(req.query.bDesde, req.query.bHasta);
    if (!ra || !rb) throw errorPublico('Elige las fechas de los dos periodos.');
    const titulo = (r) => `${r.desde} al ${r.hasta}`;
    const a = await conContexto({ rango: ra }, () => medidas(ra.dias, ocultas));
    const b = await conContexto({ rango: rb }, () => medidas(rb.dias, ocultas));
    res.json({ modo: 'periodos', a: { titulo: titulo(ra), dias: ra.dias, ...a }, b: { titulo: titulo(rb), dias: rb.dias, ...b } });
  }));

  // ── Esquinas que vuelven: lugares donde la queja reaparece después de un operativo ──
  // Para cada operativo de la bitácora con zona: quejas en el lugar 14 días antes, la semana
  // después (efecto del operativo) y de 8 a 30 días después (¿volvió?).
  app.get('/api/esquinas-vuelven', ...L, ruta(async (req, res) => {
    const dias = leerDias(req) || 90;
    const hechos = (await query(`SELECT id, fecha, tipo, titulo, zona FROM bitacora WHERE zona IS NOT NULL AND ${condFecha(dias, 'fecha')} ORDER BY fecha DESC LIMIT 30`)).rows;
    const salida = [];
    for (const h of hechos) {
      const { rows } = await query(`SELECT l.id, l.texto_original AS lugar, l.colonia,
          COUNT(*) FILTER (WHERE m.fecha >= $1::timestamptz - interval '14 days' AND m.fecha < $1::timestamptz)::int AS antes,
          COUNT(*) FILTER (WHERE m.fecha >= $1::timestamptz AND m.fecha < $1::timestamptz + interval '7 days')::int AS semana,
          COUNT(*) FILTER (WHERE m.fecha >= $1::timestamptz + interval '7 days' AND m.fecha < $1::timestamptz + interval '30 days')::int AS despues
        FROM menciones m JOIN lugares l ON l.id = m.lugar_id
        WHERE m.sentimiento='negativo' AND COALESCE(m.es_ruido,false) = false AND l.tipo IN ('direccion','referencia','colonia')
          AND m.fecha >= $1::timestamptz - interval '14 days' AND m.fecha < $1::timestamptz + interval '30 days'
          AND lower(COALESCE(l.zona, m.zona, '')) = lower($2)
        GROUP BY l.id, l.texto_original, l.colonia HAVING COUNT(*) FILTER (WHERE m.fecha < $1::timestamptz) > 0`, [h.fecha, h.zona]);
      const termino = Date.now() - new Date(h.fecha).getTime() > 30 * 864e5;
      const lugares = rows.map(r => ({ ...r,
        estado: r.semana < r.antes && r.despues >= Math.max(1, Math.ceil(r.antes / 2)) ? 'volvio'
          : r.semana < r.antes && r.despues < Math.ceil(r.antes / 2) ? 'mejoro' : 'igual' }));
      salida.push({ hecho: h, periodoCompleto: termino, lugares: lugares.sort((a, b) => (b.estado === 'volvio') - (a.estado === 'volvio') || b.antes - a.antes),
        volvieron: lugares.filter(l => l.estado === 'volvio').length, mejoraron: lugares.filter(l => l.estado === 'mejoro').length });
    }
    res.json(salida);
  }));
}
