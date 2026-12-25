#!/usr/bin/env python3
"""End-to-end verifier for an API pool provider/model.

Tests: non-stream chat, structured JSON task, streaming chat. Requires all to
pass before marking model+provider verified. Saves evidence under
~/.dsh/api-pool/evidence/ and never logs the API key.
"""
import argparse, json, os, sqlite3, sys, time, urllib.request, urllib.error, re, yaml
from datetime import datetime, timezone

HOME=os.path.expanduser("~")
ROOT=os.path.join(HOME,".dsh","api-pool")
DB=os.path.join(ROOT,"pool.db")
EV=os.path.join(ROOT,"evidence")
MAIN_CRED=os.path.join(HOME,".dsh",".credentials.yaml")
EXTRA_CRED=os.path.join(ROOT,"credentials.json")

def load_key(ref):
    if not ref: return None
    try:
        d=yaml.safe_load(open(MAIN_CRED))
        v=(d.get("refs") or {}).get(ref)
        if isinstance(v,str) and v: return v
    except Exception: pass
    try:
        d=json.load(open(EXTRA_CRED)); v=(d.get("refs") or {}).get(ref)
        if isinstance(v,str) and v: return v
    except Exception: pass
    return None

def req_chat(base, key, payload, stream=False, timeout=120, retries=2, extra_headers=None):
    headers={"Content-Type":"application/json","User-Agent":"DSH-API-Pool/1.0"}
    if key: headers["Authorization"]="Bearer "+key
    if extra_headers: headers.update(extra_headers)
    body=json.dumps(payload).encode()
    t0=time.time()
    for attempt in range(retries+1):
        req=urllib.request.Request(base.rstrip("/")+"/chat/completions",data=body,headers=headers,method="POST")
        try:
            r=urllib.request.urlopen(req,timeout=timeout)
            return r, time.time()-t0
        except urllib.error.HTTPError as e:
            try: detail=e.read().decode(errors="replace")[:1000]
            except Exception: detail=""
            # 上游排队/限流类瞬时错误重试，其余直接报错
            if e.code in (429,502,503,504) and attempt<retries:
                time.sleep(5*(attempt+1)); continue
            raise RuntimeError(f"HTTP {e.code}: {detail}") from None

def parse_nonstream(raw):
    d=json.loads(raw)
    ch=(d.get("choices") or [{}])[0]
    msg=ch.get("message") or {}
    content=msg.get("content")
    if isinstance(content,list):
        content="".join(str(x.get("text","")) for x in content if isinstance(x,dict))
    return d, str(content or ""), str(msg.get("reasoning_content") or msg.get("reasoning") or "")

def must_json(content):
    s=content.strip()
    m=re.search(r"{.*}", s, re.S)
    if not m: return None
    try: return json.loads(m.group(0))
    except Exception:
        try: return json.loads(m.group(0).replace("'",'"'))
        except Exception: return None

