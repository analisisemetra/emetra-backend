// ─── Páginas públicas: salud del servidor y política de privacidad (la exige Meta) ───
export const POLITICA_HTML = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Política de privacidad — EMETRA Analítica</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.6;color:#1b2430}h1{font-size:26px}h2{font-size:18px;margin-top:28px}small{color:#5b6573}</style></head><body>
<h1>Política de privacidad — EMETRA Analítica</h1>
<small>Versión de noviembre de 2026 · Este texto debe ser revisado por el área jurídica de EMETRA antes de su publicación definitiva.</small>
<h2>1. Quién es responsable</h2>
<p>EMETRA (Entidad Metropolitana Reguladora de Transporte y Tránsito), Municipalidad de Guatemala, es responsable del tratamiento de la información descrita aquí.</p>
<h2>2. Qué información se recoge</h2>
<p>Únicamente información <b>pública</b>: comentarios escritos en las publicaciones de las páginas y cuentas oficiales que administra EMETRA (incluida la Policía Municipal de Tránsito) en redes sociales, el nombre o usuario público de quien comenta, la fecha y el enlace del comentario, y noticias publicadas por medios de comunicación.</p>
<h2>3. Para qué se usa</h2>
<p>Exclusivamente para fines institucionales: analizar la opinión ciudadana sobre el servicio de tránsito, identificar zonas y problemas reportados, atender denuncias y mejorar el servicio. También se buscan patrones de campañas coordinadas o automatizadas (muchas cuentas que publican lo mismo al mismo tiempo), para no confundirlas con la opinión ciudadana. La información no se usa con fines comerciales, políticos ni publicitarios.</p>
<h2>4. Con quién se comparte</h2>
<p>No se vende ni se comparte con terceros. Solo accede personal autorizado de EMETRA, que acepta un acuerdo de confidencialidad, y cada acceso queda registrado. Para el análisis automático se usan servicios de procesamiento de texto que no conservan la información para fines propios.</p>
<h2>5. Cuánto tiempo se conserva</h2>
<p>Los comentarios se conservan mientras sean útiles para el análisis histórico del servicio. Al cumplir 3 años se anonimizan: se borra el nombre, el usuario y todo dato que identifique a quien los escribió.</p>
<h2>6. Cómo pedir que se elimine tu información</h2>
<p>Cualquier persona puede solicitar que se eliminen sus comentarios de este sistema escribiendo a <b>[CORREO OFICIAL DE EMETRA]</b> con el enlace o texto del comentario. La solicitud se atenderá en un plazo máximo de 30 días: se borran sus comentarios y ya no se vuelven a recoger. Eliminar un comentario de este sistema no lo borra de la red social donde se publicó.</p>
<h2>7. Contacto</h2>
<p>[DIRECCIÓN Y CORREO OFICIAL DE EMETRA]</p>
</body></html>`;

export default function (app) {
  app.get('/api/health', (req, res) => res.json({ ok: true, servicio: 'EMETRA Analítica', hora: new Date() }));
  app.get('/privacidad', (req, res) => res.type('html').send(POLITICA_HTML));
  // Meta pide una ruta para solicitudes de eliminación de datos; se explica cómo pedirlo
  app.get('/eliminar-datos', (req, res) => res.type('html').send(POLITICA_HTML));
}
