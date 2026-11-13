// ─── Entidades (personajes principales), credibilidad calculada y sentimiento mensual (manual) ───
// Todo lo que va ligado a una entidad respeta las "entidades visibles" del usuario.
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo, requiereAdmin } from '../auth.js';
import { auditar, ruta, errorPublico, cacheGet, cacheSet } from '../util.js';
import { leerDias } from '../filtros.js';
import { credibilidad, condEntidad } from '../credibilidad.js';
import { entidadesOcultas, puedeVerNombre, veTodo } from '../visibilidad.js';

const L = [requiereLogin, requiereAcuerdo];
const A = [...L, requiereAdmin];
const n100 = (v) => { const x = parseInt(v); return isNaN(x) ? 0 : Math.max(0, Math.min(100, x)); };
const iniciales = (s) => s.split(' ').map(w => w[0]).join('').substring(0, 2).toUpperCase();

async function entidadesVisibles(usuario) {
  const { rows } = await query('SELECT * FROM entidades ORDER BY creado_en');
  return veTodo(usuario) ? rows : rows.filter(e => usuario.entidades_visibles.includes(e.id));
}

export default function (app) {
  // ── Entidades ──
  app.get('/api/entidades', ...L, ruta(async (req, res) => {
    const { rows } = await query('SELECT * FROM entidades ORDER BY creado_en');
    res.json(veTodo(req.usuario) ? rows : rows.filter(e => req.usuario.entidades_visibles.includes(e.id)));
  }));
  app.post('/api/entidades', ...A, ruta(async (req, res) => {
    const { nombre, tipo, handles, keywords } = req.body || {};
    if (!nombre) throw errorPublico('Falta el nombre.');
    const { rows } = await query(`INSERT INTO entidades (nombre, tipo, handles, keywords, icono, es_base) VALUES ($1,$2,$3,$4,$5,false) RETURNING *`,
      [nombre.trim(), tipo || 'Institución', handles || '', keywords || '', iniciales(nombre)]);
    await auditar('[ENTIDAD]', `${req.usuario.usuario} agregó ${nombre}`, req.usuario.usuario);
    res.status(201).json(rows[0]);
  }));
  app.patch('/api/entidades/:id', ...A, ruta(async (req, res) => {
    const { rows } = await query('SELECT * FROM entidades WHERE id=$1', [req.params.id]);
    const e = rows[0]; if (!e) throw errorPublico('No encontrada.', 404);
    const nombre = String(req.body.nombre ?? e.nombre).trim() || e.nombre;
    const upd = await query(`UPDATE entidades SET nombre=$1, tipo=$2, handles=$3, keywords=$4, icono=$5 WHERE id=$6 RETURNING *`,
      [nombre, req.body.tipo ?? e.tipo, req.body.handles ?? e.handles, req.body.keywords ?? e.keywords, iniciales(nombre), e.id]);
    await auditar('[ENTIDAD]', `${req.usuario.usuario} editó ${nombre}`, req.usuario.usuario);
    res.json(upd.rows[0]);
  }));
  app.delete('/api/entidades/:id', ...A, ruta(async (req, res) => {
    const { rows } = await query('DELETE FROM entidades WHERE id=$1 RETURNING nombre', [req.params.id]);
    if (rows[0]) await auditar('[ENTIDAD]', `${req.usuario.usuario} eliminó ${rows[0].nombre}`, req.usuario.usuario);
    res.json({ ok: true });
  }));

  // ── Credibilidad calculada (de comentarios, denuncias y noticias) ──
  app.get('/api/credibilidad', ...L, ruta(async (req, res) => {
    const dias = leerDias(req) || 30;
    const ents = await entidadesVisibles(req.usuario);
    const clave = `credibilidad:${dias}:${ents.map(e => e.id).join(',')}`;
    let r = cacheGet(clave);
    if (!r) { r = await credibilidad(ents, dias); cacheSet(clave, r); }
    res.json(r);
  }));

  // ── Sentimiento mensual por entidad (manual) ──
  app.get('/api/sentimiento-mensual', ...L, ruta(async (req, res) => {
    const { rows } = await query(`SELECT sm.*, e.nombre AS entidad_nombre, e.icono AS entidad_icono FROM sentimiento_mensual sm
      JOIN entidades e ON e.id = sm.entidad_id ORDER BY sm.anio, sm.mes`);
    res.json(veTodo(req.usuario) ? rows : rows.filter(r => req.usuario.entidades_visibles.includes(r.entidad_id)));
  }));
  app.post('/api/sentimiento-mensual', ...A, ruta(async (req, res) => {
    let { entidad_id, anio, mes, positivo, negativo, neutro } = req.body || {};
    [entidad_id, anio, mes] = [entidad_id, anio, mes].map(x => parseInt(x));
    if (!entidad_id || !anio || !mes || mes < 1 || mes > 12) throw errorPublico('Faltan entidad, año o mes válido.');
    const { rows } = await query(`INSERT INTO sentimiento_mensual (entidad_id, anio, mes, positivo, negativo, neutro) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (entidad_id, anio, mes) DO UPDATE SET positivo=$4, negativo=$5, neutro=$6 RETURNING *`,
      [entidad_id, anio, mes, n100(positivo), n100(negativo), n100(neutro)]);
    await auditar('[SENTIMIENTO]', `${req.usuario.usuario} registró sentimiento ${mes}/${anio}`, req.usuario.usuario);
    res.status(201).json(rows[0]);
  }));
  app.delete('/api/sentimiento-mensual/:id', ...A, ruta(async (req, res) => {
    await query('DELETE FROM sentimiento_mensual WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  }));

  // ── Ficha del personaje principal (solo si el usuario puede verlo) ──
  app.get('/api/ficha-principal', ...L, ruta(async (req, res) => {
    const ocultas = await entidadesOcultas(req.usuario);
    const e = (await query(`SELECT * FROM entidades WHERE lower(nombre) LIKE '%flores%' LIMIT 1`)).rows[0];
    if (!e || !puedeVerNombre(e.nombre, ocultas)) return res.json(null);
    const dias = leerDias(req) || 30;
    const [cred] = await credibilidad([e], dias);
    const sentMes = await query(`SELECT positivo, negativo, neutro, anio, mes FROM sentimiento_mensual WHERE entidad_id=$1 ORDER BY anio DESC, mes DESC LIMIT 1`, [e.id]);
    const p = [];
    const ultimas = await query(`SELECT titulo, medio, enlace, publicado, sentimiento_medio FROM menciones_alertas
      WHERE ${condEntidad(e, p, "COALESCE(titulo,'') || ' ' || COALESCE(resumen,'')")} ORDER BY publicado DESC NULLS LAST LIMIT 5`, p);
    const s = sentMes.rows[0];
    const suma = s ? (s.positivo + s.negativo + s.neutro) || 1 : 1;
    res.json({
      nombre: e.nombre, credibilidad: cred,
      sentimiento: s ? { positivo: Math.round(s.positivo / suma * 100), negativo: Math.round(s.negativo / suma * 100), neutro: Math.round(s.neutro / suma * 100), anio: s.anio, mes: s.mes, origen: 'manual' } : null,
      mencionesComentarios: cred.menciones,
      ultimasMedios: ultimas.rows,
    });
  }));
}
