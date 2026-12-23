// src/routes/legal.js — páginas públicas: presentación y política de privacidad.
// Las piden Google (para conectar Drive) y Play Store (por la ubicación).
import { Router } from 'express'

const pagina = (titulo, cuerpo) => `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${titulo} · Soluciones Pisox</title>
<style>body{font-family:system-ui,Arial,sans-serif;max-width:720px;margin:0 auto;padding:32px 20px;color:#22223a;line-height:1.6}h1{color:#00008b;border-bottom:3px solid #00008b;padding-bottom:10px}h2{font-size:18px;margin-top:26px;color:#00008b}a{color:#00008b}footer{margin-top:36px;color:#66667d;font-size:14px;border-top:1px solid #ddd;padding-top:12px}</style></head>
<body><h1>${titulo}</h1>${cuerpo}<footer>Soluciones Pisox · Juan Bautista Alberdi 1489, Tucumán · (381) 4760701 · <a href="/empresa">Inicio</a> · <a href="/privacidad">Privacidad</a></footer></body></html>`

const r = Router()
r.get('/empresa', (_req, res) => res.send(pagina('Soluciones Pisox', `
<p>Servicio técnico y mantenimiento de casas, comercios y empresas en Tucumán.</p>
<p>Con nuestras aplicaciones los clientes piden turnos, ven y aprueban presupuestos, siguen sus trabajos y consultan garantías y planos de su casa. Nuestro equipo las usa para organizar visitas y dejar registrado cada trabajo.</p>
<p>La aplicación guarda las fotos y los planos de los trabajos en la cuenta de Google Drive de la empresa. Solo accede a los archivos que ella misma crea.</p>
<p><a href="/privacidad">Política de privacidad</a></p>`)))

r.get('/privacidad', (_req, res) => res.send(pagina('Política de privacidad', `
<h2>Qué datos guardamos</h2>
<ul><li><b>De los clientes:</b> nombre, correo, teléfono, DNI o CUIT si lo dan, direcciones, ubicación de la casa en el mapa si la marcan, turnos, presupuestos, trabajos, fotos, planos y mensajes.</li>
<li><b>Del equipo:</b> datos de la cuenta, asistencias, trabajos asignados y ubicación.</li></ul>
<h2>Para qué los usamos</h2><p>Para dar turnos, hacer los trabajos, armar presupuestos, respetar las garantías y comunicarnos. No vendemos datos ni mostramos publicidad.</p>
<h2>Ubicación</h2><p>La app de clientes usa la ubicación solo cuando la persona toca el botón para marcar dónde queda su casa. La app del equipo la usa en horario de trabajo mientras está abierta, y también en segundo plano solo durante el viaje a un domicilio: desde que el técnico toca "Estoy yendo" hasta que llega, con un aviso visible en su teléfono. Sirve para confirmar la llegada y avisar demoras. Se guarda la última posición y la de cada llegada o salida marcada.</p>
<h2>Google Drive</h2><p>Las fotos y los planos se guardan en la cuenta de Google Drive de Soluciones Pisox. La aplicación solo puede ver, crear y borrar los archivos que ella misma crea, y no usa esos datos para otra cosa. No accede al Drive de los clientes.</p>
<h2>Con quién se comparten</h2><p>Con el técnico asignado, lo necesario para hacer el trabajo. Usamos proveedores para funcionar: el alojamiento del servidor, Google Drive para archivos, OpenStreetMap para mapas y búsqueda de direcciones, y Expo para notificaciones.</p>
<h2>Seguridad</h2><p>Los datos viajan cifrados y las contraseñas se guardan de forma que nadie puede leerlas.</p>
<h2>Tus derechos</h2><p>Podés pedir ver, corregir o borrar tus datos y tu cuenta llamando al (381) 4760701. Podemos conservar lo que haga falta para garantías u obligaciones legales. La autoridad de control en Argentina es la Agencia de Acceso a la Información Pública.</p>`)))
export default r
