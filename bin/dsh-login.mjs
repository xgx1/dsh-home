#!/usr/bin/env node
// 用独立登录浏览器（CDP）自动恢复额度页面的登录态：
//   sense nova  : 用户名 + KeePass 密码，登录后写 localStorage.access_token
//   opendesign  : 复用 Google 登录态，在账号选择页点配置邮箱对应的账号
// 供 auto-router 在额度抓取返回未登录时调用；只恢复浏览器登录态，不打印任何密码。
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = process.env.AUTO_ROUTER_CONFIG || join(HERE, 'auto-router.json')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const DEBUG = Boolean(process.env.DSH_LOGIN_DEBUG)
function dbg(...args) { if (DEBUG) console.error('[login-debug]', ...args) }

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--member') out.member = argv[++i]
    else if (argv[i] === '--check') out.check = true
  }
  return out
}

function readCredentialRefs(path) {
  if (!path || !existsSync(path)) return {}
  const refs = {}
  let inRefs = false
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (/^refs:\s*$/.test(line)) { inRefs = true; continue }
    if (/^\S/.test(line)) { if (inRefs) break; continue }
    if (!inRefs) continue
    const m = line.match(/^\s+([A-Za-z0-9_]+):\s*(.*)$/)
    if (!m) continue
    let v = m[2].trim()
    if (v.startsWith('"') && v.endsWith('"')) {
      try { v = JSON.parse(v) } catch {}
    } else if (v.startsWith("'") && v.endsWith("'")) {
      v = v.slice(1, -1).replace(/''/g, "'")
    }
    refs[m[1]] = v
  }
  return refs
}

function keepassField(spec, field, creds) {
  const kp = spec.keepass || {}
  const db = kp.db || join(homedir(), '.local/share/dsh-secrets.kdbx')
  const entry = kp.entry || (kp.entryRef ? creds[kp.entryRef] : '')
  const master = creds.KEEPASS_MASTER_PASSWORD
  if (!entry) throw new Error('login.keepass.entry 未配置')
  if (!master) throw new Error('credentials 里缺少 KEEPASS_MASTER_PASSWORD')
  try {
    const out = execFileSync('keepassxc-cli', ['show', '-q', '-a', field, db, entry], {
      input: master + '\n', encoding: 'utf8', timeout: 20000, stdio: ['pipe', 'pipe', 'pipe'],
    })
    return out.replace(/\r?\n$/, '')
  } catch (err) {
    throw new Error('读取 KeePass 条目失败（' + entry + '）')
  }
}

async function connect(port) {
  let res
  try { res = await fetch('http://127.0.0.1:' + port + '/json/version', { signal: AbortSignal.timeout(3000) }) }
  catch { throw new Error('连不上登录浏览器端口 ' + port + '（systemctl --user status dsh-login-*）') }
  if (!res.ok) throw new Error('调试端口 ' + port + ' HTTP ' + res.status)
  const { webSocketDebuggerUrl } = await res.json()
  const ws = new WebSocket(webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('连接调试端口 ' + port + ' 超时')), 5000)
    ws.addEventListener('open', () => { clearTimeout(t); resolve() }, { once: true })
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('连接调试端口 ' + port + ' 失败')) }, { once: true })
  })
  let seq = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(ev.data) } catch { return }
    const p = pending.get(m.id); if (!p) return
    pending.delete(m.id); clearTimeout(p.timer)
    if (m.error) p.rej(new Error(m.error.message || 'CDP 调用失败'))
    else p.res(m.result)
  })
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++seq
    const timer = setTimeout(() => { pending.delete(id); rej(new Error('CDP ' + method + ' 超时')) }, 35000)
    pending.set(id, { res, rej, timer })
    ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }))
  })
  const close = () => { try { ws.close() } catch {} }
  return { send, close }
}

