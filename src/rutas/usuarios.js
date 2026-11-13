// ─── Usuarios (solo administradores) ───
import bcrypt from 'bcryptjs';
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo, requiereAdmin, validarPass, ROLES } from '../auth.js';
import { auditar, ruta, errorPublico } from '../util.js';
import { zonaCanonica } from '../zonas-coordenadas.js';
import { sincronizarDenuncias } from '../ingesta.js';
import { datosUsuario } from './cuenta.js';

const A = [requiereLogin, requiereAcuerdo, requiereAdmin];

function limpiarZonas(z) {
  return [...new Set((Array.isArray(z) ? z : []).map(zonaCanonica).filter(Boolean))];
}
function limpiarEntidades(e) {
  if (!Array.isArray(e) || e.length === 0) return null; // null = ve todas
  return [...new Set(e.map(n => parseInt(n, 10)).filter(Number.isInteger))];
}
function limpiarPaginas(p) {
  if (!Array.isArray(p) || p.length === 0) return null; // null = solo la página principal
  return [...new Set(p.map(n => parseInt(n, 10)).filter(Number.isInteger))];
}
async function quedaOtroAdmin(excluirId) {
  const { rows } = await query(`SELECT COUNT(*)::int AS n FROM usuarios WHERE rol='admin' AND activo IS NOT FALSE AND id <> $1`, [excluirId]);
  return rows[0].n > 0;
}

