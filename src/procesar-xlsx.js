// ─── Procesador de archivos .xlsx de ExportComments ───
// Lee el archivo, encuentra la fila de encabezado real (ExportComments pone
// metadata arriba), clasifica cada comentario y lo guarda en la base.
import XLSX from 'xlsx';
import { pool } from './db.js';
import crypto from 'crypto';
import { UMBRAL_DUDOSO } from './sentimiento.js';
import { guardarMenciones, procesarTodoPendiente } from './ingesta.js';

// Busca la fila que tiene los encabezados reales (Name, Comment, Date...)
function encontrarEncabezado(filas) {
  for (let i = 0; i < Math.min(filas.length, 15); i++) {
    const fila = (filas[i] || []).map(c => String(c ?? '').trim().toLowerCase());
    const tieneTexto = fila.some(c => /^(comment|tweet text|text)$/i.test(c));
    const tieneNombre = fila.some(c => /^(name|username)$/i.test(c));
    if (tieneTexto && tieneNombre) return i;
  }
  return -1;
}

// Detecta de qué red es el archivo según sus columnas
function detectarRed(encabezado) {
  const cols = encabezado.map(c => String(c ?? '').trim().toLowerCase());
  if (cols.includes('tweet text') || cols.includes('author followers')) return 'X';
  if (cols.includes('unique id')) return 'TikTok';
  if (cols.includes('username') && cols.includes('profile id')) return 'Instagram';
  if (cols.includes('live video timestamp')) return 'Facebook';
  return 'Facebook'; // por defecto
}

// Mapea columnas según la red. Captura lo común + lo forense de X.
function mapaColumnas(encabezado) {
  const mapa = {};
  encabezado.forEach((nombre, idx) => {
    const n = String(nombre ?? '').trim().toLowerCase();
    // Texto del comentario (varía por red)
    if (n === 'comment' || n === 'tweet text' || n === 'text') mapa.texto = idx;
    // Nombre visible
    else if (n === 'name') mapa.autor = idx;
    // Usuario / handle
    else if (n === 'username' || n === 'unique id') mapa.username = idx;
    // Identificador único de persona
    else if (n === 'profile id') mapa.profileId = idx;
    // Fecha
    else if (n === 'date') mapa.fecha = idx;
    // Likes / favoritos
    else if (n === 'likes' || n === 'favorites') mapa.likes = idx;
    else if (n === 'comment permalink' || n === 'status url') mapa.permalink = idx;
    // ── Datos forenses de X/Twitter ──
    else if (n === 'author followers') mapa.followers = idx;
    else if (n === 'author friends') mapa.friends = idx;
    else if (n === 'author statuses') mapa.statuses = idx;
    else if (n === 'author bio') mapa.bio = idx;
    else if (n === 'author location') mapa.location = idx;
    else if (n === 'author verified') mapa.verified = idx;
    else if (n === 'is retweet?') mapa.isRetweet = idx;
  });
  return mapa;
}

