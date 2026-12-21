#!/usr/bin/env python3
'''从 Clash Verge 运行配置里抽出美国节点，生成 opencode 专用出口（127.0.0.1:7898）的 mihomo 配置。

订阅换节点/换端口后跑一次再重启 unit（或 PUT /configs 热重载）：
  python3 ~/.dsh/bin/oc-useu-regen.py && systemctl --user restart oc-useu-proxy.service

2026-12-21：主中转（fqdaisuki/hynode）曾整批 AnyTLS 连接失败，给 US-PRIMARY 加健康检查，
并补一条不经过 fqdaisuki 的独立 US 备用出口（qos.onl VMess）。备用节点凭据不进仓库，
放本地 ~/.config/oc-useu/backup-nodes.yaml（mihomo 代理列表，0600，由用户自行替换）。
'''
import os, pathlib, yaml

SRC = os.path.expanduser('~/.local/share/io.github.clash-verge-rev.clash-verge-rev/clash-verge.yaml')
BACKUP = pathlib.Path(os.path.expanduser('~/.config/oc-useu/backup-nodes.yaml'))
DST = pathlib.Path(os.path.expanduser('~/.config/oc-useu/config.yaml'))
HEALTH_CHECK = {
    'url': 'https://opencode.ai/',
    'interval': 30,
    'timeout': 10000,
    'max-failed-times': 1,
    'lazy': False,
}

cfg = yaml.safe_load(open(SRC))
proxies = [p for p in cfg.get('proxies', []) if isinstance(p, dict) and str(p.get('name', '')).startswith('🇺🇸')]
if not proxies:
    raise SystemExit('clash-verge.yaml 里没找到美国节点，先确认订阅是否换了命名')
# 2026-12-17：专线 SS 节点在并发下频繁 TLS EOF/超时，opencode 改走 anytls 中转节点，
# 4 节点 round-robin 分摊连接（单节点 40+ 长连接会被打满）。
us_names = sorted(
    [p['name'] for p in proxies if '中转' in p['name']]
    or [p['name'] for p in proxies if '专线' in p['name']]
    or [p['name'] for p in proxies],
    key=lambda n: (0 if 'V1' in n else 1, n),
)
existing_names = {p.get('name') for p in cfg.get('proxies', []) if isinstance(p, dict)}
backup_proxies = []
if BACKUP.exists():
    raw = yaml.safe_load(BACKUP.read_text()) or []
    if not isinstance(raw, list):
        raise SystemExit(f'{BACKUP} 必须是 mihomo 代理定义的 YAML 列表')
    for p in raw:
        name = p.get('name') if isinstance(p, dict) else None
        if not name or name in existing_names:
            print(f'skip backup node {name!r}: 缺名字或与当前订阅重名')
            continue
        backup_proxies.append(p)
else:
    print(f'warning: {BACKUP} 不存在，只生成主出口与健康检查（无独立备用）')

# 备用必须和主中转不在同一运营商域名；同域时仍写出但明确警告，避免误以为已独立。
def root_domain(p):
    host = str(p.get('server', '')).split(':', 1)[0].lower()
    return '.'.join(host.split('.')[-2:])
primary_roots = {root_domain(p) for p in proxies if p['name'] in us_names}
for p in backup_proxies:
    if root_domain(p) in primary_roots:
        print(f'warning: backup node {p["name"]!r} 与主中转同域 {root_domain(p)}，不构成独立出口')
backup_names = [p['name'] for p in backup_proxies]

groups = [{
    'name': 'US-PRIMARY',
    'type': 'load-balance',
    'strategy': 'round-robin',
    **HEALTH_CHECK,
    'proxies': us_names,
}]
children = ['US-PRIMARY']
if backup_names:
    groups.append({
        'name': 'US-BACKUP',
        'type': 'load-balance',
        'strategy': 'round-robin',
        **HEALTH_CHECK,
        'proxies': backup_names,
    })
    children.append('US-BACKUP')
groups.append({
    'name': 'US',
    'type': 'fallback',
    **HEALTH_CHECK,
    'proxies': children,
})

out = {
    'mixed-port': 7898,
    'bind-address': '127.0.0.1',
    'allow-lan': False,
    'mode': 'rule',
    'log-level': 'warning',
    'ipv6': False,
    'external-controller-unix': os.path.expanduser('~/.config/oc-useu/mihomo.sock'),
    'profile': {'store-selected': True, 'store-fake-ip': False},
    'proxies': proxies + backup_proxies,
    'proxy-groups': groups,
    'rules': ['MATCH,US'],
}
DST.parent.mkdir(parents=True, exist_ok=True)
DST.write_text(yaml.safe_dump(out, allow_unicode=True, sort_keys=False))
os.chmod(DST, 0o600)
print(f'wrote {DST}: {len(us_names)} primary US nodes + {len(backup_names)} independent backups')
