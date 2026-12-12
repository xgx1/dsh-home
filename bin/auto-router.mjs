#!/usr/bin/env node
/**
 * auto-router：把 DSH 的一个 provider 扇到多个上游账号。
 * 每 key 并发闸门 + 每池并发闸门 + 429/402 冷却换号 + 每小时探活 + /status 页面。
 *
 * 只做转发与准入，不改请求体语义：body 原样转发，仅替换 model 与鉴权头。
 */
import { createServer } from 'node:http'
import { readFileSync, existsSync, writeFileSync, chmodSync } from 'node:fs'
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
/** 会话占到的并发槽位在 1 小时内为它保留：同一 key 不会同时挤进一堆会话，会话回来还优先用原槽位。 */
const HOLD_MS = config.holdMs ?? 3_600_000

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
    served: 0,
    key: credentials[m.keyRef],
    /** 会话占用的并发槽位：sid → 最后一次使用时刻，超过 HOLD_MS 释放。 */
    holders: new Map(),
    /** 网络错误不算 key 坏了：60s 内连续 3 次才短暂冷却。 */
    netFails: null,
    /** 本 key 累计花费（上游 usage.opencode.list_cost 求和）与最近一次读数。 */
    spent: 0,
    billing: null,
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

/** 会话 → 成员的粘性表。shortcut: 只在内存、按插入序淘汰最旧的，重启后每个会话重新分配一次（丢一次 prompt cache）。 */
const pins = new Map()
const PIN_MAX = 5000
const cap = m => m.maxConcurrent ?? 5

/** 该成员上仍在保留期、且不是 except 自己占的槽位数（顺手清掉过期占位）。 */
function heldBy(m, now, except) {
  let n = 0
  for (const [sid, at] of m.holders) {
    if (now - at > HOLD_MS) { m.holders.delete(sid); continue }
    if (sid !== except) n++
  }
  return n
}
function poolHeld(pool, now, except) {
  let n = 0
  for (const m of pool.members) n += heldBy(m, now, except)
  return n
}
/** 会话占过的槽位算它自己的，判定时排除自己，否则自己的占位会把自己挡在外面。 */
const usable = (pool, m, sid, now) => Boolean(m.key) && m.cooldownUntil <= now
  && m.inflight + heldBy(m, now, sid) < cap(m)
  && pool.inflight + poolHeld(pool, now, sid) < pool.maxConcurrent

/**
 * 会话已钉住的成员可用就用它；没钉过、或钉住的成员冷却/没 key 了，就按「已转发请求数 ÷ 并发上限」挑最闲的成员并钉住——
 * 所有池的成员按容量比例均匀分摊，粘性只在成员失效时才迁移。钉住的成员只是暂时满了，就本次借别人、不改钉。
 */
