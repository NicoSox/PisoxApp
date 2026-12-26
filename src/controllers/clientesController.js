// src/controllers/clientesController.js
import bcrypt from 'bcryptjs'
import crypto from 'crypto'
import pool from '../utils/db.js'
import { comoUsuario } from './authController.js'
import { prepararTrabajo, esAdmin } from '../utils/garantia.js'
import { esFecha } from '../utils/agenda.js'
import { notificar } from '../services/pushService.js'
import { coordenada, zonaDelPunto } from '../utils/geo.js'
import { barriosSinServicio } from '../utils/coberturaCasas.js'

const TIPOS_LUGAR = ['casa', 'departamento', 'negocio', 'oficina', 'empresa', 'otro']
const tipoLugar = (t) => (TIPOS_LUGAR.includes(t) ? t : 'casa')

// ── Lugar principal ───────────────────────────────────────────────────────────
// El cliente puede tener un lugar principal por cada tipo (una casa principal,
// un negocio principal...). Si no eligió ninguno, el más viejo de ese tipo.
async function asegurarPrincipal(clienteId, tipo) {
  const [[ya]] = await pool.execute(
    `SELECT id FROM propiedades WHERE cliente_id = ? AND tipo = ? AND activo = 1 AND principal = 1 LIMIT 1`,
    [clienteId, tipo]
  )
  if (ya) return
  const [[primero]] = await pool.execute(
    `SELECT id FROM propiedades WHERE cliente_id = ? AND tipo = ? AND activo = 1 ORDER BY created_at ASC, id ASC LIMIT 1`,
    [clienteId, tipo]
  )
  if (primero) await pool.execute(`UPDATE propiedades SET principal = 1 WHERE id = ?`, [primero.id])
}

async function hacerPrincipal(prop) {
  await pool.execute(
    `UPDATE propiedades SET principal = 0 WHERE cliente_id = ? AND tipo = ? AND id <> ?`,
    [prop.cliente_id, prop.tipo, prop.id]
  )
  await pool.execute(`UPDATE propiedades SET principal = 1 WHERE id = ?`, [prop.id])
}

// ── Cobertura ─────────────────────────────────────────────────────────────────
// La zona del lugar tiene que ser una zona de trabajo activa (las mismas que
// administra el staff). La ciudad sale de la zona, así nunca quedan
// desparejas. Sin zona = fuera de cobertura (se guarda igual y se avisa).
async function resolverZona(zonaId, localidadId, zonaActual = null) {
  if (!zonaId) return { zona_id: null, localidad_id: localidadId ? Number(localidadId) : null }
  const [[z]] = await pool.execute(`SELECT id, activo, localidad_id FROM zonas WHERE id = ?`, [zonaId])
  if (!z) return { error: 'La zona elegida no existe' }
  // Una zona que se desactivó después no obliga a cambiarla al editar otra cosa
  if (!z.activo && Number(zonaId) !== Number(zonaActual)) {
    return { error: 'Esa zona ya no tiene cobertura. Elegí otra.' }
  }
  return { zona_id: z.id, localidad_id: z.localidad_id || (localidadId ? Number(localidadId) : null) }
}

// Con la casa ubicada en el mapa manda el mapa: la zona sale del punto. Si cae
// en un barrio donde no se llega o fuera de todo lo dibujado, no hay cobertura
// (salvo que haya elegido una zona que todavía no está dibujada).
async function zonaPorMapa(punto, zona) {
  if (!punto) return zona
  const r = await zonaDelPunto(punto)
  if (r.zona) return { zona_id: r.zona.id, localidad_id: r.zona.localidad_id }
  if (r.excluida) return { zona_id: null, localidad_id: zona.localidad_id }
  if (!r.hay_mapa || r.sin_dibujar.includes(zona.zona_id)) return zona
  return { zona_id: null, localidad_id: zona.localidad_id }
}

// El cliente eligió la zona a mano y en esa ciudad hay barrios donde no se va:
// sin la casa en el mapa no se puede saber, así que se la pide.
async function faltaUbicar(user, punto, zona) {
  if (punto || user.rol !== 'user' || !zona.zona_id) return null
  const no = await barriosSinServicio(zona.localidad_id)
  return no.length ? `En esa ciudad hay barrios a los que no llegamos (${no.slice(0, 4).join(', ')}${no.length > 4 ? ` y ${no.length - 4} más` : ''}). Marcá la casa en el mapa y te confirmamos al toque.` : null
}

