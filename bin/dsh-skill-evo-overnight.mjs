#!/usr/bin/env node
// 21:00–07:00 技能进化五阶段串行夜间流水线（dsh-skill-evo-overnight.mjs）
// 规则：统一落点 ~/.local/state/dsh-skill-evolution/ · 全链路 auto-bg · 并发 ≤2 · 质量 >80 自动收录启用（≤80 留 10030 人工选）· 无锁只读 Turso
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const HOME = os.homedir()
const DEFAULT_STATE_DIR = process.env.DSH_SKILL_EVO_STATE_DIR || path.join(HOME, '.local', 'state', 'dsh-skill-evolution')
const ENDPOINT = (process.env.DSH_AUTO_EVOLUTION_ENDPOINT || 'http://127.0.0.1:10003/v1').replace(/\/+$/, '')
const MODEL = 'auto-bg'
const MAX_CONCURRENCY = 2
const WINDOW_START = '21:00'
const WINDOW_END = '06:45'
// 质量 >80 自动收录（落权威仓 + 软链 ~/.dsh/skills）；≤80 留 staging 给 10030 人工选择
const AUTO_PUBLISH_MIN_QUALITY = 80

const DEFAULT_EVALOPT_SEED = {
  name: 'dsh-skill-quality-v1',
  domain: 'agent-skill',
  criteria: [
    { id: 'specificity', weight: 0.30, description: '步骤与触发条件具体可执行，不写空泛套话' },
    { id: 'non_duplication', weight: 0.25, description: '与现有技能库不重叠，无冲突工作流劫持' },
    { id: 'verification', weight: 0.25, description: '包含明确可核对的检查清单或验收命令' },
    { id: 'conciseness', weight: 0.20, description: '篇幅紧凑，无冗余模板与废话' },
  ],
}

function nowIso() { return new Date().toISOString() }
function localDateStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }) }
function readJson(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback } }
function writeJsonAtomic(file, val) {
  ensureDir(path.dirname(file))
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(val, null, 2))
  fs.renameSync(tmp, file)
}
function writeTextAtomic(file, txt) {
  ensureDir(path.dirname(file))
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, txt)
  fs.renameSync(tmp, file)
}
function fileExists(p) { try { fs.accessSync(p, fs.constants.F_OK); return true } catch { return false } }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

export function parseArgs(argv) {
  const flags = { _: [], phases: null, dryRun: false, force: false, writeState: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') flags.dryRun = true
    else if (a === '--force') flags.force = true
    else if (a === '--write-state') flags.writeState = true
    else if (a === '--phase' && argv[i + 1]) { flags.phases = parsePhaseList(argv[++i]) }
    else if (a.startsWith('--phase=')) { flags.phases = parsePhaseList(a.slice(8)) }
    else if (a === '--state-dir' && argv[i + 1]) { flags.stateDir = argv[++i] }
    else if (a.startsWith('--state-dir=')) { flags.stateDir = a.slice(12) }
    else if (a.startsWith('--date=')) { flags.date = a.slice(7) }
    else if (a.startsWith('--now=')) { flags.now = a.slice(6) }
    else if (a === '--help' || a === '-h') { flags.help = true }
    else flags._.push(a)
  }
  return flags
}

function parsePhaseList(raw) {
  const nums = String(raw || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1 && n <= 5)
  return nums.length ? Array.from(new Set(nums)).sort((a, b) => a - b) : null
}

function hmToMin(hm) { const [h, m] = String(hm).split(':').map(Number); return h * 60 + m }
export function isInOvernightWindow(d) {
  const mins = d.getHours() * 60 + d.getMinutes()
  return mins >= hmToMin(WINDOW_START) || mins < hmToMin(WINDOW_END)
}

// 避让周一 00:00–00:30 openviking-compile-merge 与周日 04:25–04:55 dsh-disk-gc
export function checkConflictWindow(d) {
  const day = d.getDay() // 0=Sun, 1=Mon, 6=Sat
  const mins = d.getHours() * 60 + d.getMinutes()
  if (day === 1 && mins >= 0 && mins < 30) {
    return { conflict: true, reason: 'monday-openviking-compile-merge (00:00-00:30)', waitUntilMin: 30 }
  }
  if (day === 0 && mins >= 265 && mins < 295) {
    return { conflict: true, reason: 'sunday-dsh-disk-gc (04:25-04:55)', hardStopHeavyLlm: true }
  }
  return { conflict: false, isWeekend: day === 0 || day === 6 }
}

function resolveFirstExisting(candidates) {
  for (const c of candidates) { if (c && fileExists(c)) return c }
  return candidates[0] || null
}

