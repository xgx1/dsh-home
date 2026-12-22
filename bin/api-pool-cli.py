#!/usr/bin/env python3
"""DSH API pool catalog + onboarding registry.

Stores only metadata/evidence in SQLite; API keys/passwords go to
~/.dsh/api-pool/credentials.json (0600). Never print secret values.
"""
import argparse, json, os, re, sqlite3, sys, time, hashlib

HOME = os.path.expanduser("~")
ROOT = os.path.join(HOME, ".dsh", "api-pool")
DB_PATH = os.path.join(ROOT, "pool.db")
CRED_PATH = os.path.join(ROOT, "credentials.json")

# 分层规则（与免费/付费无关，只看模型能力）：
#   auto     = AA Intelligence Index >= 30 且 上下文 >= 500K
#   auto-low = 上下文 < 500K 或 AA < 30（AA < 10 不收；上下文 < 200K 不进任何池）
AUTO_MIN_AA = 30
AUTO_MIN_CTX = 500_000
LOW_MIN_AA = 10
MIN_CTX = 200_000

def model_tier(score, ctx):
    if score is None or score < LOW_MIN_AA:
        return None
    if (ctx or 0) < MIN_CTX:
        return None
    if score >= AUTO_MIN_AA and ctx >= AUTO_MIN_CTX:
        return "auto"
    return "low"

SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY, name TEXT, homepage TEXT, signup_url TEXT, docs_url TEXT,
  console_url TEXT, api_base TEXT, protocol TEXT, auth_type TEXT, free_tier TEXT,
  signup_method TEXT, status TEXT DEFAULT 'candidate', owner TEXT, notes TEXT,
  source TEXT, key_ref TEXT, created_at INTEGER, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS models (
  provider_id TEXT, model_id TEXT, name TEXT, aa_score REAL, context_window INTEGER,
  tier TEXT, verified INTEGER DEFAULT 0, reasoning_mode TEXT, reasoning_param TEXT,
  tool_call INTEGER, source TEXT, notes TEXT, updated_at INTEGER,
  PRIMARY KEY(provider_id, model_id)
);
CREATE TABLE IF NOT EXISTS verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT, provider_id TEXT, model_id TEXT, kind TEXT,
  ok INTEGER, http_status INTEGER, latency_ms INTEGER, detail TEXT, evidence_path TEXT, at INTEGER
);
CREATE TABLE IF NOT EXISTS accounts (
  provider_id TEXT PRIMARY KEY, email TEXT, phone TEXT, password_ref TEXT,
  status TEXT DEFAULT 'pending', notes TEXT, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, provider_id TEXT, action TEXT, detail TEXT, at INTEGER
);
"""

def now(): return int(time.time())
def conn():
    os.makedirs(ROOT, exist_ok=True)
    c = sqlite3.connect(DB_PATH, timeout=30)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA busy_timeout=30000")
    c.executescript(SCHEMA)
    return c

def load_creds():
    if not os.path.exists(CRED_PATH): return {"refs": {}}
    try:
        d = json.load(open(CRED_PATH))
        if not isinstance(d, dict): d = {}
        d.setdefault("refs", {})
        return d
    except Exception as e:
        raise SystemExit("invalid credentials.json: " + str(e))

def save_creds(d):
    os.makedirs(ROOT, exist_ok=True)
    tmp = CRED_PATH + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f: json.dump(d, f, ensure_ascii=False, indent=1)
    os.chmod(tmp, 0o600)
    os.replace(tmp, CRED_PATH)
    os.chmod(CRED_PATH, 0o600)

def sanitize(s):
    return re.sub(r"[^A-Za-z0-9]+", "_", str(s)).strip("_").upper()

def need(c, sql, args=()):
    c.execute(sql, args); c.commit()

def read_stdin_text():
    t = sys.stdin.read()
    return t[:-1] if t.endswith("\n") else t

def cmd_add_provider(a):
    d = json.loads(a.json) if a.json else {}
    d["id"] = a.id or d.get("id")
    if not d["id"]: raise SystemExit("--id or json.id required")
    cols = ["id","name","homepage","signup_url","docs_url","console_url","api_base","protocol","auth_type","free_tier","signup_method","status","owner","notes","source","key_ref"]
    c = conn(); old = c.execute("SELECT * FROM providers WHERE id=?", (d["id"],)).fetchone()
    vals = {k: (d.get(k) if k in d else (old[k] if old else None)) for k in cols}
    vals["name"] = vals["name"] or vals["id"]; vals["status"] = vals["status"] or "candidate"
    vals["created_at"] = old["created_at"] if old else now(); vals["updated_at"] = now()
    c.execute("INSERT INTO providers (" + ",".join(cols+["created_at","updated_at"]) + ") VALUES (" + ",".join("?" for _ in cols+["created_at","updated_at"]) + ") ON CONFLICT(id) DO UPDATE SET " + ",".join(k+"=excluded."+k for k in cols if k!="id") + ",updated_at=excluded.updated_at", [vals[k] for k in cols+["created_at","updated_at"]])
    c.execute("INSERT INTO events(provider_id,action,detail,at) VALUES (?,?,?,?)", (d["id"],"provider_upsert",json.dumps({k:d[k] for k in d if k not in ("api_key","password","secret")},ensure_ascii=False)[:1000],now()))
    c.commit()
    print(json.dumps({"ok":True,"id":d["id"],"status":vals["status"]}))

def cmd_add_model(a):
    c = conn()
    d = json.loads(a.json) if a.json else {}
    pid = a.provider or d.get("provider_id"); mid = a.model or d.get("model_id")
    if not pid or not mid: raise SystemExit("--provider and --model required")
    if not c.execute("SELECT 1 FROM providers WHERE id=?",(pid,)).fetchone():
        raise SystemExit("unknown provider " + pid)
    old = c.execute("SELECT * FROM models WHERE provider_id=? AND model_id=?",(pid,mid)).fetchone()
    # 更新已有模型时，未传入的 aa_score/context/name 保留旧值，不要把能力元数据抹成 NULL
    if a.aa_score is not None: score = a.aa_score
    elif "aa_score" in d: score = d.get("aa_score")
    else: score = old["aa_score"] if old else None
    if a.context is not None: ctx = a.context
    elif "context_window" in d: ctx = d.get("context_window")
    else: ctx = old["context_window"] if old else None
    tier = model_tier(score, ctx)
    vals = {"provider_id":pid,"model_id":mid,"name":a.name or d.get("name") or (old["name"] if old else mid),"aa_score":score,"context_window":ctx,"tier":tier,
            "verified": (a.verified if a.verified is not None else d.get("verified", old["verified"] if old else 0)),
            "reasoning_mode": d.get("reasoning_mode") or (old["reasoning_mode"] if old else None),
            "reasoning_param": d.get("reasoning_param") or (old["reasoning_param"] if old else None),
            "tool_call": d.get("tool_call") if "tool_call" in d else (old["tool_call"] if old else None),
            "source": d.get("source") or (old["source"] if old else None),"notes": d.get("notes") if "notes" in d else (old["notes"] if old else None),"updated_at":now()}
    c.execute("INSERT INTO models(provider_id,model_id,name,aa_score,context_window,tier,verified,reasoning_mode,reasoning_param,tool_call,source,notes,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(provider_id,model_id) DO UPDATE SET name=excluded.name,aa_score=excluded.aa_score,context_window=excluded.context_window,tier=excluded.tier,verified=excluded.verified,reasoning_mode=excluded.reasoning_mode,reasoning_param=excluded.reasoning_param,tool_call=excluded.tool_call,source=excluded.source,notes=excluded.notes,updated_at=excluded.updated_at", [vals[k] for k in ["provider_id","model_id","name","aa_score","context_window","tier","verified","reasoning_mode","reasoning_param","tool_call","source","notes","updated_at"]])
    c.commit(); print(json.dumps({"ok":True,"provider":pid,"model":mid,"tier":tier,"verified":vals["verified"]}))

def cmd_set_key(a):
    c=conn(); row=c.execute("SELECT * FROM providers WHERE id=?",(a.provider,)).fetchone()
    if not row: raise SystemExit("unknown provider " + a.provider)
    secret = read_stdin_text().strip()
    if not secret: raise SystemExit("empty key on stdin")
    ref = a.ref or row["key_ref"] or ("POOL_" + sanitize(a.provider) + "_KEY")
    cr = load_creds(); cr["refs"][ref] = secret; save_creds(cr)
    c.execute("UPDATE providers SET key_ref=?, updated_at=? WHERE id=?", (ref, now(), a.provider)); c.commit()
    print(json.dumps({"ok":True,"provider":a.provider,"key_ref":ref}))

def cmd_set_secret(a):
    if not re.match(r"^[A-Za-z0-9_./-]+$", a.name): raise SystemExit("bad secret name")
    secret=read_stdin_text()
    cr=load_creds(); cr["refs"][a.name]=secret; save_creds(cr)
    print(json.dumps({"ok":True,"ref":a.name}))

def cmd_record(a):
    c=conn(); detail=a.detail or ""
    c.execute("INSERT INTO verifications(provider_id,model_id,kind,ok,http_status,latency_ms,detail,evidence_path,at) VALUES (?,?,?,?,?,?,?,?,?)", (a.provider,a.model or "",a.kind,1 if a.ok else 0,a.http_status,a.latency_ms,detail[:2000],a.evidence,now()))
    if a.kind == "e2e" and a.ok:
        if a.model: c.execute("UPDATE models SET verified=1,updated_at=? WHERE provider_id=? AND model_id=?",(now(),a.provider,a.model))
        c.execute("UPDATE providers SET status='verified',updated_at=? WHERE id=?",(now(),a.provider))
    elif a.kind == "e2e" and not a.ok:
        # don't downgrade providers that have another verified model
        has=c.execute("SELECT 1 FROM models WHERE provider_id=? AND verified=1",(a.provider,)).fetchone()
        if not has: c.execute("UPDATE providers SET status='failed',updated_at=? WHERE id=? AND status!='verified'",(now(),a.provider))
    c.execute("INSERT INTO events(provider_id,action,detail,at) VALUES (?,?,?,?)",(a.provider,"verify_"+a.kind,detail[:1000],now()))
    c.commit(); print(json.dumps({"ok":True,"recorded":True}))

def cmd_account(a):
    c=conn(); d=json.loads(a.json) if a.json else {}
    pid=a.provider or d.get("provider_id")
    if not pid: raise SystemExit("--provider required")
    old=c.execute("SELECT * FROM accounts WHERE provider_id=?",(pid,)).fetchone()
    vals={"provider_id":pid,"email":d.get("email", old["email"] if old else None),"phone":d.get("phone", old["phone"] if old else None),"password_ref":d.get("password_ref", old["password_ref"] if old else None),"status":d.get("status", old["status"] if old else "pending"),"notes":d.get("notes", old["notes"] if old else None),"updated_at":now()}
    c.execute("INSERT INTO accounts(provider_id,email,phone,password_ref,status,notes,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(provider_id) DO UPDATE SET email=excluded.email,phone=excluded.phone,password_ref=excluded.password_ref,status=excluded.status,notes=excluded.notes,updated_at=excluded.updated_at", [vals[k] for k in ["provider_id","email","phone","password_ref","status","notes","updated_at"]])
    c.commit(); print(json.dumps({"ok":True,"provider":pid}))

def cmd_list(a):
    c=conn(); q="SELECT p.*, (SELECT COUNT(*) FROM models m WHERE m.provider_id=p.id AND m.verified=1) AS verified_models FROM providers p"
    args=[]; where=[]
    if a.status: where.append("p.status=?"); args.append(a.status)
    if a.q: where.append("(p.id LIKE ? OR p.name LIKE ?)"); args += ["%"+a.q+"%","%"+a.q+"%"]
    if where: q += " WHERE " + " AND ".join(where)
    q += " ORDER BY p.id LIMIT ?"; args.append(a.limit)
    rows=[dict(r) for r in c.execute(q,args).fetchall()]
    if a.json: print(json.dumps(rows,ensure_ascii=False,indent=1))
    else:
        for r in rows: print(r["id"],"|",r["status"],"|",r["protocol"],"|",r["api_base"],"| models verified",r["verified_models"])

def cmd_status(a):
    c=conn()
    prov={r[0]:r[1] for r in c.execute("SELECT status,COUNT(*) FROM providers GROUP BY status")}
    tiers=[dict(r) for r in c.execute("SELECT COALESCE(tier,'none') tier, verified, COUNT(*) n FROM models GROUP BY tier, verified")]
    total=c.execute("SELECT COUNT(*) FROM providers").fetchone()[0]
    verified=c.execute("SELECT COUNT(DISTINCT provider_id) FROM models WHERE verified=1 AND aa_score>=? AND COALESCE(context_window,0)>=?",(LOW_MIN_AA,MIN_CTX)).fetchone()[0]
    high=c.execute("SELECT COUNT(DISTINCT provider_id) FROM models WHERE verified=1 AND aa_score>=? AND COALESCE(context_window,0)>=?",(AUTO_MIN_AA,AUTO_MIN_CTX)).fetchone()[0]
    low=c.execute("SELECT COUNT(DISTINCT provider_id) FROM models WHERE verified=1 AND aa_score>=? AND COALESCE(context_window,0)>=? AND (aa_score<? OR COALESCE(context_window,0)<?)",(LOW_MIN_AA,MIN_CTX,AUTO_MIN_AA,AUTO_MIN_CTX)).fetchone()[0]
    out={"providers_total":total,"providers_by_status":prov,"verified_eligible_providers":verified,"verified_high_providers":high,"verified_low_providers":low,"tiers":tiers,"db":DB_PATH}
    print(json.dumps(out,ensure_ascii=False,indent=1))

def cmd_export(a):
    c=conn()
    high=[]; low=[]
    # 基础配置（auto-router.json）里已有的 (baseURL, model, keyRef) 不重复导出：
    # 同一账号/模型重复进池会把并发上限翻倍（例：sensenova 的 sns 池并发 1）。
    base_path=os.environ.get("AUTO_ROUTER_CONFIG") or os.path.join(HOME,".dsh","bin","auto-router.json")
    existing=set()
    try:
        base=json.load(open(base_path))
        for p in (base.get("pools") or {}).values():
            for m in (p.get("members") or []):
                if m.get("baseURL") and m.get("model"):
                    existing.add(((m["baseURL"] or "").rstrip("/"), m["model"], m.get("keyRef") or None))
    except Exception:
        pass
    q="""SELECT m.*, p.name AS pname, p.api_base, p.key_ref, p.status, p.auth_type FROM models m JOIN providers p ON p.id=m.provider_id
         WHERE m.verified=1 AND m.aa_score>=? AND COALESCE(m.context_window,0)>=? AND p.status IN ('verified','active')
         ORDER BY m.aa_score DESC"""
    # 2026-12-22 用户口径：免费池只留 Google（google-ai-studio），其余免费 provider 成功率低、拖累整体。
    FREE_TIER_PROVIDERS={"google-ai-studio"}
    for r in c.execute(q, (LOW_MIN_AA, MIN_CTX)).fetchall():
        if r["provider_id"] not in FREE_TIER_PROVIDERS: continue
        if not r["api_base"]: continue
        if (r["api_base"].rstrip("/"), r["model_id"], r["key_ref"] or None) in existing: continue
        item={"id": (r["provider_id"]+"--"+sanitize(r["model_id"])).lower(), "label": r["pname"] or r["provider_id"], "baseURL": r["api_base"], "model": r["model_id"],
              "aaScore": r["aa_score"], "contextWindow": r["context_window"], "maxConcurrent": a.default_concurrency,
              "reasoningEffort": r["reasoning_mode"] or "max"}
        if r["key_ref"]: item["keyRef"]=r["key_ref"]
        else:
            item["noAuth"]=True
            if r["auth_type"]=="none": item["omitAuth"]=True  # 匿名端口带 Authorization 会 403
        if r["reasoning_param"]: item["reasoningParam"]=r["reasoning_param"]
        if r["provider_id"]=="google-ai-studio":
            item["dropBody"]=["store"]  # Gemini OpenAI 兼容层不认 store 字段
            item["rejectToolHistory"]=True  # 带工具历史（缺 thought_signature）会被 Gemini OpenAI 兼容层 400
        if model_tier(r["aa_score"], r["context_window"])=="auto": high.append(item)
        else: low.append(item)
    high_label="Auto 池（AA≥30 且上下文≥500K）"
    low_label="Low 池（上下文<500K 或 AA<30）"
    cfg={"generatedAt":now(),"pools":{"free-high":{"label":high_label,"maxConcurrent":a.default_concurrency*max(1,len(high)),"members":high},"free-low":{"label":low_label,"maxConcurrent":a.default_concurrency*max(1,len(low)),"members":low}}}
    path=os.path.join(HOME,".dsh","bin","auto-router.pools.json") if not a.out else a.out
    tmp=path+".tmp"; json.dump(cfg,open(tmp,"w"),ensure_ascii=False,indent=1); os.replace(tmp,path)
    print(json.dumps({"ok":True,"path":path,"high_models":len(high),"low_models":len(low)}))
    # status summary to stderr-free stdout? separate stats line
    c.execute("INSERT INTO events(provider_id,action,detail,at) VALUES ('*','export',?,?)",(json.dumps({"high":len(high),"low":len(low)}),now())); c.commit()

def cmd_import_seed(a):
    # seed from models.dev JSON and AA score JSON; metadata only
    md=json.load(open(a.modelsdev))
    aa=json.load(open(a.aa))
    def norm(s):
        s=(s or "").lower().replace("_"," ").replace("-"," ")
        s=re.sub(r"\s+"," ",s).strip()
        return s
    # AA best score by normalized base name, strip parentheticals & suffix words
    def base(s):
        s=re.sub(r"\([^)]*\)","",norm(s)).strip()
        return s
    aa_by={}
    for x in aa:
        if x.get("score") is None: continue
        for k in {base(x.get("name")), base(x.get("shortName")), base(x.get("slug"))}:
            if k: aa_by[k]=max(aa_by.get(k,0), x["score"])
    c=conn(); n_p=0; n_m=0
    # include all providers with zero priced models, plus known ones mentioned in notes
    for pid,pr in md.items():
        models=[]
        for mid,m in (pr.get("models") or {}).items():
            cost=m.get("cost") or {}
            if str(cost.get("input"))=="0" and str(cost.get("output"))=="0": models.append((mid,m))
        if not models: continue
        api=pr.get("api") or ""
        # skip local-only providers
        if "127.0.0.1" in api or "localhost" in api: continue
        key = pid
        c.execute("INSERT INTO providers(id,name,homepage,signup_url,docs_url,api_base,protocol,auth_type,free_tier,status,source,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=COALESCE(NULLIF(excluded.name,''),providers.name),homepage=COALESCE(NULLIF(excluded.homepage,''),providers.homepage),docs_url=COALESCE(NULLIF(excluded.docs_url,''),providers.docs_url),api_base=COALESCE(NULLIF(excluded.api_base,''),providers.api_base),protocol=COALESCE(NULLIF(excluded.protocol,''),providers.protocol),source=excluded.source,updated_at=excluded.updated_at",(key,pr.get("name") or pid,pr.get("doc") or "",pr.get("doc") or "",pr.get("doc") or "",api,"openai-compatible" if api else "", "api_key", "free-model", "candidate","models.dev",now(),now()))
        n_p+=1
        for mid,m in models:
            sc=aa_by.get(base(m.get("name")),"")
            my=aa_by.get(base(mid),"")
            sc=max([v for v in [sc,my] if isinstance(v,(int,float))], default=None)
            lim=(m.get("limit") or {}).get("context") or 0
            tier=model_tier(sc, lim)
            c.execute("INSERT INTO models(provider_id,model_id,name,aa_score,context_window,tier,verified,reasoning_mode,reasoning_param,tool_call,source,notes,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(provider_id,model_id) DO UPDATE SET name=excluded.name,aa_score=COALESCE(excluded.aa_score,models.aa_score),context_window=excluded.context_window,tier=COALESCE(excluded.tier,models.tier),tool_call=excluded.tool_call,source=excluded.source,updated_at=excluded.updated_at",(key,mid,m.get("name") or mid,sc,lim,tier,0,"max",None,1 if m.get("tool_call") else 0,"models.dev",None,now()))
            n_m+=1
    c.commit(); print(json.dumps({"ok":True,"providers":n_p,"models":n_m}))

def main():
    p=argparse.ArgumentParser()
    sp=p.add_subparsers(dest="cmd",required=True)
    for name in ["list","status"]: sp.add_parser(name)
    sp.add_parser("export")
    for name in ["add-provider","add-model","record","account"]: sp.add_parser(name)
    sp.add_parser("set-key"); sp.add_parser("set-secret"); sp.add_parser("import-seed")
    a=p.parse_args()
    if a.cmd=="status": cmd_status(a); return
    if a.cmd=="list":
        a.status=None; a.q=None; a.limit=100; a.json=False; cmd_list(a); return
    if a.cmd=="export":
        a.default_concurrency=10; a.out=None; cmd_export(a); return
    if a.cmd=="set-key":
        a.provider=a.provider; a.ref=a.ref; cmd_set_key(a); return
    if a.cmd=="set-secret": cmd_set_secret(a); return
    if a.cmd=="record": cmd_record(a); return
    if a.cmd=="account": cmd_account(a); return
    if a.cmd=="add-provider": cmd_add_provider(a); return
    if a.cmd=="add-model": cmd_add_model(a); return
    if a.cmd=="import-seed": cmd_import_seed(a); return

if __name__=="__main__":
    # simple manual parser for reliability with many flags
    import argparse
    ap=argparse.ArgumentParser()
    ap.add_argument("cmd")
    for f in ["id","json","provider","model","name","aa_score","context","verified","detail","kind","ok","http_status","latency_ms","evidence","ref","modelsdev","aa","out","status","q","limit","homepage","signup_url","docs_url","console_url","api_base","protocol","auth_type","free_tier","signup_method","owner","notes","source","key_ref","tool_call"]:
        # README 用的是 kebab-case（--aa-score / --api-base），同时兼容下划线写法
        names = ["--"+f]
        if "_" in f: names.append("--"+f.replace("_","-"))
        ap.add_argument(*names, dest=f)
    a=ap.parse_args()
    if a.cmd=="status": cmd_status(a)
    elif a.cmd=="list":
        a.status=a.status or None; a.q=a.q or None; a.limit=int(a.limit or 100); a.json=True; cmd_list(a)
    elif a.cmd=="export": a.default_concurrency=10; a.out=a.out or None; cmd_export(a)
    elif a.cmd=="set-key": cmd_set_key(a)
    elif a.cmd=="set-secret": cmd_set_secret(a)
    elif a.cmd=="record":
        a.ok = str(a.ok).lower() in ("1","true","yes"); a.http_status=int(a.http_status) if a.http_status else None; a.latency_ms=int(a.latency_ms) if a.latency_ms else None; cmd_record(a)
    elif a.cmd=="account": cmd_account(a)
    elif a.cmd=="add-provider":
        if not a.json:
            d={k:getattr(a,k) for k in ["name","homepage","signup_url","docs_url","console_url","api_base","protocol","auth_type","free_tier","signup_method","owner","notes","source","key_ref"] if getattr(a,k) is not None}
            a.json=json.dumps({"id":a.id,**d},ensure_ascii=False)
        cmd_add_provider(a)
    elif a.cmd=="add-model":
        a.aa_score=float(a.aa_score) if a.aa_score is not None else None; a.context=int(a.context) if a.context else None; a.verified=int(a.verified) if a.verified is not None else None; cmd_add_model(a)
    elif a.cmd=="import-seed": cmd_import_seed(a)
    else: raise SystemExit("unknown command "+a.cmd)