async function attach(cdp, targetId, width = 1280, height = 1000) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  await cdp.send('Page.enable', {}, sessionId)
  await cdp.send('Runtime.enable', {}, sessionId)
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId)
  return sessionId
}
const evalIn = async (cdp, sid, expression) => {
  const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid)
  if (r?.exceptionDetails) throw new Error('页面脚本错误：' + String(r.exceptionDetails.text || '').slice(0, 100))
  return r?.result?.value
}
async function clickAt(cdp, sid, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sid)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sid)
}
async function clickButtonText(cdp, sid, text) {
  const pos = await evalIn(cdp, sid, `(() => {
    const el = [...document.querySelectorAll('button,a,[role=button],[role=link]')].find(e => (e.innerText || '').trim() === ${JSON.stringify(text)} && (e.offsetWidth || e.offsetHeight));
    if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`)
  if (!pos) return false
  await clickAt(cdp, sid, pos.x, pos.y)
  return true
}
async function pageState(cdp, sid) {
  return evalIn(cdp, sid, `({ url: location.href, title: document.title, text: (document.body && document.body.innerText || '').slice(0, 1200) })`)
}

async function readSenseNovaForm(cdp, sid) {
  return evalIn(cdp, sid, `(() => {
    const visible = (el) => Boolean(el.offsetWidth || el.offsetHeight);
    const describe = (i) => { const r = i.getBoundingClientRect(); return { type: i.type, name: i.name || '', placeholder: i.placeholder || '', x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
    const inputs = [...document.querySelectorAll('input')].filter(i => visible(i) && i.type !== 'hidden');
    const pw = inputs.find(i => i.type === 'password');
    const candidates = inputs.filter(i => i.type !== 'password' && i.type !== 'checkbox' && i.type !== 'radio');
    const user = candidates.find(i => /user|account|email/i.test(i.name + ' ' + i.id))
      || candidates.find(i => /用户名|邮箱|账号/.test(i.placeholder))
      || candidates[0];
    return { user: user ? describe(user) : null, pw: pw ? describe(pw) : null };
  })()`)
}

async function loginSenseNova(spec, port, creds) {
  const entry = spec.keepass?.entry || (spec.keepass?.entryRef ? creds[spec.keepass.entryRef] : '')
  if (!entry) throw new Error('未配置 SenseNova KeePass 条目')
  const user = spec.user || (spec.userRef ? creds[spec.userRef] : '') || keepassField(spec, 'UserName', creds)
  const password = keepassField(spec, 'Password', creds)
  if (!user || !password) throw new Error('KeePass 里的用户名或密码为空')
  const cdp = await connect(port)
  let targetId = null
  try {
    const created = await cdp.send('Target.createTarget', { url: 'about:blank', background: true })
    targetId = created.targetId
    const sid = await attach(cdp, targetId, 1280, 1000)

    // 1) 先清掉过期的 access_token：带着它访问 /login 会被 SPA 直接送去 /docs（看不到登录表单）。
    await cdp.send('Page.navigate', { url: 'https://platform.sensenova.cn/robots.txt' }, sid)
    for (let i = 0; i < 20; i++) {
      await sleep(150)
      try { if (await evalIn(cdp, sid, 'location.origin') === 'https://platform.sensenova.cn') break } catch {}
    }
    await evalIn(cdp, sid, "localStorage.removeItem('access_token')")

    // 2) 开登录页。网络抖动/错误页会让页面十几秒都渲染不出表单，重开一次并给足等待。
    let st = null
    let loaded = false
    for (let attempt = 0; attempt < 2 && !loaded; attempt++) {
      if (attempt) await sleep(1200)
      await cdp.send('Page.navigate', { url: 'https://platform.sensenova.cn/login' }, sid)
      for (let i = 0; i < 20; i++) {
        await sleep(700)
        try { st = await pageState(cdp, sid) } catch { continue }
        if (st.url.includes('/console') || st.text.includes('账号密码登录') || st.text.includes('请输入密码')) { loaded = true; break }
        dbg('login page wait', attempt, i, st.url, JSON.stringify(st.text.slice(0, 60)))
        if (/无法访问此网站|不能访问此网站|ERR_[A-Z_]+|This site can.t be reached/.test(st.text + ' ' + st.title) && i >= 3) break
      }
    }
    if (!st) throw new Error('SenseNova 登录页没有响应')
    if (!loaded) throw new Error('SenseNova 登录页没有载入（url=' + String(st.url || '').slice(0, 100) + '，页面文字=' + JSON.stringify(String(st.text || '').slice(0, 80)) + '）')

    if (!st.url.includes('/console')) {
      // 2) 登录页默认停在「手机号登录 / 注册」标签，要先点「账号密码登录」切到用户名+密码表单。
      //    刚加载完时 React 事件可能还没挂上，点击会被丢掉：点完等密码框真的出现，没有就再点。
      let form = null
      for (let attempt = 0; attempt < 4; attempt++) {
        form = await readSenseNovaForm(cdp, sid)
        if (form?.user && form?.pw) break
        if (attempt === 3) break
        if (!(await clickButtonText(cdp, sid, '账号密码登录'))) { dbg('login tab not found', attempt); await sleep(700); continue }
        for (let i = 0; i < 8; i++) {
          await sleep(350)
          form = await readSenseNovaForm(cdp, sid)
          if (form?.user && form?.pw) break
        }
        if (form?.user && form?.pw) break
      }
      if (!form?.user || !form?.pw) throw new Error('SenseNova 登录表单没有找到用户名/密码输入框（已尝试切换「账号密码登录」）')
      await clickAt(cdp, sid, form.user.x, form.user.y)
      await cdp.send('Input.insertText', { text: user }, sid)
      await clickAt(cdp, sid, form.pw.x, form.pw.y)
      await cdp.send('Input.insertText', { text: password }, sid)
      await sleep(300)
      if (!(await clickButtonText(cdp, sid, '登录'))) throw new Error('SenseNova 登录按钮没找到')
    }
    let check = null
    for (let i = 0; i < 40; i++) {
      await sleep(700)
      check = await evalIn(cdp, sid, `(async () => {
        const t = localStorage.getItem('access_token');
        if (!t) return { ok: false, hasToken: false, url: location.href, text: (document.body.innerText || '').slice(0, 160) };
        const r = await fetch('/lite/console/v1/tokenplan/pool-usage', { headers: { authorization: 'Bearer ' + t, accept: 'application/json' } });
        return { ok: r.ok, status: r.status, hasToken: true, url: location.href };
      })()`)
      if (check?.ok) break
    }
    if (!check?.ok) {
      const hint = check?.hasToken ? '已拿到 token 但接口状态 ' + check.status : (String(check?.text || '').includes('验证') ? '登录出现人机验证' : '未拿到登录态')
      throw new Error('SenseNova 登录失败：' + hint)
    }
    return { ok: true, kind: 'sensenova-password', port, account: user }
  } finally {
    if (targetId) { try { await cdp.send('Target.closeTarget', { targetId }) } catch {} }
    cdp.close()
  }
}

