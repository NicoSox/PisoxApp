// src/utils/respaldo.js
// Copia de seguridad de la base: todas las noches se arma un .sql.gz y se sube
// al Drive de la empresa ("Copias de la base"). Se restaura importándolo en
// phpMyAdmin. Sin librerías ni costo. Quedan las últimas 14 y una por mes.
import { createGzip } from 'node:zlib'
import { once } from 'node:events'
import mysql from 'mysql2'
import pool from './db.js'
import { ahora } from './agenda.js'
import { conectado, subirADrive, borrarDeDrive } from './drive.js'
import { notificar } from '../services/pushService.js'

// Van vacías: la llave de Drive no sirve en otro servidor y lo otro es pasajero
const SIN_DATOS = new Set(['secretos', 'pedidos_unicos'])
const NUMEROS = new Set(['TINY', 'SHORT', 'LONG', 'LONGLONG', 'INT24', 'FLOAT', 'DOUBLE', 'DECIMAL', 'NEWDECIMAL', 'YEAR'])
const id = (t) => `\`${String(t).replace(/`/g, '``')}\``

// Cada valor tal cual está en la base, sin pasar por fechas ni JSON de JavaScript
function valor(campo) {
  if (NUMEROS.has(campo.type)) { const t = campo.string(); return t === null ? 'NULL' : t }
  const b = campo.buffer()
  if (b === null) return 'NULL'
  if (campo.type === 'BIT' || (/BLOB/.test(campo.type) && campo.encoding === 'binary')) return b.length ? `0x${b.toString('hex')}` : `''`
  return mysql.escape(b.toString('utf8'))
}

/** Arma la copia en memoria (comprimida). Devuelve { datos, tablas, filas } */
export async function volcar() {
  const con = await pool.getConnection()
  const gz = createGzip({ level: 6 }), partes = []
  gz.on('data', d => partes.push(d))
  const fin = once(gz, 'end')
  const escribir = async (t) => { if (!gz.write(t)) await once(gz, 'drain') }
  let filas = 0
  try {
    // Una foto de un solo instante: lo que se carga mientras tanto no la parte al medio
    await con.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    await con.query('START TRANSACTION WITH CONSISTENT SNAPSHOT')
    const [tablas] = await con.query(`SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`)
    await escribir(`-- Pisox · copia de seguridad del ${new Date().toISOString()}\n-- Para restaurar: phpMyAdmin > base vacía > Importar > este archivo\nSET NAMES utf8mb4;\nSET time_zone = '+00:00';\nSET FOREIGN_KEY_CHECKS = 0;\nSET UNIQUE_CHECKS = 0;\nSET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';\n\n`)
    for (const { t } of tablas) {
      const [[c]] = await con.query(`SHOW CREATE TABLE ${id(t)}`)
      await escribir(`DROP TABLE IF EXISTS ${id(t)};\n${c['Create Table']};\n`)
      if (SIN_DATOS.has(t)) { await escribir('\n'); continue }
      let lote = [], peso = 0
      const largar = async () => { if (lote.length) { await escribir(`INSERT INTO ${id(t)} VALUES\n${lote.join(',\n')};\n`); lote = []; peso = 0 } }
      const lectura = con.connection.query({ sql: `SELECT * FROM ${id(t)}`, rowsAsArray: true, typeCast: valor }).stream({ highWaterMark: 50 })
      for await (const f of lectura) {
        const s = `(${f.join(',')})`
        if (peso + s.length > 500000) await largar()
        lote.push(s); peso += s.length; filas++
      }
      await largar()
      await escribir('\n')
    }
    await escribir('SET FOREIGN_KEY_CHECKS = 1;\nSET UNIQUE_CHECKS = 1;\n-- fin de la copia\n')
    gz.end(); await fin
    return { datos: Buffer.concat(partes), tablas: tablas.length, filas }
  } finally {
    await con.query('ROLLBACK').catch(() => {})
    con.destroy()        // vuelve limpia: no se reusa una conexión con otra configuración
  }
}

