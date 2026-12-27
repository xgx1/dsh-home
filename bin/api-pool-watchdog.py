#!/usr/bin/env python3
"""api-pool-watchdog.py — 每小时巡检本机 auto-router API key 池。

对每个 router 实例（dsh 10003 / lizi 10004；2026-12-27 起由 dsh-key-pool 插件的 Rust core
子进程承载，随宿主 unit 起停、崩溃由插件自动重启）：
  - 检查宿主 unit（dsh-web / lizi-dsh）状态与 /status 可达性；不单独重启 router（重启会断
    GUI 会话），不可达时升级通知
  - 按 /status 计算每个模型、每个池的可用 key 数与异常（冷却、无凭据、余额不足、登录失败…）
  - 扫上次巡检以来的 journal：未捕获异常（TypeError/ReferenceError/…）与代理端口拒绝连接
  - 有容量时对 /v1 做一次极小 E2E（可 --no-e2e 关闭），验证链路真能出话
  - 状态/发现/历史落 ~/.dsh/api-pool/watchdog/，关键问题 notify-send 通知；重复项有冷却

命令：check（默认）| status | report [-m N]
退出码固定 0（巡检发现问题不算巡检本身失败）；内部异常才非 0。
"""
import argparse
import fcntl
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

HOME = Path.home()
ROOT = HOME / '.dsh' / 'api-pool' / 'watchdog'
STATE = ROOT / 'state.json'
HISTORY = ROOT / 'history.jsonl'
FINDINGS = ROOT / 'findings.jsonl'
LATEST = ROOT / 'latest.md'
LOCK = ROOT / 'lock'

# 2026-12-27 起 auto-router 是 dsh-key-pool 插件宿主里的 Rust core 子进程（无独立 unit）：
# unit 指宿主 unit（journal 与存活判断），restartable=False 表示只告警不自动重启。
TARGETS = [
    {'key': 'dsh', 'unit': 'dsh-web.service', 'restartable': False,
     'url': 'http://127.0.0.1:10003/status', 'base': 'http://127.0.0.1:10003'},
    {'key': 'lizi', 'unit': 'lizi-dsh.service', 'restartable': False,
     'url': 'http://127.0.0.1:10004/status', 'base': 'http://127.0.0.1:10004'},
]
# 2026-12-22：oc-useu(7898) 已并进主实例（🇺🇸 OpenCode出口 组），本机只剩 7897 一个代理口，
# 由系统单元 clash-rs.service（root 跑 TUN）托管，--user 重启不到它，所以这里没有可自动重启的用户单元。
PROXY_UNITS = {}
CRASH_RE = re.compile(r'\b(TypeError|ReferenceError|SyntaxError|RangeError|EADDRINUSE|'
                      r'UnhandledPromiseRejection|ERR_UNHANDLED_REJECTION|uncaughtException|'
                      r'FATAL ERROR|AssertionError)\b')
REFUSED_RE = re.compile(r'ECONNREFUSED\s+([0-9.]+):(\d+)')
SEV_ORDER = {'info': 0, 'warning': 1, 'high': 2, 'critical': 3}


# ---------- 基础工具 ----------

def now_ts():
    return time.time()


def parse_iso(s):
    if not s:
        return None
    try:
        return datetime.fromisoformat(str(s).replace('Z', '+00:00')).timestamp()
    except Exception:
        return None


def run(cmd, timeout=15):
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return p.returncode, (p.stdout or '') + (p.stderr or '')
    except subprocess.TimeoutExpired:
        return 124, 'timeout after %ss' % timeout
    except Exception as e:
        return 127, '%s: %s' % (type(e).__name__, e)


def load_state():
    try:
        with open(STATE) as f:
            return json.load(f)
    except Exception:
        return {}


def save_state(state):
    ROOT.mkdir(parents=True, exist_ok=True)
    tmp = str(STATE) + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(state, f, ensure_ascii=False, indent=1)
    os.replace(tmp, STATE)


def append_jsonl(path, items):
    if not items:
        return
    ROOT.mkdir(parents=True, exist_ok=True)
    with open(path, 'a') as f:
        for it in items:
            f.write(json.dumps(it, ensure_ascii=False) + '\n')


def add_finding(findings, target, rule, sev, detail, hint=''):
    findings.append({'target': target, 'rule': rule, 'key': rule, 'sev': sev,
                     'detail': detail[:500], 'hint': hint[:300]})


