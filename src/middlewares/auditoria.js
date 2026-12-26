// src/middlewares/auditoria.js
// ─────────────────────────────────────────────────────────────────────────────
// Registro de cambios (dic 2026): todo lo que modifica alguien del equipo queda
// anotado con quién, cuándo, sobre qué y qué valor había antes. Lo ve solo el
// superadmin y no se puede borrar ni editar desde la app.
//   · Se saca una "foto" de lo que se va a tocar, se deja trabajar a la ruta y,
//     si salió bien, se guarda la diferencia. Si esto falla, el pedido sigue igual.
//   · Nunca guarda contraseñas, firmas, posiciones ni lo que se escribe en el chat.
//   · Ruta nueva: agregarla a REGLAS (o a SIN_ANOTAR). Si falta, igual se anota
//     como "Hizo un cambio" para que nada pase de largo.
// ─────────────────────────────────────────────────────────────────────────────
import { createHash } from 'node:crypto'
import pool from '../utils/db.js'
import { verifyJwt } from '../utils/jwt.js'
import { pesos } from '../utils/cobros.js'
import { notificar } from '../services/pushService.js'

const STAFF = ['superadmin', 'admin', 'tecnico', 'relevador']
export const MODULOS = { trabajos: 'Trabajos', visitas: 'Visitas', cobros: 'Cobros', presupuestos: 'Presupuestos', equipo: 'Equipos y pagos', clientes: 'Clientes y casas', usuarios: 'Usuarios', meli: 'Mercado Libre', ausencias: 'Ausencias', relevamientos: 'Relevamientos', planos: 'Planos', mantenimientos: 'Mantenimientos', precios: 'Precios', zonas: 'Zonas y ciudades', config: 'Configuración', chat: 'Mensajes', otros: 'Otros' }

// ── Cómo se escribe cada valor ───────────────────────────────────────────────
const corto = (v, n = 300) => { const t = String(v).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t }
const uno = async (sql, p) => (await pool.query(sql, p))[0][0] || null
const nombreEn = (tabla) => async (v) => (v ? (await uno(`SELECT nombre FROM ${tabla} WHERE id = ?`, [v]))?.nombre || `N° ${v}` : null)
const F = {
  $: (v) => (v == null ? null : pesos(v)), si: (v) => (v == null ? null : Number(v) ? 'Sí' : 'No'), pct: (v) => (v == null ? null : `${Number(v)} %`),
  dia: (v) => { if (!v) return null; const f = v instanceof Date ? v.toLocaleDateString('en-CA') : String(v).slice(0, 10); return f.split('-').reverse().join('/') },
  persona: nombreEn('users'), zona: nombreEn('zonas'), rubro: nombreEn('tipos_trabajo'), sub: nombreEn('subtipos_trabajo'), ciudad: nombreEn('localidades'), provincia: nombreEn('provincias'), cuarto: nombreEn('habitaciones'), final: nombreEn('clientes_finales'),
  horas: (v) => (v == null ? null : `${Number(v)} h`), min: (v) => (v == null ? null : `${Number(v)} min`), meses: (v) => (v == null ? null : `${Number(v)} meses`),
  estado: (v) => (v ? String(v).replace(/_/g, ' ') : null), rol: (v) => ({ superadmin: 'Admin general', admin: 'Admin', tecnico: 'Técnico', relevador: 'Relevador', user: 'Cliente' }[v] || v),
  // No se muestra el contenido, solo que cambió
  oculto: (v) => (v == null || v === '' ? null : `#${createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex').slice(0, 10)}`),
}
const OCULTO = (v) => /^#[0-9a-f]{10}$/.test(v || '')

