// auto-router 的 token 用量台账：把上游响应里的 usage 汇总成小时桶并落盘，
// 供 /status 的 usageSummary 字段输出（浏览器面板顶部「用量总览」读取：本小时/本日/本月/上月/预计与近 30 天每日曲线，
// 以及调用指标：输入/输出 token、缓存命中率、换 key / 换模型转移率、访问失败率、上游访问失败率）。
// 只依赖 Node 内置模块；auto-router 的 --selftest 也能直接 import。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
// 至少保留两个自然月（本月 + 上月最多 62 天），供「上月用量」与近 30 天每日曲线使用。
const KEEP_DAYS = 120
// 逐池/逐模型明细只留最近 72 小时，避免 /status 与落盘 JSON 无限膨胀。
const KEEP_DETAIL_HOURS = 72
const DAILY_CHART_DAYS = 30

function startOfHour(ms) { return Math.floor(ms / HOUR_MS) * HOUR_MS }
function startOfDay(ms) { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime() }
function startOfMonth(ms) { const d = new Date(ms); d.setDate(1); d.setHours(0, 0, 0, 0); return d.getTime() }
function startOfPrevMonth(ms) { const d = new Date(ms); d.setDate(1); d.setHours(0, 0, 0, 0); d.setMonth(d.getMonth() - 1); return d.getTime() }
function startOfNextMonth(ms) { const d = new Date(ms); d.setDate(1); d.setHours(0, 0, 0, 0); d.setMonth(d.getMonth() + 1); return d.getTime() }
function addDays(ms, delta) { const d = new Date(ms); d.setDate(d.getDate() + delta); return d.getTime() }
function localDateKey(ms) {
  const d = new Date(ms)
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
}

function num(v) { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) && n > 0 ? n : 0 }
function firstNum(...vals) {
  for (const v of vals) {
    if (v == null) continue
    const n = num(v)
    if (n > 0) return n
  }
  return 0
}
function numericField(v) {
  if (v == null || v === '') return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) && n >= 0 ? n : null
}
function anyNumeric(...vals) { return vals.some(v => numericField(v) !== null) }

