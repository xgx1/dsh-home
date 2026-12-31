#!/usr/bin/env python3
# 迁移/改名后，DSH 会话记录里的旧工作目录失效（resume 报 working-directory: directory does not exist）。
# 这个脚本做两件事：
#   --scan   只读列出会话库里工作目录已不可用的路径（按会话数排序）
#   --apply  按下面的 MAP 把旧路径建成指向实际位置的兼容软链（只加软链；已存在别的目录一律跳过）
# 只读扫描用 immutable 打开，不影响在跑的 dsh-web。
import os, sqlite3, json, sys, time, collections

DB = os.path.expanduser("~/.dsh/sessions.db")

# 旧路径 -> 实际位置（2026-12-14 项目集中到 /mnt/Storage 之后的对照表）
MAP = [
 # 2026-12-14 修正：上一版把 vr-quiz / second-sight / ps-tool / template / Moon_VR_TCP /
 # XianXia / lizi-dsh 指向 /mnt/Storage/projects/*，但那次搬迁**根本没发生**——这些项目仍在
 # /home/sx/projects 下。结果建出 8 条悬空软链，凡是工作区指向它们的会话「新建会话」都报
 #   failed to ensure project directory "...": ENOENT ... mkdir（soft link 悬空 → mkdir -p 必 ENOENT）。
 # 现已按实际位置重指；CONVERT 里的 qing-yu 目标也不存在，改指 /home/sx/projects/qing-yu。
 ("/mnt/Video/vr-quiz", "/home/sx/projects/vr-quiz"),
 ("/mnt/Video/PsShowcase", "/mnt/Storage/projects/PsShowcase"),
 ("/mnt/Video/second-sight", "/home/sx/projects/second-sight"),
 ("/mnt/Video2/ps-tool", "/mnt/Storage/projects/System/subprojects/ps-tool"),
 ("/mnt/Video2/template", "/home/sx/projects/template"),
 ("/mnt/Video2/hgame", "/mnt/Storage/projects/hgame"),
 ("/mnt/Video2/Moon_VR_TCP", "/home/sx/projects/Moon_VR_TCP"),
 ("/mnt/Video2/XianXia", "/home/sx/projects/XianXia"),
 ("/mnt/Video2/lizi-dsh", "/home/sx/projects/lizi-ai"),
 ("/mnt/Video2/empty", "/mnt/Storage/tmp/empty-scratch"),
 ("/mnt/Video2/计划", "/mnt/Storage/projects/计划"),
 ("/home/sx/projects/MyAI", "/mnt/Storage/projects-legacy/MyAI"),
 ("/home/sx/projects/MyAI/deepseek-harness", "/mnt/Storage/projects-legacy/MyAI/deepseek-harness"),
 ("/home/sx/projects/hgame", "/mnt/Storage/projects/hgame"),
 ("/home/sx/projects/find-work", "/mnt/Storage/projects/find-work"),
 ("/home/sx/projects/park", "/mnt/Storage/projects/park"),
 ("/home/sx/projects/3dtiles", "/mnt/Storage/projects/3dtiles"),
 ("/home/sx/projects/gitserver", "/mnt/Storage/gitserver"),
 ("/home/sx/projects/plugins", "/mnt/Storage/projects-legacy/plugins"),
 ("/home/sx/projects/PsAI", "/mnt/Storage/projects-legacy/PsAI"),
 ("/home/sx/projects/ps-showcase-new", "/mnt/Storage/projects-legacy/ps-showcase-new"),
 ("/home/sx/projects/hoja", "/mnt/Storage/projects/System/subprojects/hoja"),
]

# 迁移残留的空目录：改名留档后换成软链（不删任何东西）
CONVERT = {
 "/mnt/Video/qing-yu": "/home/sx/projects/qing-yu",
 "/mnt/Video/boundless-immortal-path": "/mnt/Storage/归档/docs-moved-合并-20261129/boundless-immortal-path",
}

def scan():
    con = sqlite3.connect("file:" + DB + "?immutable=1", uri=True)
    bad = collections.Counter()
    n = 0
    for (h,) in con.execute("select header from sessions"):
        n += 1
        cwd = json.loads(h).get("cwd")
        if cwd and not os.path.isdir(cwd):
            bad[cwd] += 1
    con.close()
    print("会话总数 %d，工作目录不可用 %d 条，涉及 %d 个路径" % (n, sum(bad.values()), len(bad)))
    for p, c in bad.most_common():
        mapped = dict(MAP).get(p)
        print("  %4d  %s%s" % (c, p, ("   (MAP 里配了 -> " + mapped + ")") if mapped else ""))
    return sum(bad.values())

def apply(dry):
    ts = time.strftime("%Y%m%d-%H%M%S")
    todo = [(o, n, True) for o, n in CONVERT.items()] + [(o, n, False) for o, n in MAP]
    todo.sort(key=lambda x: x[0].count("/"))
    acted = 0
    for old, new, convert in todo:
        if not os.path.isdir(new):
            print("SKIP     " + old + ": 目标不存在 " + new); continue
        if os.path.islink(old):
            cur = os.path.realpath(old)
            print(("OK       " if cur == os.path.realpath(new) else "MISMATCH ") + old + " -> " + cur); continue
        if os.path.isdir(old):
            if os.path.realpath(old) == os.path.realpath(new):
                print("OK       " + old + " 已解析到 " + new); continue
            if convert:
                aside = old + ".leftover-" + ts
                print("RENAME   " + old + " -> " + aside)
                if not dry: os.rename(old, aside)
            else:
                print("EXISTS   " + old + ": 已存在其它目录，跳过（人工确认）"); continue
        elif os.path.exists(old):
            print("EXISTS-FILE " + old + ": 是文件，跳过"); continue
        print("LINK     " + old + " -> " + new)
        if not dry:
            os.makedirs(os.path.dirname(old), exist_ok=True)
            os.symlink(new, old)
        acted += 1
    print("", flush=True)
    print(("dry-run" if dry else "applied") + ": 新建 %d 条软链" % acted)

args = sys.argv[1:]
if "--scan" in args:
    scan()
elif "--apply" in args or "--dry-run" in args:
    apply(dry="--apply" not in args)
else:
    print(__doc__ or "用法：dsh-cwd-relink.py --scan | --dry-run | --apply")
    print("  --scan     只读列出失效工作目录")
    print("  --dry-run  预演软链动作")
    print("  --apply    真正建软链")