import { createHash } from 'node:crypto'
import jwt from 'jsonwebtoken'

const JWT_SECRET = process.env.JWT_SECRET
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d'

if (!JWT_SECRET) {
  throw new Error('JWT_SECRET no está configurado. Definilo en tu .env antes de arrancar el servidor.')
}

export function signJwt(payload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN })
}

// Ata la sesión a la contraseña: si cambia, las sesiones abiertas dejan de servir
export const selloClave = (hash) => createHash('sha256').update(String(hash)).digest('base64url').slice(0, 12)

export function verifyJwt(token) {
  return jwt.verify(token, JWT_SECRET)
}