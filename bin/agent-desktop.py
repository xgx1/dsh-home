#!/usr/bin/env python3
"""agent-desktop.py —— 给每个 agent 会话一个自己的嵌套桌面，GUI 默认落到那里。

结构：
  生产 niri（真 GPU）← 嵌套 niri fork（winit 后端，作为 Wayland 客户端）→ 首次有 X11 客户端
  连接时自己拉起 xwayland-satellite，于是这个 niri 同时有 Wayland 和 X11 两种客户端。
  渲染表面来自生产合成器，EGL 直接拿到 /dev/dri/renderD128（真 GPU），dmabuf 正常宣告；
  2026-11-06 之前用 Xvfb 当父 X display，Xvfb 没有 DRI3/DRM，那条路只有 llvmpipe 软渲染。
  嵌套 niri 自己的那个窗口会被塞进生产桌面的命名工作区 ue（Mod+U 才能看到），不抢焦点。

关键点：niri 自己也会在 XDG_RUNTIME_DIR 里建 wayland-N 和 niri.wayland-N.PID.sock，
所以嵌套桌面和生产桌面共用 /run/user/1000，DBus/Pulse/portal 都不用另外配。
会话里的 GUI 靠环境变量指过来：WAYLAND_DISPLAY / DISPLAY(niri 的 X11 socket) / NIRI_SOCKET。

命令：
  agent-desktop.py key [--cwd DIR]                  # 算这个工作区的桌面 key
  agent-desktop.py up [--key K] [--workspace W] [-q] # 保证桌面在跑（systemd 临时单元）
  agent-desktop.py env [--key K]                    # 打印 export 行
  agent-desktop.py run [--key K] -- CMD...          # 带着桌面环境跑命令
  agent-desktop.py list                             # 有哪些桌面
  agent-desktop.py down [--key K|--all]             # 关掉
  agent-desktop.py heartbeat [--key K]              # 续命（shell 钩子每次命令调）
  agent-desktop.py supervise --key K [--size WxH]   # 内部：常驻监督进程
"""

import argparse
import glob
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time

HOME = os.path.expanduser('~')
DSH = os.path.join(HOME, '.dsh')
ROOT = os.path.join(DSH, 'agent-desktops')
RUNTIME = os.environ.get('AGENT_DESKTOP_RUNTIME') or ('/run/user/%d' % os.getuid())
NIRI = os.environ.get('AGENT_DESKTOP_NIRI') or '/mnt/Video2/System/repos/niri/target/release/niri'
NIRI_MSG = NIRI
PARENT_WORKSPACE = os.environ.get('AGENT_DESKTOP_PARENT_WS') or 'ue'
DEFAULT_SIZE = '1920x1080'
# 回收策略（P1-6，2026-12-17）：无窗口且 idle 超过 15 分钟 → 收；任何情况最长活 2 小时；
# 同时最多保留 MAX_DESKTOPS 个桌面（软上限：只淘汰空闲超过 CAP_IDLE 秒且无窗口的，活跃的不杀）。
IDLE_TIMEOUT = float(os.environ.get('AGENT_DESKTOP_IDLE') or 900)
MAX_LIFETIME = float(os.environ.get('AGENT_DESKTOP_MAX_LIFETIME') or 7200)
MAX_DESKTOPS = int(os.environ.get('AGENT_DESKTOP_MAX') or 16)
CAP_IDLE = float(os.environ.get('AGENT_DESKTOP_CAP_IDLE') or 300)
DEAD_KEEP_HOURS = float(os.environ.get('AGENT_DESKTOP_DEAD_KEEP_HOURS') or 24)
CHECK_INTERVAL = max(0.05, float(os.environ.get('AGENT_DESKTOP_CHECK_INTERVAL') or 30))
KEEP_DAYS = 7.0
NIRI_LOG_MAX = 10 * 1024 * 1024
SIZE_RE = re.compile(r'^\d+x\d+$')
WS_MARKERS = ('.git', 'AGENTS.md', '.dsh')


def now():
    return time.time()


def stamp(ts=None):
    return time.strftime('%Y-%m-%dT%H:%M:%S', time.localtime(ts if ts is not None else now()))


def key_for_cwd(cwd):
    """工作区根目录决定桌面：同一个仓库/项目里的所有命令共用一个桌面。"""
    d = os.path.realpath(cwd or os.getcwd())
    home = os.path.realpath(HOME)
    root = d
    cur = d
    while True:
        if cur == home:
            # $HOME 不是工作区：不建/不复用桌面（dsh-web 启动曾被钩子以 /home/sx 造出一个）。
            root = home
            break
        if any(os.path.exists(os.path.join(cur, m)) for m in WS_MARKERS):
            root = cur
            break
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    root = os.path.realpath(_git_common_root(root))
    digest = hashlib.md5(root.encode('utf-8')).hexdigest()[:8]
    return 'ws-' + digest, root