def dedupe_findings(findings):
    """同 key 只留最严重的一条，细节合并。"""
    best = {}
    for f in findings:
        cur = best.get(f['key'])
        if cur is None or SEV_ORDER.get(f['sev'], 0) > SEV_ORDER.get(cur['sev'], 0):
            if cur is not None and cur['detail'] not in f['detail']:
                f = dict(f)
                f['detail'] = (f['detail'] + ' | ' + cur['detail'])[:500]
            best[f['key']] = f
        elif f['detail'] not in cur['detail']:
            cur['detail'] = (cur['detail'] + ' | ' + f['detail'])[:500]
    return list(best.values())


# ---------- systemd / HTTP ----------

def unit_props(unit):
    rc, out = run(['systemctl', '--user', 'show', unit,
                   '--property=ActiveState,SubState,MainPID,NRestarts,LoadState'])
    props = {'_rc': rc}
    for line in out.splitlines():
        if '=' in line:
            k, v = line.split('=', 1)
            props[k] = v.strip()
    return props


def fetch_status(url, attempts=2, timeout=6):
    err = ''
    for i in range(attempts):
        try:
            with urllib.request.urlopen(url, timeout=timeout) as r:
                data = json.loads(r.read().decode('utf-8', 'replace'))
                return data, '', r.status
        except Exception as e:
            err = '%s: %s' % (type(e).__name__, str(e)[:160])
            if i + 1 < attempts:
                time.sleep(1.5)
    return None, err, None


def tcp_open(port, host='127.0.0.1', timeout=1.5):
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except Exception:
        return False


# ---------- 修复 ----------

def attempt_restart(unit, reason, state, now, allow):
    """按预算重启 unit。返回 (ok, detail)。"""
    if not allow:
        return False, '本次以 --no-restart 运行，不自动重启'
    repairs = state.setdefault('repairs', {})
    hist = [r for r in repairs.get(unit, []) if now - r.get('at', 0) < 6 * 3600]
    repairs[unit] = hist
    if len(hist) >= 2:
        return False, '6 小时内已自动重启 %d 次，达上限，跳过（需人工排查）' % len(hist)
    if hist and now - hist[-1].get('at', 0) < 300:
        return False, '距上次自动重启不足 5 分钟，跳过'
    rc, out = run(['systemctl', '--user', 'restart', unit], timeout=25)
    rec = {'at': now, 'reason': reason, 'rc': rc, 'healed': False}
    hist.append(rec)
    if rc != 0:
        return False, 'restart 命令失败 rc=%s: %s' % (rc, out.strip()[-200:])
    return True, '已执行 systemctl --user restart %s' % unit


def wait_healthy(url, deadline_sec=30):
    end = time.time() + deadline_sec
    while time.time() < end:
        data, err, http = fetch_status(url, attempts=1, timeout=5)
        if data is not None and http == 200:
            return data, '', http
        time.sleep(1.5)
    return None, '重启后 %ss 内 /status 仍未恢复' % deadline_sec, None


# ---------- 状态分析 ----------

def usable_members(pool):
    if pool.get('usageOnly'):
        return []
    return [m for m in pool.get('members', []) if not m.get('usageOnly')]


def member_avail(m):
    if int(m.get('cooldownMs') or 0) > 0:
        return False
    return bool(m.get('keyLoaded')) or bool(m.get('noAuth'))


def short_err(s, n=140):
    s = re.sub(r'\s+', ' ', str(s or '')).strip()
    return s[:n]


def class_error(err):
    e = str(err or '').lower()
    if 'insufficient_balance' in e or 'insufficient balance' in e or '"code":402' in e or e.startswith('402'):
        return '余额不足（需充值或换号）'
    if '401' in e or 'unauthorized' in e or 'invalid_api_key' in e or 'invalid api key' in e:
        return '凭据失效（需重新登录/换 key）'
    if '429' in e or 'quota' in e or 'rate limit' in e or 'too many' in e:
        return '限流/配额不足'
    if 'econnrefused' in e or 'econnreset' in e or 'timeout' in e or 'fetch failed' in e:
        return '网络/代理异常'
    return '上游报错'