// ── Qué se mira de cada tabla: [columna, nombre, formato] ────────────────────
const LUGAR = `p.nombre AS _lugar, COALESCE(cf.nombre, cu.nombre) AS _cliente`
const CASA = (col) => `LEFT JOIN propiedades p ON p.id = ${col} LEFT JOIN clientes c ON c.id = p.cliente_id LEFT JOIN users cu ON cu.id = c.user_id LEFT JOIN clientes_finales cf ON cf.id = p.cliente_final_id`
const conLugar = (r, que) => [que, r._lugar, r._cliente].filter(Boolean).join(' · ')
const TABLAS = {
  trabajo: { sql: `SELECT x.*, ${LUGAR} FROM trabajos_cliente x ${CASA('x.propiedad_id')} WHERE x.id = ?`, ref: 'trabajo', que: (r) => conLugar(r, r.titulo || `Trabajo ${r.id}`),
    campos: [['estado', 'Estado', 'estado'], ['tecnico_id', 'Encargado', 'persona'], ['titulo', 'Título'], ['descripcion', 'Detalle'], ['fecha_inicio', 'Fecha', 'dia'], ['fecha_fin', 'Terminado', 'dia'], ['horas_estimadas', 'Horas', 'horas'], ['tipo_trabajo_id', 'Rubro', 'rubro'], ['subtipo_trabajo_id', 'Tipo', 'sub'], ['notas_tecnico', 'Notas'], ['precio', 'Precio', '$'], ['cobro_cerrado', 'Cuenta cerrada', 'si'], ['garantia_hasta', 'Garantía hasta', 'dia'], ['motivo_reprogramacion', 'Motivo'], ['reparto_base', 'Monto a repartir', '$'], ['foto_portada_url', 'Foto', 'oculto'], ['fotos_adicionales', 'Más fotos', 'oculto']],
    extra: async (r) => { const t = await uno(`SELECT hora FROM turnos_agendados WHERE trabajo_id = ? AND estado <> 'cancelado' ORDER BY id DESC LIMIT 1`, [r.id]); return { Hora: t?.hora || null, ...(await equipo('trabajo', r.id)) } } },
  visita: { sql: `SELECT x.*, ${LUGAR}, tt.nombre AS _tipo FROM visitas_tecnicas x ${CASA('x.propiedad_id')} LEFT JOIN tipos_trabajo tt ON tt.id = x.tipo_trabajo_id WHERE x.id = ?`, ref: 'visita', que: (r) => conLugar(r, r._tipo ? `Visita: ${r._tipo}` : 'Visita técnica'),
    campos: [['estado', 'Estado', 'estado'], ['tecnico_asignado_id', 'Encargado', 'persona'], ['_dia', 'Fecha', 'dia'], ['hora', 'Hora'], ['franja_confirmada', 'Franja'], ['notas_admin', 'Notas'], ['notas_cliente', 'Pedido']], antes: (r) => { r._dia = r.fecha_confirmada || r.fecha_solicitada }, extra: (r) => equipo('visita', r.id) },
  usuario: { sql: `SELECT x.* FROM users x WHERE x.id = ?`, ref: 'usuario', que: (r) => r.nombre,
    campos: [['nombre', 'Nombre'], ['email', 'Mail'], ['telefono', 'Teléfono'], ['rol', 'Rol', 'rol'], ['activo', 'Cuenta activa', 'si'], ['password_hash', 'Contraseña', 'oculto'], ['ml_habilitado', 'Va a Mercado Libre', 'si'], ['recibe_clientes', 'Recibe trabajos', 'si'], ['hace_relevamientos', 'Hace relevamientos', 'si'], ['zona_base_id', 'Zona donde vive', 'zona']],
    extra: async (r) => ({ Zonas: await lista(`SELECT z.nombre FROM tecnico_zonas t JOIN zonas z ON z.id = t.zona_id WHERE t.tecnico_id = ? ORDER BY z.nombre`, [r.id]), Rubros: await lista(`SELECT tt.nombre FROM tecnico_especialidades e JOIN tipos_trabajo tt ON tt.id = e.tipo_trabajo_id WHERE e.tecnico_id = ? ORDER BY tt.nombre`, [r.id]) }) },
  cliente: { sql: `SELECT c.*, x.nombre, x.email, x.activo, x.password_hash, x.id AS id, c.telefono AS _tel FROM users x LEFT JOIN clientes c ON c.user_id = x.id WHERE x.id = ?`, ref: 'cliente', que: (r) => r.nombre,
    campos: [['nombre', 'Nombre'], ['email', 'Mail'], ['_tel', 'Teléfono'], ['documento', 'Documento', 'oculto'], ['activo', 'Cuenta activa', 'si'], ['password_hash', 'Contraseña', 'oculto'], ['sin_cuenta', 'Sin cuenta en la app', 'si'], ['profesional', 'Profesional', 'si'], ['rubro', 'Rubro'], ['descuento_mo', 'Descuento en mano de obra', 'pct'], ['adelanto', 'Adelanto', 'pct'], ['anticipacion_min', 'Días de anticipación'], ['ver_precios', 'Ve los precios', 'si'], ['tecnico_id', 'Técnico fijo', 'persona'], ['tecnico_solo', 'Solo ese técnico', 'si']] },
  casa: { sql: `SELECT x.*, cu.nombre AS _cliente FROM propiedades x JOIN clientes c ON c.id = x.cliente_id JOIN users cu ON cu.id = c.user_id WHERE x.id = ?`, ref: 'lugar', que: (r) => [r.nombre, r._cliente].filter(Boolean).join(' · '),
    campos: [['nombre', 'Nombre'], ['direccion', 'Dirección'], ['referencia', 'Referencia'], ['tipo', 'Tipo'], ['zona_id', 'Zona', 'zona'], ['localidad_id', 'Ciudad', 'ciudad'], ['cliente_final_id', 'Cliente final', 'final'], ['_punto', 'Ubicación en el mapa'], ['activo', 'Activa', 'si'], ['principal', 'Principal', 'si']], antes: (r) => { r._punto = r.lat == null ? null : `${Number(r.lat).toFixed(5)}, ${Number(r.lng).toFixed(5)}` } },
  final: { sql: `SELECT x.*, u.nombre AS _de FROM clientes_finales x JOIN clientes c ON c.id = x.profesional_id JOIN users u ON u.id = c.user_id WHERE x.id = ?`, que: (r) => `${r.nombre} (de ${r._de})`, campos: [['nombre', 'Nombre'], ['telefono', 'Teléfono'], ['notas', 'Notas'], ['activo', 'Activo', 'si']] },
  presupuesto: { sql: `SELECT x.* FROM presupuestos x WHERE x.id = ?`, ref: 'presupuesto', que: (r) => `Presupuesto N° ${r.numero}${r.cliente_nombre ? ` · ${r.cliente_nombre}` : ''}`,
    campos: [['estado', 'Estado', 'estado'], ['total', 'Total', '$'], ['subtotal_mano_obra', 'Mano de obra', '$'], ['subtotal_materiales', 'Materiales', '$'], ['incluir_materiales', 'Incluye materiales', 'si'], ['iva_porcentaje', 'IVA', 'pct'], ['solicitar_adelanto', 'Pide adelanto', 'si'], ['porcentaje_adelanto', 'Adelanto', 'pct'], ['cliente_nombre', 'Cliente'], ['cliente_telefono', 'Teléfono'], ['cliente_domicilio', 'Domicilio'], ['notas', 'Notas'], ['fecha', 'Fecha', 'dia'], ['mano_obra', 'Renglones de mano de obra', 'oculto'], ['materiales', 'Renglones de materiales', 'oculto']] },
  pago: { sql: `SELECT x.*, t.titulo AS _titulo, t.id AS _trabajo, ${LUGAR} FROM pagos x JOIN trabajos_cliente t ON t.id = x.trabajo_id ${CASA('t.propiedad_id')} WHERE x.id = ?`, ref: 'trabajo', refId: '_trabajo', que: (r) => conLugar(r, r._titulo), campos: [['monto', 'Monto', '$'], ['tipo', 'Tipo'], ['medio', 'Medio'], ['fecha', 'Fecha', 'dia'], ['nota', 'Nota'], ['anulado_el', 'Anulado', 'dia'], ['anulado_motivo', 'Motivo']] },
  gasto: { sql: `SELECT x.*, t.titulo AS _titulo, t.id AS _trabajo, ${LUGAR} FROM gastos_trabajo x JOIN trabajos_cliente t ON t.id = x.trabajo_id ${CASA('t.propiedad_id')} WHERE x.id = ?`, ref: 'trabajo', refId: '_trabajo', que: (r) => conLugar(r, r._titulo), campos: [['detalle', 'Compra'], ['monto', 'Monto', '$'], ['user_id', 'Quién compró', 'persona'], ['pago', 'Con qué plata', 'estado'], ['fecha', 'Fecha', 'dia'], ['foto_url', 'Foto del ticket', 'oculto'], ['anulado_el', 'Borrada', 'dia']] },
  fijo: { sql: `SELECT x.* FROM equipos_fijos x WHERE x.id = ?`, que: (r) => r.nombre, campos: [['nombre', 'Nombre'], ['encargado_id', 'Encargado', 'persona'], ['porcentaje', 'Porcentaje del encargado', 'pct'], ['en_visitas', 'También en visitas', 'si'], ['activo', 'En uso', 'si']], extra: async (r) => ({ Compañeros: await lista(`SELECT CONCAT(u.nombre, IF(m.porcentaje IS NULL, '', CONCAT(' (', 0 + m.porcentaje, ' %)'))) AS nombre FROM equipos_miembros m JOIN users u ON u.id = m.user_id WHERE m.equipo_id = ? ORDER BY u.nombre`, [r.id]) }) },
  meli: { sql: `SELECT x.*, u.nombre AS _quien FROM schedule_mercadolibre x JOIN users u ON u.id = x.tecnico_id WHERE x.id = ?`, que: (r) => r._quien, campos: [['_que', 'Día']], antes: (r) => { r._que = r.fecha ? `Extra: ${F.dia(r.fecha)}` : `Fijo: ${['', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes'][r.dia_semana]} de la semana ${r.semana_del_mes}` } },
  ausencia: { sql: `SELECT x.*, u.nombre AS _quien FROM solicitudes_ausencia x JOIN users u ON u.id = x.user_id WHERE x.id = ?`, que: (r) => `${r._quien}, del ${F.dia(r.fecha_desde)} al ${F.dia(r.fecha_hasta)}`, campos: [['estado', 'Estado', 'estado'], ['respuesta_admin', 'Respuesta'], ['fecha_desde', 'Desde', 'dia'], ['fecha_hasta', 'Hasta', 'dia']] },
  baja: { sql: `SELECT x.*, u.nombre AS _quien FROM solicitudes_baja x JOIN users u ON u.id = x.tecnico_id WHERE x.id = ?`, ref: (r) => r.tipo, refId: 'ref_id', que: (r) => `${r._quien}, ${r.tipo} N° ${r.ref_id}`, campos: [['estado', 'Estado', 'estado'], ['motivo', 'Motivo'], ['respuesta', 'Respuesta']] },
  relevamiento: { sql: `SELECT x.*, ${LUGAR} FROM relevamientos x JOIN visitas_tecnicas v ON v.id = x.visita_id ${CASA('v.propiedad_id')} WHERE x.id = ?`, ref: 'relevamiento', que: (r) => conLugar(r, `Relevamiento N° ${r.id}`), campos: [['estado', 'Estado', 'estado'], ['descripcion', 'Descripción'], ['horas_estimadas', 'Horas', 'horas'], ['tipo_trabajo_id', 'Rubro', 'rubro'], ['materiales_notas', 'Materiales'], ['herramientas', 'Herramientas'], ['notas_adicionales', 'Notas'], ['items', 'Renglones', 'oculto'], ['fotos_drive', 'Fotos', 'oculto']] },
  plano: { sql: `SELECT x.*, ${LUGAR} FROM planos x ${CASA('x.propiedad_id')} WHERE x.id = ?`, ref: 'plano', que: (r) => conLugar(r, r.titulo || `Plano ${r.id}`), campos: [['titulo', 'Título'], ['tipo', 'Tipo'], ['notas', 'Notas'], ['visible_cliente', 'Lo ve el cliente', 'si'], ['activo', 'Activo', 'si'], ['datos', 'Dibujo', 'oculto']] },
  mantenimiento: { sql: `SELECT x.*, ${LUGAR}, t.titulo AS _titulo FROM mantenimientos x ${CASA('x.propiedad_id')} LEFT JOIN trabajos_cliente t ON t.id = x.trabajo_id WHERE x.id = ?`, que: (r) => conLugar(r, r._titulo || 'Mantenimiento'), campos: [['cada_meses', 'Cada', 'meses'], ['proximo', 'Próximo', 'dia'], ['estado', 'Estado', 'estado'], ['avisar_solo', 'Avisa solo', 'si']] },
  cuarto: { sql: `SELECT x.*, ${LUGAR} FROM habitaciones x ${CASA('x.propiedad_id')} WHERE x.id = ?`, ref: 'lugar', refId: 'propiedad_id', que: (r) => conLugar(r, r.nombre), campos: [['nombre', 'Nombre'], ['tipo', 'Tipo'], ['piso', 'Piso'], ['notas', 'Notas'], ['activo', 'Activo', 'si']] },
  equipoCasa: { sql: `SELECT x.*, ${LUGAR} FROM entidades x ${CASA('x.propiedad_id')} WHERE x.id = ?`, ref: 'elemento', que: (r) => conLugar(r, r.nombre), campos: [['nombre', 'Nombre'], ['habitacion_id', 'Ambiente', 'cuarto'], ['tipo_trabajo_id', 'Rubro', 'rubro'], ['datos_tecnicos', 'Datos técnicos'], ['foto_perfil_url', 'Foto', 'oculto'], ['activo', 'Activo', 'si']] },
  ticket: { sql: `SELECT x.* FROM tickets x WHERE x.id = ?`, que: (r) => `${r.codigo} · ${r.titulo || ''}`, campos: [['estado', 'Estado', 'estado'], ['titulo', 'Título'], ['prioridad', 'Prioridad'], ['asignado_a', 'Asignado a'], ['fecha_subida', 'Fecha', 'dia'], ['motivo_fecha', 'Motivo de la fecha'], ['sitio', 'Sitio'], ['rubro', 'Rubro'], ['descripcion', 'Descripción'], ['notas', 'Notas']] },
  inventario: { sql: `SELECT x.* FROM ml_inventario x WHERE x.id = ?`, que: (r) => r.nombre, campos: [['nombre', 'Nombre'], ['cantidad', 'Cantidad'], ['activo', 'Activo', 'si']] },
  precio: { sql: `SELECT x.* FROM lista_precios x WHERE x.id = ?`, que: (r) => r.nombre, campos: [['nombre', 'Nombre'], ['precio', 'Precio', '$'], ['unidad', 'Unidad'], ['clase', 'Clase', 'estado'], ['minutos', 'Tiempo', 'min'], ['tipo_trabajo_id', 'Rubro', 'rubro'], ['activo', 'Activo', 'si']] },
  zona: { sql: `SELECT x.* FROM zonas x WHERE x.id = ?`, que: (r) => r.nombre, campos: [['nombre', 'Nombre'], ['descripcion', 'Descripción'], ['localidad_id', 'Ciudad', 'ciudad'], ['excluida', 'No vamos', 'si'], ['activo', 'Activa', 'si'], ['geo', 'Límite', 'oculto']] },
  ciudad: { sql: `SELECT x.* FROM localidades x WHERE x.id = ?`, que: (r) => r.nombre, campos: [['nombre', 'Nombre'], ['provincia_id', 'Provincia', 'provincia'], ['activo', 'Activa', 'si']] },
  provincia: { sql: `SELECT x.* FROM provincias x WHERE x.id = ?`, que: (r) => r.nombre, campos: [['nombre', 'Nombre'], ['activo', 'Activa', 'si']] },
  rubro: { sql: `SELECT x.* FROM tipos_trabajo x WHERE x.id = ?`, que: (r) => r.nombre, campos: [['nombre', 'Nombre'], ['descripcion', 'Descripción'], ['duracion_min', 'Duración', 'min'], ['activo', 'Activo', 'si']] },
  sub: { sql: `SELECT x.*, tt.nombre AS _tipo FROM subtipos_trabajo x JOIN tipos_trabajo tt ON tt.id = x.tipo_trabajo_id WHERE x.id = ?`, que: (r) => `${r._tipo}: ${r.nombre}`, campos: [['nombre', 'Nombre'], ['descripcion', 'Descripción'], ['garantia_meses', 'Garantía', 'meses'], ['mantenimiento_meses', 'Mantenimiento cada', 'meses'], ['duracion_min', 'Duración', 'min'], ['activo', 'Activo', 'si']] },
  chat: { sql: `SELECT x.*, u.nombre AS _con FROM chats x LEFT JOIN users u ON u.id = x.iniciado_por_id WHERE x.id = ?`, ref: 'chat', que: (r) => r.titulo || `Conversación con ${r._con || '—'}`, campos: [['estado', 'Estado', 'estado'], ['responsable_id', 'La atiende', 'persona']] },
}
const lista = async (sql, p) => (await pool.query(sql, p))[0].map(x => x.nombre).join(', ') || null
async function equipo(tipo, id) {
  const [l] = await pool.query(`SELECT u.nombre, e.acompana, e.porcentaje FROM equipo_trabajo e JOIN users u ON u.id = e.user_id WHERE e.tipo = ? AND e.ref_id = ? ORDER BY u.nombre`, [tipo, id])
  return { 'Quiénes acompañan': l.filter(x => x.acompana).map(x => x.nombre).join(', ') || null, ...(tipo === 'trabajo' ? { Reparto: l.filter(x => x.porcentaje != null).map(x => `${x.nombre} ${Number(x.porcentaje)} %`).join(', ') || null } : {}) }
}
/** { que, ref, ref_id, v: { campo: texto } } o null si no existe */
async function fila(nombre, id) {
  const t = TABLAS[nombre], r = id ? await uno(t.sql, [id]) : null
  if (!r) return null
  t.antes?.(r)
  const v = {}
  for (const [col, titulo, f] of t.campos) { const x = f ? await F[f](r[col]) : r[col]; v[titulo] = x == null || x === '' ? null : corto(typeof x === 'object' ? JSON.stringify(x) : x) }
  return { que: t.que(r), ref: typeof t.ref === 'function' ? t.ref(r) : t.ref || null, ref_id: t.ref ? r[t.refId || 'id'] : null, v: { ...v, ...(t.extra ? await t.extra(r) : {}) } }
}
const persona = async (id, v = {}) => { const u = await uno(`SELECT id, nombre FROM users WHERE id = ?`, [Number(id) || 0]); return u && { que: u.nombre, ref: 'usuario', ref_id: u.id, v } }
const personas = async (ids) => lista(`SELECT nombre FROM users WHERE id IN (?) ORDER BY nombre`, [[0, ...[].concat(ids || []).map(Number).filter(Boolean)]])