def _git_common_root(root):
    """git worktree 的工作区根归一到主仓根（任务台 worktree 否则每人一个桌面/显示号）。"""
    gitpath = os.path.join(root, '.git')
    if not os.path.isfile(gitpath):
        return root
    try:
        with open(gitpath, 'r', encoding='utf-8', errors='replace') as fh:
            first = fh.readline().strip()
    except OSError:
        return root
    if not first.startswith('gitdir:'):
        return root
    gitdir = first[len('gitdir:'):].strip()
    if not gitdir:
        return root
    if not os.path.isabs(gitdir):
        gitdir = os.path.join(root, gitdir)
    common = os.path.join(gitdir, 'commondir')
    if os.path.isfile(common):
        try:
            with open(common, 'r', encoding='utf-8', errors='replace') as fh:
                rel = fh.readline().strip()
            if rel:
                gitdir = rel if os.path.isabs(rel) else os.path.normpath(os.path.join(gitdir, rel))
        except OSError:
            pass
    gitdir = os.path.normpath(gitdir)
    if os.path.basename(gitdir) == '.git':
        return os.path.dirname(gitdir)
    marker = os.sep + '.git' + os.sep + 'modules' + os.sep
    if marker in gitdir:
        return gitdir.split(marker, 1)[0]
    return root


def sanitize(key):
    return re.sub(r'[^A-Za-z0-9._-]', '-', key or '')[:64]


def desk_dir(key):
    return os.path.join(ROOT, sanitize(key))


def unit_name(key):
    return 'dsh-agent-desk-%s.service' % sanitize(key)


def read_json(path, default=None):
    try:
        with open(path, 'r', encoding='utf-8') as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return default


def write_json(path, obj):
    tmp = path + '.tmp'
    try:
        with open(tmp, 'w', encoding='utf-8') as fh:
            json.dump(obj, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except OSError:
        pass


def alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, ValueError, TypeError):
        return False


def desk_state(key):
    """读桌面状态；进程没了就当没有。"""
    doc = read_json(os.path.join(desk_dir(key), 'desk.json'))
    if not doc:
        return None
    if not alive(doc.get('niri_pid')):
        return None
    return doc


def env_lines(doc):
    lines = [
        '# %s 生成的 agent 桌面环境（%s），source 它会改 WAYLAND_DISPLAY/DISPLAY/NIRI_SOCKET' % (
            os.path.basename(__file__), stamp()),
        'export AGENT_DESKTOP=1',
        'export AGENT_DESKTOP_KEY=%s' % doc['key'],
        'export AGENT_DESKTOP_WORKSPACE=%s' % doc.get('workspace', ''),
        'export AGENT_DESKTOP_WAYLAND=%s' % doc['wayland'],
        'export AGENT_DESKTOP_DISPLAY=%s' % doc['app_display'],
        'export AGENT_DESKTOP_PARENT_WAYLAND=%s' % doc.get('parent_wayland', ''),
        'export AGENT_DESKTOP_PARENT_WINDOW=%s' % (doc.get('parent_window') or ''),
        'export AGENT_DESKTOP_NIRI_SOCKET=%s' % doc['niri_socket'],
        'export AGENT_DESKTOP_NIRI_PID=%s' % doc['niri_pid'],
        'export WAYLAND_DISPLAY=%s' % doc['wayland'],
        'export DISPLAY=%s' % doc['app_display'],
        'export NIRI_SOCKET=%s' % doc['niri_socket'],
        'unset GTK_IM_MODULE QT_IM_MODULE XMODIFIERS',
    ]
    return lines


def write_env_files(doc):
    d = desk_dir(doc['key'])
    try:
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, 'env.sh'), 'w', encoding='utf-8') as fh:
            fh.write('\n'.join(env_lines(doc)) + '\n')
        write_json(os.path.join(d, 'desk.json'), doc)
        os.utime(os.path.join(d, 'heartbeat'), None) if os.path.exists(os.path.join(d, 'heartbeat')) else None
    except OSError:
        pass


def touch_heartbeat(key):
    d = desk_dir(key)
    try:
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, 'heartbeat'), 'w', encoding='utf-8') as fh:
            fh.write('%d\n' % int(now()))
        os.utime(d, None)
    except OSError:
        pass


def _bound_unix_paths(proc_net_unix='/proc/net/unix'):
    """读取当前内核里仍然绑定着的 Unix domain socket 路径（含懒激活监听）。"""
    paths = set()
    try:
        with open(proc_net_unix, 'r', encoding='utf-8', errors='replace') as fh:
            next(fh, None)
            for line in fh:
                parts = line.split()
                if len(parts) >= 8:
                    paths.add(parts[-1])
    except OSError:
        return None
    return paths