def analyze_status(t, data, findings):
    """返回摘要 dict（供 history/latest 用）。"""
    key = t['key']
    res = {'models': {}, 'pools': {}, 'at_age': None, 'probe_age': None,
           'usage_age': None}
    at_ts = parse_iso(data.get('at'))
    if at_ts is not None:
        res['at_age'] = round(now_ts() - at_ts, 1)
        if res['at_age'] > 900:
            add_finding(findings, key, 'status-stale:%s' % key, 'high',
                        '/status 快照时间 %ss 前（>15 分钟），路由器事件循环或快照缓存可能卡住' % int(res['at_age']),
                        '检查 %s 的 CPU/内存与 journal' % t['unit'])

    pools = {p.get('id'): p for p in data.get('pools', [])}
    pool_avail = {}
    for pid, pool in pools.items():
        members = usable_members(pool)
        if not members:
            continue
        avail = [m for m in members if member_avail(m)]
        missing = [m for m in members if not m.get('keyLoaded') and not m.get('noAuth')]
        pool_avail[pid] = len(avail)
        res['pools'][pid] = {'total': len(members), 'available': len(avail),
                             'min_cooldown_sec': round(min([int(m.get('cooldownMs') or 0) for m in members]) / 1000),
                             'last_errors': [short_err(m.get('lastError'), 60) for m in members if m.get('lastError')][:2]}
        if len(missing) == len(members):
            add_finding(findings, key, 'pool-no-credentials:%s:%s' % (key, pid), 'critical',
                        '池 %s：%d/%d 个成员没有加载到凭据（keyLoaded=false）' % (pid, len(missing), len(members)),
                        '补 key / 重新登录后重启 %s' % t['unit'])
        if not avail:
            errs = [class_error(m.get('lastError')) for m in members if m.get('lastError')]
            detail = '池 %s：%d/%d 个 key 全部冷却中，最近错误：%s' % (
                pid, len(members), len(members),
                '; '.join(sorted(set(errs))[:3]) or '无')
            add_finding(findings, key, 'pool-exhausted:%s:%s' % (key, pid), 'high', detail,
                        '看 /status 的 cooldownMs；持续如此需换号/扩容')
        # 全员从未成功 / 最后失败归类
        if all(m.get('lastError') for m in members) and all(not m.get('lastOkAt') for m in members):
            err = next((m.get('lastError') for m in members if m.get('lastError')), '')
            cls = class_error(err)
            if '余额不足' in cls:
                add_finding(findings, key, 'pool-no-balance:%s:%s' % (key, pid), 'high',
                            '池 %s：所有成员都没有成功记录，错误为 %s；示例：%s' % (pid, cls, short_err(err, 120)),
                            '充值或更换账号（odgo 等订阅池）')
            elif '凭据失效' in cls:
                add_finding(findings, key, 'pool-auth-failed:%s:%s' % (key, pid), 'high',
                            '池 %s：所有成员都没有成功记录，错误为 %s；示例：%s' % (pid, cls, short_err(err, 120)),
                            '检查凭据 / 重新登录')
            elif len(avail) < len(members) or not avail:
                add_finding(findings, key, 'pool-all-failing:%s:%s' % (key, pid), 'warning',
                            '池 %s：所有成员均无成功记录，错误为 %s；示例：%s' % (pid, cls, short_err(err, 120)))
        for m in members:
            mid = m.get('id', '?')
            if m.get('loginEnabled') and (m.get('loginError') or (m.get('loginState') not in ('online', 'not_applicable', None, ''))):
                add_finding(findings, key, 'login-error:%s:%s' % (key, mid), 'high',
                            '%s 登录态异常：loginState=%s loginError=%s' % (mid, m.get('loginState'), short_err(m.get('loginError'), 120)),
                            '看 journal 或重新登录')
            if int(m.get('served') or 0) == 0 and not m.get('lastOkAt') and (m.get('lastError') or int(m.get('errorTotal') or 0) > 0):
                add_finding(findings, key, 'member-never-ok:%s:%s' % (key, mid), 'warning',
                            '%s 从未成功过：%s' % (mid, short_err(m.get('lastError'), 120)))

    # 探测新鲜度：只报告「曾经探过但现在停了」的情况
    probe_ts = [parse_iso(m.get('lastProbeAt')) for p in pools.values() for m in usable_members(p)]
    probe_ts = [x for x in probe_ts if x]
    if probe_ts:
        res['probe_age'] = round(now_ts() - max(probe_ts), 1)
        if res['probe_age'] > 3 * 3600:
            add_finding(findings, key, 'probe-stalled:%s' % key, 'warning',
                        '最后一次成员探活是 %s 前（>3h），探活定时器可能停了' % int(res['probe_age'] / 60) + ' 分钟前')

    us = data.get('usageSummary') if isinstance(data.get('usageSummary'), dict) else None
    if us is not None:
        uat = parse_iso(us.get('at'))
        if uat is not None:
            res['usage_age'] = round(now_ts() - uat, 1)
            if res['usage_age'] > 1800:
                add_finding(findings, key, 'usage-stalled:%s' % key, 'warning',
                            '用量统计停在 %ss 前（>30 分钟）' % int(res['usage_age']))
    ui = int(data.get('usageInMs') or 0)
    if ui > 30 * 60 * 1000:
        add_finding(findings, key, 'usage-poll-overdue:%s' % key, 'warning',
                    'usageInMs=%s，超过 30 分钟未轮询用量' % ui)

    nl = parse_iso(data.get('nextLoginCheckAt'))
    if nl is not None and now_ts() - nl > 3600:
        add_finding(findings, key, 'login-check-overdue:%s' % key, 'warning',
                    'nextLoginCheckAt 已过期 %s 分钟' % int((now_ts() - nl) / 60))

    for model in data.get('models', []):
        mid = model.get('id', '?')
        ps = model.get('pools') or []
        total_av = sum(pool_avail.get(p, 0) for p in ps)
        total_m = sum(res['pools'].get(p, {}).get('total', 0) for p in ps)
        res['models'][mid] = {'available': total_av, 'total': total_m}
        if total_av == 0:
            detail = '模型 %s 无可用 key（候选池：%s）' % (
                mid, ', '.join('%s %d/%d' % (p, pool_avail.get(p, 0), res['pools'].get(p, {}).get('total', 0)) for p in ps))
            add_finding(findings, key, 'model-no-capacity:%s:%s' % (key, mid), 'critical', detail,
                        '看各池错误；必要时充值/换号')
    return res