let haciendo = null
export function respaldar() {
  haciendo ??= hacer().finally(() => { haciendo = null })
  return haciendo
}
async function hacer() {
  if (!(await conectado())) throw Object.assign(new Error('Primero conectá Google Drive'), { status: 400 })
  const { fecha, min } = ahora(), hora = `${String(Math.floor(min / 60)).padStart(2, '0')}${String(min % 60).padStart(2, '0')}`
  try {
    const v = await volcar()
    const driveId = await subirADrive({ nombre: `pisox-${fecha}-${hora}.sql.gz`, mime: 'application/gzip', datos: v.datos, ruta: [{ clave: 'respaldos', nombre: 'Copias de la base' }] })
    await pool.query(`INSERT INTO respaldos (fecha, bytes, filas, drive_id, creado) VALUES (?, ?, ?, ?, UTC_TIMESTAMP())`, [fecha, v.datos.length, v.filas, driveId])
    await limpiar().catch(e => console.error('[respaldo] limpieza', e.message))
    return { bytes: v.datos.length, filas: v.filas, tablas: v.tablas }
  } catch (e) {
    await pool.query(`INSERT INTO respaldos (fecha, bytes, filas, error, creado) VALUES (?, 0, 0, ?, UTC_TIMESTAMP())`, [fecha, String(e.message).slice(0, 250)]).catch(() => {})
    throw e
  }
}
async function limpiar() {
  const [l] = await pool.query(`SELECT id, drive_id, DATE_FORMAT(fecha, '%Y-%m') AS mes FROM respaldos WHERE drive_id IS NOT NULL ORDER BY id DESC`)
  const primeras = new Map()
  for (const r of [...l].reverse()) if (!primeras.has(r.mes)) primeras.set(r.mes, r.id)       // la primera de cada mes
  const meses = new Set([...primeras.entries()].slice(-12).map(([, i]) => i))
  for (const r of l.slice(14)) if (!meses.has(r.id)) {
    await borrarDeDrive(r.drive_id).catch(e => { if (e.http !== 404) throw e })
    await pool.query(`DELETE FROM respaldos WHERE id = ?`, [r.id])
  }
  await pool.query(`DELETE FROM respaldos WHERE drive_id IS NULL AND creado < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)`)
}
export async function estadoRespaldos() {
  const [l] = await pool.query(`SELECT id, bytes, filas, error, DATE_FORMAT(DATE_SUB(creado, INTERVAL 3 HOUR), '%Y-%m-%d %H:%i') AS cuando FROM respaldos ORDER BY id DESC LIMIT 20`)
  return { ultimo: l.find(r => !r.error) || null, fallo: l[0]?.error ? l[0] : null, cuantas: l.filter(r => !r.error).length }
}

/** Cada media hora: si toca (de 2 a 6, o si la última ya es vieja), hace la copia */
export async function vigilarRespaldo(reloj = ahora()) {
  if (!(await conectado())) return false
  const [[u]] = await pool.query(`SELECT TIMESTAMPDIFF(MINUTE, MAX(IF(error IS NULL, creado, NULL)), UTC_TIMESTAMP()) AS ok, TIMESTAMPDIFF(MINUTE, MAX(creado), UTC_TIMESTAMP()) AS intento, TIMESTAMPDIFF(MINUTE, MIN(creado), UTC_TIMESTAMP()) AS desde FROM respaldos`)
  const noche = reloj.min >= 120 && reloj.min <= 360
  if ((u.ok !== null && u.ok < (noche ? 20 : 30) * 60) || (u.intento !== null && u.intento < 120)) return false
  const con = await pool.getConnection()       // con dos procesos, la hace uno solo
  try {
    const [[k]] = await con.query(`SELECT GET_LOCK('pisox_respaldo', 0) AS ok`)
    if (k.ok !== 1) return false
    try { await respaldar(); return true } catch (e) {
      console.error('[respaldo]', e.message)
      if ((u.ok ?? u.desde ?? 0) > 3 * 1440) {
        const [s] = await pool.query(`SELECT id FROM users WHERE rol = 'superadmin' AND activo = 1`)
        for (const x of s) {
          const [r] = await pool.query(`INSERT IGNORE INTO avisos_diarios (user_id, fecha, clase) VALUES (?, ?, 'respaldo')`, [x.id, reloj.fecha])
          if (r.affectedRows) await notificar(x.id, 'La copia de seguridad no sale', `Hace más de 3 días que no se puede guardar. ${e.message}`, 'respaldo').catch(() => {})
        }
      }
      return false
    } finally { await con.query(`SELECT RELEASE_LOCK('pisox_respaldo')`).catch(() => {}) }
  } finally { con.release() }
}
