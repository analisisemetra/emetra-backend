// ─── Hora de Guatemala para todo el servidor ───
// Se importa PRIMERO en server.js. Railway corre en hora internacional (UTC); así las
// fechas y horas que arma el servidor (resúmenes, nombres de archivos) salen en hora local.
process.env.TZ = 'America/Guatemala';

// Convierte "AAAA-MM-DD" o "AAAA-MM-DDTHH:MM" escritos en hora de Guatemala a una fecha exacta.
// Si ya trae zona (Z o -06:00), se respeta. Guatemala no cambia de horario: siempre es -06:00.
export function fechaGT(valor) {
  const s = String(valor || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(s + 'T00:00:00-06:00');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(s)) return new Date(s + (s.length === 16 ? ':00' : '') + '-06:00');
  return new Date(s);
}

// Mes actual en Guatemala, "AAAA-MM"
export const mesGT = () => new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 7);