# ---------- journal ----------

def scan_journal(t, state, now, findings, allow_restart):
    unit = t['unit']
    key = t['key']
    cursors = state.setdefault('journal_cursor', {})
    prev = cursors.get(unit)
    since = (prev - 60) if prev else (now - 3600)
    since = max(since, now - 24 * 3600)
    rc, out = run(['journalctl', '--user', '-u', unit, '--since', '@%d' % int(since),
                   '--no-pager', '-o', 'cat'], timeout=30)
    res = {'lines': 0, 'crash': 0, 'all_busy': 0, 'exhausted': 0,
           'econnrefused': 0, 'econnreset': 0, 'timeout': 0, 'refused_ports': []}
    if rc != 0:
        res['error'] = short_err(out, 160)
        return res
    lines = out.splitlines()
    res['lines'] = len(lines)
    crashes = []
    refused = set()
    plugin_managed = not t.get('restartable', True)
    for line in lines:
        # 宿主 unit 的 journal 也含 DSH 其他日志：只统计 router 自己的行
        if plugin_managed and 'auto-router' not in line and 'key-pool-core' not in line:
            continue
        low = line.lower()
        if 'all-busy' in low:
            res['all_busy'] += 1
        if 'exhausted' in low:
            res['exhausted'] += 1
        if 'econnrefused' in low:
            res['econnrefused'] += 1
        if 'econnreset' in low:
            res['econnreset'] += 1
        if 'timeout' in low or 'timed out' in low:
            res['timeout'] += 1
        if CRASH_RE.search(line) and not line.lstrip().startswith('at '):
            crashes.append(line.strip())
        for m in REFUSED_RE.finditer(line):
            refused.add((m.group(1), m.group(2)))
    res['crash'] = len(crashes)
    res['refused_ports'] = sorted({p for _, p in refused})
    for line in crashes[:3]:
        sig = hashlib.sha1(re.sub(r'\d+', '#', line)[:200].encode()).hexdigest()[:10]
        add_finding(findings, key, 'journal-bug:%s:%s' % (unit, sig), 'critical',
                    '%s 日志出现未捕获异常：%s' % (unit, short_err(line, 220)),
                    ('这是 router 代码 bug，需修复（journalctl --user -u %s | grep -E "auto-router|key-pool-core"）' % unit)
                    if plugin_managed else '这是 router 代码 bug，需修复（journalctl --user -u %s）' % unit)
    for host, port in sorted(refused):
        if tcp_open(port, host):
            continue
        detail = 'journal 里出现 ECONNREFUSED %s:%s，且该端口当前不在监听' % (host, port)
        if port in PROXY_UNITS:
            u = PROXY_UNITS[port]
            ok, info = attempt_restart(u, 'proxy %s refused' % port, state, now, allow_restart)
            healed = False
            if ok:
                for _ in range(12):
                    time.sleep(1)
                    if tcp_open(port):
                        healed = True
                        break
            if healed:
                add_finding(findings, key, 'proxy-down:%s' % port, 'info',
                            '%s，已自动重启 %s 并恢复监听' % (detail, u))
            else:
                add_finding(findings, key, 'proxy-down:%s' % port, 'critical',
                            '%s；自动重启未恢复：%s' % (detail, info),
                            'systemctl --user status %s；手动 restart 并看 journal' % u)
        else:
            add_finding(findings, key, 'proxy-down:%s' % port, 'high', detail,
                        '这是 Clash Verge 等 GUI 代理端口，需用户确认后恢复')
    cursors[unit] = now
    return res


