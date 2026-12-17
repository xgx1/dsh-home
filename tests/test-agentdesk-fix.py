#!/usr/bin/env python3
"""Regression tests for agent-desktop P0-1 / P1-6 and probe path fixes."""
import importlib.util
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time

DSH = os.path.expanduser('~/.dsh')
AD = os.path.join(DSH, 'bin', 'agent-desktop.py')


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_key_and_lifecycle_helpers():
    tmp = tempfile.mkdtemp(prefix='agentdesk-test-')
    try:
        mod = load_module(AD, 'agentdesktop_mod')
        mod.HOME = tmp
        main = os.path.join(tmp, 'mainrepo')
        os.makedirs(os.path.join(main, '.git', 'worktrees', 'wt'), exist_ok=True)
        open(os.path.join(main, 'AGENTS.md'), 'w').write('x')
        wt = os.path.join(tmp, 'wt')
        os.makedirs(wt)
        open(os.path.join(wt, '.git'), 'w').write('gitdir: %s/.git/worktrees/wt\n' % main)
        open(os.path.join(main, '.git', 'worktrees', 'wt', 'commondir'), 'w').write('../..\n')
        k_main = mod.key_for_cwd(main)[0]
        k_wt = mod.key_for_cwd(wt)[0]
        alias = os.path.join(tmp, 'alias')
        os.symlink(main, alias)
        k_alias = mod.key_for_cwd(alias)[0]
        assert k_main == k_wt == k_alias, (k_main, k_wt, k_alias)
        k_home, root_home = mod.key_for_cwd(tmp)
        assert root_home == os.path.realpath(tmp), (k_home, root_home)

        # prune_old: dead old removed, dead fresh kept, live kept
        base = os.path.join(tmp, 'desks')
        os.makedirs(base)
        def mk(name, age_h, alive_pid=None):
            d = os.path.join(base, name)
            os.makedirs(d)
            if alive_pid is not None:
                open(os.path.join(d, 'desk.json'), 'w').write(json.dumps({'key': name, 'niri_pid': alive_pid}))
            old = time.time() - age_h * 3600
            os.utime(d, (old, old))
            return d
        dead_old = mk('dead-old', 25)
        dead_new = mk('dead-new', 1)
        live = mk('live', 100, alive_pid=os.getpid())
        mod.prune_old(root=base)
        assert not os.path.exists(dead_old), 'dead old dir should be pruned'
        assert os.path.exists(dead_new), 'fresh dead dir should stay'
        assert os.path.exists(live), 'live dir should stay'

        # enforce_cap: LRU stops only idle empty, never active/window desks
        capbase = os.path.join(tmp, 'cap')
        mod.ROOT = capbase
        mod.MAX_DESKTOPS = 2
        mod.CAP_IDLE = 300
        os.makedirs(capbase)
        def mkcap(name, key, age):
            d = os.path.join(capbase, name)
            os.makedirs(d)
            ts = time.time() - age
            open(os.path.join(d, 'desk.json'), 'w').write(json.dumps(
                {'key': key, 'niri_pid': os.getpid(), 'niri_socket': '/tmp/' + name, 'updated_at': ts}))
            open(os.path.join(d, 'heartbeat'), 'w').write('')
            os.utime(os.path.join(d, 'heartbeat'), (ts, ts))
        mkcap('old', 'ws-old', 1000)
        mkcap('mid', 'ws-mid', 600)
        mkcap('recent', 'ws-recent', 10)
        mod.window_count = lambda ipc: 0
        calls = []
        orig_run = subprocess.run
        def fake_run(cmd, *a, **kw):
            calls.append(cmd)
            class R: returncode = 0; stdout = ''; stderr = ''
            return R()
        subprocess.run = fake_run
        try:
            stopped = mod.enforce_cap(keep='ws-new')
        finally:
            subprocess.run = orig_run
        assert stopped == ['ws-old', 'ws-mid'], stopped
        assert any('ws-old' in c[-1] for c in calls), calls

        # windows protect from eviction + warning
        mod.MAX_DESKTOPS = 1
        mod.window_count = lambda ipc: 2
        calls.clear()
        subprocess.run = fake_run
        try:
            stopped2 = mod.enforce_cap(keep='ws-new')
        finally:
            subprocess.run = orig_run
        assert stopped2 == [], stopped2
        print('ok key/prune/cap')
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def make_fake_bins(tmp):
    fakebin = os.path.join(tmp, 'bin')
    rt = os.path.join(tmp, 'rt')
    home = os.path.join(tmp, 'home')
    for d in (fakebin, rt, home, os.path.join(tmp, 'desks')):
        os.makedirs(d, exist_ok=True)
    socks = []
    for name in ('wayland-1',):
        p = os.path.join(rt, name)
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.bind(p)
        socks.append((s, p))
    wl = os.path.join(tmp, 'windows.json')
    open(wl, 'w').write('[]')
    chrome = os.path.join(tmp, 'niri-child.pid')
    script = """#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo fake-niri-0.1; exit 0; fi
if [ "$1" = "msg" ]; then cat \"%s\"; exit 0; fi
trap 'exit 0' TERM INT
echo "listening on Wayland socket: wayland-98"
echo "IPC listening on: %s/rt/niri.wayland-98.4242.sock"
echo "listening on X11 socket: :97"
sleep 300 &
echo $! > %s
while :; do sleep 0.2; done
""" % (wl, tmp, chrome)
    niri = os.path.join(fakebin, 'fake-niri')
    open(niri, 'w').write(script)
    os.chmod(niri, 0o755)
    sysctl = os.path.join(fakebin, 'systemctl')
    open(sysctl, 'w').write('#!/usr/bin/env bash\nif [ "$1" = "--user" ] && [ "$2" = "show-environment" ]; then echo WAYLAND_DISPLAY=wayland-1; echo NIRI_SOCKET=; fi\nexit 0\n')
    os.chmod(sysctl, 0o755)
    return fakebin, rt, home, wl, chrome, socks