function resolvePaths() {
  const dshRoot = process.env.DSH_HOME || path.join(HOME, '.dsh')
  const extCandidates = [
    process.env.DSH_EXTENSIONS_ROOT,
    '/mnt/Storage/projects/MyAI-refactor/dsh-extensions',
    '/mnt/Storage/projects/MyAI/dsh-extensions',
  ].filter(Boolean)
  const extRoot = resolveFirstExisting(extCandidates)
  const repoCandidates = [
    process.env.DSH_SKILL_EVO_REPOS_DIR,
    '/mnt/Storage/projects/MyAI/repos/skill-evolution',
    '/mnt/Storage/projects/MyAI-refactor/repos/skill-evolution',
  ].filter(Boolean)
  const findRepo = (name, marker) => {
    for (const r of repoCandidates) {
      const full = path.join(r, name)
      if (fileExists(marker ? path.join(full, marker) : full)) return full
    }
    return path.join(repoCandidates[0], name)
  }
  return {
    dshRoot,
    extRoot,
    sessionsDb: path.join(dshRoot, 'sessions.db'),
    runtimeSkillsDir: path.join(dshRoot, 'skills'),
    autoEvoCli: path.join(extRoot, 'plugins', 'dsh-auto-evolution', 'orchestrator', 'cli.mjs'),
    autoEvoSkillsLib: path.join(extRoot, 'plugins', 'dsh-auto-evolution', 'orchestrator', 'lib', 'skills.mjs'),
    autoEvoDrawingLib: path.join(extRoot, 'plugins', 'dsh-auto-evolution', 'orchestrator', 'lib', 'drawing-line.mjs'),
    skilllensPy: path.join(dshRoot, 'venvs', 'skilllens', 'bin', 'python'),
    skilllensExport: path.join(extRoot, 'plugins', 'dsh-skilllens', 'scripts', 'export_skills.py'),
    skilloptPy: path.join(dshRoot, 'venvs', 'skillopt', 'bin', 'python'),
    evaloptPy: path.join(dshRoot, 'venvs', 'evalopt', 'bin', 'python'),
    evaloptRepo: findRepo('EvalOpt', 'evalopt'),
    evaloptScoreScript: path.join(extRoot, 'plugins', 'dsh-evalopt', 'scripts', 'score.py'),
    hermesPy: path.join(dshRoot, 'venvs', 'hermes-evolve', 'bin', 'python'),
    hermesRepo: findRepo('hermes-agent-self-evolution', 'evolution'),
    skillevaluatorBin: resolveFirstExisting([path.join(HOME, '.local', 'bin', 'skillevaluator'), 'skillevaluator']),
    skillevaluatorProfiles: path.join(extRoot, 'plugins', 'dsh-skillevaluator', 'profiles'),
    darwinPy: path.join(extRoot, 'plugins', 'dsh-darwin', 'skills', 'darwin-skill', 'scripts', 'darwin.py'),
  }
}

function snapshotRuntimeSkills(runtimeSkillsDir) {
  const snap = {}
  try {
    for (const name of fs.readdirSync(runtimeSkillsDir).sort()) {
      const full = path.join(runtimeSkillsDir, name)
      try {
        const lst = fs.lstatSync(full)
        snap[name] = { isLink: lst.isSymbolicLink(), target: lst.isSymbolicLink() ? fs.readlinkSync(full) : null, mtimeMs: Math.round(lst.mtimeMs) }
      } catch { /* ignore */ }
    }
  } catch { /* no dir */ }
  return snap
}

function diffRuntimeSkills(before, after, expectedAdded = []) {
  const expected = new Set(expectedAdded)
  const added = Object.keys(after).filter((k) => !(k in before))
  const removed = Object.keys(before).filter((k) => !(k in after))
  const modified = Object.keys(after).filter((k) => (k in before) && JSON.stringify(before[k]) !== JSON.stringify(after[k]))
  const unexpectedAdded = added.filter((k) => !expected.has(k))
  return { clean: unexpectedAdded.length === 0 && removed.length === 0 && modified.length === 0, added, unexpectedAdded, removed, modified }
}

// 自动收录高分技能：把当前 staging 里 quality > 阈值（默认 80）的候选直接发布并启用
async function autoPublishHighQuality({ stateDir, threshold }) {
  const { createSkillWriter } = await import(pathToFileURL(resolvePaths().autoEvoSkillsLib).href)
  const cfg = readJson(path.join(stateDir, 'config.json'), {}) || {}
  const writer = createSkillWriter({ stateDir, home: HOME, config: cfg })
  const eligible = Object.values(writer.staged.items)
    .filter((it) => Number(it.quality) > threshold)
    .sort((a, b) => Number(b.quality) - Number(a.quality) || String(a.createdAt).localeCompare(String(b.createdAt)))
  const published = []
  const errors = []
  for (const rec of eligible) {
    const r = writer.publishStaged(rec.name)
    if (r.ok) published.push({ name: r.name, quality: r.quality, path: r.path, link: r.link, targetRepo: r.targetRepo, line: r.line })
    else errors.push({ name: rec.name, error: r.error })
  }
  return { threshold, published, errors }
}

