// src/controllers/lugaresController.js
// Vistas armadas para la app del cliente: el resumen de todos sus lugares
// (inicio) y el panorama de un lugar (habitaciones, categorías, planos,
// trabajos en curso). Todo lo calcula el servidor para que la app solo muestre.
import { SQL_ACOMPANAN } from '../utils/equipo.js'
import { SQL_MANT, queEs } from '../utils/mantenimiento.js'
import { porFirmar } from '../utils/conformidad.js'
import { SQL_CUENTA, armarCuenta, COBRABLE } from '../utils/cobros.js'
import pool from '../utils/db.js'
import { propiedadAccesible, prepararTrabajo } from '../utils/garantia.js'

const hoyAR = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10)   // el día en Argentina

const TRABAJO_COLS = `
  tc.id, tc.titulo, tc.descripcion, tc.estado, tc.fecha_inicio, tc.fecha_fin,
  tc.garantia_meses, tc.garantia_hasta, tc.foto_portada_url, tc.propiedad_id,
  tc.habitacion_id, tc.entidad_id, tc.tipo_trabajo_id, tc.created_at,
  (SELECT ta.hora FROM turnos_agendados ta WHERE ta.trabajo_id = tc.id AND ta.estado <> 'cancelado' ORDER BY ta.id DESC LIMIT 1) AS hora,
  tt.nombre AS tipo_trabajo, tt.icono, st.nombre AS subtipo_trabajo,
  h.nombre AS habitacion_nombre, e.nombre AS entidad_nombre,
  p.nombre AS propiedad_nombre`

const TRABAJO_JOINS = `
  JOIN propiedades p ON p.id = tc.propiedad_id
  LEFT JOIN tipos_trabajo tt ON tt.id = tc.tipo_trabajo_id
  LEFT JOIN subtipos_trabajo st ON st.id = tc.subtipo_trabajo_id
  LEFT JOIN habitaciones h ON h.id = tc.habitacion_id
  LEFT JOIN entidades e ON e.id = tc.entidad_id`