/** 从上游 usage（OpenAI chat-completions / Responses / 简易 input-output 形状）取「输入+输出」token 总数。 */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  let input = num(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.inputTokens)
  const output = num(usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens ?? usage.outputTokens)
  // 缓存命中字段各家名字不一：OpenAI prompt/input details.cached_tokens、DeepSeek prompt_cache_hit_tokens、
  // Anthropic cache_read_input_tokens（其 input_tokens 不含缓存，需并入输入总数）。
  const cacheReadVals = [
    usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens,
    usage.input_tokens_details && usage.input_tokens_details.cached_tokens,
    usage.cache_read_input_tokens,
    usage.prompt_cache_hit_tokens,
    usage.cached_tokens,
    usage.cacheReadTokens,
    usage.cache_read_tokens,
    usage.cache_hit_tokens,
  ]
  const cacheWriteVals = [
    usage.cache_creation_input_tokens,
    usage.cache_write_tokens,
    usage.cacheWriteTokens,
    usage.cache_creation_tokens,
  ]
  const cacheRead = firstNum(...cacheReadVals)
  const cacheWrite = firstNum(...cacheWriteVals)
  const cacheReported = anyNumeric(...cacheReadVals) || anyNumeric(...cacheWriteVals)
  const anthropicStyle = usage.cache_read_input_tokens != null || usage.cache_creation_input_tokens != null
  if (anthropicStyle) input += cacheRead + cacheWrite
  if (!input && cacheRead) input = cacheRead
  if (!input && !output) {
    // 某些实现只给 total_tokens / totalTokens
    const totalOnly = num(usage.total_tokens ?? usage.totalTokens)
    if (!totalOnly) return null
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: Math.round(totalOnly), cacheReported }
  }
  const total = Math.round(input + output)
  if (!total) return null
  return { input: Math.round(input), output: Math.round(output), cacheRead: Math.round(cacheRead), cacheWrite: Math.round(cacheWrite), total, cacheReported }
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
function emptyStat() { return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheReportedInput: 0, cacheReportedResponses: 0, cacheMissingResponses: 0, firstTurnRequests: 0, firstTurnInput: 0, firstTurnCacheRead: 0, continuationRequests: 0, continuationInput: 0, continuationCacheRead: 0, requests: 0, failedRequests: 0, keySwitches: 0, modelSwitches: 0, upstreamAttempts: 0, upstreamFailures: 0 } }
const STAT_KEYS = Object.keys(emptyStat())
function rateOrNull(n, d) { return d > 0 ? Math.min(1, Math.max(0, n / d)) : null }
function metricView(s) {
  return {
    inputTokens: s.input,
    outputTokens: s.output,
    cacheReadTokens: s.cacheRead,
    cacheWriteTokens: s.cacheWrite,
    cacheHitRate: rateOrNull(s.cacheRead, s.input),
    cacheReportedInput: s.cacheReportedInput,
    cacheReportedHitRate: rateOrNull(s.cacheRead, s.cacheReportedInput),
    cacheReportedResponses: s.cacheReportedResponses,
    cacheMissingResponses: s.cacheMissingResponses,
    cacheReportedRate: rateOrNull(s.cacheReportedResponses, s.cacheReportedResponses + s.cacheMissingResponses),
    firstTurnRequests: s.firstTurnRequests,
    firstTurnInputTokens: s.firstTurnInput,
    firstTurnCacheReadTokens: s.firstTurnCacheRead,
    firstTurnCacheHitRate: rateOrNull(s.firstTurnCacheRead, s.firstTurnInput),
    continuationRequests: s.continuationRequests,
    continuationInputTokens: s.continuationInput,
    continuationCacheReadTokens: s.continuationCacheRead,
    continuationCacheHitRate: rateOrNull(s.continuationCacheRead, s.continuationInput),
    firstTurnShare: rateOrNull(s.firstTurnRequests, s.firstTurnRequests + s.continuationRequests),
    requests: s.requests,
    failedRequests: s.failedRequests,
    accessFailureRate: rateOrNull(s.failedRequests, s.requests),
    keySwitches: s.keySwitches,
    keySwitchRate: rateOrNull(s.keySwitches, s.requests),
    modelSwitches: s.modelSwitches,
    modelSwitchRate: rateOrNull(s.modelSwitches, s.requests),
    upstreamAttempts: s.upstreamAttempts,
    upstreamFailures: s.upstreamFailures,
    upstreamFailureRate: rateOrNull(s.upstreamFailures, s.upstreamAttempts),
  }
}

function emptyDetail() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheReportedInput: 0, cacheReportedResponses: 0, cacheMissingResponses: 0, requests: 0, attempts: 0, failedAttempts: 0, netErrors: 0, timeouts: 0, otherFailures: 0, switches: 0, byStatus: {} }
}
const DETAIL_NUM_KEYS = Object.keys(emptyDetail()).filter(k => k !== 'byStatus')
function detailBucket(hour, kind, id) {
  const group = hour[kind] || (hour[kind] = {})
  if (!group[id]) group[id] = emptyDetail()
  return group[id]
}
function detailContext(event) {
  if (!event || typeof event !== 'object') return []
  const ctx = []
  if (typeof event.poolId === 'string' && event.poolId) ctx.push(['pools', event.poolId])
  if (typeof event.memberId === 'string' && event.memberId) ctx.push(['members', event.memberId])
  if (typeof event.model === 'string' && event.model) ctx.push(['models', event.model])
  return ctx
}
function addDetail(dst, src) {
  for (const f of DETAIL_NUM_KEYS) dst[f] += num(src[f])
  const byStatus = src.byStatus && typeof src.byStatus === 'object' ? src.byStatus : {}
  for (const [status, count] of Object.entries(byStatus)) {
    const n = Math.round(num(count))
    if (n > 0) dst.byStatus[status] = (dst.byStatus[status] || 0) + n
  }
}
function detailView(d) {
  const out = { ...d, byStatus: { ...d.byStatus } }
  out.cacheHitRate = rateOrNull(d.cacheRead, d.input)
  out.cacheReportedRate = rateOrNull(d.cacheReportedResponses, d.cacheReportedResponses + d.cacheMissingResponses)
  out.cacheReportedHitRate = rateOrNull(d.cacheRead, d.cacheReportedInput)
  out.failureRate = rateOrNull(d.failedAttempts, d.attempts)
  return out
}
function detailMapView(group) {
  const out = {}
  for (const [id, d] of Object.entries(group)) out[id] = detailView(d)
  return out
}
function compactDetail(d) {
  const o = {}
  for (const f of DETAIL_NUM_KEYS) if (d[f] > 0) o[f] = d[f]
  const byStatus = {}
  for (const [status, count] of Object.entries(d.byStatus)) if (count > 0) byStatus[status] = count
  if (Object.keys(byStatus).length) o.byStatus = byStatus
  return Object.keys(o).length ? o : null
}

