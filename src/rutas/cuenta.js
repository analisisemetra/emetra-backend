// ─── Login, acuerdo de confidencialidad y cuenta propia ───
import bcrypt from 'bcryptjs';
import { query } from '../db.js';
import { firmarToken, requiereLogin, validarPass, ROLES } from '../auth.js';
import { auditar, ruta, errorPublico } from '../util.js';

export const ACUERDO_VERSION = '2026-11';
export const ACUERDO_TEXTO = `ACUERDO DE CONFIDENCIALIDAD Y USO INSTITUCIONAL — EMETRA ANALÍTICA

1. La información contenida en este sistema es propiedad de EMETRA y se proporciona exclusivamente para fines institucionales de análisis, planificación y mejora del servicio.
2. Queda prohibido copiar, divulgar, compartir, vender o utilizar esta información, total o parcialmente, para fines personales, políticos, comerciales o cualquier otro ajeno a la institución.
3. Las credenciales de acceso son personales e intransferibles. El usuario es responsable de toda actividad realizada con su cuenta.
4. El sistema registra los accesos, las secciones que consulta, las descargas y las acciones de cada usuario. Cada pantalla muestra una marca de agua con el nombre del usuario, de modo que cualquier captura o fotografía permite identificar quién la tomó.
5. El incumplimiento de este acuerdo dará lugar a las sanciones administrativas, civiles y penales que correspondan según la legislación guatemalteca, sin perjuicio de las responsabilidades laborales aplicables.

Al aceptar, declaro haber leído y comprendido este acuerdo y me comprometo a cumplirlo.`;

// Límite de intentos de login (15 minutos):
//   5 fallos del mismo usuario desde la misma dirección, 30 del mismo usuario en total,
//   o 20 desde una misma dirección. Así nadie puede bloquear a otro con 5 intentos.
const VENTANA = 15 * 60 * 1000;
const fallos = new Map();
function contar(clave) {
  const ahora = Date.now();
  const lista = (fallos.get(clave) || []).filter(t => ahora - t < VENTANA);
  fallos.set(clave, lista);
  return lista;
}
function registrarFallo(...claves) { for (const c of claves) { const l = contar(c); l.push(Date.now()); } }
setInterval(() => { for (const k of fallos.keys()) contar(k).length || fallos.delete(k); }, VENTANA).unref();

export function datosUsuario(u) {
  return {
    id: u.id, nombre: u.nombre, usuario: u.usuario, email: u.email, avatar: u.avatar,
    rol: u.rol, rolNombre: ROLES[u.rol] || u.rol, zonas: u.zonas_asignadas || [], entidadesVisibles: u.entidades_visibles || null, paginasVisibles: u.paginas_visibles || null,
    aceptoAcuerdo: !!u.acepto_acuerdo_en, debeCambiarPass: !!u.debe_cambiar_pass,
  };
}

