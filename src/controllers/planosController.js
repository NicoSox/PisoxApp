// src/controllers/planosController.js
// Planos de un lugar (sobre todo el eléctrico). Los sube el equipo de Pisox:
// cuando se hace una instalación eléctrica se entrega el plano de lo hecho, o
// cuando el cliente encarga el plano como servicio aparte.
import pool from '../utils/db.js'
import { borrarArchivo as borrar } from '../utils/archivos.js'
import { propiedadAccesible, esStaff, esAdmin } from '../utils/garantia.js'
import { notificar, notificarAdmins } from '../services/pushService.js'
import { firmarDocumento, firmaDeDocumento } from '../utils/firmas.js'

const API_URL    = process.env.API_URL || ''
const UPLOAD_DIR = process.env.UPLOAD_DIR || 'uploads'

// Dibujo hecho en la app: se guarda como datos (no como imagen) para poder
// seguir editándolo. Se controla que sea un objeto y que no sea enorme.
function leerDibujo(v) {
  let d = v
  if (typeof v === 'string') { try { d = JSON.parse(v) } catch { return null } }
  if (!d || typeof d !== 'object' || !Array.isArray(d.elementos) || d.elementos.length > 3000) return null
  const txt = JSON.stringify(d)
  return txt.length <= 800000 ? txt : null
}

const avisarCliente = (prop, id) => notificar(
  prop.user_id, 'Nuevo plano disponible', `Ya podés ver el plano de "${prop.nombre}" en la app.`, 'plano', id).catch(() => {})

// La firma y el sello son de quien hizo el plano (los tiene cargados en su cuenta)
const firmar = (id, user) => firmarDocumento('plano', id, user.id).catch(e => console.error('[firma]', e.message))

// GET /api/planos/:id — con el dibujo
export async function getPlano(req, res) {
  const [[p]] = await pool.execute(`SELECT * FROM planos WHERE id = ? AND activo = 1`, [req.params.id])
  const prop = p && await propiedadAccesible(pool, p.propiedad_id, req.user)
  if (!prop || (!esStaff(req.user) && !p.visible_cliente)) return res.status(404).json({ error: 'Plano no encontrado' })
  p.datos = p.datos ? JSON.parse(p.datos) : null
  p.propiedad_nombre = prop.nombre; p.direccion = prop.direccion
  p.firma = await firmaDeDocumento('plano', p.id, p.subido_por)
  res.json(p)
}