function isGoogleCookie(c) {
  const d = String(c.domain || '').replace(/^\./, '').toLowerCase()
  return d === 'google.com' || d.endsWith('.google.com') || d.endsWith('google.com.hk') || d.endsWith('.google.com.hk') || d.endsWith('.googleusercontent.com')
}
async function copyGoogleCookies(srcPort, dstPort) {
  const src = await connect(srcPort)
  let cookies = []
  try { cookies = (await src.send('Storage.getCookies', {})).cookies ?? [] }
  finally { src.close() }
  const picked = cookies.filter(isGoogleCookie)
  if (!picked.length) throw new Error('源浏览器（端口 ' + srcPort + '）没有 Google 登录 Cookie')
  const dst = await connect(dstPort)
  let tempId = null
  try {
    const targets = (await dst.send('Target.getTargets')).targetInfos ?? []
    let targetId = targets.find(t => t.type === 'page')?.targetId
    if (!targetId) { const c = await dst.send('Target.createTarget', { url: 'about:blank', background: true }); targetId = c.targetId; tempId = targetId }
    const sid = await attach(dst, targetId, 800, 600)
    await dst.send('Network.enable', {}, sid)
    let written = 0
    for (const c of picked) {
      const p = { name: c.name, value: c.value, domain: c.domain, path: c.path || '/', secure: Boolean(c.secure), httpOnly: Boolean(c.httpOnly) }
      if (c.sameSite) p.sameSite = c.sameSite
      if (!c.session && c.expires && c.expires > 0) p.expires = c.expires
      try { if ((await dst.send('Network.setCookie', p, sid)).success !== false) written++ } catch {}
    }
    if (!written) throw new Error('同步 Google Cookie 失败')
    return written
  } finally {
    if (tempId) { try { await dst.send('Target.closeTarget', { targetId: tempId }) } catch {} }
    dst.close()
  }
}

