// src/routes/entidades.js
import { Router } from 'express'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import { upload } from '../middlewares/upload.js'
import { optimizarSubida } from '../utils/archivos.js'
import { rejectLargeUploads } from '../middlewares/security.js'
import {
  listEntidades, getEntidad, createEntidad,
  updateEntidad, deleteEntidad, uploadFotoEntidad,
  qrEntidad, buscarPorQR,
} from '../controllers/entidadesController.js'

const r = Router()
const admin = requireRole('admin', 'superadmin')
const staff = requireRole('admin', 'superadmin', 'tecnico', 'relevador')

r.post  ('/upload-foto', requireAuth, staff, rejectLargeUploads, upload.single('foto'), optimizarSubida(), uploadFotoEntidad)

// Etiquetas con QR: el técnico la genera; staff o el dueño la pueden escanear
r.get   ('/qr/:token', requireAuth, buscarPorQR)
r.post  ('/:id/qr',    requireAuth, staff, qrEntidad)

r.get   ('/',     requireAuth, listEntidades)   // cliente y staff necesitan verlas
r.get   ('/:id',  requireAuth, getEntidad)
r.post  ('/',     requireAuth, staff, createEntidad)
r.put   ('/:id',  requireAuth, staff, updateEntidad)
r.delete('/:id',  requireAuth, admin, deleteEntidad)

export default r
