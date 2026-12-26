import bcrypt from 'bcryptjs'
import pool from '../utils/db.js'
import { cortarSueldo } from '../utils/sueldos.js'
import { especialidadesDe, guardarEspecialidades } from '../utils/especialidades.js'

const PASSWORD_REGEX = /^(?=.*[A-Za-z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/
const ALLOWED_ROLES = ['tecnico', 'relevador', 'admin', 'user', 'superadmin']

function normalizeText(value) {
  return String(value || '').trim()
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase()
}

function validatePassword(password) {
  if (!password || !password.trim()) return 'La contraseña es obligatoria'
  if (!PASSWORD_REGEX.test(password)) {
    return 'La contraseña debe tener al menos 8 caracteres, una letra, un número y un caracter especial'
  }
  return null
}

// Teléfono opcional: solo números, espacios, + ( ) -
function leerTelefono(v) {
  const t = normalizeText(v)
  if (t && (!/^[\d\s()+-]{6,30}$/.test(t) || t.replace(/\D/g, '').length < 6)) throw Object.assign(new Error('El teléfono no parece válido'), { status: 400 })
  return t || null
}
const MAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

function normalizeRole(role) {
  const cleanRole = normalizeText(role).toLowerCase()
  return ALLOWED_ROLES.includes(cleanRole) ? cleanRole : null
}

// ¿Quedaría el sistema sin ningún admin general activo?
async function esUltimoSuperadmin(id) {
  const [[row]] = await pool.execute(
    `SELECT COUNT(*) AS cantidad FROM users WHERE rol = 'superadmin' AND activo = 1 AND id <> ?`, [id]
  )
  return Number(row.cantidad) === 0
}

function mapUser(row) {
  return {
    id: row.id,
    nombre: row.nombre,
    email: String(row.email || '').endsWith('@sin-cuenta.pisox') ? '' : row.email,
    telefono: row.telefono || null,
    rol: row.rol,
    activo: row.activo,
    ml_habilitado: !!row.ml_habilitado,
    recibe_clientes: row.recibe_clientes === undefined ? true : !!row.recibe_clientes,
    hace_relevamientos: row.hace_relevamientos === undefined ? true : !!row.hace_relevamientos,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_login_at: row.last_login_at,
  }
}

export async function listUsers(req, res) {
  const [rows] = await pool.execute(
    `SELECT id, nombre, email, telefono, rol, activo, ml_habilitado, recibe_clientes, hace_relevamientos, created_at, updated_at, last_login_at
     FROM users
     ORDER BY created_at DESC`
  )
  const [zonas] = await pool.query(`SELECT u.id, z.nombre AS zona_base, (SELECT COUNT(*) FROM tecnico_zonas tz WHERE tz.tecnico_id = u.id) AS zonas FROM users u LEFT JOIN zonas z ON z.id = u.zona_base_id WHERE u.rol IN ('tecnico', 'relevador')`)
  const deZona = new Map(zonas.map(z => [z.id, { zona_base: z.zona_base, zonas: Number(z.zonas) }]))

  const esp = await especialidadesDe(rows.filter(r => ['tecnico', 'relevador'].includes(r.rol)).map(r => r.id))
  res.json(rows.map(r => ({ ...mapUser(r), especialidades: esp[r.id] || [], ...(deZona.get(r.id) || {}) })))
}

export async function createUser(req, res) {
  const nombre = normalizeText(req.body.nombre)
  const email = normalizeEmail(req.body.email)
  const password = String(req.body.password || '')
  const rol = normalizeRole(req.body.rol) || 'user'
  const activo = req.body.activo === undefined ? 1 : (req.body.activo ? 1 : 0)

  if (!nombre) return res.status(400).json({ error: 'El nombre es obligatorio' })
  if (!email) return res.status(400).json({ error: 'El email es obligatorio' })
  if (!MAIL.test(email)) return res.status(400).json({ error: 'El email no parece válido' })
  if (!normalizeRole(rol)) return res.status(400).json({ error: 'Rol inválido' })
  const telefono = leerTelefono(req.body.telefono)

  // Un admin (no superadmin) solo puede agregar técnicos o relevadores al equipo —
  // no puede crear otros admins, superadmins, ni cuentas de cliente.
  if (req.user.rol === 'admin' && !['tecnico', 'relevador'].includes(rol)) {
    return res.status(403).json({ error: 'Como admin solo podés agregar técnicos o relevadores' })
  }

  const passwordError = validatePassword(password)
  if (passwordError) return res.status(400).json({ error: passwordError })

  const [existingRows] = await pool.execute('SELECT id FROM users WHERE email = ?', [email])
  if (existingRows.length) {
    return res.status(409).json({ error: 'Ese email ya está registrado' })
  }

  // Qué trabajos recibe (solo técnicos/relevadores; lo decide superadmin)
  const esEquipo = ['tecnico', 'relevador'].includes(rol)
  const configura      = esEquipo && req.user.rol === 'superadmin'   // el admin común no lo elige
  const mlHabilitado   = configura && req.body.ml_habilitado ? 1 : 0
  const recibeClientes = configura && req.body.recibe_clientes !== undefined ? (req.body.recibe_clientes ? 1 : 0) : 1
  const haceRelev      = configura && req.body.hace_relevamientos !== undefined ? (req.body.hace_relevamientos ? 1 : 0) : 1

  const passwordHash = await bcrypt.hash(password, 10)
  const [result] = await pool.execute(
    `INSERT INTO users (nombre, email, telefono, password_hash, rol, activo, ml_habilitado, recibe_clientes, hace_relevamientos)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [nombre, email, telefono, passwordHash, rol, activo, mlHabilitado, recibeClientes, haceRelev]
  )

  // Una cuenta de cliente necesita su ficha en "clientes" (lugares, trabajos)
  if (rol === 'user') {
    await pool.execute(`INSERT IGNORE INTO clientes (user_id) VALUES (?)`, [result.insertId])
  }
  let especialidades = []
  if (configura && Array.isArray(req.body.especialidades)) {
    especialidades = await guardarEspecialidades(result.insertId, req.body.especialidades)
  }

  const [rows] = await pool.execute(
    `SELECT id, nombre, email, telefono, rol, activo, ml_habilitado, recibe_clientes, hace_relevamientos, created_at, updated_at, last_login_at
     FROM users
     WHERE id = ?`,
    [result.insertId]
  )

  res.status(201).json({ ...mapUser(rows[0]), especialidades })
}

export async function updateUser(req, res) {
  const id = Number(req.params.id)
  const nombre = normalizeText(req.body.nombre)
  let email = normalizeEmail(req.body.email)
  const rol = req.body.rol === undefined ? null : normalizeRole(req.body.rol)
  const activo = req.body.activo === undefined ? null : (req.body.activo ? 1 : 0)
  const password = req.body.password ? String(req.body.password) : ''

  if (!id) return res.status(400).json({ error: 'ID inválido' })
  if (!nombre) return res.status(400).json({ error: 'El nombre es obligatorio' })
  if (req.body.rol !== undefined && !rol) return res.status(400).json({ error: 'Rol inválido' })

  const [currentRows] = await pool.execute('SELECT * FROM users WHERE id = ?', [id])
  if (!currentRows.length) return res.status(404).json({ error: 'Usuario no encontrado' })

  const current = currentRows[0]
  const sinCuenta = String(current.email || '').endsWith('@sin-cuenta.pisox')
  if (!email && sinCuenta) email = current.email        // cliente sin mail: sigue como está
  if (!email) return res.status(400).json({ error: 'El email es obligatorio' })
  if (email !== current.email && !MAIL.test(email)) return res.status(400).json({ error: 'El email no parece válido' })
  const telefono = req.body.telefono === undefined ? current.telefono : leerTelefono(req.body.telefono)

  // El admin general no se puede bajar el rol ni desactivar a sí mismo, y
  // siempre tiene que quedar al menos uno activo (si no, nadie puede
  // gestionar admins ni la firma y el sello de los certificados).
  const pierdeSuperadmin = current.rol === 'superadmin' &&
    ((rol && rol !== 'superadmin') || activo === 0)
  if (pierdeSuperadmin && req.user.id === id) {
    return res.status(400).json({ error: 'No podés quitarte el rol de admin general ni desactivarte a vos mismo' })
  }
  if (pierdeSuperadmin && await esUltimoSuperadmin(id)) {
    return res.status(400).json({ error: 'Tiene que quedar al menos un admin general activo' })
  }

  const [existingRows] = await pool.execute('SELECT id FROM users WHERE email = ? AND id <> ?', [email, id])
  if (existingRows.length) {
    return res.status(409).json({ error: 'Ese email ya está registrado por otro usuario' })
  }

  let passwordHash = current.password_hash
  if (password) {
    const passwordError = validatePassword(password)
    if (passwordError) return res.status(400).json({ error: passwordError })
    passwordHash = await bcrypt.hash(password, 10)
  }

  await pool.execute(
    `UPDATE users SET nombre = ?, email = ?, telefono = ?, password_hash = ?, rol = ?, activo = ?
     WHERE id = ?`,
    [
      nombre,
      email,
      telefono,
      passwordHash,
      rol || current.rol,
      activo === null ? current.activo : activo,
      id,
    ]
  )

  if (activo === 0 && current.activo) await cortarSueldo(id, req.user.id)

  if ((rol || current.rol) === 'user') {
    await pool.execute(`INSERT IGNORE INTO clientes (user_id) VALUES (?)`, [id])
  }

  const [rows] = await pool.execute(
    `SELECT id, nombre, email, telefono, rol, activo, ml_habilitado, recibe_clientes, hace_relevamientos, created_at, updated_at, last_login_at
     FROM users
     WHERE id = ?`,
    [id]
  )

  res.json(mapUser(rows[0]))
}

export async function deleteUser(req, res) {
  const id = Number(req.params.id)

  if (!id) return res.status(400).json({ error: 'ID inválido' })
  if (req.user && req.user.id === id) {
    return res.status(400).json({ error: 'No podés eliminar tu propio usuario' })
  }

  const [currentRows] = await pool.execute('SELECT id, rol FROM users WHERE id = ?', [id])
  if (!currentRows.length) return res.status(404).json({ error: 'Usuario no encontrado' })
  if (currentRows[0].rol === 'superadmin' && await esUltimoSuperadmin(id)) {
    return res.status(400).json({ error: 'Tiene que quedar al menos un admin general activo' })
  }

  // Con historial no se borra: se llevaría visitas, trabajos y garantías
  const [[h]] = await pool.query(
    `SELECT (SELECT COUNT(*) FROM trabajos_cliente WHERE tecnico_id = ?) + (SELECT COUNT(*) FROM visitas_tecnicas WHERE tecnico_asignado_id = ?) + (SELECT COUNT(*) FROM asistencias WHERE user_id = ? AND presente = 1)
          + (SELECT COUNT(*) FROM equipo_trabajo WHERE user_id = ?) + (SELECT COUNT(*) FROM pagos_equipo WHERE user_id = ?) + (SELECT COUNT(*) FROM gastos_trabajo WHERE user_id = ?)
          + (SELECT COUNT(*) FROM trabajos_cliente t JOIN clientes c ON c.id = t.cliente_id WHERE c.user_id = ?) AS n`, [id, id, id, id, id, id, id])
  if (Number(h.n)) return res.status(409).json({ error: 'Tiene visitas o trabajos en el historial. Desactivalo: no entra más y no se pierde nada.' })
  await pool.execute('DELETE FROM users WHERE id = ?', [id])
  res.json({ ok: true })
}

// PATCH /api/users/:id/trabajos  { ml_habilitado?, recibe_clientes?, hace_relevamientos?, especialidades? }
// Solo superadmin (configura la empresa) decide qué recibe cada técnico/relevador: Mercado Libre
// y/o visitas y trabajos de clientes. El técnico no lo puede cambiar.
export async function setTrabajosUsuario(req, res) {
  const id = Number(req.params.id)
  const [[u]] = await pool.execute('SELECT id, rol, ml_habilitado, recibe_clientes, hace_relevamientos FROM users WHERE id = ?', [id])
  if (!u) return res.status(404).json({ error: 'Usuario no encontrado' })
  if (!['tecnico', 'relevador'].includes(u.rol)) {
    return res.status(400).json({ error: 'Solo se configura para técnicos y relevadores' })
  }
  const ml = req.body.ml_habilitado === undefined ? u.ml_habilitado : (req.body.ml_habilitado ? 1 : 0)
  const cl = req.body.recibe_clientes === undefined ? u.recibe_clientes : (req.body.recibe_clientes ? 1 : 0)
  const re = req.body.hace_relevamientos === undefined ? u.hace_relevamientos : (req.body.hace_relevamientos ? 1 : 0)
  await pool.execute('UPDATE users SET ml_habilitado = ?, recibe_clientes = ?, hace_relevamientos = ? WHERE id = ?', [ml, cl, re, id])
  const especialidades = Array.isArray(req.body.especialidades)
    ? await guardarEspecialidades(id, req.body.especialidades)
    : ((await especialidadesDe([id]))[id] || [])
  res.json({ id, ml_habilitado: !!ml, recibe_clientes: !!cl, hace_relevamientos: !!re, especialidades })
}
