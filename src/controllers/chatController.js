// src/controllers/chatController.js
import pool from '../utils/db.js'
import { notificar, notificarAdmins } from '../services/pushService.js'

// ── Helpers de permisos ────────────────────────────────────────────────────
function puedeVer(chat, user) {
  if (user.rol === 'superadmin') return true
  if (chat.iniciado_por_id === user.id) return true
  if (chat.responsable_id === user.id) return true
  // 'soporte' y 'equipo' sin tomar todavía van a la cola de admin/superadmin
  if (user.rol === 'admin' && ['soporte', 'equipo'].includes(chat.tipo)) return true
  return false
}

function puedeEscribir(chat, user) {
  return puedeVer(chat, user)
}

function puedeGestionar(chat, user) {
  // transferir / cerrar: el responsable actual, admin o superadmin
  return user.rol === 'admin' || user.rol === 'superadmin' || chat.responsable_id === user.id
}

// ── LISTAR ─────────────────────────────────────────────────────────────────
export async function listChats(req, res) {
  let sql = `
    SELECT c.*,
           u1.nombre as iniciador_nombre, u1.rol as iniciador_rol,
           u2.nombre as responsable_nombre, u2.rol as responsable_rol,
           p.nombre as propiedad_nombre,
           cu.nombre as cliente_nombre,
           tk.codigo as ticket_codigo, tk.titulo as ticket_titulo, tj.titulo as trabajo_titulo,
           (SELECT mensaje FROM chat_mensajes m WHERE m.chat_id = c.id ORDER BY m.id DESC LIMIT 1) as ultimo_mensaje,
           (SELECT autor_id FROM chat_mensajes m WHERE m.chat_id = c.id ORDER BY m.id DESC LIMIT 1) as ultimo_autor_id,
           (SELECT created_at FROM chat_mensajes m WHERE m.chat_id = c.id ORDER BY m.id DESC LIMIT 1) as ultimo_mensaje_at,
           (SELECT COUNT(*) FROM chat_mensajes m WHERE m.chat_id = c.id) as total_mensajes
    FROM chats c
    JOIN users u1 ON u1.id = c.iniciado_por_id
    LEFT JOIN users u2 ON u2.id = c.responsable_id
    LEFT JOIN visitas_tecnicas v ON v.id = c.visita_id
    LEFT JOIN trabajos_cliente tw ON tw.id = c.trabajo_id
    LEFT JOIN propiedades p ON p.id = COALESCE(v.propiedad_id, tw.propiedad_id)
    LEFT JOIN clientes cl ON cl.id = COALESCE(v.cliente_id, tw.cliente_id)
    LEFT JOIN users cu ON cu.id = cl.user_id
    LEFT JOIN tickets tk ON tk.id = c.ticket_id
    LEFT JOIN trabajos_cliente tj ON tj.id = c.trabajo_id
    WHERE 1=1`
  const params = []

  if (req.user.rol === 'superadmin') {
    // ve todo, sin filtro adicional
  } else if (req.user.rol === 'admin') {
    sql += ' AND (c.tipo IN ("soporte", "equipo") OR c.responsable_id = ?)'
    params.push(req.user.id)
  } else {
    // cliente, técnico, relevador: solo lo propio
    sql += ' AND (c.iniciado_por_id = ? OR c.responsable_id = ?)'
    params.push(req.user.id, req.user.id)
  }

  sql += ' ORDER BY c.updated_at DESC'
  const [rows] = await pool.execute(sql, params)
  res.json(rows)
}

// ── DETALLE ────────────────────────────────────────────────────────────────
export async function getChat(req, res) {
  const [[chat]] = await pool.execute(
    `SELECT c.*,
            u1.nombre as iniciador_nombre, u1.rol as iniciador_rol,
            u2.nombre as responsable_nombre, u2.rol as responsable_rol,
            p.nombre as propiedad_nombre, p.direccion,
            cu.nombre as cliente_nombre,
            tk.codigo as ticket_codigo, tk.titulo as ticket_titulo
     FROM chats c
     JOIN users u1 ON u1.id = c.iniciado_por_id
     LEFT JOIN users u2 ON u2.id = c.responsable_id
     LEFT JOIN visitas_tecnicas v ON v.id = c.visita_id
     LEFT JOIN propiedades p ON p.id = v.propiedad_id
     LEFT JOIN clientes cl ON cl.id = v.cliente_id
     LEFT JOIN users cu ON cu.id = cl.user_id
     LEFT JOIN tickets tk ON tk.id = c.ticket_id
    LEFT JOIN trabajos_cliente tj ON tj.id = c.trabajo_id
     WHERE c.id = ?`,
    [req.params.id]
  )
  if (!chat) return res.status(404).json({ error: 'No encontrado' })
  if (!puedeVer(chat, req.user)) return res.status(403).json({ error: 'Sin permisos' })
  res.json(chat)
}

