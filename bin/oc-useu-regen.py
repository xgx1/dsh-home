#!/usr/bin/env python3
'''从 Clash Verge 运行配置里抽出美国节点，生成 opencode 专用出口（127.0.0.1:7898）的 mihomo 配置。

订阅换节点/换端口后跑一次再重启 unit：
  python3 ~/.dsh/bin/oc-useu-regen.py && systemctl --user restart oc-useu-proxy.service
'''
import os, pathlib, yaml

SRC = os.path.expanduser('~/.local/share/io.github.clash-verge-rev.clash-verge-rev/clash-verge.yaml')
DST = pathlib.Path(os.path.expanduser('~/.config/oc-useu/config.yaml'))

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
out = {
    'mixed-port': 7898,
    'bind-address': '127.0.0.1',
    'allow-lan': False,
    'mode': 'rule',
    'log-level': 'warning',
    'ipv6': False,
    'external-controller-unix': os.path.expanduser('~/.config/oc-useu/mihomo.sock'),
    'profile': {'store-selected': True, 'store-fake-ip': False},
    'proxies': proxies,
    'proxy-groups': [{
        'name': 'US',
        'type': 'load-balance',
        'strategy': 'round-robin',
        # 不做健康探测：高并发下探测会把健康节点误判下线，导致流量全压到单节点。
        'proxies': us_names,
    }],
    'rules': ['MATCH,US'],
}
DST.parent.mkdir(parents=True, exist_ok=True)
DST.write_text(yaml.safe_dump(out, allow_unicode=True, sort_keys=False))
os.chmod(DST, 0o600)
print(f'wrote {DST} with {len(proxies)} US nodes')
