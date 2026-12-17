// dsh-disk-gc.mjs 回归测试：任务台附件引用保护 / fail closed / dry-run / 既有回收行为
// 运行：node --test ~/.dsh/tests/dsh-disk-gc.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const SCRIPT = fileURLToPath(new URL('../bin/dsh-disk-gc.mjs', import.meta.url))
const OLD = Date.now() / 1000 - 3 * 24 * 3600 // 3 天前，超过默认 2h 最小年龄
const NOW = Date.now() / 1000
const d = ch => ch.repeat(64)

const DIGESTS = {
  sess: d('1'),      // 只在 sessions.db 事件里出现
  dup: d('2'),       // sessions.db + tasks.body 都出现（测「新增引用」去重）
  img: d('3'),       // 任务图片附件（tasks.body）
  file: d('4'),      // 任务文件附件（tasks.body）
  graph: d('5'),     // 只在 project_graphs.body 里出现
  orphanObj: d('f'), // 过期未引用孤儿（objects 单文件）
  orphanFiles: d('e'), // 过期未引用孤儿（files 目录 + 文件）
  fresh: d('d'),     // 未引用但 2h 内新建 → 受最小年龄保护
}

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-disk-gc-test-'))
  mkdirSync(join(home, '.dsh/attachments/v1'), { recursive: true })
  return home
}

/** 写一个附件对象；store=files 时用 files/<2>/<sha>/<name> 目录布局。返回受管路径。 */
function putAttachment(home, store, digest, { old = true, fileName = null } = {}) {
  const kindOfEntry = join(home, '.dsh/attachments/v1', store, digest.slice(0, 2), digest)
  mkdirSync(join(kindOfEntry, '..'), { recursive: true })
  let entry = kindOfEntry
  if (fileName) {
    mkdirSync(kindOfEntry, { recursive: true })
    const f = join(kindOfEntry, fileName)
    writeFileSync(f, Buffer.alloc(10, 0x61))
    utimesSync(f, old ? OLD : NOW, old ? OLD : NOW)
  } else {
    writeFileSync(kindOfEntry, Buffer.alloc(10, 0x61))
  }
  utimesSync(entry, old ? OLD : NOW, old ? OLD : NOW)
  return entry
}

function makeSessionsDb(home, events) {
  const db = new DatabaseSync(join(home, '.dsh/sessions.db'))
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, header TEXT NOT NULL, inherited_event_count INTEGER NOT NULL, revision INTEGER NOT NULL) STRICT`)
  db.exec(`CREATE TABLE events (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, seq INTEGER NOT NULL, event TEXT NOT NULL, PRIMARY KEY (session_id, seq)) STRICT`)
  db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run('session-1', '{}', 0, 1)
  const ins = db.prepare('INSERT INTO events (session_id, seq, event) VALUES (?,?,?)')
  events.forEach((event, i) => ins.run('session-1', i + 1, event))
  db.close()
}

function makeTaskDb(home, { tasks = [], graphs = [], tables = 'full' } = {}) {
  mkdirSync(join(home, '.dsh/task-manager'), { recursive: true })
  const db = new DatabaseSync(join(home, '.dsh/task-manager/task-manager.db'))
  db.exec('PRAGMA journal_mode=WAL')
  if (tables === 'full') {
    db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
    db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL) STRICT`)
    db.exec(`CREATE TABLE project_graphs (project TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT`)
    const insTask = db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?)')
    for (const t of tasks) insTask.run(t.id, t.project ?? '/p', t.status ?? 'done', t.updatedAt ?? 1, t.body)
    const insGraph = db.prepare('INSERT INTO project_graphs (project, body, updated_at) VALUES (?,?,?)')
    for (const g of graphs) insGraph.run(g.project ?? '/p', g.body, g.updatedAt ?? 1)
  } else if (tables === 'no_tasks') {
    // 合法 SQLite 但缺 tasks 表 → 查询失败必须 fail closed
    db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
  }
  db.close()
  return join(home, '.dsh/task-manager/task-manager.db')
}

function runGc(home, args = []) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
    timeout: 120000,
  })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

