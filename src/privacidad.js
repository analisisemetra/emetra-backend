// ─── Privacidad: lo que promete la política de privacidad, hecho realidad ───
//   • Borrar los comentarios de una persona que lo pida (y no volver a traerlos de Meta).
//   • A los 3 años, quitar de los comentarios todo lo que identifica a quien los escribió.
import { query } from './db.js';

// Lista de exclusión: personas o comentarios que NO se vuelven a guardar al sincronizar
export async function cargarExclusiones() {
  const { rows } = await query(`SELECT red, autor_id, autor, plataforma_id FROM exclusiones`);
  const claves = new Set();
  for (const r of rows) {
    if (r.plataforma_id) claves.add('c:' + r.plataforma_id);
    if (r.autor_id) claves.add(`p:${r.red}:${r.autor_id}`);
    else if (r.autor) claves.add(`a:${r.red}:${String(r.autor).toLowerCase()}`);
  }
  return claves;
}
export function estaExcluido(reg, red, claves) {
  if (!claves.size) return false;
  const rd = reg.red || red;
  return (reg.plataformaId && claves.has('c:' + reg.plataformaId))
    || (reg.profileId && claves.has(`p:${rd}:${reg.profileId}`))
    || (reg.autor && claves.has(`a:${rd}:${String(reg.autor).toLowerCase()}`));
}

// Busca a una persona por nombre, usuario, id de perfil o el enlace de uno de sus comentarios
export async function buscarPersona(q) {
  const t = String(q || '').trim();
  if (t.length < 3) return [];
  const enlace = /^https?:\/\//i.test(t);
  const params = enlace ? [t.split('?')[0] + '%'] : ['%' + t.toLowerCase() + '%', t];
  const cond = enlace
    ? `(permalink LIKE $1 OR plataforma_id = ANY (SELECT plataforma_id FROM menciones WHERE permalink LIKE $1))`
    : `(lower(autor) LIKE $1 OR lower(username) LIKE $1 OR profile_id = $2)`;
  const { rows } = await query(`SELECT red, profile_id, MIN(autor) AS autor, MIN(username) AS username, COUNT(*)::int AS comentarios,
      MIN(fecha) AS primero, MAX(fecha) AS ultimo, (array_agg(texto ORDER BY fecha DESC))[1:3] AS ejemplos
    FROM menciones WHERE NOT COALESCE(de_la_pagina,false) AND ${cond}
    GROUP BY red, profile_id, CASE WHEN profile_id IS NULL THEN lower(autor) END ORDER BY comentarios DESC LIMIT 20`, params);
  return rows;
}

// Borra todos los comentarios de una persona en una red y la agrega a la lista de exclusión
export async function borrarPersona({ red, profileId, autor }, motivo, usuario) {
  if (!red || (!profileId && !autor)) throw new Error('Falta la persona a borrar.');
  const cond = profileId ? `red=$1 AND profile_id=$2` : `red=$1 AND profile_id IS NULL AND lower(autor)=lower($2)`;
  const { rowCount } = await query(`DELETE FROM menciones WHERE ${cond}`, [red, profileId || autor]);
  await query(`INSERT INTO exclusiones (red, autor_id, autor, motivo, creado_por) VALUES ($1,$2,$3,$4,$5)`,
    [red, profileId || null, profileId ? null : autor, motivo || null, usuario]);
  return { borrados: rowCount };
}

// A los 3 años: el comentario queda para la historia, pero sin nada que identifique a la persona
export async function anonimizarAntiguos() {
  const { rowCount } = await query(`UPDATE menciones SET autor=NULL, username=NULL, profile_id=NULL, bio=NULL, ubicacion=NULL, followers=NULL,
      permalink=NULL, anonimizado=true
    WHERE fecha < now() - interval '3 years' AND NOT COALESCE(anonimizado,false)`);
  return { anonimizados: rowCount };
}