# ---------- E2E ----------

def e2e_probe(t, res, findings):
    if not res.get('models'):
        return None
    choice = None
    for pref in ('auto', 'auto-bg'):
        if res['models'].get(pref, {}).get('available', 0) > 0:
            choice = pref
            break
    if choice is None:
        return {'skipped': '所有模型都无可用 key'}
    payload = {'model': choice,
               'messages': [{'role': 'user', 'content': 'Reply with the single word OK.'}],
               'max_tokens': 16, 'stream': False}
    req = urllib.request.Request(t['base'] + '/v1/chat/completions',
                                 data=json.dumps(payload).encode(),
                                 headers={'Content-Type': 'application/json',
                                          'Authorization': 'Bearer watchdog-local'})
    t0 = time.time()
    try:
        # router 自己在池满时最多排队 waitMs（当前 240s），再等上游出 16 token；客户端超时要比它宽
        with urllib.request.urlopen(req, timeout=300) as r:
            body = r.read().decode('utf-8', 'replace')
            status = r.status
        dt = round(time.time() - t0, 2)
        try:
            d = json.loads(body)
        except Exception:
            d = None
        ok = status == 200 and isinstance(d, dict) and bool(d.get('choices'))
        out = {'model': choice, 'http': status, 'dt': dt, 'ok': ok}
        if ok and dt > 30:
            add_finding(findings, t['key'], 'e2e-slow:%s' % t['key'], 'warning',
                        '模型 %s 可用，但 /v1 E2E 用了 %.1fs 才有结果（>30s），链路在拖慢' % (choice, dt),
                        '看 journal 的 slow/switch 行，判断是某池拖的还是网络')
        if not ok:
            add_finding(findings, t['key'], 'e2e-failed:%s' % t['key'], 'high',
                        '模型 %s 有可用 key 但 /v1 E2E 失败：HTTP %s %s' % (choice, status, short_err(body, 140)),
                        '检查 router 转发链路')
        return out
    except urllib.error.HTTPError as e:
        dt = round(time.time() - t0, 2)
        try:
            ebody = e.read().decode('utf-8', 'replace')
        except Exception:
            ebody = ''
        if e.code == 429:
            # router 自己在限流/全忙（并发槽满或所有池都冷却）——是容量问题，不是 E2E 链路坏
            add_finding(findings, t['key'], 'e2e-capacity:%s' % t['key'], 'warning',
                        '模型 %s 的 /v1 E2E 被 router 429 拒绝（%.1fs）：%s' % (choice, dt, short_err(ebody or str(e), 140)),
                        '并发槽满或池全部冷却：看 /status 与 journal 的 all-busy/exhausted 行')
        else:
            add_finding(findings, t['key'], 'e2e-failed:%s' % t['key'], 'high',
                        '模型 %s 有可用 key 但 /v1 E2E 返回 HTTP %s：%s（%.1fs）' % (choice, e.code, short_err(ebody or str(e), 140), dt),
                        '检查 router 转发链路与上游响应')
        return {'model': choice, 'dt': dt, 'ok': False, 'http': e.code, 'error': short_err(ebody or str(e), 160)}
    except Exception as e:
        dt = round(time.time() - t0, 2)
        add_finding(findings, t['key'], 'e2e-timeout:%s' % t['key'], 'warning',
                    '模型 %s 的 /v1 E2E 未在 300s 内返回：%s: %s（%.1fs）' % (choice, type(e).__name__, short_err(str(e), 140), dt),
                    '看 journal 的 slow 行：免费池上游慢是常态；持续出现再查网络/代理')
        return {'model': choice, 'dt': dt, 'ok': False, 'error': '%s: %s' % (type(e).__name__, str(e)[:160])}


# ---------- 通知 / 报告 ----------

