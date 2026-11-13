// ─── Detector de "ruido" (sin usar IA, gratis) ───
// En redes muchos comentarios no opinan nada: solo etiquetan a un amigo
// ("Juan Pérez"), mandan emojis sueltos ("😂😂"), se ríen ("jajaja") o son spam.
// Si se cuentan como "neutral" inflan el total y distorsionan los porcentajes.
// Este filtro los separa ANTES de mandarlos a la IA, así tampoco cuestan.

const SPAM = [
  'gana dinero', 'ganar dinero', 'inversion', 'inviert', 'bitcoin', 'cripto', 'forex', 'trabajo desde casa',
  'prestamo', 'préstamo', 'wa.me/', 'whatsapp +', 'escribeme al', 'escríbeme al', 'ingresos extra', 'mi perfil',
  'link en mi', 'onlyfans', 'sorteo', 'promocion', 'promoción',
];
const RISA = /^(j+[aeiou]+)+j*$|^(h+[aeiou]+)+h*$|^(xd+)+$|^l+o+l+$|^ok+$|^okay$|^si+$|^no+$|^aja+$/i;
const NO_SON_NOMBRES = new Set(['emetra', 'pmt', 'zona', 'policia', 'policía', 'transito', 'tránsito', 'muni', 'municipalidad', 'gracias', 'felicidades', 'excelente', 'bravo']);

export function detectarRuido(texto) {
  const original = String(texto || '').trim();
  if (!original) return { ruido: true, motivo: 'vacio' };
  const bajo = original.toLowerCase();
  if (SPAM.some(s => bajo.includes(s))) return { ruido: true, motivo: 'spam' };

  // Quita menciones @usuario, enlaces y todo lo que no sea letra o número
  const sinEtiquetas = original.replace(/@[\w.]+/g, ' ').replace(/https?:\/\/\S+/g, ' ');
  const letras = sinEtiquetas.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-ZñÑ0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!letras) return { ruido: true, motivo: /@/.test(original) ? 'etiqueta' : 'emoji' };

  const palabras = letras.split(' ').filter(w => w.length >= 2);
  if (palabras.length === 0) return { ruido: true, motivo: 'emoji' };
  if (palabras.length === 1 && RISA.test(palabras[0])) return { ruido: true, motivo: 'risa' };
  if (palabras.every(w => RISA.test(w))) return { ruido: true, motivo: 'risa' };

  // Solo nombres propios (típico de etiquetar amigos en Facebook): 2 a 6 palabras,
  // todas con mayúscula inicial, sin signos de opinión ni palabras institucionales.
  const crudas = sinEtiquetas.trim().split(/\s+/).filter(Boolean);
  if (crudas.length >= 2 && crudas.length <= 6 && !/[?!.,:;]/.test(sinEtiquetas)
      && crudas.every(w => /^[A-ZÁÉÍÓÚÑ][a-záéíóúñü]+$/.test(w))
      && !crudas.some(w => NO_SON_NOMBRES.has(w.toLowerCase()))) {
    return { ruido: true, motivo: 'etiqueta' };
  }
  return { ruido: false, motivo: null };
}
