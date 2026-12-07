// ─── Clasificador de comentarios con IA ───
// Usa la IA que el administrador eligió para "clasificar" (Claude, ChatGPT o Grok).
// Por cada comentario saca: sentimiento, emoción, tema, intensidad, resumen,
// dolor, postura hacia EMETRA (contra / molesto con el problema / a favor), sarcasmo, si defiende a EMETRA, a quién culpa, si es una petición, si habla del agente, y el
// LUGAR (zona, colonia, dirección, referencia, o municipio si es fuera de la capital).
// Si el equipo corrigió clasificaciones, se le muestran como ejemplos para que aprenda.
import { query } from './db.js';
import { llamarIA, extraerJSON, hayIA, ErrorTope } from './ia.js';

export const LOTE = 20;
export const LARGO_PUBLICACION = 300;   // caracteres de la publicación que se mandan como contexto
export const EMOCIONES = ['enojo','frustracion','satisfaccion','gratitud','confusion','indiferencia','tristeza','preocupacion','burla','exigencia'];
export const TEMAS = ['operativos','multas','licencias','motos en banqueta','corrupcion','trafico','transporte publico','transporte pesado','cobros indebidos',
  'educacion vial','semaforos','parqueo','accidentes','asistencia vial','infraestructura','obras de otras entidades','atencion ciudadana','otro'];
// A quién va dirigido el comentario (para medir por separado a EMETRA, la PMT y Héctor Flores,
// y no cargarles lo que es de la PNC, del gobierno central, de la Municipalidad o de otros conductores)
export const DIRIGIDOS = ['emetra','pmt','hector_flores','municipalidad','gobierno','pnc','otra_entidad','ciudadanos','ninguno'];
export const ETIQUETAS_IA = ['sugerencia','denuncia','alerta','consulta'];

export async function hayApiKey() { return hayIA('clasificar'); }

async function ejemplosCorregidos() {
  try {
    const { rows } = await query(`SELECT texto, sentimiento_humano, dirigido_ia, dirigido_humano FROM revision_ia
      WHERE (sentimiento_ia IS DISTINCT FROM sentimiento_humano OR (dirigido_humano IS NOT NULL AND dirigido_ia IS DISTINCT FROM dirigido_humano))
        AND texto IS NOT NULL
      ORDER BY COALESCE(actualizado_en, revisado_en) DESC LIMIT 10`);
    if (!rows.length) return '';
    return '\nEjemplos que el equipo de EMETRA corrigió (aprende de ellos):\n' +
      rows.map(r => `- "${String(r.texto).replace(/\s+/g, ' ').slice(0, 160)}" → ${r.sentimiento_humano}${r.dirigido_humano ? `, dirigido ${r.dirigido_humano}` : ''}`).join('\n') + '\n';
  } catch { return ''; }
}

const plano = (t, max) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, max);

