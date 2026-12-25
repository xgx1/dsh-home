#!/usr/bin/env node
/**
 * auto-router：把 DSH 的一个 provider 扇到多个上游账号。
 * 每 key 并发闸门 + 每池并发闸门 + 429/402 冷却换号 + SenseNova tpm 限速原地延迟重试 + 每小时探活 + /status 页面。
 * 另起一条只读的额度采集线（默认每 5 分钟，usagePollMs 可调）：按 baseURL 自动选 detector——
 * opencode-go 用每把 key 的 /inference/go/v1/usage；open-design 走本机浏览器 CDP 的 cookie 读
 * billing/snapshot（并按 keyPrefix 自动匹配工作区）；sensenova 走 CDP 读 localStorage access_token（Bearer）
 * 取 tokenplan/pool-usage，没有 token 时退回 cookie。
 * 读不到只记 unavailable/error 文本，绝不参与转发与冷却判断。
 * 外部只读额度源（usageOnly 成员，不参与转发）：agy-cli 调 `agy usage --json` 取 Antigravity 各模型组的周/5小时剩余。
 *
 * 只做转发与准入，不改请求体语义：body 原样转发，仅替换 model 与鉴权头。
 */
import { createServer } from 'node:http'
import { execFile, spawn } from 'node:child_process'
import { readFileSync, existsSync, writeFileSync, chmodSync, renameSync, unlinkSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUsageLedger, createUsageTap, normalizeUsage } from './auto-router-usage.mjs'
import { createImageShrinker, imagePayloadStats, selftestImageShrink } from './auto-router-image.mjs'

const HOME = homedir()
const HERE = dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = process.env.AUTO_ROUTER_CONFIG || join(HERE, 'auto-router.json')

const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
// 外部生成的 API 池（免费供应商目录）：与基础配置合并。pools 按 id 追加；models 同 id 覆盖字段。
const EXTRA_CONFIG_PATH = process.env.AUTO_ROUTER_EXTRA || join(HERE, 'auto-router.pools.json')
if (existsSync(EXTRA_CONFIG_PATH)) {
  try {
    const extra = JSON.parse(readFileSync(EXTRA_CONFIG_PATH, 'utf8'))
    config.pools = { ...(config.pools ?? {}), ...(extra.pools ?? {}) }
    config.models = [...(config.models ?? [])]
    for (const em of extra.models ?? []) {
      const i = config.models.findIndex(m => m.id === em.id)
      if (i >= 0) config.models[i] = { ...config.models[i], ...em }
      else config.models.push(em)
    }
  } catch (err) {
    log('extra config ignored: ' + (err?.message ?? err))
  }
}

// token 用量台账：按小时累计上游 usage（输入+输出 tokens），/status 的 usageSummary 输出
// 本小时/本日/本月/上月/预计与近 30 天每日用量（小时桶保留 120 天）。
// 默认落 ~/.dsh/auto-router-usage.json（可用 config.usageLedgerPath 或 AUTO_ROUTER_USAGE_LEDGER 覆盖）。
const USAGE_LEDGER_PATH = process.env.AUTO_ROUTER_USAGE_LEDGER || config.usageLedgerPath || join(HOME, '.dsh', 'auto-router-usage.json')
const usageLedger = createUsageLedger(USAGE_LEDGER_PATH)
process.once('exit', () => { try { usageLedger.flush() } catch {} })
// --selftest 也走 forward 路径，但测试请求不能写进生产台账。
const TELEMETRY_ENABLED = !process.argv.includes('--selftest')
function recordRequestMetric(event) { if (TELEMETRY_ENABLED) usageLedger.recordRequest(event) }
function recordUpstreamAttemptMetric(event) { if (TELEMETRY_ENABLED) usageLedger.recordUpstreamAttempt(event) }
function recordSwitchMetric(event) { if (TELEMETRY_ENABLED) usageLedger.recordSwitch(event) }
function memberMetricContext(m) { return { poolId: m.poolId, memberId: m.id, model: m.model } }

// ── 上游传输：走环境代理 + 强制 HTTP/1.1 ───────────────────────────────────
// Node 26 内置 fetch 默认读 env 代理（https_proxy=127.0.0.1:7897），但对支持 h2 的上游会协商
// HTTP/2：所有请求挤在一条隧道上，网关一起复位时整批请求 ERR_HTTP2_STREAM_ERROR（12-15 累计 736 次），
// 调用方只能重试。改用 EnvHttpProxyAgent({ allowH2:false })：仍然走同一个代理（不走代理会被直接
// TLS 重置——00:20 实测 23 次 ECONNRESET），代理隧道内改用 HTTP/1.1，一条被断只影响自己。
// 取不到 undici 时退回默认 fetch（行为同以前）。
let upstreamDispatcher = null
if (config.http1 !== false) {
  try {
    const { EnvHttpProxyAgent } = await import('../profiles/node_modules/undici/index.js')
    upstreamDispatcher = new EnvHttpProxyAgent({ allowH2: false, connections: 128, pipelining: 1, connectTimeout: 20_000, keepAliveTimeout: 60_000, keepAliveMaxTimeout: 300_000, headersTimeout: 300_000, bodyTimeout: 600_000 })
    log('upstream transport: HTTP/1.1 via env proxy (undici EnvHttpProxyAgent allowH2=false)')
  } catch (err) {
    log('upstream transport: default fetch (undici unavailable: ' + (err?.message ?? err) + ')')
  }
}
const HOST = config.host ?? '127.0.0.1'
const PORT = config.port ?? 10003
const COOLDOWN_MS = config.cooldownMs ?? 60_000
const PROBE_MS = config.probeIntervalMs ?? 3_600_000
const PROBE_ENABLED = config.probe !== false
const USAGE_ENABLED = config.usage !== false
const USAGE_MS = Math.max(60_000, config.usagePollMs ?? 300_000)
const CDP_PORT = config.browserCdpPort ?? 9222
const LOGIN_RETRY_MS = Math.max(60_000, config.loginRetryMs ?? 1_800_000)
const LOGIN_SCRIPT = process.env.AUTO_ROUTER_LOGIN_SCRIPT || join(HERE, 'dsh-login.mjs')
const LOGIN_CHECK_MS = Math.max(60_000, config.loginCheckMs ?? 3_600_000)
const LOGIN_CHECK_ENABLED = config.loginCheck !== false
const LOGIN_FAILURE_COOLDOWN_MS = Math.max(LOGIN_RETRY_MS, LOGIN_CHECK_MS)
/** 池满或成员短暂冷却时排队等槽的上限：等到它就慢一点成功，而不是把 429 甩给调用方。 */
const WAIT_MS = Math.min(Math.max(config.waitMs ?? 25_000, 0), 600_000)
/** 单次上游尝试（含等待响应头与读错误体）的总时限：上游挂死时把并发槽收回来，
 *  否则几个僵死请求就能把后台模型的有限并发槽占满（表现为一直 429 model-busy）。0 = 关闭。 */
const REQUEST_TIMEOUT_MS = Math.max(0, config.requestTimeoutMs ?? 600_000)
/** 流式请求（stream:true）的首包（响应头）时限：SSE 上游正常 1~2s 就回响应头（本机实测 1.5s），
 *  挂死的上游不该拖满 DSH 的 5 分钟流空闲超时——提前换号让这一轮还能拿到回答。0 = 用 REQUEST_TIMEOUT_MS。 */
const STREAM_REQUEST_TIMEOUT_MS = Math.max(0, config.streamRequestTimeoutMs ?? 120_000)
/** 慢上游超时冷却：30 秒起倍增减式，封顶 5 分钟；连续第 10 次（含）起改冷却 24 小时。成功一次清零（见 forwardInner 的 2xx 分支）。 */
const TIMEOUT_COOL_MS = Math.max(0, config.timeoutCooldownMs ?? 30_000)
const TIMEOUT_COOL_MAX_MS = Math.max(TIMEOUT_COOL_MS, config.timeoutCooldownMaxMs ?? 5 * 60_000)
const TIMEOUT_HARD_STRIKES = Math.max(1, Math.floor(config.timeoutHardStrikes ?? 10))
const TIMEOUT_HARD_COOL_MS = Math.max(TIMEOUT_COOL_MAX_MS, config.timeoutHardCooldownMs ?? 24 * 3_600_000)
/** 客户端（DSH 5 分钟流空闲超时 / 用户取消）等了这么久才断开，就把该成员按慢节点冷却，下一次重试换号。 */
const ABORT_SLOW_MS = Math.max(1, config.abortSlowMs ?? 120_000)
/** 超过这个耗时的请求在完成时补一条 slow 日志，方便看是哪个上游把槽占久。 */
const SLOW_LOG_MS = Math.max(0, config.slowLogMs ?? 60_000)
// 请求图片预算守卫：任意外部客户端（OpenViking 等）的超大图片在出本机前确定性重编码（见 auto-router-image.mjs）。
const imageShrinker = config.imageShrink?.enabled === false
  ? null
  : createImageShrinker(
      { ...(config.imageShrink ?? {}), sharpPath: config.imageShrink?.sharpPath ?? config.sharpPath },
      { log },
    )
const QUOTA_COOL_1_MS = 3 * 3_600_000   // 流量/额度首次耗尽冷却 3h
const QUOTA_COOL_2_MS = 3 * 86_400_000  // 恢复后仍耗尽升级冷却 3d
// SenseNova 的分钟级 TPM 桶打满（429 tpm exhausted / EndpointTPMExceeded）不是额度用光：
// 不通知调用方，原地每秒重试，最多 5 次；仍是同一个错误就把上游 429 原样返回（2026-12-24 用户口径）。
const TPM_RETRY_DELAY_MS = Math.max(0, config.tpmRetryDelayMs ?? 1_000)
const TPM_MAX_RETRIES = Math.max(0, config.tpmMaxRetries ?? 5)
/** 整轮失败（上游报错或中间环节报错）后等待 5s 再重试，最多 5 次；仍失败把最后一次错误交回消费端。 */
const FORWARD_RETRY_DELAY_MS = Math.max(0, config.retryDelayMs ?? 5_000)
const FORWARD_RETRY_MAX = Math.max(0, Math.min(config.retryMax ?? 5, 20))
const QUOTA_RE = /quota|exhaust|insufficient_balance|freeusagelimit|tier_limit_exceeded|free-models-per-day|(?:usage|credit|daily|monthly|weekly|plan|spending)[_\s-]?limit|billing/i
// 每分钟桶（如 sensenova 的 "tpm exhausted"）是限速不是额度：命中按普通 429 冷却，别一封信封 3h。
const RATE_WINDOW_RE = /(?:^|[^a-z])(?:tpm|rpm|tpd|rpd|per[ _-]?minute|rate[ _-]?limit)(?:[^a-z]|$)/i
// 长周期窗口（日/周/月）是额度耗尽，即使正文同时提到 per minute（Google 免费层 429 会同时列分钟和每日配额）：
// 例如 OpenRouter 的 free-models-per-day、Cohere 的 1000 API calls per month、Google 的 per day limit exceeded。
const LONG_QUOTA_WINDOW_RE = /free-models-per-day|(?:^|[^a-z])(?:per[ _-]?(?:day|week|month)|daily|weekly|monthly|perday)(?:[^a-z]|$)|\/\s*(?:day|week|month)\b/i
// 兼容层/单家上游偶发的 400：DEGRADED function、missing thought_signature、SenseNova 模糊 400（inference request is invalid）
// 以及单家内容审核 400（rejected for security reasons / content safety）。换同池下个账号/模型常能直接成功；其余 400 仍原样透传。
const PROVIDER_400_RETRY_RE = /degraded function|missing(?: a)? thought[ _-]?signature|inference request is invalid|rejected for security reasons|inappropriate input\/output|content safety|content filter/i
// 422 也会带账户级额度文案（实测 kilo 转发 upstage：422 "... Key limit exceeded (daily limit)"）：换号+冷却；其余 422 仍走内容安全/透传分支。
const QUOTA_422_RE = /(?:key|account|daily|monthly|weekly|usage|credit|quota|plan|billing)[ _-]?limit|(?:quota|credits?)[ _-]?(?:exceeded|exhausted)|insufficient[ _-]?(?:quota|credits?|balance)/i
function isQuotaExhausted(status, text = '') {
  if (status === 402) return true
  const longWindow = LONG_QUOTA_WINDOW_RE.test(text)
  if (status === 422) return QUOTA_422_RE.test(text) || longWindow
  if (status !== 429 && status !== 403) return false
  if (!longWindow && !QUOTA_RE.test(text)) return false
  // 长周期窗口优先于 per-minute 桶：Google 免费层 429 同时带着两种配额文案，仍按额度处理。
  return longWindow || !RATE_WINDOW_RE.test(text)
}
/** SenseNova 429：tpm 每分钟桶打满（用户报的 tpm exhausted/code 8，以及实测的 EndpointTPMExceeded）。 */
function isTpmExhausted(status, text = '') {
  if (status !== 429) return false
  let err = null
  try { err = JSON.parse(text)?.error ?? null } catch {}
  if (!err || typeof err !== 'object') return false
  const msg = String(err.message ?? '')
  const type = String(err.type ?? '')
  const code = String(err.code ?? '')
  if (type === 'quota_exceeded_error' && code === '8' && /tpm/i.test(msg)) return true
  if (/EndpointTPMExceeded/i.test(code)) return true
  return false
}
// 上游给的重置提示优先于默认 3h/3d：reset_at/resets_at、Google retryDelay、"resets in 3d 23h"、Retry-After。
function parseDurationMs(text) {
  let total = 0
  let found = false
  const re = /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|secs?|seconds?|s|mins?|minutes?|m|hrs?|hours?|h|days?|d|weeks?|w)\b/gi
  for (const m of String(text ?? '').matchAll(re)) {
    const n = Number(m[1])
    if (!Number.isFinite(n)) continue
    const u = m[2].toLowerCase()
    const factor = u.startsWith('ms') || u.startsWith('milli') ? 1
      : u.startsWith('s') ? 1_000
      : u.startsWith('m') ? 60_000
      : u.startsWith('h') ? 3_600_000
      : u.startsWith('d') ? 86_400_000
      : 7 * 86_400_000
    total += n * factor
    found = true
  }
  return found ? total : null
}
const resetAtFrom = (text, now = Date.now()) => {
  const raw = text ?? ''
  const field = /"(?:reset_at|resets_at|resetAt|resetsAt|reset_time|resetTime)"\s*:\s*(?:"([^"]+)"|(-?\d+(?:\.\d+)?))/i.exec(raw)
  if (field) {
    const val = (field[1] ?? field[2] ?? '').trim()
    let at = NaN
    if (/^-?\d+(?:\.\d+)?$/.test(val)) {
      const n = Number(val)
      at = n >= 1e12 ? n : n >= 1e9 ? n * 1000 : NaN
    } else {
      at = Date.parse(val)
    }
    if (Number.isFinite(at)) return Math.max(at - now, 1_000)
  }
  // Google RPC error 的 retryDelay 是 proto duration 字符串（如 "57213s"）：按它冷却比拍 3h 准。
  const delay = Number(/"retryDelay"\s*:\s*"([0-9]+(?:\.[0-9]+)?)s"/.exec(raw)?.[1])
  if (Number.isFinite(delay) && delay > 0) return Math.max(delay * 1000, 1_000)
  // OpenCode / OpenRouter 等上游的相对重置文案，如 "resets in 3d 23h"、"resets in 3h"。
  const phrase = /\b(?:resets?|reset)\s+(?:in|after)\s+([0-9][0-9a-z.,\s-]{0,80})/i.exec(raw)?.[1]
  if (phrase) {
    const ms = parseDurationMs(phrase)
    if (ms != null && ms > 0) return Math.max(ms, 1_000)
  }
  return null
}
/** 已采集的额度窗口带 resetsAt 时优先用它（上游给的准确重置时间）；按报错提到的周期挑窗口，避免猜错。 */
function usageResetHint(member, text, now = Date.now()) {
  const windows = Array.isArray(member?.usage?.windows) ? member.usage.windows : []
  if (!windows.length) return null
  const raw = String(text ?? '').toLowerCase()
  const wanted = /\bweekly\b|\bweeks?\b|\bper[ _-]?week\b|每周|本周/.test(raw) ? 'weekly'
    : /\bmonthly\b|\bmonths?\b|\bper[ _-]?month\b|每月|本月/.test(raw) ? 'monthly'
    : /\bdaily\b|\bdays?\b|\bper[ _-]?day\b|每日|每天/.test(raw) ? 'daily'
    : /\brolling\b|\b5[ _-]?h(?:our)?s?\b|5\s*小时/.test(raw) ? 'rolling'
    : null
  const periodMatch = w => {
    const key = String(w?.key ?? '').toLowerCase()
    const label = String(w?.label ?? '')
    const both = key + ' ' + label
    if (wanted === 'weekly') return key === 'weekly' || key === '7d' || /week|周/i.test(both)
    if (wanted === 'monthly') return key === 'monthly' || key === '30d' || /month|月/i.test(both)
    if (wanted === 'daily') return key === 'daily' || key === '24h' || /day|日/i.test(both)
    if (wanted === 'rolling') return key === 'rolling' || key === '5h' || /5h|5\s*小时/i.test(both)
    return false
  }
  const flagged = w => /rate[ _-]?limit|exhaust|limit|耗尽/i.test(String(w?.status ?? ''))
  let pick = null
  if (wanted) {
    const samePeriod = windows.filter(periodMatch)
    pick = samePeriod.find(flagged) ?? samePeriod[0] ?? null
  }
  if (!pick) {
    const flaggedAll = windows.filter(flagged)
    if (flaggedAll.length === 1) pick = flaggedAll[0]
  }
  if (!pick) return null
  const at = Date.parse(String(pick.resetsAt ?? pick.resets_at ?? ''))
  if (!Number.isFinite(at)) return null
  const ms = at - now
  return ms > 1_000 ? ms : null
}
const fmtDuration = ms => {
  const s = Math.max(1, Math.round(ms / 1000))
  if (s < 60) return s + 's'
  if (s < 3600) return Math.round(s / 60) + 'm'
  if (s < 86400) return Math.round(s / 3600) + 'h'
  return Math.round(s / 86400) + 'd'
}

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
// API 池自动接入的密钥单独存（0600），不改 DSH 自己的 .credentials.yaml。
const EXTRA_CREDENTIALS_PATH = process.env.AUTO_ROUTER_EXTRA_CREDENTIALS || join(HERE, '..', 'api-pool', 'credentials.json')
if (existsSync(EXTRA_CREDENTIALS_PATH)) {
  try {
    const x = JSON.parse(readFileSync(EXTRA_CREDENTIALS_PATH, 'utf8'))
    for (const [k, v] of Object.entries(x.refs ?? {})) if (typeof v === 'string') credentials[k] = v
  } catch (err) { log('extra credentials ignored: ' + (err?.message ?? err)) }
}
function quarantineList(raw) {
  const entries = new Map()
  for (const row of Array.isArray(raw) ? raw : []) {
    const id = typeof row === 'string' ? row : row && typeof row === 'object' ? row.id : null
    if (typeof id !== 'string' || !id.trim()) continue
    entries.set(id.trim(), { id: id.trim(), reason: row && typeof row === 'object' && typeof row.reason === 'string' ? row.reason : null })
  }
  return entries
}
// 配置隔离的模型/成员不进入任何转发池：保留在配置里可追溯，不计入探活与并发。
const QUARANTINE = {
  models: quarantineList(config.quarantine?.models),
  members: quarantineList(config.quarantine?.members),
}
const isQuarantined = m => QUARANTINE.models.has(m.model) || QUARANTINE.members.has(m.id)
const hasAuth = m => m.noAuth === true || Boolean(m.key)
/** 成员配置 unlockAt（ISO 8601 时间）：排定解锁时间戳，0 表示未配置。到点前按冷却处理（不选号、不提前探活），到点自动可用。 */
const unlockAtMs = m => { const t = typeof m?.unlockAt === 'string' ? Date.parse(m.unlockAt) : NaN; return Number.isFinite(t) ? t : 0 }

/** 运行时状态与配置分开：inflight/冷却只活在内存里。 */
const pools = Object.entries(config.pools).map(([id, pool]) => {
  const members = pool.members.filter(m => !isQuarantined(m)).map(m => ({
    ...m,
    poolId: id,
    inflight: 0,
    cooldownUntil: unlockAtMs(m),
    holdUntil: unlockAtMs(m),
    lastError: null,
    lastOkAt: 0,
    lastProbeAt: 0,
    served: 0,
    key: credentials[m.keyRef],
    /** 网络错误不算 key 坏了：60s 内连续 3 次才短暂冷却。 */
    netFails: null,
    /** 连续流量/额度耗尽档位（0=正常，1=已冷 3h，2+=已冷 3d）。shortcut: 仅存内存，重启后从 1 档 3h 重算。 */
    quotaStrikes: 0,
    /** 连续非额度失败档位：指数退避（5m→10m→20m→40m→1h），成功一次清零。 */
    failStrikes: 0,
    /** 累计错误次数与最后一次错误时间，/status 可看，便于判断哪把 key 在持续报错。 */
    errorTotal: 0,
    lastErrorAt: 0,
    /** 本 key 累计花费（上游 usage.opencode.list_cost 求和）与最近一次读数。 */
    spent: 0,
    billing: null,
    /** 定时抓取的上游额度/余额读数；失败不影响转发。 */
    usage: null,
    /** 自动匹配出的 OpenDesign workspaceId 缓存（10 分钟有效）。 */
    workspaceCache: null,
    /** 额度登录态的自动重登状态（只影响额度读数，不影响转发）。 */
    lastLoginAttemptAt: 0,
    lastLoginOkAt: 0,
    lastLoginOnlineAt: 0,
    lastLoginCheckAt: 0,
    loginError: null,
    loginInFlight: null,
    loginEnabled: Boolean(m.login && m.login.kind && m.login.kind !== 'none'),
    loginState: (m.login && m.login.kind && m.login.kind !== 'none') ? 'unknown' : 'not_applicable',
    loginChecking: false,
    loginCheckInFlight: null,
    autoLoginBlockedUntil: 0,
    loginNotifyEpisode: false,
  }))
  return { id, label: pool.label ?? id, maxConcurrent: pool.maxConcurrent ?? Infinity, members, inflight: 0 }
})
const poolsById = new Map(pools.map(p => [p.id, p]))
const byModel = new Map((config.models ?? []).map(m => [m.id, {
  ...m,
  inflight: 0,
  maxConcurrent: m.maxConcurrent ?? Infinity,
  sticky: m.sticky !== false,
  priority: Boolean(m.priority),
}]))
const allMembers = pools.flatMap(p => p.members)
if (QUARANTINE.models.size || QUARANTINE.members.size) {
  log('quarantine: models=' + [...QUARANTINE.models.keys()].join(',') + ' members=' + [...QUARANTINE.members.keys()].join(','))
}
// ── 冷却/失败状态落盘：重启不再把 3h/3d 冷却与升档计数清空 ────────────────
// 只落成员失败状态（冷却截止、各级升档计数、最后错误）；inflight 永远只在内存里。
const STATE_ENABLED = !process.argv.includes('--selftest')
const STATE_PATH = process.env.AUTO_ROUTER_STATE || config.statePath || join(HOME, '.dsh', 'api-pool', 'router-state.json')
const STATE_SAVE_DEBOUNCE_MS = Math.max(0, config.stateSaveDebounceMs ?? 500)
let stateSaveTimer = null
let stateDirty = false