def supervise_env(tmp, fakebin, rt, home, idle, life, check='0.2'):
    env = {
        'HOME': home,
        'PATH': fakebin + ':/usr/bin:/bin',
        'XDG_RUNTIME_DIR': rt,
        'AGENT_DESKTOP_RUNTIME': rt,
        'AGENT_DESKTOP_NIRI': os.path.join(fakebin, 'fake-niri'),
        'AGENT_DESKTOP_IDLE': str(idle),
        'AGENT_DESKTOP_MAX_LIFETIME': str(life),
        'AGENT_DESKTOP_CHECK_INTERVAL': str(check),
    }
    return env


def test_supervise_and_prod_env():
    tmp = tempfile.mkdtemp(prefix='agentdesk-super-')
    fakebin, rt, home, wl, chrome, socks = make_fake_bins(tmp)
    try:
        open(wl, 'w').write('[]')
        env = supervise_env(tmp, fakebin, rt, home, idle=0.5, life=100)
        t0 = time.time()
        p = subprocess.run([sys.executable, AD, 'supervise', '--key', 'ws-test', '--workspace', tmp],
                           env=env, capture_output=True, text=True, timeout=20)
        out = p.stdout + p.stderr
        assert p.returncode == 0, out
        assert '空闲' in out and '监督进程结束' in out, out
        assert time.time() - t0 < 12, time.time() - t0
        child = int(open(chrome).read().strip())
        time.sleep(0.3)
        try:
            os.kill(child, 0)
            raise AssertionError('fake niri child still alive after reap')
        except ProcessLookupError:
            pass
        assert not os.path.exists(os.path.join(home, '.dsh', 'agent-desktops', 'ws-test', 'desk.json'))
        print('ok supervise idle reap')

        open(wl, 'w').write('[{"id": 1}]')
        env2 = supervise_env(tmp, fakebin, rt, home, idle=100, life=0.1)
        p2 = subprocess.run([sys.executable, AD, 'supervise', '--key', 'ws-test', '--workspace', tmp],
                            env=env2, capture_output=True, text=True, timeout=20)
        out2 = p2.stdout + p2.stderr
        assert p2.returncode == 0, out2
        assert '达到最大生命周期' in out2 and '窗口 1 个' in out2, out2
        print('ok supervise max lifetime')

        env3 = supervise_env(tmp, fakebin, rt, home, idle=100, life=100)
        p3 = subprocess.Popen([sys.executable, AD, 'supervise', '--key', 'ws-test', '--workspace', tmp],
                              env=env3, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        deskfile = os.path.join(home, '.dsh', 'agent-desktops', 'ws-test', 'desk.json')
        deadline = time.time() + 10
        while time.time() < deadline and not os.path.exists(deskfile):
            time.sleep(0.1)
        assert os.path.exists(deskfile), 'desk.json was not created'
        p3.send_signal(signal.SIGTERM)
        out3, _ = p3.communicate(timeout=12)
        assert '监督进程结束' in (out3 or ''), out3
        child3 = int(open(chrome).read().strip())
        time.sleep(0.3)
        try:
            os.kill(child3, 0)
            raise AssertionError('fake niri child alive after SIGTERM')
        except ProcessLookupError:
            pass
        assert not os.path.exists(deskfile)
        print('ok supervise SIGTERM cleanup')

        live = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        live.bind(os.path.join(rt, 'niri.wayland-1.%d.sock' % os.getpid()))
        socks.append((live, os.path.join(rt, 'niri.wayland-1.%d.sock' % os.getpid())))
        script = os.path.join(DSH, 'bin', 'prod-desktop-env.sh')
        cmd = ('set -e; source "$1"; export AGENT_DESKTOP=1 AGENT_DESKTOP_KEY=ws-old '
               'WAYLAND_DISPLAY=wayland-5 DISPLAY=:4 NIRI_SOCKET=/tmp/dead; '
               'dsh_prod_env_pin; printf "%s|%s|%s|" "$WAYLAND_DISPLAY" "$DISPLAY" "$NIRI_SOCKET"; '
               'if printenv AGENT_DESKTOP >/dev/null; then printf "set|"; else printf "unset|"; fi; '
               'printf "%s" "$PROD_NIRI_SOCKET"')
        benv = dict(os.environ)
        benv['XDG_RUNTIME_DIR'] = rt
        benv['DSH_WEB_PROD_WAIT_SEC'] = '1'
        benv.pop('BASH_ENV', None)
        q = subprocess.run(['bash', '-c', cmd, 'bash', script], env=benv, capture_output=True, text=True, timeout=10)
        assert q.returncode == 0, q.stdout + q.stderr
        parts = q.stdout.strip().split('|')
        assert parts[0] == 'wayland-1' and parts[1] == ':0', parts
        assert parts[2].startswith(rt + '/niri.wayland-1.') and parts[3] == 'unset', parts
        assert parts[4] == parts[2]
        assert '丢弃继承的 agent 桌面环境' in q.stderr, q.stderr
        emptyrt = os.path.join(tmp, 'emptyrt')
        os.makedirs(emptyrt)
        benv2 = dict(benv); benv2['XDG_RUNTIME_DIR'] = emptyrt
        f = subprocess.run(['bash', '-c', cmd, 'bash', script], env=benv2, capture_output=True, text=True, timeout=10)
        assert f.returncode != 0, f.stdout + f.stderr
        assert 'ERROR' in f.stderr and '未就绪' in f.stderr, f.stderr
        print('ok prod-desktop-env pin/fail-loud')
    finally:
        for s, _p in socks:
            try: s.close()
            except Exception: pass
        shutil.rmtree(tmp, ignore_errors=True)


def test_static_and_probe_paths():
    unit = open(os.path.join(DSH, 'deploy/systemd-user/dsh-web.service')).read()
    assert 'ExecStart=/usr/bin/env -u BASH_ENV %h/.dsh/dsh-web-launch.sh' in unit, unit
    assert '\nEnvironment=BASH_ENV' not in unit
    assert not os.path.exists(os.path.expanduser('~/.config/systemd/user/dsh-web.service.d/agent-desktop.conf'))
    launch = open(os.path.join(DSH, 'dsh-web-launch.sh')).read()
    assert 'unset BASH_ENV' in launch
    i_pin = launch.index('dsh_prod_env_pin')
    i_export = launch.index('export BASH_ENV="$HOME/.dsh/bin/agent-shell-env.sh"')
    i_exec = launch.index('exec dsh web')
    assert i_pin < i_export < i_exec

    skill = open('/mnt/Storage/projects/MyAI/dsh-extensions/skills/self-desktop/background-window-control/SKILL.md').read()
    assert '127.0.0.1:10005' in skill and '/home/sx/projects/niri' not in skill
    for script_name in ('dsh-observe.py', 'dsh-desktops.py'):
        mod = load_module(os.path.join(DSH, 'bin', script_name), script_name.replace('.', '_'))
        assert os.path.exists(mod.SCOPED_SHOT), (script_name, mod.SCOPED_SHOT)
    print('ok static + probe paths')


if __name__ == '__main__':
    test_key_and_lifecycle_helpers()
    test_supervise_and_prod_env()
    test_static_and_probe_paths()
    print('ALL TESTS PASSED')