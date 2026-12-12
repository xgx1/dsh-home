#!/usr/bin/env node
/**
 * auto-router：把 DSH 的一个 provider 扇到多个上游账号。
 * 每 key 并发闸门 + 每池并发闸门 + 429/402 冷却换号 + 每小时探活 + /status 页面。
 *
 * 只做转发与准入，不改请求体语义：body 原样转发，仅替换 model 与鉴权头。
 */
import { createServer } from 'node:http'
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HOME = homedir()
const HERE = dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = process.env.AUTO_ROUTER_CONFIG || join(HERE, 'auto-router.json')

const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
const HOST = config.host ?? '127.0.0.1'
const PORT = config.port ?? 5099
const COOLDOWN_MS = config.cooldownMs ?? 60_000
const PROBE_MS = config.probeIntervalMs ?? 3_600_000
const PROBE_ENABLED = config.probe !== false

/** 只读 .credentials.yaml 的 refs: 节——records 节里是别的服务的东西。 */
function loadCredentials(path) {
  const out = {}
  if (!existsSync(path)) return out
  let inRefs = false
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    if (/^[A-Za-z]/.test(raw)) { inRefs = raw.trim() === 'refs:'; continue }
    if (!inRefs) continue
    const m = raw.match(/^\s+([A-Z0-9_]+):\s*(.+?)\s*$/)
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
  return out
}

const credentials = loadCredentials(config.credentials || join(HOME, '.dsh/.credentials.yaml'))

/** 运行时状态与配置分开：inflight/冷却只活在内存里。 */
const pools = Object.entries(config.pools).map(([id, pool]) => {
  const members = pool.members.map(m => ({
    ...m,
    poolId: id,
    inflight: 0,
    cooldownUntil: 0,
    lastError: null,
    lastOkAt: 0,
    lastProbeAt: 0,
    key: credentials[m.keyRef],
  }))
  return { id, label: pool.label ?? id, maxConcurrent: pool.maxConcurrent ?? Infinity, members, inflight: 0 }
})
const byModel = new Map((config.models ?? []).map(m => [m.id, m]))
const allMembers = pools.flatMap(p => p.members)

function poolFor(modelId) {
  const def = byModel.get(modelId)
  if (!def) return null
  return pools.filter(p => def.pools.includes(p.id))
}

/** 会话指纹：首条 user 消息在同一会话里恒定。上游 prompt cache 按账号隔离，换号就吃不到缓存，所以拿它钉住同一个 key。 */
function sessionKey(body) {
  const msgs = body?.messages
  if (!Array.isArray(msgs) || !msgs.length) return null
  const anchor = msgs.find(m => m?.role === 'user') ?? msgs[0]
  const s = typeof anchor.content === 'string' ? anchor.content : JSON.stringify(anchor.content ?? '')
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return Math.abs(h)
}

/** 挑「池没满、成员没冷却、成员没满」的成员：会话偏好位可用就用它，否则取在飞最少的。 */
function pickMember(pool, prefer) {
  if (pool.inflight >= pool.maxConcurrent) return { reason: 'pool-full' }
  const now = Date.now()
  const ok = m => m.key && m.cooldownUntil <= now && m.inflight < (m.maxConcurrent ?? 5)
  if (prefer != null) {
    const pinned = pool.members[prefer % pool.members.length]
    if (ok(pinned)) return { member: pinned }
  }
  let best = null
  for (const m of pool.members) {
    if (!ok(m)) continue
    if (!best || m.inflight < best.inflight) best = m
  }
  return best ? { member: best } : { reason: 'all-busy' }
}

