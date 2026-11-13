// ─── Nombre del medio a partir del enlace de la noticia ───
// Google Alerts agrupa por palabra clave, no por medio. El medio real (Prensa
// Libre, Soy502…) se saca del dominio del enlace.
const CONOCIDOS = {
  'prensalibre.com': 'Prensa Libre', 'soy502.com': 'Soy502', 'republica.gt': 'República', 'publinews.gt': 'Publinews',
  'lahora.gt': 'La Hora', 'elperiodico.com.gt': 'elPeriódico', 'emisorasunidas.com': 'Emisoras Unidas', 'chapintv.com': 'Chapín TV',
  'tn23.tv': 'TN23', 'canalantigua.tv': 'Canal Antigua', 'guatevision.com': 'Guatevisión', 'nuestrodiario.com': 'Nuestro Diario',
  'agn.gt': 'AGN', 'prensacomunitaria.org': 'Prensa Comunitaria', 'plazapublica.com.gt': 'Plaza Pública', 'ojoconmipisto.com': 'Ojoconmipisto',
  'diariodecentroamerica.gt': 'Diario de Centro América', 'tvazteca.com.gt': 'TV Azteca Guatemala', 'noticiascanal3.com': 'Noticias Canal 3',
  'stereo100.com.gt': 'Stereo 100', 'sonora.com.gt': 'Sonora', 'xela.news': 'Xela News', 'eldiario.com.gt': 'El Diario',
  'muniguate.com': 'Municipalidad de Guatemala', 'facebook.com': 'Facebook', 'x.com': 'X', 'twitter.com': 'X', 'youtube.com': 'YouTube', 'tiktok.com': 'TikTok',
};
export function medioDeEnlace(enlace, respaldo = null) {
  try {
    let host = new URL(enlace).hostname.toLowerCase().replace(/^www\.|^m\.|^amp\./, '');
    for (const [dom, nombre] of Object.entries(CONOCIDOS)) if (host === dom || host.endsWith('.' + dom)) return nombre;
    return host;
  } catch { return respaldo; }
}