export default function (app) {
  app.post('/api/login', ruta(async (req, res) => {
    const { usuario, pass } = req.body || {};
    if (!usuario || !pass) throw errorPublico('Faltan usuario o contraseña.');
    const nombreU = String(usuario).toLowerCase().trim();
    const claveUIp = `ui:${nombreU}|${req.ip}`, claveU = 'u:' + nombreU, claveIp = 'ip:' + req.ip;
    if (contar(claveUIp).length >= 5 || contar(claveU).length >= 30 || contar(claveIp).length >= 20) {
      return res.status(429).json({ error: 'Demasiados intentos fallidos. Espera 15 minutos e intenta de nuevo.' });
    }
    const { rows } = await query('SELECT * FROM usuarios WHERE usuario = $1', [String(usuario).toLowerCase().trim()]);
    const u = rows[0];
    const ok = u && u.activo !== false && await bcrypt.compare(pass, u.pass_hash);
    if (!ok) {
      registrarFallo(claveUIp, claveU, claveIp);
      await auditar('[LOGIN FALLIDO]', `Intento fallido para "${String(usuario).slice(0, 40)}" desde ${req.ip}`, String(usuario).slice(0, 40));
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
    }
    fallos.delete(claveUIp);
    // Los administradores necesitan 12 caracteres: si su contraseña actual es más corta, se les pide cambiarla
    if (u.rol === 'admin' && String(pass).length < 12 && !u.debe_cambiar_pass) {
      await query('UPDATE usuarios SET debe_cambiar_pass=true WHERE id=$1', [u.id]);
      u.debe_cambiar_pass = true;
    }
    await query('UPDATE usuarios SET ultimo_acceso=now() WHERE id=$1', [u.id]);
    await auditar('[LOGIN]', `${u.nombre} inició sesión desde ${req.ip}`, u.usuario);
    res.json({ token: firmarToken(u), usuario: datosUsuario(u) });
  }));

  app.get('/api/yo', requiereLogin, ruta(async (req, res) => {
    const { rows } = await query('SELECT * FROM usuarios WHERE id=$1', [req.usuario.id]);
    res.json(datosUsuario(rows[0]));
  }));

  // Registro de vistas: qué sección abrió cada usuario y cuándo (una vez por minuto por sección)
  app.post('/api/vistas', requiereLogin, ruta(async (req, res) => {
    const seccion = String(req.body?.seccion || '').replace(/[^a-z0-9_?=&-]/gi, '').slice(0, 60);
    if (!seccion) return res.json({ ok: true });
    await query(`INSERT INTO vistas (usuario_id, usuario, seccion, pagina)
      SELECT $1,$2,$3,$4 WHERE NOT EXISTS (SELECT 1 FROM vistas WHERE usuario_id=$1 AND seccion=$3 AND creado_en > now() - interval '1 minute')`,
      [req.usuario.id, req.usuario.usuario, seccion, String(req.headers['x-pagina'] || '').slice(0, 20) || null]);
    res.json({ ok: true });
  }));

  app.get('/api/acuerdo', requiereLogin, (req, res) => res.json({ version: ACUERDO_VERSION, texto: ACUERDO_TEXTO, aceptado: !!req.usuario.acepto_acuerdo_en }));

  app.post('/api/acuerdo/aceptar', requiereLogin, ruta(async (req, res) => {
    await query('UPDATE usuarios SET acepto_acuerdo_en=now(), acepto_acuerdo_ip=$1 WHERE id=$2', [req.ip, req.usuario.id]);
    await auditar('[ACUERDO]', `${req.usuario.nombre} aceptó el acuerdo de confidencialidad (versión ${ACUERDO_VERSION}) desde ${req.ip}`, req.usuario.usuario);
    res.json({ ok: true });
  }));

  // Cambiar la propia contraseña (obligatorio si el administrador lo marcó)
  app.post('/api/yo/cambiar-pass', requiereLogin, ruta(async (req, res) => {
    const { actual, nueva } = req.body || {};
    const { rows } = await query('SELECT * FROM usuarios WHERE id=$1', [req.usuario.id]);
    if (!(await bcrypt.compare(String(actual || ''), rows[0].pass_hash))) throw errorPublico('La contraseña actual no es correcta.');
    const err = validarPass(nueva, rows[0].usuario, rows[0].rol);
    if (err) throw errorPublico(err);
    // La versión de sesión sube: las sesiones abiertas en otros equipos dejan de servir
    const { rows: [u] } = await query('UPDATE usuarios SET pass_hash=$1, debe_cambiar_pass=false, sesion=COALESCE(sesion,0)+1 WHERE id=$2 RETURNING *', [await bcrypt.hash(nueva, 10), req.usuario.id]);
    await auditar('[USER]', `${rows[0].nombre} cambió su contraseña`, rows[0].usuario);
    res.json({ ok: true, token: firmarToken(u) });
  }));
}