def run_one(provider, model, base, key, effort, timeout, record=True, extra_headers=None, extra_body=None, temperature=0):
    out={"provider":provider,"model":model,"base":base,"effort":effort,"tests":{},"ok":False,"at":datetime.now(timezone.utc).isoformat()}
    if not base or not model:
        out["error"]="missing base/model"; return out
    def payload(msgs, max_tokens=8192, stream=False, effort_value=None):
        p={"model":model,"messages":msgs,"stream":stream,"max_tokens":max_tokens,"temperature":temperature}
        ev=effort_value if effort_value is not None else effort
        if ev: p["reasoning_effort"]=ev
        if extra_body: p.update(extra_body)
        return p
    # 1. non-stream basic exact-answer（必须用请求的思考档位通过，不降档）
    ev=effort or None
    try:
        r,dt=req_chat(base,key,payload([{"role":"user","content":"What is 17*23? Reply with just the number."}],2048,False,ev),timeout=timeout,extra_headers=extra_headers)
        d,c,rc=parse_nonstream(r.read().decode(errors="replace"))
        ok=("391" in c)
        out["tests"]["basic"]={"ok":ok,"http":r.status,"dt":round(dt,2),"content":c[:200],"reasoning_len":len(rc),"usage":d.get("usage"),"effort_sent":ev}
        if ok: out["effort_accepted"]=ev
    except Exception as e:
        out["tests"]["basic"]={"ok":False,"error":str(e)[:600],"effort_sent":ev}
    # 2. JSON/normal processing
    try:
        ev=out.get("effort_accepted") or effort
        r,dt=req_chat(base,key,payload([{"role":"user","content":"Return only a JSON object with keys sum (17*23) and ok (boolean true). No prose."}],2048,False,ev),timeout=timeout,extra_headers=extra_headers)
        d,c,rc=parse_nonstream(r.read().decode(errors="replace"))
        j=must_json(c)
        s_val=str(j.get("sum")) if isinstance(j,dict) else ""
        ok=bool(j and s_val=="391" and j.get("ok") is True)
        out["tests"]["json"]={"ok":ok,"http":r.status,"dt":round(dt,2),"content":c[:200],"parsed":j}
    except Exception as e:
        out["tests"]["json"]={"ok":False,"error":str(e)[:600]}
    # 3. streaming
    try:
        ev=out.get("effort_accepted") or effort
        r,dt=req_chat(base,key,payload([{"role":"user","content":"Reply with exactly OK."}],2048,True,ev),timeout=timeout,extra_headers=extra_headers)
        got_content=""; chunks=0; saw_done=False; saw_reason=False
        for rawline in r:
            line=rawline.decode(errors="replace").strip()
            if not line.startswith("data:"): continue
            data=line[5:].strip()
            if data=="[DONE]": saw_done=True; break
            try: j=json.loads(data)
            except Exception: continue
            chunks+=1
            for ch in (j.get("choices") or []):
                delta=ch.get("delta") or {}
                if delta.get("content"): got_content+=str(delta["content"])
                if delta.get("reasoning_content") or delta.get("reasoning"): saw_reason=True
        ok=("OK" in got_content.upper()) and chunks>0
        out["tests"]["stream"]={"ok":ok,"http":r.status,"dt":round(dt,2),"chunks":chunks,"content":got_content[:200],"reasoning":saw_reason,"done":saw_done}
    except Exception as e:
        out["tests"]["stream"]={"ok":False,"error":str(e)[:600]}
    out["ok"]=all(v.get("ok") for v in out["tests"].values()) and set(out["tests"].keys())=={"basic","json","stream"}
    os.makedirs(EV,exist_ok=True)
    ev_name=re.sub(r"[^A-Za-z0-9_.-]","_",provider+"_"+model+"_"+datetime.now().strftime("%Y%m%d_%H%M%S"))+".json"
    ev_path=os.path.join(EV,ev_name)
    with open(ev_path,"w") as f: json.dump(out,f,ensure_ascii=False,indent=1)
    os.chmod(ev_path,0o600)
    out["evidence_path"]=ev_path
    if record:
        c=sqlite3.connect(DB,timeout=30); c.execute("PRAGMA busy_timeout=30000")
        ts=int(time.time())
        for kind,res in out["tests"].items():
            c.execute("INSERT INTO verifications(provider_id,model_id,kind,ok,http_status,latency_ms,detail,evidence_path,at) VALUES (?,?,?,?,?,?,?,?,?)",(provider,model,kind,1 if res.get("ok") else 0,res.get("http"),int((res.get("dt") or 0)*1000),json.dumps(res,ensure_ascii=False)[:1500],ev_path,ts))
        if out["ok"]:
            exists=c.execute("SELECT 1 FROM models WHERE provider_id=? AND model_id=?",(provider,model)).fetchone()
            if not exists:
                # 未先 add-model 就测试：补一行无能元数据的占位，避免 UPDATE 静默落空
                c.execute("INSERT INTO models(provider_id,model_id,name,verified,reasoning_mode,source,updated_at) VALUES (?,?,?,0,?,'e2e',?)",(provider,model,model,"high",ts))
            c.execute("UPDATE models SET verified=1,reasoning_mode=?,updated_at=? WHERE provider_id=? AND model_id=?",(out.get("effort_accepted") or effort or "high",ts,provider,model))
            c.execute("UPDATE providers SET status='verified', updated_at=? WHERE id=?",(ts,provider))
        else:
            has=c.execute("SELECT 1 FROM models WHERE provider_id=? AND verified=1",(provider,)).fetchone()
            if not has: c.execute("UPDATE providers SET status='failed',updated_at=? WHERE id=? AND status!='verified'",(ts,provider))
        c.execute("INSERT INTO events(provider_id,action,detail,at) VALUES (?,?,?,?)",(provider,"e2e",json.dumps({"model":model,"ok":out["ok"],"effort":out.get("effort_accepted")},ensure_ascii=False),ts))
        c.commit(); c.close()
    return out

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--provider",required=True); ap.add_argument("--model",required=True); ap.add_argument("--base",required=True)
    ap.add_argument("--key-ref"); ap.add_argument("--effort",default="high"); ap.add_argument("--timeout",type=int,default=240)
    ap.add_argument("--no-record",action="store_true")
    ap.add_argument("--header",action="append",default=[],help="extra HTTP header as 'Name: value'; repeatable")
    ap.add_argument("--extra-body",default="",help="JSON object merged into every request payload")
    ap.add_argument("--temperature",type=float,default=0,help="request temperature (default 0; some models only accept 1)")
    a=ap.parse_args()
    # provider 必须先在 api-pool-cli.py add-provider 登记，否则记录会静默落空/无法导出
    try:
        c=sqlite3.connect(DB,timeout=30)
        if not c.execute("SELECT 1 FROM providers WHERE id=?",(a.provider,)).fetchone():
            print(json.dumps({"ok":False,"error":"unknown provider "+a.provider+"; run add-provider first"},ensure_ascii=False)); sys.exit(2)
        c.close()
    except sqlite3.Error as e:
        print(json.dumps({"ok":False,"error":"db error: "+str(e)},ensure_ascii=False)); sys.exit(2)
    key=load_key(a.key_ref) if a.key_ref else None
    if a.key_ref and not key: print(json.dumps({"ok":False,"error":"missing key ref "+a.key_ref})); sys.exit(2)
    extra_headers={}
    for raw in a.header:
        if ":" not in raw:
            print(json.dumps({"ok":False,"error":"bad --header: "+raw})); sys.exit(2)
        name,value=raw.split(":",1)
        name=name.strip(); value=value.strip()
        if not name or not value:
            print(json.dumps({"ok":False,"error":"bad --header: "+raw})); sys.exit(2)
        extra_headers[name]=value
    extra_body=json.loads(a.extra_body) if a.extra_body else None
    out=run_one(a.provider,a.model,a.base,key,a.effort,a.timeout,record=not a.no_record,extra_headers=extra_headers,extra_body=extra_body,temperature=a.temperature)
    print(json.dumps(out,ensure_ascii=False))
    sys.exit(0 if out["ok"] else 1)
if __name__=="__main__": main()
