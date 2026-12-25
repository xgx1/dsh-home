#!/usr/bin/env node
// 存量 ~/projects/my-skills/_auto/ 55 技能一键去重归位脚本（默认 --dry-run；仅显式 --apply 才执行变更）
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'

const HOME = os.homedir()
const DEFAULT_PLAN = path.join(HOME, '.dsh', 'tmp', 'auto-skills-dedup-plan.json')

export function parseArgs(argv) {
  const flags = { dryRun: true, apply: false, plan: DEFAULT_PLAN, reposRoot: null, skillsDir: null, backupDir: null, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') { flags.dryRun = true; flags.apply = false }
    else if (a === '--apply') { flags.apply = true; flags.dryRun = false }
    else if (a === '--json') { flags.json = true }
    else if (a === '--plan' && argv[i + 1]) flags.plan = argv[++i]
    else if (a.startsWith('--plan=')) flags.plan = a.slice(7)
    else if (a === '--repos-root' && argv[i + 1]) flags.reposRoot = argv[++i]
    else if (a.startsWith('--repos-root=')) flags.reposRoot = a.slice(13)
    else if (a === '--skills-dir' && argv[i + 1]) flags.skillsDir = argv[++i]
    else if (a.startsWith('--skills-dir=')) flags.skillsDir = a.slice(13)
    else if (a === '--backup-dir' && argv[i + 1]) flags.backupDir = argv[++i]
    else if (a.startsWith('--backup-dir=')) flags.backupDir = a.slice(13)
    else if (a === '--help' || a === '-h') flags.help = true
  }
  return flags
}

function exists(p) { try { fs.lstatSync(p); return true } catch { return false } }
function readLinkSafe(p) { try { return fs.lstatSync(p).isSymbolicLink() ? fs.readlinkSync(p) : null } catch { return null } }

