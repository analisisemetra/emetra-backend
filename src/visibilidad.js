// ─── Qué personajes/entidades puede ver cada usuario ───
// Cada usuario tiene una lista de entidades visibles (ej. oficiales: solo EMETRA
// y PMT). Si la lista está vacía o nula, ve todas. El administrador ve todo.
// Esto filtra fichas, credibilidad, sentimiento mensual, noticias ligadas a una
// entidad oculta y menciones a esa entidad en "¿a quién culpan?".
import { query } from './db.js';

function norm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
}

export function veTodo(usuario) {
  return usuario?.rol === 'admin' || !usuario?.entidades_visibles || usuario.entidades_visibles.length === 0;
}

// Devuelve las entidades OCULTAS para este usuario, con sus palabras clave normalizadas
export async function entidadesOcultas(usuario) {
  if (veTodo(usuario)) return [];
  const { rows } = await query('SELECT id, nombre, keywords, handles FROM entidades');
  const visibles = new Set(usuario.entidades_visibles);
  return rows.filter(e => !visibles.has(e.id)).map(e => {
    const n = norm(e.nombre);
    const claves = [n, ...String(e.handles || '').split(/[,\s]+/).map(norm)];
    // apellidos o variantes sin tilde ("hector flores", "hectorflores")
    if (n.includes(' ')) claves.push(n.replace(/\s+/g, ''));
    return { id: e.id, nombre: e.nombre, claves: [...new Set(claves)].filter(k => k && k.length >= 4 && k !== '—' && k !== '@') };
  });
}

// ¿Este texto habla de alguna entidad oculta? (para filtrar listas)
export function mencionaOculta(texto, ocultas) {
  if (!ocultas.length) return false;
  const t = norm(texto);
  return ocultas.some(e => e.claves.some(k => t.includes(k)));
}

// Filtra una lista de objetos por un campo de texto
export function filtrarPorTexto(lista, campo, ocultas) {
  if (!ocultas.length) return lista;
  return lista.filter(x => !mencionaOculta(x[campo], ocultas));
}

// ¿Puede ver una entidad por nombre? (credibilidad, ficha principal)
export function puedeVerNombre(nombre, ocultas) {
  return !mencionaOculta(nombre, ocultas);
}