// ── Las que no salen de una sola fila ────────────────────────────────────────
const configuracion = async () => { const [l] = await pool.query(`SELECT clave, valor, descripcion FROM configuracion ORDER BY clave`), v = {}; for (const x of l) v[x.descripcion || x.clave] = x.clave === 'reparto_jefe_id' ? await F.persona(Number(x.valor)) : ['0', '1'].includes(x.valor) && !/min|horas|adelanto|iva$|dias|antes|tope|radio/.test(x.clave.replace('reparto_iva', 'si')) ? F.si(x.valor) : corto(x.valor) || null; return { que: 'Configuración general', v } }
const feriado = async (f) => { const r = await uno(`SELECT nombre, se_trabaja FROM feriados WHERE fecha = ?`, [f]); return r && { que: `${F.dia(f)} · ${r.nombre}`, v: { Nombre: r.nombre, 'Se trabaja': F.si(r.se_trabaja) } } }
const presente = async (id, fecha) => { const r = await uno(`SELECT presente FROM asistencias WHERE user_id = ? AND fecha = ?`, [id, fecha]); return persona(id, { [`Presente el ${F.dia(fecha)}`]: r ? F.si(r.presente) : 'No' }) }
const cobro = async (id) => { const f = await uno(`SELECT forma, monto, cada, con_parte FROM formas_cobro WHERE user_id = ? ORDER BY desde DESC LIMIT 1`, [Number(id) || 0]); return persona(id, { 'Cómo cobra': f?.forma === 'sueldo' ? `${pesos(f.monto)} por ${f.cada}${f.con_parte ? ' y su parte' : ''}` : 'Su parte de cada trabajo' }) }
const lotePago = async (lote) => { const r = await uno(`SELECT p.user_id, u.nombre, SUM(p.monto) AS total, MAX(p.medio) AS medio, COUNT(*) AS n, MAX(p.anulado_motivo) AS motivo, MAX(p.anulado_el) AS anulado FROM pagos_equipo p JOIN users u ON u.id = p.user_id WHERE p.lote = ? GROUP BY p.user_id, u.nombre`, [String(lote || '')]); return r && { que: r.nombre, ref: 'usuario', ref_id: r.user_id, v: { Monto: pesos(r.total), Medio: r.medio, Anulado: r.anulado ? 'Sí' : 'No', Motivo: r.motivo } } }
const deCasa = async (id) => { const r = await fila('casa', id); return r && { ...r, v: {} } }
const cambioEstado = (textos, si = 'Modificó') => ({ d, antes }) => { const e = d.find(x => x.campo === 'Estado'); return (e && antes && textos[e.despues]) || (d.some(x => x.campo === 'Encargado') && d.every(x => ['Encargado', 'Quiénes acompañan', 'Reparto'].includes(x.campo)) ? textos.reasignar : null) || si }