// Arma el prompt para un grupo de comentarios (se usa en la llamada normal y en los lotes con descuento).
// Cada elemento es el texto del comentario o { texto, post }: la publicación donde se escribió va una
// sola vez (P1, P2…) y cada comentario dice a cuál pertenece, para que la IA entienda el contexto.
export async function promptComentarios(items) {
  const lista = items.map(x => typeof x === 'string' ? { texto: x } : x);
  const posts = [], indice = new Map();
  for (const x of lista) if (x.post && !indice.has(x.post)) { posts.push(x.post); indice.set(x.post, posts.length); }
  const lineas = lista.map((x, i) => `${i + 1}. ${x.post ? `[P${indice.get(x.post)}] ` : ''}${plano(x.texto, 400)}`).join('\n');
  const bloquePosts = posts.length
    ? `Publicaciones de la página oficial donde se escribieron los comentarios (solo son CONTEXTO: no las clasifiques):\n${posts.map((p, i) => `P${i + 1}: ${plano(p, LARGO_PUBLICACION)}`).join('\n')}\n\n`
    : '';
  return `Eres analista experto de opinión pública para EMETRA/PMT (tránsito de Ciudad de Guatemala). Analiza cada comentario ciudadano con cuidado. Entiendes el español guatemalteco, los modismos, el sarcasmo y las quejas indirectas.
EMETRA es la Empresa Metropolitana de Tránsito; la PMT (Policía Municipal de Tránsito) es su fuerza operativa: agentes, operativos, multas y grúas. El gerente general de ambas es Héctor Flores.

Para cada comentario devuelve EXACTAMENTE estos campos:
- sentimiento: "positivo" (apoya/felicita/agradece), "negativo" (critica/ataca/se queja), o "neutro" (pregunta/informa sin carga)
- confianza: de 0.0 a 1.0. 0.9-1.0 si es claro; 0.5-0.75 si es corto, ambiguo o sarcasmo difícil; menos de 0.5 si no puedes decidir.
- emocion: una de: ${EMOCIONES.map(e => `"${e}"`).join(', ')}
- tema: uno de: ${TEMAS.map(e => `"${e}"`).join(', ')}
- intensidad: de 1 (muy leve) a 5 (muy intenso)
- resumen: máximo 10 palabras con el reclamo o elogio principal
- dolor: el problema concreto en pocas palabras (ej. "motos en banqueta"), o null
- postura: hacia quién va la molestia o el apoyo. "contra" = molesto CON EMETRA/PMT o sus agentes (los culpa, los critica); "problema" = molesto con un problema o con otros (motoristas, buses, el tráfico, vecinos) pero NO contra EMETRA/PMT, incluso si les pide que actúen; "favor" = apoya, defiende o agradece a EMETRA/PMT; "neutral" = no toma posición
- sarcasmo: true si el comentario dice lo contrario de lo que quiere decir (ej. "excelente trabajo 🙄", "qué eficientes, 3 horas en la cola")
- defiende: true si defiende a EMETRA/PMT frente a otras críticas (ej. "no es culpa de la PMT, son los conductores que no respetan")
- senalado: a quién culpa o dirige el comentario (ej. "PMT", "EMETRA", "agentes", "Héctor Flores", "motoristas", "pilotos de bus", "Municipalidad"), o null
- sobre_agente: true SOLO si critica o elogia la actuación de un agente o policía concreto en el hecho (grosero, pidió mordida, ayudó bien); false si se queja del tráfico, del hecho o de la institución en general
- es_peticion: true si pide algo concreto (ej. "pongan agentes en El Trébol", "vengan a la zona 1")
- peticion: qué pide, máximo 10 palabras, o null
- zona: la zona de la capital que menciona explícitamente (ej. "Zona 7"), o null
- colonia: nombre de colonia, residencial, barrio o condominio que menciona (ej. "Colonia San Juan", "El Gallito"), o null
- direccion: dirección o cruce exacto (ej. "23 avenida y 4 calle zona 6", "Calzada Roosevelt km 14"), o null
- referencia: lugar conocido mencionado (ej. "El Trébol", "Plaza España", "Hospital Roosevelt"), o null
- municipio: si el lugar es FUERA de la Ciudad de Guatemala (ej. "Mixco", "Villa Nueva", "San Juan Sacatepéquez", "San Raimundo"), su nombre; si es en la capital o no hay lugar, null
- dirigido: a quién va dirigido principalmente: "emetra" = EMETRA como institución, su gestión o sus proyectos (Vivi, bahías antibloqueo, motovías, semáforos, modificaciones viales); "pmt" = la PMT, sus agentes, operativos, multas o grúas ("los de tránsito"); "hector_flores" = el gerente Héctor Flores; "municipalidad" = la Municipalidad, el alcalde, los bomberos municipales u otra dependencia municipal; "gobierno" = gobierno central, ministerios, CIV, Congreso u obras del Estado (ej. paso a desnivel de la Roosevelt); "pnc" = Policía Nacional Civil; "otra_entidad" = otra institución o empresa (PROVIAL, IGSS, SAT, empresas de buses); "ciudadanos" = otros conductores, motoristas, pilotos, taxistas, vecinos o peatones; "ninguno" = no se dirige a nadie
- etiquetas: lista con las que apliquen (o lista vacía): "sugerencia" = propone una medida o pide que se haga algo; "denuncia" = reporta un problema o abuso concreto que se puede atender (lugar, placa, hora); "alerta" = amenaza, llamado a paro o protesta, incita a la violencia, discurso de odio o riesgo para alguien; "consulta" = pregunta que espera respuesta de la página

Reglas:
- Usa la publicación (P1, P2…) para entender el contexto: de qué habla, a quién se refiere, si es sarcasmo. Pero clasifica lo que dice el COMENTARIO, no la publicación.
- "Hoy sí están trabajando" en una publicación de un operativo = sarcasmo contra la PMT: negativo, postura "contra", dirigido "pmt".
- Una crítica a la PNC, al gobierno central o a la Municipalidad NO es contra EMETRA/PMT: postura "problema" y dirigido según corresponda.
- Apoyar los operativos o pedir más control o sanciones para los infractores ("el que anda bien no tiene por qué temer", "deberían multar a…") es apoyo a la PMT: postura "favor", sentimiento positivo, salvo que también la critique.
- Elogiar a un agente concreto ("así deberían ser todos") = positivo, dirigido "pmt", sobre_agente true.
- "por favor vengan a la zona 1" = ciudadano que pide más presencia: es_peticion true, postura "problema" o "favor", sentimiento neutro o positivo.
- "que multen a esos motoristas en la banqueta" = le pide a la PMT que sancione a otros: postura "favor", dirigido "pmt", sentimiento positivo, etiqueta "sugerencia".
- "cinco motos estacionadas en la banqueta frente al Burger King" = reporta un problema causado por otros, sin criticar a la PMT: postura "problema", dirigido "ciudadanos", sentimiento neutro, etiqueta "denuncia".
- El sarcasmo ("solo cuando hay cámaras 🤣") es crítica: negativo, emocion burla, sarcasmo true.
- No inventes lugares: si no se menciona, null. "San Juan" sin más contexto puede ser colonia de la capital o San Juan Sacatepéquez: ponlo en colonia y deja municipio en null.
- Sé honesto con la confianza.
${await ejemplosCorregidos()}
${bloquePosts}Comentarios:
${lineas}

Para ahorrar, responde con CLAVES CORTAS y OMITE las que sean null, false o lista vacía:
s=sentimiento, c=confianza, e=emocion, t=tema, i=intensidad, r=resumen, d=dolor, p=postura, x=sarcasmo, f=defiende, q=senalado, a=sobre_agente, pe=es_peticion, pt=peticion, z=zona, co=colonia, di=direccion, re=referencia, mu=municipio, g=dirigido, l=etiquetas.
Ejemplo: [{"s":"negativo","c":0.9,"e":"enojo","t":"multas","i":4,"r":"multas para recaudar","d":"multas injustas","p":"contra","q":"PMT","g":"pmt"}]
Responde SOLO con el arreglo JSON, un objeto por comentario, en el mismo orden. Sin texto adicional.`;
}

