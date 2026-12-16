import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
const require = createRequire('/home/sx/.dsh/bin/')
const ROOT = '/mnt/Storage/projects-legacy/MyAI/deepseek-harness'
let _mod
async function tursoMod(){ if(!_mod) _mod = await import(pathToFileURL(require.resolve('@tursodatabase/database', { paths: [ROOT] })).href); return _mod }
export async function openDb(dbPath){
  const mod = await tursoMod()
  return await mod.connect(dbPath, { readonly: true, fileMustExist: true })
}
function readText(v){ return typeof v === 'string' ? v : Buffer.from(v).toString('utf8') }
function tryZstd(t){
  const i = t.indexOf('zstd:')
  if (i < 0 || i > 3) return null
  const s = t.slice(i + 5)
  for (const enc of ['latin1', 'base64']) {
    try { return zstdDecompressSync(Buffer.from(s, enc)).toString('utf8') } catch {}
  }
  return null
}
export function parseVal(v){
  if (v == null) return null
  let t = readText(v)
  const d = tryZstd(t)
  if (d) t = d
  try { return JSON.parse(t) } catch { return { __raw: t.slice(0, 200) } }
}
export async function listSessions(dbPath, since){
  const db = await openDb(dbPath)
  try {
    const rows = await db.prepare(`SELECT s.id AS id, s.header AS header,
      (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id) AS n,
      (SELECT e.seq FROM events e WHERE e.session_id = s.id ORDER BY e.seq DESC LIMIT 1) AS lastSeq,
      (SELECT e.event FROM events e WHERE e.session_id = s.id ORDER BY e.seq DESC LIMIT 1) AS lastEvent
      FROM sessions s`).all()
    const out = []
    for (const row of rows) {
      let header, last
      try { header = parseVal(row.header) } catch { continue }
      try { last = row.lastEvent == null ? null : parseVal(row.lastEvent) } catch { continue }
      const created = header?.createdAt ?? 0
      const lastTime = last ? (last.time ?? created) : created
      if (since && lastTime < since && created < since) continue
      out.push({ id: row.id, cwd: header?.cwd ?? '', origin: header?.origin ?? null, parentSession: header?.parentSession ?? null, createdAt: created, lastTime, lastSeq: last?.seq ?? -1, n: row.n, lastType: last?.type ?? null, lastData: last?.data ?? null })
    }
    out.sort((a,b)=>b.lastTime-a.lastTime)
    return out
  } finally { await db.close() }
}
export async function sessionEvents(dbPath, sessionId, afterSeq = -1){
  const db = await openDb(dbPath)
  try {
    const rows = await db.prepare('SELECT seq, event FROM events WHERE session_id = ? AND seq > ? ORDER BY seq').all(sessionId, afterSeq)
    return rows.map(r => parseVal(r.event)).filter(Boolean)
  } finally { await db.close() }
}
export async function tailEvents(dbPath, sessionId, limit = 80){
  const db = await openDb(dbPath)
  try { return await tailEventsFrom(db, sessionId, limit) } finally { await db.close() }
}
export async function tailEventsFrom(db, sessionId, limit = 80){
  const rows = await db.prepare('SELECT seq, event FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT ?').all(sessionId, limit)
  return rows.reverse().map(r => parseVal(r.event)).filter(Boolean)
}
export async function lastEventOf(dbPath, sessionId, types){
  const db = await openDb(dbPath)
  try {
    const rows = await db.prepare('SELECT seq, event FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT 200').all(sessionId)
    for (const r of rows) {
      const e = parseVal(r.event)
      if (e && (!types || types.includes(e.type))) return e
    }
    return null
  } finally { await db.close() }
}
const cookies = new Map()
export async function login(port, token){
  if (cookies.has(port)) return cookies.get(port)
  const res = await fetch(`http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' })
  const sc = res.headers.getSetCookie?.() ?? []
  let cookie = cookies.get(port) || ''
  for (const c of sc) {
    const kv = c.split(';')[0]
    if (kv.startsWith('dsh-auth-')) cookie = kv
  }
  if (!cookie) {
    // maybe already redirected without set-cookie? try exchange isn't possible; fail
    throw new Error(`login failed on :${port} status=${res.status}`)
  }
  cookies.set(port, cookie)
  return cookie
}
export async function rpc(port, token, method, args, { timeoutMs = 60000 } = {}){
  const cookie = await login(port, token)
  const body = { type: 'client-request', rpcId: `watch-${Date.now()}-${Math.random().toString(36).slice(2)}`, method, payload: { args } }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: `http://127.0.0.1:${port}`, referer: `http://127.0.0.1:${port}/` },
      body: JSON.stringify(body), signal: ctrl.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${method}`)
    const json = await res.json()
    return json.result
  } finally { clearTimeout(timer) }
}
export async function rpcValue(port, token, method, args, opts){
  const r = await rpc(port, token, method, args, opts)
  if (!r?.ok) throw new Error(`RPC ${method} failed: ${JSON.stringify(r?.error)}`)
  return r.value
}
export function trimText(s, n = 400){ return String(s ?? '').replace(/\s+/g, ' ').slice(0, n) }