// ── Qué dice cada ruta. [método, ruta, módulo, qué hizo, opciones] ───────────
//   t: tabla de TABLAS · id: qué parámetro es (1 = el primero) · foto: a medida
//   nuevo: se crea (la foto sale con el id que devuelve) · siempre: aunque no cambie nada
//   ojo: importante, se le avisa en el momento al superadmin si lo hizo un admin
const nuevo = true, siempre = true, ojo = true
export const REGLAS = [
  ['POST', '/trabajos', 'trabajos', 'Creó un trabajo', { t: 'trabajo', nuevo }],
  ['PUT', '/trabajos/:id', 'trabajos', cambioEstado({ completado: 'Terminó el trabajo', cancelado: 'Canceló el trabajo', 'en curso': 'Empezó el trabajo', reasignar: 'Reasignó el trabajo' }, 'Modificó el trabajo'), { t: 'trabajo', ojo: (d) => d.some(x => x.campo === 'Estado' && x.despues === 'cancelado') }],
  ['POST', '/trabajos/:id/agendar', 'trabajos', 'Le dio turno al trabajo', { t: 'trabajo', siempre }], ['POST', '/trabajos/:id/cambiar-turno', 'trabajos', 'Cambió el turno del trabajo', { t: 'trabajo', siempre }],
  ['PATCH', '/trabajos/:id/reprogramar', 'trabajos', 'Pidió reprogramar el trabajo', { t: 'trabajo', siempre }], ['PATCH', '/trabajos/:id/habilitar-reprogramacion', 'trabajos', 'Habilitó que el cliente elija otro día', { t: 'trabajo', siempre }],
  ['PATCH', '/trabajos/:id/responder-presupuesto', 'trabajos', ({ req }) => (req.body?.aprobado ? 'Cargó que el cliente aprobó' : 'Cargó que el cliente no quiso'), { t: 'trabajo', siempre }],
  ['POST', '/trabajos/:id/conformidad', 'trabajos', 'Hizo firmar la conformidad', { t: 'trabajo', siempre }], ['POST', '/trabajos/:id/conformidad/pedir', 'trabajos', 'Le recordó al cliente que firme', { t: 'trabajo', siempre }],
  ['POST', '/turnos', 'trabajos', 'Le dio turno a un trabajo', { t: 'trabajo', de: (b) => b.trabajo_id, siempre }],
  ['PATCH', '/turnos/:id/estado', 'trabajos', 'Cambió el estado de un turno', { foto: async (r) => { const x = await uno(`SELECT trabajo_id, estado FROM turnos_agendados WHERE id = ?`, [r.p[0]]), f = x && await fila('trabajo', x.trabajo_id); return f && { ...f, v: { Turno: F.estado(x.estado), Estado: f.v.Estado } } } }],
  ['POST', '/visitas', 'visitas', 'Dio turno para una visita', { t: 'visita', nuevo }], ['POST', '/visitas/:id/elegir-turno', 'visitas', 'Cambió el turno de la visita', { t: 'visita', siempre }], ['POST', '/visitas/:id/pedir-otro-turno', 'visitas', 'Pidió que el cliente elija otro día', { t: 'visita', siempre }],
  ['PUT', '/visitas/:id', 'visitas', cambioEstado({ confirmada: 'Confirmó la visita', cancelada: 'Canceló la visita', realizada: 'Marcó la visita como hecha', reasignar: 'Reasignó la visita' }, 'Modificó la visita'), { t: 'visita', ojo: (d) => d.some(x => x.campo === 'Estado' && x.despues === 'cancelada') }],
  ['POST', '/cobros/trabajo/:id', 'cobros', 'Cargó un pago del cliente', { t: 'pago', nuevo }], ['DELETE', '/cobros/:id', 'cobros', 'Anuló un pago del cliente', { t: 'pago', ojo }],
  ['PUT', '/cobros/trabajo/:id', 'cobros', ({ d }) => (d.some(x => x.campo === 'Precio') ? 'Cambió el precio del trabajo' : d.some(x => x.campo === 'Cuenta cerrada' && x.despues === 'Sí') ? 'Cerró la cuenta sin cobrar más' : 'Reabrió la cuenta'), { t: 'trabajo', ojo }],
  ['POST', '/presupuestos', 'presupuestos', 'Creó un presupuesto', { t: 'presupuesto', nuevo }], ['PUT', '/presupuestos/:id', 'presupuestos', cambioEstado({ enviado: 'Envió el presupuesto', aprobado: 'Aprobó el presupuesto', rechazado: 'Rechazó el presupuesto' }, 'Modificó el presupuesto'), { t: 'presupuesto' }], ['DELETE', '/presupuestos/:id', 'presupuestos', 'Borró un presupuesto', { t: 'presupuesto', ojo }],
  ['POST', '/equipo/fijos', 'equipo', 'Creó un equipo fijo', { t: 'fijo', nuevo }], ['PUT', '/equipo/fijos/:id', 'equipo', 'Modificó un equipo fijo', { t: 'fijo' }], ['DELETE', '/equipo/fijos/:id', 'equipo', 'Borró un equipo fijo', { t: 'fijo' }],
  ['POST', '/equipo/pagos', 'equipo', 'Anotó un pago al equipo', { foto: (r) => lotePago(r.sale?.lote), nuevo, ojo }], ['DELETE', '/equipo/pagos/:lote', 'equipo', 'Anuló un pago al equipo', { foto: (r) => lotePago(r.p[0]), ojo }],
  ['DELETE', '/equipo/sueldos/cambios/:id', 'equipo', 'Borró un cambio de sueldo', { foto: async (r) => { const x = await uno(`SELECT user_id, desde, forma, monto, cada FROM formas_cobro WHERE id = ?`, [r.p[0]]); return x && persona(x.user_id, { Cambio: `Desde el ${F.dia(x.desde)}: ${x.forma === 'sueldo' ? `${pesos(x.monto)} por ${x.cada}` : 'reparto'}` }) } }],
  ['PUT', '/equipo/sueldos/:id/periodo', 'equipo', 'Cambió el sueldo de un período', { foto: async (r) => { const x = await uno(`SELECT monto, nota FROM sueldos_ajustes WHERE user_id = ? AND periodo = ?`, [r.p[0], String(r.req.body?.periodo || '')]); return persona(r.p[0], { [`Sueldo ${String(r.req.body?.periodo || '').slice(1)}`]: x ? pesos(x.monto) : 'Lo calculado', Nota: x?.nota || null }) } }],
  ['POST', '/equipo/sueldos/:id', 'equipo', 'Cambió cómo cobra', { foto: (r) => cobro(r.p[0]), siempre, dice: (b) => ({ 'Desde el': F.dia(b.desde) || 'hoy' }) }],
  ['DELETE', '/equipo/gastos/:id', 'equipo', 'Borró una compra', { t: 'gasto' }], ['POST', '/equipo/trabajo/:id/gastos', 'equipo', 'Cargó una compra', { t: 'gasto', nuevo }],
  ['POST', '/equipo/:tipo/:id/no-puedo', 'equipo', 'Avisó que no puede ir', { foto: (r) => fila(r.p[0] === 'visita' ? 'visita' : 'trabajo', r.p[1]), siempre, dice: (b) => ({ Motivo: b.motivo }) }],
  ['PUT', '/equipo/:tipo/:id', 'equipo', ({ d }) => (d.some(x => x.campo === 'Quiénes acompañan') ? 'Cambió quiénes van' : 'Cambió el reparto'), { foto: (r) => fila(r.p[0] === 'visita' ? 'visita' : 'trabajo', r.p[1]) }],
  ['POST', '/clientes', 'clientes', 'Cargó un cliente', { t: 'cliente', nuevo }], ['PUT', '/clientes/me/push-token', null], ['PUT', '/clientes/me', null],
  ['POST', '/clientes/me/propiedades', 'clientes', 'Cargó una casa', { t: 'casa', nuevo }], ['PUT', '/clientes/me/propiedades/:id/principal', 'clientes', 'Marcó la casa principal', { t: 'casa' }], ['PUT', '/clientes/me/propiedades/:id', 'clientes', 'Modificó una casa', { t: 'casa' }], ['DELETE', '/clientes/me/propiedades/:id', 'clientes', 'Borró una casa', { t: 'casa', ojo }],
  ['POST', '/clientes/me/finales', 'clientes', 'Cargó un cliente final', { t: 'final', nuevo }], ['PUT', '/clientes/me/finales/:id', 'clientes', 'Modificó un cliente final', { t: 'final' }], ['POST', '/clientes/:id/finales', 'clientes', 'Cargó un cliente final', { t: 'final', nuevo }], ['PUT', '/clientes/:id/finales/:final', 'clientes', 'Modificó un cliente final', { t: 'final', id: 2 }],
  ['POST', '/clientes/:id/propiedades', 'clientes', 'Cargó una casa', { t: 'casa', nuevo }], ['PUT', '/clientes/:id/tecnico', 'clientes', 'Cambió el técnico del cliente', { t: 'cliente' }], ['POST', '/clientes/:id/cuenta', 'clientes', 'Le creó la cuenta al cliente', { t: 'cliente', siempre }], ['PUT', '/clientes/:id', 'clientes', 'Modificó un cliente', { t: 'cliente' }],
  ['PUT', '/ubicacion/lugar/:id', 'clientes', 'Ubicó la casa en el mapa', { t: 'casa' }],
  ['POST', '/habitaciones/lote', 'clientes', 'Cargó ambientes', { foto: (r) => deCasa(r.req.body?.propiedad_id), siempre, dice: (b, s) => ({ Cantidad: s?.creadas }) }], ['POST', '/habitaciones', 'clientes', 'Cargó un ambiente', { t: 'cuarto', nuevo }], ['PUT', '/habitaciones/:id', 'clientes', 'Modificó un ambiente', { t: 'cuarto' }], ['DELETE', '/habitaciones/:id', 'clientes', 'Borró un ambiente', { t: 'cuarto' }],
  ['POST', '/entidades/upload-foto', null], ['POST', '/entidades/:id/qr', null], ['POST', '/entidades', 'clientes', 'Cargó un equipo de la casa', { t: 'equipoCasa', nuevo }], ['PUT', '/entidades/:id', 'clientes', 'Modificó un equipo de la casa', { t: 'equipoCasa' }], ['DELETE', '/entidades/:id', 'clientes', 'Borró un equipo de la casa', { t: 'equipoCasa', ojo }],
  ['POST', '/users', 'usuarios', 'Creó una cuenta', { t: 'usuario', nuevo, ojo }], ['PATCH', '/users/:id/trabajos', 'usuarios', 'Cambió qué trabajos recibe', { t: 'usuario' }], ['PUT', '/users/:id', 'usuarios', ({ d }) => (d.some(x => x.campo === 'Cuenta activa' && x.despues === 'No') ? 'Desactivó una cuenta' : d.some(x => x.campo === 'Rol') ? 'Cambió el rol' : 'Modificó una cuenta'), { t: 'usuario' }], ['DELETE', '/users/:id', 'usuarios', 'Borró una cuenta', { t: 'usuario' }],
  ['PUT', '/auth/perfil', 'usuarios', 'Modificó su perfil', { foto: (r) => fila('usuario', r.quien.id) }], ['POST', '/auth/cambiar-clave', 'usuarios', 'Cambió su contraseña', { foto: (r) => persona(r.quien.id), siempre }], ['POST', '/auth/register', null], ['POST', '/auth/register-cliente', null], ['POST', '/auth/login', null],
  ['PUT', '/firma-sello/:tipo', 'usuarios', ({ req }) => `Cambió su ${/sello/.test(req.originalUrl) ? 'sello' : 'firma'}`, { foto: (r) => persona(r.quien.id), siempre }], ['DELETE', '/firma-sello/:tipo', 'usuarios', ({ req }) => `Borró su ${/sello/.test(req.originalUrl) ? 'sello' : 'firma'}`, { foto: (r) => persona(r.quien.id), siempre }],
  ['PATCH', '/schedule-ml/habilitar/:id', 'meli', 'Cambió quién va a Mercado Libre', { t: 'usuario' }],
  ['POST', '/schedule-ml/mover', 'meli', ({ req }) => (req.body?.nueva_fecha ? 'Movió un día de Mercado Libre' : 'Sacó un día de Mercado Libre'), { foto: async (r) => ({ que: await personas(r.req.body?.tecnicos), v: {} }), siempre, dice: (b) => ({ 'Era el': F.dia(b.fecha), 'Pasó al': F.dia(b.nueva_fecha) || 'no van', Motivo: b.motivo }) }],
  ['POST', '/schedule-ml/volver', 'meli', 'Deshizo un día movido', { foto: (r) => persona(r.req.body?.tecnico_id), siempre, dice: (b) => ({ Día: F.dia(b.fecha) }) }], ['POST', '/schedule-ml', 'meli', 'Agregó un día de Mercado Libre', { t: 'meli', nuevo, dice: (b, s) => (s?.id ? {} : { Día: b.fecha ? F.dia(b.fecha) : `semana ${b.semana_del_mes}, día ${b.dia_semana}` }) }], ['DELETE', '/schedule-ml/:id', 'meli', 'Sacó un día de Mercado Libre', { t: 'meli' }],
  ['POST', '/asistencias/toggle', 'meli', 'Marcó la asistencia', { foto: (r) => presente(Number(r.req.body?.user_id) || r.quien.id, r.req.body?.fecha) }], ['PUT', '/asistencias/:id', 'meli', 'Cambió la asistencia', { foto: async (r) => { const x = await uno(`SELECT user_id, DATE_FORMAT(fecha, '%Y-%m-%d') AS f FROM asistencias WHERE id = ?`, [r.p[0]]); return x && presente(x.user_id, x.f) } }],
  ['POST', '/ml-inventario', 'meli', 'Agregó algo al inventario', { t: 'inventario', nuevo }], ['PATCH', '/ml-inventario/:id/cantidad', 'meli', 'Cambió la cantidad del inventario', { t: 'inventario' }], ['PUT', '/ml-inventario/:id', 'meli', 'Modificó el inventario', { t: 'inventario' }], ['DELETE', '/ml-inventario/:id', 'meli', 'Borró algo del inventario', { t: 'inventario' }],
  ['POST', '/tickets/:id/comentarios', 'meli', 'Comentó un ticket', { t: 'ticket', siempre }], ['DELETE', '/tickets/:id/comentarios/:cid', 'meli', 'Borró un comentario de un ticket', { t: 'ticket', siempre }], ['POST', '/tickets', 'meli', 'Cargó un ticket', { t: 'ticket', nuevo }], ['PUT', '/tickets/:id', 'meli', 'Modificó un ticket', { t: 'ticket' }], ['DELETE', '/tickets/:id', 'meli', 'Borró un ticket', { t: 'ticket', ojo }],
  ['POST', '/ausencias', 'ausencias', 'Cargó una ausencia', { t: 'ausencia', nuevo }], ['PATCH', '/ausencias/:id', 'ausencias', cambioEstado({ aprobada: 'Aprobó una ausencia', rechazada: 'Rechazó una ausencia' }, 'Respondió una ausencia'), { t: 'ausencia' }], ['DELETE', '/ausencias/:id', 'ausencias', 'Borró una ausencia', { t: 'ausencia' }],
  ['POST', '/solicitudes-baja', 'ausencias', 'Avisó que no puede ir', { t: 'baja', nuevo }], ['PATCH', '/solicitudes-baja/:id', 'ausencias', 'Respondió un pedido de no ir', { t: 'baja' }],
  ['POST', '/relevamientos/upload-foto', null], ['POST', '/relevamientos/estimar', null], ['POST', '/relevamientos', 'relevamientos', 'Cargó un relevamiento', { t: 'relevamiento', nuevo }], ['PUT', '/relevamientos/:id', 'relevamientos', 'Modificó un relevamiento', { t: 'relevamiento' }], ['DELETE', '/relevamientos/:id', 'relevamientos', 'Borró un relevamiento', { t: 'relevamiento', ojo }],
  ['POST', '/planos/dibujo', 'planos', 'Dibujó un plano', { t: 'plano', nuevo }], ['POST', '/planos', 'planos', 'Subió un plano', { t: 'plano', nuevo }], ['PUT', '/planos/:id', 'planos', 'Modificó un plano', { t: 'plano' }], ['DELETE', '/planos/:id', 'planos', 'Borró un plano', { t: 'plano', ojo }],
  ['POST', '/mantenimientos/:id/avisar', 'mantenimientos', 'Le avisó al cliente del mantenimiento', { t: 'mantenimiento', siempre }], ['POST', '/mantenimientos', 'mantenimientos', 'Programó un mantenimiento', { t: 'trabajo', de: (b) => b.trabajo_id, siempre, dice: (b) => ({ Cada: `${b.cada_meses} meses` }) }], ['PUT', '/mantenimientos/:id', 'mantenimientos', 'Modificó un mantenimiento', { t: 'mantenimiento' }],
  ['POST', '/precios/aumento', 'precios', 'Aumentó los precios', { siempre, dice: (b, s) => ({ Aumento: `${b.porcentaje} %`, Precios: s?.actualizados }) }], ['POST', '/precios', 'precios', 'Agregó un precio', { t: 'precio', nuevo }], ['PUT', '/precios/:id', 'precios', 'Cambió un precio', { t: 'precio' }], ['DELETE', '/precios/:id', 'precios', 'Borró un precio', { t: 'precio' }],
  ['POST', '/catalogo/zonas/varias', 'zonas', ({ req }) => (req.body?.excluida ? 'Marcó barrios donde no vamos' : 'Agregó barrios'), { siempre, dice: (b) => ({ Barrios: (b.zonas || []).map(z => z.nombre).join(', ') }) }], ['POST', '/catalogo/zonas', 'zonas', 'Creó una zona', { t: 'zona', nuevo }], ['PUT', '/catalogo/zonas/:id', 'zonas', 'Modificó una zona', { t: 'zona' }], ['DELETE', '/catalogo/zonas/:id', 'zonas', 'Borró una zona', { t: 'zona' }],
  ['POST', '/catalogo/localidades', 'zonas', 'Agregó una ciudad', { t: 'ciudad', nuevo }], ['PUT', '/catalogo/localidades/:id', 'zonas', 'Modificó una ciudad', { t: 'ciudad' }], ['DELETE', '/catalogo/localidades/:id', 'zonas', 'Borró una ciudad', { t: 'ciudad' }], ['POST', '/catalogo/provincias', 'zonas', 'Agregó una provincia', { t: 'provincia', nuevo }], ['PUT', '/catalogo/provincias/:id', 'zonas', 'Modificó una provincia', { t: 'provincia' }], ['DELETE', '/catalogo/provincias/:id', 'zonas', 'Borró una provincia', { t: 'provincia' }],
  ['PUT', '/catalogo/tecnico-zonas/:id', 'zonas', 'Cambió las zonas de un técnico', { t: 'usuario' }],
  ['POST', '/catalogo/tipos-trabajo', 'config', 'Creó un rubro', { t: 'rubro', nuevo }], ['PUT', '/catalogo/tipos-trabajo/:id', 'config', 'Modificó un rubro', { t: 'rubro' }], ['DELETE', '/catalogo/tipos-trabajo/:id', 'config', 'Borró un rubro', { t: 'rubro' }], ['POST', '/catalogo/subtipos/:id', 'config', 'Creó un tipo de trabajo', { t: 'sub', nuevo }], ['PUT', '/catalogo/subtipos/:id', 'config', 'Modificó un tipo de trabajo', { t: 'sub' }], ['DELETE', '/catalogo/subtipos/:id', 'config', 'Borró un tipo de trabajo', { t: 'sub' }],
  ['POST', '/configuracion/feriados', 'config', 'Agregó un feriado', { foto: (r) => feriado(r.req.body?.fecha) }], ['PATCH', '/configuracion/feriados/:f', 'config', 'Cambió un feriado', { foto: (r) => feriado(r.p[0]) }], ['DELETE', '/configuracion/feriados/:f', 'config', 'Borró un feriado', { foto: (r) => feriado(r.p[0]) }], ['PUT', '/configuracion', 'config', 'Cambió la configuración', { foto: configuracion }],
  ['POST', '/drive/subir', null], ['POST', '/drive/respaldo', 'config', 'Hizo una copia de seguridad', { siempre }], ['DELETE', '/drive', 'config', 'Desconectó Google Drive', { siempre }],
  ['PATCH', '/chat/:id/transferir', 'chat', 'Pasó una conversación a otro', { t: 'chat', siempre }], ['PATCH', '/chat/:id/cerrar', 'chat', 'Cerró una conversación', { t: 'chat', siempre }], ['POST', '/chat/:id/mensajes', null], ['POST', '/chat', 'chat', 'Abrió una conversación', { t: 'chat', nuevo }],
  // Lo personal y lo que pasa a cada rato no se anota
  ['POST', '/ocr', null], ['PUT', '/opiniones/favoritos/:id', null], ['POST', '/opiniones', null], ['PATCH', '/trabajos/:id/calificar', null], ['POST', '/trabajos/upload-foto', null], ['POST', '/turnos/notas', null], ['PUT', '/turnos/notas/:id', null], ['DELETE', '/turnos/notas/:id', null],
  ['POST', '/turnos/notificaciones/probar', null], ['PATCH', '/turnos/notificaciones/todas', null], ['PATCH', '/turnos/notificaciones/:id', null], ['POST', '/ubicacion/mia', null], ['POST', '/ubicacion/yendo', null], ['POST', '/ubicacion/motivo', null], ['POST', '/ubicacion/marca', null],
].map(([m, ruta, modulo, accion, op]) => ({ m, ruta, modulo, accion, op: op || {}, re: new RegExp(`^${ruta.replace(/:[a-zA-Z]+/g, '([^/]+)')}/?$`) }))

