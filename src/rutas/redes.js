// ─── Nuestras redes (seguidores y visualizaciones) y «Dolores ahora» ───
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo, requiereAdmin } from '../auth.js';
import { auditar, ruta, errorPublico, cacheGet, cacheSet, SIN_RUIDO, pct } from '../util.js';
import { leerDias, condFecha } from '../filtros.js';
import { categoriaDe } from '../categorias-dolor.js';
import { zonaCanonica } from '../zonas-coordenadas.js';
import { entidadesOcultas, filtrarPorTexto, mencionaOculta } from '../visibilidad.js';
import { listarPaginas, paginasPermitidas, paginaPrincipal } from '../paginas.js';
import { guardarSeguidores } from '../redes.js';
import { paginasActuales, rangoActual } from '../contexto.js';

const L = [requiereLogin, requiereAcuerdo];
const A = [...L, requiereAdmin];
const REDES_MANUALES = ['TikTok', 'X', 'YouTube'];
const DIA = 864e5;

export default function (app) {
  // ── Crecimiento: seguidores por día y visualizaciones de las publicaciones propias ──
  app.get('/api/redes', ...L, ruta(async (req, res) => {
    const dias = leerDias(req);
    // Seguidores: la serie del periodo y, para medir el cambio, la última foto antes de empezar
    const r0 = rangoActual();
    const inicioPeriodo = r0 ? r0.desde : dias ? new Date(Date.now() - 6 * 3600e3 - dias * DIA).toISOString().slice(0, 10) : null;
    const finPeriodo = r0 ? r0.hasta : '9999-12-31';
    const { rows: fotos } = await query(`SELECT s.id, s.pagina_id, s.red, to_char(s.fecha,'YYYY-MM-DD') AS fecha, s.total, s.ganados, s.perdidos, s.origen
      FROM seguidores s WHERE s.fecha >= COALESCE($1::date, '2000-01-01') AND s.fecha <= $2::date ORDER BY s.fecha`, [inicioPeriodo, finPeriodo]);
    const { rows: previas } = inicioPeriodo ? await query(`SELECT DISTINCT ON (pagina_id, red) pagina_id, red, total, to_char(fecha,'YYYY-MM-DD') AS fecha
      FROM seguidores WHERE fecha < $1::date ORDER BY pagina_id, red, fecha DESC`, [inicioPeriodo]) : { rows: [] };
    const paginas = await listarPaginas();
    const nombre = (id) => paginas.find(p => p.id === id)?.nombre || '';
    const variasPaginas = new Set(fotos.map(f => f.pagina_id)).size > 1;
    const grupos = new Map();
    for (const f of fotos) {
      const k = `${f.pagina_id}|${f.red}`;
      if (!grupos.has(k)) grupos.set(k, { paginaId: f.pagina_id, red: f.red, nombre: variasPaginas ? `${f.red} · ${nombre(f.pagina_id)}` : f.red, serie: [] });
      grupos.get(k).serie.push({ id: f.id, fecha: f.fecha, total: f.total, ganados: f.ganados, perdidos: f.perdidos, origen: f.origen });
    }
    const hace7 = new Date(Date.now() - 6 * 3600e3 - 7 * DIA).toISOString().slice(0, 10);
    const cuentas = [...grupos.values()].map(g => {
      const ult = g.serie.at(-1), prev = previas.find(p => p.pagina_id === g.paginaId && p.red === g.red);
      const inicio = g.serie[0].fecha === inicioPeriodo ? g.serie[0] : (prev || g.serie[0]);
      const cambio = inicio !== ult ? ult.total - inicio.total : null;
      const semana = g.serie.filter(x => x.fecha <= hace7).at(-1) || (prev && prev.fecha <= hace7 ? prev : null);
      const conMov = g.serie.filter(x => x.ganados != null);
      return { ...g, actual: ult.total, al: ult.fecha, manual: ult.origen === 'manual', cambio, desde: inicio.fecha,
        pctCambio: cambio != null && inicio.total ? Math.round(cambio / inicio.total * 1000) / 10 : null,
        ultimos7: semana ? ult.total - semana.total : null,
        ganados: conMov.length ? conMov.reduce((s, x) => s + x.ganados, 0) : null,
        perdidos: conMov.length ? conMov.reduce((s, x) => s + (x.perdidos || 0), 0) : null };
    }).sort((a, b) => b.actual - a.actual);

    // Visualizaciones de las publicaciones propias del periodo
    const cond = `p.fecha_hora IS NOT NULL AND p.origen IN ('meta','threads') AND ${condFecha(dias, 'p.fecha_hora')}`;
    const inter = `COALESCE(p.likes,0) + COALESCE(p.comentarios,0) + COALESCE(p.compartidos,0) + COALESCE(p.guardados,0)`;
    const { rows: porRed } = await query(`SELECT p.red, COUNT(*)::int AS publicaciones, COUNT(p.vistas)::int AS con_vistas,
        COALESCE(SUM(p.vistas),0)::bigint AS vistas, COALESCE(SUM(NULLIF(p.alcance,0)),0)::bigint AS alcance,
        COALESCE(SUM(${inter}) FILTER (WHERE p.vistas IS NOT NULL),0)::bigint AS interacciones
      FROM publicaciones p WHERE ${cond} GROUP BY p.red ORDER BY vistas DESC`);
    const redes = porRed.map(r => ({ red: r.red, publicaciones: r.publicaciones, conVistas: r.con_vistas, vistas: Number(r.vistas), alcance: Number(r.alcance),
      interacciones: Number(r.interacciones), tasa: Number(r.vistas) ? Math.round(Number(r.interacciones) / Number(r.vistas) * 1000) / 10 : null,
      promedio: r.con_vistas ? Math.round(Number(r.vistas) / r.con_vistas) : null }));
    const { rows: semanas } = await query(`SELECT to_char(date_trunc('week', p.fecha_hora AT TIME ZONE 'America/Guatemala'),'YYYY-MM-DD') AS semana, p.red,
        COALESCE(SUM(p.vistas),0)::bigint AS vistas FROM publicaciones p WHERE ${cond} AND p.vistas IS NOT NULL GROUP BY 1,2 ORDER BY 1`);
    const ocultas = await entidadesOcultas(req.usuario);
    const { rows: top } = await query(`SELECT p.post_ref, p.red, p.texto, p.enlace, p.fecha_hora, p.vistas, NULLIF(p.alcance,0) AS alcance, ${inter} AS interacciones, p.metricas_en,
        (SELECT COUNT(*) FROM menciones m WHERE m.post_ref=p.post_ref AND ${SIN_RUIDO})::int AS comentarios_analizados,
        (SELECT COUNT(*) FROM menciones m WHERE m.post_ref=p.post_ref AND ${SIN_RUIDO} AND m.sentimiento='negativo')::int AS negativos
      FROM publicaciones p WHERE ${cond} AND p.vistas IS NOT NULL ORDER BY p.vistas DESC LIMIT 40`);
    const masVistas = filtrarPorTexto(top, 'texto', ocultas).slice(0, 12).map(p => ({ ...p, vistas: Number(p.vistas), alcance: p.alcance != null ? Number(p.alcance) : null,
      interacciones: Number(p.interacciones), tasa: Number(p.vistas) ? Math.round(Number(p.interacciones) / Number(p.vistas) * 1000) / 10 : null,
      pctNegativo: p.comentarios_analizados >= 5 ? pct(p.negativos, p.comentarios_analizados) : null }));

    // Qué falta conectar (solo para orientar; los detalles técnicos se ven en Ajustes)
    const vistas = paginasActuales();
    const deLaVista = paginas.filter(p => !vistas || vistas.includes(p.id));
    const faltas = [];
    if (!deLaVista.some(p => p.tiene_token)) faltas.push('Facebook e Instagram no están conectados.');
    if (deLaVista.some(p => p.estadisticas_error)) faltas.push('A una página le falta el permiso de estadísticas de Instagram (hay que volver a conectarla).');
    if (!deLaVista.some(p => p.tiene_threads)) faltas.push('Threads no está conectado.');
    res.json({ cuentas, redes, semanas: semanas.map(s => ({ ...s, vistas: Number(s.vistas) })), masVistas, faltas, redesManuales: REDES_MANUALES });
  }));

  // ── Seguidores de TikTok, X o YouTube anotados a mano (van a la página que se está viendo, o a la principal) ──
  app.post('/api/redes/seguidores', ...A, ruta(async (req, res) => {
    const { red, fecha, total } = req.body || {};
    if (!REDES_MANUALES.includes(red)) throw errorPublico(`Solo se anotan a mano: ${REDES_MANUALES.join(', ')}. Facebook, Instagram y Threads llegan solos.`);
    const t = parseInt(total, 10);
    if (!Number.isInteger(t) || t < 0 || t > 1e9) throw errorPublico('Escribe el total de seguidores (un número entero).');
    const hoy = new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fecha || '')) || fecha > hoy || fecha < '2020-01-01') throw errorPublico('La fecha no es válida (no puede ser futura).');
    const permitidas = await paginasPermitidas(req.usuario);
    const vistas = paginasActuales();
    const pagina = (vistas?.length === 1 && permitidas.find(p => p.id === vistas[0])) || await paginaPrincipal();
    if (!pagina) throw errorPublico('No hay página principal configurada.');
    await guardarSeguidores(pagina.id, red, t, { fecha, origen: 'manual', usuario: req.usuario.usuario });
    await auditar('[REDES]', `${req.usuario.usuario} anotó ${t} seguidores de ${red} al ${fecha} (${pagina.nombre})`, req.usuario.usuario);
    res.json({ ok: true, pagina: pagina.nombre });
  }));
  app.delete('/api/redes/seguidores/:id', ...A, ruta(async (req, res) => {
    const { rows } = await query(`DELETE FROM seguidores WHERE id=$1 AND origen='manual' RETURNING red, fecha`, [parseInt(req.params.id, 10)]);
    if (!rows.length) throw errorPublico('Solo se pueden borrar los datos anotados a mano.', 404);
    await auditar('[REDES]', `${req.usuario.usuario} borró un dato de seguidores de ${rows[0].red}`, req.usuario.usuario);
    res.json({ ok: true });
  }));

  // ── Dolores ahora: las últimas horas contra lo normal de esa misma franja en las 2 semanas anteriores ──
  app.get('/api/dolores/ahora', ...L, ruta(async (req, res) => {
    const horas = [3, 6, 24].includes(parseInt(req.query.horas, 10)) ? parseInt(req.query.horas, 10) : 6;
    const ocultas = await entidadesOcultas(req.usuario);
    const clave = `dolores-ahora:${horas}:${ocultas.map(o => o.id).join(',')}`;
    const c = cacheGet(clave);
    if (c && Date.now() - c.calculado < 60e3) return res.json(c);
    const ventana = horas * 3600e3, ahora = Date.now();
    const { rows } = await query(`SELECT id, fecha, dolor, tema_ia, sentimiento, zona, texto, red, autor, permalink, senalado, peticion, colonia
      FROM menciones WHERE ${SIN_RUIDO} AND fecha >= now() - interval '15 days' AND fecha <= now() AND sentimiento IS NOT NULL`);
    const cat = (r) => categoriaDe(r.dolor) || (r.tema_ia && r.tema_ia !== 'otro' ? r.tema_ia : null);
    const actual = new Map(), base = new Map();
    let total = 0, negativos = 0, baseTotal = 0, baseNeg = 0;
    for (const r of rows) {
      const atras = ahora - new Date(r.fecha).getTime();
      const k = Math.floor(atras / DIA);                         // 0 = hoy, 1..14 = días anteriores a la misma hora
      if (atras - k * DIA >= ventana && horas < 24) continue;    // fuera de la franja horaria
      const enVentana = horas === 24 ? atras < DIA : k === 0;
      if (!enVentana && (k < 1 || k > 14)) continue;
      const neg = r.sentimiento !== 'positivo';
      if (enVentana) { total++; if (r.sentimiento === 'negativo') negativos++; }
      else { baseTotal++; if (r.sentimiento === 'negativo') baseNeg++; }
      if (!neg) continue;
      const c = cat(r); if (!c) continue;
      const m = enVentana ? actual : base;
      if (!m.has(c)) m.set(c, []);
      m.get(c).push(r);
    }
    const lista = [...actual.entries()].map(([nombre, coms]) => {
      const esperado = Math.round((base.get(nombre)?.length || 0) / 14 * 10) / 10;
      const n = coms.length, ref = Math.max(esperado, 1);
      const nivel = n >= 5 && n >= 3 * ref ? 'alto' : n >= 3 && n >= 1.5 * ref ? 'sube' : 'normal';
      const zonas = new Map();
      for (const x of coms) { const z = zonaCanonica(x.zona) || x.zona; if (z) zonas.set(z, (zonas.get(z) || 0) + 1); }
      const ejemplos = coms.filter(x => !mencionaOculta(x.texto, ocultas)).sort((a, b) => new Date(b.fecha) - new Date(a.fecha)).slice(0, 3)
        .map(({ id, fecha, texto, red, autor, permalink, sentimiento, zona, colonia, dolor, senalado, peticion }) => ({ id, fecha, texto, red, autor, permalink, sentimiento, zona, colonia, dolor, senalado, peticion }));
      return { dolor: nombre, n, esperado, veces: esperado >= 0.5 ? Math.round(n / esperado * 10) / 10 : null, nuevo: esperado < 0.5 && n >= 3, nivel,
        zonas: [...zonas.entries()].map(([zona, k]) => ({ zona, n: k })).sort((a, b) => b.n - a.n).slice(0, 3), ejemplos };
    }).sort((a, b) => ({ alto: 0, sube: 1, normal: 2 }[a.nivel] - { alto: 0, sube: 1, normal: 2 }[b.nivel]) || b.n - a.n);
    const { rows: [u] } = await query(`SELECT MAX(creado_en) AS llegada FROM menciones WHERE origen='meta'`);
    const r = { horas, calculado: Date.now(), comentarios: total, negativos, pctNegativo: pct(negativos, total),
      pctNegativoNormal: baseTotal ? pct(baseNeg, baseTotal) : null, comentariosNormal: Math.round(baseTotal / 14 * 10) / 10,
      dolores: lista, ultimaLlegada: u?.llegada || null };
    cacheSet(clave, r);
    res.json(r);
  }));
}
