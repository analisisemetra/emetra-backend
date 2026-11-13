// ─── Coordenadas aproximadas de las zonas de Ciudad de Guatemala ───
// Guatemala City tiene zonas numeradas 1-25, pero las zonas 20, 22 y 23
// NO EXISTEN (quedaron en territorio de otros municipios al trazar los límites).
//
// Estas coordenadas son APROXIMADAS (el centro aproximado de cada zona, basado
// en puntos de referencia conocidos) — no son coordenadas oficiales catastrales.
// Sirven bien para un mapa de calor (mide concentración, no ubicación exacta al
// metro). Si alguna zona se ve mal ubicada en el mapa real, ajusta su lat/lng
// aquí — es una tabla simple, no requiere tocar nada más.
export const ZONAS_COORDENADAS = {
  'Zona 1': { lat: 14.6349, lng: -90.5069 },   // Centro Histórico
  'Zona 2': { lat: 14.6530, lng: -90.5150 },   // Hipódromo del Norte
  'Zona 3': { lat: 14.6270, lng: -90.5280 },   // Cementerio General
  'Zona 4': { lat: 14.6180, lng: -90.5160 },   // Cuatro Grados Norte / Centro Cívico
  'Zona 5': { lat: 14.6080, lng: -90.5050 },
  'Zona 6': { lat: 14.6340, lng: -90.4950 },
  'Zona 7': { lat: 14.6430, lng: -90.5520 },   // Kaminal Juyú
  'Zona 8': { lat: 14.6190, lng: -90.5300 },
  'Zona 9': { lat: 14.6010, lng: -90.5170 },   // corredor Zona Viva
  'Zona 10': { lat: 14.5950, lng: -90.5080 },  // Zona Viva
  'Zona 11': { lat: 14.6150, lng: -90.5540 },  // Roosevelt
  'Zona 12': { lat: 14.6020, lng: -90.5460 },
  'Zona 13': { lat: 14.5800, lng: -90.5270 },  // Aeropuerto La Aurora
  'Zona 14': { lat: 14.5870, lng: -90.5100 },
  'Zona 15': { lat: 14.5700, lng: -90.4950 },  // Vista Hermosa
  'Zona 16': { lat: 14.5500, lng: -90.4800 },  // Cayalá / Landívar
  'Zona 17': { lat: 14.6250, lng: -90.4700 },
  'Zona 18': { lat: 14.6550, lng: -90.4750 },
  'Zona 19': { lat: 14.6700, lng: -90.5500 },
  'Zona 21': { lat: 14.6050, lng: -90.4800 },
  'Zona 24': { lat: 14.6350, lng: -90.4550 },
  'Zona 25': { lat: 14.5900, lng: -90.4650 },
};

function normZona(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
}
const MAPA_NORMALIZADO = {};
for (const [nombre, coords] of Object.entries(ZONAS_COORDENADAS)) {
  MAPA_NORMALIZADO[normZona(nombre)] = coords;
}

// Devuelve el nombre canónico ("Zona 5") de un texto de zona, o null si no es
// una zona válida de la capital. Sirve para juntar variantes de escritura.
export function zonaCanonica(zonaTexto) {
  const m = normZona(zonaTexto).match(/zona\s*0*(\d{1,2})/);
  if (!m) return null;
  const nombre = 'Zona ' + parseInt(m[1], 10);
  return ZONAS_COORDENADAS[nombre] ? nombre : null;
}

// Devuelve {lat,lng} para un texto de zona (acepta variaciones como "zona 5",
// "ZONA05", "Zona  11" etc.) o null si no se reconoce ninguna zona válida.
export function coordenadasDeZona(zonaTexto) {
  const n = normZona(zonaTexto);
  if (MAPA_NORMALIZADO[n]) return MAPA_NORMALIZADO[n];
  const m = n.match(/zona\s*0*(\d{1,2})/);
  if (m) {
    const intento = normZona('Zona ' + m[1]);
    if (MAPA_NORMALIZADO[intento]) return MAPA_NORMALIZADO[intento];
  }
  return null;
}
