import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { listSessions, sessionEvents, tailEvents, tailEventsFrom, openDb, rpcValue, trimText } from './lib.mjs'
import { getProdToken, getLiziToken } from './tokens.mjs'

const DIR = '/home/sx/dsh-watch'
const STATE_PATH = `${DIR}/state.json`
const LOG_PATH = `${DIR}/monitor.log`
const JSONL_PATH = `${DIR}/monitor.jsonl`
const POLL_MS = 60_000
const CONTINUE_TEXT = '继续。请直接接着完成剩余工作；遇到需要确认或选择的问题，按最合理方案自行决定并继续执行，不要停下来等我回复，直到全部工作完成。'
// 值守班次窗口：每晚 20:40 开夜班，次日 07:00 必须停（2026-12-16 用户要求：7 点就该停下来）。
// 旧的「截止时间自动滚动」在白天重启后会把 deadline 推到次日 07:00，于是重启即重新开班、对所有收工的会话逐个发「继续」。
// 现在窗口外只做服务健康检查，绝不续跑；白天重启也不会重新开班。
const SHIFT_START_MINUTES = 20 * 60 + 40   // 20:40 开班
const SHIFT_END_MINUTES = 7 * 60           // 次日 07:00 收班
const PAUSE_PATH = '/home/sx/.cache/dsh-watch-pause'
function shiftWindow(now){
  const d = new Date(now)
  const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const endToday = midnight + SHIFT_END_MINUTES * 60_000
  const startToday = midnight + SHIFT_START_MINUTES * 60_000
  if (now < endToday) return { start: startToday - 24 * 3600_000, end: endToday, active: true }    // 凌晨：昨夜 20:40 -> 今早 07:00
  if (now >= startToday) return { start: startToday, end: endToday + 24 * 3600_000, active: true } // 晚上：今晚 20:40 -> 明早 07:00
  return { start: startToday, end: endToday + 24 * 3600_000, active: false }                       // 07:00-20:40 白天空档
}
function shiftActive(now = Date.now()){ return shiftWindow(now).active }
function paused(){ return existsSync(PAUSE_PATH) }

