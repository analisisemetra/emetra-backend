// ─── Autenticación y roles ───
// Tres roles:
//   admin      → todo: cargar, editar, agregar, configurar, descargar.
//   jefe_zona  → ver todo + marcar como atendidas las denuncias de SU zona.
//   lectura    → solo ver en pantalla (sin descargas).
// Los permisos se revisan AQUÍ en el servidor, no solo escondiendo botones.
import { contexto, leerRango } from './contexto.js';
import { filtroDePeticion } from './paginas.js';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import { query } from './db.js';
dotenv.config();

const SECRET = process.env.JWT_SECRET;
const EXPIRES = (process.env.JWT_EXPIRES_HORAS || '12') + 'h';

export const ROLES = {
  admin:     'Administrador',
  jefe_zona: 'Jefe de zona',
  lectura:   'Lectura',
};

export function firmarToken(u) {
  // sv = versión de sesión: al cambiar la contraseña sube, y las sesiones anteriores dejan de servir
  return jwt.sign({ id: u.id, usuario: u.usuario, rol: u.rol, sv: u.sesion || 0 }, SECRET, { expiresIn: EXPIRES });
}

// Token de un solo uso para flujos externos (ej. volver de Facebook)
export function firmarEstado(datos, minutos = 15) {
  return jwt.sign(datos, SECRET, { expiresIn: minutos * 60 });
}
export function verificarEstado(token) {
  return jwt.verify(token, SECRET);
}

// Exige sesión válida. Además recarga del servidor el rol, zonas y entidades
// visibles del usuario: si el administrador le cambia el rol o lo desactiva,
// el cambio aplica de inmediato aunque tenga una sesión abierta.
// Rutas de administración que siempre ven todos los datos (respaldo, conteos antes de borrar)
const SIN_FILTRO = ['/api/respaldo', '/api/datos/'];

export async function requiereLogin(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'No autenticado. Inicia sesión.' });
  let datos;
  try { datos = jwt.verify(token, SECRET); }
  catch { return res.status(401).json({ error: 'Sesión inválida o expirada. Vuelve a entrar.' }); }
  try {
    const { rows } = await query(
      `SELECT id, usuario, nombre, rol, zonas_asignadas, entidades_visibles, paginas_visibles, activo, acepto_acuerdo_en, debe_cambiar_pass, sesion FROM usuarios WHERE id=$1`,
      [datos.id]);
    const u = rows[0];
    if (!u || u.activo === false) return res.status(401).json({ error: 'Tu usuario fue desactivado.' });
    if ((datos.sv || 0) !== (u.sesion || 0)) return res.status(401).json({ error: 'Tu contraseña cambió. Vuelve a entrar.' });
    req.usuario = u;
    // Las consultas de lectura se filtran por la página elegida en el tablero (si el usuario puede verla)
    if (req.method === 'GET' && !SIN_FILTRO.some(r => req.path.startsWith(r))) {
      const paginas = await filtroDePeticion(u, req.headers['x-pagina']);
      req.paginas = paginas;
      // Rango "desde–hasta" elegido en el tablero (si viene, manda sobre "últimos N días")
      const rango = leerRango(req.query.desde, req.query.hasta);
      return contexto.run({ paginas, rango }, () => next());
    }
    next();
  } catch (e) {
    console.error('requiereLogin:', e.message);
    res.status(500).json({ error: 'Error del servidor.' });
  }
}

export function esAdmin(u) { return u?.rol === 'admin'; }

export function requiereAdmin(req, res, next) {
  if (!esAdmin(req.usuario)) return res.status(403).json({ error: 'Solo un administrador puede hacer esto.' });
  next();
}

// Mientras el usuario no acepte el acuerdo de confidencialidad ni cambie la contraseña
// que le pidieron cambiar, no ve datos (se revisa aquí, no solo en la pantalla).
export function requiereAcuerdo(req, res, next) {
  if (!req.usuario?.acepto_acuerdo_en) return res.status(451).json({ error: 'Debes aceptar el acuerdo de confidencialidad.', acuerdo: true });
  if (req.usuario.debe_cambiar_pass) return res.status(403).json({ error: 'Primero cambia tu contraseña.', cambiarPass: true });
  next();
}

// Reglas de contraseña: mínimo 8, con letras y números, sin contener el usuario.
export function validarPass(pass, usuario = '', rol = '') {
  const p = String(pass || '');
  const minimo = rol === 'admin' ? 12 : 8; // los administradores pueden todo: contraseña más larga
  if (p.length < minimo) return `La contraseña debe tener al menos ${minimo} caracteres${rol === 'admin' ? ' (administradores)' : ''}.`;
  if (!/[a-zA-Z]/.test(p) || !/\d/.test(p)) return 'La contraseña debe combinar letras y números.';
  if (usuario && p.toLowerCase().includes(String(usuario).toLowerCase())) return 'La contraseña no puede contener el nombre de usuario.';
  return null;
}