// Procesa un buffer de archivo .xlsx. Devuelve un resumen de la carga.
export async function procesarXlsx(buffer, { archivo, subidoPor, paginaId = null }) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const filas = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' });

  // Intenta leer la URL de origen (suele estar en las primeras filas)
  let fuenteUrl = '';
  for (let i = 0; i < Math.min(filas.length, 6); i++) {
    const fila = filas[i] || [];
    if (String(fila[0] ?? '').toLowerCase().includes('source url')) {
      fuenteUrl = String(fila[1] ?? '');
      break;
    }
  }

  const idxEnc = encontrarEncabezado(filas);
  if (idxEnc === -1) {
    throw new Error('No se encontró el encabezado del archivo. ¿Es un export de ExportComments?');
  }
  const cols = mapaColumnas(filas[idxEnc]);
  if (cols.texto === undefined) {
    throw new Error('El archivo no tiene columna de texto (Comment/Tweet Text).');
  }
  const red = detectarRed(filas[idxEnc]);

  // Crea el registro de la carga
  const cargaRes = await pool.query(
    `INSERT INTO cargas (archivo, fuente_url, subido_por) VALUES ($1,$2,$3) RETURNING id`,
    [archivo, fuenteUrl, subidoPor]
  );
  const cargaId = cargaRes.rows[0].id;

  const valor = (fila, idx) => idx !== undefined ? String(fila[idx] ?? '').trim() : '';
  const numero = (fila, idx) => {
    if (idx === undefined) return null;
    const n = parseInt(String(fila[idx] ?? '').replace(/[^\d]/g, ''));
    return isNaN(n) ? null : n;
  };

  // 1) Recolecta todas las filas válidas
  const registros = [];
  for (let i = idxEnc + 1; i < filas.length; i++) {
    const fila = filas[i] || [];
    const texto = valor(fila, cols.texto);
    if (!texto) continue;
    let fecha = null;
    if (cols.fecha !== undefined) {
      // ExportComments entrega "AAAA-MM-DD HH:MM:SS" en hora UTC (verificado contra el
      // id de los tweets). Le agregamos la "Z" para que se lea como UTC sin importar
      // la zona horaria del servidor; así el cuadro por hora sale en hora de Guatemala.
      let crudo = String(valor(fila, cols.fecha) || '').trim();
      if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(crudo)) crudo = crudo.replace(' ', 'T') + 'Z';
      const f = new Date(crudo);
      if (!isNaN(f.getTime())) fecha = f.toISOString();
    }
    registros.push({
      texto,
      autor: valor(fila, cols.autor),
      username: valor(fila, cols.username),
      profileId: valor(fila, cols.profileId),
      permalink: valor(fila, cols.permalink),
      likes: numero(fila, cols.likes) || 0,
      fecha,
      followers: numero(fila, cols.followers),
      bio: valor(fila, cols.bio) || null,
      ubicacion: valor(fila, cols.location) || null,
      verificado: cols.verified !== undefined ? /^(yes|sí|si|true)$/i.test(valor(fila, cols.verified)) : null,
    });
  }

  // 2) Guarda (sin duplicar: si subes el mismo Excel dos veces, no se repiten)
  //    y manda a analizar con IA. El ruido se separa sin gastar IA.
  const postRef = fuenteUrl ? 'url:' + fuenteUrl.split('?')[0].replace(/\/$/, '').slice(0, 300) : null;
  for (const r of registros) {
    r.postRef = postRef;
    r.plataformaId = r.permalink
      ? 'link:' + r.permalink.slice(0, 300)
      : 'hash:' + crypto.createHash('sha1').update(`${red}|${r.autor}|${r.fecha}|${r.texto}`).digest('hex');
  }
  const g = await guardarMenciones(registros, { cargaId, red, origen: 'excel', paginaId });
  const a = await procesarTodoPendiente();

  const { rows: [c] } = await pool.query(`SELECT COUNT(*)::int AS total,
      SUM(CASE WHEN sentimiento='positivo' THEN 1 ELSE 0 END)::int AS positivos,
      SUM(CASE WHEN sentimiento='negativo' THEN 1 ELSE 0 END)::int AS negativos,
      SUM(CASE WHEN sentimiento='neutro' THEN 1 ELSE 0 END)::int AS neutros,
      SUM(CASE WHEN confianza < ${UMBRAL_DUDOSO} AND revisado=false THEN 1 ELSE 0 END)::int AS dudosos
    FROM menciones WHERE carga_id=$1 AND COALESCE(es_ruido,false)=false`, [cargaId]);
  const total = c.total, positivos = c.positivos || 0, negativos = c.negativos || 0, neutros = c.neutros || 0, dudosos = c.dudosos || 0;
  await pool.query(
    `UPDATE cargas SET total=$1, positivos=$2, negativos=$3, neutros=$4, dudosos=$5 WHERE id=$6`,
    [total, positivos, negativos, neutros, dudosos, cargaId]
  );

  return { cargaId, archivo, red, total, positivos, negativos, neutros, dudosos, nuevos: g.insertados, repetidos: g.duplicados, ruido: g.ruido,
    analizadosIA: a.analizados || 0, pausadoPorTope: !!a.pausado, motor: a.sinIA ? 'básico' : 'IA' };
}
