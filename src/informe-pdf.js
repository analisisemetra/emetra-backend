// ─── Informe semanal en PDF (solo datos, sin recomendaciones) ───
// Se envía cada lunes por Telegram, solo a los administradores.
import PDFDocument from 'pdfkit';
import { medirProyectos } from './rutas/proyectos.js';
import { query } from './db.js';
import { credibilidad } from './credibilidad.js';

const AZUL = '#060e97', LIMA = '#6f9a1f', GRIS = '#5a6661', LINEA = '#d5dcd8', ROJO = '#c62f3c', VERDE = '#1f8a68';
const fmt = (n) => Number(n || 0).toLocaleString('es-GT');
const fecha = (d) => new Date(d).toLocaleDateString('es-GT', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'America/Guatemala' });

export async function informePDF(dias, inf) {
  const [proyectos, ents] = await Promise.all([medirProyectos(dias), query('SELECT * FROM entidades ORDER BY creado_en').then(r => r.rows)]);
  const cred = await credibilidad(ents, dias);
  const doc = new PDFDocument({ size: 'LETTER', margins: { top: 54, bottom: 54, left: 54, right: 54 }, info: { Title: 'EMETRA Analítica — Informe semanal' } });
  const partes = [];
  doc.on('data', (b) => partes.push(b));
  const fin = new Promise((ok) => doc.on('end', () => ok(Buffer.concat(partes))));
  const ancho = doc.page.width - 108;

  // Encabezado
  doc.fillColor(AZUL).font('Helvetica-BoldOblique').fontSize(24).text('EMETRA', 54, 54);
  doc.fillColor(GRIS).font('Helvetica').fontSize(8).text('A N A L Í T I C A   ·   I N F O R M E   D E   O P I N I Ó N   P Ú B L I C A', 54, 84);
  const hasta = new Date(inf.generado), desde = new Date(hasta.getTime() - dias * 864e5);
  doc.fillColor('#111').fontSize(10).text(`${fecha(desde)} al ${fecha(hasta)}`, 54, 58, { width: ancho, align: 'right' });
  doc.fillColor(GRIS).fontSize(8).text(`Generado ${fecha(hasta)}`, 54, 72, { width: ancho, align: 'right' });
  doc.moveTo(54, 100).lineTo(54 + ancho, 100).lineWidth(2).strokeColor(AZUL).stroke();
  doc.y = 112;

  const titulo = (t) => {
    if (doc.y > doc.page.height - 140) doc.addPage();
    doc.moveDown(0.6).fillColor(AZUL).font('Helvetica-Bold').fontSize(12).text(t, 54);
    doc.moveTo(54, doc.y + 2).lineTo(54 + ancho, doc.y + 2).lineWidth(1).strokeColor(LIMA).stroke();
    doc.moveDown(0.5).font('Helvetica').fontSize(10).fillColor('#111');
  };
  // Tabla simple: columnas [{t, w, a}], filas de textos
  const tabla = (cols, filas) => {
    const fila = (vals, negrita, color) => {
      if (doc.y > doc.page.height - 80) doc.addPage();
      const y = doc.y; let x = 54, alto = 0;
      vals.forEach((v, i) => {
        const h = doc.font(negrita ? 'Helvetica-Bold' : 'Helvetica').fontSize(negrita ? 8 : 9.5).heightOfString(String(v ?? ''), { width: cols[i].w - 6 });
        alto = Math.max(alto, h);
      });
      vals.forEach((v, i) => {
        doc.font(negrita ? 'Helvetica-Bold' : 'Helvetica').fontSize(negrita ? 8 : 9.5).fillColor(negrita ? GRIS : (color?.[i] || '#111'))
          .text(String(v ?? ''), x + 3, y + 3, { width: cols[i].w - 6, align: cols[i].a || 'left' });
        x += cols[i].w;
      });
      doc.y = y + alto + 7;
      doc.moveTo(54, doc.y - 2).lineTo(54 + ancho, doc.y - 2).lineWidth(0.5).strokeColor(LINEA).stroke();
    };
    fila(cols.map(c => c.t.toUpperCase()), true);
    filas.forEach(f => fila(f.v || f, false, f.color));
    doc.x = 54;
  };
  const sinDatos = () => doc.fillColor(GRIS).fontSize(9.5).text('Sin datos en el periodo.', 54).fillColor('#111');

  const p = inf.panorama, c = inf.comparativo, d = c?.delta || {};
  const flecha = (v, menosEsMejor) => v == null || !c || !(c.anterior.comentarios > 0) ? '' : v === 0 ? '=' : `${v > 0 ? '▲' : '▼'} ${Math.abs(Math.round(v * 10) / 10)}`;
  const colorFlecha = (v, menosEsMejor) => v == null || v === 0 ? GRIS : ((v > 0) === !menosEsMejor ? VERDE : ROJO);

  titulo('1. Panorama');
  tabla([{ t: 'Indicador', w: ancho * 0.5 }, { t: 'Periodo', w: ancho * 0.28 }, { t: 'Cambio', w: ancho * 0.22, a: 'right' }], [
    { v: ['Comentarios analizados', fmt(p.totalComentarios), flecha(d.comentarios)], color: [null, null, colorFlecha(d.comentarios)] },
    { v: ['En contra', `${p.sentimiento.negativo}%`, flecha(d.negativo)], color: [null, null, colorFlecha(d.negativo, true)] },
    { v: ['A favor', `${p.sentimiento.positivo}%`, flecha(d.positivo)], color: [null, null, colorFlecha(d.positivo)] },
    { v: ['Nivel de enojo (1 a 5)', c?.actual?.enojo ?? '—', flecha(d.enojo)], color: [null, null, colorFlecha(d.enojo, true)] },
    { v: ['Denuncias', `${fmt(p.denuncias)} (${fmt(p.denunciasPendientes)} pendientes)`, flecha(d.denuncias)], color: [null, null, colorFlecha(d.denuncias, true)] },
    { v: ['Notas en medios', `${fmt(inf.medios.total.total)} (${fmt(inf.medios.total.contra)} en contra)`, ''] },
  ]);

  titulo('2. Lo que más duele');
  inf.dolores.length ? tabla([{ t: 'Queja', w: ancho * 0.8 }, { t: 'Comentarios', w: ancho * 0.2, a: 'right' }], inf.dolores.slice(0, 8).map(x => [x.dolor, fmt(x.n)])) : sinDatos();

  titulo('3. ¿A quién culpan?');
  inf.ciudadania.culpables.length ? tabla([{ t: 'Señalado', w: ancho * 0.8 }, { t: 'Comentarios', w: ancho * 0.2, a: 'right' }], inf.ciudadania.culpables.slice(0, 8).map(x => [x.senalado, fmt(x.n)])) : sinDatos();

  titulo('4. Zonas con más quejas');
  const zonas = inf.zonas.filter(z => z.negativos > 0);
  zonas.length ? tabla([{ t: 'Zona', w: ancho * 0.6 }, { t: 'Quejas', w: ancho * 0.2, a: 'right' }, { t: 'Comentarios', w: ancho * 0.2, a: 'right' }], zonas.map(z => [z.zona, fmt(z.negativos), fmt(z.total)])) : sinDatos();

  titulo('5. Proyectos (medido en comentarios)');
  tabla([{ t: 'Proyecto', w: ancho * 0.34 }, { t: 'Comentarios', w: ancho * 0.16, a: 'right' }, { t: 'A favor', w: ancho * 0.16, a: 'right' }, { t: 'En contra', w: ancho * 0.16, a: 'right' }, { t: 'Aceptación', w: ancho * 0.18, a: 'right' }],
    proyectos.map(x => [x.nombre, fmt(x.medido.comentarios), `${x.medido.pctPositivo}%`, `${x.medido.pctNegativo}%`, x.medido.suficiente ? `${x.medido.aceptacion}%` : (x.medido.comentarios ? 'pocos datos' : 'sin menciones')]));

  titulo('6. Credibilidad (calculada)');
  const v = (x) => x?.valor == null ? '—' : x.valor;
  tabla([{ t: 'Institución', w: ancho * 0.28 }, { t: 'Puntaje', w: ancho * 0.12, a: 'right' }, { t: 'Respuesta', w: ancho * 0.15, a: 'right' }, { t: 'Transparencia', w: ancho * 0.17, a: 'right' }, { t: 'Consistencia', w: ancho * 0.15, a: 'right' }, { t: 'Medios', w: ancho * 0.13, a: 'right' }],
    cred.map(e => [e.nombre, e.puntaje ?? 'pocos datos', e.institucion ? v(e.partes.respuesta) : 'no aplica', v(e.partes.transparencia), v(e.partes.consistencia), v(e.partes.medios)]));

  titulo('7. Medios');
  inf.medios.ranking.length ? tabla([{ t: 'Medio', w: ancho * 0.46 }, { t: 'Notas', w: ancho * 0.18, a: 'right' }, { t: 'A favor', w: ancho * 0.18, a: 'right' }, { t: 'En contra', w: ancho * 0.18, a: 'right' }],
    inf.medios.ranking.map(m => [m.medio, fmt(m.total), `${m.pctFavor + m.pctInformativo}%`, `${m.pctContra}%`])) : sinDatos();

  titulo('8. Cuentas hostiles');
  const a = inf.amenazas;
  doc.text(`${fmt(a.totalCuentas)} cuentas analizadas: ${fmt(a.hostiles)} hostiles (${fmt(a.altaHostilidad)} con hostilidad alta) y ${fmt(a.aliados)} aliadas. Señales de coordinación: ${fmt(a.paresSincronia)} por sincronía y ${fmt(a.paresLenguaje)} por texto calcado.`, 54, doc.y, { width: ancho });

  titulo('9. Alertas de crisis');
  inf.crisis.length ? tabla([{ t: 'Fecha', w: ancho * 0.2 }, { t: 'Severidad', w: ancho * 0.15 }, { t: 'Alerta', w: ancho * 0.65 }], inf.crisis.map(x => [fecha(x.creado_en), x.severidad, `${x.titulo}. ${x.explicacion || ''}`])) : sinDatos();

  titulo('10. Bitácora de hechos');
  inf.bitacora.length ? tabla([{ t: 'Fecha', w: ancho * 0.2 }, { t: 'Tipo', w: ancho * 0.18 }, { t: 'Hecho', w: ancho * 0.47 }, { t: 'Zona', w: ancho * 0.15 }], inf.bitacora.map(b => [fecha(b.fecha), b.tipo, b.titulo, b.zona || '—'])) : sinDatos();

  doc.moveDown(1.5).fontSize(8).fillColor(GRIS).text('Documento de uso exclusivamente institucional. Datos de opinión pública recopilados de redes sociales y medios; no incluye recomendaciones.', 54, doc.y, { width: ancho });
  doc.end();
  return fin;
}