export function reglaDe(metodo, camino) {
  for (const r of REGLAS) { if (r.m !== metodo) continue; const x = r.re.exec(camino); if (x) return { ...r, p: x.slice(1).map(decodeURIComponent) } }
  return null
}

// Lo que cambió entre las dos fotos
function diferencia(a, b) {
  const claves = [...new Set([...Object.keys(a?.v || {}), ...Object.keys(b?.v || {})])], d = []
  for (const k of claves) {
    let x = a?.v[k] ?? null, y = b?.v[k] ?? null
    if (x === y) continue
    if (OCULTO(x) || OCULTO(y)) { y = y ? (x ? 'Cambió' : 'Se cargó') : 'Se borró'; x = null }
    d.push({ campo: k, antes: x, despues: y })
  }
  return d
}

export async function auditoria(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next()
  let r, quien, foto = null, antes = null
  try {
    const camino = req.path, regla = reglaDe(req.method, camino)
    if (regla && !regla.modulo) return next()
    const id = Number(verifyJwt(String(req.headers.authorization || '').slice(7)).userId) || 0
    quien = await uno(`SELECT id, nombre, rol FROM users WHERE id = ? AND activo = 1`, [id])
    if (!quien || !STAFF.includes(quien.rol)) return next()
    r = regla || { modulo: 'otros', accion: 'Hizo un cambio', op: { siempre: true, dice: () => ({ Ruta: `${req.method} ${corto(camino, 80)}` }) }, p: [] }
    const { op } = r
    foto = op.foto ? (sale) => op.foto({ req, p: r.p, quien, sale }) : op.t ? (sale) => fila(op.t, op.nuevo ? sale?.id : op.de ? op.de(req.body || {}) : r.p[(op.id || 1) - 1]) : null
    antes = foto && !op.nuevo ? await foto() : null
  } catch (e) { if (!/jwt|token/i.test(e.message)) console.error('[auditoria]', e.message); if (!r) return next() }

  let sale = null
  const json = res.json.bind(res)
  res.json = (dato) => { sale = dato; return json(dato) }
  res.on('finish', () => { if (res.statusCode < 400) anotar({ req, r, quien, foto, antes, sale }).catch(e => console.error('[auditoria]', req.method, req.path, e.message)) })
  next()
}