function memberStateRecord(m, now = Date.now()) {
  return {
    cooldownUntil: m.cooldownUntil > now ? m.cooldownUntil : 0,
    quotaStrikes: Math.max(0, m.quotaStrikes ?? 0),
    failStrikes: Math.max(0, m.failStrikes ?? 0),
    timeoutStrikes: Math.max(0, m.timeoutStrikes ?? 0),
    errorTotal: Math.max(0, m.errorTotal ?? 0),
    lastError: typeof m.lastError === 'string' ? m.lastError.slice(0, 300) : null,
    lastErrorAt: m.lastErrorAt || 0,
  }
}
function routerStateSnapshot(now = Date.now()) {
  const members = {}
  for (const m of allMembers) {
    const rec = memberStateRecord(m, now)
    if (rec.cooldownUntil || rec.quotaStrikes || rec.failStrikes || rec.timeoutStrikes || rec.lastError || rec.errorTotal) members[m.id] = rec
  }
  return { version: 1, savedAt: new Date(now).toISOString(), members }
}
function writeStateFile(file, snapshot) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, file)
}
function readStateFile(file) {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) { log('state read failed: ' + (err?.message ?? err)); return null }
}
function saveRouterStateNow(now = Date.now()) {
  if (!STATE_ENABLED) return false
  stateDirty = false
  if (stateSaveTimer) { clearTimeout(stateSaveTimer); stateSaveTimer = null }
  try { writeStateFile(STATE_PATH, routerStateSnapshot(now)); return true }
  catch (err) { log('state save failed: ' + (err?.message ?? err)); return false }
}
function scheduleStateSave() {
  if (!STATE_ENABLED) return
  stateDirty = true
  if (stateSaveTimer) return
  stateSaveTimer = setTimeout(() => { stateSaveTimer = null; if (stateDirty) saveRouterStateNow() }, STATE_SAVE_DEBOUNCE_MS)
  stateSaveTimer.unref?.()
}
function applyMemberStateRecord(m, rec, now = Date.now()) {
  if (!rec || typeof rec !== 'object') return false
  const savedCd = Number(rec.cooldownUntil)
  const saved = Number.isFinite(savedCd) && savedCd > now ? savedCd : 0
  // unlockAt 排定的解锁时间不能被落盘的更短冷却绕过
  m.cooldownUntil = Math.max(m.holdUntil > now ? m.holdUntil : 0, saved)
  m.quotaStrikes = Math.max(0, Math.floor(Number(rec.quotaStrikes) || 0))
  m.failStrikes = Math.max(0, Math.floor(Number(rec.failStrikes) || 0))
  m.timeoutStrikes = Math.max(0, Math.floor(Number(rec.timeoutStrikes) || 0))
  m.errorTotal = Math.max(0, Math.floor(Number(rec.errorTotal) || 0))
  if (typeof rec.lastError === 'string' && rec.lastError) m.lastError = rec.lastError.slice(0, 300)
  const at = Number(rec.lastErrorAt)
  if (Number.isFinite(at) && at > 0) m.lastErrorAt = at
  return true
}
function loadRouterStateFrom(file, now = Date.now()) {
  const raw = readStateFile(file)
  if (!raw || raw.version !== 1 || !raw.members || typeof raw.members !== 'object') return 0
  const byId = new Map(allMembers.map(m => [m.id, m]))
  let n = 0
  for (const [id, rec] of Object.entries(raw.members)) {
    const m = byId.get(id)
    if (m && applyMemberStateRecord(m, rec, now)) n++
  }
  return n
}
function loadRouterStateFromDisk(now = Date.now()) {
  if (!STATE_ENABLED) return 0
  const n = loadRouterStateFrom(STATE_PATH, now)
  if (n) log('state restored: ' + n + ' member(s) from ' + STATE_PATH)
  return n
}
function clearMemberFailures(member, now = Date.now()) {
  const dirty = Boolean(member.quotaStrikes || member.failStrikes || member.timeoutStrikes || member.netFails || member.lastError || member.cooldownUntil > 0)
  member.lastError = null
  member.quotaStrikes = 0
  member.failStrikes = 0
  member.timeoutStrikes = 0
  member.netFails = null
  member.cooldownUntil = member.holdUntil > now ? member.holdUntil : 0
  if (dirty) scheduleStateSave()
}
function resetMemberFailures(member, now = Date.now()) {
  clearMemberFailures(member, now)
  member.lastErrorAt = 0
}
loadRouterStateFromDisk()
if (STATE_ENABLED) {
  // systemctl restart 走 SIGTERM：先把防抖中的状态写盘再退出，别丢最近 500ms 的冷却变化。
  const flushAndExit = () => { saveRouterStateNow(); process.exit(0) }
  process.once('SIGTERM', flushAndExit)
  process.once('SIGINT', flushAndExit)
  process.once('exit', () => { if (stateSaveTimer) { clearTimeout(stateSaveTimer); stateSaveTimer = null } if (stateDirty) saveRouterStateNow() })
}
let bgSeq = 0
let loginCheckTimer = null
let nextLoginCheckAt = 0
let loginCheckAllInFlight = null

function poolFor(def) {
  return def.pools.map(id => poolsById.get(id)).filter(Boolean)
}

/** 稳定字符串哈希为非负 31-bit 整数。 */
function hashSessionStr(s) {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return Math.abs(h)
}
/** 去掉 OpenViking/系统提醒包裹，避免不同会话因共用同一段 OV 画像首块发生哈希碰撞。 */
function stripInjectedEnvelope(text) {
  return String(text || '')
    .replace(/<openviking-context[\s\S]*?<\/openviking-context>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<runtime_context>[\s\S]*?<\/runtime_context>/gi, '')
    .trim()
}
/** 会话指纹：优先显式 X-DSH-Session-Id 头；回退首条去除注入壳后的实质 user 消息。 */
function sessionKey(body, inbound = null) {
  const explicit = inbound?.['x-dsh-session-id'] || inbound?.['x-session-id']
  if (typeof explicit === 'string' && explicit.trim()) return hashSessionStr('hdr:' + explicit.trim())
  const msgs = body?.messages
  if (!Array.isArray(msgs) || !msgs.length) return null
  let fallback = null
  for (const m of msgs) {
    if (m?.role !== 'user') continue
    const raw = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
    if (fallback === null) fallback = raw
    const stripped = stripInjectedEnvelope(raw)
    if (stripped.length > 0) return hashSessionStr(stripped)
  }
  const anchor = fallback ?? (typeof msgs[0]?.content === 'string' ? msgs[0].content : JSON.stringify(msgs[0]?.content ?? ''))
  return hashSessionStr(anchor)
}
/** 固定会话键：后台模型（auto-bg）所有请求共用同一把 key，避免无缓存的冷调用摊到所有付费 key 上。 */
const FIXED_SESSION_KEY = -1
const sessionKeyFor = (def, body, inbound = null) => def.fixedSession ? FIXED_SESSION_KEY : sessionKey(body, inbound)

/** 首轮 = 只有一条（或没有）消息；多消息都算续聊（带历史/工具调用）。 */
function isFirstTurnBody(body) {
  const msgs = body?.messages
  return !Array.isArray(msgs) || msgs.length <= 1
}
/** 历史里有工具调用/工具结果（OpenAI 或 Anthropic 形状）：Gemini 的 OpenAI 兼容层会因缺 thought_signature 对这类历史直接 400。 */
function requestHasToolHistory(body) {
  const msgs = body?.messages
  if (!Array.isArray(msgs)) return false
  return msgs.some(m => {
    if (!m || typeof m !== 'object') return false
    if (m.role === 'tool' || m.role === 'function') return true
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) return true
    if (m.function_call) return true
    if (Array.isArray(m.content)) return m.content.some(p => p && typeof p === 'object' && (p.type === 'tool_use' || p.type === 'tool_result'))
    return false
  })
}

/** 请求里带的音视频模态：input_audio/audio/audio_url → audio；video_url/video/input_video → video。图片不参与过滤（老成员未声明 input）。 */
function requestMediaModalities(body) {
  const needed = new Set()
  const msgs = body?.messages
  if (!Array.isArray(msgs)) return needed
  for (const msg of msgs) {
    if (!msg || !Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      if (!part || typeof part !== 'object') continue
      if (part.type === 'input_audio' || part.type === 'audio' || part.type === 'audio_url') needed.add('audio')
      else if (part.type === 'video_url' || part.type === 'video' || part.type === 'input_video') needed.add('video')
    }
  }
  return needed
}
/** 成员未声明 input 时视为不支持音视频；请求带音视频时只选声明了对应模态的成员。 */
function memberSupportsMedia(member, requiredMedia) {
  if (!requiredMedia || requiredMedia.size === 0) return true
  const inputs = Array.isArray(member?.input) ? member.input : []
  for (const mod of requiredMedia) if (!inputs.includes(mod)) return false
  return true
}

/** 会话 → 成员的粘性表：优先命中同一 key 吃上游 prompt cache；落盘避免路由重启后满盘重洗。 */
const pins = new Map()
const PIN_MAX = 5000
// 短暂冷却（超时 5s、限速 60s 之类）不丢会话 pin：恢复后还能回到缓存热的成员；长冷却（401 1h、额度 3h）才改钉。
const PIN_KEEP_COOL_MS = config.pinKeepCoolMs ?? 5 * 60_000
const PINS_PATH = process.env.AUTO_ROUTER_PINS || config.pinsPath || join(HOME, '.dsh', 'api-pool', 'pins.json')
const PINS_SAVE_DEBOUNCE_MS = Math.max(0, config.pinsSaveDebounceMs ?? 3000)
let pinsSaveTimer = null
function loadPins() {
  try {
    if (!existsSync(PINS_PATH)) return
    const raw = JSON.parse(readFileSync(PINS_PATH, 'utf8'))
    let n = 0
    for (const [sid, v] of Object.entries(raw?.pins ?? {})) {
      const poolId = Array.isArray(v) ? v[0] : v?.poolId
      const memberId = Array.isArray(v) ? v[1] : v?.memberId
      const pool = poolsById.get(poolId)
      const m = pool?.members.find(x => x.id === memberId)
      if (pool && m && m.cooldownUntil <= Date.now()) { pins.set(Number(sid), m); n++ }
    }
    log('pins loaded: ' + n)
  } catch (err) { log('pins load ignored: ' + (err?.message ?? err)) }
}
function savePinsNow() {
  try {
    const out = { version: 1, updatedAt: new Date().toISOString(), pins: {} }
    for (const [sid, m] of pins) out.pins[sid] = [m.poolId, m.id]
    writeFileSync(PINS_PATH + '.tmp', JSON.stringify(out), { mode: 0o600 })
    chmodSync(PINS_PATH + '.tmp', 0o600)
    renameSync(PINS_PATH + '.tmp', PINS_PATH)
  } catch (err) { log('pins save failed: ' + (err?.message ?? err)) }
}
function schedulePinsSave() {
  if (pinsSaveTimer) return
  pinsSaveTimer = setTimeout(() => { pinsSaveTimer = null; savePinsNow() }, PINS_SAVE_DEBOUNCE_MS)
  pinsSaveTimer.unref?.()
}
loadPins()
process.once('exit', () => { if (pinsSaveTimer) { clearTimeout(pinsSaveTimer); pinsSaveTimer = null; savePinsNow() } })
const cap = m => m.maxConcurrent ?? 5

/** 并发闸门只数真实在飞请求；会话粘性由 pins 软偏好承担，不再 1h 硬锁物理槽位。 */
const usable = (pool, m, now) => hasAuth(m) && m.cooldownUntil <= now
  && m.inflight < cap(m) && pool.inflight < pool.maxConcurrent

const borrowStreak = new Map()
const REPIN_BORROW_THRESHOLD = Math.max(2, Number(config.repinBorrowThreshold ?? 2))

/** 仅在请求拿到 2xx 后才落盘粘性；单次暂满借道保留原钉，连续借道成功 ≥2 次则改钉新成员防窒息（如并发 2 的 sns）。 */
function pinSession(def, sid, member, now = Date.now()) {
  if (!def.sticky || sid == null) return
  const cur = pins.get(sid)
  if (cur === member) {
    borrowStreak.delete(sid)
    return
  }
  if (cur && hasAuth(cur) && cur.cooldownUntil - now <= PIN_KEEP_COOL_MS && def.pools.includes(cur.poolId)) {
    const prev = borrowStreak.get(sid)
    const count = prev && prev.member === member ? prev.count + 1 : 1
    if (count < REPIN_BORROW_THRESHOLD) {
      borrowStreak.set(sid, { member, count })
      return
    }
    borrowStreak.delete(sid)
  } else {
    borrowStreak.delete(sid)
  }
  pins.delete(sid); pins.set(sid, member)
  if (pins.size > PIN_MAX) pins.delete(pins.keys().next().value)
  schedulePinsSave()
}

/** 成员长冷却后清掉仍指向它的会话粘性，避免下一次请求先撞冷却号再改钉；短暂冷却保留 pin，超时路径可传 force 强制清。 */
function prunePinsForMember(member, now = Date.now(), force = false) {
  if (!force && member.cooldownUntil - now <= PIN_KEEP_COOL_MS) return
  let removed = false
  for (const [sid, m] of pins) {
    if (m === member) { pins.delete(sid); removed = true }
  }
  if (removed) schedulePinsSave()
}

/**
 * 会话已钉住的成员可用就用它；否则两级挑号：先把还有空槽的 key 都占上，再按占用率（inflight/cap）摊平，
 * 同负载才用「已转发数 ÷ 上限」轮转（priority 模型按池顺先用前池）。
 * exclude 排除本轮已试过失败的成员，确保 retry-elsewhere 真正换号而不是原地连撞。
 */
function pickAny(modelId, sid, exclude, { rejectToolHistory = false, requiredMedia = null } = {}) {
  const def = byModel.get(modelId)
  if (!def) return { reason: 'unknown-model' }
  if (def.inflight >= def.maxConcurrent) return { reason: 'model-busy' }
  const candidates = poolFor(def)
  const now = Date.now()
  const memberAllowed = (m) => !(rejectToolHistory && m.rejectToolHistory === true) && memberSupportsMedia(m, requiredMedia)
  const free = (pool, m) => memberAllowed(m) && (!exclude || !exclude.has(m)) && usable(pool, m, now)
  const pinned = def.sticky && sid != null ? pins.get(sid) : null
  const pinnedPool = pinned && candidates.find(p => p.id === pinned.poolId)
  if (pinnedPool && free(pinnedPool, pinned)) {
    pins.delete(sid); pins.set(sid, pinned)
    return { member: pinned, pool: pinnedPool, def }
  }
  let best = null
  for (const pool of candidates) {
    for (const m of pool.members) {
      if (!free(pool, m)) continue
      // 空闲的 key 优先被占上（保证每把都在用），其次比占用率，最后用累计比轮转
      const idle = m.inflight === 0 ? 0 : 1
      const load = m.inflight / cap(m)
      const tie = m.served / cap(m)
      if (!best || idle < best.idle || (idle === best.idle && (load < best.load || (load === best.load && tie < best.tie)))) {
        best = { member: m, pool, def, idle, load, tie }
      }
    }
    if (def.priority && best) break
  }
  if (!best) {
    const hasUntried = candidates.some(p => p.members.some(m => hasAuth(m) && m.cooldownUntil <= now + 3000 && memberAllowed(m) && (!exclude || !exclude.has(m))))
    return { reason: hasUntried ? 'all-busy' : 'exhausted' }
  }
  return { member: best.member, pool: best.pool, def }
}

/** 距离下一次「可能腾出槽位」的时间：最近到期的冷却，或 0 表示已有空位在飞；全忙时给 Infinity。 */
function earliestFreeIn(def, exclude, requiredMedia = null) {
  const now = Date.now()
  let min = Infinity
  for (const pool of poolFor(def)) for (const m of pool.members) {
    if (!hasAuth(m) || (exclude && exclude.has(m)) || !memberSupportsMedia(m, requiredMedia)) continue
    if (usable(pool, m, now)) return 0
    if (m.cooldownUntil > now) min = Math.min(min, m.cooldownUntil - now)
  }
  return min
}

function retryAfterMs(res, maxMs = 600_000, now = Date.now()) {
  const h = res.headers.get('retry-after')
  if (!h) return null
  const secs = Number(h)
  if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, maxMs)
  const at = Date.parse(h)
  return Number.isFinite(at) ? Math.min(Math.max(at - now, 1_000), maxMs) : null
}

/** 可被请求 abort 打断的等待：调用方断开就别继续占着槽位等重试。 */
function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    const abortErr = () => Object.assign(new Error('aborted'), { name: 'AbortError' })
    if (signal?.aborted) return reject(abortErr())
    const onAbort = () => { clearTimeout(timer); reject(abortErr()) }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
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

/** 流量/额度耗尽冷却：优先按上游给的准确重置时间（额度窗口 resetsAt / reset_at / retryDelay / retry-after / "resets in 3d 23h"）；拿不到才回退两级 3h→3d。同批并发不重复升档。 */
function applyFailureCooldown(member, res, status, text = '', now = Date.now()) {
  const hold = member.holdUntil > now ? member.holdUntil : 0
  if (isQuotaExhausted(status, text)) {
    if (member.cooldownUntil > now) return member.cooldownUntil - now
    member.quotaStrikes = (member.quotaStrikes ?? 0) + 1
    const usageReset = usageResetHint(member, text, now)
    const exact = usageReset ?? Math.max(resetAtFrom(text, now) ?? 0, retryAfterMs(res, Infinity, now) ?? 0)
    const cd = exact > 0 ? exact : (member.quotaStrikes >= 2 ? QUOTA_COOL_2_MS : QUOTA_COOL_1_MS)
    member.cooldownUntil = Math.max(hold, now + cd)
    scheduleStateSave()
    return cd
  }
  // 非额度失败也做指数退避：同一成员反复 5xx/401/422 时越冷越久，避免每 5 分钟反复撞墙
  member.failStrikes = (member.failStrikes ?? 0) + 1
  member.errorTotal = (member.errorTotal ?? 0) + 1
  member.lastErrorAt = now
  const base = cooldownFor(res, status)
  const cd = Math.min(Math.max(base, base * 2 ** Math.min(4, member.failStrikes - 1)), 3_600_000)
  member.cooldownUntil = Math.max(hold, now + cd)
  scheduleStateSave()
  return cd
}
const shouldSkipProbe = (m, now = Date.now()) => m.cooldownUntil > now && (m.quotaStrikes > 0 || m.holdUntil > now)
/** 每日复检探活：只放行额度冷却（quotaStrikes>0）且不在 unlockAt hold 的成员；到点前不提前放行。 */
const shouldForceProbe = (m, now, includeCooling) => Boolean(includeCooling) && m.cooldownUntil > now && !(m.holdUntil > now) && m.quotaStrikes > 0

/** 非 2xx 里哪些值得换号重试。4xx/5xx 里只有限流和额度值得换。 */
function shouldSwitch(status, text) {
  if (isQuotaExhausted(status, text)) return true
  if (status === 400 && PROVIDER_400_RETRY_RE.test(text)) return true
  if (status === 429 || status === 402 || status === 408) return true
  // Cloudflare 的 "Access denied" 是 HTML 页，不含 quota/limit 字样；不认它就会把一个被拦的
  // key 的 403 原样透传给调用方（2026-12-12 实测 ocgo-3 被拦后并发请求全 403）。
  if (status === 403 && /quota|limit|exhaust|cloudflare|access denied|<!doctype html/i.test(text)) return true
  if (status === 401) return true
  // 上游内容安全/审核拒绝（NVIDIA 实测 422 input rejected by content safety screening）：
  // 换一个模型/账号往往能过，别把 422 原样甩给调用方。
  if (status === 422 && /content safety|content filter|moderation|safety|policy/i.test(text)) return true
  // 524（Cloudflare 源站超时）与其它 5xx 是上游过载，换号比原样透传给调用方更有用
  if (status === 524 || status >= 500) return true
  return false
}

// 网络错误（fetch failed / ECONNRESET）与并发、额度无关：只换号重试，绝不冷却 key
const NET_COOL_MS = 5_000
// 网络错（如共享 HTTP/2 连接被上游重置）不是某把 key 的问题：不占 tried 名额，先原地重试一次同成员，再错才换号
// 2026-12-22：大请求上传中段被重置常见，原地重试加到 2 次（保 pin 与 prompt cache），第 3 次起排除换号，总上限 4。
const NET_INPLACE_RETRIES = 2
const NET_RETRIES = 4
const NET_BACKOFF_MS = 250
function noteNetError(member, err) {
  const cause = err?.cause
  const base = cause?.code ?? cause?.message ?? err?.message ?? err
  // code 只有 ERR_HTTP2_STREAM_ERROR 时看不出上游复位原因，把 message 一起留下
  const code = String(base + (cause?.message && cause.message !== base ? ' ' + cause.message : '')).slice(0, 300)
  member.lastError = code
  member.errorTotal = (member.errorTotal ?? 0) + 1
  member.lastErrorAt = Date.now()
  scheduleStateSave()
  return { cooled: false, code }
}

