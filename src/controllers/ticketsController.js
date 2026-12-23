import path from 'path'
import pool from '../utils/db.js'
import { borrarArchivo } from '../utils/archivos.js'

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildWhereClause(query) {
  const conditions = []
  const values     = []
  const estado = query.estado?.trim()
  const prioridad = query.prioridad?.trim()
  const rubro = query.rubro?.trim()
  const sitio = query.sitio?.trim()
  const q = query.q?.trim()

  if (estado)    { conditions.push('LOWER(TRIM(estado)) = LOWER(TRIM(?))');       values.push(estado) }
  if (prioridad) { conditions.push('LOWER(TRIM(prioridad)) = LOWER(TRIM(?))');    values.push(prioridad) }
  if (rubro)     { conditions.push('LOWER(TRIM(rubro)) = LOWER(TRIM(?))');        values.push(rubro) }
  if (sitio)     { conditions.push('LOWER(TRIM(sitio)) = LOWER(TRIM(?))');        values.push(sitio) }
  if (q) {
    const like = `%${q}%`
    conditions.push(`(
      titulo LIKE ? OR
      codigo LIKE ? OR
      descripcion LIKE ? OR
      sitio LIKE ? OR
      rubro LIKE ? OR
      sub_rubro LIKE ? OR
      asignado_a LIKE ? OR
      notas LIKE ?
    )`)
    values.push(like, like, like, like, like, like, like, like)
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  return { where, values }
}

function getActorName(req) {
  if (req?.user?.nombre) return req.user.nombre
  if (req?.user?.email) return req.user.email
  return 'sistema'
}

async function logChange(ticketId, campo, valorAntes, valorDespues, modificadoPor = 'sistema') {
  await pool.execute(
    `INSERT INTO ticket_historial (ticket_id, campo, valor_antes, valor_despues, modificado_por)
     VALUES (?, ?, ?, ?, ?)`,
    [ticketId, campo, valorAntes ?? null, valorDespues ?? null, modificadoPor]
  )
}

async function getComentarios(ticketId) {
  const [rows] = await pool.execute(
    'SELECT * FROM ticket_comentarios WHERE ticket_id = ? ORDER BY created_at ASC',
    [ticketId]
  )
  return rows
}

// Elimina el archivo de imagen del disco de forma segura
async function deleteImageFile(imagenPath) {
  if (!imagenPath) return
  await borrarArchivo(path.basename(imagenPath)).catch(() => {})
}

// ── GET /api/tickets ──────────────────────────────────────────────────────────
export async function listTickets(req, res) {
  const { where, values } = buildWhereClause(req.query)
  const [tickets] = await pool.execute(
    `SELECT * FROM tickets ${where} ORDER BY created_at DESC`,
    values
  )
  // Todos los comentarios juntos: antes era una consulta por ticket
  const [coms] = tickets.length
    ? await pool.query('SELECT * FROM ticket_comentarios WHERE ticket_id IN (?) ORDER BY created_at ASC', [tickets.map(t => t.id)])
    : [[]]
  const de = new Map(tickets.map(t => [t.id, []]))
  for (const c of coms) de.get(c.ticket_id)?.push(c)
  for (const t of tickets) {
    t.comentarios = de.get(t.id)
    delete t.texto_ocr_raw       // el texto crudo de la foto pesa y las listas no lo usan
  }
  res.json(tickets)
}

// ── Fecha del ticket vs. fecha de subida ──────────────────────────────────────
// created_at = fecha del ticket (la del mail/pantalla de ML); fecha_subida = cuándo
// lo cargamos. Si no coinciden, motivo_fecha es obligatorio (lo subimos tarde,
// el cliente lo mandó atrasado, etc.). Las fechas se comparan en hora argentina.
const TZ_AR = 'America/Argentina/Buenos_Aires'
const hoyArgentina = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ_AR })

function fechaValida(iso) {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false
  const [a, m, d] = iso.split('-').map(Number)
  const f = new Date(Date.UTC(a, m - 1, d))
  return f.getUTCFullYear() === a && f.getUTCMonth() === m - 1 && f.getUTCDate() === d
}

