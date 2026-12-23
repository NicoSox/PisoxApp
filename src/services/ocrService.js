/**
 * ocrService.js
 * ─────────────
 * OCR optimizado para capturas de pantalla de sistema web.
 * Las capturas ya tienen texto nítido — no necesitan preprocesado agresivo.
 */

import fs   from 'fs/promises'
import path from 'path'
import { v4 as uuid }   from 'uuid'
import sharp            from 'sharp'
import { registrar }    from '../utils/archivos.js'
import Tesseract        from 'tesseract.js'

const UPLOAD_DIR = process.env.UPLOAD_DIR || 'uploads'
await fs.mkdir(UPLOAD_DIR, { recursive: true })


// ── 1. Escalar imagen si es pequeña ──────────────────────────────────────────
async function scaleIfNeeded(inputPath) {
  const { width, height } = await sharp(inputPath).metadata()
  console.log(`[OCR] Imagen original: ${width}x${height}px`)

  // Si es angosta o pequeña, agrandar (al doble, máx. 2400 px) — SIN recortar altura.
  // La fecha del mail ("Mié 09/12/2026 19:25") viene en letra chica: a tamaño
  // normal el OCR la lee mal (2028, 1925...); al doble la lee bien.
  if (width < 1600) {
    const outPath = path.join(UPLOAD_DIR, `scaled_${uuid()}.png`)
    await sharp(inputPath)
      .resize({ width: Math.min(width * 2, 2400), withoutEnlargement: false })
      .png()
      .toFile(outPath)
    return outPath
  }
  return null
}


// ── 2. Guardar imagen optimizada para cards ───────────────────────────────────
async function saveOptimized(inputPath, prefix = 'ticket') {
  const filename = `${prefix}_${uuid()}.webp`
  const outPath  = path.join(UPLOAD_DIR, filename)
  await sharp(inputPath)
    // Antes quedaba en 480 px y no se podía leer al abrirla
    .rotate()
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 82 })
    .toFile(outPath)
  await registrar(filename).catch(() => {})
  return `/${UPLOAD_DIR}/${filename}`
}


// ── 3. Tesseract — PSM 6 (bloque único); PSM 3 (automático) para pantallas a dos columnas ──
// La pantalla de solicitudes "SOL-xxxxxxxx" tiene dos columnas: con PSM 6 se mezclan
// y se pierden campos, así que si se detecta ese formato se vuelve a leer con PSM 3.
const PATRON_SOLICITUD = /\bSOL\s*[-–]?\s*\d{6,12}\b/i

async function runTesseract(imagePath) {
  const worker = await Tesseract.createWorker('spa', 1, {
    logger: () => {},
  })

  const leer = async (psm) => {
    await worker.setParameters({
      tessedit_pageseg_mode: psm,
      preserve_interword_spaces: '1',
    })
    const { data } = await worker.recognize(imagePath)
    return { text: data.text.trim(), confianza: Math.round(data.confidence) }
  }

  try {
    const lectura = await leer('6')
    if (PATRON_SOLICITUD.test(lectura.text)) {
      console.log('[OCR] Formato pantalla de solicitud (SOL-): releyendo con PSM 3')
      const auto = await leer('3')
      if (PATRON_SOLICITUD.test(auto.text)) return auto
    }
    return lectura
  } finally {
    await worker.terminate()
  }
}


