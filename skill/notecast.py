#!/usr/bin/env python3
"""NoteCast 文字起こし・要約ツール（Claude Code のスキル notecast-summary から使う）

  setup                          … NoteCast のURLとパスワードを登録（最初に1回。自分のターミナルで実行）
  list                           … 最近の動画の一覧
  transcribe <リンク|ID|latest>   … 動画をダウンロードして文字起こし（PC上の Whisper で処理）
  publish <ID> --notes notes.json … 要約・目次・やること（＋文字起こし）を視聴ページに登録
  transcribe latest --publish    … Claude Code なしで使う場合：文字起こしして、そのまま視聴ページに載せる

必要なもの: Python 3.9+ と faster-whisper（pip install faster-whisper）
"""
import argparse
import getpass
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.request

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

CONFIG = pathlib.Path.home() / ".notecast.json"
WORK = pathlib.Path.home() / ".notecast" / "work"
DEFAULT_MODEL = "large-v3-turbo"


def die(msg, code=1):
    print(f"エラー: {msg}", file=sys.stderr)
    sys.exit(code)


def load_cfg():
    cfg = {}
    old = pathlib.Path.home() / ".myloom.json"   # 旧名（MyLoom）の設定も読む
    src = CONFIG if CONFIG.exists() else old if old.exists() else None
    if src:
        cfg = json.loads(src.read_text(encoding="utf-8"))
    cfg["url"] = os.environ.get("NOTECAST_URL", cfg.get("url", "")).rstrip("/")
    cfg["token"] = os.environ.get("NOTECAST_TOKEN", cfg.get("token", ""))
    if not cfg["url"] or not cfg["token"]:
        die("NoteCastのURLとパスワードが未設定です。ユーザー自身のターミナルで次を実行してもらってください:\n"
            f'  python "{pathlib.Path(__file__).resolve()}" setup')
    return cfg


def call(cfg, method, path, body=None, headers=None, raw=False):
    data = None
    h = {"Authorization": f"Bearer {cfg['token']}", "User-Agent": "notecast-skill"}
    if headers:
        h.update(headers)
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(cfg["url"] + path, data=data, method=method, headers=h)
    try:
        res = urllib.request.urlopen(req, timeout=60)
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        if e.code == 401:
            die("パスワード（UPLOAD_TOKEN）が違います。setup をやり直してください。")
        die(f"{method} {path} が失敗しました（{e.code}）: {detail}")
    except urllib.error.URLError as e:
        die(f"{cfg['url']} に接続できません: {e.reason}")
    return res if raw else json.loads(res.read().decode("utf-8"))


def resolve_id(cfg, ref):
    if ref in ("latest", "最新"):
        items = [x for x in call(cfg, "GET", "/api/videos?limit=20")["items"] if x["kind"] == "video"]
        if not items:
            die("動画がありません")
        return items[0]["id"]
    m = re.search(r"/v/([A-Za-z0-9]+)", ref)
    vid = m.group(1) if m else ref.strip()
    if not re.fullmatch(r"[A-Za-z0-9]{6,32}", vid):
        die(f"動画のリンクかIDとして読み取れません: {ref}")
    return vid


def ts(t):
    t = int(t)
    h, m, s = t // 3600, t % 3600 // 60, t % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


# ---------------------------------------------------------------- setup
def cmd_setup(a):
    url = (a.url or input("NoteCastのURL（例 https://notecast.xxx.workers.dev）: ")).strip().rstrip("/")
    token = a.token or getpass.getpass("アップロード用パスワード（UPLOAD_TOKEN。入力しても表示されません）: ").strip()
    cfg = {"url": url, "token": token}
    call(cfg, "GET", "/api/check")
    CONFIG.write_text(json.dumps(cfg), encoding="utf-8")
    try:
        os.chmod(CONFIG, 0o600)
    except Exception:
        pass
    print(f"接続OK。設定を保存しました: {CONFIG}")


# ---------------------------------------------------------------- list
def cmd_list(a):
    cfg = load_cfg()
    items = call(cfg, "GET", f"/api/videos?limit={a.limit}")["items"]
    if not items:
        print("動画はまだありません")
    for x in items:
        mark = {"private": "🔒", "password": "🔑"}.get(x["access"], "  ")
        kind = "画像" if x["kind"] == "image" else "動画"
        notes = "📝要約あり" if x["notes"] else ""
        print(f"{x['created'][:16].replace('T', ' ')}  {mark} {kind}  {x['id']}  {x['title']}  {notes}")


