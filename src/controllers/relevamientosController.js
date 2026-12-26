// src/controllers/relevamientosController.js
import pool from '../utils/db.js'
import { cerrar } from '../utils/agenda.js'
import { asentarRealizada, textoAtraso } from '../utils/vencimientos.js'
import { notificarAdmins } from '../services/pushService.js'
import { limpiarItems, leerLista, armarPresupuesto, calcularTotales, configPresupuesto } from '../utils/precios.js'
import { minutosEstimados } from '../utils/duracion.js'

const API_URL    = process.env.API_URL || ''
const UPLOAD_DIR  = process.env.UPLOAD_DIR || 'uploads'

// ── Helpers de fotos_drive ──────────────────────────────────────────────────
// Blindaje: registros viejos/corruptos a veces guardaron una URL suelta en vez
// de un array JSON. Si parseamos así nomás, revienta toda la petición.
function safeParseFotos(val) {
  if (!val) return []
  if (Array.isArray(val)) return val
  try {
    const parsed = JSON.parse(val)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    // Valor legado guardado como URL plana (no JSON): la recuperamos como foto única
    return [val]
  }
}

function normalizeFotosParaGuardar(fotos_drive) {
  if (!fotos_drive) return null
  const arr = Array.isArray(fotos_drive) ? fotos_drive : [fotos_drive]
  return JSON.stringify(arr)
}

// POST /api/relevamientos/upload-foto — sube una foto y devuelve su URL pública
// (a diferencia del OCR, esta imagen se conserva: queda en uploads/ y servida por express.static)
// La habitación del relevamiento: la del equipo, la elegida por el técnico o la
// que pidió el cliente al sacar el turno (en ese orden)
async function habitacionDelRelevamiento(visitaId, entidadId, habitacionId) {
  if (entidadId) {
    const [[e]] = await pool.execute(`SELECT habitacion_id FROM entidades WHERE id = ?`, [entidadId])
    if (e?.habitacion_id) return e.habitacion_id
  }
  if (habitacionId) return Number(habitacionId) || null
  const [[v]] = await pool.execute(`SELECT habitacion_id FROM visitas_tecnicas WHERE id = ?`, [visitaId])
  return v?.habitacion_id || null
}

export async function uploadFotoRelevamiento(req, res) {
  if (!req.file) return res.status(400).json({ error: 'No se recibió ninguna imagen' })
  const url = `${API_URL}/${UPLOAD_DIR}/${req.file.filename}`
  res.json({ url })
}

export async function listRelevamientos(req, res) {
  const { visita_id, tecnico_id, estado } = req.query
  let sql = `SELECT r.*, v.fecha_solicitada, v.franja,
             u.nombre as tecnico_nombre,
             tt.nombre as tipo_trabajo, st.nombre as subtipo_trabajo,
             p.nombre as propiedad_nombre, p.direccion, COALESCE(v.fecha_confirmada, v.fecha_solicitada) as fecha_visita,
             COALESCE((SELECT cf.nombre FROM clientes_finales cf WHERE cf.id = p.cliente_final_id),
                      (SELECT cu.nombre FROM clientes c JOIN users cu ON cu.id = c.user_id WHERE c.id = p.cliente_id)) as cliente_nombre,
             (SELECT tc.presupuesto_id FROM trabajos_cliente tc WHERE tc.relevamiento_id = r.id ORDER BY tc.id DESC LIMIT 1) as presupuesto_id
             FROM relevamientos r
             JOIN visitas_tecnicas v ON v.id = r.visita_id
             JOIN users u ON u.id = r.tecnico_id
             LEFT JOIN tipos_trabajo tt ON tt.id = r.tipo_trabajo_id
             LEFT JOIN subtipos_trabajo st ON st.id = r.subtipo_trabajo_id
             JOIN propiedades p ON p.id = v.propiedad_id
             WHERE 1=1`
  const params = []

  if (['tecnico', 'relevador'].includes(req.user.rol)) {
    sql += ' AND r.tecnico_id = ?'; params.push(req.user.id)
  }
  if (visita_id) { sql += ' AND r.visita_id = ?';   params.push(visita_id) }
  if (tecnico_id){ sql += ' AND r.tecnico_id = ?';  params.push(tecnico_id) }
  if (estado)    { sql += ' AND r.estado = ?';       params.push(estado) }

  sql += ' ORDER BY r.created_at DESC'
  const [rows] = await pool.execute(sql, params)
  rows.forEach(r => { r.fotos_drive = safeParseFotos(r.fotos_drive); r.items = leerLista(r.items) })
  res.json(rows)
}