// undici 自带的 headers/body/connect 超时（默认 300s 没等到响应头）也是慢上游，不走网络错原地重试。
const UNDICI_TIMEOUT_RE = /UND_ERR_(?:HEADERS|BODY|CONNECT)_TIMEOUT/
/** 慢上游超时（自身超时、undici 超时、客户端久等断开）：30s 起倍增减式，封顶 5m；第 10 次起 24h；成功一次清零（见 forwardInner 的 2xx 分支）。 */
function noteTimeout(member, why, now = Date.now()) {
  member.timeoutStrikes = (member.timeoutStrikes ?? 0) + 1
  member.lastError = 'timeout ' + why
  member.lastErrorAt = now
  const cd = member.timeoutStrikes >= TIMEOUT_HARD_STRIKES
    ? TIMEOUT_HARD_COOL_MS
    : Math.min(TIMEOUT_COOL_MS * 2 ** Math.min(10, member.timeoutStrikes - 1), TIMEOUT_COOL_MAX_MS)
  member.cooldownUntil = Math.max(member.cooldownUntil, now + cd)
  scheduleStateSave()
  return cd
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

async function attempt(member, body, signal, inbound, modelDef) {
  const url = member.baseURL.replace(/\/+$/, '') + '/chat/completions'
  // 透明代理：除下面这几个必须由本机决定的头，其余请求头原样带给上游——
  // 上游的思考开关有一部分是按自己的私有头判定的，漏一个就静默不思考。
  const headers = { ...(inbound ?? {}) }
  for (const drop of ['host', 'content-length', 'connection', 'accept-encoding', 'authorization', 'transfer-encoding']) {
    delete headers[drop]
  }
  headers['content-type'] = 'application/json'
  // noAuth 成员默认带 'Bearer anonymous'（kilo 等要）；omitAuth 成员（OVHcloud 匿名端口）带任何
  // Authorization 都 403，干脆不发这个头。
  if (hasAuth(member) && !member.omitAuth) headers.authorization = 'Bearer ' + (member.key || 'anonymous')
  Object.assign(headers, member.headers ?? {})
  // 默认最高思考档位：路由模型可以强制；成员可用 reasoningEffort 单独覆盖（只在验证过的上游才写）。
  const effort = member.reasoningEffort ?? modelDef?.forceReasoningEffort
  const payload = { ...body, model: member.model }
  // 上游不认的请求体字段（例：Gemini OpenAI 兼容层拒绝 "store"）：成员可列 dropBody 显式剔除。
  if (Array.isArray(member.dropBody)) for (const k of member.dropBody) delete payload[k]
  // 上游的思考参数名不统一（reasoning_effort / reasoning 等）：API 池导出的 reasoningParam 优先。
  if (effort) payload[member.reasoningParam || 'reasoning_effort'] = effort
  // 输出上限收紧（与 DSH 模型配置一致），上下文上限由 DSH 侧 contextWindow 控制。
  const outCap = member.maxTokens ?? modelDef?.maxTokens
  if (outCap) {
    if (Number(payload.max_tokens) > outCap) payload.max_tokens = outCap
    if (Number(payload.max_completion_tokens) > outCap) payload.max_completion_tokens = outCap
  }
  if (member.extraBody && typeof member.extraBody === 'object') Object.assign(payload, member.extraBody)
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal,
    ...(upstreamDispatcher ? { dispatcher: upstreamDispatcher } : {}),
  })
  return res
}

const LONE_SURROGATE_TEST_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** 清洗字符串中的字面 NUL（\u0000）与孤立 UTF-16 代理项：NVIDIA 等上游遇 NUL 直接 400 Invalid request，遇孤立代理项 422 content safety。 */
function sanitizeStringValue(s, stats) {
  const hasNul = s.includes('\u0000')
  const malformed = typeof s.isWellFormed === 'function' ? !s.isWellFormed() : LONE_SURROGATE_TEST_RE.test(s)
  if (!hasNul && !malformed) return s
  let out = s
  // 先规范化孤立代理项再剥离 NUL，避免 \uD800\u0000\uDC00 剥离后误拼成合法代理对
  if (malformed) {
    const matches = out.match(LONE_SURROGATE_RE)
    stats.surrogates += matches ? matches.length : 1
    out = typeof out.toWellFormed === 'function' ? out.toWellFormed() : out.replace(LONE_SURROGATE_RE, '\uFFFD')
  }
  if (hasNul) {
    let n = 0
    for (let i = out.indexOf('\u0000'); i !== -1; i = out.indexOf('\u0000', i + 1)) n++
    stats.nuls += n
    out = out.replaceAll('\u0000', '')
  }
  return out
}

/** 写时复制递归清洗请求体 JSON 字符串：干净分支零拷贝返回原引用，脏字符串按需净化并统计计数。 */
function sanitizeRequestBody(body) {
  const stats = { nuls: 0, surrogates: 0 }
  const setProp = (obj, key, val) => {
    if (key === '__proto__') Object.defineProperty(obj, key, { value: val, enumerable: true, writable: true, configurable: true })
    else obj[key] = val
  }
  const walk = (v) => {
    if (typeof v === 'string') return sanitizeStringValue(v, stats)
    if (Array.isArray(v)) {
      let next = null
      for (let i = 0; i < v.length; i++) {
        const nv = walk(v[i])
        if (nv !== v[i]) {
          if (!next) next = v.slice()
          next[i] = nv
        }
      }
      return next ?? v
    }
    if (v && typeof v === 'object') {
      let next = null
      const keys = Object.keys(v)
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]
        const nk = sanitizeStringValue(k, stats)
        const val = v[k]
        const nv = walk(val)
        if (nk !== k || nv !== val) {
          if (!next) {
            next = {}
            for (let j = 0; j < i; j++) setProp(next, keys[j], v[keys[j]])
          }
          setProp(next, nk, nv)
        } else if (next) {
          setProp(next, k, val)
        }
      }
      return next ?? v
    }
    return v
  }
  return { body: walk(body), stats }
}

function classifyForwardFailure(reason, tried, netFailures, timeouts) {
  if (timeouts && !netFailures) return 'timeout'
  if (netFailures >= NET_RETRIES || netFailures > tried) return 'network'
  if (tried) return 'exhausted'
  if (netFailures) return 'network'
  if (timeouts) return 'timeout'
  return reason
}

/**
 * 整轮失败（上游报错或中间环节报错）后等待 5s 再重试，最多 5 次；仍失败把最后一次错误交回消费端。
 * unknown-model 是配置错，重试无意义；客户端 abort 会打断等待。
 */
async function runForwardAttempts(inner, rawBody, signal, inbound, metrics, { max = FORWARD_RETRY_MAX, delayMs = FORWARD_RETRY_DELAY_MS } = {}) {
  let out
  for (let retryNo = 0; ; retryNo++) {
    out = await inner(rawBody, signal, inbound, metrics)
    if (!out?.error || out.error === 'unknown-model' || retryNo >= max) return out
    log('retry-forward model=' + (rawBody?.model ?? '-') + ' after ' + out.error + ' wait ' + fmtDuration(delayMs) + ' (' + (retryNo + 1) + '/' + max + ')')
    await sleepAbortable(delayMs, signal)
  }
}

async function forward(rawBody, signal, inbound) {
  const metrics = { keySwitched: false, modelSwitched: false }
  const firstTurn = isFirstTurnBody(rawBody)
  let out
  try {
    out = await runForwardAttempts(forwardInner, rawBody, signal, inbound, metrics)
  } catch (err) {
    recordRequestMetric({ failed: !signal?.aborted, keySwitched: metrics.keySwitched, modelSwitched: metrics.modelSwitched, firstTurn })
    throw err
  }
  recordRequestMetric({ failed: Boolean(out?.error) || (out?.res?.status ?? 0) >= 400, keySwitched: metrics.keySwitched, modelSwitched: metrics.modelSwitched, firstTurn })
  out.metrics = metrics
  return out
}

async function forwardInner(rawBody, signal, inbound, metrics) {
  const modelId = rawBody?.model
  const def = byModel.get(modelId)
  if (!def) return { error: 'unknown-model' }
  const { body, stats: sanitized } = sanitizeRequestBody(rawBody)
  const hasToolHistory = requestHasToolHistory(body)
  // 音视频模态：只把带 input_audio / video_url 的请求发给声明支持该模态的成员，避免静默丢音频或被 400 拒。
  const requiredMedia = requestMediaModalities(body)
  if (requiredMedia.size) log('media-req ' + def.id + ' ' + [...requiredMedia].sort().join('+'))
  if (sanitized.nuls > 0 || sanitized.surrogates > 0) {
    log('sanitize model=' + def.id + ' nuls=' + sanitized.nuls + ' surrogates=' + sanitized.surrogates)
  }
  if (def.forceReasoningEffort && !def.effortLogged) {
    def.effortLogged = true
    log('effort-pin ' + def.id + ' -> reasoning_effort=' + def.forceReasoningEffort)
  }
  const prefer = def.sticky ? sessionKeyFor(def, body, inbound) : null
  // opencode 的 WAF 按 session 拦并发：粘性对话按会话哈希，非粘性后台请求每次独立 session
  if (inbound) inbound['x-opencode-session'] = def.sticky
    ? 'ses_ar_' + (prefer ?? 0).toString(36)
    : 'ses_ar_bg_' + (++bgSeq).toString(36)
  // 池满或成员短暂冷却时先自己排队：DSH 收到 429 会走退避、并把这一轮判失败；
  // 这里等到 WAIT_MS 再报错，「上游抖一下」就只是慢一点，不会打断会话。
  const deadline = Date.now() + WAIT_MS
  const tried = new Set()
  const maxTries = Math.max(1, poolFor(def).reduce((n, p) => n + p.members.length, 0)) + NET_RETRIES
  let netFailures = 0
  let timeouts = 0
  let prevMember = null
  let skipMember = null
  let retrySame = null
  const keyOf = (m) => m.key || m.id
  const modelOf = (m) => m.model ?? modelId
  const notePick = (m) => {
    if (prevMember) {
      if (keyOf(prevMember) !== keyOf(m)) metrics.keySwitched = true
      if (modelOf(prevMember) !== modelOf(m)) metrics.modelSwitched = true
    }
    prevMember = m
  }
  // 网络错先原地重试一次同一成员（保住会话 pin 与上游 prompt cache）；再错才换号：本轮临时排除它，没有别的可用号时回退重试它。
  const pickForAttempt = () => {
    if (retrySame) {
      const m = retrySame
      retrySame = null
      const pool = poolsById.get(m.poolId)
      if (pool && !tried.has(m) && usable(pool, m, Date.now()) && !(hasToolHistory && m.rejectToolHistory === true) && memberSupportsMedia(m, requiredMedia)) return { member: m, pool, def }
    }
    if (!skipMember || tried.has(skipMember)) return pickAny(modelId, prefer, tried, { rejectToolHistory: hasToolHistory, requiredMedia })
    const ex = new Set(tried)
    ex.add(skipMember)
    const alt = pickAny(modelId, prefer, ex, { rejectToolHistory: hasToolHistory, requiredMedia })
    if (alt.member || alt.reason === 'unknown-model' || alt.reason === 'model-busy') return alt
    return pickAny(modelId, prefer, tried, { rejectToolHistory: hasToolHistory, requiredMedia })
  }
  const callAttempt = async (target, attemptSignal) => {
    const res = await attempt(target, body, attemptSignal, inbound, def)
    recordUpstreamAttemptMetric({ failed: !(res.status >= 200 && res.status < 300), status: res.status, ...memberMetricContext(target) })
    return res
  }
  for (let i = 0; i < maxTries; i++) {
    let hit = pickForAttempt()
    while (!hit.member && hit.reason !== 'unknown-model' && Date.now() < deadline && !signal?.aborted) {
      const soon = earliestFreeIn(def, tried, requiredMedia)
      // 真要等的是额度冷却（到期在 deadline 之后）：空等没意义，立刻把 429 交回去
      if (hit.reason === 'exhausted' && soon > deadline - Date.now()) break
      await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(50, soon))))
      hit = pickForAttempt()
    }
    if (!hit.member) return {
      error: classifyForwardFailure(hit.reason, tried.size, netFailures, timeouts),
      tried: tried.size,
      netFailures,
      timeouts,
    }
    const { member, pool } = hit
    notePick(member)
    member.inflight++
    pool.inflight++
    def.inflight++
    const startedAt = Date.now()
    let released = false
    const release = () => {
      if (released) return
      released = true
      member.inflight--
      pool.inflight--
      def.inflight--
      const age = Date.now() - startedAt
      if (age >= SLOW_LOG_MS) log('slow ' + member.id + ' ' + fmtDuration(age) + ' model=' + modelId + ' msgs=' + (body?.messages?.length ?? 0))
    }
    member.served++
    // 单次尝试超时：客户端断开（外层 signal）保持 AbortError 语义；超时则按换号处理，把槽让出来。
    const attemptCtl = new AbortController()
    let timedOut = false
    const onOuterAbort = () => attemptCtl.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) attemptCtl.abort(signal.reason)
      else signal.addEventListener('abort', onOuterAbort, { once: true })
    }
    const attemptTimeoutMs = body?.stream === true && STREAM_REQUEST_TIMEOUT_MS ? STREAM_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS
    const attemptTimer = attemptTimeoutMs
      ? setTimeout(() => { timedOut = true; attemptCtl.abort(new Error('upstream timeout')) }, attemptTimeoutMs)
      : null
    const cleanupAttempt = () => {
      if (attemptTimer) clearTimeout(attemptTimer)
      signal?.removeEventListener?.('abort', onOuterAbort)
    }
    try {
      let res = await callAttempt(member, attemptCtl.signal)
      if (res.status >= 200 && res.status < 300) {
        member.lastOkAt = Date.now()
        clearMemberFailures(member)
        pinSession(def, prefer, member)
        return { res, member, pool, release }
      }
      let text = await res.text()
      // SenseNova tpm 桶打满：不冷却不换号，隔 1s 原地重试，最多 5 次；
      // 5 次后还是同一个错误就把上游 429 原样返回调用方（不冷却、不换号）。
      if (isTpmExhausted(res.status, text)) {
        let retries = 0
        member.lastError = res.status + ' ' + text.slice(0, 240)
        while (retries < TPM_MAX_RETRIES) {
          retries++
          log('tpm-retry ' + member.id + ' wait ' + fmtDuration(TPM_RETRY_DELAY_MS) + ' (' + retries + '/' + TPM_MAX_RETRIES + ')')
          await sleepAbortable(TPM_RETRY_DELAY_MS, attemptCtl.signal)
          res = await callAttempt(member, attemptCtl.signal)
          if (res.status >= 200 && res.status < 300) break
          text = await res.text()
          if (!isTpmExhausted(res.status, text)) break
          member.lastError = res.status + ' ' + text.slice(0, 240)
        }
        if (res.status >= 200 && res.status < 300) {
          member.lastOkAt = Date.now()
          clearMemberFailures(member)
          pinSession(def, prefer, member)
          return { res, member, pool, release }
        }
        if (isTpmExhausted(res.status, text)) {
          member.lastError = res.status + ' ' + text.slice(0, 240)
          scheduleStateSave()
          log('tpm-giveup ' + member.id + ' after ' + retries + ' retries -> ' + res.status + ' passthrough')
          const headers = new Map([['content-type', res.headers.get('content-type') ?? 'application/json']])
          const retryAfter = res.headers.get('retry-after')
          if (retryAfter) headers.set('retry-after', retryAfter)
          return { res: { status: res.status, headers, textBody: text }, member, pool, release }
        }
      }
      member.lastError = res.status + ' ' + text.slice(0, 240)
      scheduleStateSave()
      if (!shouldSwitch(res.status, text)) {
        log('passthrough ' + member.id + ' -> ' + res.status + ' ' + text.replace(/\s+/g, ' ').slice(0, 200))
        return { res: jsonResponse(res.status, text), member, pool, release }
      }
      const cd = applyFailureCooldown(member, res, res.status, text)
      prunePinsForMember(member)
      recordSwitchMetric(memberMetricContext(member))
      tried.add(member)
      release()
      log('switch ' + member.id + ' -> ' + res.status + ' cool ' + fmtDuration(cd) + (isQuotaExhausted(res.status, text) ? ' (quota#' + member.quotaStrikes + ')' : ''))
    } catch (err) {
      release()
      const age = Date.now() - startedAt
      // undici 自带的 headers/body/connect 超时也是慢上游：和自身超时一样冷却换号，不做「网络错原地重试」，
      // 否则会继续撞同一个 5 分钟没回响应头的慢成员。
      const undiciTimeout = !timedOut && !signal?.aborted && UNDICI_TIMEOUT_RE.test(String(err?.cause?.code ?? err?.message ?? ''))
      recordUpstreamAttemptMetric({
        failed: !signal?.aborted,
        ...(signal?.aborted ? {} : { outcome: timedOut || undiciTimeout ? 'timeout' : 'network' }),
        ...memberMetricContext(member),
      })
      if (signal?.aborted) {
        // DSH 5 分钟流空闲超时 / 用户取消断开：等了这么久才断，说明这个成员慢到不可用。冷却它并解除粘性，
        // 否则 DSH 10s 后的重试还会撞回同一个慢成员（2026-12-22 08:36 stepfun 连续 4 次 5 分钟超时）。
        if (age >= ABORT_SLOW_MS) {
          const cd = noteTimeout(member, 'aborted ' + fmtDuration(age))
          prunePinsForMember(member, Date.now(), true)
          recordSwitchMetric(memberMetricContext(member))
          log('switch ' + member.id + ' -> abort-slow cool ' + fmtDuration(cd) + ' (' + fmtDuration(age) + ')')
        }
        throw err
      }
      if (timedOut || undiciTimeout) {
        const why = timedOut ? fmtDuration(attemptTimeoutMs) : 'undici-timeout'
        if (undiciTimeout) noteNetError(member, err)
        const cd = noteTimeout(member, why)
        tried.add(member)
        prunePinsForMember(member, Date.now(), true)
        timeouts++
        recordSwitchMetric(memberMetricContext(member))
        log('switch ' + member.id + ' -> timeout cool ' + fmtDuration(cd) + ' (' + why + ')')
        continue
      }
      if (err?.name === 'AbortError') throw err
      netFailures++
      const { code } = noteNetError(member, err)
      // 前 NET_INPLACE_RETRIES 次网络错原地重试同一成员：socket 抖动不该换 key，pin 与上游 prompt cache 都要保住
      if (netFailures <= NET_INPLACE_RETRIES) {
        retrySame = member
        log('retry ' + member.id + ' in-place (' + netFailures + '/' + NET_INPLACE_RETRIES + '): ' + code)
      } else {
        skipMember = member
        if (prefer != null && pins.get(prefer) === member) { pins.delete(prefer); schedulePinsSave() }
        log('switch ' + member.id + ' -> net-error retry (' + netFailures + '/' + NET_RETRIES + '): ' + code)
      }
      if (netFailures >= NET_RETRIES) break
      if (i + 1 < maxTries) await sleepAbortable(Math.min(NET_BACKOFF_MS * netFailures, 2_000), attemptCtl.signal)
    } finally {
      cleanupAttempt()
    }
  }
  return {
    error: classifyForwardFailure('exhausted', tried.size, netFailures, timeouts),
    tried: tried.size,
    netFailures,
    timeouts,
  }
}

function jsonResponse(status, text) {
  return { status, headers: new Map([['content-type', 'application/json']]), textBody: text }
}

function snapshot() {
  const now = Date.now()
  return {
    at: new Date(now).toISOString(),
    quarantine: {
      models: [...QUARANTINE.models.values()],
      members: [...QUARANTINE.members.values()],
    },
    probeInMs: nextProbeAt > now ? nextProbeAt - now : 0,
    usageInMs: nextUsageAt > now ? nextUsageAt - now : 0,
    usageSummary: usageLedger.summary(now),
    loginCheckInMs: nextLoginCheckAt > now ? nextLoginCheckAt - now : 0,
    nextLoginCheckAt: nextLoginCheckAt ? new Date(nextLoginCheckAt).toISOString() : null,
    checkingAll: Boolean(loginCheckAllInFlight),
    pools: pools.map(p => ({
      id: p.id,
      label: p.label,
      inflight: p.inflight,
      maxConcurrent: p.maxConcurrent === Infinity ? null : p.maxConcurrent,
      usageOnly: p.members.length > 0 && p.members.every(m => m.usageOnly),
      members: p.members.map(m => ({
        id: m.id,
        label: m.label ?? m.id,
        model: m.model,
        input: Array.isArray(m.input) ? m.input : null,
        served: m.served,
        inflight: m.inflight,
        maxConcurrent: m.maxConcurrent ?? 5,
        usageOnly: Boolean(m.usageOnly),
        cooldownMs: Math.max(0, m.cooldownUntil - now),
        unlockAt: m.holdUntil ? new Date(m.holdUntil).toISOString() : null,
        quotaStrikes: m.quotaStrikes,
        failStrikes: m.failStrikes ?? 0,
        errorTotal: m.errorTotal ?? 0,
        lastErrorAt: m.lastErrorAt ? new Date(m.lastErrorAt).toISOString() : null,
        keyLoaded: hasAuth(m),
        noAuth: m.noAuth === true,
        aaScore: m.aaScore ?? null,
        contextWindow: m.contextWindow ?? null,
        lastOkAt: m.lastOkAt ? new Date(m.lastOkAt).toISOString() : null,
        lastProbeAt: m.lastProbeAt ? new Date(m.lastProbeAt).toISOString() : null,
        lastError: m.lastError,
        spent: m.spent,
        billing: m.billing,
        usage: m.usage,
        usageKind: usageKindOf(m),
        loginError: m.loginError,
        lastLoginAt: m.lastLoginOkAt ? new Date(m.lastLoginOkAt).toISOString() : null,
        loginEnabled: m.loginEnabled,
        loginState: m.loginState,
        checking: Boolean(m.loginChecking),
        lastLoginCheckAt: m.lastLoginCheckAt ? new Date(m.lastLoginCheckAt).toISOString() : null,
        lastLoginOnlineAt: m.lastLoginOnlineAt ? new Date(m.lastLoginOnlineAt).toISOString() : null,
        lastLoginAttemptAt: m.lastLoginAttemptAt ? new Date(m.lastLoginAttemptAt).toISOString() : null,
      })),
    })),
    models: [...byModel.values()].map(m => ({
      id: m.id,
      name: m.name ?? m.id,
      pools: m.pools,
      inflight: m.inflight,
      maxConcurrent: m.maxConcurrent === Infinity ? null : m.maxConcurrent,
      priority: Boolean(m.priority),
      sticky: Boolean(m.sticky),
      fixedSession: Boolean(m.fixedSession),
      contextWindow: m.contextWindow ?? null,
      maxTokens: m.maxTokens ?? null,
      forceReasoningEffort: m.forceReasoningEffort ?? null,
    })),
  }
}

// ── 每小时探活：1 token 打一次，通了就解除冷却（失败则记冷却）─────────────
let nextProbeAt = Date.now() + 3_000
async function probeAll({ includeCooling = false } = {}) {
  const jobs = []
  const now = Date.now()
  let probed = 0
  for (const m of allMembers) {
    if (!hasAuth(m)) continue
    // 仍在耗尽冷却期（3h / 3d）的 key 不提前探活，免得提前升档或反复撞墙
    // 每日复检（includeCooling）例外：只放行额度冷却且不在 unlockAt hold 的成员，探一次是否已恢复；
    // 失败时 applyFailureCooldown 看到冷却未到点不会再升档，成功则由 clearMemberFailures 清零档位。
    const forced = shouldForceProbe(m, now, includeCooling)
    if (!forced && shouldSkipProbe(m, now)) continue
    probed++
    jobs.push((async () => {
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 30_000)
      try {
        // opencode 不带 session 头直接回 400 MissingSessionID
        const res = await attempt(m, { messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, stream: false }, ctl.signal, { 'x-opencode-session': 'ses_ar_probe_' + m.id })
        m.lastProbeAt = Date.now()
        if (res.status >= 200 && res.status < 300) {
          clearMemberFailures(m)
          // 非流式响应把计费读数放在 usage.opencode 里（billing_source / list_cost / allowance）
          const data = await res.json().catch(() => null)
          const bill = data?.usage?.opencode
          const used = normalizeUsage(data?.usage)
          if (used) usageLedger.record(used, Date.now(), memberMetricContext(m))
          if (bill) {
            m.billing = { source: bill.billing_source ?? null, cost: bill.list_cost ?? null, allowance: bill.allowance ?? null, at: Date.now() }
            if (Number.isFinite(bill.list_cost)) m.spent += bill.list_cost
          }
        }
        else {
          const text = await res.text()
          m.lastError = res.status + ' ' + text.slice(0, 240)
          if (isTpmExhausted(res.status, text)) {
            // tpm 桶限速不是成员故障：探活不冷却，免得每小时探活把刚恢复的号又禁 1 分钟
            log('probe ' + m.id + ' -> ' + res.status + ' tpm (no cooldown)')
          } else if (shouldSwitch(res.status, text)) {
            const cd = applyFailureCooldown(m, res, res.status, text)
            prunePinsForMember(m)
            log('probe ' + m.id + ' -> ' + res.status + ' cool ' + fmtDuration(cd) + (isQuotaExhausted(res.status, text) ? ' (quota#' + m.quotaStrikes + ')' : ''))
          }
          scheduleStateSave()
        }
      } catch (err) {
        m.lastError = String(err?.message ?? err).slice(0, 240)
        scheduleStateSave()
      } finally { clearTimeout(timer) }
    })())
  }
  const t0 = Date.now()
  await Promise.allSettled(jobs)
  nextProbeAt = Date.now() + PROBE_MS
  const cooling = allMembers.filter(m => m.cooldownUntil > Date.now()).length
  log('probe done in ' + (Date.now() - t0) + 'ms; probed=' + probed + '; ' + cooling + ' cooling')
  return { probed, cooling }
}