function pickAny(modelId, prefer) {
  const candidates = poolFor(modelId)
  if (!candidates) return { reason: 'unknown-model' }
  // 同一会话先试固定的池，保住跨请求的 key 粘性；按池容量加权，小池少分，免得大量会话先撞满再溢出
  if (prefer != null && candidates.length > 1) {
    const total = candidates.reduce((sum, p) => sum + p.maxConcurrent, 0)
    const slot = prefer % total
    let acc = 0
    for (const pool of candidates) {
      acc += pool.maxConcurrent
      if (slot >= acc) continue
      const hit = pickMember(pool, prefer)
      if (hit.member) return { member: hit.member, pool }
      break
    }
  }
  // 池满了才退到负载率最低的池，避免主池快满而备份池空转
  const ordered = [...candidates].sort((a, b) => a.inflight / a.maxConcurrent - b.inflight / b.maxConcurrent)
  for (const pool of ordered) {
    const hit = pickMember(pool, prefer)
    if (hit.member) return { member: hit.member, pool }
  }
  return { reason: 'exhausted' }
}

function retryAfterMs(res) {
  const h = res.headers.get('retry-after')
  if (!h) return null
  const secs = Number(h)
  if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, 600_000)
  const at = Date.parse(h)
  return Number.isFinite(at) ? Math.min(Math.max(at - Date.now(), 1000), 600_000) : null
}

/** 网关级故障（Cloudflare 524 / 5xx）退避更久，免得每次溢出都让调用方白等上游超时。 */
function cooldownFor(res, status) {
  const ra = retryAfterMs(res)
  // 524/5xx 至少退避 5 分钟：Cloudflare 的建议值（常见 120s）太短，回回撞上同一个超时源站
  if (status === 524 || status >= 500) return Math.max(ra ?? 0, 300_000)
  return ra ?? COOLDOWN_MS
}

/** 非 2xx 里哪些值得换号重试。4xx/5xx 里只有限流和额度值得换。 */
function shouldSwitch(status, text) {
  if (status === 429 || status === 402 || status === 408) return true
  // Cloudflare 的 "Access denied" 是 HTML 页，不含 quota/limit 字样；不认它就会把一个被拦的
  // key 的 403 原样透传给调用方（2026-12-12 实测 ocgo-3 被拦后并发请求全 403）。
  if (status === 403 && /quota|limit|exhaust|cloudflare|access denied|<!doctype html/i.test(text)) return true
  if (status === 401) return true
  // 524（Cloudflare 源站超时）与其它 5xx 是上游过载，换号比原样透传给调用方更有用
  if (status === 524 || status >= 500) return true
  return false
}

async function attempt(member, body, signal, inbound) {
  const url = member.baseURL.replace(/\/+$/, '') + '/chat/completions'
  // 透明代理：除下面这几个必须由本机决定的头，其余请求头原样带给上游——
  // 上游的思考开关有一部分是按自己的私有头判定的，漏一个就静默不思考。
  const headers = { ...(inbound ?? {}) }
  for (const drop of ['host', 'content-length', 'connection', 'accept-encoding', 'authorization', 'transfer-encoding']) {
    delete headers[drop]
  }
  headers['content-type'] = 'application/json'
  headers.authorization = 'Bearer ' + member.key
  Object.assign(headers, member.headers ?? {})
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...body, model: member.model }),
    signal,
  })
  return res
}

