// src/routes/catalogo.js
import { Router } from 'express'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import {
  listProvincias, createProvincia, updateProvincia,
  listLocalidades, createLocalidad, updateLocalidad, deleteLocalidad, deleteProvincia,
  verificarCobertura, buscarEnMapa, barriosDeCiudad, crearVariasZonas,
  listZonas, listCobertura, createZona, updateZona, deleteZona,
  listTiposTrabajo, createTipoTrabajo, updateTipoTrabajo, deleteTipoTrabajo,
  createSubtipo, updateSubtipo, deleteSubtipo,
  getTecnicoZonas, setTecnicoZonas,
} from '../controllers/catalogoController.js'

const r = Router()
// Lo que hace a la empresa (zonas, provincias, rubros) lo configura solo
// superadmin; el admin es supervisor y trabaja dentro de esos límites.
const super_ = requireRole('superadmin')

// Provincias
r.get   ('/provincias',          requireAuth, listProvincias)
r.post  ('/provincias',          requireAuth, super_, createProvincia)
r.put   ('/provincias/:id',      requireAuth, super_, updateProvincia)

// Localidades
r.get   ('/localidades',         requireAuth, listLocalidades)
r.post  ('/localidades',         requireAuth, super_, createLocalidad)

r.put   ('/localidades/:id',     requireAuth, super_, updateLocalidad)
r.delete('/localidades/:id',     requireAuth, super_, deleteLocalidad)
r.delete('/provincias/:id',      requireAuth, super_, deleteProvincia)

// Mapa: límites reales (OpenStreetMap) y ¿llegamos a este punto?
r.get   ('/cobertura/verificar', requireAuth, verificarCobertura)
r.get   ('/mapa/buscar',         requireAuth, super_, buscarEnMapa)
r.get   ('/mapa/barrios',        requireAuth, super_, barriosDeCiudad)

// Zonas
r.post  ('/zonas/varias',        requireAuth, super_, crearVariasZonas)
r.get   ('/zonas',               requireAuth, listZonas)
r.get   ('/cobertura',           requireAuth, listCobertura)
r.post  ('/zonas',               requireAuth, super_, createZona)
r.put   ('/zonas/:id',           requireAuth, super_, updateZona)
r.delete('/zonas/:id',           requireAuth, super_, deleteZona)

// Tipos de trabajo
r.get   ('/tipos-trabajo',       requireAuth, listTiposTrabajo)
r.post  ('/tipos-trabajo',       requireAuth, super_, createTipoTrabajo)
r.put   ('/tipos-trabajo/:id',   requireAuth, super_, updateTipoTrabajo)
r.delete('/tipos-trabajo/:id',   requireAuth, super_, deleteTipoTrabajo)

// Subtipos
r.post  ('/subtipos/:id',        requireAuth, super_, createSubtipo)
r.put   ('/subtipos/:id',        requireAuth, super_, updateSubtipo)
r.delete('/subtipos/:id',        requireAuth, super_, deleteSubtipo)

// Técnico → Zonas
r.get   ('/tecnico-zonas/:tecnicoId',  requireAuth, getTecnicoZonas)
r.put   ('/tecnico-zonas/:tecnicoId',  requireAuth, super_, setTecnicoZonas)

export default r
