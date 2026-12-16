import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
export function getProdToken(){
  try { return readFileSync('/home/sx/.dsh/.web-token', 'utf8').trim() } catch {}
  try {
    const log = execFileSync('journalctl', ['--user', '-u', 'dsh-web', '-n', '2000', '--no-pager'], { encoding: 'utf8' })
    const matches = [...log.matchAll(/http:\/\/127\.0\.0\.1:10001\/\?token=([A-Za-z0-9_-]+)/g)]
    if (matches.length) return matches.at(-1)[1]
  } catch {}
  return null
}
export function getLiziToken(){
  try { return readFileSync('/home/sx/projects/lizi-ai/home/.web-token', 'utf8').trim() } catch { return null }
}