async function forward(body, signal, inbound) {
  const modelId = body?.model
  const prefer = sessionKey(body)
  // opencode 的 WAF 按 session 拦并发：每会话一个 session，别让一个固定 session 背所有并发
  if (inbound) inbound['x-opencode-session'] = 'ses_ar_' + (prefer ?? 0).toString(36)
  // 池满时先自己等一小会儿：DSH 遇到 429 要硬等 10 秒才重试，这里几百毫秒往往就有位置了。
  const deadline = Date.now() + 3000
  for (let i = 0; i < allMembers.length; i++) {
    let hit = pickAny(modelId, prefer)
    while ((hit.reason === 'pool-full' || hit.reason === 'all-busy') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 250))
      hit = pickAny(modelId, prefer)
    }
    if (!hit.member) return { error: hit.reason }
    const { member, pool } = hit
    member.inflight++
    pool.inflight++
    try {
      const res = await attempt(member, body, signal, inbound)
      if (res.status >= 200 && res.status < 300) {
        member.lastOkAt = Date.now()
        member.lastError = null
        return { res, member, pool, release: () => { member.inflight--; pool.inflight-- } }
      }
      const text = await res.text()
      member.lastError = res.status + ' ' + text.slice(0, 240)
      if (!shouldSwitch(res.status, text)) {
        return { res: jsonResponse(res.status, text), member, pool, release: () => { member.inflight--; pool.inflight-- } }
      }
      const cd = cooldownFor(res, res.status)
      member.cooldownUntil = Date.now() + cd
      member.inflight--; pool.inflight--
      log('switch ' + member.id + ' -> ' + res.status + ' cool ' + Math.round(cd / 1000) + 's')
    } catch (err) {
      if (err?.name === 'AbortError') { member.inflight--; pool.inflight--; throw err }
      member.lastError = String(err?.message ?? err).slice(0, 240)
      member.cooldownUntil = Date.now() + COOLDOWN_MS
      member.inflight--; pool.inflight--
      log('switch ' + member.id + ' -> net-error cool ' + Math.round(COOLDOWN_MS / 1000) + 's: ' + member.lastError)
    }
  }
  return { error: 'exhausted' }
}

function jsonResponse(status, text) {
  return { status, headers: new Map([['content-type', 'application/json']]), textBody: text }
}

function snapshot() {
  const now = Date.now()
  return {
    at: new Date(now).toISOString(),
    probeInMs: nextProbeAt > now ? nextProbeAt - now : 0,
    pools: pools.map(p => ({
      id: p.id,
      label: p.label,
      inflight: p.inflight,
      maxConcurrent: p.maxConcurrent === Infinity ? null : p.maxConcurrent,
      members: p.members.map(m => ({
        id: m.id,
        label: m.label ?? m.id,
        model: m.model,
        reasoning: m.reasoning ?? null,
        inflight: m.inflight,
        maxConcurrent: m.maxConcurrent ?? 5,
        cooldownMs: Math.max(0, m.cooldownUntil - now),
        keyLoaded: Boolean(m.key),
        lastOkAt: m.lastOkAt ? new Date(m.lastOkAt).toISOString() : null,
        lastProbeAt: m.lastProbeAt ? new Date(m.lastProbeAt).toISOString() : null,
        lastError: m.lastError,
        usage: m.usage ?? null,
      })),
    })),
    models: (config.models ?? []).map(m => ({ id: m.id, name: m.name ?? m.id, reasoning: m.reasoning ?? null, pools: m.pools })),
  }
}

// ── 每小时探活：1 token 打一次，通了就解除冷却（失败则记冷却）─────────────
let nextProbeAt = Date.now() + PROBE_MS
async function probeAll() {
  const jobs = []
  for (const m of allMembers) {
    if (!m.key) continue
    jobs.push((async () => {
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 30_000)
      try {
        const res = await attempt(m, { messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }, ctl.signal)
        m.lastProbeAt = Date.now()
        if (res.status >= 200 && res.status < 300) {
          m.cooldownUntil = 0
          m.lastError = null
          // 探活响应就带额度读数（OpenCode Go 的 opencode.allowance / cost），每小时顺手刷新一次。
          const data = await res.json().catch(() => null)
          if (data) m.usage = { usage: data.usage ?? null, billing: data.opencode ?? null }
        }
        else {
          const text = await res.text()
          m.lastError = res.status + ' ' + text.slice(0, 240)
          if (shouldSwitch(res.status, text)) m.cooldownUntil = Date.now() + (retryAfterMs(res) ?? COOLDOWN_MS)
        }
      } catch (err) {
        m.lastError = String(err?.message ?? err).slice(0, 240)
      } finally { clearTimeout(timer) }
    })())
  }
  const t0 = Date.now()
  await Promise.allSettled(jobs)
  nextProbeAt = Date.now() + PROBE_MS
  log('probe done in ' + (Date.now() - t0) + 'ms; ' + allMembers.filter(m => m.cooldownUntil > Date.now()).length + ' cooling')
}

