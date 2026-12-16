// auto-router 的 token 用量台账：把上游响应里的 usage 汇总成小时桶并落盘，
// 供 /status 的 usageSummary 字段输出（浏览器面板顶部「用量总览」读取）。
// 只依赖 Node 内置模块；auto-router 的 --selftest 也能直接 import。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const KEEP_DAYS = 45

function startOfHour(ms) { return Math.floor(ms / HOUR_MS) * HOUR_MS }
function startOfDay(ms) { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime() }
function startOfMonth(ms) { const d = new Date(ms); d.setDate(1); d.setHours(0, 0, 0, 0); return d.getTime() }

function num(v) { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) && n > 0 ? n : 0 }

/** 从上游 usage（OpenAI chat-completions / Responses / 简易 input-output 形状）取「输入+输出」token 总数。 */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  let input = num(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.inputTokens)
  let output = num(usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens ?? usage.outputTokens)
  if (!input && !output) {
    // 某些实现只给 total_tokens / totalTokens
    const totalOnly = num(usage.total_tokens ?? usage.totalTokens)
    if (!totalOnly) return null
    return { input: 0, output: 0, total: Math.round(totalOnly) }
  }
  const total = Math.round(input + output)
  if (!total) return null
  return { input: Math.round(input), output: Math.round(output), total }
}

/** 每个响应一个捕获器：逐 chunk 解析 SSE 的 data: 行或非流式 JSON，记住最后一次非空 usage。 */
export function createUsageTap(contentType = '') {
  let buf = ''
  let sawSse = /text\/event-stream/i.test(String(contentType || ''))
  let last = null
  const consider = (obj) => {
    if (!obj || typeof obj !== 'object') return
    for (const u of [obj.usage, obj.message && obj.message.usage, obj.data && obj.data.usage]) {
      const t = normalizeUsage(u)
      if (t) last = t
    }
  }
  const absorbLine = (raw) => {
    let s = String(raw).trim()
    if (!s || s.startsWith(':') || s.startsWith('event:') || s.startsWith('id:') || s.startsWith('retry:')) return
    if (s.startsWith('data:')) { sawSse = true; s = s.slice(5).trim() }
    if (!s || s === '[DONE]' || s[0] !== '{') return
    let obj
    try { obj = JSON.parse(s) } catch { return }
    consider(obj)
  }
  return {
    push(chunk) {
      if (chunk == null) return
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      if (!text) return
      buf += text
      if (sawSse || buf.startsWith('data:') || buf.includes('\ndata:')) {
        let idx
        while ((idx = buf.indexOf('\n')) >= 0) {
          absorbLine(buf.slice(0, idx))
          buf = buf.slice(idx + 1)
        }
        if (buf.length > 1_000_000) buf = ''
      } else if (buf.length > 8_000_000) {
        buf = buf.slice(-1_000_000)
      }
    },
    finish() {
      const s = buf.trim()
      buf = ''
      if (s) {
        if (s.startsWith('data:') || s[0] !== '{') absorbLine(s)
        else {
          try { consider(JSON.parse(s)) } catch { absorbLine(s) }
        }
      }
      return last
    },
  }
}