// ── 4. Normalizar texto — unifica variaciones de comillas y caracteres ─────────
function normalizeText(text) {
  return text
    // Comillas tipográficas → estándar
    .replace(/[\u201C\u201D\u201E\u201F\u00AB\u00BB]/g, '"')
    // Comillas escapadas → estándar
    .replace(/\\"/g, '"')
    // Comillas simples tipográficas → estándar
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    // Pipes alternativos → |
    .replace(/[│┃❙]/g, '|')
    // Guiones decorativos → espacio
    .replace(/[—–─]+/g, ' ')
    // Múltiples espacios → uno
    .replace(/[ \t]{2,}/g, ' ')
    // Limpiar líneas con solo ruido (solo símbolos no alfanuméricos)
    .split('\n')
    .filter(line => /[a-zA-Z0-9áéíóúüñÁÉÍÓÚÜÑ]/.test(line))
    .join('\n')
}


// ── 5. Formatos nuevos de Mercado Libre ───────────────────────────────────────
// A) Mail: INSIDE CS | Ticket "99807735" aprobado por Mantenimiento | Tucumán (STU1)
//          ... se notifica al proveedor asignado para su gestión.  "<pedido>"
// B) Pantalla de solicitud: SOL-99807604 · Tucumán (STU1)  Abierto
//          RESUMEN DE LA SOLICITUD / <pedido> / Área / Macroproceso / <área> / Criticidad ...

const LARGO_TITULO = 100

// El título es el mismo pedido, cortado en una palabra si es largo.
function tituloDesde(descripcion) {
  if (!descripcion) return null
  if (descripcion.length <= LARGO_TITULO) return descripcion
  const corte = descripcion.lastIndexOf(' ', LARGO_TITULO)
  return descripcion.slice(0, corte > 40 ? corte : LARGO_TITULO).trim() + '…'
}

// "Tucumán (STUI)" → "Tucumán (STU1)": el OCR suele leer el 1 final del sitio como I o l.
function limpiarSitio(s) {
  if (!s) return null
  return s.replace(/\(\s*([A-Z]{2,4})[Il|]\s*\)/g, '($11)').replace(/\s{2,}/g, ' ').trim() || null
}

function prioridadDesde(palabra) {
  if (!palabra) return null
  const p = palabra.toLowerCase()
  if (p.startsWith('baj')) return 'Baja'
  if (p.startsWith('med') || p.startsWith('mec')) return 'Media'   // "Mecia": error típico del OCR
  if (p.startsWith('alt')) return 'Alta'
  if (p.startsWith('cr'))  return 'Crítica'
  return null
}

function parseMailAprobado(text) {
  const r = {}

  const cod = text.match(/Ticket\s*"?'?\s*(\d{6,12})\s*"?'?\s*aprobad/i)
  if (cod) r.codigo = cod[1]

  const sitio = text.match(/aprobad[oa]\s+por\s+Mantenimiento\s*\|\s*([^|\n]+)/i)
  if (sitio) r.sitio = limpiarSitio(sitio[1].replace(/^["'\s]+|["'\s]+$/g, ''))

  // El pedido es el texto entre comillas que sigue a "...para su gestión".
  let pedido = null
  const idx = text.search(/para\s+su\s+gesti[oó]n/i)
  if (idx >= 0) {
    const resto = text.slice(idx).split('\n').slice(1).join(' ')
    const m = resto.match(/"([^"]{3,})"/) || resto.match(/"([^"]{3,})$/)
    pedido = m ? m[1] : resto
  }
  // Si no está esa frase, el texto entre comillas más largo (que no sea el número).
  if (!pedido || pedido.trim().length < 4) {
    const citas = [...text.matchAll(/"([^"]{8,})"/g)].map(m => m[1]).filter(c => !/^\s*\d+\s*$/.test(c))
    pedido = citas.sort((a, b) => b.length - a.length)[0] || null
  }
  if (pedido) {
    const limpio = pedido.replace(/\s{2,}/g, ' ').replace(/^["'\s]+|["'\s|]+$/g, '').trim()
    if (limpio.length > 3) {
      r.descripcion = limpio
      r.titulo      = tituloDesde(limpio)
    }
  }
  return r
}

// Restos de la columna derecha que el OCR pega en la misma línea que el pedido.
function sacarColumnaDerecha(linea) {
  return linea
    .replace(/\s*CLASIFICACI[OÓ]N\s+DE\s+MANTENIMIENTO.*$/i, '')
    .replace(/\s*Criticidad\s+asignada\s+a\s+la\s+orden.*$/i, '')
    .replace(/\s*(?:Baja|Media|Mecia|Alta)\s*\/\s*\S+\s*$/i, '')
    .trim()
}

// Línea "real" de texto: al menos dos palabras de 3 o más letras.
const esTexto = (l) => (l.match(/[A-Za-zÁÉÍÓÚáéíóúÑñÜü]{3,}/g) || []).length >= 2

function parsePantallaSolicitud(text) {
  const r = {}

  const cod = text.match(/\bSOL\s*-?\s*(\d{6,12})\b/i)
  if (cod) r.codigo = cod[1]

  const sitio = text.match(/\bSOL\s*-?\s*\d{6,12}[^A-Za-zÁÉÍÓÚáéíóúÑñ\n]*([A-Za-zÁÉÍÓÚáéíóúÑñ .]+?\(\s*[A-Z0-9Il|]{3,6}\s*\))/)
  if (sitio) r.sitio = limpiarSitio(sitio[1])

  const lineas = text.split('\n')

  // Pedido: las líneas que siguen a "RESUMEN DE LA SOLICITUD" hasta "Área / Macroproceso"
  // o hasta la primera línea que ya es ruido de la foto adjunta.
  const iRes = lineas.findIndex(l => /RESUMEN\s+DE\s+LA\s+SOLICITUD/i.test(l))
  if (iRes >= 0) {
    const partes = []
    for (const l of lineas.slice(iRes + 1, iRes + 8)) {
      if (/[ÁA]rea\s*\/\s*Macroproceso|Abrir\s+evidencia/i.test(l)) break
      const limpia = sacarColumnaDerecha(l)
      if (!limpia) continue
      if (!esTexto(limpia)) { if (partes.length) break; else continue }
      partes.push(limpia)
    }
    const pedido = partes.join(' ').replace(/\s{2,}/g, ' ').trim()
    if (pedido.length > 3) {
      r.descripcion = pedido
      r.titulo      = tituloDesde(pedido)
    }
  }

  // Rubro: la línea que sigue a "Área / Macroproceso".
  const iArea = lineas.findIndex(l => /[ÁA]rea\s*\/\s*Macroproceso/i.test(l))
  if (iArea >= 0) {
    const sig = lineas.slice(iArea + 1).find(l => esTexto(l))
    if (sig) r.rubro = sacarColumnaDerecha(sig) || null
  }

  // Prioridad: "Criticidad asignada a la orden" → "Media / Crítica" (se toma la primera palabra).
  const crit = text.match(/Criticidad\s+asignada\s+a\s+la\s+orden[\s\S]{0,60}?\b(Baja|Media|Mecia|Alta)\b/i)
    || text.match(/Prioridad\s*:\s*(Baja|Media|Mecia|Alta|Cr[ií]tica)/i)
  if (crit) r.prioridad = prioridadDesde(crit[1])

  return r
}


// ── Fecha del ticket ──────────────────────────────────────────────────────────
// Busca dd/mm/aaaa (con hora hh:mm opcional, como en el mail "Mié 09/12/2026 19:25").
// Se descarta si es una fecha imposible, futura o de hace más de un año
// (casi siempre es un error de lectura): en ese caso la carga la persona.
function hoyArgentina() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' })
}

function extraerFecha(text) {
  const hoy = hoyArgentina()
  const haceUnAnio = `${Number(hoy.slice(0, 4)) - 1}${hoy.slice(4)}`
  const patron = /(?:\b(?:Lun|Mar|Mi[eé]|Jue|Vie|S[aá]b|Dom)\.?\s+)?\b(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(20\d{2})(?:\s+(\d{1,2})\s*:\s*(\d{2}))?/gi
  for (const m of text.matchAll(patron)) {
    const [, d, mes, a, hh, mm] = m
    const dia = Number(d), mesN = Number(mes), anio = Number(a)
    const fecha = new Date(Date.UTC(anio, mesN - 1, dia))
    if (fecha.getUTCDate() !== dia || fecha.getUTCMonth() !== mesN - 1) continue
    const iso = `${a}-${String(mesN).padStart(2, '0')}-${String(dia).padStart(2, '0')}`
    if (iso > hoy || iso < haceUnAnio) continue
    let hora = null
    if (hh != null && Number(hh) < 24 && Number(mm) < 60) hora = `${String(Number(hh)).padStart(2, '0')}:${mm}`
    return { fecha_ticket: iso, hora_ticket: hora }
  }
  return {}
}


// ── 6. Parser tolerante ────────────────────────────────────────────────────────
export function parseTicketText(rawText) {
  const text   = normalizeText(rawText)
  const result = {}

  console.log('[OCR] Texto normalizado:\n', text)

  // ── Formatos nuevos (si no aplican, sigue el formato anterior) ──
  if (PATRON_SOLICITUD.test(text)) {
    console.log('[OCR] Formato: pantalla de solicitud (SOL-)')
    Object.assign(result, parsePantallaSolicitud(text))
  } else if (/aprobad[oa]\s+por\s+Mantenimiento/i.test(text)) {
    console.log('[OCR] Formato: mail "aprobado por Mantenimiento"')
    Object.assign(result, parseMailAprobado(text))
  }
  for (const k of Object.keys(result)) if (!result[k]) delete result[k]

  // ── Código ──
  // Busca: Ticket "xxxx" (6-12 caracteres hex). El OCR suele leer el 1 como l/I y el 0 como O
  // ("ealccf98" → "ea1ccf98"), así que se aceptan esas letras y se corrigen.
  if (!result.codigo) {
    const m = text.match(/Ticket\s*["']*\s*([a-zA-Z0-9]{6,12})\s*["']*/i)
    if (m) {
      const cod = m[1].toLowerCase().replace(/[il|]/g, '1').replace(/o/g, '0')
      if (/^[a-f0-9]{6,12}$/.test(cod)) result.codigo = cod
    }
  }

  // ── Título ──
  // Priorizar formato del correo: Tu ticket sobre "..." se ha cargado
  if (!result.titulo) {
    const sobreMatch = text.match(/tu ticket sobre\s+"([^"]+)"\s+se ha cargad/i)
      || text.match(/tu ticket sobre\s+'([^']+)'\s+se ha cargad/i)
      || text.match(/tu ticket sobre\s+(.+?)\s+se ha cargad/i)
    if (sobreMatch && sobreMatch[1]) {
      const tituloClean = sobreMatch[1].replace(/^["'\s]+|["'\s]+$/g, '').trim()
      if (tituloClean.length > 3) result.titulo = tituloClean
    }
  }

  // Fallback: título en el encabezado con pipes
  if (!result.titulo) {
    const firstLine = text.split('\n')[0]
    const partes    = firstLine.split('|')
    if (partes.length >= 3) {
      const ultimaParte = partes[partes.length - 1].trim()
      const tituloClean = ultimaParte.replace(/^["'\s]+|["'\s]+$/g, '').trim()
      if (tituloClean.length > 3) result.titulo = tituloClean
    }
  }

  // ── Sitio ──
  const sitioMatch = !result.sitio && text.match(/Sitio\s*:\s*([^\n]+)/i)
  if (sitioMatch) result.sitio = sitioMatch[1].replace(/^["'\s]+|["'\s]+$/g, '').trim()

  // ── Rubro ──
  // Evitar capturar "Sub-Rubro" como "Rubro"
  const rubroMatch = !result.rubro && text.match(/(?<!Sub[-\s])Rubro\s*:\s*([^\n]+)/i)
  if (rubroMatch) result.rubro = rubroMatch[1].replace(/^["'\s]+|["'\s]+$/g, '').trim()

  // ── Sub-Rubro ──
  const subMatch = text.match(/Sub[-\s]?Rubro\s*:\s*([^\n]+)/i)
  if (subMatch) result.sub_rubro = subMatch[1].replace(/^["'\s]+|["'\s]+$/g, '').trim()

  // ── Descripción — tolerante a Descripcion/Descripción y separadores : o - ──
  const descRegex = /Descripci(?:o|ó)n\s*[:\-]?\s*([\s\S]+?)(?=\n\s*(?:Prioridad|Activar|Atenci|Pronto|Saludos)\b|\n\s*\n|$)/i
  const descMatch = !result.descripcion && text.match(descRegex)
  if (result.descripcion) {
    // ya leída por un formato nuevo
  } else if (descMatch && descMatch[1]) {
    result.descripcion = descMatch[1]
      .replace(/\r/g, '')
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.length > 0)
      .join(' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
  } else {
    const inlineDesc = text.match(/Descripci(?:o|ó)n\s*[:\-]?\s*([^\n]+)/i)
    if (inlineDesc && inlineDesc[1]) {
      result.descripcion = inlineDesc[1].trim()
    }
  }

  // ── Prioridad ──
  const prioMatch = !result.prioridad && text.match(/Prioridad\s*:\s*(Baja|Media|Alta|Cr[ií]tica)/i)
  if (prioMatch) {
    const p = prioMatch[1]
    result.prioridad = p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()
    if (result.prioridad === 'Critica' || result.prioridad === 'Crítica') result.prioridad = 'Crítica'
  }

  // ── Fecha del ticket ──
  Object.assign(result, extraerFecha(text))

  console.log('[OCR] Campos extraídos:', result)
  return result
}


// ── FUNCIÓN PRINCIPAL ──────────────────────────────────────────────────────────
export async function processTicketImage(originalPath) {
  const result = {
    codigo:           null,
    titulo:           null,
    sitio:            null,
    rubro:            null,
    sub_rubro:        null,
    descripcion:      null,
    prioridad:        'Media',
    fecha_ticket:     null,   // AAAA-MM-DD leída de la imagen (null si no se encontró)
    hora_ticket:      null,   // HH:MM si la imagen la trae
    ocr_confianza:    0,
    texto_ocr_raw:    '',
    imagen_path:      null,
    campos_faltantes: [],
    error:            null,
  }

  let scaled = null

  try {
    scaled = await scaleIfNeeded(originalPath)
    const ocrSource = scaled || originalPath

    try {
      const { text, confianza } = await runTesseract(ocrSource)
      result.texto_ocr_raw = text
      result.ocr_confianza = confianza

      console.log('[OCR] Texto extraído:\n', text)
      console.log('[OCR] Confianza:', confianza)

      const parsed = parseTicketText(text)
      result.codigo      = parsed.codigo
      result.titulo      = parsed.titulo
      result.sitio       = parsed.sitio
      result.rubro       = parsed.rubro
      result.sub_rubro   = parsed.sub_rubro
      result.descripcion = parsed.descripcion
      result.prioridad   = parsed.prioridad || 'Media'
      result.fecha_ticket = parsed.fecha_ticket || null
      result.hora_ticket  = parsed.hora_ticket || null

    } catch (ocrErr) {
      console.error('[OCR] Error:', ocrErr.message)
      result.error = `OCR falló: ${ocrErr.message}. Completá los campos manualmente.`
    }

    result.imagen_path = await saveOptimized(originalPath, 'ticket')

    for (const [campo, label] of [
      ['codigo',      'Código'],
      ['titulo',      'Título'],
      ['descripcion', 'Descripción'],
    ]) {
      if (!result[campo]) result.campos_faltantes.push({ campo, label })
    }

  } catch (err) {
    console.error('[OCR] Fatal:', err)
    result.error = `Error procesando imagen: ${err.message}`
  } finally {
    if (scaled) await fs.unlink(scaled).catch(() => {})
  }

  return result
}