// ── MENSAJES ───────────────────────────────────────────────────────────────
export async function getMensajes(req, res) {
  const [[chat]] = await pool.execute(`SELECT * FROM chats WHERE id = ?`, [req.params.id])
  if (!chat) return res.status(404).json({ error: 'No encontrado' })
  if (!puedeVer(chat, req.user)) return res.status(403).json({ error: 'Sin permisos' })

  const { since, despues_de } = req.query   // despues_de: último id visto (dos mensajes pueden caer en el mismo segundo)
  let sql = `SELECT m.*, u.nombre as autor_nombre, u.rol as autor_rol
             FROM chat_mensajes m
             JOIN users u ON u.id = m.autor_id
             WHERE m.chat_id = ?`
  const params = [req.params.id]
  if (Number(despues_de)) { sql += ' AND m.id > ?'; params.push(Number(despues_de)) }
  else if (since) { sql += ' AND m.created_at > ?'; params.push(since) }
  sql += ' ORDER BY m.created_at ASC, m.id ASC'

  const [rows] = await pool.execute(sql, params)
  res.json(rows)
}

// ── CREAR CHAT ─────────────────────────────────────────────────────────────
export async function crearChat(req, res) {
  const { mensaje, visita_id, ticket_id, trabajo_id, destino, para_id } = req.body
  let { tipo } = req.body

  if (!mensaje?.trim()) return res.status(400).json({ error: 'El mensaje es requerido' })

  let responsableId = null
  let visitaIdFinal = null
  let ticketIdFinal = null

  let trabajoIdFinal = null
  const equipo = ['tecnico', 'relevador', 'admin', 'superadmin'].includes(req.user.rol), admin = ['admin', 'superadmin'].includes(req.user.rol)

  if (equipo && trabajo_id) {
    // Sobre un trabajo activo: a administración o al cliente
    const [[t]] = await pool.execute(`SELECT t.id, t.tecnico_id, c.user_id FROM trabajos_cliente t JOIN clientes c ON c.id = t.cliente_id WHERE t.id = ?`, [trabajo_id])
    if (!t || (!admin && t.tecnico_id !== req.user.id)) return res.status(404).json({ error: 'No tenés ese trabajo' })
    trabajoIdFinal = t.id
    const aQuien = destino === 'cliente' ? t.user_id : destino === 'tecnico' && admin ? t.tecnico_id : null
    if (destino && destino !== 'admin' && !aQuien) return res.status(400).json({ error: 'Ese trabajo todavía no tiene técnico' })
    tipo = destino === 'cliente' ? 'tecnico' : 'equipo'
    responsableId = aQuien
  } else if (admin && visita_id && ['cliente', 'tecnico'].includes(destino)) {
    const [[v]] = await pool.execute(`SELECT v.id, v.tecnico_asignado_id, c.user_id FROM visitas_tecnicas v JOIN clientes c ON c.id = v.cliente_id WHERE v.id = ?`, [visita_id])
    responsableId = destino === 'cliente' ? v?.user_id : v?.tecnico_asignado_id
    if (!responsableId) return res.status(400).json({ error: v ? 'Esa visita todavía no tiene técnico' : 'Visita no encontrada' })
    visitaIdFinal = v.id; tipo = destino === 'cliente' ? 'tecnico' : 'equipo'
  } else if (admin && Number(para_id)) {
    // Administración le escribe a alguien del equipo
    const [[u]] = await pool.execute(`SELECT id FROM users WHERE id = ? AND activo = 1 AND rol <> 'user'`, [Number(para_id)])
    if (!u || u.id === req.user.id) return res.status(404).json({ error: 'No encontramos a esa persona' })
    responsableId = u.id; tipo = 'equipo'
  } else if (req.user.rol === 'user') {
    // Cliente: 'soporte' (va a la cola) o 'tecnico' (sobre una visita con técnico ya asignado)
    if (tipo === 'tecnico') {
      if (!visita_id) return res.status(400).json({ error: 'visita_id es requerido para chatear con el técnico' })
      const [[visita]] = await pool.execute(
        `SELECT v.*, c.user_id FROM visitas_tecnicas v
         JOIN clientes c ON c.id = v.cliente_id WHERE v.id = ?`,
        [visita_id]
      )
      if (!visita) return res.status(404).json({ error: 'Visita no encontrada' })
      if (visita.user_id !== req.user.id) return res.status(403).json({ error: 'Sin permisos' })
      if (!visita.tecnico_asignado_id) return res.status(400).json({ error: 'Esta visita todavía no tiene técnico asignado' })
      responsableId = visita.tecnico_asignado_id
      visitaIdFinal = visita_id
    } else {
      tipo = 'soporte'
    }
  } else if (['tecnico', 'relevador'].includes(req.user.rol)) {
    if (tipo === 'equipo') {
      // Consulta de equipo: SIEMPRE vinculada a una visita (cliente) o a un
      // ticket interno — nunca queda "suelta". El destino puede ser el
      // propio cliente de esa visita, o la cola de admin/superadmin.
      if (visita_id) {
        const [[visita]] = await pool.execute(
          `SELECT v.*, c.user_id
           FROM visitas_tecnicas v
           JOIN clientes c ON c.id = v.cliente_id
           WHERE v.id = ?`,
          [visita_id]
        )
        if (!visita) return res.status(404).json({ error: 'Visita no encontrada' })
        visitaIdFinal = visita_id

        if (destino === 'cliente') {
          if (visita.tecnico_asignado_id !== req.user.id) {
            return res.status(403).json({ error: 'Solo podés escribirle al cliente de una visita que tengas asignada' })
          }
          if (!visita.user_id) return res.status(400).json({ error: 'Este cliente todavía no tiene cuenta habilitada en la app' })
          responsableId = visita.user_id
          tipo          = 'tecnico' // misma categoría que el chat cliente↔técnico sobre esa visita
        } else {
          responsableId = null // a la cola de admin/superadmin
        }
      } else if (ticket_id) {
        const [[ticket]] = await pool.execute(`SELECT id FROM tickets WHERE id = ?`, [ticket_id])
        if (!ticket) return res.status(404).json({ error: 'Ticket no encontrado' })
        ticketIdFinal  = ticket_id
        responsableId  = null
      } else {
        return res.status(400).json({ error: 'Elegí a qué visita o ticket se refiere la consulta de equipo' })
      }
    } else {
      tipo = 'soporte' // consulta general con soporte, sin vincular a nada puntual
    }
  } else {
    // admin/superadmin creando un chat
    if (tipo === 'equipo' && (visita_id || ticket_id)) {
      if (visita_id) visitaIdFinal = visita_id
      if (ticket_id) ticketIdFinal = ticket_id
      responsableId = null
    } else {
      tipo          = 'soporte'
      responsableId = req.user.id
    }
  }

  // El "titulo" ya no se arma acá en un idioma fijo — el front lo arma con
  // lang + los datos crudos (cliente_nombre, propiedad_nombre, ticket_*)
  // que ya vienen en la respuesta de listChats/getChat, igual que hace con
  // el resto de los textos de la UI.
  const [r] = await pool.execute(
    `INSERT INTO chats (iniciado_por_id, responsable_id, tipo, visita_id, ticket_id, trabajo_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [req.user.id, responsableId, tipo, visitaIdFinal, ticketIdFinal, trabajoIdFinal]
  )
  const chatId = r.insertId

  await pool.execute(
    `INSERT INTO chat_mensajes (chat_id, autor_id, mensaje) VALUES (?, ?, ?)`,
    [chatId, req.user.id, mensaje.trim()]
  )

  if (responsableId) {
    await notificar(responsableId, 'Nuevo mensaje', `${req.user.nombre}: ${mensaje.trim()}`, 'chat', chatId)
  } else {
    const titulo = tipo === 'equipo' ? 'Nueva consulta de equipo' : 'Nueva consulta de soporte'
    await notificarAdmins(titulo, `${req.user.nombre}: ${mensaje.trim()}`, 'chat', chatId)
  }

  res.status(201).json({ id: chatId, ok: true })
}

// ── ENVIAR MENSAJE ─────────────────────────────────────────────────────────
// GET /api/chat/activos — clientes con algo en curso, para escribir sobre eso.
// El técnico ve lo suyo; administración, todo.
export async function listarActivos(req, res) {
  if (req.user.rol === 'user') return res.status(403).json({ error: 'Sin permisos' })
  const mio = ['tecnico', 'relevador'].includes(req.user.rol), p = mio ? [req.user.id] : []
  const [v] = await pool.query(
    `SELECT 'visita' AS tipo, v.id AS ref_id, u.nombre AS cliente, p.nombre AS lugar, COALESCE(tt.nombre, 'Visita técnica') AS titulo, COALESCE(v.fecha_confirmada, v.fecha_solicitada) AS fecha, v.estado, t.nombre AS tecnico
     FROM visitas_tecnicas v JOIN propiedades p ON p.id = v.propiedad_id JOIN clientes c ON c.id = v.cliente_id JOIN users u ON u.id = c.user_id LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id LEFT JOIN users t ON t.id = v.tecnico_asignado_id
     WHERE v.estado IN ('pendiente', 'confirmada', 'reprogramar') AND COALESCE(v.fecha_confirmada, v.fecha_solicitada) >= DATE_SUB(CURDATE(), INTERVAL 15 DAY)${mio ? ' AND v.tecnico_asignado_id = ?' : ''}`, p)
  const [j] = await pool.query(
    `SELECT 'trabajo' AS tipo, tc.id AS ref_id, u.nombre AS cliente, p.nombre AS lugar, tc.titulo, tc.fecha_inicio AS fecha, tc.estado, t.nombre AS tecnico
     FROM trabajos_cliente tc JOIN propiedades p ON p.id = tc.propiedad_id JOIN clientes c ON c.id = tc.cliente_id JOIN users u ON u.id = c.user_id LEFT JOIN users t ON t.id = tc.tecnico_id
     WHERE tc.estado IN ('presupuestado', 'aprobado', 'agendado', 'en_curso', 'reprogramar')${mio ? ' AND tc.tecnico_id = ?' : ''}`, p)
  res.json([...j, ...v].sort((a, b) => a.cliente.localeCompare(b.cliente) || String(a.fecha || '9').localeCompare(String(b.fecha || '9'))))
}

export async function enviarMensaje(req, res) {
  const { mensaje } = req.body
  if (!mensaje?.trim()) return res.status(400).json({ error: 'El mensaje es requerido' })

  const [[chat]] = await pool.execute(`SELECT * FROM chats WHERE id = ?`, [req.params.id])
  if (!chat) return res.status(404).json({ error: 'No encontrado' })
  if (!puedeEscribir(chat, req.user)) return res.status(403).json({ error: 'Sin permisos' })
  if (chat.estado === 'cerrado') return res.status(400).json({ error: 'Esta conversación está cerrada' })

  // Si nadie tomó el caso todavía y responde un admin/superadmin, queda asignado
  if (!chat.responsable_id && ['admin', 'superadmin'].includes(req.user.rol)) {
    await pool.execute(`UPDATE chats SET responsable_id = ? WHERE id = ?`, [req.user.id, chat.id])
    chat.responsable_id = req.user.id
  }

  await pool.execute(
    `INSERT INTO chat_mensajes (chat_id, autor_id, mensaje) VALUES (?, ?, ?)`,
    [chat.id, req.user.id, mensaje.trim()]
  )
  await pool.execute(`UPDATE chats SET updated_at = NOW() WHERE id = ?`, [chat.id])

  // Notificar a los demás participantes (no al autor)
  const destinatarios = new Set([chat.iniciado_por_id, chat.responsable_id])
  destinatarios.delete(req.user.id)
  destinatarios.delete(null)
  await Promise.all(
    [...destinatarios].map(uid => notificar(uid, 'Nuevo mensaje', `${req.user.nombre}: ${mensaje.trim()}`, 'chat', chat.id))
  )

  res.status(201).json({ ok: true })
}

// ── TRANSFERIR (derivar a otro responsable, ej. soporte → superadmin) ─────
export async function transferirChat(req, res) {
  const { nuevo_responsable_id } = req.body
  if (!nuevo_responsable_id) return res.status(400).json({ error: 'nuevo_responsable_id es requerido' })

  const [[chat]] = await pool.execute(`SELECT * FROM chats WHERE id = ?`, [req.params.id])
  if (!chat) return res.status(404).json({ error: 'No encontrado' })
  if (!puedeGestionar(chat, req.user)) return res.status(403).json({ error: 'Sin permisos' })

  const [[nuevo]] = await pool.execute(
    `SELECT id, nombre, rol FROM users WHERE id = ? AND activo = 1`, [nuevo_responsable_id]
  )
  if (!nuevo) return res.status(404).json({ error: 'Usuario destino no encontrado' })
  if (!['admin', 'superadmin', 'tecnico', 'relevador'].includes(nuevo.rol)) {
    return res.status(400).json({ error: 'El destino debe ser staff (admin, superadmin, técnico o relevador)' })
  }

  await pool.execute(`UPDATE chats SET responsable_id = ? WHERE id = ?`, [nuevo_responsable_id, chat.id])
  await notificar(nuevo_responsable_id, 'Te derivaron una conversación', `${req.user.nombre} te derivó una conversación.`, 'chat', chat.id)

  res.json({ ok: true })
}

// ── CERRAR ─────────────────────────────────────────────────────────────────
export async function cerrarChat(req, res) {
  const [[chat]] = await pool.execute(`SELECT * FROM chats WHERE id = ?`, [req.params.id])
  if (!chat) return res.status(404).json({ error: 'No encontrado' })
  if (!puedeGestionar(chat, req.user)) return res.status(403).json({ error: 'Sin permisos' })

  await pool.execute(`UPDATE chats SET estado = 'cerrado', closed_at = NOW() WHERE id = ?`, [chat.id])

  if (chat.iniciado_por_id !== req.user.id) {
    await notificar(chat.iniciado_por_id, 'Conversación cerrada', 'Tu conversación de soporte fue marcada como resuelta.', 'chat', chat.id)
  }

  res.json({ ok: true })
}