/** 持久化小时桶台账：{ hours: { '<startOfHourMs>': tokens } }；record 后 2 秒防抖落盘。 */
export function createUsageLedger(file, options = {}) {
  const clock = typeof options.now === 'function' ? options.now : Date.now
  const hours = new Map()
  let trackingSince = null
  let timer = null
  let dirty = false
  let warned = false

  if (file && existsSync(file)) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'))
      if (data && typeof data === 'object') {
        const rawSince = data.trackingSince
        const ts = typeof rawSince === 'number' ? rawSince : Date.parse(String(rawSince ?? ''))
        trackingSince = Number.isFinite(ts) && ts > 0 ? ts : null
        const raw = data.hours && typeof data.hours === 'object' ? data.hours : {}
        for (const [k, v] of Object.entries(raw)) {
          const key = Number(k), val = Number(v)
          if (Number.isFinite(key) && Number.isFinite(val) && val > 0) hours.set(key, val + (hours.get(key) || 0))
        }
      }
    } catch (err) {
      console.error('[auto-router] usage ledger read failed (' + file + '): ' + String(err && err.message || err))
    }
  }

  function prune(nowMs) {
    const cutoff = startOfDay(nowMs) - KEEP_DAYS * DAY_MS
    for (const key of [...hours.keys()]) if (key < cutoff) hours.delete(key)
  }

  function persist() {
    if (!dirty || !file) return
    dirty = false
    try {
      mkdirSync(dirname(file), { recursive: true })
      prune(clock())
      const out = {
        version: 1,
        trackingSince: trackingSince == null ? null : new Date(trackingSince).toISOString(),
        updatedAt: new Date(clock()).toISOString(),
        hours: Object.fromEntries([...hours.entries()].sort((a, b) => a[0] - b[0])),
      }
      const tmp = file + '.tmp-' + process.pid
      writeFileSync(tmp, JSON.stringify(out) + '\n')
      renameSync(tmp, file)
    } catch (err) {
      dirty = true
      if (!warned) { warned = true; console.error('[auto-router] usage ledger write failed (' + file + '): ' + String(err && err.message || err)) }
    }
  }

  function schedule() {
    if (timer) return
    timer = setTimeout(() => { timer = null; persist() }, 2_000)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  function sumRange(lo, hi) {
    let total = 0
    for (const [key, val] of hours) if (key >= lo && key < hi) total += val
    return total
  }

  return {
    file,
    /** 记一次响应的 token 用量（输入+输出）。 */
    record(tokens, at = clock()) {
      const n = Math.round(Number(tokens) || 0)
      if (n <= 0) return
      const ts = Number.isFinite(at) ? at : clock()
      const key = startOfHour(ts)
      hours.set(key, (hours.get(key) || 0) + n)
      if (trackingSince == null || ts < trackingSince) trackingSince = ts
      dirty = true
      schedule()
    },
    /** /status 的 usageSummary：本小时 / 上小时 / 本日 / 本日预计 / 昨日 / 本月至今（tokens）。 */
    summary(at = clock()) {
      const hourKey = startOfHour(at)
      const dayStart = startOfDay(at)
      const today = sumRange(dayStart, dayStart + DAY_MS)
      const yesterday = sumRange(dayStart - DAY_MS, dayStart)
      const elapsed = Math.max(60_000, at - dayStart)
      const todayForecast = today > 0 ? Math.round(today * DAY_MS / Math.min(DAY_MS, elapsed)) : 0
      const monthStart = startOfMonth(at)
      return {
        at: new Date(at).toISOString(),
        unit: 'tokens',
        hour: hours.get(hourKey) || 0,
        prevHour: hours.get(hourKey - HOUR_MS) || 0,
        today,
        todayForecast,
        yesterday,
        month: sumRange(monthStart, monthStart + 32 * DAY_MS),
        trackingSince: trackingSince == null ? null : new Date(trackingSince).toISOString(),
      }
    },
    buckets() { return Object.fromEntries([...hours.entries()].sort((a, b) => a[0] - b[0])) },
    /** 用一份完整桶表替换内存状态（回填脚本使用）。 */
    replaceBuckets(next, since) {
      hours.clear()
      for (const [k, v] of Object.entries(next || {})) {
        const key = Number(k), val = Number(v)
        if (Number.isFinite(key) && Number.isFinite(val) && val > 0) hours.set(key, val)
      }
      if (Number.isFinite(Number(since)) && Number(since) > 0) trackingSince = Number(since)
      dirty = true
      persist()
    },
    flush() { if (timer) { clearTimeout(timer); timer = null } persist() },
  }
}