// POST /api/planos/dibujo { propiedad_id|trabajo_id, titulo, tipo, datos, publicar? }
// Lo puede dibujar cualquiera del equipo; al cliente se lo da administración.
export async function crearDibujo(req, res) {
  const datos = leerDibujo(req.body.datos)
  if (!datos) return res.status(400).json({ error: 'El dibujo está vacío o es demasiado grande' })
  let propiedadId = Number(req.body.propiedad_id) || null
  const trabajoId = Number(req.body.trabajo_id) || null
  if (!propiedadId && trabajoId) {
    const [[tc]] = await pool.execute(`SELECT propiedad_id FROM trabajos_cliente WHERE id = ?`, [trabajoId])
    propiedadId = tc?.propiedad_id || null
  }
  const prop = await propiedadAccesible(pool, propiedadId, req.user)
  if (!prop) return res.status(404).json({ error: 'Lugar no encontrado' })
  const visible = esAdmin(req.user) && req.body.publicar ? 1 : 0
  const titulo = String(req.body.titulo || 'Plano').trim().slice(0, 150) || 'Plano'
  const [r] = await pool.execute(
    `INSERT INTO planos (propiedad_id, trabajo_id, tipo, titulo, archivo_url, es_pdf, datos, visible_cliente, subido_por) VALUES (?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
    [prop.id, trabajoId, req.body.tipo === 'electrico' ? 'electrico' : 'casa', titulo, datos, visible, req.user.id])
  await firmar(r.insertId, req.user)
  if (visible) await avisarCliente(prop, r.insertId)
  else if (!esAdmin(req.user)) await notificarAdmins('Plano para revisar', `${req.user.nombre} dibujó "${titulo}" de ${prop.nombre}. Revisalo y dáselo al cliente.`, 'plano', r.insertId)
  res.status(201).json({ id: r.insertId, visible_cliente: visible, ok: true })
}

// PUT /api/planos/:id { titulo?, tipo?, datos?, publicar? }
export async function actualizarPlano(req, res) {
  const [[p]] = await pool.execute(`SELECT * FROM planos WHERE id = ? AND activo = 1`, [req.params.id])
  if (!p) return res.status(404).json({ error: 'Plano no encontrado' })
  if (!esAdmin(req.user) && (p.subido_por !== req.user.id || p.visible_cliente)) {
    return res.status(403).json({ error: 'Ese plano ya lo tiene el cliente: lo cambia administración' })
  }
  const datos = req.body.datos === undefined ? p.datos : leerDibujo(req.body.datos)
  if (req.body.datos !== undefined && !datos) return res.status(400).json({ error: 'El dibujo está vacío o es demasiado grande' })
  const visible = esAdmin(req.user) && req.body.publicar !== undefined ? (req.body.publicar ? 1 : 0) : p.visible_cliente
  await pool.execute(`UPDATE planos SET titulo = ?, tipo = ?, datos = ?, visible_cliente = ? WHERE id = ?`,
    [String(req.body.titulo || p.titulo).trim().slice(0, 150), ['electrico', 'casa'].includes(req.body.tipo) ? req.body.tipo : p.tipo, datos, visible, p.id])
  // Si lo cambió otra persona, lo firma esa persona
  if (req.body.datos !== undefined && datos !== p.datos) await firmar(p.id, req.user)
  if (visible && !p.visible_cliente) {
    const prop = await propiedadAccesible(pool, p.propiedad_id, req.user)
    if (prop) await avisarCliente(prop, p.id)
  }
  res.json({ ok: true, visible_cliente: visible })
}

// GET /api/planos?propiedad_id=X
export async function listPlanos(req, res) {
  const prop = await propiedadAccesible(pool, req.query.propiedad_id, req.user)
  if (!prop) return res.status(404).json({ error: 'Lugar no encontrado' })
  const [rows] = await pool.execute(
    `SELECT pl.id, pl.propiedad_id, pl.habitacion_id, pl.trabajo_id, pl.tipo, pl.titulo, pl.archivo_url, pl.es_pdf, pl.notas,
            pl.visible_cliente, pl.subido_por, pl.created_at, pl.datos IS NOT NULL AS dibujado,
            h.nombre AS habitacion_nombre, tc.titulo AS trabajo_titulo, u.nombre AS subido_por_nombre
     FROM planos pl
     LEFT JOIN habitaciones h ON h.id = pl.habitacion_id
     LEFT JOIN trabajos_cliente tc ON tc.id = pl.trabajo_id
     LEFT JOIN users u ON u.id = pl.subido_por
     WHERE pl.propiedad_id = ? AND pl.activo = 1 ${esStaff(req.user) ? '' : 'AND pl.visible_cliente = 1'}
     ORDER BY pl.created_at DESC`,
    [prop.id]
  )
  res.json(rows)
}

// POST /api/planos (multipart: archivo + propiedad_id, titulo, tipo?, habitacion_id?, trabajo_id?, notas?)
export async function createPlano(req, res) {
  if (!esStaff(req.user)) return res.status(403).json({ error: 'Solo el equipo de Pisox sube planos' })
  if (!req.file) return res.status(400).json({ error: 'No se recibió el archivo del plano' })

  const borrarArchivo = () => borrar(req.file.filename).catch(() => {})
  const { propiedad_id, titulo, tipo, habitacion_id, trabajo_id, notas } = req.body
  let propiedadId = Number(propiedad_id) || null

  // Si viene desde un trabajo, el lugar sale del trabajo
  if (!propiedadId && trabajo_id) {
    const [[tc]] = await pool.execute(`SELECT propiedad_id FROM trabajos_cliente WHERE id = ?`, [trabajo_id])
    propiedadId = tc?.propiedad_id || null
  }
  const prop = await propiedadAccesible(pool, propiedadId, req.user)
  if (!prop) { await borrarArchivo(); return res.status(404).json({ error: 'Lugar no encontrado' }) }

  const esPdf = req.file.mimetype === 'application/pdf' ? 1 : 0
  const url = `${API_URL}/${UPLOAD_DIR}/${req.file.filename}`
  const [r] = await pool.execute(
    `INSERT INTO planos (propiedad_id, habitacion_id, trabajo_id, tipo, titulo, archivo_url, es_pdf, notas, subido_por, visible_cliente)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      prop.id, Number(habitacion_id) || null, Number(trabajo_id) || null,
      String(tipo || 'electrico').slice(0, 30),
      String(titulo || 'Plano eléctrico').trim().slice(0, 150),
      url, esPdf, notas ? String(notas) : null, req.user.id, esAdmin(req.user) ? 1 : 0,
    ]
  )

  await firmar(r.insertId, req.user)
  if (esAdmin(req.user)) await avisarCliente(prop, r.insertId)
  else await notificarAdmins('Plano para revisar', `${req.user.nombre} subió un plano de ${prop.nombre}. Revisalo y dáselo al cliente.`, 'plano', r.insertId)

  res.status(201).json({ id: r.insertId, url, visible_cliente: esAdmin(req.user) ? 1 : 0, ok: true })
}

// DELETE /api/planos/:id — se oculta (admin)
export async function deletePlano(req, res) {
  if (!esAdmin(req.user)) return res.status(403).json({ error: 'Sin permisos' })
  await pool.execute(`UPDATE planos SET activo = 0 WHERE id = ?`, [req.params.id])
  res.json({ ok: true })
}