// Valida fecha_ticket / hora_ticket / motivo_fecha. Devuelve { error } o los valores a guardar.
// Sin fecha_ticket (versiones viejas de la app) se comporta como antes: creado = subido = ahora.
function resolverFechas({ fecha_ticket, hora_ticket, motivo_fecha }) {
  if (fecha_ticket == null || fecha_ticket === '') return { creadoUtc: null, motivo: null }

  const fecha = String(fecha_ticket).trim()
  if (!fechaValida(fecha)) return { error: 'La fecha del ticket no es válida' }
  const hoy = hoyArgentina()
  if (fecha > hoy) return { error: 'La fecha del ticket no puede ser posterior a hoy' }
  if (fecha === hoy) return { creadoUtc: null, motivo: null }

  const motivo = typeof motivo_fecha === 'string' ? motivo_fecha.trim() : ''
  if (motivo.length < 3) {
    return { error: 'La fecha del ticket no coincide con la de hoy: indicá qué pasó' }
  }
  if (motivo.length > 255) return { error: 'El motivo de la fecha es demasiado largo (máx. 255 caracteres)' }

  const hora = typeof hora_ticket === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(hora_ticket.trim())
    ? hora_ticket.trim() : '00:00'
  // Hora argentina (UTC-3, sin horario de verano) → UTC; MySQL la pasa a su propio reloj.
  const creadoUtc = new Date(`${fecha}T${hora}:00-03:00`).toISOString().slice(0, 19).replace('T', ' ')
  return { creadoUtc, motivo }
}

// ── POST /api/tickets ─────────────────────────────────────────────────────────
export async function createTicket(req, res) {
  const {
    codigo, titulo, sitio, rubro, sub_rubro, descripcion,
    prioridad, estado, asignado_a, notas,
    imagen_path, texto_ocr_raw, ocr_confianza,
  } = req.body

  if (!codigo?.trim()) return res.status(400).json({ error: 'El código es obligatorio' })
  if (!titulo?.trim()) return res.status(400).json({ error: 'El título es obligatorio' })

  const fechas = resolverFechas(req.body)
  if (fechas.error) return res.status(400).json({ error: fechas.error })

  // created_at: si el ticket es de otro día, esa fecha llevada al reloj de MySQL
  // (UTC + la diferencia entre NOW() y UTC_TIMESTAMP()); si es de hoy, NOW().
  const [result] = await pool.execute(
    `INSERT INTO tickets
       (codigo, titulo, sitio, rubro, sub_rubro, descripcion,
        prioridad, estado, asignado_a, notas, imagen_path, texto_ocr_raw, ocr_confianza,
        created_at, fecha_subida, motivo_fecha)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        COALESCE(DATE_ADD(?, INTERVAL TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), NOW()) SECOND), NOW()),
        NOW(), ?)`,
    [
      codigo.trim(), titulo.trim(),
      sitio || null, rubro || null, sub_rubro || null, descripcion || null,
      prioridad || 'Media', estado || 'Pendiente',
      asignado_a || null, notas || null,
      imagen_path || null, texto_ocr_raw || null,
      ocr_confianza != null ? parseInt(ocr_confianza, 10) : null,
      fechas.creadoUtc, fechas.motivo,
    ]
  )

  const [rows] = await pool.execute('SELECT * FROM tickets WHERE id = ?', [result.insertId])
  rows[0].comentarios = []
  res.status(201).json(rows[0])
}

// ── GET /api/tickets/:id ──────────────────────────────────────────────────────
export async function getTicket(req, res) {
  const [rows] = await pool.execute('SELECT * FROM tickets WHERE id = ?', [req.params.id])
  if (!rows.length) return res.status(404).json({ error: 'Ticket no encontrado' })
  rows[0].comentarios = await getComentarios(rows[0].id)
  res.json(rows[0])
}

// ── PUT /api/tickets/:id ──────────────────────────────────────────────────────
export async function updateTicket(req, res) {
  const id = parseInt(req.params.id, 10)

  const [current] = await pool.execute('SELECT * FROM tickets WHERE id = ?', [id])
  if (!current.length) return res.status(404).json({ error: 'Ticket no encontrado' })

  const ticket = current[0]

  // Admin/superadmin pueden ver y crear tickets, pero no cambiar su estado
  // (Pendiente/En Proceso/Resuelto/Cerrado) — eso queda a cargo del técnico.
  if (['admin', 'superadmin'].includes(req.user.rol) && req.body.estado !== undefined && req.body.estado !== ticket.estado) {
    return res.status(403).json({ error: 'Como admin/superadmin podés ver los tickets, pero no cambiar su estado.' })
  }

  const campos = ['titulo', 'sitio', 'rubro', 'sub_rubro', 'descripcion',
                  'prioridad', 'estado', 'asignado_a', 'notas']

  const sets    = []
  const values  = []
  const changes = []

  for (const campo of campos) {
    if (req.body[campo] !== undefined && req.body[campo] !== ticket[campo]) {
      sets.push(`${campo} = ?`)
      values.push(req.body[campo])
      changes.push({ campo, antes: ticket[campo], despues: req.body[campo] })
    }
  }

  if (sets.length) {
    values.push(id)
    await pool.execute(`UPDATE tickets SET ${sets.join(', ')} WHERE id = ?`, values)
    const actorName = getActorName(req)
    await Promise.all(changes.map(c => logChange(id, c.campo, c.antes, c.despues, actorName)))
  }

  // ── Si el nuevo estado es "Resuelto" → borrar imagen del disco ──────────
  const nuevoEstado = req.body.estado
  if (nuevoEstado === 'Resuelto' && ticket.imagen_path) {
    await deleteImageFile(ticket.imagen_path)
    // Limpiar imagen_path en la DB también
    await pool.execute('UPDATE tickets SET imagen_path = NULL WHERE id = ?', [id])
    await logChange(id, 'imagen_path', ticket.imagen_path, null, getActorName(req))
  }

  const [updated] = await pool.execute('SELECT * FROM tickets WHERE id = ?', [id])
  updated[0].comentarios = await getComentarios(id)
  res.json(updated[0])
}

