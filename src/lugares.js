// ─── Lugares: colonias, direcciones y referencias mencionadas ───
// 1. La IA saca de cada comentario/post el lugar (colonia, dirección o referencia).
// 2. Cada lugar distinto se guarda UNA vez en la tabla "lugares".
// 3. Google lo ubica (búsqueda de direcciones) UNA sola vez; después se reutiliza.
// 4. Si es dudoso (ej. "San Juan" puede estar en varias zonas) queda "por confirmar"
//    y no entra al mapa hasta que un administrador elige la ubicación.
// 5. Si es fuera de la capital (Mixco, Villa Nueva…) se cuenta aparte, sin mapa.
// Así se va armando solo el catálogo de colonias por zona.
import { query } from './db.js';
import { obtener } from './ajustes.js';
import { ZONAS_COORDENADAS, zonaCanonica, coordenadasDeZona } from './zonas-coordenadas.js';

const PREFIJOS = /^(colonia|col\.?|residenciales?|res\.?|condominio|cond\.?|barrio|lotificacion|lotificación|aldea|asentamiento|sector)\s+/i;

export function normLugar(texto) {
  return String(texto || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[.,;:"'()]/g, ' ').replace(/\s+/g, ' ').trim().replace(PREFIJOS, '').trim();
}

// Registra (o cuenta) un lugar y devuelve su id
export async function registrarLugar({ texto, tipo, zona, municipio }) {
  const norm = normLugar(texto);
  if (!norm || norm.length < 3) return null;
  const zonaHint = zonaCanonica(zona);
  const { rows } = await query(
    `INSERT INTO lugares (texto_norm, texto_original, tipo, zona, municipio, estado)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (texto_norm) DO UPDATE SET menciones = lugares.menciones + 1
     RETURNING id`,
    [norm, String(texto).trim().slice(0, 160), tipo, zonaHint, municipio || null, municipio ? 'fuera_capital' : 'pendiente']);
  return rows[0].id;
}

function distancia(a, b) {
  const dx = (a.lat - b.lat), dy = (a.lng - b.lng) * Math.cos(a.lat * Math.PI / 180);
  return Math.sqrt(dx * dx + dy * dy);
}
// Zona más cercana a un punto (aproximado, para cuando Google no trae la zona)
export function zonaMasCercana(lat, lng) {
  let mejor = null, dmin = Infinity;
  for (const [z, c] of Object.entries(ZONAS_COORDENADAS)) {
    const d = distancia({ lat, lng }, c);
    if (d < dmin) { dmin = d; mejor = z; }
  }
  return mejor;
}

async function googleDisponible() {
  const key = (await obtener('google.geocoding_key')) || (await obtener('google.maps_key'));
  if (!key) return null;
  const tope = parseInt(await obtener('google.tope_mensual')) || 5000;
  const { rows } = await query(`SELECT COUNT(*)::int AS n FROM uso_google WHERE creado_en >= date_trunc('month', now())`);
  if (rows[0].n >= tope) return null;
  return key;
}

export async function usoGoogleMes() {
  const { rows } = await query(`SELECT COUNT(*)::int AS n FROM uso_google WHERE creado_en >= date_trunc('month', now())`);
  return rows[0].n;
}

// Interpreta un resultado de Google
function leerResultado(r) {
  const comp = (tipo) => r.address_components?.find(c => c.types.includes(tipo))?.long_name || null;
  const municipio = comp('administrative_area_level_2') || comp('locality');
  const zonaComp = r.address_components?.find(c => /zona\s*\d+/i.test(c.long_name))?.long_name;
  const lat = r.geometry?.location?.lat, lng = r.geometry?.location?.lng;
  const esCapital = /^(guatemala|ciudad de guatemala|guatemala city)$/i.test(String(municipio || '').trim());
  const generico = (r.types || []).every(t => ['locality', 'political', 'administrative_area_level_1', 'administrative_area_level_2', 'country'].includes(t));
  return {
    lat, lng, esCapital, generico,
    municipio,
    zona: zonaCanonica(zonaComp) || (esCapital && lat ? zonaMasCercana(lat, lng) : null),
    colonia: comp('neighborhood') || comp('sublocality_level_2') || null,
    direccion: r.formatted_address,
  };
}

async function geocodificar(lugar, key) {
  const contexto = lugar.zona ? `${lugar.zona}, Ciudad de Guatemala, Guatemala` : 'Ciudad de Guatemala, Guatemala';
  const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(lugar.texto_original + ', ' + contexto)}&components=country:GT&region=gt&language=es&key=${key}`;
  await query(`INSERT INTO uso_google (tipo, texto) VALUES ('geocoding',$1)`, [lugar.texto_original]);
  const r = await fetch(url);
  const d = await r.json().catch(() => ({}));
  if (d.status === 'ZERO_RESULTS') return { estado: 'no_encontrado' };
  if (d.status !== 'OK') throw new Error(`Google respondió ${d.status}${d.error_message ? ': ' + d.error_message : ''}`);
  const res = d.results.map(leerResultado).filter(x => x.lat);
  if (!res.length || res.every(x => x.generico)) return { estado: 'no_encontrado' };
  const utiles = res.filter(x => !x.generico);
  const enCapital = utiles.filter(x => x.esCapital);
  if (!enCapital.length) return { estado: 'fuera_capital', municipio: utiles[0].municipio, lat: utiles[0].lat, lng: utiles[0].lng };
  const zonasDistintas = [...new Set(enCapital.map(x => x.zona).filter(Boolean))];
  // Si la persona no dio zona y Google encuentra el nombre en varias zonas, que confirme un humano
  if (zonasDistintas.length > 1 && !lugar.zona) {
    return { estado: 'por_confirmar', candidatos: enCapital.slice(0, 5) };
  }
  const elegido = enCapital.find(x => !lugar.zona || x.zona === lugar.zona) || enCapital[0];
  return { estado: 'confirmado', ...elegido, colonia: elegido.colonia || (lugar.tipo === 'colonia' ? lugar.texto_original : null) };
}

// Procesa lugares pendientes con Google (los más mencionados primero)
export async function geocodificarPendientes(limite = 50) {
  const key = await googleDisponible();
  const { rows } = await query(`SELECT * FROM lugares WHERE estado='pendiente' ORDER BY menciones DESC, id LIMIT $1`, [limite]);
  let procesados = 0;
  for (const l of rows) {
    if (!key) {
      // Sin Google: si sabemos la zona, se ubica en el centro de la zona (aproximado)
      if (l.zona && !l.lat) {
        const c = coordenadasDeZona(l.zona);
        if (c) await query(`UPDATE lugares SET lat=$1, lng=$2, fuente='zona', actualizado_en=now() WHERE id=$3`, [c.lat, c.lng, l.id]);
      }
      continue;
    }
    try {
      const g = await geocodificar(l, key);
      await query(
        `UPDATE lugares SET estado=$1, lat=$2, lng=$3, zona=COALESCE($4, zona), colonia=COALESCE($5, colonia), municipio=COALESCE($6, municipio),
         candidatos=$7, fuente='google', actualizado_en=now() WHERE id=$8`,
        [g.estado, g.lat ?? null, g.lng ?? null, g.zona ?? null, g.colonia ?? null, g.estado === 'fuera_capital' ? g.municipio : null,
         g.candidatos ? JSON.stringify(g.candidatos) : null, l.id]);
      procesados++;
    } catch (e) {
      console.error('[GEO]', l.texto_original, e.message);
      if (/REQUEST_DENIED|OVER_QUERY_LIMIT|INVALID/.test(e.message)) break; // llave mala o sin cuota: no seguir gastando intentos
    }
  }
  await propagarAMenciones();
  return { procesados, conGoogle: !!key };
}

// Pasa la ubicación de cada lugar a los comentarios y publicaciones que lo mencionan
export async function propagarAMenciones() {
  await query(`UPDATE menciones m SET lat=l.lat, lng=l.lng,
      zona = COALESCE(m.zona, l.zona),
      colonia = COALESCE(m.colonia, l.colonia),
      municipio = CASE WHEN l.estado='fuera_capital' THEN COALESCE(l.municipio, m.municipio) ELSE m.municipio END
    FROM lugares l WHERE m.lugar_id = l.id AND l.estado IN ('confirmado','fuera_capital')
      AND (m.lat IS DISTINCT FROM l.lat OR m.lng IS DISTINCT FROM l.lng)`);
  await query(`UPDATE publicaciones p SET lat=l.lat, lng=l.lng, zona=COALESCE(p.zona, l.zona), colonia=COALESCE(p.colonia, l.colonia)
    FROM lugares l WHERE p.lugar_id = l.id AND l.estado='confirmado' AND (p.lat IS DISTINCT FROM l.lat OR p.lng IS DISTINCT FROM l.lng)`);
}

// Elige el texto de lugar más preciso que trae la clasificación
export function lugarDe(c) {
  if (!c) return null;
  if (c.direccion) return { texto: c.direccion, tipo: 'direccion' };
  if (c.referencia) return { texto: c.referencia, tipo: 'referencia' };
  if (c.colonia) return { texto: c.colonia, tipo: 'colonia' };
  return null;
}

// Confirmación manual de un lugar dudoso por el administrador
export async function confirmarLugar(id, { candidato, zona, colonia, fueraCapital, municipio, descartar }, usuario) {
  if (descartar) {
    await query(`UPDATE lugares SET estado='descartado', confirmado_por=$1, actualizado_en=now() WHERE id=$2`, [usuario, id]);
    await query(`UPDATE menciones SET lat=NULL, lng=NULL WHERE lugar_id=$1`, [id]);
    return;
  }
  if (fueraCapital) {
    await query(`UPDATE lugares SET estado='fuera_capital', municipio=$1, confirmado_por=$2, actualizado_en=now() WHERE id=$3`, [municipio || 'Fuera de la capital', usuario, id]);
    await query(`UPDATE menciones SET municipio=$1, lat=NULL, lng=NULL WHERE lugar_id=$2`, [municipio || 'Fuera de la capital', id]);
    return;
  }
  let lat, lng, z = zonaCanonica(zona), col = colonia || null;
  if (candidato) { lat = candidato.lat; lng = candidato.lng; z = candidato.zona || z; col = col || candidato.colonia; }
  else if (z) { const c = coordenadasDeZona(z); lat = c?.lat; lng = c?.lng; }
  if (!lat) throw new Error('Falta la ubicación: elige un candidato o una zona.');
  await query(`UPDATE lugares SET estado='confirmado', lat=$1, lng=$2, zona=$3, colonia=COALESCE($4, colonia), fuente='manual', confirmado_por=$5, actualizado_en=now() WHERE id=$6`,
    [lat, lng, z, col, usuario, id]);
  await query(`UPDATE menciones SET lat=$1, lng=$2, zona=COALESCE(zona,$3), colonia=COALESCE(colonia,$4), municipio=NULL WHERE lugar_id=$5`, [lat, lng, z, col, id]);
}