function loadState(){
  try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')) } catch {}
  const w = shiftWindow(Date.now())
  return { startedAt: Date.now(), since: w.start, trackIds: { prod: [], lizi: [] },
    testIds: [], ignoreTestIds: [], lastContinue: {}, testState: {}, lastTestAt: {}, warnAt: {} }
}
let state = loadState()
function saveState(){ writeFileSync(STATE_PATH, JSON.stringify(state, null, 1)) }
function ts(){ return new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) }
function log(level, msg, extra){
  const line = `[${new Date().toISOString()}] ${level} ${msg}${extra !== undefined ? ' ' + JSON.stringify(extra) : ''}`
  try { appendFileSync(LOG_PATH, line + '\n') } catch {}
  try { appendFileSync(JSONL_PATH, JSON.stringify({ at: Date.now(), level, msg, ...(extra !== undefined ? { extra } : {}) }) + '\n') } catch {}
  console.log(line)
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
function isWalReadError(e){ return /short read on WAL|WAL frame|I\/O error: short read/i.test(String(e?.message || e)) }
function exitForRestart(msg){
  try { log('WARN', `${msg}; exiting for supervisor restart`) } catch {}
  try { saveState() } catch {}
  process.exit(1)
}
process.on('unhandledRejection', e => { try { log('ERROR', 'unhandledRejection: ' + (e?.stack || e)) } catch {} process.exit(1) })
process.on('uncaughtException', e => { try { log('ERROR', 'uncaughtException: ' + (e?.stack || e)) } catch {} process.exit(1) })

const UNITS = ['dsh-web','lizi-dsh','lizi-openviking','cua-driver','dsh-auto-router','lizi-auto-router','dsh-view','openviking-server','llama-rerank','codebase-memory','livekit','find-work-site','hgame-web']
const UNIT_PORT = { 'dsh-web': 10001, 'lizi-dsh': 10002, 'dsh-auto-router': 10003, 'lizi-auto-router': 10004, 'dsh-view': 10005, 'openviking-server': 10006, 'lizi-openviking': 10013, 'codebase-memory': 10010 }
const PORTS = [10000, 10001, 10002, 10003, 10004, 10005, 10006, 10010, 10013]

function isActive(unit){
  const r = spawnSync('systemctl', ['--user', 'is-active', unit], { encoding: 'utf8' })
  return (r.stdout || '').trim()
}
function fixBasicPrereqs(){
  // cua-driver needs its cache directory for ReadWritePaths mount namespace
  if (!existsSync('/home/sx/.cache/cua-driver')) {
    try { mkdirSync('/home/sx/.cache/cua-driver', { recursive: true }); log('FIX', 'created ~/.cache/cua-driver') } catch (e) { log('ERROR', 'mkdir cua-driver cache failed: ' + e.message) }
  }
  // lizi-openviking ov.conf must point at the live lizi-ai tree (not the empty /mnt/Storage copy)
  try {
    const conf = '/home/sx/projects/lizi-ai/openviking/ov.conf'
    if (existsSync(conf)) {
      const txt = readFileSync(conf, 'utf8')
      if (txt.includes('/mnt/Storage/projects/lizi-ai/openviking')) {
        writeFileSync(conf + '.bak-' + Date.now(), txt)
        writeFileSync(conf, txt.replaceAll('/mnt/Storage/projects/lizi-ai/openviking', '/home/sx/projects/lizi-ai/openviking'))
        log('FIX', 'lizi-openviking ov.conf path restored to /home/sx/projects/lizi-ai/openviking')
      }
    }
  } catch (e) { log('ERROR', 'ov.conf check failed: ' + e.message) }
}
function tcpOpen(port, host = '127.0.0.1', timeout = 2500){
  return new Promise(resolve => {
    const s = net.connect({ port, host })
    let done = false
    const fin = ok => { if (done) return; done = true; try { s.destroy() } catch {}; resolve(ok) }
    s.setTimeout(timeout, () => fin(false))
    s.on('connect', () => fin(true))
    s.on('error', () => fin(false))
  })
}
async function checkHttp(port, path){
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(4000) })
    return { status: res.status, text: (await res.text()).slice(0, 200) }
  } catch (e) { return { status: 0, error: e.message } }
}
async function checkServices(){
  fixBasicPrereqs()
  const issues = []
  for (const unit of UNITS) {
    const act = isActive(unit)
    if (act !== 'active') {
      issues.push(`unit ${unit} is ${act || 'unknown'}; restarting`)
      log('WARN', `unit ${unit} not active (${act}); attempting fix`)
      spawnSync('systemctl', ['--user', 'reset-failed', unit])
      spawnSync('systemctl', ['--user', 'restart', unit])
      await sleep(4000)
      const act2 = isActive(unit)
      if (act2 !== 'active') log('ERROR', `unit ${unit} still ${act2} after restart`)
      else log('FIX', `unit ${unit} restarted -> active`)
    }
  }
  for (const port of PORTS) {
    const ok = await tcpOpen(port)
    if (!ok) {
      issues.push(`port ${port} not listening`)
      log('WARN', `port ${port} not listening`)
    }
  }
  // HTTP health checks for auto-routers and openviking
  for (const [port, path] of [[10003,'/healthz'],[10004,'/healthz'],[10006,'/health'],[10013,'/health']]) {
    const r = await checkHttp(port, path)
    if (r.status !== 200) {
      issues.push(`HTTP ${port}${path} status ${r.status}${r.error ? ' ' + r.error : ''}`)
      log('WARN', `HTTP ${port}${path} unhealthy: ${JSON.stringify(r)}`)
    }
  }
  // auto-router pool pressure warning
  for (const port of [10003, 10004]) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(4000) })
      if (res.ok) {
        const st = await res.json()
        const pools = (st.pools || []).map(p => `${p.id} ${p.inflight}/${p.maxConcurrent}`).join(', ')
        const cooldown = (st.pools || []).flatMap(p => p.members || []).filter(m => (m.cooldownMs || 0) > 0 || m.lastError).map(m => `${m.id}:${m.lastError || 'cool'}`)
        if (pools) log('INFO', `auto-router:${port} pools ${pools}${cooldown.length ? ' errors=' + cooldown.join(',') : ''}`)
        if ((st.pools || []).some(p => (p.inflight || 0) >= (p.maxConcurrent || 0))) log('WARN', `auto-router:${port} pool saturated`)
      }
    } catch (e) { log('WARN', `auto-router:${port} /status failed: ${e.message}`) }
  }
  // disk usage
  try {
    const r = spawnSync('df', ['-P', '/home', '/mnt/Storage'], { encoding: 'utf8' })
    for (const line of (r.stdout || '').trim().split('\n').slice(1)) {
      const parts = line.split(/\s+/)
      const pct = parseInt((parts[4] || '').replace('%', ''), 10)
      if (pct >= 92) log('WARN', `disk usage high: ${parts[0]} ${parts[4]}`)
    }
  } catch {}
  return issues
}