// ── 上游额度/余额采集：定时读，失败只写错因，不影响转发路径 ──────────────
let nextUsageAt = USAGE_ENABLED ? Date.now() + 5_000 : 0
const cookieCaches = new Map()
const cookieInFlight = new Map()

class UsageUnavailable extends Error {}

function usageKindOf(m) {
  if (m.usageKind) return m.usageKind
  const u = String(m.baseURL || '')
  if (u.includes('opencode.ai')) return 'opencode-go'
  if (u.includes('open-design.ai')) return 'opendesign'
  if (u.includes('sensenova.cn')) return 'sensenova'
  return 'none'
}

function clampPct(n) {
  const x = Number(n)
  return Number.isFinite(x) ? Math.min(100, Math.max(0, x)) : null
}

function usageFromOpencode(data, now = Date.now()) {
  const u = data?.usage ?? data ?? {}
  const labels = { rolling: '5 小时', weekly: '本周', monthly: '本月' }
  const windows = []
  for (const key of ['rolling', 'weekly', 'monthly']) {
    const w = u[key]
    if (!w || typeof w !== 'object') continue
    windows.push({
      key,
      label: labels[key],
      usedPct: clampPct(w.percent),
      resetsAt: w.resetsAt ?? w.resets_at ?? null,
      status: w.status ?? null,
    })
  }
  if (!windows.length) return { kind: 'opencode-go', status: 'error', at: now, message: '响应里没有额度窗口' }
  return { kind: 'opencode-go', status: 'ok', at: now, plan: 'Go', windows }
}

function usageFromOpenDesign(data, now = Date.now()) {
  const windows = []
  for (const w of data?.designPlanWindows ?? []) {
    const limit = Number(w.limitCredits)
    const remaining = Number(w.remainingCredits)
    const usedPct = Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)
      ? clampPct((limit - remaining) / limit * 100) : null
    windows.push({
      key: w.kind ?? 'window',
      label: w.kind === '5h' ? '5 小时' : w.kind === '7d' ? '7 天' : String(w.kind ?? '窗口'),
      usedPct,
      remaining: Number.isFinite(remaining) ? remaining : null,
      limit: Number.isFinite(limit) ? limit : null,
      unit: 'credits',
      resetsAt: w.resetsAt ?? w.resets_at ?? null,
    })
  }
  const balanceUsd = Number(data?.wallet?.balanceUsd)
  const balance = Number.isFinite(balanceUsd) ? { amount: balanceUsd, currency: 'USD', label: '钱包' } : null
  if (!windows.length && !balance) return { kind: 'opendesign', status: 'error', at: now, message: '响应里没有额度窗口' }
  const tier = data?.plan?.tier
  return { kind: 'opendesign', status: 'ok', at: now, plan: tier ? String(tier).toUpperCase() : null, windows, balance }
}

function usageFromSenseNova(data, now = Date.now()) {
  const windows = []
  for (const p of data?.pools ?? data?.data?.pools ?? []) {
    const name = p.name || (p.pool_type === 'default' ? '通用积分池' : p.pool_type === 'dedicated' ? '专属积分池' : '积分池')
    const pushWindow = (label, w) => {
      const remaining = Number(w.remaining ?? w.remaining_credits ?? w.credits_remaining)
      const limit = Number(w.limit ?? w.total ?? w.credits_limit)
      const usedPct = Number.isFinite(remaining) && Number.isFinite(limit) && limit > 0
        ? clampPct((limit - remaining) / limit * 100) : null
      windows.push({
        key: name + ':' + label,
        label: name + (label ? ' · ' + label : ''),
        poolType: p.pool_type ?? null,
        usedPct,
        remaining: Number.isFinite(remaining) ? remaining : null,
        limit: Number.isFinite(limit) ? limit : null,
        unit: '积分',
        resetsAt: w.resets_at ?? w.reset_at ?? w.resetsAt ?? null,
      })
    }
    const w5 = p.window_5h ?? p.window5h ?? p.window_5_h
    const w7 = p.window_7d ?? p.window7d ?? p.window_7_d
    if (w5) pushWindow('5 小时', w5)
    if (w7) pushWindow('7 天', w7)
    if (!w5 && !w7 && (p.remaining != null || p.limit != null)) pushWindow('', p)
  }
  if (!windows.length) return { kind: 'sensenova', status: 'error', at: now, message: '响应里没有积分池窗口' }
  return { kind: 'sensenova', status: 'ok', at: now, windows }
}

const AGY_BIN = config.agyBin || join(HOME, '.local/bin/agy')

function usageFromAgy(data, now = Date.now()) {
  const groups = data?.command?.data?.groups ?? data?.groups ?? []
  const groupLabel = name => {
    const s = String(name ?? '').trim()
    if (/^gemini/i.test(s)) return 'Gemini'
    if (/claude/i.test(s) && /gpt/i.test(s)) return 'Claude / GPT'
    return s.replace(/\s+models?$/i, '') || 'Antigravity'
  }
  const windowLabel = w => w === 'weekly' ? '本周' : w === '5h' ? '5 小时' : String(w || '窗口')
  const windows = []
  for (const g of Array.isArray(groups) ? groups : []) {
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      const frac = Number(b?.remaining_fraction)
      const usedPct = Number.isFinite(frac) ? clampPct((1 - frac) * 100) : null
      windows.push({
        key: String(b?.id ?? ((g?.name ?? 'agy') + ':' + (b?.window ?? windows.length))),
        label: groupLabel(g?.name) + ' · ' + windowLabel(b?.window),
        usedPct,
        resetsAt: b?.reset_time ?? null,
      })
    }
  }
  if (!windows.length) return { kind: 'agy-cli', status: 'error', at: now, message: 'agy usage 响应里没有额度窗口' }
  return { kind: 'agy-cli', status: 'ok', at: now, windows }
}

function execFileText(bin, args, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || err?.message || err).trim().split('\n').pop()
        return reject(new UsageUnavailable('agy CLI 读取失败：' + String(detail || '未知错误').slice(0, 180)))
      }
      resolve(String(stdout || ''))
    })
  })
}

async function readAgyUsage() {
  const out = await execFileText(AGY_BIN, ['usage', '--json'])
  let data = null
  try { data = JSON.parse(out.trim()) } catch { throw new UsageUnavailable('agy usage 输出不是 JSON：' + out.trim().slice(0, 120)) }
  if (data?.status && data.status !== 'SUCCESS') throw new UsageUnavailable('agy CLI 未登录或额度读取失败（' + data.status + '）')
  if (!data?.command?.data?.groups) throw new UsageUnavailable('agy usage 响应里没有额度分组')
  return usageFromAgy(data)
}

function cdpClient(webSocketDebuggerUrl, port = CDP_PORT) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(webSocketDebuggerUrl)
    let seq = 0
    const pending = new Map()
    const rejectPending = (err) => {
      for (const p of pending.values()) { clearTimeout(p.timer); p.rej(err) }
      pending.clear()
    }
    const connectTimer = setTimeout(() => { try { ws.close() } catch {}; reject(new Error('连接浏览器调试端口超时')) }, 5000)
    ws.onopen = () => {
      clearTimeout(connectTimer)
      resolve({
        send(method, params = {}, sessionId) {
          return new Promise((res, rej) => {
            const id = ++seq
            const timer = setTimeout(() => { pending.delete(id); rej(new Error('CDP ' + method + ' 超时')) }, 8000)
            pending.set(id, { res, rej, timer })
            ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }))
          })
        },
        close() { try { ws.close() } catch {} },
      })
    }
    ws.onerror = () => { clearTimeout(connectTimer); reject(new Error('连不上浏览器调试端口 ' + port)) }
    ws.onclose = () => { clearTimeout(connectTimer); rejectPending(new Error('浏览器调试连接已关闭')) }
    ws.onmessage = (ev) => {
      let m
      try { m = JSON.parse(ev.data) } catch { return }
      const p = pending.get(m.id)
      if (!p) return
      pending.delete(m.id)
      clearTimeout(p.timer)
      if (m.error) p.rej(new Error(m.error.message || 'CDP 调用失败'))
      else p.res(m.result)
    }
  })
}

async function openBrowserCdp(port = CDP_PORT) {
  if (typeof WebSocket === 'undefined') throw new Error('当前 Node 没有 WebSocket')
  let res
  try {
    res = await fetch('http://127.0.0.1:' + port + '/json/version', { signal: AbortSignal.timeout(3000) })
  } catch (err) {
    throw new UsageUnavailable('连不上浏览器调试端口 ' + port + '（登录浏览器未启动？systemctl --user status dsh-login-*）')
  }
  if (!res.ok) throw new UsageUnavailable('浏览器调试端口 ' + port + ' 返回 HTTP ' + res.status)
  const { webSocketDebuggerUrl } = await res.json()
  if (!webSocketDebuggerUrl) throw new UsageUnavailable('浏览器调试端口 ' + port + ' 没返回 WebSocket 地址')
  try { return await cdpClient(webSocketDebuggerUrl, port) }
  catch (err) { throw new UsageUnavailable(String(err?.message ?? err)) }
}

async function readCdpCookies(port = CDP_PORT) {
  const cdp = await openBrowserCdp(port)
  try {
    const result = await cdp.send('Storage.getCookies', {})
    return result?.cookies ?? []
  } finally { cdp.close() }
}

// SenseNova 控制台把登录态放在 localStorage.access_token（请求头 Authorization: Bearer），
// 不是 cookie。借用已有页面或开一个不抢焦点的后台页到同源轻页面读值，读完立刻关掉。
async function readCdpLocalStorageValue(origin, probeUrl, key, port = CDP_PORT) {
  const cdp = await openBrowserCdp(port)
  let createdId = null
  try {
    const targets = await cdp.send('Target.getTargets')
    const existing = (targets?.targetInfos ?? []).find(t => t.type === 'page' && String(t.url || '').startsWith(origin + '/'))
    let targetId = existing?.targetId
    if (!targetId) {
      const created = await cdp.send('Target.createTarget', { url: 'about:blank', background: true })
      targetId = created.targetId
      createdId = targetId
    }
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    if (createdId) {
      await cdp.send('Page.enable', {}, sessionId)
      await cdp.send('Page.navigate', { url: probeUrl }, sessionId)
      const deadline = Date.now() + 5000
      let reached = false
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 150))
        try {
          const loc = await cdp.send('Runtime.evaluate', { expression: 'location.origin', returnByValue: true }, sessionId)
          if (loc?.result?.value === origin) { reached = true; break }
        } catch {}
      }
      if (!reached) throw new Error('读浏览器 localStorage 失败：页面未打开 ' + origin)
    }
    const r = await cdp.send('Runtime.evaluate', { expression: 'localStorage.getItem(' + JSON.stringify(key) + ')', returnByValue: true }, sessionId)
    return typeof r?.result?.value === 'string' ? r.result.value : ''
  } finally {
    if (createdId) { try { await cdp.send('Target.closeTarget', { targetId: createdId }) } catch {} }
    cdp.close()
  }
}

async function browserCookies(port = CDP_PORT, force = false) {
  const now = Date.now()
  const cache = cookieCaches.get(port) ?? { at: 0, cookies: [], error: null }
  if (!force && now - cache.at < 60_000) {
    if (cache.error) throw new UsageUnavailable(cache.error)
    return cache.cookies
  }
  if (cookieInFlight.has(port)) return cookieInFlight.get(port)
  const p = (async () => {
    try {
      const cookies = await readCdpCookies(port)
      cookieCaches.set(port, { at: Date.now(), cookies, error: null })
      return cookies
    } catch (err) {
      cookieCaches.set(port, { at: Date.now(), cookies: [], error: String(err?.message ?? err) })
      throw err
    } finally { cookieInFlight.delete(port) }
  })()
  cookieInFlight.set(port, p)
  return p
}

function cookieHeaderFor(cookies, host) {
  const now = Date.now() / 1000
  return (cookies ?? []).filter(c => {
    const d = String(c.domain || '').replace(/^\./, '')
    const hostOk = host === d || host.endsWith('.' + d)
    const live = c.session || !c.expires || Number(c.expires) > now
    return hostOk && live
  }).map(c => c.name + '=' + c.value).join('; ')
}

async function getJson(url, opts = {}, timeoutMs = 15_000) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs), ...(upstreamDispatcher ? { dispatcher: upstreamDispatcher } : {}) })
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch {}
  return { res, text, data }
}

async function readOpencodeUsage(m) {
  const base = String(m.baseURL || '').replace(/\/+$/, '')
  const url = m.usageUrl || base.replace(/\/openai\/v1$/, '') + '/v1/usage'
  let lastErr
  for (let i = 0; i < 3; i++) {
    try {
      const { res, text, data } = await getJson(url, { headers: { authorization: 'Bearer ' + m.key, accept: 'application/json' } })
      if (!res.ok || !data) {
        const err = new Error('usage ' + res.status + ' ' + text.slice(0, 100))
        err.noRetry = true
        throw err
      }
      return usageFromOpencode(data)
    } catch (err) {
      lastErr = err
      if (err?.noRetry || i === 2) break
      await new Promise(resolve => setTimeout(resolve, 500 * (i + 1)))
    }
  }
  throw lastErr
}

async function openDesignWorkspaceFor(m, jar, force = false) {
  if (m.workspaceId) return m.workspaceId
  if (!force && m.workspaceCache && Date.now() - m.workspaceCache.at < 600_000) return m.workspaceCache.id
  const api = 'https://amr-api.open-design.ai'
  const headers = { cookie: jar, accept: 'application/json', origin: 'https://open-design.ai' }
  const list = await getJson(api + '/api/v1/workspaces', { headers })
  if (list.res.status === 401 || list.res.status === 403) throw new UsageUnavailable('OpenDesign 登录态失效，请在浏览器重新登录')
  if (!list.res.ok) throw new Error('workspaces ' + list.res.status + ' ' + list.text.slice(0, 80))
  for (const w of list.data?.items ?? []) {
    const keys = await getJson(api + '/api/v1/workspaces/' + encodeURIComponent(w.workspaceId) + '/runtime-api-keys', { headers })
    if (!keys.res.ok) continue
    const hit = (keys.data?.keys ?? []).find(k => k.keyPrefix && m.key && String(m.key).startsWith(k.keyPrefix))
    if (hit) { m.workspaceCache = { id: w.workspaceId, at: Date.now() }; return w.workspaceId }
  }
  throw new UsageUnavailable('浏览器登录的 OpenDesign 账号里没有匹配这把 key 的订阅（属于其他账号时需登录那个账号一次）')
}

async function readOpenDesignUsage(m) {
  const api = 'https://amr-api.open-design.ai'
  if (m.login?.kind === 'opendesign-google' && !String(m.login.email || (m.login.emailRef ? credentials[m.login.emailRef] : '') || '').trim()) {
    throw new UsageUnavailable('OpenDesign 账号尚未配置登录凭据（需要该 key 所属账号的 Google 登录）')
  }
  const port = m.browserPort ?? CDP_PORT
  let cookies = await browserCookies(port)
  let jar = cookieHeaderFor(cookies, 'amr-api.open-design.ai')
  if (!jar) throw new UsageUnavailable('浏览器没有 OpenDesign 登录态')
  let wsId = await openDesignWorkspaceFor(m, jar)
  const fetchSnap = (id, c) => getJson(api + '/api/v1/workspaces/' + encodeURIComponent(id) + '/billing/snapshot', {
    headers: { cookie: c, accept: 'application/json', origin: 'https://open-design.ai' },
  })
  let r = await fetchSnap(wsId, jar)
  if (r.res.status === 401 || r.res.status === 403) {
    cookieCaches.delete(port)
    m.workspaceCache = null
    cookies = await browserCookies(port, true)
    jar = cookieHeaderFor(cookies, 'amr-api.open-design.ai')
    if (!jar) throw new UsageUnavailable('浏览器没有 OpenDesign 登录态')
    wsId = await openDesignWorkspaceFor(m, jar, true)
    r = await fetchSnap(wsId, jar)
    if (r.res.status === 401 || r.res.status === 403) throw new UsageUnavailable('OpenDesign 登录态失效，请在浏览器重新登录')
  }
  if (!r.res.ok || !r.data) throw new Error('billing/snapshot ' + r.res.status + ' ' + r.text.slice(0, 100))
  return usageFromOpenDesign(r.data)
}

function senseNovaAuthHeaders(token, cookie) {
  const headers = { accept: 'application/json', origin: 'https://platform.sensenova.cn', referer: 'https://platform.sensenova.cn/' }
  if (token) headers.authorization = 'Bearer ' + token
  if (cookie) headers.cookie = cookie
  return headers
}

async function readSenseNovaUsage(m) {
  const port = m.browserPort ?? CDP_PORT
  const token = await readCdpLocalStorageValue('https://platform.sensenova.cn', 'https://platform.sensenova.cn/robots.txt', 'access_token', port)
  let cookie = ''
  if (!token) {
    const cookies = await browserCookies(port)
    cookie = cookieHeaderFor(cookies, 'platform.sensenova.cn')
  }
  if (!token && !cookie) throw new UsageUnavailable('浏览器未登录 SenseNova（在 platform.sensenova.cn 登录一次即可）')
  const { res, text, data } = await getJson('https://platform.sensenova.cn/lite/console/v1/tokenplan/pool-usage', {
    headers: senseNovaAuthHeaders(token, cookie),
  })
  if (res.status === 401 || res.status === 403 || String(res.url || '').includes('/login')) {
    cookieCaches.delete(port)
    throw new UsageUnavailable(token ? 'SenseNova 登录态已失效（在浏览器重新登录一次）' : '浏览器未登录 SenseNova（在 platform.sensenova.cn 登录一次即可）')
  }
  if (!res.ok || !data) {
    if (/<html/i.test(text)) throw new UsageUnavailable('浏览器未登录 SenseNova（在 platform.sensenova.cn 登录一次即可）')
    throw new Error('pool-usage ' + res.status + ' ' + text.slice(0, 100))
  }
  return usageFromSenseNova(data)
}

function readUsageFor(m, kind) {
  if (kind === 'opencode-go') return readOpencodeUsage(m)
  if (kind === 'opendesign') return readOpenDesignUsage(m)
  if (kind === 'agy-cli') return readAgyUsage(m)
  return readSenseNovaUsage(m)
}

function isAuthFailure(err) {
  if (!(err instanceof UsageUnavailable)) return false
  return /登录态|未登录|没有匹配这把 key/.test(String(err?.message ?? ''))
}

function loginReasonMessage(reason) {
  const r = String(reason || '')
  if (r === 'no_session') return '浏览器未登录（没有登录态）'
  if (r === 'expired') return '登录态已失效'
  if (r === 'login_page') return '被跳转到登录页'
  if (r === 'wrong_account') return '登录浏览器里的账号与配置邮箱不一致'
  return '登录态无效' + (r ? '（' + r.slice(0, 80) + '）' : '')
}

function isoOf(ms) { return ms ? new Date(ms).toISOString() : null }
function loginMembers() { return allMembers.filter(m => m.loginEnabled) }

function accountsSnapshot() {
  const now = Date.now()
  return {
    at: new Date(now).toISOString(),
    loginCheckIntervalMs: LOGIN_CHECK_MS,
    nextLoginCheckAt: nextLoginCheckAt ? new Date(nextLoginCheckAt).toISOString() : null,
    checkingAll: Boolean(loginCheckAllInFlight),
    accounts: allMembers.map(m => {
      const pool = poolsById.get(m.poolId)
      return {
        id: m.id,
        label: m.label ?? m.id,
        poolId: m.poolId,
        poolLabel: pool?.label ?? m.poolId,
        loginEnabled: Boolean(m.loginEnabled),
        loginKind: m.loginEnabled ? (m.login?.kind ?? null) : null,
        loginState: m.loginState,
        checking: Boolean(m.loginChecking),
        lastLoginCheckAt: isoOf(m.lastLoginCheckAt),
        lastLoginOnlineAt: isoOf(m.lastLoginOnlineAt),
        lastLoginOkAt: isoOf(m.lastLoginOkAt),
        lastLoginAttemptAt: isoOf(m.lastLoginAttemptAt),
        loginError: m.loginError ?? null,
        apiProbe: {
          lastOkAt: isoOf(m.lastOkAt),
          lastProbeAt: isoOf(m.lastProbeAt),
          lastError: m.lastError ?? null,
          cooldownMs: Math.max(0, m.cooldownUntil - now),
        },
        usageStatus: m.usage?.status ?? null,
        usageMessage: m.usage?.message ?? null,
      }
    }),
  }
}

function notifyLoginFailure(m) {
  if (m.loginNotifyEpisode) return
  m.loginNotifyEpisode = true
  const reason = String(m.loginError || '未知原因').replace(/\s+/g, ' ').slice(0, 180)
  const text = '账号「' + (m.label ?? m.id) + '」自动重登失败：' + reason
  log('notify auto-relogin failure: ' + m.id)
  if (config.desktopNotify === false || process.env.AUTO_ROUTER_DISABLE_NOTIFY === '1') return
  const cmd = process.env.AUTO_ROUTER_NOTIFY_CMD || config.notifyCommand || join(HOME, '.local/bin/pstool-desktop')
  if (!existsSync(cmd)) { log('notify skipped: missing ' + cmd); return }
  try {
    const child = spawn(cmd, ['--notice', text, '--seconds', '12'], { detached: true, stdio: 'ignore', env: { ...process.env } })
    child.on('error', err => log('notify failed: ' + String(err?.message ?? err).slice(0, 160)))
    child.unref()
  } catch (err) { log('notify failed: ' + String(err?.message ?? err).slice(0, 160)) }
}