async function openDesignSessionEmail(cdp, sid) {
  const r = await evalIn(cdp, sid, `fetch('https://amr-api.open-design.ai/api/auth/get-session', { credentials: 'include', headers: { accept: 'application/json' } })
    .then(async r => ({ status: r.status, data: await r.json().catch(() => null) }))
    .catch(e => ({ status: 0, error: String(e) }))`)
  return { status: r?.status ?? 0, email: r?.data?.user?.email || '', raw: r }
}
async function findGoogleTarget(cdp, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const targets = (await cdp.send('Target.getTargets')).targetInfos ?? []
    const t = targets.find(x => x.type === 'page' && String(x.url || '').includes('accounts.google.com'))
    if (t) return t
    await sleep(400)
  }
  return null
}

async function loginOpenDesign(spec, port, creds, cookieSourcePort) {
  const email = String(spec.email || (spec.emailRef ? creds[spec.emailRef] : '') || '').trim()
  if (!email) throw new Error('未配置 OpenDesign 账号邮箱（账号 2 需先提供登录凭据）')
  const cdp = await connect(port)
  let openerId = null
  try {
    const created = await cdp.send('Target.createTarget', { url: 'about:blank', background: true })
    openerId = created.targetId
    const sid = await attach(cdp, openerId, 1280, 1100)
    const openLogin = async () => {
      await cdp.send('Page.navigate', { url: 'https://open-design.ai/cloud/login' }, sid)
      for (let i = 0; i < 25; i++) {
        await sleep(700)
        const s = await pageState(cdp, sid)
        if (s.text.includes('使用 Google 继续') || s.url.includes('/dashboard')) { dbg('login page', s.url, JSON.stringify(s.text.slice(0, 120))); return s }
      }
      return await pageState(cdp, sid)
    }
    await openLogin()
    let sess = await openDesignSessionEmail(cdp, sid)
    if (sess.status === 200 && sess.email === email) return { ok: true, kind: 'opendesign-google', port, account: email, already: true }
    const attempt = async () => {
      const st = await pageState(cdp, sid)
      if (!st.text.includes('使用 Google 继续')) throw new Error('OpenDesign 登录页没有 Google 登录入口')
      if (!(await clickButtonText(cdp, sid, '使用 Google 继续'))) throw new Error('点击 Google 登录按钮失败')
      const g = await findGoogleTarget(cdp, 15000)
      if (!g) throw new Error('Google 登录弹窗没有打开')
      const gsid = await attach(cdp, g.targetId, 1280, 900)
      let gst = null
      for (let i = 0; i < 25; i++) {
        await sleep(600)
        gst = await pageState(cdp, gsid)
        const seen = String(gst.text || '')
        if (seen.includes(email) || (seen.includes('使用 Google 账号登录') && /选择账号|使用其他账号|邮箱或电话号码|输入密码/.test(seen))) break
      }
      dbg('google page', gst?.url, JSON.stringify(String(gst?.text || '').slice(0, 200)))
      const body = String(gst?.text || '')
      if (!body.includes(email)) {
        const reason = /\(|输入密码|使用其他账号|登录 - Google/.test(body) && !body.includes('@') ? 'Google 会话已失效' : (body.includes('选择账号') ? '账号列表里没有 ' + email : 'Google 登录需要人工处理')
        if (g.targetId !== openerId) { try { await cdp.send('Target.closeTarget', { targetId: g.targetId }) } catch {} }
        throw new Error('OpenDesign 自动登录失败：' + reason)
      }
      const pos = await evalIn(cdp, gsid, `(() => {
        const email = ${JSON.stringify(email)};
        let el = document.querySelector('[data-email="' + email.replace(/"/g, '\\"') + '"]');
        if (!el) el = [...document.querySelectorAll('*')].find(e => e.children.length === 0 && (e.innerText || '').trim() === email);
        if (!el) return null; el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`)
      if (!pos) throw new Error('找不到 Google 账号行 ' + email)
      await clickAt(cdp, gsid, pos.x, pos.y)
      for (let i = 0; i < 30; i++) {
        await sleep(800)
        try {
          const ss = await openDesignSessionEmail(cdp, sid)
          if (i % 5 === 0) dbg('poll', i, ss.status, ss.email || JSON.stringify(ss.raw).slice(0, 160))
          if (ss.status === 200 && ss.email === email) return { ok: true, kind: 'opendesign-google', port, account: email }
        } catch (e) { dbg('poll error', String(e?.message ?? e)) }
      }
      let ss = { email: '' }
      try { ss = await openDesignSessionEmail(cdp, sid) } catch (e) { dbg('final poll error', String(e?.message ?? e)) }
      const targetsNow = (await cdp.send('Target.getTargets')).targetInfos ?? []
      dbg('targets after', targetsNow.filter(t => t.type === 'page').map(t => t.url.slice(0, 100)))
      throw new Error('OpenDesign 登录未完成（当前账号=' + (ss.email || '未登录') + '）')
    }
    try { return await attempt() }
    catch (err) {
      if (!cookieSourcePort) throw err
      const targets = (await cdp.send('Target.getTargets')).targetInfos ?? []
      for (const t of targets.filter(x => x.type === 'page' && x.targetId !== openerId && String(x.url || '').includes('accounts.google.com'))) {
        try { await cdp.send('Target.closeTarget', { targetId: t.targetId }) } catch {}
      }
      await copyGoogleCookies(cookieSourcePort, port)
      await sleep(800)
      await openLogin()
      return await attempt()
    }
  } finally {
    if (openerId) { try { await cdp.send('Target.closeTarget', { targetId: openerId }) } catch {} }
    cdp.close()
  }
}

// ── 只读登录态检查（--check）：不输入密码、不改登录态、不输出凭据 ─────────────
function cookieHeaderFor(cookies, host) {
  const nowSec = Date.now() / 1000
  const h = String(host || '').toLowerCase()
  return (cookies ?? []).filter(c => {
    if (!c || !c.name || !c.value) return false
    if (c.expires != null && Number(c.expires) > 0 && Number(c.expires) < nowSec) return false
    const d = String(c.domain || '').replace(/^\./, '').toLowerCase()
    return Boolean(d) && (h === d || h.endsWith('.' + d))
  }).map(c => c.name + '=' + c.value).join('; ')
}

function shortErr(err) {
  return String(err?.message ?? err ?? '未知错误').replace(/\s+/g, ' ').slice(0, 220)
}

async function browserCookies(cdp) {
  const r = await cdp.send('Storage.getCookies', {})
  return r?.cookies ?? []
}

async function readStorageValue(cdp, origin, probeUrl, key) {
  const targets = await cdp.send('Target.getTargets')
  const existing = (targets?.targetInfos ?? []).find(t => t.type === 'page' && String(t.url || '').startsWith(origin + '/'))
  let targetId = existing?.targetId
  let tempId = null
  try {
    if (!targetId) {
      const created = await cdp.send('Target.createTarget', { url: 'about:blank', background: true })
      targetId = created.targetId
      tempId = targetId
    }
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    if (tempId) {
      await cdp.send('Page.enable', {}, sessionId)
      await cdp.send('Page.navigate', { url: probeUrl }, sessionId)
      const deadline = Date.now() + 6000
      let reached = false
      while (Date.now() < deadline) {
        await sleep(150)
        try {
          const loc = await cdp.send('Runtime.evaluate', { expression: 'location.origin', returnByValue: true }, sessionId)
          if (loc?.result?.value === origin) { reached = true; break }
        } catch {}
      }
      if (!reached) throw new Error('读取浏览器存储失败：页面未打开 ' + origin)
    }
    const r = await cdp.send('Runtime.evaluate', { expression: 'localStorage.getItem(' + JSON.stringify(key) + ')', returnByValue: true }, sessionId)
    return typeof r?.result?.value === 'string' ? r.result.value : ''
  } finally {
    if (tempId) { try { await cdp.send('Target.closeTarget', { targetId: tempId }) } catch {} }
  }
}

async function checkSenseNova(port) {
  let cdp
  try { cdp = await connect(port) }
  catch (err) { return { ok: false, online: null, error: shortErr(err) } }
  try {
    const cookies = await browserCookies(cdp)
    let token = ''
    try { token = await readStorageValue(cdp, 'https://platform.sensenova.cn', 'https://platform.sensenova.cn/robots.txt', 'access_token') }
    catch (err) { return { ok: false, online: null, error: shortErr(err) } }
    const cookie = token ? '' : cookieHeaderFor(cookies, 'platform.sensenova.cn')
    if (!token && !cookie) return { ok: true, online: false, reason: 'no_session' }
    const headers = { accept: 'application/json', origin: 'https://platform.sensenova.cn', referer: 'https://platform.sensenova.cn/' }
    if (token) headers.authorization = 'Bearer ' + token
    else headers.cookie = cookie
    let res, text
    try {
      res = await fetch('https://platform.sensenova.cn/lite/console/v1/tokenplan/pool-usage', { headers, signal: AbortSignal.timeout(15000) })
      text = await res.text()
    } catch (err) { return { ok: false, online: null, error: '检查请求失败：' + shortErr(err) } }
    if (res.status === 401 || res.status === 403 || String(res.url || '').includes('/login')) return { ok: true, online: false, reason: 'expired' }
    if (!res.ok) return { ok: false, online: null, error: 'pool-usage HTTP ' + res.status }
    if (/<html/i.test(text)) return { ok: true, online: false, reason: 'login_page' }
    return { ok: true, online: true }
  } finally { cdp.close() }
}

async function checkOpenDesign(port, spec, creds) {
  const email = String(spec.email || (spec.emailRef ? creds[spec.emailRef] : '') || '').trim()
  if (!email) return { ok: false, online: null, error: '未配置 OpenDesign 账号邮箱' }
  let cdp
  try { cdp = await connect(port) }
  catch (err) { return { ok: false, online: null, error: shortErr(err) } }
  let cookie = ''
  try { cookie = cookieHeaderFor(await browserCookies(cdp), 'amr-api.open-design.ai') }
  catch (err) { return { ok: false, online: null, error: shortErr(err) } }
  finally { cdp.close() }
  if (!cookie) return { ok: true, online: false, reason: 'no_session' }
  let res, data = null
  try {
    res = await fetch('https://amr-api.open-design.ai/api/auth/get-session', {
      headers: { cookie, accept: 'application/json', origin: 'https://open-design.ai', referer: 'https://open-design.ai/cloud/login' },
      signal: AbortSignal.timeout(15000),
    })
    data = await res.json().catch(() => null)
  } catch (err) { return { ok: false, online: null, error: '检查请求失败：' + shortErr(err) } }
  if (res.status === 401 || res.status === 403 || String(res.url || '').includes('/login')) return { ok: true, online: false, reason: 'expired' }
  if (!res.ok) return { ok: false, online: null, error: 'get-session HTTP ' + res.status }
  const got = String(data?.user?.email || '').trim()
  if (!got) return { ok: true, online: false, reason: 'no_session' }
  if (got.toLowerCase() !== email.toLowerCase()) return { ok: true, online: false, reason: 'wrong_account' }
  return { ok: true, online: true }
}

async function checkLogin(spec, port, creds) {
  if (spec.kind === 'sensenova-password') return await checkSenseNova(port)
  if (spec.kind === 'opendesign-google') return await checkOpenDesign(port, spec, creds)
  throw new Error('不支持的 login.kind：' + String(spec.kind || ''))
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.member) throw new Error('用法：dsh-login.mjs --member <成员id> [--check]')
  const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
  const pools = config.pools || {}
  const poolList = Array.isArray(pools) ? pools : Object.values(pools)
  const members = poolList.flatMap(p => p.members || [])
  const m = members.find(x => x.id === args.member)
  if (!m) throw new Error('找不到成员 ' + args.member)
  const spec = m.login || {}
  if (!spec.kind || spec.kind === 'none') throw new Error('成员 ' + m.id + ' 未配置 login')
  const creds = readCredentialRefs(config.credentials)
  const port = m.browserPort ?? config.browserCdpPort ?? 9222
  if (args.check) {
    try {
      const r = await checkLogin(spec, port, creds)
      console.log(JSON.stringify({ ...r, member: m.id, loginKind: spec.kind, check: true }))
    } catch (err) {
      console.log(JSON.stringify({ ok: false, online: null, member: m.id, check: true, error: shortErr(err) }))
      process.exitCode = 1
    }
    return
  }
  let result
  if (spec.kind === 'sensenova-password') result = await loginSenseNova(spec, port, creds)
  else if (spec.kind === 'opendesign-google') result = await loginOpenDesign(spec, port, creds, spec.cookieSourcePort)
  else throw new Error('不支持的 login.kind：' + spec.kind)
  console.log(JSON.stringify(result))
}

main().catch(err => {
  console.log(JSON.stringify({ ok: false, error: String(err?.message ?? err).slice(0, 300) }))
  process.exitCode = 1
})