function pickAny(modelId, sid) {
  const candidates = poolFor(modelId)
  if (!candidates) return { reason: 'unknown-model' }
  const now = Date.now()
  const alive = m => m.key && m.cooldownUntil <= now
  const free = (pool, m) => usable(pool, m, sid, now)
  const pinned = sid != null ? pins.get(sid) : null
  const pinnedPool = pinned && candidates.find(p => p.id === pinned.poolId)
  if (pinnedPool && free(pinnedPool, pinned)) {
    pins.delete(sid); pins.set(sid, pinned)
    return { member: pinned, pool: pinnedPool }
  }
  let best = null
  for (const pool of candidates) {
    for (const m of pool.members) {
      if (!free(pool, m)) continue
      const score = m.served / cap(m)
      if (!best || score < best.score || (score === best.score && m.inflight / cap(m) < best.member.inflight / cap(best.member))) best = { member: m, pool, score }
    }
  }
  if (!best) return { reason: 'all-busy' }
  if (sid != null && !(pinnedPool && alive(pinned))) {
    pins.delete(sid); pins.set(sid, best.member)
    if (pins.size > PIN_MAX) pins.delete(pins.keys().next().value)
  }
  return { member: best.member, pool: best.pool }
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
  // key 失效/被吊销：一小时内别再拿用户请求去试，交给探活确认恢复
  if (status === 401) return Math.max(ra ?? 0, 3_600_000)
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

// 网络错误（fetch failed / ECONNRESET）与并发、额度无关：单次只换号，同一 key 60s 内连续 3 次才短暂冷却
const NET_WINDOW_MS = 60_000
const NET_FAIL_LIMIT = 3
const NET_COOL_MS = 30_000
function noteNetError(member, err) {
  const code = String(err?.cause?.code ?? err?.cause?.message ?? err?.message ?? err).slice(0, 240)
  member.lastError = code
  const now = Date.now()
  if (!member.netFails || now - member.netFails.since > NET_WINDOW_MS) member.netFails = { count: 0, since: now }
  member.netFails.count++
  if (member.netFails.count < NET_FAIL_LIMIT) return { cooled: false, code }
  member.netFails.count = 0
  member.cooldownUntil = now + NET_COOL_MS
  return { cooled: true, code }
}

// 流式响应的最后一帧带 usage.opencode（billing_source / list_cost / allowance），顺手累计实际花费。
// shortcut: 按正则从 chunk 里抠字段，跨分片切开的极少见，抠不到就当这次没读数。
const COST_RE = /"list_cost":([0-9.eE+-]+)/
const ALLOW_RE = /"allowance":([0-9.eE+-]+)/
const SOURCE_RE = /"billing_source":"([^"]+)"/
function noteUsage(member, chunk) {
  const text = Buffer.from(chunk).toString('utf8')
  if (!text.includes('"opencode"')) return
  const cost = Number(COST_RE.exec(text)?.[1])
  if (!Number.isFinite(cost)) return
  member.spent += cost
  member.billing = { source: SOURCE_RE.exec(text)?.[1] ?? null, cost, allowance: Number(ALLOW_RE.exec(text)?.[1]) || null, at: Date.now() }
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
    // 带会话指纹的请求占的是会话槽位（1h 保留），无指纹的（探活、单发）才计临时并发
    const held = prefer != null
    const release = () => { if (!held) { member.inflight--; pool.inflight-- } }
    if (held) member.holders.set(prefer, Date.now())
    else { member.inflight++; pool.inflight++ }
    member.served++
    try {
      const res = await attempt(member, body, signal, inbound)
      if (res.status >= 200 && res.status < 300) {
        member.lastOkAt = Date.now()
        member.lastError = null
        return { res, member, pool, release }
      }
      const text = await res.text()
      member.lastError = res.status + ' ' + text.slice(0, 240)
      if (!shouldSwitch(res.status, text)) {
        return { res: jsonResponse(res.status, text), member, pool, release }
      }
      const cd = cooldownFor(res, res.status)
      member.cooldownUntil = Date.now() + cd
      release()
      log('switch ' + member.id + ' -> ' + res.status + ' cool ' + Math.round(cd / 1000) + 's')
    } catch (err) {
      if (err?.name === 'AbortError') { release(); throw err }
      release()
      const { cooled, code } = noteNetError(member, err)
      log('switch ' + member.id + ' -> net-error ' + (cooled ? 'cool ' + Math.round(NET_COOL_MS / 1000) + 's' : 'retry-elsewhere') + ': ' + code)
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
      inflight: p.inflight + poolHeld(p, now, null),
      maxConcurrent: p.maxConcurrent === Infinity ? null : p.maxConcurrent,
      members: p.members.map(m => ({
        id: m.id,
        label: m.label ?? m.id,
        model: m.model,
        served: m.served,
        inflight: m.inflight + heldBy(m, now, null),
        maxConcurrent: m.maxConcurrent ?? 5,
        cooldownMs: Math.max(0, m.cooldownUntil - now),
        keyLoaded: Boolean(m.key),
        lastOkAt: m.lastOkAt ? new Date(m.lastOkAt).toISOString() : null,
        lastProbeAt: m.lastProbeAt ? new Date(m.lastProbeAt).toISOString() : null,
        lastError: m.lastError,
        spent: m.spent,
        billing: m.billing,
      })),
    })),
    models: (config.models ?? []).map(m => ({ id: m.id, name: m.name ?? m.id, pools: m.pools })),
  }
}