def _lock_pid_alive(lock_path):
    try:
        with open(lock_path, 'r', encoding='utf-8', errors='replace') as fh:
            raw = fh.read().strip()
        return bool(raw) and alive(int(raw))
    except (OSError, ValueError):
        return False


def cleanup_stale_sockets(runtime=None, x11_dir='/tmp/.X11-unix',
                          lock_dir='/tmp', proc_net_unix='/proc/net/unix'):
    """清掉死掉的 niri / wayland / X11 socket：SIGKILL 之后这些文件会留在 runtime 或 /tmp 里。"""
    rt = runtime or RUNTIME
    removed = []
    for sock in glob.glob(os.path.join(rt, 'niri.wayland-*.sock')):
        pid = sock.rsplit('.', 2)[-2] if sock.count('.') >= 3 else ''
        try:
            os.kill(int(pid), 0)
            continue
        except (OSError, ValueError):
            pass
        try:
            os.unlink(sock)
            removed.append(sock)
        except OSError:
            pass
    # wayland-N 本体和锁文件：只有确实没有活着的 niri 认领时才删
    live_waylands = set()
    for sock in glob.glob(os.path.join(rt, 'niri.wayland-*.sock')):
        name = os.path.basename(sock)[len('niri.'):]
        live_waylands.add(name.rsplit('.', 2)[0])
    for cand in glob.glob(os.path.join(rt, 'wayland-*')):
        name = os.path.basename(cand)
        base = name[:-len('.lock')] if name.endswith('.lock') else name
        # 生产桌面（wayland-1）与还活着的 agent 桌面都别动
        if base == 'wayland-1' or base in live_waylands:
            continue
        if any(os.path.basename(s).startswith('niri.' + base + '.') for s in
               glob.glob(os.path.join(rt, 'niri.*.sock'))):
            continue
        try:
            os.unlink(cand)
            removed.append(cand)
        except OSError:
            pass
    # X11 socket 与锁文件：不能靠查 Xwayland 进程（niri 懒激活在 spawn 之前就已监听），
    # 也不能 connect() 探测（会误触发 xwayland-satellite）；通过 /proc/net/unix 精确判死活。
    bound = _bound_unix_paths(proc_net_unix)
    if bound is not None:
        uid = os.getuid()
        if os.path.isdir(x11_dir):
            try:
                entries = os.listdir(x11_dir)
            except OSError:
                entries = []
            for base in entries:
                m = re.fullmatch(r'X(\d+)', base)
                if not m or m.group(1) == '0':
                    continue
                num = m.group(1)
                sock = os.path.join(x11_dir, base)
                try:
                    if os.lstat(sock).st_uid != uid:
                        continue
                except OSError:
                    continue
                if sock in bound or ('@' + sock) in bound:
                    continue
                lock = os.path.join(lock_dir, '.X%s-lock' % num)
                if os.path.exists(lock) and _lock_pid_alive(lock):
                    continue
                try:
                    os.unlink(sock)
                    removed.append(sock)
                except OSError:
                    pass
                if os.path.exists(lock):
                    try:
                        if os.lstat(lock).st_uid == uid:
                            os.unlink(lock)
                            removed.append(lock)
                    except OSError:
                        pass
        if os.path.isdir(lock_dir):
            for lock in glob.glob(os.path.join(lock_dir, '.X*-lock')):
                m = re.fullmatch(r'\.X(\d+)-lock', os.path.basename(lock))
                if not m or m.group(1) == '0':
                    continue
                num = m.group(1)
                sock = os.path.join(x11_dir, 'X' + num)
                if os.path.exists(sock) or sock in bound or ('@' + sock) in bound:
                    continue
                try:
                    if os.lstat(lock).st_uid != uid:
                        continue
                except OSError:
                    continue
                if _lock_pid_alive(lock):
                    continue
                try:
                    os.unlink(lock)
                    removed.append(lock)
                except OSError:
                    pass
    return removed


def prune_old(root=None):
    base = root or ROOT
    try:
        for name in os.listdir(base):
            path = os.path.join(base, name)
            if not os.path.isdir(path):
                continue
            doc = read_json(os.path.join(path, 'desk.json'))
            if doc and alive(doc.get('niri_pid')):
                continue
            try:
                mtime = os.path.getmtime(path)
                for sub in ('heartbeat', 'desk.json', 'niri.log'):
                    sp = os.path.join(path, sub)
                    if os.path.exists(sp):
                        mtime = max(mtime, os.path.getmtime(sp))
                # 死桌面（无 desk.json 或 pid 已死）保留 DEAD_KEEP_HOURS（默认 24h）后清掉；
                # 以前留 KEEP_DAYS=7 天，143 个目录里只有 33 个活跃，全是死目录。
                if now() - mtime > min(DEAD_KEEP_HOURS * 3600, KEEP_DAYS * 86400):
                    shutil.rmtree(path, ignore_errors=True)
            except OSError:
                pass
    except OSError:
        pass

