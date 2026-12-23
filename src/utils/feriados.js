// src/utils/feriados.js
// Feriados nacionales (Ley 27.399) y el 24 de septiembre de Tucumán. Se cargan
// solos cada año; superadmin puede agregar, o marcar que ese día se trabaja.
// Los días puente se fijan por decreto: se agregan a mano.
import pool from './db.js'
import { sumarDias, ahora } from './agenda.js'

const f = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
function pascua(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4
  const g = Math.floor((8 * b + 13) / 25), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451), n = h + l - 7 * m + 114
  return f(y, Math.floor(n / 31), (n % 31) + 1)
}
// Trasladables: martes y miércoles van al lunes anterior; jueves y viernes, al siguiente
function traslado(fecha) {
  const d = new Date(`${fecha}T00:00:00Z`).getUTCDay()
  return sumarDias(fecha, { 2: -1, 3: -2, 4: 4, 5: 3 }[d] || 0)
}
export function feriadosDe(y) {
  const p = pascua(y)
  return [
    [f(y, 1, 1), 'Año Nuevo'], [sumarDias(p, -48), 'Carnaval'], [sumarDias(p, -47), 'Carnaval'],
    [f(y, 3, 24), 'Día de la Memoria'], [f(y, 4, 2), 'Malvinas'], [sumarDias(p, -2), 'Viernes Santo'],
    [f(y, 5, 1), 'Día del Trabajador'], [f(y, 5, 25), 'Revolución de Mayo'], [traslado(f(y, 6, 17)), 'Güemes'],
    [f(y, 6, 20), 'Día de la Bandera'], [f(y, 7, 9), 'Independencia'], [traslado(f(y, 8, 17)), 'San Martín'],
    [f(y, 9, 24), 'Batalla de Tucumán'], [traslado(f(y, 10, 12)), 'Diversidad Cultural'],
    [traslado(f(y, 11, 20)), 'Soberanía Nacional'], [f(y, 12, 8), 'Inmaculada Concepción'], [f(y, 12, 25), 'Navidad'],
  ]
}
export async function asegurarFeriados(db = pool) {
  const y = Number(ahora().fecha.slice(0, 4))
  await db.query(`INSERT IGNORE INTO feriados (fecha, nombre) VALUES ?`, [[...feriadosDe(y), ...feriadosDe(y + 1)]])
}