function log(msg) { process.stdout.write('[auto-router] ' + msg + '\n') }

// ── HTTP ─────────────────────────────────────────────────────────────────
const PAGE = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<title>Auto Router</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--bg:#1e1f29;--panel:#282a36;--fg:#f8f8f2;--dim:#6272a4;--cyan:#8be9fd;--green:#50fa7b;--yellow:#f1fa8c;--red:#ff5555;--purple:#bd93f9}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,"Noto Sans CJK SC",sans-serif}
header{padding:16px 24px;border-bottom:1px solid #44475a;display:flex;gap:16px;align-items:baseline}
h1{font-size:16px;margin:0;font-weight:600}small{color:var(--dim)}
main{padding:16px 24px;display:grid;gap:16px}
.pool{background:var(--panel);border:1px solid #44475a;border-radius:10px;overflow:hidden}
.pool h2{margin:0;padding:10px 16px;font-size:13px;font-weight:600;background:#21222c;display:flex;justify-content:space-between}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:8px 16px;border-top:1px solid #44475a;font-size:13px}
th{color:var(--dim);font-weight:500}
.bar{height:6px;background:#44475a;border-radius:3px;width:80px;display:inline-block;vertical-align:middle;overflow:hidden}
.bar i{display:block;height:100%;background:var(--cyan)}
.ok{color:var(--green)}.warn{color:var(--yellow)}.bad{color:var(--red)}.mute{color:var(--dim)}
code{color:var(--purple)}
</style></head><body>
<header><h1>Auto Router</h1><small id="meta">…</small></header>
<main id="app"></main>
<script>
const fmt = ms => { if (!ms) return '—'; const s=Math.round(ms/1000); return s<60? s+'s' : Math.round(s/60)+'m' }
async function tick(){
  const r = await fetch('/status'); const d = await r.json()
  document.getElementById('meta').textContent = '更新 ' + new Date().toLocaleTimeString('zh-CN')
    + ' · 下次探活 ' + fmt(d.probeInMs)
  document.getElementById('app').innerHTML = d.pools.map(p => {
    const rows = p.members.map(m => {
      const cooling = m.cooldownMs > 0
      const pct = Math.min(100, Math.round(m.inflight / m.maxConcurrent * 100))
      const state = !m.keyLoaded ? '<span class="bad">未读到 key</span>'
        : cooling ? '<span class="warn">冷却 ' + fmt(m.cooldownMs) + '</span>'
        : '<span class="ok">可用</span>'
      return '<tr><td><code>' + m.id + '</code><br><small class="mute">' + (m.label||'') + '</small></td>'
        + '<td><span class="bar"><i style="width:' + pct + '%"></i></span> ' + m.inflight + '/' + m.maxConcurrent + '</td>'
        + '<td>' + state + '</td>'
        + '<td>' + (m.reasoning || '—') + '</td>'
        + '<td class="mute">' + (m.lastOkAt ? new Date(m.lastOkAt).toLocaleTimeString('zh-CN') : '—') + '</td>'
        + '<td class="mute">' + (m.usage?.billing ? '成本 ' + m.usage.billing.list_cost + ' / 额度 ' + m.usage.billing.allowance + ' · ' + (m.usage.billing.billing_source || '') : '—') + '</td>'
        + '<td class="mute" style="max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + (m.lastError||'') + '">' + (m.lastError || '') + '</td></tr>'
    }).join('')
    return '<section class="pool"><h2><span>' + p.label + '</span><span class="mute">'
      + p.inflight + ' / ' + (p.maxConcurrent ?? '∞') + ' 并发</span></h2>'
      + '<table><thead><tr><th>账号</th><th>并发</th><th>状态</th><th>思考档</th><th>最近成功</th><th>上游额度读数</th><th>最近错误</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table></section>'
  }).join('')
}
tick(); setInterval(tick, 3000)
</script></body></html>`

const server = createServer(async (req, res) => {
  // 面板跑在 Web GUI 的端口上，跨源取 /status，所以一律放开只读 CORS。
  res.setHeader('access-control-allow-origin', '*')
  const url = new URL(req.url, 'http://' + (req.headers.host ?? 'localhost'))
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(PAGE)
    }
    if (req.method === 'GET' && (url.pathname === '/status' || url.pathname === '/healthz')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      return res.end(JSON.stringify(snapshot()))
    }
    if (req.method === 'GET' && url.pathname.replace(/\/+$/, '') === '/v1/models') {
      const data = (config.models ?? []).map(m => ({ id: m.id, object: 'model', owned_by: 'auto-router' }))
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      return res.end(JSON.stringify({ object: 'list', data }))
    }
    if (req.method === 'POST' && /(^|\/)chat\/completions$/.test(url.pathname)) {
      const raw = await new Promise((resolve, reject) => {
        const chunks = []
        req.on('data', c => chunks.push(c))
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        req.on('error', reject)
      })
      let body
      try { body = JSON.parse(raw) } catch { return sendError(res, 400, 'invalid json') }

      {
        const r = body ?? {}
        log('req model=' + r.model + ' stream=' + r.stream + ' reasoning_effort=' + (r.reasoning_effort ?? r.reasoning?.effort ?? '-')
          + ' thinking=' + (r.thinking ?? '-') + ' max_tokens=' + (r.max_tokens ?? '-') + ' msgs=' + (r.messages?.length ?? 0))
      }
      const ctl = new AbortController()
      res.on('close', () => ctl.abort())
      const inboundHeaders = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') inboundHeaders[k] = v
      }
      if (process.env.AUTO_ROUTER_DEBUG_BODY === '1') {
        try {
          writeFileSync('/tmp/ar-last-body.json', JSON.stringify({ body, headers: inboundHeaders }, null, 1))
          log('dumped request body+headers to /tmp/ar-last-body.json')
        } catch (e) { log('dump failed: ' + e) }
      }
      const out = await forward(body, ctl.signal, inboundHeaders)
      if (out.error) {
        const msg = out.error === 'exhausted' || out.error === 'all-busy' || out.error === 'pool-full'
          ? '现在 API Key 吃紧：池内并发或额度已满，稍后重试'
          : 'no route for model ' + body?.model
        return sendError(res, 429, msg)
      }
      const { res: up, release, member } = out
      try {
        if (up.textBody !== undefined) {
          res.writeHead(up.status, { 'content-type': 'application/json; charset=utf-8' })
          return res.end(up.textBody)
        }
        const headers = { 'content-type': up.headers.get('content-type') ?? 'application/json' }
        if (up.headers.get('x-request-id')) headers['x-request-id'] = up.headers.get('x-request-id')
        res.writeHead(up.status, headers)
        for await (const chunk of up.body) {
          if (ctl.signal.aborted) break
          res.write(chunk)
        }
        res.end()
      } finally {
        release()
      }
      return
    }
    sendError(res, 404, 'not found')
  } catch (err) {
    if (!res.headersSent) sendError(res, 500, String(err?.message ?? err))
    else res.end()
  }
})

function sendError(res, status, message) {
  if (res.headersSent) return res.end()
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ error: { message, type: 'auto_router_error', code: status } }))
}

// ── 自检：不起服务，只验路由决策 ─────────────────────────────────────────
function selftest() {
  const assert = (cond, msg) => { if (!cond) { console.error('FAIL ' + msg); process.exitCode = 1 } else console.log('ok ' + msg) }
  const oc = pools.find(p => p.id === 'ocgo')
  assert(oc && oc.members.length >= 2, 'ocgo 池有成员')
  const m0 = oc.members[0]
  // 每 key 上限
  m0.inflight = m0.maxConcurrent
  const hit1 = pickMember(oc)
  assert(!hit1.member || hit1.member.id !== m0.id, '满并发的成员被跳过')
  m0.inflight = 0
  // 冷却
  m0.cooldownUntil = Date.now() + 60_000
  const hit2 = pickMember(oc)
  assert(!hit2.member || hit2.member.id !== m0.id, '冷却中的成员被跳过')
  m0.cooldownUntil = 0
  // 池满
  const saved = oc.inflight
  oc.inflight = oc.maxConcurrent
  assert(pickMember(oc).reason === 'pool-full', '池并发闸门生效')
  oc.inflight = saved
  // 全忙
  for (const m of oc.members) m.inflight = m.maxConcurrent
  assert(pickMember(oc).reason !== undefined && pickMember(oc).member === undefined, '全忙时不给成员')
  for (const m of oc.members) m.inflight = 0
  // 负载最少优先
  oc.members[0].inflight = 2; oc.members[1].inflight = 0
  assert(pickMember(oc).member.id === oc.members[1].id, '优先挑在飞最少的')
  oc.members[0].inflight = 0
  const fakeRes = (h) => ({ headers: new Map(h) })
  assert(cooldownFor(fakeRes([]), 524) === 300_000, '524 退避 5 分钟')
  assert(cooldownFor(fakeRes([['retry-after', '120']]), 524) === 300_000, '524 的 retry-after 不缩短退避')
  assert(cooldownFor(fakeRes([['retry-after', '600']]), 524) === 600_000, '更大的 retry-after 仍然尊重')
  assert(cooldownFor(fakeRes([]), 429) === COOLDOWN_MS, '429 用默认冷却')
  assert(cooldownFor(fakeRes([['retry-after', '7']]), 429) === 7000, '按 Retry-After 走')
  // 会话粘性：同一指纹落同一成员，成员满了才回落
  for (const m of oc.members) m.inflight = 0
  const pinIdx = Math.min(1, oc.members.length - 1)
  assert(pickMember(oc, pinIdx).member.id === oc.members[pinIdx].id, '会话偏好位命中')
  oc.members[pinIdx].inflight = oc.members[pinIdx].maxConcurrent
  assert(pickMember(oc, pinIdx).member.id !== oc.members[pinIdx].id, '偏好位满了就回落')
  oc.members[pinIdx].inflight = 0
  const k1 = sessionKey({ messages: [{ role: 'system', content: 'a' }, { role: 'user', content: 'hello' }] })
  const k2 = sessionKey({ messages: [{ role: 'system', content: 'DIFFERENT' }, { role: 'user', content: 'hello' }] })
  assert(k1 === k2 && k1 !== null, '指纹只看首条 user 消息')
  assert(sessionKey({ messages: [] }) === null, '空消息不粘')
  // 池选择：会话哈希决定先试哪个池，池满退到最空的池
  for (const m of allMembers) m.inflight = 0
  for (const p of pools) p.inflight = 0
  assert(pickAny('auto', 0).pool.id === 'ocgo', 'slot 0 落主池')
  const ocPool = pools.find(p => p.id === 'ocgo')
  assert(pickAny('auto', ocPool.maxConcurrent).pool.id === 'odgo', '越过主池容量的 slot 落备份池')
  for (const m of ocPool.members) m.inflight = m.maxConcurrent
  ocPool.inflight = ocPool.maxConcurrent
  assert(pickAny('auto', 0).pool.id === 'odgo', '主池满了溢出到备份池')
  for (const m of ocPool.members) m.inflight = 0
  ocPool.inflight = 0
  assert(allMembers.some(m => m.key), '至少读到一个 key')
  console.log('selftest done')
}

if (process.argv.includes('--selftest')) {
  selftest()
} else {
  server.listen(PORT, HOST, () => log('listening on http://' + HOST + ':' + PORT + ' | pools=' + pools.map(p => p.id + '(' + p.members.length + ')').join(',') + ' | keys=' + allMembers.filter(m => m.key).length + '/' + allMembers.length))
  if (PROBE_ENABLED) setInterval(() => { probeAll().catch(e => log('probe failed: ' + e)) }, PROBE_MS)
}