/** 标准夹具：会话引用 + 任务引用 + project_graphs 引用 + 2 个过期孤儿 + 1 个未过期新对象 */
function buildFixture() {
  const home = makeHome()
  makeSessionsDb(home, [
    JSON.stringify({ type: 'message', text: `会话里引用的附件 sha256:${DIGESTS.sess}` }),
    JSON.stringify({ type: 'message', text: `重复引用 sha256:${DIGESTS.dup}` }),
  ])
  makeTaskDb(home, {
    tasks: [
      { id: 't1', body: JSON.stringify({ id: 't1', title: '带附件的任务', attachments: [
        { kind: 'image', attachment: { attachmentId: `sha256:${DIGESTS.img}`, name: 'shot.png', mediaType: 'image/png', bytes: 10, width: 1, height: 1 } },
        { kind: 'file', attachment: { attachmentId: `sha256:${DIGESTS.file}`, name: 'clip.mp4', bytes: 10 } },
      ] }) },
      { id: 't2', body: JSON.stringify({ id: 't2', report: { text: `汇报里也提到 sha256:${DIGESTS.dup}` } }) },
    ],
    graphs: [{ project: 'p', body: JSON.stringify({ goals: [{ id: 'g', text: `引用 sha256:${DIGESTS.graph}` }] }) }],
  })
  const files = {
    sess: putAttachment(home, 'objects', DIGESTS.sess),
    img: putAttachment(home, 'objects', DIGESTS.img),
    file: putAttachment(home, 'file-objects', DIGESTS.file),
    fileLeaf: putAttachment(home, 'files', DIGESTS.file, { fileName: 'clip.mp4' }),
    graph: putAttachment(home, 'request-images', DIGESTS.graph),
    orphanObj: putAttachment(home, 'objects', DIGESTS.orphanObj),
    orphanFiles: putAttachment(home, 'files', DIGESTS.orphanFiles, { fileName: 'old.bin' }),
    fresh: putAttachment(home, 'objects', DIGESTS.fresh, { old: false }),
  }
  return { home, files, dbPath: join(home, '.dsh/task-manager/task-manager.db') }
}