def niri_windows(ipc):
    """当前桌面上的窗口列表（niri msg -j windows）；失败返回 None。"""
    try:
        res = subprocess.run([NIRI_MSG, 'msg', '-j', 'windows'],
                             env={'PATH': '/usr/bin:/bin', 'HOME': HOME,
                                  'XDG_RUNTIME_DIR': RUNTIME, 'NIRI_SOCKET': ipc},
                             capture_output=True, text=True, timeout=10)
        data = json.loads(res.stdout)
        return data if isinstance(data, list) else None
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def window_count(ipc):
    ws = niri_windows(ipc)
    return len(ws) if ws is not None else 0


def live_desktops():
    """活着的 agent 桌面，按最近活动时间从旧到新排。"""
    rows = []
    if not os.path.isdir(ROOT):
        return rows
    for name in os.listdir(ROOT):
        doc = read_json(os.path.join(ROOT, name, 'desk.json'))
        if not doc or not alive(doc.get('niri_pid')):
            continue
        last = float(doc.get('updated_at') or 0)
        try:
            last = max(last, os.path.getmtime(os.path.join(ROOT, name, 'heartbeat')))
        except OSError:
            pass
        rows.append((last, doc))
    rows.sort(key=lambda item: item[0])
    return rows


def enforce_cap(keep=None, quiet=False):
    """超过 MAX_DESKTOPS 时按 LRU 停掉最久没活动的空桌面（活跃/有窗口的不杀，只告警）。"""
    rows = live_desktops()
    if keep is not None:
        rows = [(ts, doc) for ts, doc in rows if doc.get('key') != keep]
    total = len(rows) + (1 if keep is not None else 0)
    overflow = total - MAX_DESKTOPS
    if overflow <= 0:
        return []
    stopped = []
    cutoff = now() - CAP_IDLE
    for ts, doc in rows:
        if len(stopped) >= overflow:
            break
        if ts > cutoff:
            continue
        ipc = doc.get('niri_socket')
        if window_count(ipc) != 0:
            continue
        key = doc.get('key') or ''
        if not key:
            continue
        subprocess.run(['systemctl', '--user', 'stop', unit_name(key)],
                       capture_output=True, text=True, timeout=30)
        stopped.append(key)
    if not quiet:
        left = total - len(stopped)
        if stopped:
            print('LRU 上限 %d：已停 %d 个空闲空桌面（%s），剩 %d 个' % (
                MAX_DESKTOPS, len(stopped), ', '.join(stopped), left))
        if left > MAX_DESKTOPS:
            print('LRU 上限 %d 仍超出 %d 个，但都在活跃期或有窗口，暂不回收' % (MAX_DESKTOPS, left - MAX_DESKTOPS))
    return stopped


# ── supervise：真正干活的那个进程（由 systemd-run 拉起，常驻到空闲） ──────────

def child_env(wayland):
    # 嵌套 niri 是生产合成器的 Wayland 客户端：EGL 拿到的是真 GPU（/dev/dri/renderD128），
    # dmabuf 正常宣告。以前套 Xvfb 当父显示，那条路只有 llvmpipe（Xvfb 没有 DRI3/DRM），
    # 客户端 dmabuf 导不进来，全链路退化到 wl_shm 的 CPU 拷贝。
    return {'PATH': '/usr/local/bin:/usr/bin:/bin',
            'HOME': HOME,
            'XDG_RUNTIME_DIR': RUNTIME,
            'WAYLAND_DISPLAY': wayland,
            'XDG_SESSION_TYPE': 'wayland',
            'XDG_CURRENT_DESKTOP': 'niri'}


def prod_wayland():
    """生产合成器的 WAYLAND_DISPLAY。合成器进程自己不设这个变量，所以问 systemd 用户环境，退回去扫 runtime。"""
    name = ''
    try:
        out = subprocess.run(['systemctl', '--user', 'show-environment'],
                             capture_output=True, text=True, timeout=10).stdout
        for line in (out or '').splitlines():
            if line.startswith('WAYLAND_DISPLAY='):
                name = line.split('=', 1)[1].strip()
                break
    except (OSError, subprocess.SubprocessError):
        name = ''
    if not name:
        for cand in sorted(glob.glob(os.path.join(RUNTIME, 'wayland-*'))):
            base = os.path.basename(cand)
            if base.endswith('.lock'):
                continue
            name = base
            break
    if not name or not os.path.exists(os.path.join(RUNTIME, name)):
        raise RuntimeError('找不到生产合成器的 Wayland socket（runtime=%s）' % RUNTIME)
    return name


