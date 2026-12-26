import pool from '../utils/db.js'
import { notificar } from '../services/pushService.js'
import { ahora } from '../utils/agenda.js'
import { respetarLista, calcularTotales } from '../utils/precios.js'
import { firmarDocumento, firmaDeDocumento } from '../utils/firmas.js'

// ── Helpers ───────────────────────────────────────────────────
function parseJSON(val, fallback = []) {
  if (!val) return fallback
  if (typeof val === 'object') return val
  try { return JSON.parse(val) } catch { return fallback }
}

// GET /api/presupuestos
export async function listar(req, res) {
  const [rows] = await pool.query(
    `SELECT id, numero, fecha, cliente_nombre, cliente_telefono,
            total, estado, created_at, updated_at
     FROM presupuestos ORDER BY numero DESC`
  )
  res.json(rows)
}

// GET /api/presupuestos/:id
export async function obtener(req, res) {
  const [rows] = await pool.query(
    `SELECT * FROM presupuestos WHERE id = ?`, [req.params.id]
  )
  if (!rows.length) return res.status(404).json({ error: 'No encontrado' })
  const p = rows[0]
  p.mano_obra  = parseJSON(p.mano_obra)
  p.materiales = parseJSON(p.materiales)
  // Si nació de un relevamiento, para poder abrir el informe del técnico
  const [[tc]] = await pool.query('SELECT id, relevamiento_id FROM trabajos_cliente WHERE presupuesto_id = ? LIMIT 1', [p.id])
  p.trabajo_id = tc?.id || null
  p.relevamiento_id = tc?.relevamiento_id || null
  // Lo firma quien lo envía. Mientras es borrador se ve la de quien lo está armando
  p.firma = await firmaDeDocumento('presupuesto', p.id, p.estado === 'borrador' ? req.user.id : null)
  res.json(p)
}

// POST /api/presupuestos
export async function crear(req, res) {
  const {
    fecha, cliente_nombre, cliente_telefono, cliente_domicilio,
    mano_obra, materiales, incluir_materiales,
    iva_porcentaje, solicitar_adelanto, porcentaje_adelanto,
    notas, estado,
  } = req.body   // los totales se calculan acá

  const mo  = await respetarLista(req.user, mano_obra)
  const mat = await respetarLista(req.user, materiales)
  const tot = calcularTotales({ mano_obra: mo, materiales: mat, incluir_materiales, iva_porcentaje })

  // Número autoincremental
  const [[{ maxNum }]] = await pool.query('SELECT COALESCE(MAX(numero), 480) as maxNum FROM presupuestos')
  const numero = maxNum + 1

  const [result] = await pool.query(
    `INSERT INTO presupuestos
      (numero, fecha, cliente_nombre, cliente_telefono, cliente_domicilio,
       mano_obra, materiales, incluir_materiales,
       iva_porcentaje, solicitar_adelanto, porcentaje_adelanto,
       subtotal_mano_obra, subtotal_materiales, total, notas, estado)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      numero,
      fecha || ahora().fecha,
      cliente_nombre || '',
      cliente_telefono || '',
      cliente_domicilio || '',
      JSON.stringify(mo),
      JSON.stringify(mat),
      incluir_materiales ? 1 : 0,
      iva_porcentaje || 0,
      solicitar_adelanto ? 1 : 0,
      porcentaje_adelanto || 50,
      tot.subtotal_mano_obra,
      tot.subtotal_materiales,
      tot.total,
      notas || null,
      estado || 'borrador',
    ]
  )
  if (estado && estado !== 'borrador') await firmarDocumento('presupuesto', result.insertId, req.user.id)
  res.status(201).json({ id: result.insertId, numero })
}

// PUT /api/presupuestos/:id
export async function actualizar(req, res) {
  const {
    fecha, cliente_nombre, cliente_telefono, cliente_domicilio,
    mano_obra, materiales, incluir_materiales,
    iva_porcentaje, solicitar_adelanto, porcentaje_adelanto,
    notas, estado,
  } = req.body   // los totales se calculan acá

  const [[previo]] = await pool.query(
    `SELECT estado, mano_obra, materiales FROM presupuestos WHERE id = ?`, [req.params.id]
  )
  if (!previo) return res.status(404).json({ error: 'No encontrado' })

  const mo  = await respetarLista(req.user, mano_obra, previo.mano_obra)
  const mat = await respetarLista(req.user, materiales, previo.materiales)
  const tot = calcularTotales({ mano_obra: mo, materiales: mat, incluir_materiales, iva_porcentaje })
  if (estado === 'enviado' && tot.total <= 0) {
    return res.status(400).json({ error: 'Faltan precios: el total está en cero. Completalo antes de enviarlo.' })
  }

  await pool.query(
    `UPDATE presupuestos SET
      fecha=?, cliente_nombre=?, cliente_telefono=?, cliente_domicilio=?,
      mano_obra=?, materiales=?, incluir_materiales=?,
      iva_porcentaje=?, solicitar_adelanto=?, porcentaje_adelanto=?,
      subtotal_mano_obra=?, subtotal_materiales=?, total=?,
      notas=?, estado=?
     WHERE id=?`,
    [
      fecha,
      cliente_nombre || '',
      cliente_telefono || '',
      cliente_domicilio || '',
      JSON.stringify(mo),
      JSON.stringify(mat),
      incluir_materiales ? 1 : 0,
      iva_porcentaje || 0,
      solicitar_adelanto ? 1 : 0,
      porcentaje_adelanto || 50,
      tot.subtotal_mano_obra,
      tot.subtotal_materiales,
      tot.total,
      notas || null,
      estado || 'borrador',
      req.params.id,
    ]
  )

  if (estado && estado !== 'borrador' && previo.estado === 'borrador') await firmarDocumento('presupuesto', Number(req.params.id), req.user.id)

  // Si el presupuesto pasa a 'enviado' y está vinculado a un trabajo de cliente
  // (generado automáticamente al completar un relevamiento), ese es el momento
  // en que el cliente realmente lo ve: promovemos el trabajo de 'presupuestando'
  // (interno, invisible para el cliente) a 'presupuestado' (visible, esperando
  // su aprobación) y le avisamos.
  if (estado === 'enviado' && previo.estado !== 'enviado') {
    const [[trabajo]] = await pool.query(
      `SELECT tc.id, tc.titulo, c.user_id as cliente_user_id
       FROM trabajos_cliente tc
       JOIN clientes c ON c.id = tc.cliente_id
       WHERE tc.presupuesto_id = ? AND tc.estado = 'presupuestando'`,
      [req.params.id]
    )
    if (trabajo) {
      await pool.query(
        `UPDATE trabajos_cliente SET estado = 'presupuestado' WHERE id = ?`,
        [trabajo.id]
      )
      await notificar(
        trabajo.cliente_user_id,
        'Nuevo presupuesto',
        `Te enviamos el presupuesto para "${trabajo.titulo}". Revisalo en la app para aprobarlo o rechazarlo.`,
        'trabajo', trabajo.id
      )
    }
  }

  res.json({ ok: true })
}

// DELETE /api/presupuestos/:id
export async function eliminar(req, res) {
  await pool.query('DELETE FROM presupuestos WHERE id = ?', [req.params.id])
  await pool.query(`DELETE FROM firmas_documento WHERE tipo = 'presupuesto' AND ref_id = ?`, [req.params.id])
  res.json({ ok: true })
}