export async function getRelevamiento(req, res) {
  const [[row]] = await pool.execute(
    `SELECT r.*, v.fecha_solicitada, v.franja, v.propiedad_id,
            u.nombre as tecnico_nombre,
            tt.nombre as tipo_trabajo, st.nombre as subtipo_trabajo,
            st.garantia_meses,
            p.nombre as propiedad_nombre, p.direccion,
            cu.nombre as cliente_nombre,
            e.nombre as entidad_nombre, COALESCE(hr.nombre, e.habitacion) as entidad_habitacion,
            e.foto_perfil_url as entidad_foto,
            hr.nombre as habitacion_nombre, v.habitacion_id as visita_habitacion_id,
            v.tipo_trabajo_id as visita_tipo_trabajo_id, v.motivo as visita_motivo,
            (SELECT tc.presupuesto_id FROM trabajos_cliente tc WHERE tc.relevamiento_id = r.id ORDER BY tc.id DESC LIMIT 1) as presupuesto_id
     FROM relevamientos r
     JOIN visitas_tecnicas v ON v.id = r.visita_id
     JOIN users u ON u.id = r.tecnico_id
     LEFT JOIN tipos_trabajo tt ON tt.id = r.tipo_trabajo_id
     LEFT JOIN subtipos_trabajo st ON st.id = r.subtipo_trabajo_id
     LEFT JOIN entidades e ON e.id = r.entidad_id
     LEFT JOIN habitaciones hr ON hr.id = COALESCE(r.habitacion_id, e.habitacion_id)
     JOIN propiedades p ON p.id = v.propiedad_id
     JOIN clientes c ON c.id = v.cliente_id
     JOIN users cu ON cu.id = c.user_id
     WHERE r.id = ?`,
    [req.params.id]
  )
  if (!row) return res.status(404).json({ error: 'No encontrado' })
  if (['tecnico', 'relevador'].includes(req.user.rol) && row.tecnico_id !== req.user.id) {
    return res.status(404).json({ error: 'No encontrado' })
  }
  row.fotos_drive = safeParseFotos(row.fotos_drive)
  row.items = leerLista(row.items)
  res.json(row)
}