def prod_niri_socket():
    """生产 niri 的 IPC socket：systemd 环境里的那个，退回去 glob 里 pid 还活着的那个。"""
    try:
        out = subprocess.run(['systemctl', '--user', 'show-environment'],
                             capture_output=True, text=True, timeout=10).stdout
        for line in (out or '').splitlines():
            if line.startswith('NIRI_SOCKET='):
                sock = line.split('=', 1)[1].strip()
                if os.path.exists(sock):
                    return sock
    except (OSError, subprocess.SubprocessError):
        pass
    for sock in sorted(glob.glob(os.path.join(RUNTIME, 'niri.wayland-1.*.sock'))):
        pid = sock.rsplit('.', 2)[-2]
        try:
            os.kill(int(pid), 0)
        except (OSError, ValueError):
            continue
        return sock
    return ''


def prod_call(socket, *args, timeout=10):
    env = {'PATH': '/usr/bin:/bin', 'HOME': HOME, 'XDG_RUNTIME_DIR': RUNTIME,
           'NIRI_SOCKET': socket}
    try:
        res = subprocess.run([NIRI_MSG, 'msg', *args], env=env, capture_output=True,
                             text=True, timeout=timeout)
        return res.returncode, res.stdout or '', res.stderr or ''
    except (OSError, subprocess.SubprocessError) as exc:
        return 1, '', str(exc)


def prod_json(socket, *args):
    code, out, _err = prod_call(socket, '-j', *args)
    if code != 0:
        return None
    try:
        return json.loads(out)
    except ValueError:
        return None


def park_window(socket, pid, workspace, log):
    """把嵌套 niri 的窗口藏进生产桌面的命名工作区：窗口规则是主路径，这里是规则没命中时的兜底。"""
    windows = prod_json(socket, 'windows') or []
    win = next((w for w in windows if w.get('pid') == pid), None)
    if not win:
        return None
    wid = win.get('id')
    spaces = prod_json(socket, 'workspaces') or []
    target = next((s for s in spaces if s.get('name') == workspace), None)
    if not target:
        print('%s 生产桌面没有命名工作区 %s，窗口留在原处' % (stamp(), workspace),
              file=log, flush=True)
        return wid
    if win.get('workspace_id') != target.get('id'):
        prod_call(socket, 'action', 'move-window-to-workspace',
                  '--window-id', str(wid), '--focus', 'false', workspace)
    return wid


def wait_for(pattern, path, timeout=20.0):
    rx = re.compile(pattern)
    end = now() + timeout
    while now() < end:
        try:
            with open(path, 'r', encoding='utf-8', errors='replace') as fh:
                text = fh.read()
        except OSError:
            text = ''
        found = rx.findall(text)
        if found:
            return found[0]
        time.sleep(0.15)
    return None


USER_KDL = os.path.join(HOME, '.config', 'niri', 'config.kdl')


def inherited_kdl():
    """把用户桌面配置抄给嵌套桌面：去掉 binds（热键只走 scoped 注入）与 spawn-*-at-startup
    （waybar/clash-verge/gtklock、systemctl restart … 在嵌套桌面里会重复拉起）。"""
    try:
        with open(USER_KDL, 'r', encoding='utf-8') as fh:
            lines = fh.read().splitlines()
    except OSError:
        return []
    out, depth, skip = [], 0, False
    for line in lines:
        text = line.strip()
        if skip:
            depth += text.count('{') - text.count('}')
            skip = depth > 0
            continue
        if re.match(r'^binds\b.*\{', text):
            depth = text.count('{') - text.count('}')
            skip = depth > 0
            continue
        if text.startswith(('spawn-at-startup', 'spawn-sh-at-startup')):
            continue
        if text.startswith('workspace '):
            continue  # 不建 "ue"：否则 open-on-workspace "ue" 命中它，窗口跑到嵌套桌面里看不见的工作区
        out.append(line)
    return out


def write_kdl(path, size=DEFAULT_SIZE):
    mode = size if (size and SIZE_RE.match(size)) else DEFAULT_SIZE
    body = inherited_kdl()
    with open(path, 'w', encoding='utf-8') as fh:
        fh.write('// agent 桌面：嵌套 niri，配置继承 ~/.config/niri/config.kdl（无 binds、无 spawn-*-at-startup）\n')
        if body:
            fh.write('\n'.join(body) + '\n')
        if not any(l.strip().startswith('prefer-no-csd') for l in body):
            fh.write('prefer-no-csd\n')
        fh.write('output "winit" {\n    mode "%s"\n}\n' % mode)