# ---------------------------------------------------------------- transcribe
def download(cfg, vid, dest):
    res = call(cfg, "GET", f"/f/{vid}", raw=True)
    total = int(res.headers.get("Content-Length") or 0)
    got, last = 0, 0
    with open(dest, "wb") as f:
        while True:
            chunk = res.read(1024 * 256)
            if not chunk:
                break
            f.write(chunk)
            got += len(chunk)
            if total and time.time() - last > 2:
                print(f"  ダウンロード中… {got * 100 // total}%", flush=True)
                last = time.time()
    print(f"  ダウンロード完了（{got / 1048576:.1f}MB）", flush=True)


def load_audio(path):
    """動画から 16kHz・モノラルの音声を取り出す。
    faster-whisper の decode_audio は PyAV の新しい版で動かないことがあるので、PyAV を直接使う。"""
    import av
    import numpy as np
    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    chunks = []
    with av.open(str(path)) as c:
        if not c.streams.audio:
            return np.zeros(0, dtype=np.float32)
        for frame in c.decode(audio=0):
            for f in resampler.resample(frame) or []:
                chunks.append(f.to_ndarray().reshape(-1))
        for f in resampler.resample(None) or []:
            chunks.append(f.to_ndarray().reshape(-1))
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32) / 32768.0


def cmd_transcribe(a):
    cfg = load_cfg()
    vid = resolve_id(cfg, a.ref)
    info = call(cfg, "GET", f"/api/video/{vid}")
    if not info.get("exists"):
        die("動画が見つかりません（削除されたか、まだアップロード中です）")
    if info.get("kind") == "image":
        die("これはスクリーンショット（画像）なので文字起こしできません")
    work = WORK / vid
    work.mkdir(parents=True, exist_ok=True)
    video = work / "video"
    print(f"動画: {info.get('title') or vid}（ID: {vid}）", flush=True)
    if not video.exists() or a.redownload:
        download(cfg, vid, video)

    try:
        from faster_whisper import WhisperModel
    except ImportError:
        die("faster-whisper が入っていません。次を実行してください: python -m pip install faster-whisper")
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

    audio = load_audio(video)
    if len(audio) < 16000 or float(abs(audio).max()) < 1e-4:
        die("この動画には音声が入っていません（録画時にマイクがオフだった可能性があります）")
    print(f"文字起こしモデル {a.model} を準備中…（初回はダウンロードに数分かかります）", flush=True)
    device = "cuda" if a.gpu else "cpu"
    model = WhisperModel(a.model, device=device, compute_type="float16" if a.gpu else "int8")
    segments, meta = model.transcribe(
        audio, language=None if a.lang == "auto" else a.lang,
        vad_filter=True, beam_size=5, condition_on_previous_text=False,
        initial_prompt="以下は、日本語の画面録画の説明です。" if a.lang == "ja" else None,
    )
    dur = meta.duration or 0
    print(f"文字起こし中…（動画の長さ {ts(dur)}）", flush=True)
    out, last, t0 = [], 0, time.time()
    for s in segments:
        text = s.text.strip()
        if text:
            out.append({"t": round(s.start, 2), "end": round(s.end, 2), "text": text})
        if dur and time.time() - last > 5:
            print(f"  {min(100, int(s.end * 100 / dur))}%", flush=True)
            last = time.time()

    (work / "transcript.json").write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    lines = [f"[{ts(x['t'])}] {x['text']}" for x in out]
    (work / "transcript.txt").write_text("\n".join(lines), encoding="utf-8")
    (work / "info.json").write_text(json.dumps({"id": vid, "title": info.get("title", ""), "duration": dur,
                                                "url": f"{cfg['url']}/v/{vid}"}, ensure_ascii=False), encoding="utf-8")
    chars = sum(len(x["text"]) for x in out)
    print("\n完了")
    print(f"  ID          : {vid}")
    print(f"  今のタイトル : {info.get('title') or '(なし)'}")
    print(f"  長さ        : {ts(dur)} / {len(out)}区間 / {chars}文字 / 処理 {int(time.time() - t0)}秒")
    print(f"  文字起こし  : {work / 'transcript.txt'}")
    print(f"  要約の保存先: {work / 'notes.json'}")
    if not out:
        print("  ※ 音声が見つかりませんでした（マイクがオフだった可能性があります）")
    if a.publish and out:
        publish_transcript(cfg, vid, out)


