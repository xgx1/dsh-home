#!/usr/bin/env node
/**
 * dsh-disk-gc.mjs —— 会话产物/附件/临时目录回收（默认 dry-run，`--apply` 才真删）。
 *
 * 2026-12-11 体检结果（`~/.dsh` 里除了会话库之外的大件）：
 *   tmp/                 4.8G  5617 个文件，全是各会话的临时构建产物（MoonVR/park/upl…）
 *   attachments/v1/      3.2G  8371 个文件，其中 objects/ 2.6G
 *   speech-to-text/      231M  sensevoice 模型，10-28 之后没人碰过
 *   （dev 实例另有 attachments 390M；desktop 实例没有）
 *
 * 附件是**内容寻址**的：`attachments/v1/{objects,file-objects,files,request-images}/<前2位>/<sha256>`。
 * dsh 上游没有 GC（packages/attachment/attachment-local 里只有写入路径），所以孤儿会一直堆着。
 * 这里按「会话库或任务台库里还有没有人提到这个 sha256」判断孤儿：先扫一遍 sessions.db events
 * 把所有 64 位十六进制摘要抓出来（1.14M 条 events 约 30s），再只读扫描 task-manager.db 的
 * tasks / project_graphs 行（任务附件只在这两个 JSON body 里出现），最后把不在集合里的对象删掉。
 *
 * 安全边界：
 *   - 附件只删「未被任何会话事件或任务台任务引用」且「mtime 早于 --min-age-hours（默认 2h）」的；
 *     任一 home 的会话库或任务台库读不出来、查询失败，就跳过所有附件回收（fail closed）。
 *   - tmp 只删「mtime 早于 --tmp-days（默认 7 天）」的顶层条目，1 小时内动过的一律保留。
 *   - 不动 profiles / skills / sessions / storages / 会话库本身。
 *
 * 用法：
 *   dsh-disk-gc.mjs [--apply] [--tmp-days N] [--min-age-hours N] [--keep-speech-models]
 *   默认 dry-run 只报数字。日志追加到 ~/.dsh/logs/dsh-disk-gc.log。
 */