def cmd_supervise(args):
    key = sanitize(args.key)
    size = args.size if (args.size and SIZE_RE.match(args.size)) else DEFAULT_SIZE
    d = desk_dir(key)
    shutil.rmtree(d, ignore_errors=True)
    os.makedirs(d, exist_ok=True)
    config = os.path.join(d, 'config.kdl')
    write_kdl(config, size)
    log_path = os.path.join(d, 'niri.log')
    niri_log = open(log_path, 'a')
    stop = {'now': False}
    start_time = now()
    niri_crashed = False
    niri_exit_code = 0

    def _stop(_sig, _frm):
        stop['now'] = True

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    niri = None
    try:
        parent_wayland = prod_wayland()
        parent_socket = prod_niri_socket()
        env = child_env(parent_wayland)
        # 别把父进程的 IPC/X 带进去：嵌套 niri 自己开 socket、自己拉 Xwayland
        for k in ('NIRI_SOCKET', 'DISPLAY'):
            env.pop(k, None)
        niri = subprocess.Popen([NIRI, '-c', config], env=env,
                                stdout=niri_log, stderr=subprocess.STDOUT,
                                stdin=subprocess.DEVNULL, start_new_session=True)
        wayland = wait_for(r'listening on Wayland socket: (\S+)', log_path)
        ipc = wait_for(r'IPC listening on: (\S+)', log_path)
        app_display = wait_for(r'listening on X11 socket: (:\d+)', log_path)
        missing = [n for n, v in (('wayland', wayland), ('ipc', ipc), ('x11', app_display)) if not v]
        if missing:
            raise RuntimeError('niri 没起来（缺 %s），日志见 %s/niri.log' % (','.join(missing), d))
        parent_window = None
        if parent_socket:
            deadline = now() + 15
            while now() < deadline:
                parent_window = park_window(parent_socket, niri.pid, PARENT_WORKSPACE, niri_log)
                if parent_window:
                    break
                time.sleep(0.5)
        try:
            version = subprocess.run([NIRI, '--version'], capture_output=True, text=True,
                                     timeout=10).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            version = ''
        doc = {'key': key, 'workspace': args.workspace or '', 'size': size,
               'created_at': now(), 'updated_at': now(),
               'niri_pid': niri.pid,
               'wayland': wayland, 'niri_socket': ipc,
               'app_display': app_display,
               'parent_wayland': parent_wayland, 'parent_socket': parent_socket,
               'parent_workspace': PARENT_WORKSPACE, 'parent_window': parent_window,
               'config': config, 'version': version}
        write_env_files(doc)
        touch_heartbeat(key)
        print('%s 桌面就绪 key=%s wayland=%s x11=%s gpu-parent=%s window=%s' % (
            stamp(), key, wayland, app_display, parent_wayland, parent_window), flush=True)

        last_check = now()
        last_busy_log = 0.0
        while not stop['now']:
            time.sleep(2.0)
            if niri.poll() is not None:
                niri_exit_code = niri.poll()
                print('%s niri 退出（code=%s）' % (stamp(), niri_exit_code), flush=True)
                if not stop['now']:
                    niri_crashed = True
                break
            if now() - last_check < CHECK_INTERVAL:
                continue
            last_check = now()
            try:
                if os.fstat(niri_log.fileno()).st_size > NIRI_LOG_MAX:
                    os.ftruncate(niri_log.fileno(), 0)
            except OSError:
                pass
            hb = os.path.join(d, 'heartbeat')
            try:
                idle = now() - os.path.getmtime(hb)
            except OSError:
                idle = now() - start_time  # 心跳缺失时退回到创建时间，避免永久不回收
            lifetime = now() - start_time
            if lifetime > MAX_LIFETIME:
                windows = window_count(ipc)
                print('%s 达到最大生命周期 %.0f 分钟（窗口 %d 个），收工' % (
                    stamp(), lifetime / 60.0, windows), flush=True)
                break
            if idle <= IDLE_TIMEOUT:
                continue
            windows = window_count(ipc)
            if windows == 0:
                print('%s 空闲 %.0f 分钟且没有窗口，收工' % (stamp(), idle / 60.0), flush=True)
                break
            # 有窗口不无条件保活：每 10 分钟提示一次，到 MAX_LIFETIME 仍会收掉
            if now() - last_busy_log > 600:
                last_busy_log = now()
                print('%s 空闲 %.0f 分钟但有 %d 个窗口，继续保活（最长 %.0f 分钟）' % (
                    stamp(), idle / 60.0, windows, MAX_LIFETIME / 60.0), flush=True)
    except Exception as exc:                       # noqa: BLE001 —— 监督进程要把原因写进日志
        print('%s 失败：%s' % (stamp(), exc), flush=True)
        raise
    finally:
        stop['now'] = True
        if niri is not None:
            # niri 以 start_new_session 起，pid 即进程组：TERM 整组（含 xwayland-satellite /
            # niri-spawnserver 等子进程），6s 不退就 KILL 整组；以前只 terminate niri 本体，
            # 子进程靠 unit cgroup 收尾，手工/异常退出时可能留孤儿。
            try:
                os.killpg(niri.pid, signal.SIGTERM)
            except OSError:
                pass
            try:
                niri.wait(timeout=6)
            except (OSError, subprocess.TimeoutExpired):
                try:
                    os.killpg(niri.pid, signal.SIGKILL)
                except OSError:
                    pass
            deadline = now() + 2.0
            while now() < deadline:
                try:
                    os.killpg(niri.pid, 0)
                except OSError:
                    break
                time.sleep(0.1)
            else:
                try:
                    os.killpg(niri.pid, signal.SIGKILL)
                except OSError:
                    pass
        try:
            doc = read_json(os.path.join(d, 'desk.json')) or {}
            for sock in (doc.get('niri_socket'),):
                if sock and os.path.exists(sock):
                    try:
                        os.unlink(sock)
                    except OSError:
                        pass
            for name in ('env.sh', 'env.json', 'desk.json'):
                try:
                    os.unlink(os.path.join(d, name))
                except OSError:
                    pass
            cleanup_stale_sockets()
        except OSError:
            pass
        niri_log.close()
        print('%s 监督进程结束 key=%s' % (stamp(), key), flush=True)
    if niri_crashed:
        return niri_exit_code if niri_exit_code > 0 else 1
    return 0