async function lugarDelUsuario(req, id) {
  const [[prop]] = await pool.execute(
    `SELECT p.*, c.user_id FROM propiedades p JOIN clientes c ON c.id = p.cliente_id WHERE p.id = ?`, [id]
  )
  if (!prop) return { status: 404, error: 'Lugar no encontrado' }
  if (prop.user_id !== req.user.id && !['admin', 'superadmin'].includes(req.user.rol)) {
    return { status: 403, error: 'Sin permisos' }
  }
  return { prop }
}

// ── CLIENTES ──────────────────────────────────────────────────────────────────

// Administración puede hacer todo por el cliente (dic 2026): cargarlo sin
// cuenta, sus casas, turnos y trabajos. Cuando quiera usar la app, se le crea
// la cuenta y se le manda por WhatsApp con una clave que tiene que cambiar.
const SIN_CUENTA = '@sin-cuenta.pisox'
const limpiarTel = (t) => String(t || '').trim().slice(0, 30) || null
const emailValido = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)

const ocultarEmail = (c) => (c && String(c.email || '').endsWith(SIN_CUENTA) ? { ...c, email: null } : c)

async function clienteDe(userId) {
  const [[u]] = await pool.execute(
    `SELECT u.id, u.nombre, u.email, u.usuario, c.id AS cliente_id, c.telefono, c.sin_cuenta
     FROM users u LEFT JOIN clientes c ON c.user_id = u.id WHERE u.id = ? AND u.rol = 'user'`, [userId])
  if (u && !u.cliente_id) {
    const [r] = await pool.execute(`INSERT INTO clientes (user_id) VALUES (?)`, [u.id])
    u.cliente_id = r.insertId
  }
  return u || null
}

// POST /api/clientes { nombre, telefono, documento?, email? }
export async function crearCliente(req, res) {
  const nombre = String(req.body.nombre || '').trim().slice(0, 150)
  const telefono = limpiarTel(req.body.telefono), documento = String(req.body.documento || '').trim().slice(0, 30) || null
  const email = String(req.body.email || '').trim().toLowerCase()
  if (!nombre) return res.status(400).json({ error: 'El nombre es obligatorio' })
  if (email && !emailValido(email)) return res.status(400).json({ error: 'Ese mail no es válido' })
  if (telefono) {
    const [otros] = await pool.execute(`SELECT u.id, u.nombre, c.telefono FROM clientes c JOIN users u ON u.id = c.user_id WHERE c.telefono IS NOT NULL AND u.activo = 1`)
    const igual = otros.find(o => comoUsuario(o.telefono) === comoUsuario(telefono))
    if (igual && !req.body.repetir) return res.status(409).json({ error: `Ya hay un cliente con ese teléfono: ${igual.nombre}`, cliente_id: igual.id })
  }
  if (email) {
    const [[ya]] = await pool.execute(`SELECT nombre FROM users WHERE email = ?`, [email])
    if (ya) return res.status(409).json({ error: `Ese mail ya lo usa ${ya.nombre}` })
  }
  const [r] = await pool.execute(
    `INSERT INTO users (nombre, email, password_hash, rol, activo) VALUES (?, ?, ?, 'user', 1)`,
    [nombre, email || `${crypto.randomUUID()}${SIN_CUENTA}`, await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10)])
  await pool.execute(`INSERT INTO clientes (user_id, telefono, documento, sin_cuenta, profesional, rubro) VALUES (?, ?, ?, 1, ?, ?)`,
    [r.insertId, telefono, documento, req.body.profesional && req.user.rol === 'superadmin' ? 1 : 0, String(req.body.rubro || '').trim().slice(0, 80) || null])
  res.status(201).json({ id: r.insertId, ok: true })
}