async function anotar({ req, r, quien, foto, antes, sale }) {
  const { op } = r, b = req.body || {}
  const despues = foto ? await foto(sale) : null, d = diferencia(antes, despues)
  for (const [campo, v] of Object.entries(op.dice?.(b, sale) || {})) if (v != null && v !== '') d.push({ campo, antes: null, despues: corto(v) })
  if (!d.length && !op.siempre && !op.nuevo) return                // guardó sin cambiar nada
  const de = despues || antes, accion = typeof r.accion === 'function' ? r.accion({ req, d, antes, despues }) : r.accion
  const cual = de?.que || null, importa = typeof op.ojo === 'function' ? op.ojo(d) : !!op.ojo
  await pool.query(`INSERT INTO auditoria (user_id, nombre, rol, modulo, accion, objeto, ref_tipo, ref_id, cambios, importante, creado) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
    [quien.id, quien.nombre, quien.rol, r.modulo, corto(accion, 120), cual ? corto(cual, 250) : null, de?.ref || null, Number(de?.ref_id) || null, d.length ? JSON.stringify(d.slice(0, 40)) : null, importa ? 1 : 0])
  if (!importa || quien.rol !== 'admin') return
  const c = await uno(`SELECT valor FROM configuracion WHERE clave = 'avisar_cambios'`)
  if (c?.valor === '0') return
  const [sa] = await pool.query(`SELECT id FROM users WHERE rol = 'superadmin' AND activo = 1`), detalle = d.filter(x => x.antes || x.despues).slice(0, 2).map(x => `${x.campo}: ${x.antes && x.despues ? `${corto(x.antes, 60)} → ${corto(x.despues, 60)}` : corto(x.despues || x.antes, 60)}`).join('. ')
  for (const s of sa) await notificar(s.id, `${quien.nombre}: ${accion.charAt(0).toLowerCase()}${accion.slice(1)}`, [cual, detalle].filter(Boolean).join('. ').slice(0, 240) || 'Mirá el detalle en Cambios.', 'cambios', null).catch(() => {})
}

/** Dos años alcanzan para revisar; más atrás solo ocupa lugar */
export const olvidarCambios = () => pool.query(`DELETE FROM auditoria WHERE creado < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 2 YEAR)`)