function runLoginCheckScript(memberId) {
  return new Promise((resolve) => {
    execFile(process.execPath, [LOGIN_SCRIPT, '--member', memberId, '--check'], {
      timeout: 45_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env },
    }, (err, stdout, stderr) => {
      let out = null
      for (const line of String(stdout || '').trim().split('\n').reverse()) {
        try { out = JSON.parse(line); break } catch {}
      }
      if (out?.check === true && out.ok === true && typeof out.online === 'boolean') {
        resolve({ ok: true, online: out.online, reason: out.reason || '' })
        return
      }
      const raw = out?.error || String(stderr || err?.message || '检查脚本失败').trim().split('\n').pop() || '检查脚本失败'
      resolve({ ok: false, online: null, error: String(raw).replace(/\s+/g, ' ').slice(0, 220) })
    })
  })
}

function checkLoginOne(m) {
  if (!m.loginEnabled) return Promise.resolve({ online: null, notApplicable: true })
  if (m.loginCheckInFlight) return m.loginCheckInFlight
  m.loginChecking = true
  const startedAt = Date.now()
  const p = (async () => {
    try {
      const r = await runLoginCheckScript(m.id)
      if (m.loginInFlight) {
        try { await m.loginInFlight } catch {}
        m.lastLoginCheckAt = Date.now()
        return { online: m.loginState === 'online', racedLogin: true }
      }
      if (m.lastLoginOkAt >= startedAt) {
        m.lastLoginCheckAt = Date.now()
        return { online: m.loginState === 'online', racedLogin: true }
      }
      m.lastLoginCheckAt = Date.now()
      if (r.ok && r.online === true) {
        m.loginState = 'online'
        m.loginError = null
        m.loginNotifyEpisode = false
        m.autoLoginBlockedUntil = 0
        m.lastLoginOnlineAt = Date.now()
        log('login-check ' + m.id + ' online')
        return { online: true }
      }
      if (r.ok && r.online === false) {
        const reason = loginReasonMessage(r.reason)
        const blocked = Date.now() < m.autoLoginBlockedUntil
        if (!blocked || !m.loginError) m.loginError = reason
        m.loginState = 'offline'
        log('login-check ' + m.id + ' offline (' + (r.reason || 'unknown') + ')')
        const ok = await tryRelogin(m)
        if (!ok && m.loginState === 'offline') {
          m.loginState = 'login_failed'
          if (!m.loginError) m.loginError = reason
        }
        return { online: m.loginState === 'online', offline: true }
      }
      m.loginState = 'unknown'
      m.loginError = '登录巡检失败：' + (r.error || '未知错误')
      log('login-check ' + m.id + ' error: ' + (r.error || 'unknown'))
      return { online: null, error: r.error || '未知错误' }
    } catch (err) {
      m.lastLoginCheckAt = Date.now()
      m.loginState = 'unknown'
      m.loginError = '登录巡检失败：' + String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 200)
      log('login-check ' + m.id + ' threw: ' + m.loginError)
      return { online: null, error: m.loginError }
    } finally {
      m.loginChecking = false
      m.loginCheckInFlight = null
    }
  })()
  m.loginCheckInFlight = p
  return p
}

function scheduleLoginCheck(delay = LOGIN_CHECK_MS) {
  if (!LOGIN_CHECK_ENABLED) return
  if (!loginMembers().length) { nextLoginCheckAt = 0; return }
  if (loginCheckTimer) clearTimeout(loginCheckTimer)
  nextLoginCheckAt = Date.now() + delay
  loginCheckTimer = setTimeout(() => {
    loginCheckTimer = null
    startLoginCheckAll({ manual: false })
  }, Math.max(1_000, delay))
  loginCheckTimer.unref?.()
}

function startLoginCheckAll({ manual = false } = {}) {
  const targets = loginMembers()
  const memberIds = targets.map(m => m.id)
  if (!targets.length) return { accepted: true, alreadyRunning: false, memberIds }
  if (loginCheckAllInFlight) return { accepted: true, alreadyRunning: true, memberIds }
  if (loginCheckTimer) { clearTimeout(loginCheckTimer); loginCheckTimer = null }
  nextLoginCheckAt = 0
  const p = (async () => {
    const t0 = Date.now()
    try {
      log('login-check all start (' + targets.length + ' accounts' + (manual ? ', manual' : '') + ')')
      await Promise.allSettled(targets.map(m => checkLoginOne(m)))
      const online = targets.filter(m => m.loginState === 'online').length
      const bad = targets.filter(m => m.loginState !== 'online').map(m => m.id + '=' + m.loginState)
      log('login-check all done in ' + (Date.now() - t0) + 'ms: ' + online + '/' + targets.length + ' online' + (bad.length ? ', ' + bad.join(',') : ''))
    } catch (err) {
      log('login-check all failed: ' + String(err?.message ?? err).slice(0, 200))
    } finally {
      scheduleLoginCheck(LOGIN_CHECK_MS)
    }
  })()
  loginCheckAllInFlight = p
  p.finally(() => { loginCheckAllInFlight = null }).catch(() => {})
  return { accepted: true, alreadyRunning: false, memberIds }
}

function runLoginScript(memberId) {
  return new Promise((resolve) => {
    execFile(process.execPath, [LOGIN_SCRIPT, '--member', memberId], {
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env },
    }, (err, stdout, stderr) => {
      let out = null
      for (const line of String(stdout || '').trim().split('\n').reverse()) {
        try { out = JSON.parse(line); break } catch {}
      }
      const ok = !err && out?.ok !== false
      const reason = out?.error || String(stderr || err?.message || '登录脚本失败').trim().split('\n').pop()
      resolve({ ok, error: reason })
    })
  })
}

async function tryRelogin(m, { force = false } = {}) {
  if (!m.loginEnabled) return false
  if (!existsSync(LOGIN_SCRIPT)) {
    m.loginState = 'login_failed'
    m.loginError = '缺少 bin/dsh-login.mjs'
    return false
  }
  if (m.loginInFlight) return m.loginInFlight
  if (!force && Date.now() < m.autoLoginBlockedUntil) return false
  m.lastLoginAttemptAt = Date.now()
  m.loginInFlight = (async () => {
    m.loginState = 'logging_in'
    m.loginError = null
    log('login ' + m.id + ' attempt (' + (m.login.kind || 'unknown') + (force ? ', manual' : '') + ')')
    try {
      const r = await runLoginScript(m.id)
      if (r.ok) {
        const now = Date.now()
        m.lastLoginOkAt = now
        m.lastLoginOnlineAt = now
        m.loginError = null
        m.loginState = 'online'
        m.loginNotifyEpisode = false
        m.autoLoginBlockedUntil = 0
        if (m.browserPort) cookieCaches.delete(m.browserPort)
        m.workspaceCache = null
        log('login ' + m.id + ' ok')
        return true
      }
      m.loginError = String(r.error || '登录失败').slice(0, 200)
      m.loginState = 'login_failed'
      m.autoLoginBlockedUntil = Date.now() + LOGIN_FAILURE_COOLDOWN_MS
      log('login ' + m.id + ' failed: ' + m.loginError)
      if (!force) notifyLoginFailure(m)
      return false
    } catch (err) {
      m.loginError = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 200)
      m.loginState = 'login_failed'
      m.autoLoginBlockedUntil = Date.now() + LOGIN_FAILURE_COOLDOWN_MS
      log('login ' + m.id + ' threw: ' + m.loginError)
      if (!force) notifyLoginFailure(m)
      return false
    }
  })()
  try { return await m.loginInFlight } finally { m.loginInFlight = null }
}

async function collectUsage(m) {
  const kind = usageKindOf(m)
  if (kind === 'none') return
  try {
    m.usage = await readUsageFor(m, kind)
    if (m.loginEnabled && m.loginState !== 'logging_in' && !m.loginCheckInFlight) {
      m.loginState = 'online'
      m.loginError = null
      m.loginNotifyEpisode = false
      m.autoLoginBlockedUntil = 0
      m.lastLoginOnlineAt = Date.now()
    } else if (m.loginError) {
      m.loginError = null
    }
  } catch (err) {
    let finalErr = err
    if (isAuthFailure(err) && m.login && m.login.kind !== 'none') {
      if (await tryRelogin(m)) {
        try { m.usage = await readUsageFor(m, kind); return } catch (err2) { finalErr = err2 }
      }
    }
    const suffix = m.loginError && !String(finalErr?.message ?? '').includes('自动重登失败') ? '（自动重登失败：' + m.loginError + '）' : ''
    m.usage = {
      kind,
      status: finalErr instanceof UsageUnavailable ? 'unavailable' : 'error',
      at: Date.now(),
      message: (String(finalErr?.message ?? finalErr) + suffix).slice(0, 300),
    }
  }
}

async function usageAll() {
  if (!USAGE_ENABLED) return
  const jobs = allMembers.filter(m => (m.key || m.usageOnly) && usageKindOf(m) !== 'none').map(m => collectUsage(m))
  await Promise.allSettled(jobs)
  const ok = allMembers.filter(m => m.usage?.status === 'ok').length
  const bad = allMembers.filter(m => m.usage && m.usage.status !== 'ok').map(m => m.id)
  const hasHardError = allMembers.some(m => m.usage?.status === 'error')
  nextUsageAt = Date.now() + (hasHardError ? Math.min(USAGE_MS, 60_000) : USAGE_MS)
  log('usage done: ' + ok + ' ok' + (bad.length ? ', unavailable/error: ' + bad.join(',') : ''))
}