// PUT /api/clientes/:id { nombre, telefono, documento }
export async function actualizarCliente(req, res) {
  const c = await clienteDe(req.params.id)
  if (!c) return res.status(404).json({ error: 'Cliente no encontrado' })
  const nombre = String(req.body.nombre ?? c.nombre).trim().slice(0, 150)
  if (!nombre) return res.status(400).json({ error: 'El nombre es obligatorio' })
  await pool.execute(`UPDATE users SET nombre = ? WHERE id = ?`, [nombre, c.id])
  await pool.execute(`UPDATE clientes SET telefono = ?, documento = ? WHERE id = ?`,
    [limpiarTel(req.body.telefono), String(req.body.documento || '').trim().slice(0, 30) || null, c.cliente_id])
  // Que sea profesional y sus condiciones hacen a la empresa: solo superadmin
  if (req.body.profesional !== undefined && req.user.rol === 'superadmin') {
    const num = (v, max) => (v === null || v === undefined || v === '' ? null : Math.min(Math.max(Number(String(v).replace(',', '.')) || 0, 0), max))
    await pool.execute(
      `UPDATE clientes SET profesional = ?, rubro = ?, descuento_mo = ?, adelanto = ?, anticipacion_min = ?, ver_precios = ? WHERE id = ?`,
      [req.body.profesional ? 1 : 0, String(req.body.rubro || '').trim().slice(0, 80) || null, num(req.body.descuento_mo, 100) || 0,
       num(req.body.adelanto, 100), num(req.body.anticipacion_min, 60), req.body.ver_precios === false ? 0 : 1, c.cliente_id])
  }
  res.json({ ok: true })
}

// PUT /api/clientes/:id/tecnico { tecnico_id | null, solo } — administración le
// asigna un técnico al cliente. solo = no va ningún otro, aunque esté ocupado.
export async function asignarTecnico(req, res) {
  const c = await clienteDe(req.params.id)
  if (!c) return res.status(404).json({ error: 'Cliente no encontrado' })
  const id = Number(req.body.tecnico_id) || null
  if (id) {
    const [[t]] = await pool.execute(`SELECT id FROM users WHERE id = ? AND activo = 1 AND rol IN ('tecnico', 'relevador')`, [id])
    if (!t) return res.status(400).json({ error: 'Elegí un técnico activo' })
  }
  await pool.execute(`UPDATE clientes SET tecnico_id = ?, tecnico_solo = ? WHERE id = ?`, [id, id && req.body.solo ? 1 : 0, c.cliente_id])
  res.json({ ok: true })
}

// GET /api/clientes/asignados — el técnico ve los clientes que le asignaron
export async function misAsignados(req, res) {
  const [cs] = await pool.execute(
    `SELECT u.id, u.nombre, c.id AS cliente_id, c.telefono, c.rubro FROM clientes c JOIN users u ON u.id = c.user_id WHERE c.tecnico_id = ? AND u.activo = 1 ORDER BY u.nombre`, [req.user.id])
  if (!cs.length) return res.json([])
  const [ps] = await pool.query(
    `SELECT p.id, p.cliente_id, p.nombre, p.direccion, p.lat, p.lng, (SELECT COUNT(*) FROM entidades e WHERE e.propiedad_id = p.id AND e.activo = 1) AS equipos
     FROM propiedades p WHERE p.cliente_id IN (?) AND p.activo = 1 ORDER BY p.principal DESC, p.id`, [cs.map(c => c.cliente_id)])
  res.json(cs.map(c => ({ ...c, casas: ps.filter(p => p.cliente_id === c.cliente_id) })))
}

// ── Clientes de un profesional ────────────────────────────────────────────────
// Rutas: /clientes/me/... (el profesional, lo suyo) y /clientes/:id/... (admin)
async function profesionalDe(req) {
  const userId = req.params.id || req.user.id
  if (req.params.id && !esAdmin(req.user)) return null
  const [[c]] = await pool.execute(
    `SELECT c.id AS cliente_id, c.profesional, c.rubro, c.ver_precios, u.nombre FROM clientes c JOIN users u ON u.id = c.user_id WHERE c.user_id = ?`, [userId])
  return c || null
}