// ── DELETE /api/tickets/:id ───────────────────────────────────────────────────
export async function deleteTicket(req, res) {
  const [rows] = await pool.execute('SELECT * FROM tickets WHERE id = ?', [req.params.id])
  if (!rows.length) return res.status(404).json({ error: 'Ticket no encontrado' })

  // Eliminar imagen del disco antes de borrar el registro
  await deleteImageFile(rows[0].imagen_path)

  await pool.execute('DELETE FROM tickets WHERE id = ?', [req.params.id])
  res.json({ ok: true })
}

// ── POST /api/tickets/:id/comentarios ─────────────────────────────────────────
export async function addComentario(req, res) {
  const ticketId = parseInt(req.params.id, 10)
  const { autor, comentario } = req.body

  if (!comentario?.trim()) return res.status(400).json({ error: 'El comentario no puede estar vacío' })

  const [result] = await pool.execute(
    'INSERT INTO ticket_comentarios (ticket_id, autor, comentario) VALUES (?, ?, ?)',
    [ticketId, autor?.trim() || 'Anónimo', comentario.trim()]
  )

  const [rows] = await pool.execute('SELECT * FROM ticket_comentarios WHERE id = ?', [result.insertId])
  res.status(201).json(rows[0])
}

// ── DELETE /api/tickets/:id/comentarios/:cid ──────────────────────────────────
export async function deleteComentario(req, res) {
  await pool.execute(
    'DELETE FROM ticket_comentarios WHERE id = ? AND ticket_id = ?',
    [req.params.cid, req.params.id]
  )
  res.json({ ok: true })
}

// ── GET /api/tickets/:id/historial ────────────────────────────────────────────
export async function getHistorial(req, res) {
  const [rows] = await pool.execute(
    'SELECT * FROM ticket_historial WHERE ticket_id = ? ORDER BY modificado_at DESC',
    [req.params.id]
  )
  res.json(rows)
}

// ── GET /api/stats ────────────────────────────────────────────────────────────
export async function getStats(req, res) {
  const [[totals]] = await pool.execute(`
    SELECT
      COUNT(*) AS total,
      COALESCE(SUM(estado = 'Pendiente'), 0)   AS pendiente,
      COALESCE(SUM(estado = 'En Proceso'), 0)   AS en_proceso,
      COALESCE(SUM(estado = 'Resuelto'), 0)     AS resuelto,
      COALESCE(SUM(estado = 'Cerrado'), 0)      AS cerrado
    FROM tickets
  `)
  // MySQL devuelve SUM() como texto: sin convertirlo, la app sumaba "4" + "5" = "45"
  res.json(Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, Number(v)])))
}

// ── GET /api/meta ─────────────────────────────────────────────────────────────
export async function getMeta(req, res) {
  const [[rubros], [sitios], [subRubros]] = await Promise.all([
    pool.execute('SELECT DISTINCT TRIM(rubro)     AS rubro     FROM tickets WHERE rubro     IS NOT NULL AND TRIM(rubro)     <> "" ORDER BY rubro'),
    pool.execute('SELECT DISTINCT TRIM(sitio)     AS sitio     FROM tickets WHERE sitio     IS NOT NULL AND TRIM(sitio)     <> "" ORDER BY sitio'),
    pool.execute('SELECT DISTINCT TRIM(sub_rubro) AS sub_rubro FROM tickets WHERE sub_rubro IS NOT NULL AND TRIM(sub_rubro) <> "" ORDER BY sub_rubro'),
  ])
  res.json({
    rubros:     rubros.map(r => r.rubro),
    sitios:     sitios.map(r => r.sitio),
    sub_rubros: subRubros.map(r => r.sub_rubro),
  })
}
