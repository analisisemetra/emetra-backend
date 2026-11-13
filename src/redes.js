// ─── Crecimiento de las cuentas propias: visualizaciones de cada publicación y seguidores por día ───
// Las visualizaciones siguen subiendo varios días después de publicar. Por eso cada publicación
// se vuelve a consultar cada hora el primer día y después al cumplir 1, 3, 7 y 28 días;
// a partir de ahí la cifra queda fija. No usa IA: solo llamadas a Meta.
import { pool } from './db.js';

const ETAPAS_DIAS = [1, 3, 7, 28];
const DIA = 864e5;

// ¿Toca volver a pedir las estadísticas de esta publicación?
export function tocaActualizar(fechaHora, metricasEn, ahora = Date.now()) {
  const pub = new Date(fechaHora).getTime();
  if (isNaN(pub)) return false;
  const ultima = metricasEn ? new Date(metricasEn).getTime() : null;
  if (ultima == null) return true;
  const edad = ahora - pub;
  if (edad < DIA) return ahora - ultima >= 3600e3;                     // primer día: cada hora
  const etapa = ETAPAS_DIAS.filter(d => edad >= d * DIA).pop();         // última etapa ya cumplida
  return ultima < pub + etapa * DIA;                                    // aún no se pidió después de cumplirla
}

// Publicaciones de una página (y de un origen: 'meta' o 'threads') que necesitan estadísticas nuevas
export async function publicacionesPorActualizar(paginaId, redes, limite = 150) {
  const { rows } = await pool.query(`SELECT post_ref, red, fecha_hora, metricas_en FROM public.publicaciones
    WHERE pagina_id=$1 AND red = ANY($2) AND fecha_hora IS NOT NULL AND fecha_hora > now() - interval '30 days'
    ORDER BY fecha_hora DESC`, [paginaId, redes]);
  return rows.filter(r => tocaActualizar(r.fecha_hora, r.metricas_en)).slice(0, limite);
}

// Guarda lo que llegó. Lo que no llegó (null) no borra lo que ya había.
export async function guardarEstadisticas(ref, { vistas = null, alcance = null, guardados = null, compartidos = null, likes = null, comentarios = null }) {
  await pool.query(`UPDATE public.publicaciones SET
      vistas = COALESCE($2, vistas), alcance = GREATEST(COALESCE(alcance,0), COALESCE($3,0)),
      guardados = COALESCE($4, guardados), compartidos = COALESCE($5, compartidos),
      likes = COALESCE($6, likes), comentarios = COALESCE($7, comentarios), metricas_en = now()
    WHERE post_ref=$1`, [ref, vistas, alcance, guardados, compartidos, likes, comentarios]);
}

// Foto de seguidores de hoy (hora de Guatemala). Si ya había una hoy, se actualiza con la última cifra.
export async function guardarSeguidores(paginaId, red, total, { fecha = null, origen = 'api', usuario = null } = {}) {
  if (total == null || isNaN(total)) return;
  await pool.query(`INSERT INTO seguidores (pagina_id, red, fecha, total, origen, usuario)
      VALUES ($1,$2,COALESCE($3::date, CURRENT_DATE),$4,$5,$6)
    ON CONFLICT (pagina_id, red, fecha) DO UPDATE SET total=EXCLUDED.total, origen=EXCLUDED.origen, usuario=EXCLUDED.usuario, creado_en=now()`,
    [paginaId, red, fecha, Math.round(total), origen, usuario]);
}
// Ganados y perdidos de un día (solo redes que lo entregan). Se guarda en la foto de ese día si existe.
export async function guardarMovimiento(paginaId, red, fecha, ganados, perdidos) {
  await pool.query(`UPDATE seguidores SET ganados=$4, perdidos=$5 WHERE pagina_id=$1 AND red=$2 AND fecha=$3::date`,
    [paginaId, red, fecha, ganados ?? null, perdidos ?? null]);
}

// Fecha de ayer y hoy en Guatemala, como 'AAAA-MM-DD'
export function diasGT() {
  const hoy = new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);
  const ayer = new Date(Date.now() - 30 * 3600e3).toISOString().slice(0, 10);
  return { hoy, ayer };
}
