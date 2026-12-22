// src/controllers/clientesController.js
import pool from '../utils/db.js'
import { notificar } from '../services/pushService.js'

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

export async function listClientes(req, res) {
  const [rows] = await pool.execute(
    `SELECT u.id, u.nombre, u.email, u.activo, u.created_at,
            c.id as cliente_id, c.telefono, c.documento
     FROM users u
     LEFT JOIN clientes c ON c.user_id = u.id
     WHERE u.rol = 'user'
     ORDER BY u.nombre ASC`
  )
  res.json(rows)
}

export async function getCliente(req, res) {
  const [[cliente]] = await pool.execute(
    `SELECT u.id, u.nombre, u.email, u.activo, u.created_at, u.expo_push_token,
            c.id as cliente_id, c.telefono, c.documento
     FROM users u
     LEFT JOIN clientes c ON c.user_id = u.id
     WHERE u.id = ?`,
    [req.params.id]
  )
  if (!cliente) return res.status(404).json({ error: 'Cliente no encontrado' })

  const [propiedades] = await pool.execute(
    `SELECT p.*, z.nombre as zona, l.nombre as localidad, pr.nombre as provincia
     FROM propiedades p
     LEFT JOIN zonas z ON z.id = p.zona_id
     LEFT JOIN localidades l ON l.id = p.localidad_id
     LEFT JOIN provincias pr ON pr.id = l.provincia_id
     WHERE p.cliente_id = ? AND p.activo = 1`,
    [cliente.cliente_id]
  )

  res.json({ ...cliente, propiedades })
}

// El cliente ve su propio perfil
export async function getMiPerfil(req, res) {
  const [[row]] = await pool.execute(
    `SELECT u.id, u.nombre, u.email, u.created_at,
            c.id as cliente_id, c.telefono, c.documento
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
  const { expo_push_token } = req.body
  await pool.execute(
    `UPDATE users SET expo_push_token = ?, push_activo = 1 WHERE id = ?`,
    [expo_push_token || null, req.user.id]
  )
  res.json({ ok: true })
}

// ── PROPIEDADES ───────────────────────────────────────────────────────────────

export async function getMisPropiedades(req, res) {
  const [[cli]] = await pool.execute(
    `SELECT id FROM clientes WHERE user_id = ?`, [req.user.id]
  )
  if (!cli) return res.json([])

  const [rows] = await pool.execute(
    `SELECT p.*, z.nombre as zona, l.nombre as localidad, pr.nombre as provincia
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
  const zona = await resolverZona(zona_id, localidad_id)
  if (zona.error) return res.status(400).json({ error: zona.error })

  // Obtener o crear cliente
  let [[cli]] = await pool.execute(
    `SELECT id FROM clientes WHERE user_id = ?`, [req.user.id]
  )
  if (!cli) {
    const [r] = await pool.execute(
      `INSERT INTO clientes (user_id) VALUES (?)`, [req.user.id]
    )
    cli = { id: r.insertId }
  }

  const tipoFinal = tipoLugar(tipo)
  const [r] = await pool.execute(
    `INSERT INTO propiedades (cliente_id, tipo, nombre, direccion, referencia, zona_id, localidad_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [cli.id, tipoFinal, nombre.trim(), direccion.trim(), referencia || null, zona.zona_id, zona.localidad_id]
  )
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
  const zona = await resolverZona(valor(zona_id, actual.zona_id), valor(localidad_id, actual.localidad_id), actual.zona_id)
  if (zona.error) return res.status(400).json({ error: zona.error })

  const tipoFinal = tipo ? tipoLugar(tipo) : actual.tipo
  const cambiaTipo = tipoFinal !== actual.tipo
  await pool.execute(
    `UPDATE propiedades SET tipo=?, nombre=?, direccion=?, referencia=?,
     zona_id=?, localidad_id=?, foto_portada_url=?, principal=? WHERE id=?`,
    [
      tipoFinal,
      String(valor(nombre, actual.nombre) || actual.nombre).trim(),
      String(valor(direccion, actual.direccion) || actual.direccion).trim(),
      valor(referencia, actual.referencia) || null,
      zona.zona_id,
      zona.localidad_id,
      valor(foto_portada_url, actual.foto_portada_url) || null,
      cambiaTipo ? 0 : actual.principal,
      req.params.id,
    ]
  )
  if (cambiaTipo) {
    await asegurarPrincipal(actual.cliente_id, actual.tipo)
    await asegurarPrincipal(actual.cliente_id, tipoFinal)
  }
  res.json({ ok: true })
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
