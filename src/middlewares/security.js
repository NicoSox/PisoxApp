const WINDOW_MS = 60 * 1000
const MAX_REQUESTS_PER_WINDOW = 240
// Lo que las apps piden solas (avisos, próximo trabajo, posición) tiene su propio
// cupo: si una versión vieja se pone a repetirlo, no le frena lo que la persona toca.
const MAX_AUTOMATICO = 40
const AUTOMATICO = [
  ['GET', /^\/api\/turnos\/notificaciones\/?$/],
  ['GET', /^\/api\/ubicacion\/proximo\/?$/],
  ['POST', /^\/api\/ubicacion\/mia\/?$/],
  ['PUT', /^\/api\/clientes\/me\/push-token\/?$/],
]
// Entrar o registrarse, por IP: detrás del proxy la pueden compartir varios
const MAX_ENTRAR = 120

const requestBuckets = new Map()

function getClientKey(req) {
  // Con sesión, el límite es por usuario: detrás del proxy del hosting todos
  // pueden llegar con la misma IP. Entrar o registrarse sigue siendo por IP.
  const token = req.headers.authorization
  if (token && !req.path.startsWith('/api/auth')) return `t:${token.slice(-40)}`
  return req.ip || req.connection?.remoteAddress || 'unknown'
}

// Las sesiones que ya no se usan no quedan ocupando memoria
setInterval(() => {
  const now = Date.now()
  for (const [k, b] of requestBuckets) if (now - b.startedAt > WINDOW_MS) requestBuckets.delete(k)
}, 5 * WINDOW_MS).unref?.()

function cleanupBucket(clientKey, now) {
  const bucket = requestBuckets.get(clientKey)
  if (!bucket) return null

  if (now - bucket.startedAt > WINDOW_MS) {
    requestBuckets.delete(clientKey)
    return null
  }

  return bucket
}

export function securityHeaders(_req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  next()
}

export function simpleRateLimit(req, res, next) {
  const now = Date.now()
  const solo = AUTOMATICO.some(([m, r]) => m === req.method && r.test(req.path))
  const clientKey = `${solo ? 'auto:' : ''}${getClientKey(req)}`
  const tope = solo ? MAX_AUTOMATICO : req.path.startsWith('/api/auth') ? MAX_ENTRAR : MAX_REQUESTS_PER_WINDOW
  const bucket = cleanupBucket(clientKey, now)

  if (!bucket) {
    requestBuckets.set(clientKey, { startedAt: now, count: 1 })
    return next()
  }

  bucket.count += 1

  if (bucket.count > tope) {
    res.setHeader('Retry-After', Math.ceil((bucket.startedAt + WINDOW_MS - now) / 1000))
    return res.status(429).json({ error: 'Demasiadas solicitudes. Esperá un minuto y probá de nuevo.' })
  }

  next()
}

export function requireApiKey(req, res, next) {
  const expectedKey = process.env.APP_API_KEY

  if (!expectedKey) {
    return next()
  }

  const providedKey = req.headers['x-api-key']
  if (!providedKey || providedKey !== expectedKey) {
    return res.status(401).json({ error: 'No autorizado' })
  }

  next()
}

export function rejectLargeUploads(req, res, next) {
  const limitMb = Number(process.env.MAX_UPLOAD_MB || 8)
  const header = req.headers['content-length']

  if (!header) return next()

  const sizeBytes = Number(header)
  if (Number.isNaN(sizeBytes)) return next()

  if (sizeBytes > limitMb * 1024 * 1024) {
    return res.status(413).json({ error: `Archivo demasiado grande. Máximo ${limitMb} MB.` })
  }

  next()
}