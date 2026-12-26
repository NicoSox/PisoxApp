import 'express-async-errors'
import express from 'express'
import cors    from 'cors'
import morgan  from 'morgan'
import path    from 'path'
import fs      from 'fs'
import { fileURLToPath } from 'url'

// Rutas existentes
import ticketsRouter       from './routes/tickets.js'
import authRouter          from './routes/auth.js'
import usersRouter         from './routes/users.js'
import ocrRouter           from './routes/ocr.js'
import presupuestosRouter  from './routes/presupuestosRouter.js'
import asistenciasRouter   from './routes/asistenciasRouter.js'

// Rutas nuevas — sistema de clientes
import catalogoRouter      from './routes/catalogo.js'
import scheduleMLRouter    from './routes/scheduleML.js'
import inventarioMLRouter  from './routes/inventarioML.js'
import clientesRouter      from './routes/clientes.js'
import visitasRouter       from './routes/visitas.js'
import relevamientosRouter from './routes/relevamientos.js'
import trabajosRouter      from './routes/trabajos.js'
import turnosRouter        from './routes/turnos.js'
import configuracionRouter from './routes/configuracion.js'
import chatRouter          from './routes/chat.js'
import ausenciasRouter     from './routes/ausencias.js'
import entidadesRouter     from './routes/entidades-routes.js'
import habitacionesRouter  from './routes/habitaciones.js'
import lugaresRouter       from './routes/lugares.js'
import planosRouter        from './routes/planos.js'
import firmaSelloRouter    from './routes/firmaSello.js'
import solicitudesBajaRouter from './routes/solicitudesBaja.js'
import opinionesRouter     from './routes/opiniones.js'
import preciosRouter       from './routes/preciosRouter.js'
import ubicacionRouter     from './routes/ubicacion.js'
import driveRouter         from './routes/drive.js'
import legalRouter         from './routes/legal.js'
import cobrosRouter        from './routes/cobros.js'
import equipoRouter        from './routes/equipo.js'
import mantenimientosRouter from './routes/mantenimientos.js'
import { unaVez }          from './middlewares/unaVez.js'
import { auditoria }       from './middlewares/auditoria.js'
import auditoriaRouter     from './routes/auditoria.js'
import { servirDeDrive, miniatura } from './utils/archivos.js'

import { comprimir }       from './middlewares/comprimir.js'
import { errorHandler }    from './middlewares/errorHandler.js'
import { rejectLargeUploads, securityHeaders, simpleRateLimit } from './middlewares/security.js'
import { requireAuth }     from './middlewares/auth.js'

const __dirname    = path.dirname(fileURLToPath(import.meta.url))
const UPLOAD_DIR   = process.env.UPLOAD_DIR || 'uploads'
const DEBUG        = process.env.DEBUG === 'true'
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173'

// Aceptar múltiples orígenes (app admin + app cliente)
const allowedOrigins = [
  FRONTEND_URL,
  process.env.FRONTEND_CLIENT_URL || 'http://localhost:5174',
  // Expo Go y APKs hacen requests desde null origin — permitirlo
].filter(Boolean)

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true })

const app = express()

app.use(cors({
  origin: (origin, cb) => {
    // Permitir requests sin origin (APK, Postman, etc.)
    if (!origin) return cb(null, true)
    if (allowedOrigins.includes(origin)) return cb(null, true)
    cb(new Error(`CORS bloqueado: ${origin}`))
  },
  credentials: true,
}))

if (DEBUG) app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'))
app.use(securityHeaders)
app.use(comprimir)
// Las fotos no cuentan para el límite: una pantalla puede pedir muchas juntas
app.use((req, res, next) => (req.method === 'GET' && req.path.startsWith(`/${UPLOAD_DIR}/`) ? next() : simpleRateLimit(req, res, next)))
// 3 MB: la firma y el sello de los certificados viajan como imagen en el JSON
app.use(express.json({ limit: '3mb' }))
app.use(express.urlencoded({ extended: true, limit: '3mb' }))

// Un pedido que se repite por mala señal no se carga dos veces
app.use('/api', unaVez)
// Queda anotado qué cambió cada uno del equipo (después de unaVez: lo repetido no se anota dos veces)
app.use('/api', auditoria)

// Servir imágenes guardadas
// Los nombres no se repiten, así que el teléfono puede guardarlos y no volver a bajarlos.
// Lo que ya no está en el disco se trae de Google Drive.
app.use(`/${UPLOAD_DIR}`, miniatura, express.static(path.resolve(UPLOAD_DIR), { maxAge: '365d', immutable: true }), servirDeDrive)

// ── Rutas públicas ────────────────────────────────────────────────────────────
app.get('/', (_req, res) =>
  res.json({ ok: true, service: 'Pisox API' })
)
app.use('/api/auth', authRouter)
app.use(legalRouter)        // /empresa y /privacidad

// ── Rutas existentes (requieren auth) ────────────────────────────────────────
app.use('/api/users',        requireAuth, usersRouter)
app.use('/api/tickets',      requireAuth, ticketsRouter)
app.use('/api/ocr',          requireAuth, rejectLargeUploads, ocrRouter)
app.use('/api/presupuestos', requireAuth, presupuestosRouter)
app.use('/api/asistencias',  requireAuth, asistenciasRouter)

// ── Rutas nuevas — sistema de clientes ───────────────────────────────────────
app.use('/api/catalogo',      catalogoRouter)       // auth dentro de cada ruta
app.use('/api/schedule-ml',   scheduleMLRouter)
app.use('/api/ml-inventario', inventarioMLRouter)
app.use('/api/clientes',      clientesRouter)
app.use('/api/visitas',       requireAuth, visitasRouter)
app.use('/api/relevamientos', requireAuth, relevamientosRouter)
app.use('/api/trabajos',      requireAuth, trabajosRouter)
app.use('/api/turnos',        requireAuth, turnosRouter)
app.use('/api/configuracion', configuracionRouter)
app.use('/api/chat',          chatRouter) // requireAuth ya aplicado dentro de cada ruta
app.use('/api/ausencias',     ausenciasRouter) // requireAuth ya aplicado dentro de cada ruta

// ── Lugares del cliente: habitaciones, equipos, planos, garantías ───────────
// (entidades existía pero no estaba montado: la app del cliente recibía 404)
app.use('/api/entidades',     entidadesRouter)
app.use('/api/habitaciones',  habitacionesRouter)
app.use('/api/lugares',       lugaresRouter)
app.use('/api/planos',        planosRouter)
app.use('/api/firma-sello',   firmaSelloRouter)
// El técnico pide no hacer una visita/trabajo; administración responde
app.use('/api/solicitudes-baja', requireAuth, solicitudesBajaRouter)
app.use('/api/opiniones',        requireAuth, opinionesRouter)
app.use('/api/precios',          requireAuth, preciosRouter)
// GPS: posición de los técnicos, llegadas y mapa del día
app.use('/api/drive',            driveRouter)
app.use('/api/ubicacion',        requireAuth, ubicacionRouter)
app.use('/api/cobros',           requireAuth, cobrosRouter)
app.use('/api/mantenimientos',   requireAuth, mantenimientosRouter)
app.use('/api/equipo',           requireAuth, equipoRouter)
app.use('/api/auditoria',        requireAuth, auditoriaRouter)

app.get('/api/health', (_req, res) =>
  res.json({ status: 'ok', ts: new Date().toISOString() })
)

// Error handler siempre al final
app.use(errorHandler)
export default app
