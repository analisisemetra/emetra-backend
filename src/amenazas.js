// ─── Análisis de amenazas: puntaje de hostilidad y patrones de coordinación ───
// Filosofía: TAJANTE AL MEDIR, HUMANO AL ACTUAR.
// El sistema mide y ordena sin rodeos, pero la etiqueta final de "ataque
// coordinado" y la decisión de actuar la pone siempre una persona.
import { query } from './db.js';
import { condFecha } from './filtros.js';

// Normaliza texto para comparar (sin acentos, sin signos, minúsculas)
function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9áéíóúñ ]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Similitud entre dos textos (coeficiente de Jaccard sobre palabras)
function similitud(a, b) {
  const sa = new Set(norm(a).split(' ').filter(w => w.length > 2));
  const sb = new Set(norm(b).split(' ').filter(w => w.length > 2));
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  const union = sa.size + sb.size - inter;
  return union ? inter / union : 0;
}

// Identifica el "post" de una mención por su permalink (sin el fragmento del comentario)
function postDe(permalink) {
  if (!permalink) return null;
  // Quita el id del comentario, deja el del post
  return String(permalink).split('?')[0].replace(/\/comment.*$/, '').slice(0, 200);
}

// ─── Análisis principal ───
export async function analizarAmenazas({ dias = null } = {}) {
  // Trae las menciones con identidad (sin ruido) del periodo elegido
  const { rows: menciones } = await query(`
    SELECT id, autor, username, profile_id, red, fecha, texto, sentimiento, permalink, followers, post_ref
    FROM menciones
    WHERE profile_id IS NOT NULL AND profile_id <> '' AND COALESCE(es_ruido,false)=false AND ${condFecha(dias, 'fecha')}
    ORDER BY fecha NULLS LAST`);

  if (menciones.length === 0) {
    return { cuentas: [], patrones: { sincronia: [], lenguaje: [], objetivo: [] }, red: { nodos: [], aristas: [] }, amplificadores: [], resumen: vacio() };
  }

  // Agrupa por cuenta (profile_id)
  const cuentas = new Map();
  for (const m of menciones) {
    if (!cuentas.has(m.profile_id)) {
      cuentas.set(m.profile_id, {
        profile_id: m.profile_id, autor: m.autor, username: m.username, red: m.red,
        followers: m.followers, comentarios: [], negativos: 0, posts: new Set(),
      });
    }
    const c = cuentas.get(m.profile_id);
    c.comentarios.push(m);
    if (m.sentimiento === 'negativo') c.negativos++;
    const p = m.post_ref || postDe(m.permalink); if (p) c.posts.add(p);
    if (m.followers != null) c.followers = m.followers;
  }

  // ── Detección de SINCRONÍA TEMPORAL ──
  // Pares de cuentas que comentaron el mismo post dentro de ~5 minutos
  const sincronia = [];
  const porPost = new Map();
  for (const m of menciones) {
    const p = m.post_ref || postDe(m.permalink); if (!p || !m.fecha) continue;
    if (!porPost.has(p)) porPost.set(p, []);
    porPost.get(p).push(m);
  }
  const sincroniaCuenta = new Map(); // profile_id -> cuántas veces sincronizó
  for (const [post, lista] of porPost) {
    for (let i = 0; i < lista.length; i++) {
      for (let j = i + 1; j < lista.length; j++) {
        if (lista[i].profile_id === lista[j].profile_id) continue;
        const dt = Math.abs(new Date(lista[i].fecha) - new Date(lista[j].fecha)) / 60000;
        if (dt <= 5 && lista[i].sentimiento === 'negativo' && lista[j].sentimiento === 'negativo') {
          sincronia.push({ post, a: lista[i].autor, b: lista[j].autor, aId: lista[i].profile_id, bId: lista[j].profile_id, minutos: Math.round(dt * 10) / 10 });
          sincroniaCuenta.set(lista[i].profile_id, (sincroniaCuenta.get(lista[i].profile_id) || 0) + 1);
          sincroniaCuenta.set(lista[j].profile_id, (sincroniaCuenta.get(lista[j].profile_id) || 0) + 1);
        }
      }
    }
  }

  // ── Detección de SIMILITUD DE LENGUAJE ──
  // Pares de cuentas distintas con texto casi idéntico.
  // Optimización: solo comparamos comentarios del MISMO DÍA (los ataques
  // coordinados ocurren en ventanas de tiempo cercanas, igual que la
  // sincronía). Esto evita comparar TODO contra TODO cuando hay miles de
  // comentarios acumulados de meses distintos — pasa de O(n²) global a
  // O(n²) por día, que es mucho más chico y no crece sin límite.
  const lenguaje = [];
  const lenguajeCuenta = new Map();
  const negsTodos = menciones.filter(m => m.sentimiento === 'negativo' && norm(m.texto).length > 15);
  const negsPorDia = new Map();
  for (const m of negsTodos) {
    const dia = m.fecha ? new Date(m.fecha).toISOString().slice(0, 10) : 'sin-fecha';
    if (!negsPorDia.has(dia)) negsPorDia.set(dia, []);
    negsPorDia.get(dia).push(m);
  }
  const MAX_POR_DIA = 400; // tope de seguridad por si un solo día tiene un volumen enorme
  for (const negs of negsPorDia.values()) {
    const grupo = negs.length > MAX_POR_DIA ? negs.slice(0, MAX_POR_DIA) : negs;
    for (let i = 0; i < grupo.length; i++) {
      for (let j = i + 1; j < grupo.length; j++) {
        if (grupo[i].profile_id === grupo[j].profile_id) continue;
        const sim = similitud(grupo[i].texto, grupo[j].texto);
        if (sim >= 0.6) {
          lenguaje.push({ a: grupo[i].autor, b: grupo[j].autor, aId: grupo[i].profile_id, bId: grupo[j].profile_id, similitud: Math.round(sim * 100) });
          lenguajeCuenta.set(grupo[i].profile_id, Math.max(lenguajeCuenta.get(grupo[i].profile_id) || 0, sim));
          lenguajeCuenta.set(grupo[j].profile_id, Math.max(lenguajeCuenta.get(grupo[j].profile_id) || 0, sim));
        }
      }
    }
  }

  // ── PUNTAJE DE HOSTILIDAD por cuenta (0-100) ──
  const maxNeg = Math.max(...[...cuentas.values()].map(c => c.negativos), 1);
  const listaCuentas = [];
  for (const c of cuentas.values()) {
    // 1. Volumen negativo (hasta 35) — pesa más. Combina lo relativo (vs la peor)
    //    con lo absoluto (cuántos negativos reales), para no inflar cuentas con 1-2.
    const relativo = (c.negativos / maxNeg);            // 0 a 1
    const absoluto = Math.min(1, c.negativos / 10);      // 10 negativos = tope
    const pVolumen = Math.min(35, (relativo * 0.5 + absoluto * 0.5) * 35);
    // 2. Reincidencia (hasta 30) — pesa más. En cuántos posts/comentarios reincidió.
    const postsContados = c.posts.size > 0 ? c.posts.size : c.comentarios.length;
    const pReincidencia = Math.min(30, Math.max(0, (postsContados - 1) * 7));
    // 3. Sincronía temporal (hasta 15)
    const pSincronia = Math.min(15, (sincroniaCuenta.get(c.profile_id) || 0) * 5);
    // 4. Similitud de lenguaje (hasta 12)
    const pLenguaje = Math.min(12, (lenguajeCuenta.get(c.profile_id) || 0) * 12);
    // 5. Perfil sospechoso, solo X (hasta 8): pocos followers + varios comentarios
    let pPerfil = 0;
    if (c.red === 'X' && c.followers != null) {
      if (c.followers < 100 && c.comentarios.length >= 3) pPerfil = 8;
      else if (c.followers < 500 && c.comentarios.length >= 3) pPerfil = 4;
    }
    const puntaje = Math.round(pVolumen + pReincidencia + pSincronia + pLenguaje + pPerfil);

    // Clasificación de postura general de la cuenta
    const totalCom = c.comentarios.length;
    const ratioNeg = c.negativos / totalCom;
    const positivos = c.comentarios.filter(m => m.sentimiento === 'positivo').length;
    let bando;
    // HOSTIL requiere un mínimo real de negatividad (no 1-2 comentarios sueltos)
    if (c.negativos >= 4 && ratioNeg >= 0.5) bando = 'hostil';
    else if (positivos > c.negativos && positivos >= 2) bando = 'aliado';
    else bando = 'neutral';

    let nivel;
    if (puntaje >= 70) nivel = 'ALTA';
    else if (puntaje >= 40) nivel = 'SOSPECHOSA';
    else nivel = 'BAJA';

    // permalink de ejemplo para ubicar la cuenta
    const ejemplo = c.comentarios.find(m => m.permalink)?.permalink || null;

    listaCuentas.push({
      autor: c.autor, username: c.username, profile_id: c.profile_id, red: c.red,
      followers: c.followers, comentarios: totalCom, negativos: c.negativos,
      posts: c.posts.size, puntaje, nivel, bando, enlace: ejemplo,
      evidencia: {
        volumen: Math.round(pVolumen), reincidencia: Math.round(pReincidencia),
        sincronia: Math.round(pSincronia), lenguaje: Math.round(pLenguaje), perfil: pPerfil,
        sincronizaciones: sincroniaCuenta.get(c.profile_id) || 0,
        similitudMax: Math.round((lenguajeCuenta.get(c.profile_id) || 0) * 100),
      },
    });
  }

  // Ordena por hostilidad (la lista única que pidió el usuario)
  listaCuentas.sort((a, b) => b.puntaje - a.puntaje);

  // ── OBJETIVO COMÚN: posts más atacados por cuentas hostiles ──
  const hostilesIds = new Set(listaCuentas.filter(c => c.bando === 'hostil').map(c => c.profile_id));
  const objetivoMap = new Map();
  for (const m of menciones) {
    if (!hostilesIds.has(m.profile_id)) continue;
    const p = m.post_ref || postDe(m.permalink); if (!p) continue;
    if (!objetivoMap.has(p)) objetivoMap.set(p, { post: p, ataques: 0, cuentas: new Set(), enlace: m.permalink });
    const o = objetivoMap.get(p); o.ataques++; o.cuentas.add(m.profile_id);
  }
  const objetivo = [...objetivoMap.values()]
    .map(o => ({ post: o.post, ataques: o.ataques, cuentas: o.cuentas.size, enlace: o.enlace }))
    .filter(o => o.cuentas > 1)
    .sort((a, b) => b.ataques - a.ataques).slice(0, 10);

  // Resumen
  const hostiles = listaCuentas.filter(c => c.bando === 'hostil');
  const aliados = listaCuentas.filter(c => c.bando === 'aliado');
  const resumen = {
    totalCuentas: listaCuentas.length,
    hostiles: hostiles.length,
    aliados: aliados.length,
    neutrales: listaCuentas.filter(c => c.bando === 'neutral').length,
    altaHostilidad: listaCuentas.filter(c => c.nivel === 'ALTA').length,
    paresSincronia: sincronia.length,
    paresLenguaje: lenguaje.length,
  };

  // ── RED DE COORDINACIÓN: quién se conecta con quién (sincronía o texto calcado) ──
  const aristasMap = new Map();
  const sumar = (a, b, tipo, valor) => {
    if (!a || !b || a === b) return;
    const k = a < b ? a + '|' + b : b + '|' + a;
    if (!aristasMap.has(k)) aristasMap.set(k, { a: a < b ? a : b, b: a < b ? b : a, sincronia: 0, similitud: 0 });
    const e = aristasMap.get(k);
    if (tipo === 's') e.sincronia++; else e.similitud = Math.max(e.similitud, valor);
  };
  sincronia.forEach(x => sumar(x.aId, x.bId, 's'));
  lenguaje.forEach(x => sumar(x.aId, x.bId, 'l', x.similitud));
  const porId = new Map(listaCuentas.map(c => [c.profile_id, c]));
  const aristas = [...aristasMap.values()].sort((x, y) => (y.sincronia * 10 + y.similitud) - (x.sincronia * 10 + x.similitud)).slice(0, 120);
  const idsRed = new Set(aristas.flatMap(e => [e.a, e.b]));
  const nodos = [...idsRed].map(id => porId.get(id)).filter(Boolean).slice(0, 60)
    .map(c => ({ id: c.profile_id, autor: c.autor, username: c.username, red: c.red, puntaje: c.puntaje, nivel: c.nivel, bando: c.bando, negativos: c.negativos }));
  const idsNodos = new Set(nodos.map(n => n.id));
  const red = { nodos, aristas: aristas.filter(e => idsNodos.has(e.a) && idsNodos.has(e.b)) };

  // ── AMPLIFICADORES: cuentas con mucho alcance que repiten la crítica ──
  const amplificadores = listaCuentas
    .filter(c => c.followers != null && c.followers >= 500 && c.negativos >= 1)
    .map(c => ({ ...c, impacto: Math.round(c.followers * c.negativos / Math.max(c.comentarios, 1)) }))
    .sort((a, b) => b.impacto - a.impacto).slice(0, 20);

  return {
    cuentas: listaCuentas,
    red,
    amplificadores,
    patrones: {
      sincronia: sincronia.slice(0, 30),
      lenguaje: lenguaje.slice(0, 30),
      objetivo,
    },
    resumen,
  };
}

function vacio() {
  return { totalCuentas: 0, hostiles: 0, aliados: 0, neutrales: 0, altaHostilidad: 0, paresSincronia: 0, paresLenguaje: 0 };
}
