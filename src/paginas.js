// ─── Páginas de redes que se analizan (EMETRA y otras que administra el administrador) ───
// La página principal (EMETRA) recibe también los Excel de TikTok y X.
// Cada usuario ve las páginas que el administrador le asigne; los administradores ven todas.
import { pool } from './db.js';
import { cifrar, descifrar } from './ajustes.js';
import { esAdmin } from './auth.js';

let memoria = null, memoriaTs = 0;
export async function listarPaginas() {
  if (memoria && Date.now() - memoriaTs < 60000) return memoria;
  const { rows } = await pool.query(`SELECT id, nombre, principal, activa, fb_page_id, ig_id, ig_usuario, estado, ultimo_error, ultima_sync,
      (token_cifrado IS NOT NULL) AS tiene_token, estadisticas_error,
      threads_id, threads_usuario, threads_vence, threads_renovado, threads_error, (threads_token_cifrado IS NOT NULL) AS tiene_threads
    FROM paginas ORDER BY principal DESC, id`);
  memoria = rows; memoriaTs = Date.now();
  return rows;
}
export function olvidarPaginas() { memoria = null; }
export async function paginaPrincipal() { return (await listarPaginas()).find(p => p.principal) || null; }
export async function paginasConectadas() { return (await listarPaginas()).filter(p => p.activa && p.tiene_token && p.estado !== 'desconectado'); }

export async function tokenDe(id) {
  const { rows } = await pool.query('SELECT token_cifrado FROM paginas WHERE id=$1', [id]);
  return rows[0]?.token_cifrado ? descifrar(rows[0].token_cifrado) : null;
}
export async function guardarToken(id, token) {
  await pool.query('UPDATE paginas SET token_cifrado=$1 WHERE id=$2', [token ? cifrar(token) : null, id]);
  olvidarPaginas();
}
export async function tokenThreadsDe(id) {
  const { rows } = await pool.query('SELECT threads_token_cifrado FROM paginas WHERE id=$1', [id]);
  return rows[0]?.threads_token_cifrado ? descifrar(rows[0].threads_token_cifrado) : null;
}
export async function guardarTokenThreads(id, token) {
  await pool.query('UPDATE paginas SET threads_token_cifrado=$1 WHERE id=$2', [token ? cifrar(token) : null, id]);
  olvidarPaginas();
}
export async function actualizarPagina(id, cambios) {
  const campos = Object.keys(cambios);
  if (!campos.length) return;
  await pool.query(`UPDATE paginas SET ${campos.map((c, i) => `${c}=$${i + 1}`).join(', ')} WHERE id=$${campos.length + 1}`, [...Object.values(cambios), id]);
  olvidarPaginas();
}

// Páginas que puede ver un usuario
export async function paginasPermitidas(usuario) {
  const todas = await listarPaginas();
  if (esAdmin(usuario)) return todas;
  const principal = todas.find(p => p.principal);
  const ids = usuario.paginas_visibles?.length ? usuario.paginas_visibles.map(Number) : (principal ? [principal.id] : []);
  return todas.filter(p => ids.includes(p.id));
}

// Decide qué páginas filtra esta petición según lo que pidió el navegador (cabecera X-Pagina)
// y lo que el usuario tiene permitido. Devuelve null cuando no hace falta filtrar.
export async function filtroDePeticion(usuario, pedido) {
  const todas = await listarPaginas();
  if (todas.length <= 1) return null;                    // una sola página: no hay nada que filtrar
  const permitidas = await paginasPermitidas(usuario);
  if (!permitidas.length) return [-1];                    // sin páginas asignadas: no ve comentarios
  let ids;
  if (pedido === 'todas') ids = permitidas.map(p => p.id);
  else {
    const n = parseInt(pedido, 10);
    const p = permitidas.find(x => x.id === n) || permitidas.find(x => x.principal) || permitidas[0];
    ids = [p.id];
  }
  return ids.length === todas.length ? null : ids;
}