/** 持久化小时桶台账：{ hours: { '<startOfHourMs>': tokens }, stats: { '<startOfHourMs>': {...} } }；record 后 2 秒防抖落盘。 */
export function createUsageLedger(file, options = {}) {
  const clock = typeof options.now === 'function' ? options.now : Date.now
  const hours = new Map()
  const stats = new Map()
  const breakdown = new Map()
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
        // 旧台账只有 hours 桶：兼容读取，调用指标按 0 起算。
        const rawStats = data.stats && typeof data.stats === 'object' ? data.stats : {}
        for (const [k, v] of Object.entries(rawStats)) {
          const key = Number(k)
          if (!Number.isFinite(key) || !v || typeof v !== 'object') continue
          const s = stats.get(key) || emptyStat()
          let any = false
          for (const f of STAT_KEYS) {
            const n = num(v[f])
            if (n > 0) { s[f] += n; any = true }
          }
          if (any) stats.set(key, s)
        }
        const rawBreakdown = data.breakdown && typeof data.breakdown === 'object' ? data.breakdown : {}
        for (const [k, v] of Object.entries(rawBreakdown)) {
          const key = Number(k)
          if (!Number.isFinite(key) || !v || typeof v !== 'object') continue
          for (const kind of ['pools', 'members', 'models']) {
            const group = v[kind]
            if (!group || typeof group !== 'object' || Array.isArray(group)) continue
            for (const [id, raw] of Object.entries(group)) {
              if (!id || !raw || typeof raw !== 'object') continue
              addDetail(detailBucket(detailHour(key), kind, id), raw)
            }
          }
        }
        // 覆盖起点必须与已有的桶对齐：旧文件的 trackingSince 可能是回填/重启时刻，
        // 晚于最早一小时桶时以最早桶为准，否则预计会把几小时的量摊成整月。
        trackingSince = coverageStart(trackingSince)
      }
    } catch (err) {
      console.error('[auto-router] usage ledger read failed (' + file + '): ' + String(err && err.message || err))
    }
  }

  function prune(nowMs) {
    const cutoff = startOfDay(nowMs) - KEEP_DAYS * DAY_MS
    for (const key of [...hours.keys()]) if (key < cutoff) hours.delete(key)
    for (const key of [...stats.keys()]) if (key < cutoff) stats.delete(key)
    const detailCutoff = startOfHour(nowMs) - KEEP_DETAIL_HOURS * HOUR_MS
    for (const key of [...breakdown.keys()]) if (key < detailCutoff) breakdown.delete(key)
  }

  function detailHour(key) {
    let h = breakdown.get(key)
    if (!h) { h = { pools: {}, members: {}, models: {} }; breakdown.set(key, h) }
    return h
  }

  function detailRange(lo, hi) {
    const out = { pools: {}, members: {}, models: {} }
    for (const [key, h] of breakdown) {
      if (key < lo || key >= hi) continue
      for (const kind of ['pools', 'members', 'models']) {
        for (const [id, d] of Object.entries(h[kind] || {})) addDetail(detailBucket(out, kind, id), d)
      }
    }
    return out
  }

  // 台账实际覆盖起点：trackingSince 与最早小时桶取较早者；trackingSince 落在最早桶内
  // （同小时内）时保留它的精确时刻，晚于最早桶超过一小时则判定为失配，以最早桶为准。
  function coverageStart(since = trackingSince) {
    let earliest = null
    for (const key of hours.keys()) if (earliest == null || key < earliest) earliest = key
    if (earliest == null) return since == null ? null : since
    if (since == null) return earliest
    if (since <= earliest + HOUR_MS) return since
    return earliest
  }

  function persist() {
    if (!dirty || !file) return
    dirty = false
    try {
      mkdirSync(dirname(file), { recursive: true })
      prune(clock())
      const statsOut = {}
      for (const [key, s] of [...stats.entries()].sort((a, b) => a[0] - b[0])) {
        const o = {}
        for (const f of STAT_KEYS) if (s[f] > 0) o[f] = s[f]
        if (Object.keys(o).length) statsOut[key] = o
      }
      const out = {
        version: 3,
        trackingSince: trackingSince == null ? null : new Date(trackingSince).toISOString(),
        updatedAt: new Date(clock()).toISOString(),
        hours: Object.fromEntries([...hours.entries()].sort((a, b) => a[0] - b[0])),
        stats: statsOut,
      }
      const breakdownOut = {}
      for (const [key, h] of [...breakdown.entries()].sort((a, b) => a[0] - b[0])) {
        const groups = {}
        for (const kind of ['pools', 'members', 'models']) {
          const gm = {}
          for (const [id, d] of Object.entries(h[kind] || {})) {
            const compact = compactDetail(d)
            if (compact) gm[id] = compact
          }
          if (Object.keys(gm).length) groups[kind] = gm
        }
        if (Object.keys(groups).length) breakdownOut[key] = groups
      }
      out.breakdown = breakdownOut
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

  function rangeStats(lo, hi) {
    const s = emptyStat()
    for (const [key, val] of stats) {
      if (key < lo || key >= hi) continue
      for (const f of STAT_KEYS) s[f] += val[f] || 0
    }
    return s
  }

  function statAt(ts) {
    const key = startOfHour(ts)
    let s = stats.get(key)
    if (!s) { s = emptyStat(); stats.set(key, s) }
    return s
  }

  function touched(ts) {
    if (trackingSince == null || ts < trackingSince) trackingSince = ts
    dirty = true
    schedule()
  }

  return {
    file,
    /** 记一次响应的 token 用量：传数字按旧口径只累计总量；传 normalizeUsage 结果时同时拆分输入/输出/缓存。 */
    record(tokens, at = clock(), context = {}) {
      if (tokens && typeof tokens === 'object') {
        const nInput = Math.round(num(tokens.input))
        const nOutput = Math.round(num(tokens.output))
        const nCacheRead = Math.round(num(tokens.cacheRead))
        const nCacheWrite = Math.round(num(tokens.cacheWrite))
        const total = Math.round(num(tokens.total)) || (nInput + nOutput)
        if (total <= 0) return
        const ts = Number.isFinite(at) ? at : clock()
        const key = startOfHour(ts)
        hours.set(key, (hours.get(key) || 0) + total)
        const s = statAt(ts)
        s.input += nInput
        s.output += nOutput
        s.cacheRead += nCacheRead
        s.cacheWrite += nCacheWrite
        if (tokens.cacheReported === true) { s.cacheReportedResponses += 1; s.cacheReportedInput += nInput }
        else if (tokens.cacheReported === false) s.cacheMissingResponses += 1
        // context.firstTurn 只有请求路径会传：true=首轮（messages ≤ 1），false=续聊；探活等无字段的不进拆分。
        if (context.firstTurn === true) { s.firstTurnInput += nInput; s.firstTurnCacheRead += nCacheRead }
        else if (context.firstTurn === false) { s.continuationInput += nInput; s.continuationCacheRead += nCacheRead }
        const ctx = detailContext(context)
        if (ctx.length) {
          const hour = detailHour(startOfHour(ts))
          for (const [kind, id] of ctx) {
            const d = detailBucket(hour, kind, id)
            d.input += nInput
            d.output += nOutput
            d.cacheRead += nCacheRead
            d.cacheWrite += nCacheWrite
            d.requests += 1
            if (tokens.cacheReported === true) { d.cacheReportedResponses += 1; d.cacheReportedInput += nInput }
            else if (tokens.cacheReported === false) d.cacheMissingResponses += 1
          }
        }
        touched(ts)
        return
      }
      const n = Math.round(Number(tokens) || 0)
      if (n <= 0) return
      const ts = Number.isFinite(at) ? at : clock()
      const key = startOfHour(ts)
      hours.set(key, (hours.get(key) || 0) + n)
      touched(ts)
    },
    /** 记一次消费者 chat 请求的结果：failed=最终返回 4xx/5xx；keySwitched/modelSwitched=本次请求发生过换 key/换模型。 */
    recordRequest(event = {}, at = clock()) {
      const ts = Number.isFinite(at) ? at : clock()
      const s = statAt(ts)
      s.requests += 1
      if (event.firstTurn === true) s.firstTurnRequests += 1
      else if (event.firstTurn === false) s.continuationRequests += 1
      if (event.failed) s.failedRequests += 1
      if (event.keySwitched) s.keySwitches += 1
      if (event.modelSwitched) s.modelSwitches += 1
      touched(ts)
    },
    /** 记一次上游 /chat/completions 尝试：failed=非 2xx 或网络/超时错误（消费者主动断开不算）。 */
    recordUpstreamAttempt(event = {}, at = clock()) {
      const ts = Number.isFinite(at) ? at : clock()
      const s = statAt(ts)
      s.upstreamAttempts += 1
      if (event.failed) s.upstreamFailures += 1
      const ctx = detailContext(event)
      if (ctx.length) {
        const failed = Boolean(event.failed)
        const status = Number(event.status)
        const kind = event.outcome ?? event.kind
        const hour = detailHour(startOfHour(ts))
        for (const [groupKind, id] of ctx) {
          const d = detailBucket(hour, groupKind, id)
          d.attempts += 1
          if (!failed) continue
          d.failedAttempts += 1
          if (Number.isInteger(status) && status >= 100 && status < 600) {
            const sk = String(status)
            d.byStatus[sk] = (d.byStatus[sk] || 0) + 1
          } else if (kind === 'timeout') d.timeouts += 1
          else if (kind === 'network') d.netErrors += 1
          else d.otherFailures += 1
        }
      }
      touched(ts)
    },
    /** 记一次触发换号的上游失败归属（按池/模型统计，不是消费者请求维度）。 */
    recordSwitch(event = {}, at = clock()) {
      const ctx = detailContext(event)
      if (!ctx.length) return
      const ts = Number.isFinite(at) ? at : clock()
      const hour = detailHour(startOfHour(ts))
      for (const [kind, id] of ctx) detailBucket(hour, kind, id).switches += 1
      touched(ts)
    },
    /** /status 的 usageSummary：本小时 / 上小时 / 本日 / 本日预计 / 昨日 / 本月 / 上月 / 预计本月 / 近 30 天每日（tokens）。 */
    summary(at = clock()) {
      const hourKey = startOfHour(at)
      const dayStart = startOfDay(at)
      const coverStart = coverageStart()
      const today = sumRange(dayStart, addDays(dayStart, 1))
      const yesterdayStart = addDays(dayStart, -1)
      const yesterday = sumRange(yesterdayStart, dayStart)
      // 预计的分母是「实际被统计覆盖的时长」：统计起点晚于今日 0 点时按覆盖起点算，
      // 不能把只统计了几小时的用量摊到今日已过的 20 小时上（会严重低估）。
      const dayCoverStart = coverStart == null ? dayStart : Math.max(dayStart, Math.min(coverStart, at))
      const elapsed = Math.min(DAY_MS, Math.max(60_000, at - dayCoverStart))
      const todayForecast = today > 0 ? Math.round(today * DAY_MS / elapsed) : 0
      const monthStart = startOfMonth(at)
      const monthEnd = startOfNextMonth(at)
      const prevMonthStart = startOfPrevMonth(at)
      const month = sumRange(monthStart, monthEnd)
      const monthLen = monthEnd - monthStart
      const monthCoverStart = coverStart == null ? monthStart : Math.max(monthStart, Math.min(coverStart, at))
      const monthElapsed = Math.max(60_000, Math.min(monthLen, at - monthCoverStart))
      const monthForecast = month > 0 ? Math.round(month * monthLen / monthElapsed) : 0
      // 上月只在台账确实从上个自然月开始前就统计时给数；否则返回 null，避免把半截数据当成整月。
      const coversPrevMonth = coverStart != null && coverStart <= prevMonthStart
      const prevMonth = coversPrevMonth ? sumRange(prevMonthStart, monthStart) : null
      const trackingDayStart = coverStart != null ? startOfDay(coverStart) : null
      const daily = []
      for (let i = DAILY_CHART_DAYS - 1; i >= 0; i--) {
        const dStart = startOfDay(addDays(dayStart, -i))
        const dEnd = addDays(dStart, 1)
        daily.push({
          date: localDateKey(dStart),
          tokens: trackingDayStart != null && dStart >= trackingDayStart ? sumRange(dStart, dEnd) : null,
        })
      }
      return {
        at: new Date(at).toISOString(),
        unit: 'tokens',
        hour: hours.get(hourKey) || 0,
        prevHour: hours.get(hourKey - HOUR_MS) || 0,
        today,
        todayForecast,
        yesterday,
        month,
        prevMonth,
        monthForecast,
        daily,
        trackingSince: coverStart == null ? null : new Date(coverStart).toISOString(),
        // 调用指标：本小时 / 本日 / 本月。rate 字段在分母为 0 时为 null。
        metrics: {
          hour: {
            ...metricView(rangeStats(hourKey, hourKey + HOUR_MS)),
            byPool: detailMapView(detailRange(hourKey, hourKey + HOUR_MS).pools),
            byMember: detailMapView(detailRange(hourKey, hourKey + HOUR_MS).members),
            byModel: detailMapView(detailRange(hourKey, hourKey + HOUR_MS).models),
          },
          prevHour: {
            ...metricView(rangeStats(hourKey - HOUR_MS, hourKey)),
            byPool: detailMapView(detailRange(hourKey - HOUR_MS, hourKey).pools),
            byMember: detailMapView(detailRange(hourKey - HOUR_MS, hourKey).members),
            byModel: detailMapView(detailRange(hourKey - HOUR_MS, hourKey).models),
          },
          today: metricView(rangeStats(dayStart, addDays(dayStart, 1))),
          month: metricView(rangeStats(monthStart, monthEnd)),
        },
      }
    },
    buckets() { return Object.fromEntries([...hours.entries()].sort((a, b) => a[0] - b[0])) },
    /** 用一份完整桶表替换内存状态（回填脚本使用）。 */
    replaceBuckets(next, since) {
      hours.clear()
      stats.clear()
      breakdown.clear()
      for (const [k, v] of Object.entries(next || {})) {
        const key = Number(k), val = Number(v)
        if (Number.isFinite(key) && Number.isFinite(val) && val > 0) hours.set(key, val)
      }
      const sinceNum = Number(since)
      const hasSince = Number.isFinite(sinceNum) && sinceNum > 0
      let earliest = null
      for (const key of hours.keys()) if (earliest == null || key < earliest) earliest = key
      // 回填传入的 since 若晚于最早桶（例如写成回填完成时刻），不能当覆盖起点。
      if (hasSince && earliest != null) trackingSince = Math.min(sinceNum, earliest)
      else if (hasSince) trackingSince = sinceNum
      else if (earliest != null) trackingSince = earliest
      dirty = true
      persist()
    },
    flush() { if (timer) { clearTimeout(timer); timer = null } persist() },
  }
}