// Convierte la respuesta de la IA en clasificaciones alineadas con los textos (null si falta)
export function interpretarRespuesta(texto, cantidad) {
  const arr = extraerJSON(texto);
  return Array.from({ length: cantidad }, (_, j) => (Array.isArray(arr) && arr[j]) ? normalizar(arr[j]) : null);
}

async function clasificarLote(textos, opciones) {
  const prompt = await promptComentarios(textos);
  const texto = await llamarIA({ tarea: 'clasificar', prompt, maxTokens: 4000, fueraDeTope: !!opciones.fueraDeTope });
  return interpretarRespuesta(texto, textos.length);
}

const limpiar = (v, max = 120) => (v && v !== 'null' && v !== 'None') ? String(v).trim().slice(0, max) || null : null;
const booleano = (v) => v === true || v === 'true' || v === 1;

const LARGAS = { s: 'sentimiento', c: 'confianza', e: 'emocion', t: 'tema', i: 'intensidad', r: 'resumen', d: 'dolor', p: 'postura', x: 'sarcasmo', f: 'defiende',
  q: 'senalado', a: 'sobre_agente', pe: 'es_peticion', pt: 'peticion', z: 'zona', co: 'colonia', di: 'direccion', re: 'referencia', mu: 'municipio',
  g: 'dirigido', l: 'etiquetas' };