export async function listFinales(req, res) {
  const c = await profesionalDe(req)
  if (!c) return res.json([])
  const [rows] = await pool.execute(
    `SELECT cf.id, cf.nombre, cf.telefono, cf.notas,
            (SELECT COUNT(*) FROM propiedades p WHERE p.cliente_final_id = cf.id AND p.activo = 1) AS casas,
            (SELECT COUNT(*) FROM trabajos_cliente t JOIN propiedades p ON p.id = t.propiedad_id WHERE p.cliente_final_id = cf.id AND t.estado = 'completado') AS trabajos
     FROM clientes_finales cf WHERE cf.profesional_id = ? AND cf.activo = 1 ORDER BY cf.nombre`, [c.cliente_id])
  res.json(rows)
}

export async function guardarFinal(req, res) {
  const c = await profesionalDe(req)
  if (!c || !c.profesional) return res.status(403).json({ error: 'Esto es para clientes profesionales' })
  const nombre = String(req.body.nombre || '').trim().slice(0, 150)
  if (!nombre) return res.status(400).json({ error: 'El nombre es obligatorio' })
  const datos = [nombre, limpiarTel(req.body.telefono), String(req.body.notas || '').trim().slice(0, 500) || null]
  if (req.params.finalId) {
    const [r] = await pool.execute(`UPDATE clientes_finales SET nombre = ?, telefono = ?, notas = ? WHERE id = ? AND profesional_id = ?`, [...datos, req.params.finalId, c.cliente_id])
    if (!r.affectedRows) return res.status(404).json({ error: 'No encontrado' })
    return res.json({ id: Number(req.params.finalId), ok: true })
  }
  const [r] = await pool.execute(`INSERT INTO clientes_finales (nombre, telefono, notas, profesional_id) VALUES (?, ?, ?, ?)`, [...datos, c.cliente_id])
  res.status(201).json({ id: r.insertId, ok: true })
}

// Todo lo que se hizo para un profesional, cliente por cliente y casa por casa
export async function informeProfesional(req, res) {
  const c = await profesionalDe(req)
  if (!c) return res.status(404).json({ error: 'Cliente no encontrado' })
  const { final_id, desde, hasta } = req.query
  let sql = `SELECT t.id, t.titulo, t.descripcion, t.estado, t.fecha_inicio, t.fecha_fin, t.garantia_meses, t.garantia_hasta, t.fotos_adicionales,
                    tt.nombre AS tipo_trabajo, h.nombre AS ambiente, u.nombre AS tecnico, pr.numero AS presupuesto, pr.total,
                    p.id AS propiedad_id, p.nombre AS lugar, p.direccion, cf.id AS final_id, cf.nombre AS final_nombre
             FROM trabajos_cliente t JOIN propiedades p ON p.id = t.propiedad_id
             LEFT JOIN clientes_finales cf ON cf.id = p.cliente_final_id LEFT JOIN tipos_trabajo tt ON tt.id = t.tipo_trabajo_id
             LEFT JOIN habitaciones h ON h.id = t.habitacion_id LEFT JOIN users u ON u.id = t.tecnico_id
             LEFT JOIN presupuestos pr ON pr.id = t.presupuesto_id AND pr.estado <> 'borrador'
             WHERE t.cliente_id = ? AND t.estado NOT IN ('cancelado', 'presupuestando')`
  const params = [c.cliente_id]
  if (Number(final_id)) { sql += ' AND p.cliente_final_id = ?'; params.push(Number(final_id)) }
  if (esFecha(desde)) { sql += ' AND COALESCE(t.fecha_fin, t.fecha_inicio, DATE(t.created_at)) >= ?'; params.push(desde) }
  if (esFecha(hasta)) { sql += ' AND COALESCE(t.fecha_fin, t.fecha_inicio, DATE(t.created_at)) <= ?'; params.push(hasta) }
  const [rows] = await pool.query(`${sql} ORDER BY COALESCE(t.fecha_fin, t.fecha_inicio, DATE(t.created_at)) DESC, t.id DESC`, params)
  const grupos = new Map()
  for (const r of rows) {
    prepararTrabajo(r)
    delete r.fotos_adicionales
    const g = r.final_id || 0
    if (!grupos.has(g)) grupos.set(g, { id: r.final_id, nombre: r.final_nombre || 'Sin asignar a un cliente', lugares: new Map(), hechos: 0, total: 0 })
    const f = grupos.get(g)
    if (!f.lugares.has(r.propiedad_id)) f.lugares.set(r.propiedad_id, { id: r.propiedad_id, nombre: r.lugar, direccion: r.direccion, trabajos: [] })
    f.lugares.get(r.propiedad_id).trabajos.push({ ...r, total: r.total == null ? null : Number(r.total) })
    if (r.estado === 'completado') { f.hechos++; f.total += Number(r.total) || 0 }
  }
  // Si superadmin lo apagó, el profesional no ve los importes en su informe
  const precios = esAdmin(req.user) || !!c.ver_precios
  if (!precios) for (const g of grupos.values()) { g.total = 0; for (const l of g.lugares.values()) l.trabajos.forEach(t => { t.total = null }) }
  const clientes = [...grupos.values()].map(g => ({ ...g, lugares: [...g.lugares.values()] })).sort((a, b) => (a.id ? 0 : 1) - (b.id ? 0 : 1) || a.nombre.localeCompare(b.nombre, 'es'))
  res.json({ profesional: c.nombre, rubro: c.rubro, precios, desde: esFecha(desde) ? desde : null, hasta: esFecha(hasta) ? hasta : null,
    hechos: clientes.reduce((s, g) => s + g.hechos, 0), total: clientes.reduce((s, g) => s + g.total, 0), clientes })
}