// GET /api/lugares/resumen — inicio de la app del cliente
export async function resumenCliente(req, res) {
  const [[cli]] = await pool.execute(`SELECT id, profesional FROM clientes WHERE user_id = ?`, [req.user.id])
  if (!cli) {
    return res.json({ lugares: [], totales: { lugares: 0, en_curso: 0, garantias_vigentes: 0, por_vencer: 0, presupuestos: 0 }, proximas_visitas: [], proximos_trabajos: [], atencion: [] })
  }

  const [lugares] = await pool.execute(
    `SELECT p.id, p.nombre, p.tipo, p.principal, p.direccion, p.foto_portada_url, p.zona_id, p.cliente_final_id,
            (SELECT cf.nombre FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) AS cliente_final,
            z.nombre AS zona, l.nombre AS localidad,
            (SELECT COUNT(*) FROM habitaciones h WHERE h.propiedad_id = p.id AND h.activo = 1) AS habitaciones,
            (SELECT COUNT(*) FROM trabajos_cliente tc WHERE tc.propiedad_id = p.id
               AND tc.estado IN ('presupuestando','presupuestado','aprobado','agendado','en_curso','reprogramar')) AS en_curso,
            (SELECT COUNT(*) FROM trabajos_cliente tc WHERE tc.propiedad_id = p.id AND tc.estado = 'completado'
               AND tc.garantia_hasta >= CURDATE()) AS garantias_vigentes,
            (SELECT COUNT(*) FROM planos pl WHERE pl.propiedad_id = p.id AND pl.activo = 1 AND pl.visible_cliente = 1) AS planos
     FROM propiedades p
     LEFT JOIN zonas z ON z.id = p.zona_id
     LEFT JOIN localidades l ON l.id = p.localidad_id
     WHERE p.cliente_id = ? AND p.activo = 1
     ORDER BY p.principal DESC, p.created_at ASC`,
    [cli.id]
  )

  const [trabajos] = await pool.execute(
    `SELECT ${TRABAJO_COLS} FROM trabajos_cliente tc ${TRABAJO_JOINS}
     WHERE tc.cliente_id = ? AND tc.estado <> 'cancelado'`,
    [cli.id]
  )
  trabajos.forEach(prepararTrabajo)

  const [visitas] = await pool.execute(
    `SELECT v.id, v.propiedad_id, v.fecha_solicitada, v.franja, v.hora, v.fecha_confirmada,
            v.franja_confirmada, v.estado, v.motivo, v.tecnico_asignado_id,
            p.nombre AS propiedad_nombre, h.nombre AS habitacion_nombre,
            tt.nombre AS tipo_trabajo, tt.icono, t.nombre AS tecnico_nombre, ${SQL_ACOMPANAN('visita', 'v.id')} AS acompanan
     FROM visitas_tecnicas v
     JOIN propiedades p ON p.id = v.propiedad_id
     LEFT JOIN habitaciones h ON h.id = v.habitacion_id
     LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id
     LEFT JOIN users t ON t.id = v.tecnico_asignado_id
     WHERE v.cliente_id = ? AND v.estado IN ('pendiente','confirmada')
       AND COALESCE(v.fecha_confirmada, v.fecha_solicitada) >= DATE(DATE_SUB(UTC_TIMESTAMP(), INTERVAL 3 HOUR))
     ORDER BY COALESCE(v.fecha_confirmada, v.fecha_solicitada) ASC
     LIMIT 10`,
    [cli.id]
  )

  const [elegir] = await pool.execute(
    `SELECT v.id, v.propiedad_id, v.motivo, p.nombre AS propiedad_nombre, tt.nombre AS tipo_trabajo FROM visitas_tecnicas v JOIN propiedades p ON p.id = v.propiedad_id
     LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id WHERE v.cliente_id = ? AND v.estado = 'reprogramar' ORDER BY v.id`, [cli.id])

  // Lo que necesita que el cliente haga algo: presupuestos para responder,
  // trabajos aprobados para agendar, garantías por vencer.
  const atencion = trabajos
    .filter(t => ['presupuestado', 'aprobado', 'reprogramar'].includes(t.estado) || t.garantia_estado === 'por_vencer')
    .slice(0, 10)

  // Mantenimientos que ya tocan y lo que falta pagar
  const hoy = hoyAR()
  const [mant] = await pool.query(`${SQL_MANT} WHERE p.cliente_id = ? AND p.activo = 1 AND m.estado = 'activo' AND m.proximo <= DATE_ADD(?, INTERVAL 15 DAY) ORDER BY m.proximo LIMIT 6`, [cli.id, hoy])
  const [cuentas] = await pool.query(`${SQL_CUENTA} WHERE t.cliente_id = ? AND t.cobro_cerrado = 0 AND t.estado IN (?)`, [cli.id, COBRABLE])
  const porPagar = cuentas.map(armarCuenta).filter(t => t.falta_sena > 0 || (t.estado === 'completado' && t.saldo > 0))
    .map(t => ({ id: t.id, titulo: t.titulo, lugar: t.lugar, estado: t.estado, total: t.total, saldo: t.saldo, falta_sena: t.falta_sena }))

  res.json({
    mantenimientos: mant.map(m => ({ id: m.id, que: queEs(m), icono: m.icono, lugar: m.lugar, propiedad_id: m.propiedad_id, habitacion_id: m.habitacion_id, tipo_trabajo_id: m.tipo_trabajo_id, proximo: m.proximo, ultimo: m.ultimo, cada_meses: m.cada_meses })),
    por_pagar: porPagar,
    por_firmar: await porFirmar(req.user.id),
    profesional: !!cli.profesional,
    lugares,
    totales: {
      lugares: lugares.length,
      en_curso: trabajos.filter(t => t.estado !== 'completado').length,
      garantias_vigentes: trabajos.filter(t => t.garantia_estado === 'vigente' || t.garantia_estado === 'por_vencer').length,
      por_vencer: trabajos.filter(t => t.garantia_estado === 'por_vencer').length,
      presupuestos: trabajos.filter(t => t.estado === 'presupuestado').length,
    },
    proximas_visitas: visitas,
    visitas_elegir: elegir,
    proximos_trabajos: trabajos.filter(t => t.estado === 'en_curso' || (t.estado === 'agendado' && String(t.fecha_inicio || '').slice(0, 10) >= hoyAR()))
      .sort((a, b) => String(a.fecha_inicio).localeCompare(String(b.fecha_inicio))).slice(0, 5),
    atencion,
  })
}