const SINONIMOS_DIRIGIDO = { 'héctor flores': 'hector_flores', 'hector flores': 'hector_flores', policia_municipal: 'pmt', 'policía municipal de tránsito': 'pmt', muni: 'municipalidad', ciudadano: 'ciudadanos', conductores: 'ciudadanos', ninguna: 'ninguno' };
function dirigidoValido(v) {
  const t = String(v || '').trim().toLowerCase();
  const x = SINONIMOS_DIRIGIDO[t] || t;
  return DIRIGIDOS.includes(x) ? x : null;
}
function etiquetasValidas(v) {
  const lista = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;]/) : [];
  return [...new Set(lista.map(x => String(x).trim().toLowerCase()).filter(x => ETIQUETAS_IA.includes(x)))];
}
function normalizar(corto) {
  const c = {};
  for (const [k, v] of Object.entries(corto || {})) c[LARGAS[k] || k] = v;
  let inten = parseInt(c.intensidad); if (isNaN(inten) || inten < 1 || inten > 5) inten = 3;
  let conf = parseFloat(c.confianza); if (isNaN(conf) || conf < 0 || conf > 1) conf = 0.75;
  return {
    sentimiento: ['positivo', 'negativo', 'neutro'].includes(c.sentimiento) ? c.sentimiento : 'neutro',
    confianza: conf,
    emocion: EMOCIONES.includes(c.emocion) ? c.emocion : 'indiferencia',
    tema: TEMAS.includes(c.tema) ? c.tema : 'otro',
    intensidad: inten,
    resumen: limpiar(c.resumen),
    dolor: limpiar(c.dolor),
    postura: ({ aliado: 'favor', critico: 'contra' })[c.postura] || (['favor', 'contra', 'problema', 'neutral'].includes(c.postura) ? c.postura : 'neutral'),
    sarcasmo: booleano(c.sarcasmo),
    defiende: booleano(c.defiende),
    senalado: limpiar(c.senalado),
    sobre_agente: booleano(c.sobre_agente),
    es_peticion: booleano(c.es_peticion),
    peticion: limpiar(c.peticion),
    zona: limpiar(c.zona, 20),
    colonia: limpiar(c.colonia),
    direccion: limpiar(c.direccion),
    referencia: limpiar(c.referencia),
    municipio: limpiar(c.municipio, 60),
    dirigido: dirigidoValido(c.dirigido),
    etiquetas: etiquetasValidas(c.etiquetas),
  };
}

// Clasifica muchos textos en lotes. Devuelve un arreglo alineado con la entrada:
// cada elemento es la clasificación, o null si ese lote falló (se queda con la
// clasificación básica). Si se alcanza el tope de gasto, lanza ErrorTope y
// lo que falte queda pendiente para cuando haya presupuesto.
export async function clasificarConIA(textos, opciones = {}) {
  const resultados = [];
  for (let i = 0; i < textos.length; i += LOTE) {
    const grupo = textos.slice(i, i + LOTE);
    try {
      resultados.push(...await clasificarLote(grupo, opciones));
    } catch (e) {
      if (e instanceof ErrorTope) { e.parcial = resultados; throw e; }
      // Falla de la IA (caída, llave, respuesta rara): este grupo y los que siguen quedan
      // sin resultado (undefined) para reintentarse después, en vez de darse por analizados.
      console.error('Error clasificando lote con IA:', e.message);
      while (resultados.length < textos.length) resultados.push(undefined);
      break;
    }
  }
  return resultados;
}
