#!/usr/bin/env python3
"""omni 池端到端验收：配额重置后跑一次真实多模态请求，结果落盘并写 journal。
用法：python3 ~/.dsh/bin/omni-verify.py [输出 json 路径]"""
import base64, json, os, subprocess, sys, time, urllib.error, urllib.request
import yaml

HOME = os.path.expanduser('~')
URL = 'http://127.0.0.1:10003/v1/chat/completions'
OUT = sys.argv[1] if len(sys.argv) > 1 else HOME + '/.dsh/tmp/omni-e2e.json'
SRC_AUDIO = HOME + '/projects/lizi-ai/cases/beat.m4a'


def key() -> str:
    return yaml.safe_load(open(HOME + '/.dsh/.credentials.yaml'))['refs']['AUTO_ROUTER_KEY']


def prep() -> tuple[bytes, bytes]:
    mp3 = HOME + '/.dsh/tmp/omni-probe.mp3'
    jpg = HOME + '/.dsh/tmp/omni-frame.jpg'
    if not os.path.exists(mp3) or os.path.getsize(mp3) < 5000:
        subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-i', SRC_AUDIO, '-ac', '1', '-ar', '16000',
                        '-b:a', '32k', mp3], check=True)
    if not os.path.exists(jpg):
        subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=512x384',
                        '-frames:v', '1', jpg], check=True)
    return open(mp3, 'rb').read(), open(jpg, 'rb').read()


def call(tag, content):
    body = {'model': 'omni', 'messages': [{'role': 'user', 'content': content}], 'max_tokens': 400}
    req = urllib.request.Request(URL, data=json.dumps(body).encode(),
                                 headers={'Authorization': 'Bearer ' + key(), 'Content-Type': 'application/json'})
    t0 = time.time()
    try:
        d = json.load(urllib.request.urlopen(req, timeout=180))
        return {'tag': tag, 'ok': True, 'sec': round(time.time() - t0, 1),
                'text': (d['choices'][0]['message'].get('content') or '')[:500], 'usage': d.get('usage')}
    except urllib.error.HTTPError as e:
        return {'tag': tag, 'ok': False, 'code': e.code, 'sec': round(time.time() - t0, 1),
                'body': e.read().decode()[:400]}
    except Exception as e:  # noqa: BLE001
        return {'tag': tag, 'ok': False, 'err': type(e).__name__ + ': ' + str(e)[:200]}


def main() -> int:
    mp3, jpg = prep()
    audio = [{'type': 'text', 'text': '转写这段音频的文字，只给文字。'},
             {'type': 'input_audio', 'input_audio': {'data': base64.b64encode(mp3).decode(), 'format': 'mp3'}}]
    image = [{'type': 'text', 'text': '这张图里有什么？一句话。'},
             {'type': 'image_url', 'image_url': {'url': 'data:image/jpeg;base64,' + base64.b64encode(jpg).decode()}}]
    results = [call('audio', audio), call('image', image)]
    report = {'at': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'results': results}
    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(report, f, ensure_ascii=False, indent=1)
    print(json.dumps(report, ensure_ascii=False))
    return 0 if all(r.get('ok') for r in results) else 1


if __name__ == '__main__':
    raise SystemExit(main())