const ENVS = [
  { name: 'prod', port: 10001, getToken: getProdToken, db: '/home/sx/.dsh/sessions.db' },
  { name: 'lizi', port: 10002, getToken: getLiziToken, db: '/home/sx/projects/lizi-ai/home/sessions.db' },
]

function extractAssistantText(events){
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e?.type === 'assistant/message') {
      const c = e.data?.message?.content
      if (Array.isArray(c)) {
        const texts = c.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text)
        if (texts.length) return texts.join('\n').trim()
      }
    }
  }
  return ''
}
function needsContinue(text, lastEvent){
  const t = (text || '').trim()
  // 只认「真的在等我」的信号：最后一轮不是正常结束、尾巴是提问、尾巴明确要我确认/回复。
  // 2026-12-16 收紧：旧词表含「如何/你看/可以吗/未执行/未做」这类普通叙述，收工的会话几乎全命中，等于对每份正常收工报告也发一次「继续」。
  if (lastEvent?.type === 'turn/end') {
    const kind = lastEvent.data?.reason?.kind
    if (kind && kind !== 'completed') return { yes: true, reason: `turn-end-${kind}` }
  }
  if (!t) return { yes: false, reason: 'no-assistant-text' }
  const tail = t.slice(-400)
  if (/[?？]['\"」』)）]?\s*$/.test(tail)) return { yes: true, reason: 'question-at-tail' }
  const re = /(需要我(先|再|去|来|继续|帮|做|处理)|请你?(确认|指示|告知|决定|回复|批准|授权|过目)|等你|待你|听你|由你决定|你(来|自己)?拍板|要不要我|是否要(我)?继续|告诉我一声|说一声|确认后(我)?(再|就)|回复后(我)?(再|就)|请指示)/i
  if (re.test(tail)) return { yes: true, reason: 'waiting-phrase' }
  return { yes: false }
}
async function sendContinue(env, token, sessionId, lastSeq, why){
  if (!shiftActive()) return false   // 窗口外兜底闸门：任何调用路径都发不出去
  if (paused()) return false         // ~/.cache/dsh-watch-pause 存在即整体停发
  const key = `${env.name}:${sessionId}`
  const prev = state.lastContinue[key] || {}
  const sincePrev = Date.now() - (prev.at || 0)
  // 上次续跑后会话没有任何新事件：说明根本没被推起来，别反复打
  if (prev.seq !== undefined && prev.seq === lastSeq && (prev.count || 0) > 0) return false
  if (sincePrev < 300_000) {
    return false
  }
  if ((prev.count || 0) >= 5 && sincePrev < 1800_000) {
    if (Date.now() - (prev.throttleWarnedAt || 0) > 1800_000) {
      state.lastContinue[key] = { ...prev, throttleWarnedAt: Date.now() }
      saveState()
      log('WARN', `session ${sessionId.slice(8,16)} continue throttled`, { why, lastSeq })
    }
    return false
  }
  try {
    const res = await rpcValue(env.port, token, 'session/prompt', { request: {
      requestId: randomUUID(), sessionId, mode: 'queue',
      content: [{ type: 'text', text: CONTINUE_TEXT }], clientTimeZone: 'Asia/Shanghai',
    } }, { timeoutMs: 30000 })
    const count = sincePrev < 3600_000 ? (prev.count || 0) + 1 : 1
    state.lastContinue[key] = { at: Date.now(), seq: lastSeq, count }
    saveState()
    log('FIX', `sent continue to ${env.name} ${sessionId.slice(8,16)}`, { why, lastSeq, accepted: res?.accepted })
    return true
  } catch (e) {
    if (/owned by subagent routing/.test(e.message || '')) {
      const set = new Set(state.ignoredSessions || []); set.add(sessionId); state.ignoredSessions = [...set]; saveState()
      log('INFO', `ignoring subagent-owned session ${env.name} ${sessionId.slice(8,16)}`)
      return false
    }
    log('ERROR', `send continue failed ${env.name} ${sessionId.slice(8,16)}: ${e.message}`)
    return false
  }
}
async function readTail(db, sessionId, limit = 80){
  return await tailEvents(db, sessionId, limit)
}
async function readTailFrom(conn, sessionId, limit = 80){
  return await tailEventsFrom(conn, sessionId, limit)
}
async function auditSessions(){
  // 每个班次只跟踪本班次内活跃的会话，避免把上一班的旧会话一路带下去
  const w = shiftWindow(Date.now())
  if (state.shiftStart !== w.start) {
    state.shiftStart = w.start
    state.since = w.start
    state.trackIds = { prod: [], lizi: [] }
    saveState()
    log('INFO', 'shift started', { start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString() })
  }
  const since = state.since
  for (const env of ENVS) {
    const token = env.getToken()
    if (!token) { log('ERROR', `no token for ${env.name}, skipping session audit`); continue }
    let scanned = []
    try { scanned = await listSessions(env.db, since) } catch (e) {
      if (isWalReadError(e)) exitForRestart(`listSessions ${env.name}: ${e.message}`)
      log('ERROR', `listSessions ${env.name}: ${e.message}`); continue
    }
    const track = new Set(state.trackIds[env.name] || [])
    const testIds = new Set(state.testIds || [])
    const ignoreIds = new Set([...(state.ignoreTestIds || []), ...(state.ignoredSessions || [])])
    // 子代理会话由 subagent routing 拥有，session/prompt 续不了；整类跳过（昨夜白打 2800+ 条 ERROR）。
    const subagentIds = new Set(scanned.filter(s => s.origin === 'subagent').map(s => s.id))
    for (const s of scanned) {
      if (s.cwd === `${DIR}/test-cwd` || testIds.has(s.id) || ignoreIds.has(s.id)) continue
      if (s.origin === 'subagent') continue
      // Only auto-track sessions that already have real conversation activity (avoid hijacking a freshly-opened blank session).
      if ((s.n || 0) > 0 && (s.lastSeq || 0) > 0) track.add(s.id)
    }
    for (const id of subagentIds) track.delete(id)
    state.trackIds[env.name] = [...track]
    saveState()
    const dbConn = await openDb(env.db)
    try {
    for (const id of track) {
      if (testIds.has(id) || ignoreIds.has(id) || subagentIds.has(id)) continue
      let st
      try { st = await rpcValue(env.port, token, 'session/state', { request: { sessionId: id } }, { timeoutMs: 15000 }) }
      catch (e) { log('WARN', `session/state failed ${env.name} ${id.slice(8,16)}: ${e.message}`); continue }
      const s = scanned.find(x => x.id === id)
      const lastTime = s?.lastTime ?? 0
      const lastSeq = s?.lastSeq ?? st.cursor ?? 0
      const short = id.slice(8, 16)
      if (st.running) {
        const age = Date.now() - lastTime
        if (age > 25 * 60_000) {
          log('WARN', `session ${short} running but stale ${Math.round(age/60000)}min; cancelling then continuing`, { lastType: s?.lastType })
          try { await rpcValue(env.port, token, 'session/cancel', { request: { sessionId: id } }, { timeoutMs: 15000 }); log('FIX', `cancelled stale session ${short}`) }
          catch (e) { log('ERROR', `cancel failed ${short}: ${e.message}`) }
          await sleep(3000)
          await sendContinue(env, token, id, lastSeq, `stale-running-${Math.round(age/60000)}min`)
        } else if (age > 15 * 60_000) {
          const wk = `stale:${env.name}:${id}`
          if (!state.warnAt[wk] || Date.now() - state.warnAt[wk] > 15 * 60_000) {
            state.warnAt[wk] = Date.now(); saveState()
            log('WARN', `session ${short} running but no events for ${Math.round(age/60000)}min`, { lastType: s?.lastType })
          }
        }
        continue
      }
      // Not running: inspect tail to decide whether it stopped at a question / unfinished
      let tail = []
      try { tail = await readTailFrom(dbConn, id, 120) } catch (e) {
        if (isWalReadError(e)) exitForRestart(`event tail failed ${short}: ${e.message}`)
        log('WARN', `event tail failed ${short}: ${e.message}`); continue
      }
      if (!tail.length) continue
      const last = tail[tail.length - 1]
      const lastTurnEnd = [...tail].reverse().find(e => e?.type === 'turn/end')
      const lastTurnStart = [...tail].reverse().find(e => e?.type === 'turn/start')
      let chk
      if (lastTurnEnd && lastTurnEnd.data?.reason?.kind && lastTurnEnd.data.reason.kind !== 'completed') {
        chk = { yes: true, reason: `turn-end-${lastTurnEnd.data.reason.kind}` }
      } else if (lastTurnStart && (!lastTurnEnd || lastTurnEnd.seq < lastTurnStart.seq)) {
        chk = { yes: true, reason: 'interrupted-mid-turn' }
      } else {
        const turnEvents = lastTurnStart ? tail.filter(e => e.seq > lastTurnStart.seq) : tail
        const lastAssistant = extractAssistantText(turnEvents.length ? turnEvents : tail)
        chk = needsContinue(lastAssistant, lastTurnEnd || last)
      }
      if (chk.yes) {
        await sendContinue(env, token, id, lastSeq, chk.reason)
        await sleep(1200)
      } else {
        const wk = `done:${env.name}:${id}:${lastSeq}`
        if (!state.warnAt[wk]) {
          state.warnAt[wk] = Date.now(); saveState()
          log('INFO', `session ${short} idle and looks complete`, { lastSeq })
        }
      }
    }
    } finally { await dbConn.close() }
  }
}

async function testCreate(env, token){
  const created = await rpcValue(env.port, token, 'session/create', { request: { cwd: `${DIR}/test-cwd` } }, { timeoutMs: 30000 })
  const sessionId = created.sessionId
  state.testIds = [...new Set([...state.testIds, sessionId])]
  saveState()
  await rpcValue(env.port, token, 'session/prompt', { request: {
    requestId: randomUUID(), sessionId, mode: 'queue',
    content: [{ type: 'text', text: '健康检查：这是自动测试会话。请只输出两个字符 OK，不要调用任何工具，然后结束。' }],
    clientTimeZone: 'Asia/Shanghai',
  } }, { timeoutMs: 30000 })
  state.testState[env.name] = { startedAt: Date.now(), sessionId, attempts: (state.testState[env.name]?.attempts || 0) + 1 }
  saveState()
  log('INFO', `hourly test session created on ${env.name}`, { sessionId })
}
async function cleanupOrphanTests(){
  for (const env of ENVS) {
    const token = env.getToken(); if (!token) continue
    const pending = state.testState[env.name]
    const ignore = new Set(state.ignoreTestIds || [])
    for (const id of (state.testIds || [])) {
      if (ignore.has(id)) continue
      if (pending && pending.sessionId === id) continue
      try {
        const st = await rpcValue(env.port, token, 'session/state', { request: { sessionId: id } }, { timeoutMs: 10000 })
        if (st.running) {
          await rpcValue(env.port, token, 'session/cancel', { request: { sessionId: id } }, { timeoutMs: 15000 })
          log('FIX', `cancelled orphan test session on ${env.name}`, { sessionId: id })
        }
      } catch {}
    }
  }
}
async function checkPendingTests(){
  for (const env of ENVS) {
    const pending = state.testState[env.name]
    if (!pending) continue
    const token = env.getToken()
    if (!token) continue
    let st = null
    try { st = await rpcValue(env.port, token, 'session/state', { request: { sessionId: pending.sessionId } }, { timeoutMs: 15000 }) } catch (e) {}
    if (st && !st.running) {
      let tail = []
      try { tail = await readTail(env.db, pending.sessionId, 50) } catch {}
      const text = extractAssistantText(tail)
      const last = tail[tail.length - 1]
      const end = [...tail].reverse().find(e => e?.type === 'turn/end')
      const ok = /OK/i.test(text) && end?.data?.reason?.kind === 'completed'
      log(ok ? 'INFO' : 'WARN', `hourly test finished on ${env.name}`, { sessionId: pending.sessionId, ok, tookMs: Date.now() - pending.startedAt, text: trimText(text, 120), lastType: last?.type })
      state.lastTestAt[env.name] = Date.now()
      delete state.testState[env.name]
      saveState()
    } else if (Date.now() - pending.startedAt > 900_000) {
      log('WARN', `hourly test timed out on ${env.name}, cancelling`, { sessionId: pending.sessionId })
      try { await rpcValue(env.port, token, 'session/cancel', { request: { sessionId: pending.sessionId } }, { timeoutMs: 15000 }) } catch {}
      state.lastTestAt[env.name] = Date.now()
      delete state.testState[env.name]
      saveState()
    }
  }
}
async function maybeStartTests(){
  const now = Date.now()
  if (!shiftActive(now)) return   // 每小时测试会话也只在夜班跑，白天不往会话列表里加东西
  for (const env of ENVS) {
    if (state.testState[env.name]) continue
    const last = state.lastTestAt[env.name] || 0
    if (now - last >= 3600_000) {
      const token = env.getToken()
      if (!token) { log('ERROR', `no token for ${env.name}, cannot run test`); continue }
      try { await testCreate(env, token) }
      catch (e) { log('ERROR', `hourly test create failed on ${env.name}: ${e.message}`); state.lastTestAt[env.name] = now; saveState() }
    }
  }
}
async function summary(){
  for (const env of ENVS) {
    const token = env.getToken(); if (!token) continue
    let scanned = []
    try { scanned = await listSessions(env.db, state.since) } catch { continue }
    const tracked = scanned.filter(s => !state.testIds?.includes(s.id) && s.cwd !== `${DIR}/test-cwd`)
    let running = 0, idle = 0
    for (const s of tracked) {
      try { const st = await rpcValue(env.port, token, 'session/state', { request: { sessionId: s.id } }, { timeoutMs: 10000 }); if (st.running) running++; else idle++ } catch {}
    }
    log('INFO', `summary ${env.name}: tracked=${tracked.length} running=${running} idle=${idle}`)
  }
}

async function main(){
  mkdirSync(DIR, { recursive: true }); mkdirSync(`${DIR}/test-cwd`, { recursive: true })
  const w = shiftWindow(Date.now())
  log('INFO', 'monitor started', { pid: process.pid, shiftActive: w.active, shiftStart: new Date(w.start).toISOString(), shiftEnd: new Date(w.end).toISOString(), paused: paused() })
  let lastIdleLogAt = 0
  setInterval(() => {}, 60_000) // 原生 DB 调用挂起时保活事件循环，让轮次超时能触发而不是静默 exit 0（会把守护也骗过去）
  while (true) {
    const active = shiftActive()
    let timer
    const cycle = (async () => {
      await checkServices()
      await cleanupOrphanTests()
      if (!active) {
        if (Date.now() - lastIdleLogAt > 1800_000) { lastIdleLogAt = Date.now(); log('INFO', 'outside shift window; resume loop idle', { paused: paused(), nextShift: new Date(shiftWindow(Date.now()).start).toISOString() }) }
        return
      }
      if (paused()) {
        if (Date.now() - lastIdleLogAt > 1800_000) { lastIdleLogAt = Date.now(); log('INFO', 'pause switch present; resume loop paused') }
        return
      }
      await auditSessions()
      await maybeStartTests()
      await checkPendingTests()
      if (new Date().getMinutes() === 0) await summary()
    })()
    try {
      await Promise.race([cycle, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('cycle timeout after 10min')), 600_000) })])
    } catch (e) {
      log('ERROR', 'loop exception: ' + (e?.stack || e))
      if (/cycle timeout/.test(e?.message || '') || isWalReadError(e)) exitForRestart('monitor cycle unhealthy: ' + e.message)
    } finally { clearTimeout(timer) }
    if (active && !shiftActive()) log('INFO', 'shift window closed (07:00); resume loop stopped')
    saveState()
    for (let i = 0; i < POLL_MS / 5000; i++) await sleep(5000)
  }
}
main()