export async function createRelevamiento(req, res) {
  const {
    visita_id, entidad_id, habitacion_id, tipo_trabajo_id, subtipo_trabajo_id,
    descripcion, herramientas,
    materiales_notas, fotos_drive, notas_adicionales, items,
  } = req.body

  // El equipo (entidad) es opcional: un trabajo de pintura puede ser sobre
  // la habitación entera. La habitación sale del equipo, de lo que eligió el
  // técnico o de lo que pidió el cliente en la visita.
  if (!visita_id || !descripcion) {
    return res.status(400).json({ error: 'visita_id y descripcion son requeridos' })
  }
  const [[vis]] = await pool.execute(`SELECT tecnico_asignado_id FROM visitas_tecnicas WHERE id = ?`, [visita_id])
  if (!vis) return res.status(404).json({ error: 'Visita no encontrada' })
  if (['tecnico', 'relevador'].includes(req.user.rol) && vis.tecnico_asignado_id !== req.user.id) {
    return res.status(403).json({ error: 'Esa visita no está asignada a vos' })
  }
  const habitacionId = await habitacionDelRelevamiento(visita_id, entidad_id, habitacion_id)
  // El tiempo lo define superadmin (tipos de trabajo y lista de precios)
  const horas = (await minutosEstimados(limpiarItems(items), { tipoTrabajoId: tipo_trabajo_id, subtipoTrabajoId: subtipo_trabajo_id })) / 60

  const [r] = await pool.execute(
    `INSERT INTO relevamientos
     (visita_id, entidad_id, habitacion_id, tecnico_id, tipo_trabajo_id, subtipo_trabajo_id,
      descripcion, herramientas, horas_estimadas,
      materiales_notas, fotos_drive, notas_adicionales, items)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      visita_id, entidad_id || null, habitacionId, req.user.id,
      tipo_trabajo_id || null, subtipo_trabajo_id || null,
      descripcion,
      herramientas || null,
      horas,
      materiales_notas || null,
      fotos_drive ? normalizeFotosParaGuardar(fotos_drive) : null,
      notas_adicionales || null,
      JSON.stringify(limpiarItems(items)),
    ]
  )

  // Es un borrador: a administración se le avisa recién cuando lo envía
  res.status(201).json({ id: r.insertId, ok: true })
}

export async function updateRelevamiento(req, res) {
  const {
    tipo_trabajo_id, subtipo_trabajo_id, entidad_id, habitacion_id,
    descripcion, herramientas,
    materiales_notas, fotos_drive, notas_adicionales, estado, items,
  } = req.body

  const [[rel]] = await pool.execute(
    `SELECT * FROM relevamientos WHERE id = ?`, [req.params.id]
  )
  if (!rel) return res.status(404).json({ error: 'No encontrado' })

  // Solo el técnico/relevador que lo creó o admin/superadmin puede editar
  if (['tecnico', 'relevador'].includes(req.user.rol) && rel.tecnico_id !== req.user.id) {
    return res.status(403).json({ error: 'Sin permisos' })
  }
  if (['tecnico', 'relevador'].includes(req.user.rol) && rel.estado === 'enviado') {
    return res.status(400).json({ error: 'Ese relevamiento ya fue enviado' })
  }
  const itemsFinal = items === undefined ? limpiarItems(rel.items) : limpiarItems(items)
  const horas = (await minutosEstimados(itemsFinal, {
    tipoTrabajoId: tipo_trabajo_id || rel.tipo_trabajo_id, subtipoTrabajoId: subtipo_trabajo_id || rel.subtipo_trabajo_id,
  })) / 60

  const entidadFinal = entidad_id === undefined ? rel.entidad_id : (entidad_id || null)
  const habitacionFinal = (entidad_id !== undefined || habitacion_id !== undefined)
    ? await habitacionDelRelevamiento(rel.visita_id, entidadFinal, habitacion_id)
    : rel.habitacion_id

  await pool.execute(
    `UPDATE relevamientos SET
     entidad_id=?, habitacion_id=?,
     tipo_trabajo_id=?, subtipo_trabajo_id=?,
     descripcion=?, herramientas=?, horas_estimadas=?,
     materiales_notas=?, fotos_drive=?, notas_adicionales=?, estado=?, items=?
     WHERE id=?`,
    [
      entidadFinal, habitacionFinal,
      tipo_trabajo_id || rel.tipo_trabajo_id,
      subtipo_trabajo_id || rel.subtipo_trabajo_id,
      descripcion || rel.descripcion,
      herramientas || rel.herramientas,
      horas,
      materiales_notas || rel.materiales_notas,
      fotos_drive ? normalizeFotosParaGuardar(fotos_drive) : rel.fotos_drive,
      notas_adicionales || rel.notas_adicionales,
      estado || rel.estado,
      JSON.stringify(itemsFinal),
      // ARREGLO (dic 2026): faltaba el id del WHERE — el UPDATE fallaba
      // siempre ("Incorrect arguments") y nunca se podía guardar ni enviar
      // un relevamiento, así que tampoco se armaba el trabajo del cliente.
      rel.id,
    ]
  )

  // Si se marca como enviado, notificar admins, cerrar la visita asociada
  // (esto es lo que destraba el siguiente turno en la cola del relevador)
  // y generar automáticamente el borrador de presupuesto + el trabajo del
  // cliente ya vinculados, para que el admin solo tenga que completar los
  // precios en vez de tipear todo de nuevo a mano.
  if (estado === 'enviado' && rel.estado !== 'enviado') {
    await cerrar('visita', rel.visita_id)
    const atraso = textoAtraso(await asentarRealizada(rel.visita_id, req.body.hecha))

    // La generación del presupuesto/trabajo es una automatización *secundaria*:
    // si algo acá falla, el relevamiento ya se guardó arriba y no debe perderse
    // el trabajo del técnico. Ante un fallo, avisamos a admins para que carguen
    // el presupuesto a mano como respaldo, en vez de cortar toda la petición.
    try {
      const [[ctx]] = await pool.execute(
        `SELECT v.propiedad_id, v.cliente_id, v.motivo,
                p.nombre as propiedad_nombre, p.direccion,
                (SELECT cf.nombre FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) AS cliente_final,
                c.telefono, c.descuento_mo, c.adelanto, cu.nombre as cliente_nombre
         FROM visitas_tecnicas v
         JOIN propiedades p ON p.id = v.propiedad_id
         JOIN clientes c ON c.id = v.cliente_id
         JOIN users cu ON cu.id = c.user_id
         WHERE v.id = ?`,
        [rel.visita_id]
      )

      const tipoTrabajoId = tipo_trabajo_id || rel.tipo_trabajo_id
      let tipoTrabajoNombre = null
      if (tipoTrabajoId) {
        const [[tt]] = await pool.execute(`SELECT nombre FROM tipos_trabajo WHERE id = ?`, [tipoTrabajoId])
        tipoTrabajoNombre = tt?.nombre || null
      }

      const descripcionFinal = descripcion || rel.descripcion
      const horasFinal        = horas

      const [[{ maxNum }]] = await pool.query('SELECT COALESCE(MAX(numero), 480) as maxNum FROM presupuestos')
      const numero = maxNum + 1

      // OJO: 'notas' queda vacío a propósito — es un campo libre para que el
      // admin agregue aclaraciones al CLIENTE, no un volcadero de los datos
      // del relevamiento. Esos datos se consultan aparte (a través del
      // relevamiento vinculado), como referencia de solo lectura al armar
      // el presupuesto, sin mezclarse con lo que el cliente termina viendo.
      // Renglones con los precios de la lista de la empresa
      const cfg = await configPresupuesto()
      const armado = await armarPresupuesto(itemsFinal, { tipoTrabajoId, rubro: tipoTrabajoNombre, horas: horasFinal })
      // Condiciones propias del cliente (profesionales): descuento y adelanto
      const desc = Math.min(Number(ctx.descuento_mo) || 0, 100)
      if (desc) armado.mano_obra.forEach(m => { m.precio_unitario = Math.round(m.precio_unitario * (100 - desc)) / 100 })
      if (ctx.adelanto !== null) cfg.adelanto = Number(ctx.adelanto)
      const conMateriales = armado.materiales.length ? 1 : 0
      const tot = calcularTotales({ ...armado, incluir_materiales: conMateriales, iva_porcentaje: cfg.iva })
      const [presRes] = await pool.execute(
        `INSERT INTO presupuestos
          (numero, fecha, cliente_nombre, cliente_telefono, cliente_domicilio,
           mano_obra, materiales, incluir_materiales,
           iva_porcentaje, solicitar_adelanto, porcentaje_adelanto,
           subtotal_mano_obra, subtotal_materiales, total, notas, estado)
         VALUES (?, CURDATE(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'borrador')`,
        [
          numero,
          ctx.cliente_nombre,
          ctx.telefono || '',
          `${ctx.cliente_final ? `Obra de ${ctx.cliente_final}: ` : ''}${ctx.propiedad_nombre} — ${ctx.direccion}`.slice(0, 255),
          JSON.stringify(armado.mano_obra), JSON.stringify(armado.materiales), conMateriales,
          cfg.iva, cfg.adelanto ? 1 : 0, cfg.adelanto || 50,
          tot.subtotal_mano_obra, tot.subtotal_materiales, tot.total,
          desc ? `Los precios de mano de obra ya incluyen un ${String(desc).replace('.', ',')}% de descuento.` : null,
        ]
      )
      const presupuestoId = presRes.insertId

      // El trabajo lo arma el sistema (no el cliente ni el técnico), atado a
      // la habitación y al equipo para que aparezca en su ficha con garantía
      const tituloTrabajo = ctx.motivo === 'plano_electrico'
        ? 'Plano eléctrico'
        : (tipoTrabajoNombre || 'Trabajo a presupuestar')
      await pool.execute(
        `INSERT INTO trabajos_cliente
          (propiedad_id, entidad_id, habitacion_id, cliente_id, tipo_trabajo_id, subtipo_trabajo_id,
           visita_id, relevamiento_id, presupuesto_id, titulo, descripcion, horas_estimadas, estado)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'presupuestando')`,
        [
          ctx.propiedad_id, entidadFinal, habitacionFinal, ctx.cliente_id,
          tipoTrabajoId || null, subtipo_trabajo_id || rel.subtipo_trabajo_id || null,
          rel.visita_id, rel.id, presupuestoId,
          tituloTrabajo,
          descripcionFinal,
          horasFinal,
        ]
      )

      await notificarAdmins(
        'Relevamiento enviado',
        `El técnico ${req.user.nombre} cargó el relevamiento de "${ctx.propiedad_nombre}". El presupuesto #${numero} ${armado.faltan ? `quedó armado, pero faltan ${armado.faltan} precio(s)` : 'ya quedó armado con los precios de la lista'}: revisalo y enviáselo al cliente.${atraso}`,
        'visita',
        rel.visita_id
      )
    } catch (err) {
      console.error('[relevamiento->presupuesto] Falló la generación automática:', err)
      await notificarAdmins(
        'Relevamiento enviado (revisar presupuesto)',
        `El técnico ${req.user.nombre} cargó el relevamiento, pero no pudimos generar el presupuesto automáticamente. Creálo a mano para este cliente.${atraso}`,
        'visita',
        rel.visita_id
      )
    }
  }

  res.json({ ok: true })
}

// POST /api/relevamientos/estimar { items, tipo_trabajo_id, subtipo_trabajo_id } → { minutos }
export async function estimar(req, res) {
  res.json({ minutos: await minutosEstimados(limpiarItems(req.body.items), {
    tipoTrabajoId: Number(req.body.tipo_trabajo_id) || null, subtipoTrabajoId: Number(req.body.subtipo_trabajo_id) || null,
  }) })
}

export async function deleteRelevamiento(req, res) {
  await pool.execute(`DELETE FROM relevamientos WHERE id = ?`, [req.params.id])
  res.json({ ok: true })
}