async function finalValido(finalId, clienteId) {
  if (!Number(finalId)) return null
  const [[f]] = await pool.execute(`SELECT id FROM clientes_finales WHERE id = ? AND profesional_id = ? AND activo = 1`, [finalId, clienteId])
  return f?.id || null
}

// Clave fácil de escribir y sin letras que se confundan (0/O, 1/l)
function claveTemporal() {
  const letras = 'abcdefghjkmnpqrstuvwxyz', n = '23456789'
  const x = (s, k) => Array.from({ length: k }, () => s[crypto.randomInt(s.length)]).join('')
  return `${x(letras, 1).toUpperCase()}${x(letras, 4)}-${x(n, 4)}`
}

// POST /api/clientes/:id/cuenta { email? } — crea la cuenta (o le da una clave
// nueva si ya la tiene) y devuelve el texto listo para mandar por WhatsApp.
export async function crearCuenta(req, res) {
  const c = await clienteDe(req.params.id)
  if (!c) return res.status(404).json({ error: 'Cliente no encontrado' })
  const email = String(req.body.email || '').trim().toLowerCase()
  if (email && !emailValido(email)) return res.status(400).json({ error: 'Ese mail no es válido' })
  let emailFinal = c.email, usuario = c.usuario
  if (email && email !== c.email) {
    const [[ya]] = await pool.execute(`SELECT nombre FROM users WHERE email = ? AND id <> ?`, [email, c.id])
    if (ya) return res.status(409).json({ error: `Ese mail ya lo usa ${ya.nombre}` })
    emailFinal = email
  }
  // Sin mail entra con su teléfono
  if (emailFinal.endsWith(SIN_CUENTA) && !usuario) {
    usuario = comoUsuario(c.telefono)
    if (!/^\d{8,13}$/.test(usuario)) return res.status(400).json({ error: 'Cargale un teléfono o un mail: es con lo que va a entrar a la app' })
    const [[ya]] = await pool.execute(`SELECT nombre FROM users WHERE usuario = ? AND id <> ?`, [usuario, c.id])
    if (ya) return res.status(409).json({ error: `Ese teléfono ya es el usuario de ${ya.nombre}. Cargale un mail.` })
  }
  const clave = claveTemporal()
  await pool.execute(`UPDATE users SET email = ?, usuario = ?, password_hash = ?, debe_cambiar_clave = 1, activo = 1 WHERE id = ?`,
    [emailFinal, usuario || null, await bcrypt.hash(clave, 10), c.id])
  await pool.execute(`UPDATE clientes SET sin_cuenta = 0 WHERE id = ?`, [c.cliente_id])

  const [cfg] = await pool.query(`SELECT clave, valor FROM configuracion WHERE clave IN ('whatsapp_cuenta', 'enlace_app_cliente')`)
  const conf = Object.fromEntries(cfg.map(x => [x.clave, x.valor]))
  const entraCon = emailFinal.endsWith(SIN_CUENTA) ? usuario : emailFinal
  const datos = { nombre: c.nombre.split(' ')[0], usuario: entraCon, clave, enlace: conf.enlace_app_cliente || '' }
  const mensaje = String(conf.whatsapp_cuenta || 'Usuario: {usuario}\nContraseña: {clave}\n{enlace}').replace(/\{(nombre|usuario|clave|enlace)\}/g, (_, k) => datos[k])
  res.set('Cache-Control', 'no-store').json({ ok: true, usuario: entraCon, clave, mensaje, telefono: c.telefono })
}