import { readdirSync, rmSync, statSync, appendFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const HOME = process.env.HOME
const HOMES = [join(HOME, '.dsh')].filter(h => existsSync(h))
const LOG = join(HOME, '.dsh/logs/dsh-disk-gc.log')
const ATTACH_STORES = ['objects', 'file-objects', 'files', 'request-images']
const DIGEST = /[0-9a-f]{64}/g

const argv = process.argv.slice(2)
const flagNum = (name, dflt) => {
  const i = argv.indexOf(name)
  if (i === -1) return dflt
  const inline = argv[i].split('=')[1]
  const n = Number(inline ?? argv[i + 1])
  if (!Number.isFinite(n) || n < 0) {
    console.error(`${name} 需要一个非负数字`)
    process.exit(2)
  }
  return n
}
const APPLY = argv.includes('--apply')
const TMP_DAYS = flagNum('--tmp-days', 7)
const MIN_AGE_HOURS = flagNum('--min-age-hours', 2)
const KEEP_SPEECH = argv.includes('--keep-speech-models')
const NOW = Date.now()

const log = msg => {
  const line = `${new Date().toISOString()} ${msg}`
  process.stdout.write(line + '\n')
  try {
    mkdirSync(join(HOME, '.dsh/logs'), { recursive: true })
    appendFileSync(LOG, line + '\n')
  } catch {}
}
const mb = b => (b / 1048576).toFixed(0)
const hoursOld = ms => (NOW - ms) / 3600000

const addDigests = (text, target) => {
  if (text.length < 64) return 0
  DIGEST.lastIndex = 0
  let hits = 0
  let m
  while ((m = DIGEST.exec(text))) {
    target.add(m[0])
    hits++
  }
  return hits
}

function sizeOf(path) {
  let st
  try { st = statSync(path) } catch { return 0 }
  if (!st.isDirectory()) return st.size
  let total = 0
  for (const e of readdirSync(path, { withFileTypes: true })) {
    const p = join(path, e.name)
    if (e.isDirectory()) total += sizeOf(p)
    else { try { total += statSync(p).size } catch {} }
  }
  return total
}

// ── 1. 扫会话库，收集仍被引用的摘要 ────────────────────────────────────────
const referenced = new Set()
let dbHealthy = true
let mod
const require = createRequire(import.meta.url)
const TURSO_ROOTS = [process.env.DSH_TURSO_ROOT, '/mnt/Storage/projects-legacy/MyAI/deepseek-harness', join(HOME, 'projects/MyAI/deepseek-harness')].filter(Boolean)
let tursoErr
for (const root of TURSO_ROOTS) {
  try {
    mod = await import(pathToFileURL(require.resolve('@tursodatabase/database', { paths: [root] })).href)
    break
  } catch (error) { tursoErr = error }
}
if (!mod) {
  log(`error: 无法加载 @tursodatabase/database: ${tursoErr?.message}`)
  dbHealthy = false
}

if (dbHealthy) {
  for (const home of HOMES) {
    const dbPath = join(home, 'sessions.db')
    if (!existsSync(dbPath)) continue
    const t0 = Date.now()
    let ok = false
    let lastErr
    for (let attempt = 1; attempt <= 4 && !ok; attempt++) {
      try {
        const db = await mod.connect(dbPath, { readonly: true, fileMustExist: true })
        let last = -1
        let rows = 0
        for (;;) {
          const page = await db.prepare(
            'SELECT rowid AS rid, event FROM events WHERE rowid > ? ORDER BY rowid LIMIT 50000').all(last)
          if (!page.length) break
          for (const r of page) {
            rows++
            addDigests(String(r.event), referenced)
            last = Number(r.rid)
          }
        }
        await db.close()
        log(`scan ${dbPath}: events=${rows} 累计引用摘要=${referenced.size} (attempt ${attempt}, ${Date.now() - t0}ms)`)
        ok = true
      } catch (error) {
        lastErr = error
        if (attempt < 4) await new Promise(r => setTimeout(r, 1500 * attempt))
      }
    }
    if (!ok) {
      log(`error: 读不出 ${dbPath} (${lastErr?.message})；跳过所有附件回收（fail closed）`)
      dbHealthy = false
      break
    }
  }
}

// ── 1b. 扫任务台库，收集任务附件引用 ──────────────────────────────────────
if (dbHealthy) {
  for (const home of HOMES) {
    const tmPath = join(home, 'task-manager/task-manager.db')
    if (!existsSync(tmPath)) {
      log(`task-manager: 无 ${tmPath}，跳过`)
      continue
    }
    const t0 = Date.now()
    let ok = false
    let lastErr
    for (let attempt = 1; attempt <= 4 && !ok; attempt++) {
      try {
        const db = await mod.connect(tmPath, { readonly: true, fileMustExist: true })
        try {
          const localRefs = new Set()
          const taskRows = await db.prepare('SELECT body FROM tasks').all()
          let hits = 0
          for (const r of taskRows) hits += addDigests(String(r.body ?? ''), localRefs)
          const graphRows = await db.prepare('SELECT body FROM project_graphs').all()
          for (const r of graphRows) hits += addDigests(String(r.body ?? ''), localRefs)
          let added = 0
          for (const digest of localRefs) {
            if (!referenced.has(digest)) { referenced.add(digest); added++ }
          }
          await db.close()
          log(`scan ${tmPath}: tasks=${taskRows.length} project_graphs=${graphRows.length} 摘要命中=${hits} 新增引用=${added} 累计引用摘要=${referenced.size} (attempt ${attempt}, ${Date.now() - t0}ms)`)
          ok = true
        } catch (error) {
          try { await db.close() } catch {}
          throw error
        }
      } catch (error) {
        lastErr = error
        if (attempt < 4) await new Promise(r => setTimeout(r, 1500 * attempt))
      }
    }
    if (!ok) {
      log(`error: 读不出 ${tmPath} (${lastErr?.message})；跳过所有附件回收（fail closed）`)
      dbHealthy = false
      break
    }
  }
}

// ── 2. 附件孤儿 ────────────────────────────────────────────────────────────
let attFreed = 0
let attCount = 0
if (dbHealthy) {
  for (const home of HOMES) {
    const root = join(home, 'attachments/v1')
    for (const store of ATTACH_STORES) {
      const storeDir = join(root, store)
      if (!existsSync(storeDir)) continue
      for (const bucket of readdirSync(storeDir, { withFileTypes: true })) {
        if (!bucket.isDirectory()) continue
        const bucketDir = join(storeDir, bucket.name)
        for (const entry of readdirSync(bucketDir)) {
          const p = join(bucketDir, entry)
          let st
          try { st = statSync(p) } catch { continue }
          if (hoursOld(st.mtimeMs) < MIN_AGE_HOURS) continue
          if (referenced.has(entry)) continue
          const bytes = sizeOf(p)
          attFreed += bytes
          attCount++
          if (APPLY) { try { rmSync(p, { recursive: true, force: true }) } catch (error) { log(`warn: 删不掉 ${p}: ${error.message}`) } }
        }
      }
    }
  }
  log(`attachments 孤儿: ${attCount} 个 / ${mb(attFreed)}MB ${APPLY ? '已删除' : '(dry-run 未删)'}`)
} else {
  log('attachments: 跳过（会话库或任务台库不可读，无法判断孤儿）')
}

// ── 3. tmp 过期条目 ────────────────────────────────────────────────────────
let tmpFreed = 0
let tmpCount = 0
for (const home of HOMES) {
  const tmpDir = join(home, 'tmp')
  if (!existsSync(tmpDir)) continue
  for (const entry of readdirSync(tmpDir, { withFileTypes: true })) {
    const p = join(tmpDir, entry.name)
    let st
    try { st = statSync(p) } catch { continue }
    const days = hoursOld(st.mtimeMs) / 24
    if (days < TMP_DAYS) continue
    const bytes = sizeOf(p)
    tmpFreed += bytes
    tmpCount++
    if (APPLY) { try { rmSync(p, { recursive: true, force: true }) } catch (error) { log(`warn: 删不掉 ${p}: ${error.message}`) } }
  }
}
log(`tmp 超 ${TMP_DAYS} 天: ${tmpCount} 项 / ${mb(tmpFreed)}MB ${APPLY ? '已删除' : '(dry-run 未删)'}`)

// ── 4. speech-to-text 模型（>30 天没碰过即视为残留）──────────────────────
let sttFreed = 0
if (!KEEP_SPEECH) {
  for (const home of HOMES) {
    const dir = join(home, 'speech-to-text')
    if (!existsSync(dir)) continue
    let st
    try { st = statSync(dir) } catch { continue }
    if (hoursOld(st.mtimeMs) / 24 < 30) continue
    const bytes = sizeOf(dir)
    sttFreed += bytes
    if (APPLY) { try { rmSync(dir, { recursive: true, force: true }) } catch (error) { log(`warn: 删不掉 ${dir}: ${error.message}`) } }
  }
  log(`speech-to-text 残留模型: ${mb(sttFreed)}MB ${APPLY ? '已删除（需要时重新下载）' : '(dry-run 未删)'}`)
}

const total = attFreed + tmpFreed + sttFreed
log(`合计${APPLY ? '回收' : '可回收'}: ${mb(total)}MB` +
  (APPLY ? '' : '；加 --apply 执行删除'))
