// ─── Publicaciones de EMETRA/PMT: chapas, tipo de hecho y lugar ───
// Cada post de Facebook trae en la descripción el lugar y en los hashtags la
// chapa del agente a cargo (#chapa984). De aquí sale en qué zonas trabaja cada
// chapa y cómo reacciona la gente a los hechos que atiende.
import { query } from './db.js';
import { llamarIA, extraerJSON, hayIA, ErrorTope } from './ia.js';
import { registrarLugar, lugarDe } from './lugares.js';
import { zonaCanonica } from './zonas-coordenadas.js';

// Saca los números de chapa de un texto: "#chapa984", "#Chapa 984", "chapa No. 984", "#chapa_984"
export function extraerChapas(texto) {
  const t = String(texto || '');
  const encontrados = new Set();
  const re = /(?:#\s*chapa|\bchapa\s*(?:n(?:o|ú|u)?m?(?:ero)?\.?|#|:)?)\s*[-_:]?\s*(\d{2,6})\b/gi;
  let m;
  while ((m = re.exec(t)) !== null) encontrados.add(String(parseInt(m[1], 10)));
  return [...encontrados];
}

// Tipo de hecho por palabras clave (respaldo si no hay IA)
const TIPOS = [
  ['accidente', /accidente|colisi[oó]n|choque|percance|atropell|volc[oó]|derrap/i],
  ['operativo', /operativo|control|retén|reten|verificaci[oó]n|infracci[oó]n|consignad/i],
  ['cierre', /cierre|cerrad|desv[ií]o|bloqueo|habilitad|trabajos en la v[ií]a/i],
  ['manifestacion', /manifestaci[oó]n|protesta|marcha|plant[oó]n/i],
  ['apoyo vial', /apoyo vial|regulando|regulaci[oó]n|agilizar|carga vehicular|movilidad|tr[aá]nsito fluido|flujo/i],
  ['emergencia', /incendio|inundaci[oó]n|lluvia|derrumbe|[aá]rbol ca[ií]do|emergencia/i],
];
export function tipoHechoBasico(texto) {
  for (const [tipo, re] of TIPOS) if (re.test(texto || '')) return tipo;
  return 'otro';
}

// Analiza con IA el lugar y tipo de hecho de las publicaciones nuevas (son pocas, cuesta centavos)
export async function analizarPostsPendientes(limite = 60) {
  const { rows } = await query(`SELECT id, texto FROM publicaciones WHERE lugar_procesado=false AND texto IS NOT NULL AND texto <> '' ORDER BY id DESC LIMIT $1`, [limite]);
  if (!rows.length) return { analizados: 0 };
  const usarIA = await hayIA('clasificar');
  let res = [];
  if (usarIA) {
    const lista = rows.map((r, i) => `${i + 1}. ${String(r.texto).replace(/\s+/g, ' ').slice(0, 500)}`).join('\n');
    const prompt = `Estas son publicaciones de la Policía Municipal de Tránsito (PMT/EMETRA) de Ciudad de Guatemala. Para cada una extrae:
- tipo_hecho: uno de "accidente", "operativo", "cierre", "manifestacion", "apoyo vial", "emergencia", "informativo", "otro"
- zona: zona de la capital si se menciona (ej. "Zona 10"), o null
- colonia: colonia o residencial mencionado, o null
- direccion: dirección o cruce exacto (ej. "Calzada Roosevelt y 30 avenida"), o null
- referencia: lugar conocido (ej. "El Trébol", "Puente El Naranjo"), o null
- municipio: si el lugar es fuera de la Ciudad de Guatemala, su nombre; si no, null
No inventes: si no se menciona, null.

Publicaciones:
${lista}

Responde SOLO con un arreglo JSON, un objeto por publicación, en el mismo orden.`;
    try { res = extraerJSON(await llamarIA({ tarea: 'clasificar', prompt, maxTokens: 2500 })); }
    catch (e) {
      if (e instanceof ErrorTope) return { analizados: 0, pausado: true }; // se reintenta cuando haya presupuesto
      console.error('[POSTS IA]', e.message); res = [];
    }
  }
  for (let i = 0; i < rows.length; i++) {
    const c = res[i] || {};
    const tipo = c.tipo_hecho || tipoHechoBasico(rows[i].texto);
    const lugar = lugarDe(c);
    let lugarId = null;
    if (lugar) lugarId = await registrarLugar({ texto: lugar.texto, tipo: lugar.tipo, zona: c.zona, municipio: c.municipio });
    await query(`UPDATE publicaciones SET tipo_hecho=$1, zona=COALESCE($2, zona), colonia=COALESCE($3, colonia), lugar_texto=$4, lugar_id=$5,
      chapas = CASE WHEN array_length(chapas,1) IS NULL THEN $6 ELSE chapas END, lugar_procesado=true WHERE id=$7`,
      [tipo, zonaCanonica(c.zona), c.colonia || null, lugar?.texto || null, lugarId, extraerChapas(rows[i].texto), rows[i].id]);
  }
  return { analizados: rows.length };
}