export async function listClientes(req, res) {
  const [rows] = await pool.execute(
    `SELECT u.id, u.nombre, u.email, u.activo, u.created_at,
            u.usuario, u.last_login_at, c.id as cliente_id, c.telefono, c.documento, COALESCE(c.sin_cuenta, 0) AS sin_cuenta, COALESCE(c.profesional, 0) AS profesional, c.rubro,
            (SELECT t.nombre FROM users t WHERE t.id = c.tecnico_id) AS tecnico_nombre, c.tecnico_id, COALESCE(c.tecnico_solo, 0) AS tecnico_solo,
            (SELECT COUNT(*) FROM propiedades p WHERE p.cliente_id = c.id AND p.activo = 1) AS casas
     FROM users u
     LEFT JOIN clientes c ON c.user_id = u.id
     WHERE u.rol = 'user'
     ORDER BY u.nombre ASC`
  )
  res.json(rows.map(ocultarEmail))
}

export async function getCliente(req, res) {
  const [[cliente]] = await pool.execute(
    `SELECT u.id, u.nombre, u.email, u.activo, u.created_at, u.usuario, u.last_login_at,
            c.id as cliente_id, c.telefono, c.documento, COALESCE(c.sin_cuenta, 0) AS sin_cuenta, COALESCE(c.profesional, 0) AS profesional, c.rubro,
            (SELECT t.nombre FROM users t WHERE t.id = c.tecnico_id) AS tecnico_nombre, c.tecnico_id, COALESCE(c.tecnico_solo, 0) AS tecnico_solo,
            c.descuento_mo, c.adelanto, c.anticipacion_min, COALESCE(c.ver_precios, 1) AS ver_precios
     FROM users u
     LEFT JOIN clientes c ON c.user_id = u.id
     WHERE u.id = ? AND u.rol = 'user'`,
    [req.params.id]
  )
  if (!cliente) return res.status(404).json({ error: 'Cliente no encontrado' })

  const [propiedades] = await pool.execute(
    `SELECT p.*, z.nombre as zona, l.nombre as localidad, pr.nombre as provincia,
            (SELECT cf.nombre FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) AS cliente_final
     FROM propiedades p
     LEFT JOIN zonas z ON z.id = p.zona_id
     LEFT JOIN localidades l ON l.id = p.localidad_id
     LEFT JOIN provincias pr ON pr.id = l.provincia_id
     WHERE p.cliente_id = ? AND p.activo = 1 ORDER BY p.principal DESC, p.id`,
    [cliente.cliente_id ?? 0]
  )

  res.json({ ...ocultarEmail(cliente), propiedades })
}

// El cliente ve su propio perfil
export async function getMiPerfil(req, res) {
  const [[row]] = await pool.execute(
    `SELECT u.id, u.nombre, u.email, u.created_at,
            c.id as cliente_id, c.telefono, c.documento, COALESCE(c.profesional, 0) AS profesional, c.rubro
     FROM users u
     LEFT JOIN clientes c ON c.user_id = u.id
     WHERE u.id = ?`,
    [req.user.id]
  )
  if (!row) return res.status(404).json({ error: 'Perfil no encontrado' })
  res.json(row)
}

export async function updateMiPerfil(req, res) {
  const { telefono, documento } = req.body
  const userId = req.user.id

  // Asegurarse que existe registro en clientes
  await pool.execute(
    `INSERT INTO clientes (user_id, telefono, documento)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE telefono = VALUES(telefono), documento = VALUES(documento)`,
    [userId, telefono || null, documento || null]
  )
  res.json({ ok: true })
}