test('dry-run：任务台 tasks/project_graphs 引用被计入引用集合，过期孤儿只报不删', () => {
  const { home, files, dbPath } = buildFixture()
  try {
    const r = runGc(home)
    assert.equal(r.status, 0, r.stderr)
    assert.doesNotMatch(r.stdout, /error:/)
    assert.match(r.stdout, new RegExp(`scan .*\.dsh/sessions\.db: events=2 累计引用摘要=2 `))
    assert.match(r.stdout, new RegExp(`scan ${dbPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: tasks=2 project_graphs=1 摘要命中=4 新增引用=3 累计引用摘要=5 `))
    assert.match(r.stdout, /attachments 孤儿: 2 个 \/ \d+MB \(dry-run 未删\)/)
    assert.match(r.stdout, /合计可回收: \d+MB；加 --apply 执行删除/)
    // dry-run 不删任何文件
    for (const p of Object.values(files)) assert.equal(existsSync(p), true, `dry-run 后不应删除 ${p}`)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('--apply：只删过期未引用孤儿，任务附件（objects/file-objects/files）与 project_graphs 引用都保留', () => {
  const { home, files } = buildFixture()
  try {
    const r = runGc(home, ['--apply'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /attachments 孤儿: 2 个 \/ \d+MB 已删除/)
    assert.match(r.stdout, /合计回收: \d+MB/)
    assert.equal(existsSync(files.orphanObj), false, 'objects 孤儿应被删')
    assert.equal(existsSync(files.orphanFiles), false, 'files 孤儿目录应被删')
    for (const key of ['sess', 'img', 'file', 'fileLeaf', 'graph', 'fresh']) {
      assert.equal(existsSync(files[key]), true, `${key} 不应被删`)
    }
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('最小年龄：新对象只在 --min-age-hours 0 时才计入孤儿', () => {
  const { home } = buildFixture()
  try {
    const r = runGc(home, ['--min-age-hours', '0'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /attachments 孤儿: 3 个 \/ \d+MB \(dry-run 未删\)/)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('缺 task-manager.db：跳过任务台扫描并继续按会话库规则回收', () => {
  const home = makeHome()
  try {
    makeSessionsDb(home, [JSON.stringify({ type: 'message', text: `sha256:${DIGESTS.sess}` })])
    const kept = putAttachment(home, 'objects', DIGESTS.sess)
    const orphan = putAttachment(home, 'objects', DIGESTS.orphanObj)
    const r = runGc(home, ['--apply'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /task-manager: 无 .*task-manager\.db，跳过/)
    assert.doesNotMatch(r.stdout, /error:/)
    assert.match(r.stdout, /attachments 孤儿: 1 个 \/ \d+MB 已删除/)
    assert.equal(existsSync(kept), true)
    assert.equal(existsSync(orphan), false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('task-manager.db 缺 tasks 表：查询失败 → 4 次重试后 fail closed，跳过所有附件回收', () => {
  const home = makeHome()
  try {
    makeSessionsDb(home, [JSON.stringify({ type: 'message', text: `sha256:${DIGESTS.sess}` })])
    makeTaskDb(home, { tables: 'no_tasks' })
    const kept = putAttachment(home, 'objects', DIGESTS.sess)
    const orphan = putAttachment(home, 'objects', DIGESTS.orphanObj)
    const r = runGc(home, ['--apply'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /error: 读不出 .*task-manager\.db .*no such table: tasks.*跳过所有附件回收（fail closed）/)
    assert.match(r.stdout, /attachments: 跳过（会话库或任务台库不可读，无法判断孤儿）/)
    assert.doesNotMatch(r.stdout, /attachments 孤儿:/)
    assert.equal(existsSync(kept), true)
    assert.equal(existsSync(orphan), true, 'fail closed 时一个附件都不能删')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('task-manager.db 不是 SQLite 文件：打开/查询失败 → fail closed，孤儿保留', () => {
  const home = makeHome()
  try {
    makeSessionsDb(home, [JSON.stringify({ type: 'message', text: `sha256:${DIGESTS.sess}` })])
    mkdirSync(join(home, '.dsh/task-manager'), { recursive: true })
    writeFileSync(join(home, '.dsh/task-manager/task-manager.db'), Buffer.from('this is not a sqlite database file, just garbage bytes'.repeat(4)))
    const orphan = putAttachment(home, 'objects', DIGESTS.orphanObj)
    const r = runGc(home, ['--apply'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /error: 读不出 .*task-manager\.db .*跳过所有附件回收（fail closed）/)
    assert.match(r.stdout, /attachments: 跳过（会话库或任务台库不可读，无法判断孤儿）/)
    assert.doesNotMatch(r.stdout, /attachments 孤儿:/)
    assert.equal(existsSync(orphan), true)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('sessions.db 损坏时仍然 fail closed（连带不跑任务台扫描）', () => {
  const home = makeHome()
  try {
    writeFileSync(join(home, '.dsh/sessions.db'), Buffer.from('broken sessions db'.repeat(20)))
    makeTaskDb(home, { tasks: [{ id: 't1', body: `sha256:${DIGESTS.img}` }] })
    const orphan = putAttachment(home, 'objects', DIGESTS.orphanObj)
    const r = runGc(home)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /error: 读不出 .*sessions\.db .*跳过所有附件回收（fail closed）/)
    assert.match(r.stdout, /attachments: 跳过（会话库或任务台库不可读，无法判断孤儿）/)
    assert.doesNotMatch(r.stdout, /attachments 孤儿:/)
    assert.equal(existsSync(orphan), true)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('任务行只在 WAL 里（未 checkpoint）时，只读打开仍能读到并保护任务附件', () => {
  const home = makeHome()
  let writer
  try {
    mkdirSync(join(home, '.dsh/task-manager'), { recursive: true })
    writer = new DatabaseSync(join(home, '.dsh/task-manager/task-manager.db'))
    writer.exec('PRAGMA journal_mode=WAL')
    writer.exec('PRAGMA wal_autocheckpoint=0')
    writer.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL) STRICT`)
    writer.exec(`CREATE TABLE project_graphs (project TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT`)
    writer.prepare('INSERT INTO tasks VALUES (?,?,?,?,?)').run('t1', '/p', 'done', 1, `{"attachments":[{"attachmentId":"sha256:${DIGESTS.img}"}]}`)
    // 连接保持打开：行只在 -wal 里，主库未 checkpoint
    assert.equal(existsSync(join(home, '.dsh/task-manager/task-manager.db-wal')), true, '期望有 -wal 文件')
    const img = putAttachment(home, 'objects', DIGESTS.img)
    const orphan = putAttachment(home, 'objects', DIGESTS.orphanObj)
    const r = runGc(home, ['--apply'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /scan .*task-manager\.db: tasks=1 project_graphs=0 摘要命中=1 新增引用=1 累计引用摘要=1 /)
    assert.match(r.stdout, /attachments 孤儿: 1 个 \/ \d+MB 已删除/)
    assert.equal(existsSync(img), true, 'WAL 中的任务附件引用必须生效')
    assert.equal(existsSync(orphan), false)
  } finally {
    try { writer?.close() } catch {}
    rmSync(home, { recursive: true, force: true })
  }
})

test('task-manager 引用被删/清空后，原附件重新成为孤儿（不产生永久豁免）', () => {
  const { home, files } = buildFixture()
  try {
    const r1 = runGc(home, ['--apply'])
    assert.equal(r1.status, 0, r1.stderr)
    assert.equal(existsSync(files.orphanObj), false)
    assert.equal(existsSync(files.fileLeaf), true)
    // 清空任务与任务图（模拟任务删除），只剩会话引用
    const db = new DatabaseSync(join(home, '.dsh/task-manager/task-manager.db'))
    db.exec('DELETE FROM tasks')
    db.exec('DELETE FROM project_graphs')
    db.close()
    const r2 = runGc(home, ['--apply'])
    assert.equal(r2.status, 0, r2.stderr)
    // 任务专属的 4 个对象（img/file/fileLeaf/graph）此时都应被回收；会话引用的 sess 保留；dup 因 sessions 仍引用也保留
    assert.equal(existsSync(files.img), false)
    assert.equal(existsSync(files.file), false)
    assert.equal(existsSync(files.fileLeaf), false)
    assert.equal(existsSync(files.graph), false)
    assert.equal(existsSync(files.sess), true)
  } finally { rmSync(home, { recursive: true, force: true }) }
})