function redactSecrets(text) {
  return String(text || '')
    .replace(/(sk-[A-Za-z0-9_-]{12,})/g, '[REDACTED_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, '$1[REDACTED_TOKEN]')
    .replace(/(ghp_[A-Za-z0-9]{12,})/g, '[REDACTED_GH]')
    .replace(/((?:API_KEY|TOKEN|SECRET|PASSWORD)\s*[:=]\s*)[^\s"'`,;]{8,}/gi, '$1[REDACTED]')
}

// 无锁只读 Turso 会话桥接（与 dsh-disk-gc.mjs / dsh-sessions-db.mjs 同源只读驱动）
async function queryTursoSessionsReadonly(dbPath, { sinceMs, maxSessions = 25, maxEventsPerSession = 40 } = {}) {
  if (!fileExists(dbPath)) return { ok: false, degraded: true, reason: 'sessions.db not found: ' + dbPath, sessions: [], trajectories: [], activeProjects: [] }
  const tursoRoots = [
    process.env.DSH_TURSO_ROOT,
    '/mnt/Storage/projects/MyAI-refactor/deepseek-harness',
    '/mnt/Storage/projects/MyAI/deepseek-harness',
    '/mnt/Storage/projects-legacy/MyAI/deepseek-harness',
  ].filter(Boolean)
  let tursoMod = null
  for (const r of tursoRoots) {
    try {
      const resolved = require.resolve('@tursodatabase/database', { paths: [r] })
      tursoMod = await import(pathToFileURL(resolved).href)
      break
    } catch { /* try next */ }
  }
  if (!tursoMod) return { ok: false, degraded: true, reason: '@tursodatabase/database module unavailable', sessions: [], trajectories: [], activeProjects: [] }

  let lastErr = null
  for (let attempt = 0; attempt < 4; attempt++) {
    let db = null
    try {
      db = await tursoMod.connect(dbPath, { readonly: true, fileMustExist: true })
      const rows = await db.prepare(
        `SELECT s.id AS id, s.header AS header,
         (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id) AS n,
         (SELECT e.event FROM events e WHERE e.session_id = s.id ORDER BY e.seq DESC LIMIT 1) AS lastEvent
         FROM sessions s`
      ).all()
      const recent = []
      for (const row of rows) {
        let header = {}
        try { header = JSON.parse(row.header) } catch { continue }
        if (Number(header.delegationDepth || 0) > 0) continue
        const cwd = String(header.cwd || '')
        if (/selfheal|smoke|selftest|\/tmp\//i.test(cwd + ' ' + String(row.id))) continue
        let lastTime = Number(header.createdAt || 0)
        if (row.lastEvent) {
          try { const le = JSON.parse(row.lastEvent); if (le.time) lastTime = Number(le.time) } catch { /* ignore */ }
        }
        if (lastTime < sinceMs) continue
        recent.push({ id: row.id, cwd, createdAt: Number(header.createdAt || 0), lastTime, eventCount: Number(row.n || 0) })
      }
      recent.sort((a, b) => b.lastTime - a.lastTime)
      const picked = recent.slice(0, maxSessions)
      const projCounts = new Map()
      for (const s of recent) { if (s.cwd) projCounts.set(s.cwd, (projCounts.get(s.cwd) || 0) + 1) }
      const activeProjects = Array.from(projCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([project, sessions]) => ({ project, sessions }))

      const trajectories = []
      for (const s of picked) {
        const evRows = await db.prepare('SELECT event FROM events WHERE session_id = ? ORDER BY seq ASC LIMIT ?').all(s.id, maxEventsPerSession)
        const steps = []
        for (const er of evRows) {
          let ev = null; try { ev = JSON.parse(er.event) } catch { continue }
          const kind = String(ev.type || ev.kind || '')
          if (kind === 'user/message' || kind === 'assistant/message') {
            const text = typeof ev.content === 'string' ? ev.content : JSON.stringify(ev.content || ev.text || '')
            steps.push({ role: kind.startsWith('user') ? 'user' : 'assistant', content: redactSecrets(text).slice(0, 1500) })
          } else if (kind.startsWith('tool/')) {
            steps.push({ role: 'tool', content: redactSecrets(JSON.stringify({ type: kind, name: ev.toolName || ev.name || null, ok: ev.ok ?? null })).slice(0, 600) })
          }
        }
        if (steps.length >= 2) {
          trajectories.push({ id: s.id, task_name: path.basename(s.cwd || 'workspace'), agent: 'dsh', benchmark: 'dsh-nightly', task_id: s.id, steps, metadata: { cwd: s.cwd, lastTime: s.lastTime, eventCount: s.eventCount } })
        }
      }
      await db.close()
      return { ok: true, degraded: false, totalRecent: recent.length, sampled: picked.length, trajectories, activeProjects }
    } catch (e) {
      lastErr = e
      try { if (db) await db.close() } catch { /* ignore */ }
      await sleep(300 * (attempt + 1))
    }
  }
  return { ok: false, degraded: true, reason: 'turso readonly failed after 4 retries: ' + String(lastErr?.message || lastErr), sessions: [], trajectories: [], activeProjects: [] }
}

function countJsonlLines(file) {
  if (!fileExists(file)) return 0
  try { return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).length } catch { return 0 }
}

function runCmd(cmd, args, { env = process.env, cwd = HOME, timeoutMs = 600000, input = null } = {}) {
  const started = Date.now()
  const r = spawnSync(cmd, args, { env, cwd, encoding: 'utf8', timeout: timeoutMs, input, maxBuffer: 16 * 1024 * 1024 })
  return {
    ok: r.status === 0 && !r.error,
    exitCode: r.status,
    durationMs: Date.now() - started,
    stdout: String(r.stdout || ''),
    stderr: String(r.stderr || ''),
    error: r.error ? String(r.error.message || r.error) : null,
  }
}

function renderMorningBrief({ date, runId, dryRun, phases, invariant, evaloptGate, stagedCount, stateDir, autoPublish }) {
  const lines = [
    '# 晨间技能进化简报 · ' + date + (dryRun ? '（DRY-RUN 预演）' : ''),
    '',
    '- **运行 ID**：`' + runId + '`',
    '- **统一状态落点**：`' + stateDir + '`（避开周日 04:30 `dsh-disk-gc` 清理）',
    '- **路由与并发**：`' + MODEL + '` · 并发上限 `≤' + MAX_CONCURRENCY + '` · 窗口 `' + WINDOW_START + '–' + WINDOW_END + '`',
    '- **自动收录规则**：质量 **>' + autoPublish.threshold + '** 自动发布并启用；**≤' + autoPublish.threshold + '** 留待人工选择',
    '- **本次自动收录**：' + autoPublish.published.length + ' 个' + (autoPublish.errors.length ? '（失败 ' + autoPublish.errors.length + ' 个：' + autoPublish.errors.map((e) => e.name + ': ' + e.error).join('；') + '）' : '') + (autoPublish.published.length ? ' — ' + autoPublish.published.map((p) => p.name + '(' + p.quality + ')').join('、') : ''),
    '- **软链变更核验**：' + (invariant.clean ? 'PASS（`~/.dsh/skills/` 仅新增本次自动收录项 / 0 修改 / 0 删除）' : 'FAIL（检测到意外变更：' + JSON.stringify(invariant) + '）'),
    '- **待人工选择候选**：**' + stagedCount + '** 个（请于 10030 审批台按目标权威仓 + 16 细粒度分组一键入库）',
    '- **EvalOpt 样本门禁**：人工反馈 ' + evaloptGate.humanFeedbackCount + ' 条 / 偏好对 ' + evaloptGate.pairsCount + '/' + evaloptGate.requiredPairs + (evaloptGate.evolveUnlocked ? '（周末 evolve 已解锁）' : '（未满 60 对，仅跑 score）'),
    '',
    '## 五阶段执行明细',
    '',
    '| 阶段 | 名称 | 状态 | 耗时 | 摘要 |',
    '|---|---|---|---:|---|',
  ]
  for (const p of phases) {
    lines.push('| Phase ' + p.id + ' | ' + p.name + ' | ' + p.status + ' | ' + (p.durationMs ?? 0) + 'ms | ' + String(p.summary || '—').replace(/\|/g, '/') + ' |')
  }
  lines.push('', '## 审批操作指引', '- 打开 DSH Web 侧栏 **自动化观察台（10030）** 查看候选技能摘要与 AI 推荐的目标权威仓/上下文分组，点击「一键批准入库」即可落盘并刷新软链。')
  return lines.join('\n') + '\n'
}

export async function runOvernightPipeline(flags = {}) {
  const now = flags.now ? new Date(String(flags.now)) : new Date()
  const date = flags.date || localDateStr(now)
  const dryRun = Boolean(flags.dryRun)
  const stateDir = flags.stateDir || DEFAULT_STATE_DIR
  const shouldPersist = !dryRun || Boolean(flags.stateDir) || Boolean(flags.writeState)
  const selectedPhases = flags.phases || [1, 2, 3, 4, 5]
  const paths = resolvePaths()
  const conflict = checkConflictWindow(now)
  const isWeekend = now.getDay() === 0 || now.getDay() === 6
  const runId = date + '-' + String(now.getHours()).padStart(2, '0') + String(now.getMinutes()).padStart(2, '0') + (dryRun ? '-dryrun' : '-nightly')

  if (!dryRun && !flags.force && !isInOvernightWindow(now)) {
    return { ok: true, skipped: 'outside_window', window: WINDOW_START + '-' + WINDOW_END, now: now.toISOString() }
  }

  const skillsBefore = snapshotRuntimeSkills(paths.runtimeSkillsDir)
  const { recommendSkillTarget } = await import(pathToFileURL(paths.autoEvoSkillsLib).href)
  const { discoverDrawings, assessDrawingInput } = await import(pathToFileURL(paths.autoEvoDrawingLib).href)

  const phaseResults = []
  const runState = {
    version: 1,
    updatedAt: nowIso(),
    stateDir,
    policy: { window: WINDOW_START + '-' + WINDOW_END, model: MODEL, maxConcurrency: MAX_CONCURRENCY, autoPublishMinQuality: AUTO_PUBLISH_MIN_QUALITY },
    conflict,
    run: { id: runId, date, dryRun, status: 'running', startedAt: nowIso(), endedAt: null, selectedPhases },
    phases: [],
  }
  const saveOvernightState = () => {
    if (!shouldPersist) return
    runState.updatedAt = nowIso()
    runState.phases = phaseResults
    writeJsonAtomic(path.join(stateDir, 'overnight-state.json'), runState)
  }
  saveOvernightState()

  let bridgeData = null
  const inboxDir = path.join(stateDir, 'inbox', date)
  const catalogFile = path.join(stateDir, 'catalog', 'live-skills.json')
  const manifestFile = path.join(stateDir, 'staging', 'manifest.json')
  const manifest = readJson(manifestFile, null) || { version: 1, updatedAt: nowIso(), items: [] }

  // ── Phase 1 (21:00): 无锁 Turso 会话桥接 + SkillLens 轨迹抽样 ──
  if (selectedPhases.includes(1)) {
    const t0 = Date.now()
    const sinceMs = now.getTime() - 24 * 3600 * 1000
    bridgeData = await queryTursoSessionsReadonly(paths.sessionsDb, { sinceMs, maxSessions: 20, maxEventsPerSession: 30 })
    const trajFile = path.join(inboxDir, 'trajectories.json')
    const projFile = path.join(inboxDir, 'active-projects.json')
    if (shouldPersist) {
      writeJsonAtomic(trajFile, { trajectories: bridgeData.trajectories || [] })
      writeJsonAtomic(projFile, { generatedAt: nowIso(), projects: bridgeData.activeProjects || [] })
    }
    const slArgs = ['-m', 'skilllens', 'extract', '-i', trajFile, '-o', path.join(stateDir, 'staging', 'skilllens', date), '--set', 'llm.model=' + MODEL, '--set', 'llm.base_url=' + ENDPOINT, '--set', 'llm.api_style=chat', '--set', 'extraction.method=parallel', '--set', 'extraction.max_skills=5', '--max-trajectories', '20']
    if (dryRun) {
      phaseResults.push({
        id: 1, name: 'SkillLens 轨迹抽样', slot: '21:00', status: 'dry-run', durationMs: Date.now() - t0,
        turso: { ok: bridgeData.ok, degraded: bridgeData.degraded, totalRecent: bridgeData.totalRecent || 0, trajectories: (bridgeData.trajectories || []).length, activeProjects: bridgeData.activeProjects || [], reason: bridgeData.reason || null },
        venvExists: fileExists(paths.skilllensPy),
        plannedCommand: [paths.skilllensPy, ...slArgs].join(' '),
        summary: 'Turso 只读扫描 ' + (bridgeData.totalRecent || 0) + ' 个当日会话，抽取 ' + (bridgeData.trajectories || []).length + ' 条轨迹（dry-run 未调模型）',
      })
    } else if (!fileExists(paths.skilllensPy) || !(bridgeData.trajectories || []).length) {
      phaseResults.push({ id: 1, name: 'SkillLens 轨迹抽样', slot: '21:00', status: 'skipped', durationMs: Date.now() - t0, summary: !fileExists(paths.skilllensPy) ? 'skilllens venv 缺失，跳过' : '过去 24h 无可抽取多轮轨迹，跳过' })
    } else {
      const r = runCmd(paths.skilllensPy, slArgs, { timeoutMs: 40 * 60 * 1000 })
      phaseResults.push({ id: 1, name: 'SkillLens 轨迹抽样', slot: '21:00', status: r.ok ? 'done' : 'warn', durationMs: r.durationMs, exitCode: r.exitCode, summary: r.ok ? 'SkillLens 抽取完成（轨迹 ' + bridgeData.trajectories.length + ' 条）' : 'SkillLens soft-fail (exit=' + r.exitCode + '): ' + r.stderr.slice(0, 140) })
    }
    saveOvernightState()
  }

  // ── Phase 2 (22:30): dsh-auto-evolution 记忆线(publishMaxPerNight=0) + 绘图快检 + SkillEvaluator 全文去重 ──
  if (selectedPhases.includes(2)) {
    const t0 = Date.now()
    const drawT0 = Date.now()
    const drawCfg = readJson(path.join(stateDir, 'config.json'), {}) || {}
    const foundDraw = discoverDrawings({ config: drawCfg, home: HOME, now })
    const drawGate = assessDrawingInput(foundDraw.items, drawCfg)
    const drawCheckMs = Date.now() - drawT0
    const runLines = drawGate.ok ? 'memory,drawing' : 'memory'
    const aeEnv = { ...process.env, DSH_AUTO_EVOLUTION_DIR: stateDir, DSH_AUTO_EVOLUTION_MODEL: MODEL, DSH_AUTO_EVOLUTION_ENDPOINT: ENDPOINT, DSH_AUTO_EVOLUTION_PARALLEL: String(MAX_CONCURRENCY) }
    const aeArgs = [paths.autoEvoCli, 'run', '--force', '--date=' + date, '--lines=' + runLines]
    const seOutDir = path.join(stateDir, 'reports', 'skillevaluator-' + date)
    const seCatalogArgs = ['similarity-check', paths.runtimeSkillsDir, '--type', 'skill', '--full-body', '--save-catalog', catalogFile, '-o', seOutDir, '-r', 'json']
    if (dryRun) {
      phaseResults.push({
        id: 2, name: '记忆发现 + 全文去重', slot: '22:30', status: 'dry-run', durationMs: Date.now() - t0,
        drawingFastCheck: { discovered: foundDraw.items.length, eligible: drawGate.eligible.length, willRunDrawing: drawGate.ok, elapsedMs: drawCheckMs },
        skillevaluatorExists: fileExists(paths.skillevaluatorBin),
        plannedCommands: ['node ' + aeArgs.join(' '), paths.skillevaluatorBin + ' ' + seCatalogArgs.join(' ')],
        summary: '绘图快检 ' + drawCheckMs + 'ms（' + (drawGate.ok ? '有元数据将执行' : '无新带元数据绘图，跳过') + '）；publishMaxPerNight=0 纯 staging + SkillEvaluator 全文查重（dry-run）',
      })
    } else {
      // 确保 config.json 锁死 publishMaxPerNight=0
      const cfgPath = path.join(stateDir, 'config.json')
      const curCfg = readJson(cfgPath, {}) || {}
      writeJsonAtomic(cfgPath, { ...curCfg, publishMaxPerNight: 0, aiParallel: MAX_CONCURRENCY, drawingParallel: MAX_CONCURRENCY })
      const rAe = runCmd(process.execPath, aeArgs, { env: aeEnv, timeoutMs: 35 * 60 * 1000 })
      let seNote = 'skillevaluator 未安装'
      if (fileExists(paths.skillevaluatorBin)) {
        ensureDir(path.dirname(catalogFile))
        ensureDir(seOutDir)
        const rSe = runCmd(paths.skillevaluatorBin, seCatalogArgs, { timeoutMs: 15 * 60 * 1000 })
        seNote = rSe.ok ? 'catalog 已刷新' : 'catalog soft-fail(exit=' + rSe.exitCode + ')'
      }
      phaseResults.push({
        id: 2, name: '记忆发现 + 全文去重', slot: '22:30', status: rAe.ok ? 'done' : 'warn', durationMs: Date.now() - t0,
        summary: 'lines=' + runLines + '（绘图快检 ' + drawCheckMs + 'ms）· auto-evo exit=' + rAe.exitCode + ' · ' + seNote,
      })
    }
    saveOvernightState()
  }

  // ── Phase 3 (00:30): SkillOpt 局部补丁优化（避开周一 00:00 OpenViking 合并） ──
  if (selectedPhases.includes(3)) {
    const t0 = Date.now()
    const topProjects = (bridgeData?.activeProjects || readJson(path.join(inboxDir, 'active-projects.json'), {})?.projects || []).slice(0, 2)
    const soEnv = { ...process.env, AZURE_OPENAI_AUTH_MODE: 'openai_compatible', AZURE_OPENAI_ENDPOINT: ENDPOINT, AZURE_OPENAI_API_KEY: 'EMPTY' }
    const planned = topProjects.map((p) => [paths.skilloptPy, '-m', 'skillopt_sleep', 'run', '--project', p.project, '--source', 'dsh', '--backend', 'azure_openai', '--model', MODEL].join(' '))
    if (dryRun) {
      phaseResults.push({
        id: 3, name: 'SkillOpt 局部补丁', slot: '00:30', status: 'dry-run', durationMs: Date.now() - t0,
        conflictAvoidance: conflict.conflict ? conflict.reason : 'window-clear',
        venvExists: fileExists(paths.skilloptPy),
        targetProjects: topProjects,
        plannedCommands: planned,
        summary: '目标活跃项目 ' + topProjects.length + ' 个（永不调用 adopt；避让周一 00:00 OpenViking 合并；dry-run）',
      })
    } else if (conflict.conflict && /openviking/.test(conflict.reason)) {
      phaseResults.push({ id: 3, name: 'SkillOpt 局部补丁', slot: '00:30', status: 'skipped', durationMs: Date.now() - t0, summary: '避让 ' + conflict.reason })
    } else if (!fileExists(paths.skilloptPy) || !topProjects.length) {
      phaseResults.push({ id: 3, name: 'SkillOpt 局部补丁', slot: '00:30', status: 'skipped', durationMs: Date.now() - t0, summary: !topProjects.length ? '当日无活跃项目，跳过' : 'skillopt venv 缺失' })
    } else {
      let okCount = 0
      for (const p of topProjects) {
        const r = runCmd(paths.skilloptPy, ['-m', 'skillopt_sleep', 'run', '--project', p.project, '--source', 'dsh', '--backend', 'azure_openai', '--model', MODEL], { env: soEnv, timeoutMs: 20 * 60 * 1000 })
        if (r.ok) okCount += 1
      }
      phaseResults.push({ id: 3, name: 'SkillOpt 局部补丁', slot: '00:30', status: okCount > 0 ? 'done' : 'warn', durationMs: Date.now() - t0, summary: '完成 ' + okCount + '/' + topProjects.length + ' 个活跃项目（纯 staging，未 adopt）' })
    }
    saveOvernightState()
  }

  // ── Phase 4 (02:00): EvalOpt score 质量评分 + ≥60 真实样本且周末才解锁 evolve ──
  const eoDir = path.join(stateDir, 'evalopt')
  const seedFile = path.join(eoDir, 'skill_quality_seed.json')
  const feedbackFile = path.join(eoDir, 'approval-feedback.jsonl')
  const pairsFile = path.join(eoDir, 'pairs.jsonl')
  const humanFeedbackCount = countJsonlLines(feedbackFile)
  const pairsCount = countJsonlLines(pairsFile)
  const evaloptGate = { humanFeedbackCount, pairsCount, requiredPairs: 60, isWeekend, evolveUnlocked: pairsCount >= 60 && isWeekend }

  if (selectedPhases.includes(4)) {
    const t0 = Date.now()
    if (shouldPersist && !fileExists(seedFile)) writeJsonAtomic(seedFile, DEFAULT_EVALOPT_SEED)
    const eoEnv = { ...process.env, EVALOPT_BASE_URL: ENDPOINT, EVALOPT_API_KEY: 'EMPTY', EVALOPT_MODEL: MODEL }
    if (dryRun) {
      phaseResults.push({
        id: 4, name: 'EvalOpt 质量评分', slot: '02:00', status: 'dry-run', durationMs: Date.now() - t0,
        venvExists: fileExists(paths.evaloptPy),
        evaloptGate,
        plannedMode: evaloptGate.evolveUnlocked ? 'score + weekend-evolve' : 'score-only (pairs ' + pairsCount + '/60)',
        summary: '人工偏好对 ' + pairsCount + '/60 · ' + (evaloptGate.evolveUnlocked ? '周末解锁 evolve' : '仅跑 score，不空烧 evolve') + '（dry-run）',
      })
    } else if (!fileExists(paths.evaloptPy) || !fileExists(paths.evaloptScoreScript)) {
      phaseResults.push({ id: 4, name: 'EvalOpt 质量评分', slot: '02:00', status: 'skipped', durationMs: Date.now() - t0, summary: 'evalopt venv 或 score.py 缺失' })
    } else {
      const stagedReg = readJson(path.join(stateDir, 'staged-skills.json'), {}) || {}
      const stagedList = Object.values(stagedReg.items || {}).slice(0, 6)
      const scores = []
      for (const item of stagedList) {
        let body = ''; try { body = fs.readFileSync(item.stageFile, 'utf8') } catch { continue }
        const payload = JSON.stringify({ spec: seedFile, task: 'Evaluate DSH candidate skill', candidate: { content: body }, cacheDir: path.join(eoDir, 'cache') })
        const r = runCmd(paths.evaloptPy, [paths.evaloptScoreScript, '--repo', paths.evaloptRepo], { env: eoEnv, input: payload, timeoutMs: 120000 })
        if (r.ok) { try { const parsed = JSON.parse(r.stdout); scores.push({ name: item.name, score: parsed.score ?? null }) } catch { /* ignore */ } }
      }
      if (shouldPersist) writeJsonAtomic(path.join(eoDir, 'scores', date + '.json'), { date, scores, evaloptGate })
      let evolveNote = 'pairs ' + pairsCount + '/60 未解锁 evolve'
      if (evaloptGate.evolveUnlocked && fileExists(path.join(paths.evaloptRepo, 'scripts', 'evolve.py'))) {
        const rEv = runCmd(paths.evaloptPy, [path.join(paths.evaloptRepo, 'scripts', 'evolve.py'), '--seed', seedFile, '--pairs', pairsFile, '--out', path.join(eoDir, 'runs', date), '--fit', '25', '--check', '15', '--confirm', '20', '--steps', '4', '--workers', String(MAX_CONCURRENCY), '--model', MODEL], { env: eoEnv, timeoutMs: 40 * 60 * 1000 })
        evolveNote = rEv.ok ? '周末 evolve 完成' : '周末 evolve soft-fail(exit=' + rEv.exitCode + ')'
      }
      phaseResults.push({ id: 4, name: 'EvalOpt 质量评分', slot: '02:00', status: 'done', durationMs: Date.now() - t0, summary: '已评分 ' + scores.length + '/' + stagedList.length + ' 项 · ' + evolveNote })
    }
    saveOvernightState()
  }

  // ── Phase 5 (03:30–06:30): Darwin 体检建议 + 周末 Hermes GEPA 草稿 + 06:30 晨间简报 ──
  if (selectedPhases.includes(5)) {
    const t0 = Date.now()
    const darwinExists = fileExists(paths.darwinPy)
    const hermesExists = fileExists(paths.hermesPy)
    const hermesUnlocked = isWeekend && !(conflict.conflict && conflict.hardStopHeavyLlm)
    if (dryRun) {
      phaseResults.push({
        id: 5, name: 'Darwin + Hermes + 简报', slot: '03:30', status: 'dry-run', durationMs: Date.now() - t0,
        darwinExists, hermesExists, hermesUnlocked,
        conflictAvoidance: conflict.conflict ? conflict.reason : 'window-clear',
        summary: 'Darwin E0 体检 ' + (darwinExists ? '就绪' : '缺失') + ' · Hermes 周末 GEPA ' + (hermesUnlocked ? '就绪（永不 --apply）' : '非周末/GC避让期跳过') + ' · 06:30 推送 10030 简报（dry-run）',
      })
    } else {
      let darwinSummary = 'darwin.py 缺失'
      if (darwinExists) {
        const rDar = runCmd('python3', [paths.darwinPy, 'check', path.join(stateDir, 'staging', 'skills'), '--json'], { timeoutMs: 120000 })
        if (shouldPersist) writeTextAtomic(path.join(stateDir, 'darwin', date, 'check.json'), rDar.stdout || '{}')
        darwinSummary = rDar.ok ? 'Darwin check 完成' : 'Darwin check exit=' + rDar.exitCode
      }
      let hermesSummary = isWeekend ? '周日 GC 窗口避让跳过' : '非周末跳过 GEPA'
      if (hermesUnlocked && hermesExists) {
        const stagedReg = readJson(path.join(stateDir, 'staged-skills.json'), {}) || {}
        const topCand = Object.values(stagedReg.items || {}).sort((a, b) => Number(b.quality || 0) - Number(a.quality || 0))[0]
        if (topCand && topCand.stageFile) {
          const rH = runCmd(paths.hermesPy, ['-m', 'evolution.skills.evolve_skill', topCand.stageFile, '--eval-source', 'synthetic', '--optimizer', 'gepa', '--eval-model', 'openai/' + MODEL, '--optimizer-model', 'openai/' + MODEL, '--api-base', ENDPOINT, '--iterations', '4', '--max-lm-calls', '30', '--output-dir', path.join(stateDir, 'hermes', date)], { timeoutMs: 45 * 60 * 1000 })
          hermesSummary = rH.ok ? 'Hermes GEPA 草稿完成(' + topCand.name + ')' : 'Hermes exit=' + rH.exitCode
        } else { hermesSummary = '无候选技能，跳过 Hermes GEPA' }
      }
      phaseResults.push({ id: 5, name: 'Darwin + Hermes + 简报', slot: '03:30', status: 'done', durationMs: Date.now() - t0, summary: darwinSummary + ' · ' + hermesSummary })
    }
    saveOvernightState()
  }

  // 质量 >80 自动收录并启用（≤80 留 staging 等人工选择）
  const stateCfg = readJson(path.join(stateDir, 'config.json'), {}) || {}
  const autoThreshold = Number(stateCfg.autoPublishMinQuality ?? AUTO_PUBLISH_MIN_QUALITY)
  let autoPublish = { threshold: autoThreshold, published: [], errors: [] }
  if (!dryRun) {
    try {
      autoPublish = await autoPublishHighQuality({ stateDir, threshold: autoThreshold })
    } catch (e) {
      autoPublish = { threshold: autoThreshold, published: [], errors: [{ name: '*', error: String(e?.message || e) }] }
    }
  }

  // 汇总待审候选 + 校验软链变更（只允许本次自动收录带来的新增）+ 产出《晨间技能进化简报》
  const skillsAfter = snapshotRuntimeSkills(paths.runtimeSkillsDir)
  const invariant = diffRuntimeSkills(skillsBefore, skillsAfter, autoPublish.published.map((p) => p.name))
  const stagedReg = readJson(path.join(stateDir, 'staged-skills.json'), {}) || {}
  const stagedItems = Object.values(stagedReg.items || {}).map((it) => {
    const rec = recommendSkillTarget({ name: it.name, description: it.description, body: it.preview || '', scope: it.scope, projectPath: it.projectPath, targetRepo: it.targetRepo, targetGroup: it.targetGroup })
    return { ...it, targetRepo: it.targetRepo || rec.targetRepo, targetGroup: it.targetGroup || rec.targetGroup, targetPathHint: it.targetPathHint || rec.targetPathHint, status: 'pending' }
  })
  const briefMd = renderMorningBrief({ date, runId, dryRun, phases: phaseResults, invariant, evaloptGate, stagedCount: stagedItems.length, stateDir, autoPublish })

  runState.run.status = invariant.clean ? (dryRun ? 'dry-run' : 'completed') : 'invariant-violation'
  runState.run.endedAt = nowIso()
  runState.invariant = invariant
  runState.autoPublish = autoPublish
  runState.evaloptGate = evaloptGate
  runState.stagedCount = stagedItems.length
  saveOvernightState()

  if (shouldPersist) {
    writeJsonAtomic(manifestFile, { version: 1, updatedAt: nowIso(), runId, date, items: stagedItems })
    writeJsonAtomic(path.join(stateDir, 'telemetry', date + '.json'), runState)
    writeTextAtomic(path.join(stateDir, 'reports', date + '-morning-brief.md'), briefMd)
    writeTextAtomic(path.join(stateDir, 'reports', 'morning-brief-latest.md'), briefMd)
    writeTextAtomic(path.join(stateDir, 'reports', 'latest.md'), briefMd)
  }

  return { ok: invariant.clean, runId, date, dryRun, persisted: shouldPersist, stateDir, invariant, autoPublish, evaloptGate, phases: phaseResults, briefPreview: briefMd }
}

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  if (flags.help) {
    process.stdout.write('Usage: dsh-skill-evo-overnight.mjs [--dry-run] [--phase 1..5] [--force] [--state-dir DIR] [--date YYYY-MM-DD] [--now ISO]\n')
    return
  }
  const res = await runOvernightPipeline(flags)
  process.stdout.write(JSON.stringify(res, null, 2) + '\n')
  if (!res.ok) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { process.stderr.write(String(e?.stack || e) + '\n'); process.exitCode = 1 })
}