# ---------------------------------------------------------------- publish
def publish_transcript(cfg, vid, transcript):
    """文字起こしだけを視聴ページに載せる（Claude Code なしで使う場合）。登録済みの要約・目次・やることは残す。"""
    notes = {}
    req = urllib.request.Request(f"{cfg['url']}/api/notes/{vid}",
                                 headers={"Authorization": f"Bearer {cfg['token']}", "User-Agent": "notecast-skill"})
    try:
        notes = json.loads(urllib.request.urlopen(req, timeout=60).read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code != 404:   # 404 = まだ何も載っていない
            die(f"登録済みの内容を確認できませんでした（{e.code}）")
    except (urllib.error.URLError, ValueError):
        die(f"{cfg['url']} に接続できません")
    if not isinstance(notes, dict):
        notes = {}
    body = {k: notes.get(k) for k in ("summary", "chapters", "todos") if notes.get(k)}
    body["transcript"] = [{"t": x["t"], "text": x["text"]} for x in transcript]
    r = call(cfg, "PUT", f"/api/notes/{vid}", body=body)
    print(f"\n文字起こしを視聴ページに載せました: {r['url']}")


def cmd_publish(a):
    cfg = load_cfg()
    vid = resolve_id(cfg, a.ref)
    work = WORK / vid
    if a.transcript_only:
        tr_path = work / "transcript.json"
        if not tr_path.exists():
            die(f"先に transcribe {vid} を実行してください")
        publish_transcript(cfg, vid, json.loads(tr_path.read_text(encoding="utf-8")))
        return
    path = pathlib.Path(a.notes) if a.notes else work / "notes.json"
    if not path.exists():
        die(f"{path} がありません")
    try:
        notes = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        die(f"{path} のJSONが正しくありません: {e}")
    if not isinstance(notes.get("summary", ""), str) or not isinstance(notes.get("chapters", []), list):
        die("notes.json の形式が違います（summary は文字列、chapters は配列）")
    for c in notes.get("chapters", []):
        if "t" not in c or "title" not in c:
            die("chapters の各要素には t（秒）と title が必要です")
    tr_path = work / "transcript.json"
    if not a.no_transcript and tr_path.exists():
        notes["transcript"] = [{"t": x["t"], "text": x["text"]} for x in json.loads(tr_path.read_text(encoding="utf-8"))]
    r = call(cfg, "PUT", f"/api/notes/{vid}", body=notes)
    print(f"登録しました: {r['url']}")


def main():
    ap = argparse.ArgumentParser(description="NoteCast 文字起こし・要約ツール")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("setup"); p.add_argument("--url"); p.add_argument("--token"); p.set_defaults(fn=cmd_setup)
    p = sub.add_parser("list"); p.add_argument("--limit", type=int, default=20); p.set_defaults(fn=cmd_list)
    p = sub.add_parser("transcribe"); p.add_argument("ref")
    p.add_argument("--model", default=DEFAULT_MODEL, help="large-v3-turbo（標準）/ small（速い）/ large-v3（高精度）")
    p.add_argument("--lang", default="ja", help="ja / en / auto")
    p.add_argument("--gpu", action="store_true", help="NVIDIAのGPUを使う")
    p.add_argument("--redownload", action="store_true")
    p.add_argument("--publish", action="store_true", help="終わったら文字起こしを視聴ページに載せる（Claude Code なしで使う場合）")
    p.set_defaults(fn=cmd_transcribe)
    p = sub.add_parser("publish"); p.add_argument("ref"); p.add_argument("--notes")
    p.add_argument("--no-transcript", action="store_true", help="文字起こし本文は載せない")
    p.add_argument("--transcript-only", action="store_true", help="notes.json なしで文字起こしだけ載せる")
    p.set_defaults(fn=cmd_publish)
    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
