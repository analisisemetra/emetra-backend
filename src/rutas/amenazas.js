// ─── Amenazas: cuentas hostiles, red de coordinación, amplificadores, reincidentes ───
import { query } from '../db.js';
import { requiereLogin, requiereAcuerdo } from '../auth.js';
import { ruta, cacheGet, cacheSet, SIN_RUIDO } from '../util.js';
import { leerDias, condFecha } from '../filtros.js';
import { analizarAmenazas } from '../amenazas.js';
import { entidadesOcultas, filtrarPorTexto } from '../visibilidad.js';

const L = [requiereLogin, requiereAcuerdo];

export default function (app) {
  app.get('/api/amenazas', ...L, ruta(async (req, res) => {
    const dias = leerDias(req);
    let r = cacheGet('amenazas:' + dias);
    if (!r) { r = await analizarAmenazas({ dias }); cacheSet('amenazas:' + dias, r); }
    res.json(r);
  }));

  // Reincidentes (personas que aparecen varias veces) e influyentes de X
  app.get('/api/forense', ...L, ruta(async (req, res) => {
    const f = `${SIN_RUIDO} AND ${condFecha(leerDias(req))}`;
    const reincidentes = (await query(`SELECT MAX(autor) AS autor, MAX(username) AS username, profile_id, MAX(red) AS red, COUNT(*)::int AS apariciones,
        SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos,
        SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos, MAX(followers) AS followers
      FROM menciones WHERE ${f} AND profile_id IS NOT NULL AND profile_id <> '' GROUP BY profile_id HAVING COUNT(*) > 1
      ORDER BY negativos DESC, apariciones DESC LIMIT 50`)).rows;
    const influyentes = (await query(`SELECT autor, username, followers, ubicacion, verificado, sentimiento, texto, permalink FROM menciones
      WHERE ${f} AND red='X' AND followers IS NOT NULL ORDER BY followers DESC LIMIT 20`)).rows;
    res.json({ reincidentes, influyentes: filtrarPorTexto(influyentes, 'texto', await entidadesOcultas(req.usuario)) });
  }));
}