// GET /api/lugares/:id/panorama — todo lo de un lugar
export async function panoramaLugar(req, res) {
  const prop = await propiedadAccesible(pool, req.params.id, req.user)
  if (!prop || !prop.activo) return res.status(404).json({ error: 'Lugar no encontrado' })

  const [[ubicacion]] = await pool.execute(
    `SELECT z.nombre AS zona, l.nombre AS localidad
     FROM propiedades p
     LEFT JOIN zonas z ON z.id = p.zona_id
     LEFT JOIN localidades l ON l.id = p.localidad_id
     WHERE p.id = ?`,
    [prop.id]
  )

  const [habitaciones] = await pool.execute(
    `SELECT h.*,
            (SELECT COUNT(*) FROM entidades e WHERE e.habitacion_id = h.id AND e.activo = 1) AS equipos,
            (SELECT COUNT(*) FROM trabajos_cliente tc WHERE tc.habitacion_id = h.id AND tc.estado <> 'cancelado') AS trabajos,
            (SELECT COUNT(*) FROM trabajos_cliente tc WHERE tc.habitacion_id = h.id AND tc.estado = 'completado'
               AND tc.garantia_hasta >= CURDATE()) AS garantias_vigentes
     FROM habitaciones h
     WHERE h.propiedad_id = ? AND h.activo = 1
     ORDER BY h.orden, h.nombre`,
    [prop.id]
  )

  const [trabajos] = await pool.execute(
    `SELECT ${TRABAJO_COLS} FROM trabajos_cliente tc ${TRABAJO_JOINS}
     WHERE tc.propiedad_id = ? AND tc.estado <> 'cancelado'
     ORDER BY COALESCE(tc.fecha_fin, tc.created_at) DESC`,
    [prop.id]
  )
  trabajos.forEach(prepararTrabajo)

  const [equipos] = await pool.execute(
    `SELECT e.tipo_trabajo_id, COUNT(*) AS cantidad
     FROM entidades e WHERE e.propiedad_id = ? AND e.activo = 1
     GROUP BY e.tipo_trabajo_id`,
    [prop.id]
  )

  const [planos] = await pool.execute(
    `SELECT pl.id, pl.titulo, pl.tipo, pl.archivo_url, pl.es_pdf, pl.datos IS NOT NULL AS dibujado, pl.notas, pl.created_at,
            pl.habitacion_id, h.nombre AS habitacion_nombre, pl.trabajo_id
     FROM planos pl
     LEFT JOIN habitaciones h ON h.id = pl.habitacion_id
     WHERE pl.propiedad_id = ? AND pl.activo = 1 AND pl.visible_cliente = 1
     ORDER BY pl.created_at DESC`,
    [prop.id]
  )

  const [visitas] = await pool.execute(
    `SELECT v.id, v.fecha_solicitada, v.franja, v.hora, v.fecha_confirmada, v.franja_confirmada,
            v.estado, v.motivo, v.notas_cliente, v.tecnico_asignado_id,
            h.nombre AS habitacion_nombre, tt.nombre AS tipo_trabajo, tt.icono,
            t.nombre AS tecnico_nombre, ${SQL_ACOMPANAN('visita', 'v.id')} AS acompanan
     FROM visitas_tecnicas v
     LEFT JOIN habitaciones h ON h.id = v.habitacion_id
     LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id
     LEFT JOIN users t ON t.id = v.tecnico_asignado_id
     WHERE v.propiedad_id = ? AND v.estado IN ('pendiente','confirmada')
     ORDER BY COALESCE(v.fecha_confirmada, v.fecha_solicitada) ASC`,
    [prop.id]
  )

  // Categorías del lugar: las que tienen algo (trabajos o equipos)
  const [tipos] = await pool.execute(
    `SELECT id, nombre, icono FROM tipos_trabajo WHERE activo = 1 ORDER BY nombre`
  )
  const categorias = tipos.map(tp => {
    const delTipo = trabajos.filter(t => t.tipo_trabajo_id === tp.id)
    return {
      tipo_trabajo_id: tp.id,
      nombre: tp.nombre,
      icono: tp.icono || 'construct-outline',
      trabajos: delTipo.length,
      equipos: Number(equipos.find(e => e.tipo_trabajo_id === tp.id)?.cantidad || 0),
      garantias_vigentes: delTipo.filter(t => t.en_garantia).length,
      en_curso: delTipo.filter(t => t.estado !== 'completado').length,
    }
  }).filter(c => c.trabajos > 0 || c.equipos > 0)

  res.json({
    propiedad: {
      id: prop.id, nombre: prop.nombre, tipo: prop.tipo, direccion: prop.direccion,
      referencia: prop.referencia, foto_portada_url: prop.foto_portada_url,
      zona_id: prop.zona_id, localidad_id: prop.localidad_id, cliente_final_id: prop.cliente_final_id, principal: prop.principal ? 1 : 0,
      lat: prop.lat == null ? null : Number(prop.lat), lng: prop.lng == null ? null : Number(prop.lng),
      zona: ubicacion?.zona || null, localidad: ubicacion?.localidad || null,
    },
    habitaciones,
    categorias,
    planos,
    visitas,
    trabajos_en_curso: trabajos.filter(t => t.estado !== 'completado'),
    trabajos_recientes: trabajos.filter(t => t.estado === 'completado').slice(0, 5),
    totales: {
      trabajos: trabajos.length,
      garantias_vigentes: trabajos.filter(t => t.en_garantia).length,
      por_vencer: trabajos.filter(t => t.garantia_estado === 'por_vencer').length,
    },
  })
}

