// middlewares/comprimir.js — las respuestas viajan comprimidas (hasta 10 veces
// menos datos): con poca señal es lo que más se nota. Sin librerías nuevas.
import { gzip } from 'node:zlib'

const MINIMO = 1024

export function comprimir(req, res, next) {
  if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next()
  const original = res.json.bind(res)
  res.json = (dato) => {
    const texto = JSON.stringify(dato)
    if (texto === undefined || texto.length < MINIMO || res.headersSent || res.getHeader('Content-Encoding')) return original(dato)
    gzip(texto, { level: 6 }, (err, comprimido) => {
      if (res.headersSent) return
      if (err) return original(dato)
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Content-Encoding', 'gzip')
      res.vary('Accept-Encoding')
      res.send(comprimido)
    })
    return res
  }
  next()
}