export default function (app) {
  app.get('/api/usuarios', ...A, ruta(async (req, res) => {
    const { rows } = await query('SELECT * FROM usuarios ORDER BY creado_en');
    res.json(rows.map(u => ({ ...datosUsuario(u), activo: u.activo !== false, ultimoAcceso: u.ultimo_acceso, aceptoEn: u.acepto_acuerdo_en })));
  }));


  app.post('/api/usuarios', ...A, ruta(async (req, res) => {
    const { nombre, usuario, pass, rol, zonas, entidades, paginas } = req.body || {};
    if (!nombre || !usuario || !pass) throw errorPublico('Faltan nombre, usuario o contraseña.');
    if (!ROLES[rol]) throw errorPublico('Rol inválido.');
    const u = String(usuario).toLowerCase().trim();
    if (!/^[a-z0-9._-]{3,30}$/.test(u)) throw errorPublico('El usuario solo puede tener letras, números, punto o guion (3 a 30).');
    const err = validarPass(pass, u, rol); if (err) throw errorPublico(err);
    if ((await query('SELECT 1 FROM usuarios WHERE usuario=$1', [u])).rowCount) throw errorPublico('Ese usuario ya existe.', 409);
    const avatar = nombre.split(' ').map(w => w[0]).join('').substring(0, 2).toUpperCase();
    const { rows } = await query(
      `INSERT INTO usuarios (nombre, usuario, email, avatar, rol, pass_hash, permisos, zonas_asignadas, entidades_visibles, paginas_visibles, debe_cambiar_pass)
       VALUES ($1,$2,$3,$4,$5,$6,'{}',$7,$8,$9,true) RETURNING *`,
      [nombre.trim(), u, u + '@emetra.gob.gt', avatar, rol, await bcrypt.hash(pass, 10), limpiarZonas(zonas), limpiarEntidades(entidades), limpiarPaginas(paginas)]);
    await auditar('[USER]', `${req.usuario.usuario} creó a ${nombre} (${ROLES[rol]})`, req.usuario.usuario);
    if (rol === 'jefe_zona') await sincronizarDenuncias();
    res.status(201).json(datosUsuario(rows[0]));
  }));

  app.patch('/api/usuarios/:id', ...A, ruta(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const { rows } = await query('SELECT * FROM usuarios WHERE id=$1', [id]);
    const u = rows[0]; if (!u) throw errorPublico('Usuario no encontrado.', 404);
    const b = req.body || {};
    const rol = b.rol ?? u.rol;
    if (!ROLES[rol]) throw errorPublico('Rol inválido.');
    const activo = b.activo ?? (u.activo !== false);
    // Nunca dejar el sistema sin administrador
    if (u.rol === 'admin' && (rol !== 'admin' || activo === false) && !(await quedaOtroAdmin(id))) {
      throw errorPublico('No puedes quitar el último administrador. Nombra otro administrador primero.');
    }
    const nombre = String(b.nombre ?? u.nombre).trim() || u.nombre;
    const zonas = b.zonas !== undefined ? limpiarZonas(b.zonas) : u.zonas_asignadas;
    const entidades = b.entidades !== undefined ? limpiarEntidades(b.entidades) : u.entidades_visibles;
    const paginas = b.paginas !== undefined ? limpiarPaginas(b.paginas) : u.paginas_visibles;
    if (b.pass) {
      const err = validarPass(b.pass, u.usuario, rol); if (err) throw errorPublico(err);
      await query('UPDATE usuarios SET pass_hash=$1, debe_cambiar_pass=true, sesion=COALESCE(sesion,0)+1 WHERE id=$2', [await bcrypt.hash(b.pass, 10), id]);
    }
    // Quien pasa a ser administrador debe ponerse una contraseña de 12 caracteres o más
    if (rol === 'admin' && u.rol !== 'admin' && !b.pass) await query('UPDATE usuarios SET debe_cambiar_pass=true WHERE id=$1', [id]);
    const avatar = nombre.split(' ').map(w => w[0]).join('').substring(0, 2).toUpperCase();
    const upd = await query(`UPDATE usuarios SET nombre=$1, rol=$2, zonas_asignadas=$3, entidades_visibles=$4, activo=$5, avatar=$6, paginas_visibles=$7 WHERE id=$8 RETURNING *`,
      [nombre, rol, zonas, entidades, activo, avatar, paginas, id]);
    const cambios = [];
    if (rol !== u.rol) cambios.push(`rol ${ROLES[u.rol] || u.rol} → ${ROLES[rol]}`);
    if (activo !== (u.activo !== false)) cambios.push(activo ? 'reactivado' : 'desactivado');
    if (b.pass) cambios.push('contraseña restablecida');
    if (b.zonas !== undefined) cambios.push('zonas: ' + (zonas.join(', ') || 'ninguna'));
    if (b.entidades !== undefined) cambios.push('entidades visibles cambiadas');
    if (b.paginas !== undefined) cambios.push('páginas visibles cambiadas');
    await auditar('[USER]', `${req.usuario.usuario} editó a ${nombre}${cambios.length ? ': ' + cambios.join('; ') : ''}`, req.usuario.usuario);
    await sincronizarDenuncias();
    res.json(datosUsuario(upd.rows[0]));
  }));

  app.delete('/api/usuarios/:id', ...A, ruta(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const { rows } = await query('SELECT * FROM usuarios WHERE id=$1', [id]);
    const u = rows[0]; if (!u) throw errorPublico('Usuario no encontrado.', 404);
    if (u.id === req.usuario.id) throw errorPublico('No puedes eliminar tu propia cuenta.');
    if (u.rol === 'admin' && !(await quedaOtroAdmin(id))) throw errorPublico('No puedes eliminar al último administrador.');
    await query('DELETE FROM usuarios WHERE id=$1', [id]);
    await auditar('[USER]', `${req.usuario.usuario} eliminó a ${u.nombre}`, req.usuario.usuario);
    res.json({ ok: true });
  }));

  // Quién vio qué sección y cuándo
  app.get('/api/vistas', ...A, ruta(async (req, res) => {
    const params = [];
    let cond = 'TRUE';
    if (req.query.usuario) { params.push(req.query.usuario); cond = `usuario = $1`; }
    const { rows } = await query(`SELECT usuario, seccion, pagina, creado_en FROM vistas WHERE ${cond} ORDER BY creado_en DESC LIMIT 500`, params);
    const resumen = (await query(`SELECT usuario, COUNT(*)::int AS vistas, MAX(creado_en) AS ultima FROM vistas WHERE creado_en >= now() - interval '30 days' GROUP BY usuario ORDER BY vistas DESC`)).rows;
    res.json({ vistas: rows, resumen });
  }));

  app.get('/api/auditoria', ...A, ruta(async (req, res) => {
    const limite = Math.min(parseInt(req.query.limite) || 100, 500);
    const { rows } = await query('SELECT etiqueta, texto, usuario, creado_en FROM auditoria ORDER BY creado_en DESC LIMIT $1', [limite]);
    res.json(rows);
  }));
}
