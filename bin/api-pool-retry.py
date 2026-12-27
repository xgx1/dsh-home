#!/usr/bin/env python3
"""周期性重试 retry-queue.json 里的待验证模型：全部三测通过即写库(AA/ctx)、export 并让插件重拉 auto-router 的 Rust core。"""
import json, os, subprocess, sys, time

HOME = os.path.expanduser('~')
QUEUE = os.path.join(HOME, '.dsh', 'api-pool', 'retry-queue.json')
TEST = os.path.join(HOME, '.dsh', 'bin', 'api-pool-test.py')
CLI = os.path.join(HOME, '.dsh', 'bin', 'api-pool-cli.py')
LOG = os.path.join(HOME, '.dsh', 'logs', 'api-pool-retry.log')


def log(msg):
    line = time.strftime('%Y-%m-%d %H:%M:%S ') + msg
    print(line, flush=True)
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    with open(LOG, 'a') as f:
        f.write(line + '\n')


def router_pid(port):
    """127.0.0.1:<port> 监听进程 pid（ss -ltnp）——2026-12-27 起 router 无独立 unit，靠杀 core 子进程让插件重拉。"""
    import re
    try:
        out = subprocess.run(['ss', '-ltnp'], capture_output=True, text=True, timeout=10).stdout
    except Exception:
        return None
    for line in out.splitlines():
        if ':%d ' % port in line:
            m = re.search(r'pid=(\d+)', line)
            if m:
                return int(m.group(1))
    return None


def main():
    if not os.path.exists(QUEUE):
        return 0
    try:
        items = json.load(open(QUEUE))
    except Exception as e:
        log('queue parse error: %s' % e)
        return 1
    changed = False
    keep = []
    for it in items:
        provider, model = it['provider'], it['model']
        cmd = [sys.executable, TEST, '--provider', provider, '--model', model, '--base', it['base'], '--effort', it.get('effort', 'high')]
        if it.get('key_ref'):
            cmd += ['--key-ref', it['key_ref']]
        if it.get('temperature') is not None:
            cmd += ['--temperature', str(it['temperature'])]
        if it.get('extra_body'):
            cmd += ['--extra-body', it['extra_body']]
        cmd += ['--timeout', str(it.get('timeout', 180))]
        tick = time.time()
        try:
            p = subprocess.run(cmd, capture_output=True, text=True, timeout=400)
            lines = (p.stdout or '').strip().splitlines()
            out = json.loads(lines[-1]) if lines else {}
        except Exception as e:
            out = {'ok': False, 'error': str(e)[:300]}
        if out.get('ok'):
            a = [sys.executable, CLI, 'add-model', '--provider', provider, '--model', model,
                 '--aa_score', str(it['aa_score']), '--context', str(it['context']), '--verified', '1',
                 '--json', json.dumps({'reasoning_mode': it.get('effort', 'high')})]
            subprocess.run(a, capture_output=True, text=True, timeout=120)
            log('VERIFIED %s/%s (effort=%s) in %.0fs' % (provider, model, it.get('effort'), time.time() - tick))
            changed = True
        else:
            err = str(out.get('error') or ((out.get('tests') or {}).get('basic') or {}).get('error') or '')[:200]
            it['attempts'] = it.get('attempts', 0) + 1
            it['last_error'] = err
            it['last_attempt_at'] = time.strftime('%Y-%m-%d %H:%M:%S')
            log('RETRY-FAIL %s/%s attempts=%s: %s' % (provider, model, it['attempts'], err.replace(chr(10), ' ')[:120]))
            keep.append(it)
    json.dump(keep, open(QUEUE, 'w'), ensure_ascii=False, indent=1)
    if changed:
        r = subprocess.run([sys.executable, CLI, 'export'], capture_output=True, text=True, timeout=120)
        log('EXPORT ' + (r.stdout or '').strip()[-200:])
        # 2026-12-27：router 是 dsh-key-pool 插件宿主里的 Rust core 子进程（无独立 unit）。
        # 杀 core 子进程让插件自动拉起并重读配置（不重启 dsh-web，会话不断）。
        pid = router_pid(10003)
        if pid:
            subprocess.run(['kill', '-TERM', str(pid)], capture_output=True, text=True, timeout=10)
            log('ROUTER-CORE-RESTARTED pid=%s (plugin respawns it)' % pid)
        else:
            log('ROUTER-RESTART-SKIPPED: no listener pid on 10003')
    return 0


if __name__ == '__main__':
    sys.exit(main())