// ── 每小时探活：1 token 打一次，通了就解除冷却（失败则记冷却）─────────────
let nextProbeAt = Date.now() + 30_000
async function probeAll() {
  const jobs = []
  for (const m of allMembers) {
    if (!m.key) continue
    jobs.push((async () => {
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 30_000)
      try {
        // opencode 不带 session 头直接回 400 MissingSessionID
        const res = await attempt(m, { messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }, ctl.signal, { 'x-opencode-session': 'ses_ar_probe_' + m.id })
        m.lastProbeAt = Date.now()
        if (res.status >= 200 && res.status < 300) {
          m.cooldownUntil = 0
          m.lastError = null
          // 非流式响应把计费读数放在 usage.opencode 里（billing_source / list_cost / allowance）
          const data = await res.json().catch(() => null)
          const bill = data?.usage?.opencode
          if (bill) {
            m.billing = { source: bill.billing_source ?? null, cost: bill.list_cost ?? null, allowance: bill.allowance ?? null, at: Date.now() }
            if (Number.isFinite(bill.list_cost)) m.spent += bill.list_cost
          }
        }
        else {
          const text = await res.text()
          m.lastError = res.status + ' ' + text.slice(0, 240)
          if (shouldSwitch(res.status, text)) m.cooldownUntil = Date.now() + cooldownFor(res, res.status)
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
        + '<td>' + m.served + '</td>'
        + '<td class="mute">' + (m.lastOkAt ? new Date(m.lastOkAt).toLocaleTimeString('zh-CN') : '—') + '</td>'
        + '<td class="mute">' + (m.billing ? '累计 $' + (m.spent || 0).toFixed(6) + ' · 本次 $' + (m.billing.cost ?? '?') + ' · ' + (m.billing.source || '') : '—') + '</td>'
        + '<td class="mute" style="max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + (m.lastError||'') + '">' + (m.lastError || '') + '</td></tr>'
    }).join('')
    return '<section class="pool"><h2><span>' + p.label + '</span><span class="mute">'
      + p.inflight + ' / ' + (p.maxConcurrent ?? '∞') + ' 并发</span></h2>'
      + '<table><thead><tr><th>账号</th><th>并发</th><th>状态</th><th>请求数</th><th>最近成功</th><th>上游额度读数</th><th>最近错误</th></tr></thead>'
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
          // 整段对话，只给本人读；mode 只在新建时生效，已存在的旧文件再 chmod 一次
          writeFileSync('/tmp/ar-last-body.json', JSON.stringify({ body, headers: inboundHeaders }, null, 1), { mode: 0o600 })
          chmodSync('/tmp/ar-last-body.json', 0o600)
          log('dumped request body+headers to /tmp/ar-last-body.json')
        } catch (e) { log('dump failed: ' + e) }
      }
      const out = await forward(body, ctl.signal, inboundHeaders)
      if (out.error) {
        // 模型名写错不是限流：回 404，免得调用方当 429 一直重试
        if (out.error === 'unknown-model') return sendError(res, 404, 'no route for model ' + body?.model)
        log('429 ' + out.error + ' ' + pools.map(p => p.id + ' ' + (p.inflight + poolHeld(p, Date.now(), null)) + '/' + p.maxConcurrent).join(' '))
        return sendError(res, 429, '现在 API Key 吃紧：池内并发或额度已满，稍后重试')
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
          noteUsage(member, chunk)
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
  const reset = () => {
    for (const m of allMembers) { m.inflight = 0; m.cooldownUntil = 0; m.served = 0; m.holders.clear(); m.netFails = null; m.spent = 0; m.billing = null }
    for (const p of pools) p.inflight = 0
    pins.clear()
  }
  const m0 = oc.members[0]
  reset(); m0.inflight = cap(m0)
  assert(pickAny('auto', null).member !== m0, '满并发的成员被跳过')
  reset(); m0.cooldownUntil = Date.now() + 60_000
  assert(pickAny('auto', null).member !== m0, '冷却中的成员被跳过')
  reset(); oc.inflight = oc.maxConcurrent
  assert(pickAny('auto', null).pool !== oc, '池并发闸门生效')
  reset(); for (const m of allMembers) m.inflight = cap(m)
  assert(pickAny('auto', null).reason === 'all-busy', '全忙时不给成员')
  assert(pickAny('nope', 1).reason === 'unknown-model', '未知模型单独报')
  // 均衡：一批新会话按并发上限比例摊到所有池的所有成员
  reset()
  const keyed = allMembers.filter(m => m.key)
  const totalCap = keyed.reduce((s, m) => s + cap(m), 0)
  for (let i = 0; i < totalCap * 10; i++) pickAny('auto', 1000 + i).member.served++
  assert(keyed.every(m => Math.abs(m.served / cap(m) - 10) <= 1), '新会话按容量比例均分：' + keyed.map(m => m.id + '=' + m.served).join(','))
  // 粘性：钉住后即使别人更闲也不换；暂满只借不改钉；冷却才改钉
  reset()
  const a = pickAny('auto', 42).member
  a.served += 1000
  assert(pickAny('auto', 42).member === a, '会话粘住同一成员')
  a.inflight = cap(a)
  assert(pickAny('auto', 42).member !== a && pins.get(42) === a, '钉住的成员暂满：本次借别人，钉不变')
  a.inflight = 0; a.cooldownUntil = Date.now() + 60_000
  const b = pickAny('auto', 42).member
  assert(b !== a && pins.get(42) === b, '钉住的成员冷却：改钉到别人')
  // 会话槽位：占过的 key 1h 内为它保留、别人先绕开；自己回来不算被自己挡住；过期释放
  reset()
  const slot = pickAny('auto', 5).member
  slot.holders.set(5, Date.now())
  pins.set(5, slot)
  assert(pickAny('auto', 5).member === slot, '会话回来优先用自己占的槽位')
  for (let i = 0; i < cap(slot); i++) slot.holders.set(900 + i, Date.now())
  assert(pickAny('auto', 77).member !== slot, '槽位被别的会话占满后不再分给它')
  slot.holders.set(5, Date.now() - HOLD_MS - 1)
  assert(heldBy(slot, Date.now(), null) === cap(slot), '占位超 1h 后释放')
  // 网络错误不该封 key：单次只换号，60s 内连续 3 次才冷却
  reset()
  const net = oc.members[0]
  assert(noteNetError(net, { cause: { code: 'ECONNRESET' } }).cooled === false, '单次网络错误不冷却')
  assert(net.cooldownUntil === 0, '单次网络错误不封 key')
  noteNetError(net, { cause: { code: 'ECONNRESET' } })
  assert(noteNetError(net, { cause: { code: 'ECONNRESET' } }).cooled === true && net.cooldownUntil > Date.now(), '60s 内连续 3 次才冷却')
  reset()
  const billM = allMembers[0]
  noteUsage(billM, Buffer.from('data: {"usage":{"opencode":{"billing_source":"go","list_cost":0.000123,"allowance":0.0001}}}'))
  assert(Math.abs(billM.spent - 0.000123) < 1e-9 && billM.billing?.source === 'go', '流式最后一帧的 usage 计入花费')
  noteUsage(billM, new TextEncoder().encode('data: {"usage":{"opencode":{"billing_source":"go","list_cost":0.000001}}}'))
  assert(billM.billing?.cost === 0.000001, 'Uint8Array 分片也能抠出读数')
  reset()
  const fakeRes = (h) => ({ headers: new Map(h) })
  assert(cooldownFor(fakeRes([]), 524) === 300_000, '524 退避 5 分钟')
  assert(cooldownFor(fakeRes([['retry-after', '120']]), 524) === 300_000, '524 的 retry-after 不缩短退避')
  assert(cooldownFor(fakeRes([['retry-after', '600']]), 524) === 600_000, '更大的 retry-after 仍然尊重')
  assert(cooldownFor(fakeRes([]), 429) === COOLDOWN_MS, '429 用默认冷却')
  assert(cooldownFor(fakeRes([['retry-after', '7']]), 429) === 7000, '按 Retry-After 走')
  assert(cooldownFor(fakeRes([]), 401) === 3_600_000, '401 冷却 1 小时')
  const k1 = sessionKey({ messages: [{ role: 'system', content: 'a' }, { role: 'user', content: 'hello' }] })
  const k2 = sessionKey({ messages: [{ role: 'system', content: 'DIFFERENT' }, { role: 'user', content: 'hello' }] })
  assert(k1 === k2 && k1 !== null, '指纹只看首条 user 消息')
  assert(sessionKey({ messages: [] }) === null, '空消息不粘')
  assert(allMembers.some(m => m.key), '至少读到一个 key')
  console.log('selftest done')
}

if (process.argv.includes('--selftest')) {
  selftest()
} else {
  server.listen(PORT, HOST, () => log('listening on http://' + HOST + ':' + PORT + ' | pools=' + pools.map(p => p.id + '(' + p.members.length + ')').join(',') + ' | keys=' + allMembers.filter(m => m.key).length + '/' + allMembers.length))
  if (PROBE_ENABLED) {
    // 启动 30 秒后先探一次：服务常重启，只等整点探活的话额度读数一直是空的
    const probe = () => { probeAll().catch(e => log('probe failed: ' + e)) }
    setTimeout(probe, 30_000)
    setInterval(probe, PROBE_MS)
  }
}
