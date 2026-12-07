// ─── Excel: respaldos y exportaciones ───
import XLSX from 'xlsx';
import { query } from './db.js';
import { hojasAntiguas } from './limpieza.js';

// Arma un libro de Excel a partir de hojas [{ nombre, filas: [objetos] }]
export function libroExcel(hojas) {
  const wb = XLSX.utils.book_new();
  for (const h of hojas) {
    const filas = (h.filas || []).map(f => {
      const o = {};
      for (const [k, v] of Object.entries(f)) o[k] = v instanceof Date ? v.toISOString().replace('T', ' ').slice(0, 19) : (Array.isArray(v) ? v.join(', ') : (v && typeof v === 'object' ? JSON.stringify(v) : v));
      return o;
    });
    const ws = XLSX.utils.json_to_sheet(filas.length ? filas : [{ aviso: 'Sin datos' }]);
    XLSX.utils.book_append_sheet(wb, ws, String(h.nombre).slice(0, 31));
  }
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

const COLS_MENCIONES = `id, red, origen, fecha, autor, username, profile_id, texto, permalink, post_ref, likes, sentimiento, confianza, emocion,
  tema_ia AS tema, intensidad, resumen, dolor, postura, senalado AS a_quien_culpa, sobre_agente, es_peticion, peticion,
  zona, colonia, direccion, lugar_texto, municipio, lat, lng, es_ruido, revisado, followers, verificado, ubicacion, oculto, creado_en,
  dirigido AS dirigido_a, array_to_string(etiquetas, ', ') AS etiquetas, analisis_version`;

// Respaldo completo de la base. redes: lista opcional para respaldar solo esas redes.
export async function respaldoCompleto({ redes = null } = {}) {
  const params = [];
  let filtro = 'TRUE';
  if (redes?.length) { params.push(redes); filtro = `red = ANY($1)`; }
  const hojas = [
    { nombre: 'Comentarios', filas: (await query(`SELECT ${COLS_MENCIONES} FROM menciones WHERE ${filtro} ORDER BY fecha NULLS LAST, id`, params)).rows },
    { nombre: 'Publicaciones', filas: (await query(`SELECT id, post_ref, red, fecha, fecha_hora, tema, texto, enlace, alcance, plays, likes, comentarios, compartidos, chapas, tipo_hecho, zona, colonia, lugar_texto, origen FROM publicaciones ORDER BY fecha NULLS LAST`)).rows },
  ];
  if (!redes) {
    hojas.push(
      { nombre: 'Noticias', filas: (await query(`SELECT id, medio, fuente_nombre, titulo, enlace, resumen, publicado, sentimiento_medio, motivo_medio FROM menciones_alertas ORDER BY publicado NULLS LAST`)).rows },
      { nombre: 'Lugares', filas: (await query(`SELECT id, texto_original, tipo, zona, colonia, municipio, lat, lng, estado, fuente, menciones FROM lugares ORDER BY menciones DESC`)).rows },
      { nombre: 'Denuncias', filas: (await query(`SELECT d.mencion_id, d.estado, d.zona, u.nombre AS asignada_a, d.nota, d.atendida_en, d.atendida_por FROM denuncia_estado d LEFT JOIN usuarios u ON u.id=d.asignada_a`)).rows },
      { nombre: 'Bitacora', filas: (await query(`SELECT * FROM bitacora ORDER BY fecha`)).rows },
      { nombre: 'Chapas', filas: (await query(`SELECT c AS chapa, COUNT(*)::int AS publicaciones, MIN(fecha) AS primera, MAX(fecha) AS ultima,
          array_agg(DISTINCT zona) FILTER (WHERE zona IS NOT NULL) AS zonas FROM publicaciones, unnest(chapas) c GROUP BY c ORDER BY c`)).rows },
      { nombre: 'Sentimiento mensual', filas: (await query(`SELECT sm.anio, sm.mes, e.nombre AS entidad, sm.positivo, sm.negativo, sm.neutro FROM sentimiento_mensual sm JOIN entidades e ON e.id=sm.entidad_id ORDER BY anio, mes`)).rows },
      { nombre: 'Proyectos', filas: (await query(`SELECT * FROM proyectos`)).rows },
      { nombre: 'Entidades', filas: (await query(`SELECT * FROM entidades`)).rows },
      { nombre: 'Usuarios', filas: (await query(`SELECT id, nombre, usuario, rol, zonas_asignadas, activo, acepto_acuerdo_en, creado_en FROM usuarios`)).rows },
      { nombre: 'Uso IA', filas: (await query(`SELECT * FROM uso_ia ORDER BY creado_en`)).rows },
      ...(await hojasAntiguas()),
    );
  }
  return libroExcel(hojas);
}

export { COLS_MENCIONES };