# ── CLI 其余部分 ───────────────────────────────────────────────────────────

def cmd_key(args):
    key, root = key_for_cwd(args.cwd)
    print(key)
    return 0


def unit_state(name):
    try:
        res = subprocess.run(['systemctl', '--user', 'show', '-p', 'ActiveState', '--value', name],
                             capture_output=True, text=True, timeout=10)
        return (res.stdout or '').strip()
    except (OSError, subprocess.SubprocessError):
        return ''


def cmd_up(args):
    if args.size and not SIZE_RE.match(args.size):
        sys.stderr.write('非法尺寸 %r（期望 WxH，如 1920x1080）\n' % (args.size,))
        return 2
    key, root = key_for_cwd(args.cwd)
    if args.workspace:
        root = args.workspace
    key = sanitize(args.key or key)
    doc = desk_state(key)
    if doc:
        touch_heartbeat(key)
        if not args.quiet:
            print('已在运行：%s  wayland=%s  x11=%s' % (key, doc['wayland'], doc['app_display']))
        return 0
    prune_old()
    enforce_cap(keep=key)
    os.makedirs(desk_dir(key), exist_ok=True)
    name = unit_name(key)
    subprocess.run(['systemctl', '--user', 'stop', name],
                   capture_output=True, text=True, timeout=15)
    cmd = ['systemd-run', '--user', '--unit', name, '--collect', '--quiet',
           '--description=agent desktop (%s)' % key,
           '-p', 'MemoryHigh=8G',
           '-p', 'MemoryMax=12G',
           '-p', 'CPUQuota=800%',
           '-p', 'TasksMax=4096',
           '-p', 'Restart=on-failure',
           '-p', 'RestartSec=2',
           '-p', 'StartLimitBurst=5',
           '-p', 'StartLimitIntervalSec=60']
    # systemd-run 不继承调用方环境；想换 niri 二进制或空闲阈值时显式递过去。
    for env_key in ('AGENT_DESKTOP_NIRI', 'AGENT_DESKTOP_IDLE'):
        if os.environ.get(env_key):
            cmd.append('--setenv=%s=%s' % (env_key, os.environ[env_key]))
    cmd += [sys.executable, os.path.abspath(__file__), 'supervise', '--key', key,
            '--workspace', root]
    if args.size:
        cmd += ['--size', args.size]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    if res.returncode != 0 and 'already' not in (res.stderr or ''):
        sys.stderr.write('启动失败：%s\n' % ((res.stderr or res.stdout).strip()[:300]))
        return 1
    deadline = now() + 30
    while now() < deadline:
        doc = desk_state(key)
        if doc:
            touch_heartbeat(key)
            if not args.quiet:
                print('已启动：%s  %s  wayland=%s  x11=%s' % (
                    key, root, doc['wayland'], doc['app_display']))
            return 0
        time.sleep(0.2)
    try:
        with open(os.path.join(desk_dir(key), 'niri.log'), 'r', encoding='utf-8',
                  errors='replace') as fh:
            tail = ''.join(fh.readlines()[-6:])
    except OSError:
        tail = ''
    sys.stderr.write('桌面没起来（key=%s），日志尾部：\n%s\n' % (key, tail.strip() or '(空)'))
    return 1


def cmd_env(args):
    key, _root = key_for_cwd(args.cwd)
    key = sanitize(args.key or key)
    doc = desk_state(key)
    if not doc:
        sys.stderr.write('桌面 %s 没在跑（先 up）\n' % key)
        return 1
    print('\n'.join(env_lines(doc)))
    return 0


