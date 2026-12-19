#!/usr/bin/env python3
"""一次性邮箱（mail.tm）：new / inbox / wait / code。用于注册免费 API 账号时收验证码。
用法:
  temp-mail.py new [--json]           创建邮箱账号并存入 ~/.dsh/api-pool/tempmail.json，打印地址
  temp-mail.py inbox [--limit 5]      列出最新邮件
  temp-mail.py wait [--timeout 120] [--from SUBSTR]  等新邮件到来自动打印正文
  temp-mail.py code [--timeout 120]   等新邮件并抽取 4-8 位验证码
"""
import json, os, sys, time, urllib.request, urllib.error, re
HOME = os.path.expanduser('~')
STATE = os.path.join(HOME, '.dsh', 'api-pool', 'tempmail.json')
API = 'https://api.mail.tm'
UA = 'DSH-API-Pool-Test/1.0'

def req(path, method='GET', data=None, token=None, timeout=30):
    h = {'User-Agent': UA, 'Accept': 'application/json'}
    if token: h['Authorization'] = 'Bearer ' + token
    body = None
    if data is not None:
        h['Content-Type'] = 'application/json'
        body = json.dumps(data).encode()
    r = urllib.request.Request(API + path, data=body, headers=h, method=method)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            txt = resp.read().decode('utf-8', 'replace')
            try: return resp.status, json.loads(txt)
            except Exception: return resp.status, txt
    except urllib.error.HTTPError as e:
        txt = e.read().decode('utf-8', 'replace')
        try: return e.code, json.loads(txt)
        except Exception: return e.code, txt

def login(addr, pwd):
    st, d = req('/token', 'POST', {'address': addr, 'password': pwd})
    if st == 200 and isinstance(d, dict) and d.get('token'): return d['token'], d['id']
    return None, None

def load():
    if os.path.exists(STATE): return json.load(open(STATE))
    return []

def save(lst):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    os.chmod(STATE, 0o600) if os.path.exists(STATE) else None
    with open(STATE, 'w') as f: json.dump(lst, f, indent=1)
    os.chmod(STATE, 0o600)

def cmd_new(args):
    st, d = req('/domains')
    dom = None
    if isinstance(d, list) and d: dom = d[0].get('domain')
    elif isinstance(d, dict) and d.get('hydra:member'): dom = d['hydra:member'][0]['domain']
    if not dom: print('no domain', d); return 1
    name = 'ds' + str(int(time.time())) + ''.join(chr(97 + (int(time.time()*1000) % 26)) for _ in range(4))
    addr = name + '@' + dom; pwd = 'Pw-' + os.urandom(8).hex()
    st, d = req('/accounts', 'POST', {'address': addr, 'password': pwd})
    if st not in (200, 201): print('create failed', st, d); return 1
    tok, uid = login(addr, pwd)
    lst = load(); lst.append({'address': addr, 'password': pwd, 'id': uid, 'created': time.strftime('%Y-%m-%d %H:%M:%S')}); save(lst)
    print(addr)
    return 0

def api_for(account):
    tok, uid = login(account['address'], account['password'])
    return tok, uid

def list_msgs(tok):
    st, d = req('/messages', token=tok)
    if st != 200 or not isinstance(d, dict): return []
    return d.get('hydra:member') or []

def msg_body(tok, mid):
    st, d = req('/messages/' + mid, token=tok)
    if st != 200: return ''
    parts = []
    for k in ('text', 'html'):
        v = d.get(k)
        if isinstance(v, list): v = '\n'.join(str(x) for x in v)
        if v: parts.append(str(v))
    return '\n'.join(parts)

def cmd_inbox(args):
    accs = load()
    if not accs: print('no mailbox; run new first'); return 1
    acc = accs[-1]; tok, _ = api_for(acc)
    if not tok: print('login failed for', acc['address']); return 1
    msgs = list_msgs(tok)
    lim = 5
    for i, a in enumerate(args):
        if a == '--limit' and i+1 < len(args): lim = int(args[i+1])
    for m in msgs[:lim]:
        print('---', m.get('from', {}).get('address'), '|', m.get('subject'), '|', m.get('createdAt'))
        print(msg_body(tok, m['id'])[:2000])
    return 0

def wait_mail(timeout=120, from_sub=None, code=False, acc=None):
    accs = load()
    if not accs: print('no mailbox'); return 1
    acc = acc or accs[-1]
    tok, _ = api_for(acc)
    if not tok: print('login failed'); return 1
    seen = {m['id'] for m in list_msgs(tok)}
    t0 = time.time()
    while time.time() - t0 < timeout:
        for m in list_msgs(tok):
            if m['id'] in seen: continue
            if from_sub and from_sub.lower() not in json.dumps(m).lower(): continue
            body = msg_body(tok, m['id'])
            print('FROM', m.get('from', {}).get('address'), 'SUBJ', m.get('subject'))
            print(body[:6000])
            if code:
                nums = re.findall(r'\b\d{4,8}\b', body + ' ' + (m.get('subject') or ''))
                print('CODES', nums[:5])
            return 0
        time.sleep(3)
    print('timeout waiting for mail'); return 1

def main():
    if len(sys.argv) < 2: print(__doc__); return 1
    cmd = sys.argv[1]; args = sys.argv[2:]
    if cmd == 'new': return cmd_new(args)
    if cmd == 'inbox': return cmd_inbox(args)
    if cmd in ('wait', 'code'):
        to = 120; frm = None
        for i, a in enumerate(args):
            if a == '--timeout' and i+1 < len(args): to = int(args[i+1])
            if a == '--from' and i+1 < len(args): frm = args[i+1]
        return wait_mail(timeout=to, from_sub=frm, code=(cmd == 'code'))
    print('unknown cmd'); return 1

if __name__ == '__main__': sys.exit(main())