import bcrypt from 'bcryptjs'
import pool from '../utils/db.js'
import { signJwt, selloClave } from '../utils/jwt.js'

const PASSWORD_REGEX = /^(?=.*[A-Za-z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase()
}

function normalizeName(value) {
  return String(value || '').trim()
}

function validatePassword(password) {
  if (!password || !password.trim()) return 'La contraseña es obligatoria'
  if (!PASSWORD_REGEX.test(password)) {
    return 'La contraseña debe tener al menos 8 caracteres, una letra, un número y un caracter especial'
  }
  return null
}

// Usuario = teléfono: se puede escribir con espacios, guiones, 0 o +54 adelante
export function comoUsuario(v) {
  const t = String(v || '').trim().toLowerCase()
  if (!/^[\d\s()+.-]+$/.test(t)) return t
  const n = t.replace(/\D/g, '').replace(/^(00)?54/, '').replace(/^9(?=\d{10}(\d{2})?$)/, '').replace(/^0/, '')
  // 381 15 5551234 → 3815551234
  return n.length === 12 ? n.replace(/^(\d{2,4}?)15(\d{6,8})$/, '$1$2') : n
}

function buildUserResponse(user) {
  return {
    id: user.id,
    nombre: user.nombre,
    // Los clientes con cuenta creada por administración pueden entrar sin mail
    email: String(user.email || '').endsWith('@sin-cuenta.pisox') ? '' : user.email,
    usuario: user.usuario || null,
    telefono: user.telefono || null,
    debe_cambiar_clave: !!user.debe_cambiar_clave,
    rol: user.rol,
    activo: user.activo,
    created_at: user.created_at,
    updated_at: user.updated_at,
    last_login_at: user.last_login_at,
  }
}

async function getUsersCount() {
  const [[row]] = await pool.execute('SELECT COUNT(*) AS total FROM users')
  return Number(row?.total || 0)
}

export async function register(req, res) {
  const nombre = normalizeName(req.body.nombre)
  const email = normalizeEmail(req.body.email)
  const password = String(req.body.password || '')

  if (!nombre) return res.status(400).json({ error: 'El nombre es obligatorio' })
  if (!email) return res.status(400).json({ error: 'El email es obligatorio' })

  const passwordError = validatePassword(password)
  if (passwordError) return res.status(400).json({ error: passwordError })

  const usersCount = await getUsersCount()
  if (usersCount > 0) {
    return res.status(403).json({ error: 'El registro inicial ya fue completado' })
  }

  const [existingRows] = await pool.execute('SELECT id FROM users WHERE email = ?', [email])
  if (existingRows.length) {
    return res.status(409).json({ error: 'Ese email ya está registrado' })
  }

  const passwordHash = await bcrypt.hash(password, 10)
  const [result] = await pool.execute(
    `INSERT INTO users (nombre, email, password_hash, rol, activo)
     VALUES (?, ?, ?, 'superadmin', 1)`,
    [nombre, email, passwordHash]
  )

  const [rows] = await pool.execute(
    `SELECT id, nombre, email, rol, activo, created_at, updated_at, last_login_at
     FROM users
     WHERE id = ?`,
    [result.insertId]
  )

  const user = rows[0]
  const token = signJwt({ userId: user.id, email: user.email, rol: user.rol })
  res.status(201).json({
    token,
    user: buildUserResponse(user),
  })
}

// Registro de clientes — a diferencia de register() (que solo crea al primer
// superadmin y se cierra para siempre), este endpoint queda siempre abierto
// para que cualquier cliente nuevo pueda crear su cuenta desde la app.
export async function registerCliente(req, res) {
  const nombre   = normalizeName(req.body.nombre)
  const email    = normalizeEmail(req.body.email)
  const password = String(req.body.password || '')
  const telefono = String(req.body.telefono || '').trim()

  if (!nombre) return res.status(400).json({ error: 'El nombre es obligatorio' })
  if (!email)  return res.status(400).json({ error: 'El email es obligatorio' })

  const passwordError = validatePassword(password)
  if (passwordError) return res.status(400).json({ error: passwordError })

  const [existingRows] = await pool.execute('SELECT id FROM users WHERE email = ?', [email])
  if (existingRows.length) {
    return res.status(409).json({ error: 'Ese email ya está registrado' })
  }

  const passwordHash = await bcrypt.hash(password, 10)
  const [result] = await pool.execute(
    `INSERT INTO users (nombre, email, password_hash, rol, activo)
     VALUES (?, ?, ?, 'user', 1)`,
    [nombre, email, passwordHash]
  )
  const userId = result.insertId

  await pool.execute(
    `INSERT INTO clientes (user_id, telefono) VALUES (?, ?)`,
    [userId, telefono || null]
  )

  const [rows] = await pool.execute(
    `SELECT id, nombre, email, rol, activo, created_at, updated_at, last_login_at
     FROM users WHERE id = ?`,
    [userId]
  )

  const user = rows[0]
  const token = signJwt({ userId: user.id, email: user.email, rol: user.rol })
  res.status(201).json({
    token,
    user: buildUserResponse(user),
  })
}

export async function login(req, res) {
  const email = normalizeEmail(req.body.email)
  const password = String(req.body.password || '')

  if (!email) return res.status(400).json({ error: 'El email es obligatorio' })
  if (!password) return res.status(400).json({ error: 'La contraseña es obligatoria' })

  const [rows] = await pool.execute(
    `SELECT id, nombre, email, usuario, debe_cambiar_clave, rol, activo, password_hash, created_at, updated_at, last_login_at
     FROM users
     WHERE email = ? OR usuario = ?
     ORDER BY (email = ?) DESC
     LIMIT 1`,
    [email, comoUsuario(email), email]
  )

  if (!rows.length) {
    return res.status(401).json({ error: 'Credenciales inválidas' })
  }

  const user = rows[0]
  if (!user.activo) {
    return res.status(403).json({ error: 'Usuario deshabilitado' })
  }

  const isValid = await bcrypt.compare(password, user.password_hash)
  if (!isValid) {
    return res.status(401).json({ error: 'Credenciales inválidas' })
  }

  await pool.execute('UPDATE users SET last_login_at = NOW() WHERE id = ?', [user.id])

  const token = signJwt({ userId: user.id, email: user.email, rol: user.rol, ...(req.body.s ? { v: selloClave(user.password_hash) } : {}) })
  res.json({
    token,
    user: buildUserResponse(user),
  })
}

// POST /api/auth/cambiar-clave { actual, nueva }
// PUT /api/auth/perfil { nombre, telefono } — cada uno edita lo suyo
export async function guardarPerfil(req, res) {
  const nombre = String(req.body.nombre || '').trim(), telefono = String(req.body.telefono || '').trim()
  if (nombre.length < 2) return res.status(400).json({ error: 'Escribí tu nombre' })
  if (telefono && (!/^[\d\s()+-]{6,30}$/.test(telefono) || telefono.replace(/\D/g, '').length < 6)) return res.status(400).json({ error: 'El teléfono no parece válido' })
  await pool.execute('UPDATE users SET nombre = ?, telefono = ? WHERE id = ?', [nombre.slice(0, 120), telefono || null, req.user.id])
  if (req.user.rol === 'user' && telefono) await pool.execute('UPDATE clientes SET telefono = ? WHERE user_id = ?', [telefono, req.user.id])
  res.json({ user: buildUserResponse({ ...req.user, nombre: nombre.slice(0, 120), telefono: telefono || null }) })
}

export async function cambiarClave(req, res) {
  const nueva = String(req.body.nueva || '')
  const error = validatePassword(nueva)
  if (error) return res.status(400).json({ error })
  const [[u]] = await pool.execute('SELECT password_hash FROM users WHERE id = ?', [req.user.id])
  if (!(await bcrypt.compare(String(req.body.actual || ''), u.password_hash))) return res.status(400).json({ error: 'La contraseña actual no es esa' })
  if (await bcrypt.compare(nueva, u.password_hash)) return res.status(400).json({ error: 'Elegí una contraseña distinta a la que tenías' })
  const hash = await bcrypt.hash(nueva, 10)
  await pool.execute('UPDATE users SET password_hash = ?, debe_cambiar_clave = 0 WHERE id = ?', [hash, req.user.id])
  // Si había otro teléfono recibiendo sus avisos, deja de recibirlos: la app de este se anota de nuevo
  await pool.execute('UPDATE users SET expo_push_token = NULL WHERE id = ?', [req.user.id])
  // Este teléfono sigue adentro; los demás tienen que volver a entrar
  const token = req.tokenPayload.v ? signJwt({ userId: req.user.id, email: req.user.email, rol: req.user.rol, v: selloClave(hash) }) : undefined
  res.json({ ok: true, token, user: buildUserResponse({ ...req.user, debe_cambiar_clave: 0 }) })
}

export async function me(req, res) {
  res.json({ user: buildUserResponse(req.user) })
}