// Registrar push token del cliente
export async function updatePushToken(req, res) {
  const token = /^Expo(nent)?PushToken\[.+\]$/.test(String(req.body.expo_push_token || '')) ? String(req.body.expo_push_token) : null
  // Un teléfono es de una sola persona: si otro entró antes acá, no recibe más
  if (token) await pool.execute(`UPDATE users SET expo_push_token = NULL WHERE expo_push_token = ? AND id <> ?`, [token, req.user.id])
  await pool.execute(`UPDATE users SET expo_push_token = ?, push_activo = 1, push_canales = ? WHERE id = ?`, [token, req.body.canales ? 1 : 0, req.user.id])
  res.json({ ok: true })
}

// ── PROPIEDADES ───────────────────────────────────────────────────────────────

export async function getMisPropiedades(req, res) {
  const [[cli]] = await pool.execute(
    `SELECT id FROM clientes WHERE user_id = ?`, [req.user.id]
  )
  if (!cli) return res.json([])

  const [rows] = await pool.execute(
    `SELECT p.*, z.nombre as zona, l.nombre as localidad, pr.nombre as provincia,
            (SELECT cf.nombre FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) AS cliente_final
     FROM propiedades p
     LEFT JOIN zonas z ON z.id = p.zona_id
     LEFT JOIN localidades l ON l.id = p.localidad_id
     LEFT JOIN provincias pr ON pr.id = l.provincia_id
     WHERE p.cliente_id = ? AND p.activo = 1
     ORDER BY p.principal DESC, p.created_at ASC`,
    [cli.id]
  )
  res.json(rows)
}