def send_notify(title, body, urgency='critical'):
    try:
        subprocess.run(['notify-send', '-a', 'api-pool-watchdog', '-u', urgency,
                        '-t', '12000', title, body[:800]], timeout=10,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass


def process_notifications(findings, state, now, enabled, lines_out):
    notified = state.setdefault('notified', {})
    active = state.setdefault('active', {})
    cur_active = {f['key']: f for f in findings if f['sev'] in ('critical', 'high')}
    # 新/持续问题通知（按冷却）
    to_send = []
    for f in findings:
        if f['sev'] not in ('critical', 'high'):
            continue
        window = 6 * 3600 if f['sev'] == 'critical' else 12 * 3600
        last = notified.get(f['key'], 0)
        if now - last >= window:
            to_send.append(f)
    if to_send and enabled:
        by_sev = {}
        for f in to_send:
            by_sev.setdefault(f['sev'], []).append(f)
        title = 'API 池巡检: ' + '，'.join('%s %d' % (s, len(v)) for s, v in sorted(by_sev.items(), key=lambda x: -SEV_ORDER[x[0]]))
        body = '\n'.join('[' + f['sev'] + '] ' + f['rule'] + ' — ' + f['detail'][:110] for f in to_send[:5])
        send_notify(title, body, 'critical' if 'critical' in by_sev else 'normal')
    if not enabled:
        # dry-run：不写 notified/active 状态（等真跑才发通知）
        return to_send
    # 恢复项
    recovered = [k for k in active.keys() if k not in cur_active]
    if recovered:
        send_notify('API 池巡检: 已恢复 %d 项' % len(recovered),
                    '；'.join(k[:80] for k in recovered[:8]), 'normal')
        for k in recovered:
            active.pop(k, None)
        lines_out.append('  已恢复: ' + ', '.join(recovered))
    for k, f in cur_active.items():
        prev = active.get(k) or {}
        active[k] = {'sev': f['sev'], 'detail': f['detail'], 'target': f['target'],
                     'since': prev.get('since', now)}
    for f in to_send:
        notified[f['key']] = now
    # 清理 30 天前通知记录
    for k in list(notified.keys()):
        if now - notified[k] > 30 * 86400:
            notified.pop(k, None)
    return to_send


def write_latest(at_str, results, findings, repairs, e2e):
    out = []
    out.append('# API 池巡检 %s' % at_str)
    out.append('')
    for key, r in results.items():
        out.append('## %s（%s）' % (key, r.get('unit')))
        out.append('- unit: %s；/status: %s；at age: %s s' % (
            r.get('active_state'), 'ok' if r.get('status_ok') else '不可用 ' + str(r.get('status_error', '')),
            r.get('at_age')))
        if r.get('models'):
            out.append('- 模型可用: ' + ', '.join('%s %d/%d' % (m, v['available'], v['total']) for m, v in r['models'].items()))
        if r.get('pools'):
            out.append('- 池: ' + ', '.join('%s %d/%d' % (p, v['available'], v['total']) for p, v in r['pools'].items()))
        if r.get('journal'):
            j = r['journal']
            out.append('- journal: lines=%s crash=%s all-busy=%s exhausted=%s refused=%s reset=%s timeout=%s' % (
                j.get('lines'), j.get('crash'), j.get('all_busy'), j.get('exhausted'),
                j.get('econnrefused'), j.get('econnreset'), j.get('timeout')))
        if e2e.get(key):
            out.append('- E2E: ' + json.dumps(e2e[key], ensure_ascii=False))
        out.append('')
    out.append('## 发现（%d）' % len(findings))
    for f in sorted(findings, key=lambda x: -SEV_ORDER.get(x['sev'], 0)):
        out.append('- [%s] %s — %s%s' % (f['sev'], f['rule'], f['detail'],
                                         ('；建议: ' + f['hint']) if f.get('hint') else ''))
    if not findings:
        out.append('- 无异常')
    out.append('')
    if repairs:
        out.append('## 本轮自动修复动作')
        for x in repairs:
            out.append('- ' + x)
        out.append('')
    try:
        ROOT.mkdir(parents=True, exist_ok=True)
        tmp = str(LATEST) + '.tmp'
        with open(tmp, 'w') as f:
            f.write('\n'.join(out) + '\n')
        os.replace(tmp, LATEST)
    except Exception:
        pass
    return '\n'.join(out)


# ---------- 主流程 ----------

def cmd_check(args):
    ROOT.mkdir(parents=True, exist_ok=True)
    lockf = open(LOCK, 'w')
    try:
        fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except Exception:
        print('another api-pool-watchdog run holds the lock; skip')
        return 0
    now = now_ts()
    at_str = datetime.fromtimestamp(now).strftime('%Y-%m-%d %H:%M:%S')
    state = load_state()
    findings = []
    results = {}
    repairs = []
    e2e = {}
    allow_restart = not args.no_restart
    for t in TARGETS:
        key = t['key']
        props = unit_props(t['unit'])
        active_state = props.get('ActiveState', 'unknown')
        res = {'unit': t['unit'], 'active_state': active_state,
               'sub_state': props.get('SubState'), 'main_pid': props.get('MainPID'),
               'nrestarts': props.get('NRestarts')}
        # systemd 自己重启次数增加 → 说明进程崩溃过
        try:
            nr = int(props.get('NRestarts') or 0)
        except ValueError:
            nr = 0
        prev_t = state.get('targets', {}).get(key, {})
        prev_nr = prev_t.get('nrestarts')
        if t.get('restartable', True) and prev_nr is not None and nr > prev_nr:
            add_finding(findings, key, 'unit-restarted:%s' % t['unit'],
                        'high' if nr - prev_nr >= 3 else 'warning',
                        '%s 被 systemd 自动重启了 %d 次（累计 NRestarts=%d）' % (t['unit'], nr - prev_nr, nr),
                        'journalctl --user -u %s 看崩溃原因' % t['unit'])
        res['nrestarts'] = nr
        healthy = active_state == 'active'
        data = None
        err = ('宿主 unit 未处于 active 状态（%s/%s）' if not t.get('restartable', True)
               else 'unit 未处于 active 状态（%s/%s）') % (active_state, props.get('SubState'))
        if healthy:
            data, err, http = fetch_status(t['url'])
            res['http'] = http
            healthy = data is not None and http == 200
        status_repaired = False
        if not healthy:
            reason = 'unit-down' if active_state != 'active' else 'status-unreachable'
            if t.get('restartable', True):
                ok, info = attempt_restart(t['unit'], '%s: %s' % (reason, err), state, now, allow_restart)
            else:
                ok, info = False, 'router 由 dsh-key-pool 插件的 Rust core 子进程承载，不重启 %s（重启会断 GUI 会话）' % t['unit']
            healed = False
            if ok:
                data2, err2, http2 = wait_healthy(t['url'])
                if data2 is not None:
                    healed = True
                    data, err, http = data2, '', http2
                    res['http'] = http2
                    status_repaired = True
                else:
                    err = err2
            repairs.append('%s %s -> %s' % (t['unit'], info, '已恢复' if healed else '未恢复'))
            if healed:
                add_finding(findings, key, 'unit-repaired:%s' % t['unit'], 'info',
                            '%s 不可用（%s），已自动重启并恢复' % (t['unit'], reason))
            else:
                hint = ('手动检查 systemctl --user status %s 与 journal' % t['unit']) if t.get('restartable', True) else (
                    '插件监管：journalctl --user -u %s | grep -E "auto-router|key-pool-core"' % t['unit'])
                add_finding(findings, key, reason + ':' + t['unit'], 'critical',
                            '%s 不可用：%s；自动修复失败：%s' % (t['unit'], short_err(err, 160), info), hint)
        res['status_ok'] = data is not None and healthy
        res['status_error'] = '' if res['status_ok'] else short_err(err, 200)
        res['repaired'] = status_repaired
        if data is not None:
            analysis = analyze_status(t, data, findings)
            res.update({k: v for k, v in analysis.items() if k != 'pools'})
            res['pools'] = analysis.get('pools', {})
            res['models'] = analysis.get('models', {})
            # checkingAll 卡住检测
            ca = bool(data.get('checkingAll'))
            if ca:
                since = prev_t.get('checking_all_since') or now
                res['checking_all_since'] = since
                if now - since > 1800:
                    add_finding(findings, key, 'login-checking-stuck:%s' % key, 'high',
                                'checkingAll 已持续 %s 分钟未结束' % int((now - since) / 60))
            # E2E
            if not args.no_e2e:
                e2e_res = e2e_probe(t, res, findings)
                if e2e_res is not None:
                    e2e[key] = e2e_res
        jres = scan_journal(t, state, now, findings, allow_restart)
        res['journal'] = jres
        results[key] = res
        state.setdefault('targets', {})[key] = {
            'nrestarts': nr,
            'active_state': active_state,
            'checkedAt': now,
            'checking_all_since': res.get('checking_all_since'),
            'models': res.get('models', {}),
            'pools': res.get('pools', {}),
        }
    findings = dedupe_findings(findings)
    logging_out = []
    to_send = process_notifications(findings, state, now, not args.no_notify, logging_out)
    # 落盘
    stamp = datetime.fromtimestamp(now).astimezone().isoformat()
    for f in findings:
        f['t'] = now
        f['at'] = stamp
    append_jsonl(FINDINGS, findings)
    hist = {'t': now, 'at': stamp, 'results': results, 'findings': findings,
            'sent': [f['key'] for f in to_send], 'e2e': e2e, 'repairs': repairs}
    append_jsonl(HISTORY, [hist])
    state['lastRunAt'] = now
    state['lastSummary'] = {'at': stamp, 'results': results,
                            'findings': [{'key': f['key'], 'sev': f['sev'], 'detail': f['detail']} for f in findings]}
    save_state(state)
    text = write_latest(at_str, results, findings, repairs, e2e)
    if args.json:
        print(json.dumps({'at': stamp, 'results': results, 'findings': findings,
                          'notified': [f['key'] for f in to_send], 'repairs': repairs,
                          'e2e': e2e}, ensure_ascii=False))
    else:
        print('[%s] API 池巡检' % at_str)
        for key, r in results.items():
            mods = ', '.join('%s %d/%d' % (m, v['available'], v['total']) for m, v in (r.get('models') or {}).items())
            print('  %-4s %-8s http=%s at_age=%ss 模型: %s%s' % (
                key, r.get('active_state'), r.get('http'), r.get('at_age'), mods,
                '（已自动重启恢复）' if r.get('repaired') else ''))
            if r.get('journal'):
                j = r['journal']
                print('       journal: lines=%s crash=%s all-busy=%s exhausted=%s refused=%s reset=%s timeout=%s' % (
                    j.get('lines'), j.get('crash'), j.get('all_busy'), j.get('exhausted'),
                    j.get('econnrefused'), j.get('econnreset'), j.get('timeout')))
            if e2e.get(key):
                print('       e2e: ' + json.dumps(e2e[key], ensure_ascii=False))
        counts = {}
        for f in findings:
            counts[f['sev']] = counts.get(f['sev'], 0) + 1
        print('  发现: %d %s' % (len(findings), counts))
        for f in sorted(findings, key=lambda x: -SEV_ORDER.get(x['sev'], 0)):
            print('    [%s] %s — %s' % (f['sev'], f['rule'], f['detail']))
            if f.get('hint'):
                print('          建议: ' + f['hint'])
        for line in logging_out:
            print(line)
        if repairs:
            print('  自动修复: ' + '; '.join(repairs))
        if to_send:
            print('  已通知: ' + ', '.join(f['key'] for f in to_send))
    return 0


def cmd_status(args):
    state = load_state()
    s = state.get('lastSummary')
    if not s:
        print('no run yet (%s missing)' % STATE)
        return 0
    print('last run: %s' % s.get('at'))
    for key, r in (s.get('results') or {}).items():
        print('  %-4s active=%s http=%s at_age=%s' % (key, r.get('active_state'), r.get('http'), r.get('at_age')))
        for m, v in (r.get('models') or {}).items():
            print('       %-9s %d/%d 可用' % (m, v['available'], v['total']))
    fs = s.get('findings') or []
    print('findings: %d' % len(fs))
    for f in fs:
        print('  [%s] %s — %s' % (f['sev'], f['key'], f['detail']))
    return 0


def cmd_report(args):
    cutoff = now_ts() - args.minutes * 60
    items = []
    try:
        with open(FINDINGS) as f:
            for line in f:
                try:
                    it = json.loads(line)
                except Exception:
                    continue
                if it.get('t', 0) >= cutoff:
                    items.append(it)
    except FileNotFoundError:
        pass
    if not items:
        print('no findings in the last %s minutes' % args.minutes)
        return 0
    print('--- %d findings (last %s min)' % (len(items), args.minutes))
    for it in items:
        print('[%s] %s %s — %s' % (it.get('at', ''), it.get('sev'), it.get('rule'), it.get('detail')))
    return 0


def main():
    ap = argparse.ArgumentParser(description='auto-router API 池每小时巡检')
    ap.add_argument('cmd', nargs='?', default='check', choices=['check', 'status', 'report'])
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--no-notify', action='store_true')
    ap.add_argument('--no-restart', action='store_true')
    ap.add_argument('--no-e2e', action='store_true')
    ap.add_argument('-m', '--minutes', type=int, default=180)
    args = ap.parse_args()
    if args.cmd == 'status':
        return cmd_status(args)
    if args.cmd == 'report':
        return cmd_report(args)
    return cmd_check(args)


if __name__ == '__main__':
    sys.exit(main())