function log(msg) { process.stdout.write('[auto-router] ' + msg + '\n') }

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}
function clockOf(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = n => String(n).padStart(2, '0')
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}
function barTone(remainingPct) {
  if (remainingPct == null) return '#6272a4'
  return remainingPct <= 10 ? '#ff5555' : remainingPct <= 30 ? '#f1fa8c' : '#50fa7b'
}
function fmtAmount(n) {
  if (!Number.isFinite(n)) return '?'
  const abs = Math.abs(n)
  if (abs >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 0 })
  if (abs >= 1) return n.toFixed(2)
  return n.toFixed(4)
}
/** 内嵌页的额度格：窗口剩余百分比条 + 重置时间 + 余额。 */
function usageHtml(m) {
  const u = m.usage
  if (!u) return '<span class="mute">—</span>'
  if (u.status !== 'ok') return '<span class="warn">' + esc(u.message || (u.status === 'unavailable' ? '不可用' : '读取失败')) + '</span>'
  const rows = (u.windows ?? []).map(w => {
    const rem = w.usedPct == null ? null : Math.max(0, 100 - w.usedPct)
    const amount = w.remaining != null && w.limit != null ? ' <span class="mute">' + fmtAmount(w.remaining) + '/' + fmtAmount(w.limit) + '</span>' : ''
    return '<div style="white-space:nowrap">' + esc(w.label) + ' <span class="bar"><i style="width:' + (rem ?? 0) + '%;background:' + barTone(rem) + '"></i></span> '
      + (rem == null ? '?' : Math.round(rem) + '%') + amount
      + (w.resetsAt ? ' <span class="mute">' + esc(clockOf(w.resetsAt)) + '</span>' : '') + '</div>'
  })
  if (u.balance) rows.push('<div class="mute">余额 ' + esc(u.balance.currency === 'USD' ? '$' + u.balance.amount : u.balance.amount + ' ' + u.balance.currency) + '</div>')
  return rows.join('')
}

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
const fmt = ms => { if (!ms) return '—'; const s=Math.round(ms/1000); return s<60? s+'s' : s<3600? Math.round(s/60)+'m' : s<86400? Math.round(s/3600)+'h' : Math.round(s/86400)+'d' }
async function tick(){
  const r = await fetch('/status'); const d = await r.json()
    const usageAt = d.pools.flatMap(p => p.members).map(m => m.usage && m.usage.at).filter(Boolean).sort().pop()
    document.getElementById('meta').textContent = '更新 ' + new Date().toLocaleTimeString('zh-CN')
    + ' · 下次探活 ' + fmt(d.probeInMs)
    + (usageAt ? ' · 额度更新 ' + new Date(usageAt).toLocaleTimeString('zh-CN') : '')
  document.getElementById('app').innerHTML = d.pools.map(p => {
    const rows = p.members.map(m => {
      const cooling = m.cooldownMs > 0
      const pct = Math.min(100, Math.round(m.inflight / m.maxConcurrent * 100))
      const state = m.usageOnly ? '<span class="mute">外部套餐</span>'
        : !m.keyLoaded ? '<span class="bad">未读到 key</span>'
        : cooling ? '<span class="warn">冷却 ' + fmt(m.cooldownMs) + '</span>'
        : '<span class="ok">可用</span>'
      return '<tr><td><code>' + m.id + '</code><br><small class="mute">' + (m.label||'') + '</small></td>'
        + (m.usageOnly ? '<td class="mute">—</td>' : '<td><span class="bar"><i style="width:' + pct + '%"></i></span> ' + m.inflight + '/' + m.maxConcurrent + '</td>')
        + '<td>' + state + '</td>'
        + '<td>' + (m.usageOnly ? '—' : m.served) + '</td>'
        + '<td class="mute">' + (!m.usageOnly && m.lastOkAt ? new Date(m.lastOkAt).toLocaleTimeString('zh-CN') : '—') + '</td>'
        + '<td class="mute">' + usageHtml(m) + '</td>'
        + '<td class="mute" style="max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + (m.lastError||'') + '">' + (m.lastError || '') + '</td></tr>'
    }).join('')
    return '<section class="pool"><h2><span>' + p.label + '</span><span class="mute">'
      + (p.usageOnly ? '只读额度' : p.inflight + ' / ' + (p.maxConcurrent ?? '∞') + ' 并发') + '</span></h2>'
      + '<table><thead><tr><th>账号</th><th>并发</th><th>状态</th><th>请求数</th><th>最近成功</th><th>额度 / 余额</th><th>最近错误</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table></section>'
  }).join('')
}
tick(); setInterval(tick, 3000)
</script></body></html>`

function sendJsonResponse(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function requireJsonContentType(req) {
  const ct = String(req.headers['content-type'] || '').toLowerCase()
  if (!ct.startsWith('application/json')) {
    throw Object.assign(new Error('Content-Type 必须是 application/json'), { status: 415 })
  }
}

async function readJsonBody(req) {
  const raw = await new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', c => {
      size += c.length
      if (size > 64 * 1024) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
  if (!raw.trim()) return {}
  let body
  try { body = JSON.parse(raw) } catch { throw Object.assign(new Error('invalid json'), { status: 400 }) }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400 })
  }
  return body
}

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
    if (req.method === 'GET' && url.pathname === '/api/accounts') {
      return sendJsonResponse(res, 200, accountsSnapshot())
    }
    if (req.method === 'POST' && url.pathname === '/api/login/check') {
      requireJsonContentType(req)
      await readJsonBody(req)
      return sendJsonResponse(res, 202, startLoginCheckAll({ manual: true }))
    }
    const reloginMatch = req.method === 'POST' ? url.pathname.match(/^\/api\/accounts\/([^/]+)\/relogin$/) : null
    if (reloginMatch) {
      requireJsonContentType(req)
      await readJsonBody(req)
      let id = reloginMatch[1]
      try { id = decodeURIComponent(id) } catch {}
      const m = allMembers.find(x => x.id === id)
      if (!m) return sendError(res, 404, '账号不存在：' + id)
      if (!m.loginEnabled) return sendError(res, 400, '该账号只有 API Key，没有网页登录态')
      const alreadyRunning = Boolean(m.loginInFlight)
      Promise.resolve(tryRelogin(m, { force: true })).catch(err => log('relogin ' + m.id + ' failed: ' + String(err?.message ?? err).slice(0, 200)))
      return sendJsonResponse(res, 202, { accepted: true, alreadyRunning, memberId: m.id })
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

      const imageStatsBefore = imagePayloadStats(body)
      if (imageShrinker && imageStatsBefore.base64Bytes > imageShrinker.budgetBase64Bytes) {
        try {
          const shrunk = await imageShrinker.shrink(body)
          log('image-shrink model=' + body?.model + ' imgs=' + shrunk.count + ' b64=' + shrunk.beforeBase64Bytes + '->' + shrunk.afterBase64Bytes
            + ' reencoded=' + shrunk.replaced + ' cached=' + shrunk.cached + ' skipped=' + shrunk.skipped + ' ms=' + shrunk.ms)
        } catch (err) {
          log('image-shrink failed model=' + body?.model + ': ' + String(err?.message ?? err).slice(0, 200))
        }
      }
      const imageStatsAfter = imagePayloadStats(body)
      {
        const r = body ?? {}
        log('req model=' + r.model + ' stream=' + r.stream + ' reasoning_effort=' + (r.reasoning_effort ?? r.reasoning?.effort ?? '-')
          + ' thinking=' + (r.thinking ?? '-') + ' max_tokens=' + (r.max_tokens ?? '-') + ' msgs=' + (r.messages?.length ?? 0)
          + ' bytes=' + Buffer.byteLength(raw) + ' imgs=' + imageStatsAfter.count + ' imgB64=' + imageStatsAfter.base64Bytes)
      }
      const ctl = new AbortController()
      res.on('close', () => { if (!res.writableEnded) ctl.abort() })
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
        if (out.error === 'network') {
          log('502 upstream-network model=' + body?.model + ' tried=' + out.tried + ' netFailures=' + out.netFailures)
          return sendError(res, 502, '上游连接失败（网络错误，已自动重试），请稍后重试')
        }
        if (out.error === 'timeout') {
          log('504 upstream-timeout model=' + body?.model + ' tried=' + out.tried + ' timeouts=' + (out.timeouts ?? 0))
          return sendError(res, 504, '上游响应超时（已自动换号重试），请稍后重试')
        }
        log('429 ' + out.error + ' model=' + body?.model + ' tried=' + (out.tried ?? 0) + ' netFailures=' + (out.netFailures ?? 0) + ' ' + pools.map(p => p.id + ' ' + p.inflight + '/' + p.maxConcurrent).join(' '))
        return sendError(res, 429, '现在 API Key 吃紧：池内并发或额度已满，稍后重试')
      }
      const { res: up, release, member } = out
      try {
        if (up.textBody !== undefined) {
          const headers = {}
          for (const [k, v] of up.headers ?? []) headers[k] = v
          if (!headers['content-type']) headers['content-type'] = 'application/json; charset=utf-8'
          res.writeHead(up.status, headers)
          return res.end(up.textBody)
        }
        const headers = { 'content-type': up.headers.get('content-type') ?? 'application/json' }
        if (up.headers.get('x-request-id')) headers['x-request-id'] = up.headers.get('x-request-id')
        res.writeHead(up.status, headers)
        const tap = createUsageTap(up.headers.get('content-type'))
        let lastChunkAt = Date.now()
        try {
          for await (const chunk of up.body) {
            if (ctl.signal.aborted) break
            lastChunkAt = Date.now()
            noteUsage(member, chunk)
            tap.push(chunk)
            res.write(chunk)
          }
          const used = tap.finish()
          if (used) {
            usageLedger.record(used, Date.now(), { ...memberMetricContext(member), firstTurn: isFirstTurnBody(body) })
            log('usage ' + member.id + ' in=' + used.input + ' out=' + used.output + ' cacheRead=' + used.cacheRead + ' cacheWrite=' + used.cacheWrite + (used.cacheReported ? '' : ' nocachefield'))
          }
          res.end()
        } catch (err) {
          if (!ctl.signal.aborted) {
            const { code } = noteNetError(member, err)
            log('stream-error ' + member.id + ': ' + code)
          }
          res.end()
        }
        if (ctl.signal.aborted) {
          // 流中卡死（DSH 5 分钟流空闲超时 / 用户取消）：这么久没收到下一块 → 按慢节点冷却，重试换号。
          const idle = Date.now() - lastChunkAt
          if (idle >= ABORT_SLOW_MS) {
            const cd = noteTimeout(member, 'stalled ' + fmtDuration(idle))
            prunePinsForMember(member, Date.now(), true)
            recordSwitchMetric(memberMetricContext(member))
            log('switch ' + member.id + ' -> stream-stall cool ' + fmtDuration(cd) + ' (' + fmtDuration(idle) + ')')
          }
        }
      } finally {
        release()
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/probe') {
      const includeCooling = url.searchParams.get('includeCooling') === '1' || url.searchParams.get('all') === '1'
      const result = await probeAll({ includeCooling })
      return sendJsonResponse(res, 200, { ok: true, includeCooling, ...result })
    }

    if (req.method === 'POST' && url.pathname === '/api/reset') {
      // 只清失败/冷却状态，绝不碰 inflight（并发计数归每个在飞请求自己的 release() 归还，强清零会变负）；
      // unlockAt 排定的 holdUntil 不过期就不给提前放行；支持 ?member= / ?pool= 局部重置，未命中返回 404。
      const memberId = url.searchParams.get('member')
      const poolId = url.searchParams.get('pool')
      const targets = memberId
        ? allMembers.filter(m => m.id === memberId)
        : poolId ? allMembers.filter(m => m.poolId === poolId) : allMembers
      if (!targets.length) return sendError(res, 404, memberId ? '账号不存在：' + memberId : '池不存在：' + poolId)
      const now = Date.now()
      const held = []
      for (const m of targets) {
        resetMemberFailures(m, now)
        if (m.holdUntil > now) held.push(m.id)
      }
      saveRouterStateNow()
      log('manual-reset-via-api targets=' + (memberId ?? poolId ?? 'all') + ' n=' + targets.length + (held.length ? ' held=' + held.join(',') : ''))
      return sendJsonResponse(res, 200, { message: 'Cooldowns reset', reset: targets.length, held })
    }

    sendError(res, 404, 'not found')
  } catch (err) {
    const status = Number(err?.status) || 500
    if (!res.headersSent) sendError(res, status, String(err?.message ?? err))
    else res.end()
  }
})

function sendError(res, status, message) {
  if (res.headersSent) return res.end()
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ error: { message, type: 'auto_router_error', code: status } }))
}

// ── 自检：不起服务，只验路由决策 ─────────────────────────────────────────
async function selftest() {
  const assert = (cond, msg) => { if (!cond) { console.error('FAIL ' + msg); process.exitCode = 1 } else console.log('ok ' + msg) }
  const oc = pools.find(p => p.id === 'ocgo')
  assert(oc && oc.members.length >= 2, 'ocgo 池有成员')
  for (const quarantinedModel of QUARANTINE.models.keys()) {
    assert(!allMembers.some(m => m.model === quarantinedModel), '隔离模型不进入任何转发池：' + quarantinedModel)
  }
  assert(snapshot().quarantine.models.length === QUARANTINE.models.size, '状态快照暴露隔离清单与原因')
  if (QUARANTINE.members.size) {
    const qmId = [...QUARANTINE.members.keys()][0]
    assert(!allMembers.some(m => m.id === qmId), '隔离成员不进入转发池')
    assert(snapshot().quarantine.members.some(x => x.id === qmId), '状态快照暴露隔离成员')
  }
  // unlockAt：配置里的排定解锁时间。到点前按冷却处理（不选号、不提前探活），过点自动可用
  {
    // 配置里可能没有成员使用 unlockAt，用合成成员验证解析与到点行为
    const unlockAt = '2026-12-23T08:00:00+08:00'
    const ts = Date.parse(unlockAt)
    const hu = { id: 'selftest-unlock', noAuth: true, maxConcurrent: 1, inflight: 0, cooldownUntil: unlockAtMs({ unlockAt }), holdUntil: unlockAtMs({ unlockAt }), quotaStrikes: 0, unlockAt }
    const hp = { maxConcurrent: 10, inflight: 0 }
    assert(hu.cooldownUntil === ts && hu.holdUntil === ts, 'unlockAt 解析进 holdUntil/cooldownUntil')
    assert(!usable(hp, hu, ts - 1), 'unlockAt 到点前成员不可用')
    assert(usable(hp, hu, ts + 1), 'unlockAt 到点后成员自动可用')
    assert(shouldSkipProbe(hu, ts - 1), 'unlockAt 到点前不提前探活')
    assert(!shouldSkipProbe(hu, ts + 1), 'unlockAt 到点后可探活')
  }
  const reset = () => {
    for (const m of allMembers) { m.inflight = 0; m.cooldownUntil = 0; m.served = 0; m.netFails = null; m.quotaStrikes = 0; m.failStrikes = 0; m.timeoutStrikes = 0; m.spent = 0; m.billing = null }
    for (const p of pools) p.inflight = 0
    for (const d of byModel.values()) d.inflight = 0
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
  // 带工具历史的请求避开 rejectToolHistory 成员（Gemini OpenAI 兼容层会因缺 thought_signature 400）
  {
    reset()
    const flagged = oc.members[0]
    flagged.rejectToolHistory = true
    const thDef = { id: 'selftest-toolhist', pools: [oc.id], sticky: false, priority: true, inflight: 0, maxConcurrent: Infinity }
    byModel.set(thDef.id, thDef)
    try {
      const ex = new Set(oc.members.filter(m => m !== flagged))
      const hit = pickAny(thDef.id, null, ex, { rejectToolHistory: true })
      assert(!hit.member && hit.reason === 'exhausted', '带 tool history 的请求跳过 rejectToolHistory 成员')
      const hit2 = pickAny(thDef.id, null, ex)
      assert(hit2.member === flagged, '无 tool history 时标记成员仍可选')
      assert(requestHasToolHistory({ messages: [{ role: 'user', content: 'q' }, { role: 'assistant', tool_calls: [{ id: 't', type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', content: 'ok' }] }), '识别 OpenAI 形状工具历史')
      assert(requestHasToolHistory({ messages: [{ role: 'user', content: [{ type: 'tool_result', content: 'x' }] }] }), '识别 Anthropic 形状工具历史')
      assert(!requestHasToolHistory({ messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] }), '普通对话不算工具历史')
    } finally { delete flagged.rejectToolHistory; byModel.delete('selftest-toolhist'); reset() }
  }
  // 音视频模态：按请求内容过滤成员（audio 只给声明 audio 的成员，video 只给声明 video 的成员）
  {
    reset()
    const omniPool = poolsById.get('omni')
    const audioMembers = omniPool ? omniPool.members.filter(m => Array.isArray(m.input) && m.input.includes('audio')) : []
    const videoMembers = omniPool ? omniPool.members.filter(m => Array.isArray(m.input) && m.input.includes('video')) : []
    if (omniPool && (audioMembers.length || videoMembers.length)) {
      assert(audioMembers.length >= 1, 'omni 池有声明 audio 的成员')
      assert(videoMembers.length >= 1, 'omni 池有声明 video 的成员')
      assert(audioMembers.every(m => !(Array.isArray(m.input) && m.input.includes('video'))) && videoMembers.every(m => !(Array.isArray(m.input) && m.input.includes('audio'))), 'omni 音频/视频成员按 input 声明分开')
      const mediaDef = { id: 'selftest-media', pools: ['omni'], sticky: false, priority: true, inflight: 0, maxConcurrent: Infinity }
      byModel.set(mediaDef.id, mediaDef)
      const audioReq = { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AA==', format: 'wav' } }] }] }
      const videoReq = { messages: [{ role: 'user', content: [{ type: 'video_url', video_url: { url: 'data:video/mp4;base64,AA==' } }] }] }
      try {
        assert(requestMediaModalities(audioReq).has('audio') && !requestMediaModalities(audioReq).has('video'), '识别 input_audio')
        assert(requestMediaModalities(videoReq).has('video') && !requestMediaModalities(videoReq).has('audio'), '识别 video_url')
        assert(requestMediaModalities({ messages: [{ role: 'user', content: 'text only' }] }).size === 0, '纯文本请求不要求音视频模态')
        const ah = pickAny(mediaDef.id, null, null, { requiredMedia: requestMediaModalities(audioReq) })
        assert(ah.member && audioMembers.includes(ah.member), 'audio 请求只选声明 audio 的成员（选中 ' + ah.member?.id + '）')
        const vh = pickAny(mediaDef.id, null, null, { requiredMedia: requestMediaModalities(videoReq) })
        assert(vh.member && videoMembers.includes(vh.member), 'video 请求只选声明 video 的成员（选中 ' + vh.member?.id + '）')
        // 音频成员全冷却时，video 请求仍应落到视频成员而不是被冻住（earliestFreeIn 也按模态过滤）
        for (const m of audioMembers) m.cooldownUntil = Date.now() + 60_000
        const vh2 = pickAny(mediaDef.id, null, null, { requiredMedia: requestMediaModalities(videoReq) })
        assert(vh2.member && videoMembers.includes(vh2.member), 'audio 成员冷却不影响 video 请求选视频成员')
        assert(earliestFreeIn(mediaDef, new Set(), requestMediaModalities(videoReq)) === 0, 'earliestFreeIn 忽略不支持该模态的冷却成员')
        const ah2 = pickAny(mediaDef.id, null, null, { requiredMedia: requestMediaModalities(audioReq) })
        assert(!ah2.member && ah2.reason === 'exhausted', 'audio 成员全冷却时 audio 请求报 exhausted 而不是选不支持音频的成员')
      } finally { byModel.delete(mediaDef.id); reset() }
    }
  }
  // 均衡：非 priority 的全池模型，一批新会话按并发上限比例摊到所有成员
  reset()
  const spreadDef = { id: 'selftest-spread', pools: pools.map(p => p.id), priority: false, sticky: false, inflight: 0, maxConcurrent: Infinity }
  byModel.set(spreadDef.id, spreadDef)
  // 不同会话首轮逐个摊到全部可用成员：每个 key/模型至少分到一次转发
  {
    const usableMembers = allMembers.filter(m => hasAuth(m))
    for (let i = 0; i < usableMembers.length; i++) pickAny(spreadDef.id, 5000 + i).member.served++
    assert(usableMembers.every(m => m.served >= 1), '不同会话首轮覆盖全部可用成员（' + usableMembers.length + ' 个）')
    reset()
  }
  const keyed = allMembers.filter(m => m.key)
  const totalCap = keyed.reduce((s, m) => s + cap(m), 0)
  for (let i = 0; i < totalCap * 10; i++) pickAny(spreadDef.id, 1000 + i).member.served++
  assert(keyed.every(m => Math.abs(m.served / cap(m) - 10) <= 1), '新会话按容量比例均分：' + keyed.map(m => m.id + '=' + m.served).join(','))
  // priority 模型：前池还有可用成员就不摊到后面的池
  reset()
  const prioDef = { id: 'selftest-priority', pools: ['ocgo', 'odgo', 'sns', 'free-high'], priority: true, sticky: false, inflight: 0, maxConcurrent: Infinity }
  byModel.set(prioDef.id, prioDef)
  const prioPick = pickAny(prioDef.id, null)
  assert(prioPick.pool?.id === 'ocgo', 'priority 模型先用第一个池（选中 ' + prioPick.member?.id + '）')
  byModel.delete(prioDef.id)
  // 生产配置回归：auto / auto-bg 不设 priority、不锁固定会话，池覆盖全部应参与池
  {
    const autoCfg = byModel.get('auto')
    assert(autoCfg && autoCfg.priority !== true && autoCfg.sticky === true, 'auto 不设 priority、保留 sticky')
    for (const pid of ['ocgo', 'odgo', 'sns', 'free-high']) assert(autoCfg.pools.includes(pid), 'auto pools 含 ' + pid)
    const bgCfg = byModel.get('auto-bg')
    if (bgCfg) {
      assert(bgCfg.priority !== true && !bgCfg.fixedSession, 'auto-bg 不设 priority/fixedSession')
      for (const pid of ['free-high', 'ocgo', 'odgo', 'sns']) assert(bgCfg.pools.includes(pid), 'auto-bg pools 含 ' + pid)
    }
    assert(!byModel.has('auto-low'), 'auto-low 已移除')
    for (const pid of ['free-low', 'low-fallback', 'low-fallback-tools']) assert(!poolsById.has(pid), pid + ' 池已移除')
    const snsPool = poolsById.get('sns')
    assert(snsPool && snsPool.maxConcurrent === 2 && snsPool.members.length === 2, 'sns 池并发 2 / 双成员')
    assert(snsPool.members.map(m => m.model).sort().join(',') === 'sensenova-6.8-flash-lite,sensenova-6.9-flash', 'sns 池覆盖 sensenova-6.8-flash-lite 与 sensenova-6.9-flash')
  }
  // 空闲优先（非 priority 摊平时）：已有在飞请求的 key 不再抢新请求，先把还没占上的 key 填满
  reset(); oc.members.forEach(m => { m.inflight = 1 })
  const idlePick = pickAny(spreadDef.id, null).member
  assert(idlePick.inflight === 0, '有空闲 key 时先占用空闲的（选中 ' + idlePick.id + '）')
  byModel.delete(spreadDef.id)
  // 粘性：钉住后即使别人更闲也不换；暂满只借不改钉；冷却才改钉
  reset()
  const autoDef = byModel.get('auto')
  const a = pickAny('auto', 42).member
  assert(!pins.has(42), 'pickAny 未成功前不提前写 pins')
  pinSession(autoDef, 42, a)
  a.served += 1000
  assert(pickAny('auto', 42).member === a, '会话粘住同一成员')
  a.inflight = cap(a)
  const borrowed = pickAny('auto', 42).member
  pinSession(autoDef, 42, borrowed)
  assert(borrowed !== a && pins.get(42) === a, '钉住的成员暂满：本次借别人，钉不变')
  a.inflight = 0; a.cooldownUntil = Date.now() + 60_000
  const b = pickAny('auto', 42).member
  pinSession(autoDef, 42, b)
  assert(b !== a && pins.get(42) === a, '钉住的成员短暂冷却（≤5min）：本次借别人，钉不变')
  a.cooldownUntil = Date.now() + 3 * 3_600_000
  const b2 = pickAny('auto', 42).member
  pinSession(autoDef, 42, b2)
  assert(b2 !== a && pins.get(42) === b2, '钉住的成员长冷却（>5min）：改钉到别人')
  // 冷却清 pin：短暂冷却不清，长冷却清
  reset()
  const pc = pickAny('auto', 56).member
  pinSession(autoDef, 56, pc)
  pc.cooldownUntil = Date.now() + 5_000
  prunePinsForMember(pc)
  assert(pins.get(56) === pc, '5s 短暂冷却保留会话 pin（非超时）')
  prunePinsForMember(pc, Date.now(), true)
  assert(!pins.has(56), '超时路径 force 清 pin：冷却只有 5s 也换号')
  pinSession(autoDef, 56, pc)
  pc.cooldownUntil = Date.now() + 3_600_000
  prunePinsForMember(pc)
  assert(!pins.has(56), '长冷却（1h）清掉会话 pin')
  // tried 去重：单次网络错未冷却时，retry-elsewhere 必须跳过刚失败的已钉成员；全试完直接 exhausted
  reset()
  const p0 = pickAny('auto', 7).member
  pinSession(autoDef, 7, p0)
  const triedSet = new Set([p0])
  const p1 = pickAny('auto', 7, triedSet).member
  assert(p1 && p1 !== p0, 'tried 排除刚失败的已钉成员，真正换号')
  assert(pickAny('auto', 7, new Set(allMembers)).reason === 'exhausted', '全试完立刻返回 exhausted 不空等')
  // 后台路由 auto-bg：粘性随配置、受模型并发上限约束
  reset()
  const bgDef = byModel.get('auto-bg')
  if (bgDef) {
    const bgHit = pickAny('auto-bg', 88)
    assert(bgHit && bgHit.member, 'auto-bg 能选出成员')
    pinSession(bgDef, 88, bgHit.member)
    assert(bgDef.sticky ? pins.get(88) === bgHit.member : !pins.has(88), 'auto-bg 粘性行为与配置一致')
    assert(sessionKeyFor({ fixedSession: true }, { messages: [{ role: 'user', content: 'a' }] }) === sessionKeyFor({ fixedSession: true }, { messages: [{ role: 'user', content: 'b' }] }), 'fixedSession 模型所有请求共用固定会话键')
    assert(sessionKeyFor({ fixedSession: true }, { messages: [] }) === FIXED_SESSION_KEY, 'fixedSession 空消息也有固定键')
    assert(sessionKeyFor({}, { messages: [{ role: 'user', content: 'hello' }] }) === sessionKey({ messages: [{ role: 'user', content: 'hello' }] }), '普通模型仍按首条 user 消息算会话键')
    bgDef.inflight = bgDef.maxConcurrent
    assert(pickAny('auto-bg', 88).reason === 'model-busy', 'auto-bg 达到模型并发上限时拦截')
    bgDef.inflight = 0
  }
  // 流量/额度耗尽两级冷却：首次 3h；同批并发不误升档；恢复后仍耗尽升级 3d；成功 2xx 清零
  reset()
  const qm = oc.members[0]
  const fakeRes0 = (h = []) => ({ headers: new Map(h) })
  assert(isQuotaExhausted(402, '') === true, '402 判定为耗尽')
  assert(isQuotaExhausted(429, '{"error":"FreeUsageLimitError"}') === true, '429 FreeUsageLimitError 判定为耗尽')
  assert(isQuotaExhausted(429, '{"error":{"code":"tier_limit_exceeded"}}') === true, '429 tier_limit_exceeded 判定为耗尽')
  assert(isQuotaExhausted(429, '{"error":"rate_limit_exceeded"}') === false, '429 rate_limit_exceeded 不算耗尽')
  assert(isQuotaExhausted(429, 'prefill_cap_refused') === false, '429 prefill_cap_refused 不算耗尽')
  assert(isQuotaExhausted(403, '<!doctype html>Access denied') === false, 'Cloudflare 403 不算耗尽')
  assert(isQuotaExhausted(429, '{"error":{"message":"tpm exhausted"}}') === false, '每分钟桶 tpm 只算限速，不封 3h')
  assert(isQuotaExhausted(429, '{"error":{"message":"resource pool tpm exhausted","type":"quota_exceeded_error","code":"8"}}') === false, 'tpm exhausted(code 8) 不算额度耗尽')
  assert(isQuotaExhausted(429, '{"error":{"message":"Rate limit exceeded: free-models-per-day (resets in 3h)"}}') === true, 'OpenRouter free-models-per-day 判定为额度耗尽')
  assert(isQuotaExhausted(429, '{"message":"You are using a Trial key, which is limited to 1000 API calls per month."}') === true, 'Cohere 月额度文案判定为额度耗尽')
  assert(isQuotaExhausted(429, '{"error":{"message":"Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, description: Generate content requests per day limit exceeded on Free Tier.\nQuota exceeded ... per minute limit exceeded"}}') === true, 'Google 同时含 per minute/per day 的 429 判定为额度耗尽')
  assert(isQuotaExhausted(429, '{"error":{"message":"Generate content requests per minute limit exceeded"}}') === false, '只有 per minute 的 Google 429 仍是限速')
  assert(isTpmExhausted(429, '{"error":{"message":"tpm exhausted","type":"quota_exceeded_error","code":"8"}}') === true, 'SenseNova tpm exhausted 识别')
  assert(isTpmExhausted(429, '{"error":{"message":"resource pool tpm exhausted","type":"quota_exceeded_error","code":"8"}}') === true, 'resource pool tpm exhausted 识别')
  assert(isTpmExhausted(429, '{"error":{"message":"inference exceeds tpm/rpm limit","type":"rate_limit_error","code":"RateLimitExceeded.EndpointTPMExceeded"}}') === true, 'EndpointTPMExceeded 识别')
  assert(isTpmExhausted(429, '{"error":{"message":"rpm limit reached"}}') === false, '普通 rpm 429 不走 tpm 原地重试')
  assert(isTpmExhausted(402, '{"error":{"message":"tpm exhausted","type":"quota_exceeded_error","code":"8"}}') === false, '402 不走 tpm 重试')
  assert(isQuotaExhausted(429, '{"error":{"message":"rpm limit reached"}}') === false, 'rpm 同理')
  // 上游 422 带账户级额度文案（kilo 转发 upstage 实测 "Key limit exceeded (daily limit)"）：算额度耗尽，换号+冷却
  assert(isQuotaExhausted(422, '{"error":"The model provider refused this request. Provider message: Key limit exceeded (daily limit)."}') === true, '422 Key limit exceeded 判定为额度耗尽')
  assert(isQuotaExhausted(422, '{"error":{"message":"input rejected by content safety screening"}}') === false, '422 content safety 不算额度耗尽')
  assert(shouldSwitch(422, '{"error":"Key limit exceeded (daily limit)"}') === true, '422 额度耗尽触发换号')
  assert(shouldSwitch(422, '{"error":{"message":"some unrelated validation failed"}}') === false, '普通 422 不换号仍透传')
  // 兼容层偶发 400：DEGRADED function / missing a thought_signature 换号；其余 400 仍原样透传
  assert(shouldSwitch(400, '{"error":{"message":"DEGRADED function: tool call failed"}}') === true, '400 DEGRADED function 触发换号')
  assert(shouldSwitch(400, '{"error":{"message":"Function call is missing a thought_signature"}}') === true, '400 missing thought_signature 触发换号')
  assert(shouldSwitch(400, '{"error":{"message":"invalid_request_error"}}') === false, '普通 400 不换号仍透传')
  assert(Math.abs((resetAtFrom('{"reset_at":"' + new Date(Date.now() + 7_200_000).toISOString() + '"}') ?? 0) - 7_200_000) < 5_000, 'reset_at 转成冷却毫秒')
  assert(resetAtFrom('no reset here') === null, '没有 reset_at 时返回 null 走默认档')
  assert(resetAtFrom('{"error":{"details":[{"retryDelay":"57213s"}]}}') === 57213_000 || Math.abs((resetAtFrom('{"error":{"details":[{"retryDelay":"57213s"}]}}') ?? 0) - 57_213_000) < 1, 'Google retryDelay 转成冷却毫秒')
  const t0 = 1_700_000_000_000
  const ocgoLimitMsg = '{"error":{"message":"OpenCode Go usage limit reached (weekly, resets in 3d 23h)"}}'
  assert(resetAtFrom(ocgoLimitMsg, t0) === 342_000_000, 'OpenCode resets in 3d 23h 转成准确冷却毫秒')
  assert(resetAtFrom('{"error":{"message":"Rate limit exceeded: free-models-per-day (resets in 3h)"}}', t0) === 10_800_000, 'OpenRouter resets in 3h 转成冷却毫秒')
  assert(resetAtFrom('{"resets_at":"' + new Date(t0 + 3_600_000).toISOString() + '"}', t0) === 3_600_000, 'resets_at 别名解析')
  assert(resetAtFrom('{"reset_at": ' + Math.floor((t0 + 7_200_000) / 1000) + '}', t0) === 7_200_000, '秒级数字 reset_at 解析')
  assert(applyFailureCooldown(qm, fakeRes0([['retry-after', '7200']]), 402, 'insufficient_balance', t0) === 7_200_000 && qm.quotaStrikes === 1, '限额优先用上游 Retry-After 精确值（不被 10 分钟截断、也不套 3h）')
  qm.quotaStrikes = 0; qm.cooldownUntil = 0
  const shortResetText = '{"error":{"message":"quota exhausted","reset_at":"' + new Date(t0 + 2 * 3_600_000).toISOString() + '"}}'
  assert(applyFailureCooldown(qm, fakeRes0(), 402, shortResetText, t0) === 2 * 3_600_000, 'reset_at 比 3h 短时按准确时间冷却')
  qm.quotaStrikes = 0; qm.cooldownUntil = 0
  assert(applyFailureCooldown(qm, fakeRes0(), 429, ocgoLimitMsg, t0) === 342_000_000, 'OpenCode 限额按 resets in 3d 23h 准确冷却')
  qm.usage = { status: 'ok', windows: [
    { key: 'rolling', label: '5 小时', resetsAt: new Date(t0 + 3_600_000).toISOString(), status: 'ok' },
    { key: 'weekly', label: '本周', resetsAt: new Date(t0 + 4 * 86_400_000).toISOString(), status: 'rate-limited' },
    { key: 'monthly', label: '本月', resetsAt: new Date(t0 + 20 * 86_400_000).toISOString(), status: 'ok' },
  ] }
  qm.quotaStrikes = 0; qm.cooldownUntil = 0
  assert(applyFailureCooldown(qm, fakeRes0(), 429, ocgoLimitMsg, t0) === 4 * 86_400_000, '已采集额度窗口 resetsAt 优先于相对文案')
  qm.quotaStrikes = 0; qm.cooldownUntil = 0
  assert(applyFailureCooldown(qm, fakeRes0(), 429, '{"error":{"message":"usage limit reached"}}', t0) === 4 * 86_400_000, '无周期关键字时仅一个标记耗尽的窗口可用其 resetsAt')
  qm.usage = null; qm.quotaStrikes = 0; qm.cooldownUntil = 0
  assert(applyFailureCooldown(qm, fakeRes0(), 402, 'insufficient_balance', t0) === QUOTA_COOL_1_MS && qm.quotaStrikes === 1, '首次耗尽冷却 3h')
  assert(shouldSkipProbe(qm, t0 + 3_600_000) === true, '耗尽冷却期内探活跳过')
  applyFailureCooldown(qm, fakeRes0(), 402, 'insufficient_balance', t0 + 500)
  assert(qm.quotaStrikes === 1 && qm.cooldownUntil === t0 + QUOTA_COOL_1_MS, '冷却期内同批并发撞 402 不误升档')
  const tAfter3h = t0 + QUOTA_COOL_1_MS + 1
  assert(shouldSkipProbe(qm, tAfter3h) === false, '3h 到期后恢复探活')
  assert(applyFailureCooldown(qm, fakeRes0(), 402, 'insufficient_balance', tAfter3h) === QUOTA_COOL_2_MS && qm.quotaStrikes === 2, '恢复后仍耗尽升级冷却 3d')
  qm.quotaStrikes = 0; qm.cooldownUntil = 0
  assert(applyFailureCooldown(qm, fakeRes0(), 402, 'insufficient_balance', tAfter3h + 10) === QUOTA_COOL_1_MS && qm.quotaStrikes === 1, '成功清零后下次重新从 3h 起步')
  // 网络错误不该封 key：只换号重试，连续失败也不冷却
  reset()
  for (const m of allMembers) m.cooldownUntil = Date.now() + 600_000
  oc.members[0].cooldownUntil = Date.now() + 4_000
  const soon = earliestFreeIn(byModel.get('auto'), new Set())
  assert(soon > 0 && soon <= 4_000, '全冷却时给出最近到期时间')
  oc.members[0].cooldownUntil = 0
  assert(earliestFreeIn(byModel.get('auto'), new Set()) === 0, '有空槽时立刻可挑')
  reset()
  const net = oc.members[0]
  for (let i = 0; i < 6; i++) assert(noteNetError(net, { cause: { code: 'ECONNRESET' } }).cooled === false, '网络错误不冷却')
  assert(net.cooldownUntil === 0, '连续网络错误也不封 key')
  assert(classifyForwardFailure('exhausted', 1, 23, 0) === 'network', '网络错占主导时分类为 network')
  assert(classifyForwardFailure('exhausted', 3, 0, 0) === 'exhausted', '纯 HTTP/额度失败仍报 exhausted')
  assert(classifyForwardFailure('exhausted', 2, 0, 1) === 'timeout', '纯超时仍报 timeout')
  // 额度读数：三种上游的响应解析（纯函数，不触网）与 cookie 域名过滤
  const ocUsage = usageFromOpencode({ usage: {
    rolling: { status: 'ok', percent: 4, resetsAt: '2026-12-15T15:29:42.000Z' },
    weekly: { status: 'ok', percent: 28, resetsAt: '2026-12-21T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 27, resetsAt: '2027-01-08T05:45:53.000Z' },
  } }, 123)
  assert(ocUsage.status === 'ok' && ocUsage.windows.length === 3 && ocUsage.windows[0].usedPct === 4, 'opencode /usage 解析出 5h/周/月三个窗口')
  assert(ocUsage.windows[0].resetsAt === '2026-12-15T15:29:42.000Z', 'opencode 窗口带重置时间')
  const odUsage = usageFromOpenDesign({
    plan: { tier: 'go' },
    wallet: { balanceUsd: '0.1961' },
    designPlanWindows: [
      { kind: '5h', remainingCredits: '38738', limitCredits: '50000', resetsAt: '2026-12-15T06:15:32.101Z' },
      { kind: '7d', remainingCredits: '138379', limitCredits: '150000', resetsAt: '2026-12-21T16:15:32.101Z' },
    ],
  }, 123)
  assert(odUsage.status === 'ok' && odUsage.plan === 'GO', 'OpenDesign 套餐档位')
  assert(odUsage.windows.length === 2 && Math.abs(odUsage.windows[0].usedPct - 22.524) < 0.01, 'OpenDesign 剩余 credits 换算成已用百分比')
  assert(odUsage.balance?.amount === 0.1961 && odUsage.balance.currency === 'USD', 'OpenDesign 钱包余额')
  const snsUsage = usageFromSenseNova({ pools: [
    { name: '通用积分池', pool_type: 'default', window_5h: { remaining: 89, limit: 100, resets_at: '2026-12-15T10:00:00Z' }, window_7d: { remaining: 100, limit: 100 } },
    { name: '专属积分池', pool_type: 'dedicated', window_5h: { remaining: '50', limit: '50' } },
  ] }, 123)
  assert(snsUsage.status === 'ok' && snsUsage.windows.length === 3, 'SenseNova 多个积分池 × 窗口')
  assert(snsUsage.windows[0].usedPct === 11 && snsUsage.windows[1].usedPct === 0, 'SenseNova 剩余积分换算成已用百分比')
  const agyUsage = usageFromAgy({ command: { data: { groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.7833, reset_time: '2026-12-20T01:51:25Z' },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9883, reset_time: '2026-12-16T08:00:09Z' },
    ] },
    { name: 'Claude and GPT models', buckets: [
      { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.4592, reset_time: '2026-12-19T09:01:26Z' },
    ] },
  ] } } }, 123)
  assert(agyUsage.status === 'ok' && agyUsage.windows.length === 3, 'agy usage JSON 解析出各分组窗口')
  assert(agyUsage.windows[0].label === 'Gemini · 本周' && Math.abs(agyUsage.windows[0].usedPct - 21.67) < 0.01, 'agy 剩余比例换算成已用百分比')
  assert(agyUsage.windows[0].resetsAt === '2026-12-20T01:51:25Z', 'agy 窗口带重置时间')
  assert(agyUsage.windows[2].label === 'Claude / GPT · 本周', 'agy 分组名简写')
  const agyPool = poolsById.get('agy')
  if (agyPool) assert(agyPool.members.every(m => m.usageOnly && m.usageKind === 'agy-cli') && !(byModel.get('auto')?.pools ?? []).includes('agy'), 'agy 只读额度池不参与转发')
  const cookieRows = [
    { domain: '.open-design.ai', name: 'a', value: '1', expires: 9e12 },
    { domain: 'amr-api.open-design.ai', name: 'b', value: '2', secure: true },
    { domain: 'other.example', name: 'c', value: '3' },
    { domain: 'amr-api.open-design.ai', name: 'old', value: '4', expires: 1 },
  ]
  assert(cookieHeaderFor(cookieRows, 'amr-api.open-design.ai') === 'a=1; b=2', 'cookie 按域名后缀取用、过期与跨站不串')
  assert(cookieHeaderFor(cookieRows, 'platform.sensenova.cn') === '', '没有对应域名的 cookie 时返回空串')
  const snsHeaders = senseNovaAuthHeaders('tok-123', '')
  assert(snsHeaders.authorization === 'Bearer tok-123' && !('cookie' in snsHeaders), 'SenseNova 用 localStorage token 走 Bearer，不发送空 cookie')
  const snsCookieHeaders = senseNovaAuthHeaders('', 'sid=abc')
  assert(!('authorization' in snsCookieHeaders) && snsCookieHeaders.cookie === 'sid=abc', 'SenseNova 没有 token 时才退回 cookie')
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
  // 网络错：只留一个成员可用时连断两次仍须退避重试成功；若先塞进 tried 会被误判 exhausted/429
  reset()
  for (const m of allMembers) if (m !== m0) m.inflight = cap(m)
  const realFetch = globalThis.fetch
  const seenAuth = []
  globalThis.fetch = async (_url, init) => {
    seenAuth.push(init.headers.authorization)
    if (seenAuth.length <= 2) throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('Stream closed with error code NGHTTP2_INTERNAL_ERROR'), { code: 'ERR_HTTP2_STREAM_ERROR' }) })
    return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
  }
  try {
    const netOut = await forward({ model: 'auto', messages: [{ role: 'user', content: 'net-retry-selftest' }] }, undefined, {})
    assert(!netOut.error && netOut.member === m0 && seenAuth.length === 3, '网络错不占 tried：同号退避重试直至成功（' + seenAuth.length + ' 次）')
    assert(new Set(seenAuth).size === 1, '重试仍用同一把 key')
    assert(netOut.metrics && netOut.metrics.keySwitched === false && netOut.metrics.modelSwitched === false, '同号重试不计换 key/换模型')
    assert(m0.lastError === null && m0.inflight === 1, '重试成功后清掉 lastError，交还前仍占着 1 个槽')
    netOut.release?.()
    assert(m0.inflight === 0, '交还后并发槽归零')
    netOut.release?.()
    assert(m0.inflight === 0, '重复 release 不重复扣减')
  } catch (e) { assert(false, '网络错重试自检抛错: ' + e?.message) }
  finally { globalThis.fetch = realFetch; reset() }
  // 网络错先原地重试同成员（保住 pin 与缓存），第 3 次才换号并改钉新成员
  reset()
  {
    const realFetchSwitch = globalThis.fetch
    const switchReq = { model: 'auto', messages: [{ role: 'user', content: 'net-switch-selftest' }] }
    const switchSid = sessionKey(switchReq)
    pinSession(byModel.get('auto'), switchSid, m0)
    const switchAuths = []
    let switchCalls = 0
    globalThis.fetch = async (_url, init) => {
      switchCalls++
      switchAuths.push(init.headers.authorization)
      if (switchCalls <= 3) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    try {
      const swNet = await forward(switchReq, undefined, {})
      assert(!swNet.error && swNet.member && swNet.member !== m0 && switchCalls === 4, '网络错前两次原地重试同成员，第三次才换号')
      assert(switchAuths.length === 4 && switchAuths[0] === switchAuths[1] && switchAuths[1] === switchAuths[2] && switchAuths[2] !== switchAuths[3], '先同 key 重试两次，再换另一把 key')
      assert(pins.get(switchSid) === swNet.member, '网络错换号成功后改钉新成员')
      assert(swNet.metrics?.keySwitched === true, '网络错换号计入 keySwitched')
      swNet.release?.()
    } catch (e) { assert(false, '网络错优先换号自检抛错: ' + e?.message) }
    finally { globalThis.fetch = realFetchSwitch; reset() }
  }
  // 网络错连续到上限：判 network 即停，不冷却任何 key
  reset()
  {
    const realFetch3 = globalThis.fetch
    let netCalls = 0
    globalThis.fetch = async () => { netCalls++; throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }) }
    try {
      const netFailOut = await forwardInner({ model: 'auto', messages: [{ role: 'user', content: 'net-fail-selftest' }] }, undefined, {}, { keySwitched: false, modelSwitched: false })
      assert(netFailOut.error === 'network' && netCalls === NET_RETRIES, '单轮内网络错连续到上限判 network 并停止重试（' + netCalls + ' 次）')
      assert(allMembers.every(m => m.cooldownUntil === 0), '网络错判失败后不冷却 key')
    } catch (e) { assert(false, '网络错上限自检抛错: ' + e?.message) }
    finally { globalThis.fetch = realFetch3; reset() }
  }
  // 慢上游超时冷却：30 秒起倍增减式（封顶 5 分钟），第 10 次起 24 小时；undici 超时按超时换号，不按网络错原地重试
  reset()
  {
    assert(TIMEOUT_COOL_MS === 30_000 && TIMEOUT_COOL_MAX_MS === 300_000 && TIMEOUT_HARD_STRIKES === 10 && TIMEOUT_HARD_COOL_MS === 86_400_000, '超时冷却阶梯配置：30s 起 / 封顶 5m / 第 10 次 24h')
    const tm = oc.members[0]
    const ladder = [30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000, 300_000, 300_000]
    for (let i2 = 0; i2 < ladder.length; i2++) {
      const cd = noteTimeout(tm, 'selftest')
      assert(cd === ladder[i2] && tm.timeoutStrikes === i2 + 1, '第 ' + (i2 + 1) + ' 次超时冷却 ' + fmtDuration(ladder[i2]))
    }
    const hardCd = noteTimeout(tm, 'selftest')
    assert(hardCd === TIMEOUT_HARD_COOL_MS && tm.timeoutStrikes === 10, '第 10 次超时冷却 24 小时')
    assert(tm.cooldownUntil - Date.now() > PIN_KEEP_COOL_MS, '24h 超时冷却超过 pin 保留阈值')
    const hardCd2 = noteTimeout(tm, 'selftest')
    assert(hardCd2 === TIMEOUT_HARD_COOL_MS && tm.timeoutStrikes === 11, '第 10 次之后继续超时仍冷却 24 小时')
    assert(STREAM_REQUEST_TIMEOUT_MS > 0 && STREAM_REQUEST_TIMEOUT_MS < REQUEST_TIMEOUT_MS, '流式请求首包时限短于总时限（' + fmtDuration(STREAM_REQUEST_TIMEOUT_MS) + ' < ' + fmtDuration(REQUEST_TIMEOUT_MS) + '）')
  }
  // undici 自带 headers timeout（默认 300s 等不到响应头）：按超时换号并冷却，不做「网络错原地重试」
  reset()
  {
    const realFetchHdr = globalThis.fetch
    const hdrReq = { model: 'auto', messages: [{ role: 'user', content: 'undici-timeout-selftest' }] }
    const hdrSid = sessionKey(hdrReq)
    pinSession(byModel.get('auto'), hdrSid, m0)
    let hdrCalls = 0
    globalThis.fetch = async () => {
      hdrCalls++
      if (hdrCalls === 1) throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) })
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    try {
      const hdrOut = await forward(hdrReq, undefined, {})
      assert(!hdrOut.error && hdrCalls === 2 && hdrOut.member !== m0, 'undici headers 超时直接换号（不原地重试同一成员）')
      assert(m0.timeoutStrikes === 1 && m0.cooldownUntil - Date.now() > TIMEOUT_COOL_MS - 5_000 && m0.cooldownUntil - Date.now() <= TIMEOUT_COOL_MS + 50, 'undici headers 超时按新阶梯从 30s 冷却')
      assert(pins.get(hdrSid) === hdrOut.member, 'undici headers 超时换号成功后改钉新成员')
      hdrOut.release?.()
    } catch (e) { assert(false, 'undici 超时换号自检抛错: ' + e?.message) }
    finally { globalThis.fetch = realFetchHdr; reset() }
  }
  // 客户端等久了才中止（DSH 5 分钟流空闲超时）：该成员按慢节点冷却 + 解除粘性，下一次重试换号
  reset()
  {
    const realFetchAb = globalThis.fetch
    const realNowAb = Date.now
    const abReq = { model: 'auto', messages: [{ role: 'user', content: 'abort-slow-selftest' }] }
    const abSid = sessionKey(abReq)
    pinSession(byModel.get('auto'), abSid, m0)
    const abCtl = new AbortController()
    let abCalls = 0
    globalThis.fetch = async (_url, init) => {
      abCalls++
      if (abCalls === 1) {
        return await new Promise((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
          if (init?.signal?.aborted) return onAbort()
          init?.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    try {
      const pendingAb = forward(abReq, abCtl.signal, {})
      await new Promise(r => setTimeout(r, 20))
      Date.now = () => realNowAb() + 300_000
      abCtl.abort()
      let abErrName = null
      try { await pendingAb } catch (err) { abErrName = err?.name }
      assert(abErrName === 'AbortError', '客户端中止保持 AbortError 语义')
      assert(m0.timeoutStrikes === 1 && m0.cooldownUntil - Date.now() > TIMEOUT_COOL_MS - 5_000 && m0.cooldownUntil - Date.now() <= TIMEOUT_COOL_MS + 50, '客户端等了 5 分钟才中止 → 该成员按超时阶梯冷却 30s')
      assert(!pins.has(abSid), '客户端久等中止后清掉指向慢成员的会话粘性')
      Date.now = realNowAb
      const abOut = await forward(abReq, undefined, {})
      assert(!abOut.error && abOut.member && abOut.member !== m0, '中止后重试换到别的成员')
      abOut.release?.()
    } catch (e) { assert(false, '客户端久等中止冷却自检抛错: ' + e?.message) }
    finally { globalThis.fetch = realFetchAb; Date.now = realNowAb; reset() }
  }
  // 换号：首个上游 500 触发换 key/换模型，forward 返回本次请求的转移标记
  reset()
  {
    const realFetch2 = globalThis.fetch
    const seen = []
    globalThis.fetch = async (_url, init) => {
      const b = JSON.parse(init.body)
      seen.push({ auth: init.headers.authorization, model: b.model })
      if (seen.length === 1) return new Response('{"error":"boom"}', { status: 500, headers: { 'content-type': 'application/json' } })
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    try {
      const swOut = await forward({ model: 'auto', messages: [{ role: 'user', content: 'switch-selftest' }] }, undefined, {})
      assert(!swOut.error && seen.length === 2, '500 触发换号重试成功')
      assert(swOut.metrics.keySwitched === (seen[0].auth !== seen[1].auth), '换 key 标记与实际上游 key 变化一致')
      assert(swOut.metrics.modelSwitched === (seen[0].model !== seen[1].model), '换模型标记与实际上游模型变化一致')
      swOut.release?.()
    } catch (e) { assert(false, '换号转移自检抛错: ' + e?.message) }
    finally { globalThis.fetch = realFetch2; reset() }
  }
  // 特殊 400 集成：DEGRADED function 换号重试成功
  reset()
  {
    const realFetch400 = globalThis.fetch
    let calls400 = 0
    globalThis.fetch = async () => {
      calls400++
      if (calls400 === 1) return new Response('{"error":{"message":"DEGRADED function: tool call failed"}}', { status: 400, headers: { 'content-type': 'application/json' } })
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    try {
      const out400 = await forward({ model: 'auto', messages: [{ role: 'user', content: 'degraded-400-selftest' }] }, undefined, {})
      assert(!out400.error && calls400 === 2, 'DEGRADED 400 换号重试成功（' + calls400 + ' 次）')
      out400.release?.()
    } catch (e) { assert(false, '特殊 400 集成交接自检抛错: ' + e?.message) }
    finally { globalThis.fetch = realFetch400; reset() }
  }
  // SenseNova tpm 429：不通知调用方，原地短等重试，用尽前不冷却换号
  reset()
  {
    const realFetchTpm = globalThis.fetch
    let tpmCalls = 0
    globalThis.fetch = async () => {
      tpmCalls++
      if (tpmCalls <= TPM_MAX_RETRIES) return new Response('{"error":{"message":"tpm exhausted","type":"quota_exceeded_error","code":"8"}}', { status: 429, headers: { 'content-type': 'application/json' } })
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    try {
      const outTpm = await forward({ model: 'auto', messages: [{ role: 'user', content: 'tpm-retry-selftest' }] }, undefined, {})
      assert(!outTpm.error && outTpm.res.status === 200 && tpmCalls === TPM_MAX_RETRIES + 1, 'tpm 429 原地重试 ' + TPM_MAX_RETRIES + ' 次后成功、不通知调用方（' + tpmCalls + ' 次）')
      assert(allMembers.every(m => m.cooldownUntil <= Date.now()), 'tpm 重试期间不冷却成员')
      outTpm.release?.()
    } catch (e) { assert(false, 'tpm 429 原地重试自检抛错: ' + e?.message) }
    finally { globalThis.fetch = realFetchTpm; reset() }
  }
  // SenseNova tpm 429 重试仍失败：把上游 429 原样返回调用方（不冷却、不换号）
  reset()
  {
    const realFetchTpmGiveUp = globalThis.fetch
    let tpmGiveUpCalls = 0
    const tpmGiveUpBody = '{"error":{"message":"resource pool tpm exhausted","type":"quota_exceeded_error","code":"8"}}'
    globalThis.fetch = async () => {
      tpmGiveUpCalls++
      return new Response(tpmGiveUpBody, { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '7' } })
    }
    try {
      const outTpmGiveUp = await forward({ model: 'auto', messages: [{ role: 'user', content: 'tpm-giveup-selftest' }] }, undefined, {})
      assert(!outTpmGiveUp.error && outTpmGiveUp.res.status === 429 && outTpmGiveUp.res.textBody === tpmGiveUpBody, 'tpm 重试 ' + TPM_MAX_RETRIES + ' 次仍失败：原样返回 429 body')
      assert(tpmGiveUpCalls === TPM_MAX_RETRIES + 1 && outTpmGiveUp.res.headers.get('retry-after') === '7', 'tpm 重试次数 ' + (TPM_MAX_RETRIES + 1) + ' 且保留 retry-after')
      assert(allMembers.every(m => m.cooldownUntil <= Date.now()), 'tpm 重试用尽不冷却成员')
      outTpmGiveUp.release?.()
    } catch (e) { assert(false, 'tpm 429 用尽原样返回自检抛错: ' + e?.message) }
    finally { globalThis.fetch = realFetchTpmGiveUp; reset() }
  }
  // 登录巡检：文案、状态初值与账号接口结构（纯函数，不触网/不起浏览器）
  assert(loginReasonMessage('no_session').includes('未登录'), '登录检查文案：未登录')
  assert(loginReasonMessage('expired') === '登录态已失效', '登录检查文案：过期')
  assert(loginReasonMessage('wrong_account').includes('不一致'), '登录检查文案：账号不一致')
  const loginOn = allMembers.filter(m => m.loginEnabled)
  const loginExpected = Object.values(config.pools).flatMap(p => p.members || [])
    .filter(m => m.login && m.login.kind && m.login.kind !== 'none' && !QUARANTINE.members.has(m.id))
    .map(m => m.id).sort()
  assert(loginOn.map(m => m.id).sort().join(',') === loginExpected.join(','), '带登录态的启用账号与配置隔离结果一致（' + loginExpected.length + ' 个）')
  assert(allMembers.filter(m => !m.loginEnabled).every(m => m.loginState === 'not_applicable'), 'API Key 成员登录态为不适用')
  const asnap = accountsSnapshot()
  assert(asnap.accounts.length === allMembers.length && asnap.loginCheckIntervalMs === LOGIN_CHECK_MS, '账号接口返回全部成员与巡检间隔')
  assert(asnap.accounts.every(a => !Object.prototype.hasOwnProperty.call(a, 'key') && !Object.prototype.hasOwnProperty.call(a, 'token') && !Object.prototype.hasOwnProperty.call(a, 'cookie')), '账号接口不暴露凭据字段')
  assert(asnap.accounts.filter(a => a.loginEnabled).every(a => typeof a.loginState === 'string' && a.apiProbe && typeof a.apiProbe.cooldownMs === 'number'), '登录启用账号带状态与探活摘要')
  // 用量台账摘要：月度口径、上月覆盖判定、预计本月与近 30 天每日序列（纯内存，不触盘）
  {
    let fakeNow = new Date(2027, 0, 15, 12, 0, 0).getTime()
    const ul = createUsageLedger(null, { now: () => fakeNow })
    ul.record(50, new Date(2026, 11, 1, 0, 0, 0).getTime())
    ul.record(150, new Date(2026, 11, 31, 23, 0, 0).getTime())
    ul.record(1000, new Date(2027, 0, 1, 0, 30, 0).getTime())
    ul.record(300, new Date(2027, 0, 15, 1, 0, 0).getTime())
    ul.record(400, fakeNow)
    const us = ul.summary(fakeNow)
    assert(us.month === 1700, '用量摘要：本月累计 1700')
    assert(us.prevMonth === 200, '用量摘要：上月累计 200（台账覆盖整月）')
    assert(us.today === 700, '用量摘要：本日 700')
    assert(us.monthForecast === 3634, '用量摘要：预计本月按已过时间外推 3634（实际 ' + us.monthForecast + '）')
    assert(Array.isArray(us.daily) && us.daily.length === 30, '用量摘要：每日序列 30 天')
    assert(us.daily[0].date === '2026-12-17' && us.daily[29].date === '2027-01-15', '用量摘要：每日序列从 30 天前到今天')
    assert(us.daily[29].tokens === 700, '用量摘要：今日每日桶 700')
    assert(us.daily.some(d => d.date === '2027-01-01' && d.tokens === 1000), '用量摘要：元旦每日桶 1000')
    assert(us.daily.every(d => typeof d.tokens === 'number'), '用量摘要：覆盖期内的每日桶都是数字')
    let fakeNow2 = new Date(2027, 0, 15, 12, 0, 0).getTime()
    const ul2 = createUsageLedger(null, { now: () => fakeNow2 })
    ul2.record(5, new Date(2027, 0, 2, 10, 0, 0).getTime())
    const us2 = ul2.summary(fakeNow2)
    assert(us2.prevMonth === null, '用量摘要：统计起点晚于上月开始时，上月用量为 null')
    assert(us2.daily.find(d => d.date === '2027-01-01').tokens === null, '用量摘要：统计起点之前的日期留空')
    assert(us2.daily.find(d => d.date === '2027-01-02').tokens === 5, '用量摘要：统计起点当天起有数')
    // 台账覆盖起点晚于月初／今日 0 点时：预计分母按实际覆盖时长，不按自然周期已过时间。
    const fakeNow3 = new Date(2027, 0, 15, 12, 0, 0).getTime()
    const ul3 = createUsageLedger(null, { now: () => fakeNow3 })
    ul3.record(600, new Date(2027, 0, 14, 0, 0, 0).getTime())
    ul3.record(400, new Date(2027, 0, 15, 0, 0, 0).getTime())
    const us3 = ul3.summary(fakeNow3)
    assert(us3.month === 1000 && us3.today === 400, '用量摘要：覆盖补算 — 本月 1000 / 本日 400')
    assert(us3.monthForecast === 20667, '用量摘要：统计起点晚于月初时按 1.5 天覆盖外推 20667（实际 ' + us3.monthForecast + '）')
    assert(us3.todayForecast === 800, '用量摘要：本日预计按今日已过 12 小时外推 800（实际 ' + us3.todayForecast + '）')
    const ul4 = createUsageLedger(null, { now: () => fakeNow3 })
    ul4.replaceBuckets({ [new Date(2027, 0, 14, 0, 0, 0).getTime()]: 500 }, fakeNow3)
    const us4 = ul4.summary(fakeNow3)
    assert(us4.trackingSince === new Date(2027, 0, 14, 0, 0, 0).toISOString(), '用量摘要：回填 since 晚于最早桶时覆盖起点取最早桶（实际 ' + us4.trackingSince + '）')
    assert(us4.monthForecast === 10333, '用量摘要：回填后按最早桶起的 1.5 天覆盖外推 10333（实际 ' + us4.monthForecast + '）')
    const nu = normalizeUsage({ prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 600 } })
    assert(nu.input === 1000 && nu.output === 200 && nu.cacheRead === 600 && nu.cacheWrite === 0 && nu.total === 1200, '用量归一：OpenAI 形状拆出输入/输出/缓存命中')
    const nuA = normalizeUsage({ input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 300, cache_creation_input_tokens: 20 })
    assert(nuA.input === 420 && nuA.output === 50 && nuA.cacheRead === 300 && nuA.cacheWrite === 20 && nuA.total === 470, '用量归一：Anthropic 缓存读写并入输入')
    const um = createUsageLedger(null, { now: () => fakeNow })
    um.record({ input: 1000, output: 200, cacheRead: 600, cacheWrite: 0, total: 1200 }, fakeNow)
    um.recordRequest({ failed: false, keySwitched: true, modelSwitched: false }, fakeNow)
    um.recordRequest({ failed: true, keySwitched: false, modelSwitched: true }, fakeNow)
    um.recordUpstreamAttempt({ failed: true }, fakeNow)
    um.recordUpstreamAttempt({ failed: false }, fakeNow)
    const ums = um.summary(fakeNow).metrics.today
    assert(ums.inputTokens === 1000 && ums.outputTokens === 200 && ums.cacheReadTokens === 600 && ums.cacheHitRate === 0.6, '用量摘要：输入/输出/缓存命中率')
    assert(ums.cacheReportedInput === 0 && ums.cacheReportedHitRate === null, '用量摘要：没上报缓存字段的响应不进上报样本命中率分母')
    assert(ums.requests === 2 && ums.failedRequests === 1 && ums.accessFailureRate === 0.5, '用量摘要：访问失败率')
    assert(ums.keySwitches === 1 && ums.keySwitchRate === 0.5 && ums.modelSwitches === 1 && ums.modelSwitchRate === 0.5, '用量摘要：换 key/换模型转移率')
    assert(ums.upstreamAttempts === 2 && ums.upstreamFailures === 1 && ums.upstreamFailureRate === 0.5, '用量摘要：上游访问失败率')
    const ut = createUsageLedger(null, { now: () => fakeNow })
    ut.record({ input: 1000, output: 10, cacheRead: 600, cacheWrite: 0, total: 1010 }, fakeNow, { firstTurn: true })
    ut.record({ input: 300, output: 10, cacheRead: 30, cacheWrite: 0, total: 310 }, fakeNow, { firstTurn: false })
    ut.record({ input: 500, output: 10, cacheRead: 0, cacheWrite: 0, total: 510 }, fakeNow)
    ut.recordRequest({ firstTurn: true }, fakeNow)
    ut.recordRequest({ firstTurn: false }, fakeNow)
    ut.recordRequest({ firstTurn: false }, fakeNow)
    const uts = ut.summary(fakeNow).metrics.today
    assert(uts.firstTurnRequests === 1 && uts.continuationRequests === 2 && uts.firstTurnShare === 1 / 3, '用量摘要：首轮/续聊请求数拆分')
    assert(uts.firstTurnInputTokens === 1000 && uts.firstTurnCacheReadTokens === 600 && uts.firstTurnCacheHitRate === 0.6, '用量摘要：首轮输入与缓存命中率')
    assert(uts.continuationInputTokens === 300 && uts.continuationCacheReadTokens === 30 && uts.continuationCacheHitRate === 0.1, '用量摘要：续聊输入与缓存命中率')
    const oldUl = createUsageLedger(null, { now: () => fakeNow })
    oldUl.replaceBuckets({ [new Date(2027, 0, 15, 1, 0, 0).getTime()]: 10 }, fakeNow)
    assert(oldUl.summary(fakeNow).metrics.today.requests === 0 && oldUl.summary(fakeNow).metrics.today.upstreamFailureRate === null, '用量摘要：旧台账兼容，无指标时计数 0、比率为 null')
    // 逐池/逐成员/逐模型明细：缓存上报率、错误分类、换号、请求数、72h 裁剪与落盘回读
    const detailNow = new Date(2027, 0, 15, 12, 30, 0).getTime()
    const detailPath = join('/tmp', 'auto-router-detail-selftest-' + process.pid + '.json')
    const ud = createUsageLedger(detailPath, { now: () => detailNow })
    const dt = new Date(2027, 0, 15, 12, 10, 0).getTime()
    const dctx = { poolId: 'p1', memberId: 'mem1', model: 'm1' }
    ud.record({ input: 1000, output: 100, cacheRead: 500, cacheWrite: 0, total: 1100, cacheReported: true }, dt, dctx)
    ud.record({ input: 200, output: 20, cacheRead: 0, cacheWrite: 0, total: 220, cacheReported: false }, dt, dctx)
    ud.recordUpstreamAttempt({ failed: false, status: 200, ...dctx }, dt)
    ud.recordUpstreamAttempt({ failed: true, status: 400, ...dctx }, dt)
    ud.recordUpstreamAttempt({ failed: true, outcome: 'network', ...dctx }, dt)
    ud.recordUpstreamAttempt({ failed: true, outcome: 'timeout', ...dctx }, dt)
    ud.recordSwitch(dctx, dt)
    ud.record({ input: 10, output: 10, total: 20, cacheReported: false }, detailNow - 80 * 3_600_000, { poolId: 'gone', memberId: 'gone', model: 'gone' })
    const detailHour = ud.summary(detailNow).metrics.hour
    const pd = detailHour.byPool.p1
    const memd = detailHour.byMember.mem1
    const md = detailHour.byModel.m1
    assert(pd && memd && md && pd.input === 1200 && memd.input === 1200 && md.output === 120 && pd.cacheHitRate === 500 / 1200, '明细：逐池/逐成员/逐模型 token 与缓存命中率')
    assert(pd.requests === 2 && memd.requests === 2 && md.requests === 2, '明细：逐池/逐成员/逐模型请求数')
    assert(pd.cacheReportedResponses === 1 && pd.cacheMissingResponses === 1 && pd.cacheReportedRate === 0.5, '明细：缓存上报率区分未上报与真 0')
    assert(pd.cacheReportedInput === 1000 && pd.cacheReportedHitRate === 0.5, '明细：上报样本命中率只按上报了缓存字段的输入算')
    assert(detailHour.cacheReportedInput === 1000 && detailHour.cacheReportedHitRate === 0.5, '用量摘要：上报样本命中率（汇总）')
    assert(pd.attempts === 4 && memd.attempts === 4 && memd.failedAttempts === 3 && pd.byStatus['400'] === 1 && pd.netErrors === 1 && pd.timeouts === 1 && pd.switches === 1 && memd.switches === 1 && pd.failureRate === 0.75, '明细：错误分类、失败率与换号次数（池/成员一致）')
    assert(Object.keys(detailHour.byPool).length === 1 && Object.keys(ud.summary(detailNow).metrics.prevHour.byPool).length === 0, '明细：按小时归档，上小时为空')
    const nuNoCache = normalizeUsage({ prompt_tokens: 10, completion_tokens: 2 })
    assert(nuNoCache.cacheReported === false && nu.cacheReported === true && nuA.cacheReported === true, '用量归一：无缓存字段与显式 0 可区分')
    ud.flush()
    const savedDetail = JSON.parse(readFileSync(detailPath, 'utf8'))
    assert(!Object.values(savedDetail.breakdown || {}).some(h => h.pools?.gone || h.members?.gone || h.models?.gone), '明细：超过 72h 的小时明细在落盘前裁剪')
    const reloadedDetail = createUsageLedger(detailPath, { now: () => detailNow }).summary(detailNow).metrics.hour
    assert(reloadedDetail.byPool.p1?.input === 1200 && reloadedDetail.byMember.mem1?.input === 1200 && reloadedDetail.byMember.mem1?.requests === 2 && reloadedDetail.byModel.m1?.switches === 1 && reloadedDetail.byModel.m1?.byStatus?.['400'] === 1, '明细：落盘回读保留逐池/逐成员/逐模型指标')
    try { unlinkSync(detailPath) } catch {}
  }
  // 请求体字符串清洗：剔除字面 NUL、规范化孤立 UTF-16 代理项，保留合法控制符与 emoji，干净对象零拷贝
  {
    const cleanReq = { model: 'auto', messages: [{ role: 'user', content: 'ok\t\n\r\u001b[31mred\u001b[0m😀🙈\\u0000' }] }
    const rClean = sanitizeRequestBody(cleanReq)
    assert(rClean.body === cleanReq && rClean.stats.nuls === 0 && rClean.stats.surrogates === 0, '请求清洗：干净对象零拷贝且保留合法控制符/emoji/转义字面量')
    const dirtyReq = {
      model: 'auto',
      messages: [
        { role: 'user', content: 'hi 😀' },
        { role: 'tool', tool_call_id: 'tc_1', content: [{ type: 'text', text: 'prefix\u0000zstd:abc\u0000tail' }] },
        { role: 'assistant', content: 'lone high \uD800 and low \uDC00 end' },
      ],
      meta: { ['k\u0000ey']: 'v\u0000al' },
    }
    const rDirty = sanitizeRequestBody(dirtyReq)
    assert(rDirty.body !== dirtyReq, '请求清洗：脏对象写时复制不改原对象')
    assert(dirtyReq.messages[1].content[0].text.includes('\u0000'), '请求清洗：原输入对象未被原地修改')
    assert(rDirty.stats.nuls === 4 && rDirty.stats.surrogates === 2, '请求清洗：精确统计 NUL 与孤立代理项个数')
    assert(rDirty.body.messages[0] === dirtyReq.messages[0], '请求清洗：同级干净分支保持零拷贝引用')
    assert(rDirty.body.messages[1].content[0].text === 'prefixzstd:abctail', '请求清洗：剔除所有字面 NUL')
    assert(rDirty.body.messages[2].content === 'lone high \uFFFD and low \uFFFD end', '请求清洗：孤立代理项转为 U+FFFD')
    assert(rDirty.body.meta.key === 'val', '请求清洗：脏对象键名同步清洗')
    const rSplitPair = sanitizeRequestBody({ text: '\uD800\u0000\uDC00' })
    assert(rSplitPair.body.text === '\uFFFD\uFFFD' && rSplitPair.stats.nuls === 1 && rSplitPair.stats.surrogates === 2, '请求清洗：被 NUL 隔开的孤立高低代理不误拼成合法代理对')
    // forward 集成：进入上游前清洗 NUL/孤立代理项，且上游 400 保持透传不误换号
    reset()
    for (const m of allMembers) if (m !== m0) m.inflight = cap(m)
    const savedFetch = globalThis.fetch
    let sentJson = null
    let calls = 0
    globalThis.fetch = async (_url, init) => {
      calls++
      sentJson = init.body
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    try {
      const outOk = await forward({ model: 'auto', messages: [{ role: 'user', content: 'clean-anchor' }, { role: 'tool', content: '\u0000zstd:payload\uD800' }] }, undefined, {})
      assert(!outOk.error && outOk.res.status === 200, 'forward 清洗集成：含 NUL 与孤立代理项请求正常完成')
      assert(sentJson && !sentJson.includes('\\u0000') && !sentJson.includes('\\ud800') && sentJson.includes('zstd:payload\uFFFD'), 'forward 清洗集成：发往上游 JSON 已移除 NUL 并规范化代理项')
      outOk.release?.()
      calls = 0
      globalThis.fetch = async () => { calls++; return new Response('{"message":"Invalid request","code":400}', { status: 400, headers: { 'content-type': 'application/json' } }) }
      const out400 = await forward({ model: 'auto', messages: [{ role: 'user', content: 'bad-400-anchor' }] }, undefined, {})
      assert(!out400.error && out400.res.status === 400 && calls === 1, 'forward 400 透传：不误换号重试，原样返回 400')
      out400.release?.()
    } finally {
      globalThis.fetch = savedFetch
    }
  }
  // 状态落盘：冷却与升档计数可写可读；unlockAt 排定的解锁不能被更短冷却绕过
  {
    const now = Date.now()
    const sm = oc.members[0]
    const saved = { cooldownUntil: sm.cooldownUntil, quotaStrikes: sm.quotaStrikes, failStrikes: sm.failStrikes, timeoutStrikes: sm.timeoutStrikes, errorTotal: sm.errorTotal, lastError: sm.lastError, lastErrorAt: sm.lastErrorAt }
    try {
      sm.cooldownUntil = now + 3 * 3_600_000
      sm.quotaStrikes = 2
      sm.failStrikes = 1
      sm.timeoutStrikes = 3
      sm.errorTotal = 7
      sm.lastError = '429 tpm exhausted'
      sm.lastErrorAt = now
      const snap = routerStateSnapshot(now)
      assert(snap.version === 1 && snap.members[sm.id]?.cooldownUntil === sm.cooldownUntil && snap.members[sm.id]?.quotaStrikes === 2 && snap.members[sm.id]?.timeoutStrikes === 3 && snap.members[sm.id]?.lastError === '429 tpm exhausted', '状态快照含冷却截止、3h/3d 升档档位与最后错误')
      const blank = () => ({ id: 'selftest-state', cooldownUntil: 0, holdUntil: 0, quotaStrikes: 0, failStrikes: 0, timeoutStrikes: 0, errorTotal: 0, lastError: null, lastErrorAt: 0 })
      const back = blank()
      assert(applyMemberStateRecord(back, snap.members[sm.id], now) && back.cooldownUntil === sm.cooldownUntil && back.quotaStrikes === 2 && back.timeoutStrikes === 3 && back.errorTotal === 7, '状态恢复写回冷却截止、升档档位与累计错误')
      const held = { ...blank(), holdUntil: now + 600_000 }
      applyMemberStateRecord(held, { cooldownUntil: now + 60_000, quotaStrikes: 0 }, now)
      assert(held.cooldownUntil === held.holdUntil, '落盘冷却更短时不绕过 unlockAt holdUntil')
      const stale = blank()
      applyMemberStateRecord(stale, { cooldownUntil: now - 1_000, quotaStrikes: 1 }, now)
      assert(stale.cooldownUntil === 0 && stale.quotaStrikes === 1, '过期冷却不恢复但升档档位保留')
      const tmpState = join('/tmp', 'auto-router-state-selftest-' + process.pid + '.json')
      try {
        writeStateFile(tmpState, snap)
        const raw = readStateFile(tmpState)
        assert(raw?.version === 1 && raw?.members?.[sm.id]?.quotaStrikes === 2 && raw?.members?.[sm.id]?.timeoutStrikes === 3, '状态文件临时文件+rename 落盘并可回读')
        const fromFile = blank()
        assert(applyMemberStateRecord(fromFile, raw.members[sm.id], now) && fromFile.cooldownUntil === sm.cooldownUntil && fromFile.quotaStrikes === 2, '从状态文件回读恢复冷却与升档')
      } finally { try { unlinkSync(tmpState) } catch {} }
    } finally {
      Object.assign(sm, saved)
    }
  }
  // /api/reset 语义：只清失败状态，绝不清 inflight，不提前解除 unlockAt；每日复检只放行额度冷却成员
  {
    const now = Date.now()
    const rm = { id: 'selftest-reset', poolId: oc.id, inflight: 2, cooldownUntil: now + 3 * 3_600_000, holdUntil: now + 600_000, quotaStrikes: 2, failStrikes: 3, timeoutStrikes: 4, netFails: { '0': 1 }, lastError: 'boom', lastErrorAt: now }
    resetMemberFailures(rm, now)
    assert(rm.inflight === 2, '/api/reset 不清 inflight 并发计数')
    assert(rm.cooldownUntil === rm.holdUntil, '/api/reset 不提前解除 unlockAt 的 holdUntil')
    assert(rm.quotaStrikes === 0 && rm.failStrikes === 0 && rm.timeoutStrikes === 0 && rm.netFails === null && rm.lastError === null && rm.lastErrorAt === 0, '/api/reset 清零失败档位、网络错与最后错误')
    const rm2 = { ...rm, inflight: 1, cooldownUntil: now + 600_000, holdUntil: 0, quotaStrikes: 1, lastError: 'x', lastErrorAt: now }
    resetMemberFailures(rm2, now)
    assert(rm2.inflight === 1 && rm2.cooldownUntil === 0, '无 unlockAt 的成员 reset 后立即恢复可用')
    const q = { cooldownUntil: now + 3_600_000, holdUntil: 0, quotaStrikes: 1 }
    assert(shouldForceProbe(q, now, true) && !shouldForceProbe(q, now, false), '每日复检只放行额度冷却成员探活（默认定时探活仍跳过）')
    const hq = { cooldownUntil: now + 3_600_000, holdUntil: now + 3_600_000, quotaStrikes: 1 }
    assert(!shouldForceProbe(hq, now, true), '每日复检不提前探活 unlockAt hold 成员')
  }
  // 整轮失败重试：等待 retryDelayMs 再试，最多 retryMax 次；仍失败把最后一次错误交回消费端
  {
    let calls = 0
    const okAfter = async () => { calls++; return calls <= FORWARD_RETRY_MAX ? { error: 'network' } : { res: { status: 200 } } }
    const outOk = await runForwardAttempts(okAfter, { model: 'auto' }, undefined, {}, {}, { max: FORWARD_RETRY_MAX, delayMs: 1 })
    assert(calls === FORWARD_RETRY_MAX + 1 && !outOk.error && outOk.res?.status === 200, '整轮失败等待重试：第 5 次重试后成功返回')
    calls = 0
    const stillFail = async () => { calls++; return { error: 'exhausted', tried: 1 } }
    const outFail = await runForwardAttempts(stillFail, { model: 'auto' }, undefined, {}, {}, { max: FORWARD_RETRY_MAX, delayMs: 1 })
    assert(calls === FORWARD_RETRY_MAX + 1 && outFail.error === 'exhausted' && outFail.tried === 1, '连续失败重试 5 次后把最后一次错误交回消费端')
    calls = 0
    const unknown = async () => { calls++; return { error: 'unknown-model' } }
    const outUnknown = await runForwardAttempts(unknown, { model: 'nope' }, undefined, {}, {}, { max: FORWARD_RETRY_MAX, delayMs: 1 })
    assert(calls === 1 && outUnknown.error === 'unknown-model', '未知模型不重试直接返回')
    assert(FORWARD_RETRY_DELAY_MS === 5_000 && FORWARD_RETRY_MAX === 5, '整轮重试默认参数为 5s × 5 次')
    const ctlR = new AbortController()
    let rcalls = 0
    const hangFail = async () => { rcalls++; return { error: 'network' } }
    const pendingR = runForwardAttempts(hangFail, { model: 'auto' }, ctlR.signal, {}, {}, { max: FORWARD_RETRY_MAX, delayMs: 5_000 })
    await new Promise(r => setTimeout(r, 30))
    const t0 = Date.now()
    ctlR.abort()
    let rname = null
    try { await pendingR } catch (e) { rname = e?.name }
    assert(rname === 'AbortError' && rcalls === 1 && Date.now() - t0 < 1_000, '客户端取消打断 5s 重试等待并保持 AbortError')
  }
  // 单家上游 400（SenseNova 模糊 400 / 内容审核 400）切号重试；普通参数 400 仍透传
  assert(shouldSwitch(400, '{"error":{"message":"inference request is invalid","type":"invalid_request_error","code":"400"}}'), 'SenseNova 模糊 400 触发切号重试')
  assert(shouldSwitch(400, '{"message":"Inappropriate input/output rejected for security reasons","type":"invalid_request_error","code":"18"}'), '上游内容审核 400 触发切号重试')
  assert(!shouldSwitch(400, '{"error":{"message":"temperature must be between 0 and 2","type":"invalid_request_error"}}'), '普通参数 400 不切号直接透传')
  // 请求图片压缩守卫：预算内不动、超预算确定性重编码到预算内
  await selftestImageShrink(assert)
  console.log('selftest done')
}

if (process.argv.includes('--selftest')) {
  await selftest()
} else {
  server.listen(PORT, HOST, () => log('listening on http://' + HOST + ':' + PORT + ' | pools=' + pools.map(p => p.id + '(' + p.members.length + ')').join(',') + ' | keys=' + allMembers.filter(m => m.key).length + '/' + allMembers.length))
  if (LOGIN_CHECK_ENABLED) scheduleLoginCheck(5_000)
  if (PROBE_ENABLED) {
    // 启动 3 秒后先探一次：尽快把已耗尽 key 标进冷却并刷新额度读数
    const probe = () => { probeAll().catch(e => log('probe failed: ' + e)) }
    setTimeout(probe, 3_000)
    setInterval(probe, PROBE_MS)
  }
  if (USAGE_ENABLED) {
    // 额度读数与探活分开：探活要花 token，额度接口只读不影响上游并发。
    const scheduleUsage = (delay) => {
      setTimeout(async () => {
        try { await usageAll() } catch (e) { log('usage failed: ' + e); nextUsageAt = Date.now() + 60_000 }
        scheduleUsage(nextUsageAt - Date.now())
      }, Math.max(1_000, delay))
    }
    scheduleUsage(5_000)
  }
}