export async function createPropiedad(req, res) {
  const { tipo, nombre, direccion, referencia, zona_id, localidad_id, principal } = req.body
  if (!nombre?.trim() || !direccion?.trim()) {
    return res.status(400).json({ error: 'Nombre y dirección son requeridos' })
  }
  let zona = await resolverZona(zona_id, localidad_id)
  if (zona.error) return res.status(400).json({ error: zona.error })
  const punto = coordenada(req.body.lat, req.body.lng)
  zona = await zonaPorMapa(punto, zona)
  const falta = await faltaUbicar(req.user, punto, zona)
  if (falta) return res.status(400).json({ error: falta, ubicar: true })

  // Administración carga la casa a nombre del cliente (/clientes/:id/propiedades)
  let dueno = req.user.id
  if (req.params.id) {
    const c = await clienteDe(req.params.id)
    if (!c) return res.status(404).json({ error: 'Cliente no encontrado' })
    dueno = c.id
  }

  // Obtener o crear cliente
  let [[cli]] = await pool.execute(
    `SELECT id FROM clientes WHERE user_id = ?`, [dueno]
  )
  if (!cli) {
    const [r] = await pool.execute(
      `INSERT INTO clientes (user_id) VALUES (?)`, [dueno]
    )
    cli = { id: r.insertId }
  }

  const tipoFinal = tipoLugar(tipo)
  const [r] = await pool.execute(
    `INSERT INTO propiedades (cliente_id, tipo, nombre, direccion, referencia, zona_id, localidad_id, lat, lng)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [cli.id, tipoFinal, nombre.trim(), direccion.trim(), referencia || null, zona.zona_id, zona.localidad_id, punto?.lat ?? null, punto?.lng ?? null]
  )
  const finalId = await finalValido(req.body.cliente_final_id, cli.id)
  if (finalId) await pool.execute(`UPDATE propiedades SET cliente_final_id = ? WHERE id = ?`, [finalId, r.insertId])
  if (principal) await hacerPrincipal({ id: r.insertId, cliente_id: cli.id, tipo: tipoFinal })
  else await asegurarPrincipal(cli.id, tipoFinal)

  const [[nuevo]] = await pool.execute(`SELECT principal FROM propiedades WHERE id = ?`, [r.insertId])
  res.status(201).json({ id: r.insertId, ok: true, principal: !!nuevo?.principal, con_cobertura: !!zona.zona_id })
}

export async function updatePropiedad(req, res) {
  const { tipo, nombre, direccion, referencia, zona_id, localidad_id, foto_portada_url } = req.body
  const acc = await lugarDelUsuario(req, req.params.id)
  if (acc.error) return res.status(acc.status).json({ error: acc.error })
  const actual = acc.prop

  // Lo que no viene se deja como estaba (antes se pisaba con NULL)
  const valor = (nuevo, viejo) => (nuevo === undefined ? viejo : nuevo)
  let zona = await resolverZona(valor(zona_id, actual.zona_id), valor(localidad_id, actual.localidad_id), actual.zona_id)
  if (zona.error) return res.status(400).json({ error: zona.error })
  // lat/lng: si no vienen quedan como estaban; null las borra
  const punto = req.body.lat === undefined ? coordenada(actual.lat, actual.lng) : coordenada(req.body.lat, req.body.lng)
  if (req.body.lat !== undefined) zona = await zonaPorMapa(punto, zona)
  const falta = Number(zona.zona_id) !== Number(actual.zona_id) ? await faltaUbicar(req.user, punto, zona) : null
  if (falta) return res.status(400).json({ error: falta, ubicar: true })

  const tipoFinal = tipo ? tipoLugar(tipo) : actual.tipo
  const cambiaTipo = tipoFinal !== actual.tipo
  await pool.execute(
    `UPDATE propiedades SET tipo=?, nombre=?, direccion=?, referencia=?,
     zona_id=?, localidad_id=?, lat=?, lng=?, foto_portada_url=?, principal=? WHERE id=?`,
    [
      tipoFinal,
      String(valor(nombre, actual.nombre) || actual.nombre).trim(),
      String(valor(direccion, actual.direccion) || actual.direccion).trim(),
      valor(referencia, actual.referencia) || null,
      zona.zona_id,
      zona.localidad_id,
      punto?.lat ?? null, punto?.lng ?? null,
      valor(foto_portada_url, actual.foto_portada_url) || null,
      cambiaTipo ? 0 : actual.principal,
      req.params.id,
    ]
  )
  if (req.body.cliente_final_id !== undefined) {
    await pool.execute(`UPDATE propiedades SET cliente_final_id = ? WHERE id = ?`, [await finalValido(req.body.cliente_final_id, actual.cliente_id), req.params.id])
  }
  if (cambiaTipo) {
    await asegurarPrincipal(actual.cliente_id, actual.tipo)
    await asegurarPrincipal(actual.cliente_id, tipoFinal)
  }
  res.json({ ok: true, con_cobertura: !!zona.zona_id })
}

// PUT /api/clientes/me/propiedades/:id/principal — pasa a ser el principal de su tipo
export async function marcarPrincipal(req, res) {
  const acc = await lugarDelUsuario(req, req.params.id)
  if (acc.error) return res.status(acc.status).json({ error: acc.error })
  if (!acc.prop.activo) return res.status(400).json({ error: 'Ese lugar fue quitado' })
  await hacerPrincipal(acc.prop)
  res.json({ ok: true })
}

export async function deletePropiedad(req, res) {
  // Soft delete. Si era el principal de su tipo, pasa a serlo el siguiente.
  const acc = await lugarDelUsuario(req, req.params.id)
  if (acc.error) return res.status(acc.status).json({ error: acc.error })
  await pool.execute(`UPDATE propiedades SET activo = 0, principal = 0 WHERE id = ?`, [req.params.id])
  await asegurarPrincipal(acc.prop.cliente_id, acc.prop.tipo)
  res.json({ ok: true })
}

export async function getPropiedad(req, res) {
  const [[prop]] = await pool.execute(
    `SELECT p.*, z.nombre as zona, l.nombre as localidad, pr.nombre as provincia,
            c.user_id
     FROM propiedades p
     LEFT JOIN zonas z ON z.id = p.zona_id
     LEFT JOIN localidades l ON l.id = p.localidad_id
     LEFT JOIN provincias pr ON pr.id = l.provincia_id
     JOIN clientes c ON c.id = p.cliente_id
     WHERE p.id = ?`,
    [req.params.id]
  )
  if (!prop) return res.status(404).json({ error: 'Propiedad no encontrada' })

  // Verificar acceso: el cliente solo ve sus propias propiedades
  if (req.user.rol === 'user' && prop.user_id !== req.user.id) {
    return res.status(403).json({ error: 'Sin permisos' })
  }

  res.json(prop)
}