export function runMigration(flags = {}) {
  const planPath = path.resolve(flags.plan || DEFAULT_PLAN)
  if (!exists(planPath)) return { ok: false, error: 'plan file not found: ' + planPath }
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'))
  const sourceDir = plan.sourceDir
  const reposRoot = flags.reposRoot || plan.authoritativeReposRoot
  const runtimeSkillsDir = flags.skillsDir || plan.runtimeSkillsDir
  const dryRun = !flags.apply
  const dateTag = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const backupDir = flags.backupDir || path.join(HOME, '.local', 'state', 'dsh-skill-evolution', 'backups', '_auto-pre-migrate-' + dateTag)

  const items = Array.isArray(plan.items) ? plan.items : []
  const missingSources = []
  const targetCollisions = []
  const promoteOps = []
  const deleteOps = []
  const groupAdditions = {}

  for (const it of items) {
    const src = it.sourcePath || path.join(sourceDir, it.name)
    const srcExists = exists(path.join(src, 'SKILL.md'))
    if (!srcExists) missingSources.push(it.name)
    const linkPath = path.join(runtimeSkillsDir, it.name)
    const linkTarget = readLinkSafe(linkPath)
    if (it.action === 'promote') {
      const destDir = path.join(reposRoot, it.targetRepo, it.name)
      const destExists = exists(destDir)
      if (destExists) targetCollisions.push({ name: it.name, destDir })
      promoteOps.push({ name: it.name, src, destDir, targetRepo: it.targetRepo, targetGroup: it.targetGroup, linkPath, currentLinkTarget: linkTarget, srcExists, destExists })
      groupAdditions[it.targetGroup] = groupAdditions[it.targetGroup] || []
      groupAdditions[it.targetGroup].push(it.name)
    } else if (it.action === 'delete') {
      deleteOps.push({ name: it.name, src, linkPath, currentLinkTarget: linkTarget, category: it.category, duplicateOf: it.duplicateOf || null, srcExists })
    }
  }

  // 反向核查磁盘上是否还有未列入清单的目录
  const planNames = new Set(items.map((x) => x.name))
  let diskUnplanned = []
  try {
    diskUnplanned = fs.readdirSync(sourceDir).filter((n) => fs.statSync(path.join(sourceDir, n)).isDirectory() && !planNames.has(n))
  } catch { /* ignore */ }

  const result = {
    ok: missingSources.length === 0 && diskUnplanned.length === 0,
    mode: dryRun ? 'dry-run' : 'apply',
    planPath,
    sourceDir,
    reposRoot,
    runtimeSkillsDir,
    backupDir: dryRun ? '(will backup on --apply: ' + backupDir + ')' : backupDir,
    counts: {
      total: items.length,
      promote: promoteOps.length,
      delete: deleteOps.length,
      missingSources: missingSources.length,
      targetCollisions: targetCollisions.length,
      diskUnplanned: diskUnplanned.length,
    },
    missingSources,
    targetCollisions,
    diskUnplanned,
    groupAdditions,
    applied: { backedUp: false, promoted: 0, deleted: 0, symlinksRemoved: 0, symlinksUpdated: 0, autoDirRemoved: false },
  }

  if (dryRun || !result.ok) return result

  // ── 真正执行（仅 --apply）：先全量备份 _auto/ 再逐项迁移 ──
  fs.mkdirSync(path.dirname(backupDir), { recursive: true })
  fs.cpSync(sourceDir, backupDir, { recursive: true })
  result.applied.backedUp = true

  fs.mkdirSync(runtimeSkillsDir, { recursive: true })
  for (const op of promoteOps) {
    fs.mkdirSync(path.dirname(op.destDir), { recursive: true })
    if (exists(op.destDir)) fs.rmSync(op.destDir, { recursive: true, force: true })
    fs.cpSync(op.src, op.destDir, { recursive: true })
    if (readLinkSafe(op.linkPath) !== null) fs.unlinkSync(op.linkPath)
    fs.symlinkSync(op.destDir, op.linkPath, 'dir')
    fs.rmSync(op.src, { recursive: true, force: true })
    result.applied.promoted += 1
    result.applied.symlinksUpdated += 1
  }

  for (const op of deleteOps) {
    const curTarget = readLinkSafe(op.linkPath)
    if (curTarget && curTarget.includes('_auto')) {
      fs.unlinkSync(op.linkPath)
      result.applied.symlinksRemoved += 1
    }
    if (exists(op.src)) {
      fs.rmSync(op.src, { recursive: true, force: true })
      result.applied.deleted += 1
    }
  }

  // 若 _auto/ 已空则彻底移除孤岛目录
  try {
    const remain = fs.readdirSync(sourceDir)
    if (remain.length === 0) { fs.rmdirSync(sourceDir); result.applied.autoDirRemoved = true }
  } catch { /* ignore */ }

  return result
}

function main() {
  const flags = parseArgs(process.argv.slice(2))
  if (flags.help) {
    process.stdout.write('Usage: migrate-auto-skills.mjs [--dry-run | --apply] [--plan FILE] [--repos-root DIR] [--skills-dir DIR] [--json]\n')
    return
  }
  const res = runMigration(flags)
  if (flags.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n')
  } else {
    const lines = [
      '[migrate-auto-skills] mode=' + res.mode + ' ok=' + res.ok,
      '  plan:   ' + res.planPath,
      '  source: ' + res.sourceDir,
      '  repos:  ' + res.reposRoot,
      '  counts: total=' + res.counts.total + ' promote=' + res.counts.promote + ' delete=' + res.counts.delete + ' missing=' + res.counts.missingSources + ' collisions=' + res.counts.targetCollisions + ' unplanned=' + res.counts.diskUnplanned,
      '  backup: ' + res.backupDir,
      '  context-groups additions:',
      ...Object.entries(res.groupAdditions || {}).map(([g, list]) => '    - ' + g + ' (' + list.length + '): ' + list.join(', ')),
    ]
    if (res.mode === 'apply') lines.push('  applied: ' + JSON.stringify(res.applied))
    process.stdout.write(lines.join('\n') + '\n')
  }
  if (!res.ok) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