// GET /api/lugares/:id/categoria/:tipoId — una categoría dentro del lugar,
// habitación por habitación (con sus equipos y trabajos)
export async function categoriaLugar(req, res) {
  const prop = await propiedadAccesible(pool, req.params.id, req.user)
  if (!prop) return res.status(404).json({ error: 'Lugar no encontrado' })
  const tipoId = Number(req.params.tipoId) || null

  const [[tipo]] = await pool.execute(
    `SELECT id, nombre, icono, descripcion FROM tipos_trabajo WHERE id = ?`, [tipoId]
  )

  const [trabajos] = await pool.execute(
    `SELECT ${TRABAJO_COLS}, u.nombre AS tecnico_nombre
     FROM trabajos_cliente tc ${TRABAJO_JOINS}
     LEFT JOIN users u ON u.id = tc.tecnico_id
     WHERE tc.propiedad_id = ? AND tc.estado <> 'cancelado' AND tc.tipo_trabajo_id ${tipoId ? '= ?' : 'IS NULL'}
     ORDER BY COALESCE(tc.fecha_fin, tc.created_at) DESC`,
    tipoId ? [prop.id, tipoId] : [prop.id]
  )
  trabajos.forEach(prepararTrabajo)

  const [equipos] = await pool.execute(
    `SELECT e.id, e.nombre, e.foto_perfil_url, e.habitacion_id, h.nombre AS habitacion_nombre,
            st.nombre AS subtipo_trabajo
     FROM entidades e
     LEFT JOIN habitaciones h ON h.id = e.habitacion_id
     LEFT JOIN subtipos_trabajo st ON st.id = e.subtipo_trabajo_id
     WHERE e.propiedad_id = ? AND e.activo = 1 AND e.tipo_trabajo_id ${tipoId ? '= ?' : 'IS NULL'}
     ORDER BY h.nombre, e.nombre`,
    tipoId ? [prop.id, tipoId] : [prop.id]
  )

  // Agrupar por habitación
  const grupos = new Map()
  const grupo = (id, nombre) => {
    const clave = id || 0
    if (!grupos.has(clave)) grupos.set(clave, { habitacion_id: id || null, nombre: nombre || 'Todo el lugar', equipos: [], trabajos: [] })
    return grupos.get(clave)
  }
  equipos.forEach(e => grupo(e.habitacion_id, e.habitacion_nombre).equipos.push(e))
  trabajos.forEach(t => grupo(t.habitacion_id, t.habitacion_nombre).trabajos.push(t))

  const esElectrico = /electric|eléctric/i.test(tipo?.nombre || '')
  let planos = []
  if (esElectrico) {
    const [rows] = await pool.execute(
      `SELECT pl.id, pl.titulo, pl.archivo_url, pl.es_pdf, pl.datos IS NOT NULL AS dibujado, pl.created_at, h.nombre AS habitacion_nombre
       FROM planos pl LEFT JOIN habitaciones h ON h.id = pl.habitacion_id
       WHERE pl.propiedad_id = ? AND pl.activo = 1 AND pl.visible_cliente = 1 AND pl.tipo = 'electrico'
       ORDER BY pl.created_at DESC`,
      [prop.id]
    )
    planos = rows
  }

  res.json({
    propiedad: { id: prop.id, nombre: prop.nombre, tipo: prop.tipo },
    categoria: tipo || { id: null, nombre: 'Otros', icono: 'construct-outline' },
    es_electrico: esElectrico,
    habitaciones: [...grupos.values()],
    planos,
  })
}