def cmd_run(args):
    key, _root = key_for_cwd(args.cwd)
    key = sanitize(args.key or key)
    if cmd_up(argparse.Namespace(key=key, cwd=args.cwd, workspace=None, size=None, quiet=True)):
        return 1
    doc = desk_state(key)
    if not doc:
        return 1
    env = dict(os.environ)
    for im_var in ('GTK_IM_MODULE', 'QT_IM_MODULE', 'XMODIFIERS'):
        env.pop(im_var, None)
    env.update({'WAYLAND_DISPLAY': doc['wayland'], 'DISPLAY': doc['app_display'],
                'NIRI_SOCKET': doc['niri_socket'], 'AGENT_DESKTOP': '1',
                'AGENT_DESKTOP_KEY': key, 'XDG_RUNTIME_DIR': RUNTIME})
    try:
        os.execvpe(args.argv[0], args.argv, env)
    except OSError as exc:
        sys.stderr.write('执行失败：%s\n' % exc)
        return 127


def cmd_list(args):
    if not os.path.isdir(ROOT):
        print('还没有 agent 桌面')
        return 0
    rows = []
    for name in sorted(os.listdir(ROOT)):
        doc = read_json(os.path.join(ROOT, name, 'desk.json'))
        if not doc:
            continue
        live = alive(doc.get('niri_pid'))
        rows.append((live, doc))
    if not rows:
        print('还没有 agent 桌面')
        return 0
    for live, doc in rows:
        print('%-4s %-12s %-28s wayland=%-9s x11=%-4s parent=%-4s' % (
            'up' if live else 'dead', doc.get('key'), (doc.get('workspace') or '')[:28],
            doc.get('wayland'), doc.get('app_display'),
            '%s/%s' % (doc.get('parent_wayland'), doc.get('parent_window'))))
    return 0


def cmd_down(args):
    if args.all:
        keys = []
        for name in os.listdir(ROOT) if os.path.isdir(ROOT) else []:
            keys.append(name)
    else:
        keys = [sanitize(args.key)] if args.key else [key_for_cwd(args.cwd)[0]]
    for key in keys:
        subprocess.run(['systemctl', '--user', 'stop', unit_name(key)],
                       capture_output=True, text=True, timeout=30)
        print('已停止 %s' % key)
    return 0


def cmd_prune(args):
    removed = cleanup_stale_sockets()
    prune_old()
    enforce_cap(quiet=args.quiet)
    if removed and not args.quiet:
        print('清掉 %d 个死 socket' % len(removed))
    return 0


def cmd_heartbeat(args):
    key = sanitize(args.key) if args.key else key_for_cwd(args.cwd)[0]
    touch_heartbeat(key)
    return 0


def main(argv):
    ap = argparse.ArgumentParser(description='agent 桌面管理')
    sub = ap.add_subparsers(dest='cmd')
    p = sub.add_parser('key'); p.add_argument('--cwd')
    p.set_defaults(fn=cmd_key)
    p = sub.add_parser('up'); p.add_argument('--key'); p.add_argument('--cwd')
    p.add_argument('--workspace'); p.add_argument('--size'); p.add_argument('-q', '--quiet',
                                                                             action='store_true')
    p.set_defaults(fn=cmd_up)
    p = sub.add_parser('env'); p.add_argument('--key'); p.add_argument('--cwd')
    p.set_defaults(fn=cmd_env)
    p = sub.add_parser('run'); p.add_argument('--key'); p.add_argument('--cwd')
    p.add_argument('argv', nargs=argparse.REMAINDER)
    p.set_defaults(fn=cmd_run)
    p = sub.add_parser('list'); p.set_defaults(fn=cmd_list)
    p = sub.add_parser('down'); p.add_argument('--key'); p.add_argument('--cwd')
    p.add_argument('--all', action='store_true'); p.set_defaults(fn=cmd_down)
    p = sub.add_parser('heartbeat'); p.add_argument('--key'); p.add_argument('--cwd')
    p.set_defaults(fn=cmd_heartbeat)
    p = sub.add_parser('prune'); p.add_argument('-q', '--quiet', action='store_true')
    p.set_defaults(fn=cmd_prune)
    p = sub.add_parser('supervise'); p.add_argument('--key', required=True)
    p.add_argument('--workspace'); p.add_argument('--size'); p.set_defaults(fn=cmd_supervise)
    args = ap.parse_args(argv[1:])
    if not getattr(args, 'fn', None):
        ap.print_help()
        return 2
    if getattr(args, 'argv', None) and args.argv and args.argv[0] == '--':
        args.argv = args.argv[1:]
    return args.fn(args)


if __name__ == '__main__':
    sys.exit(main(sys.argv))
