import { Router } from 'express'
import { login, me, register, registerCliente, cambiarClave } from '../controllers/authController.js'
import { requireAuth } from '../middlewares/auth.js'

const router = Router()

router.post('/register', register)
router.post('/register-cliente', registerCliente)
router.post('/login', login)
router.get('/me', requireAuth, me)
router.post('/cambiar-clave', requireAuth, cambiarClave)

export default router