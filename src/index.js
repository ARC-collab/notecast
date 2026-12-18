// NoteCast – Cloudflare Worker
//   /             録画ページ（public/index.html を静的配信）
//   /api/*        アップロード・設定API（UPLOAD_TOKEN が必要）
//   /v/:id        共有リンク（視聴ページ。公開範囲に応じてロック画面）
//   /f/:id        動画・画像ファイル本体（シーク用の Range 対応）
//   /t/:id        サムネイル画像
//
// R2 のキー
//   videos/:id    動画（または画像）本体
//   meta/:id.json 公開範囲・タイトル・種類など
//   thumbs/:id    サムネイル
//   pending/:id   アップロード中の印
//   notes/:id.json 文字起こし・要約・目次（Claude Code のスキルが登録）
//
// Claude Code 用スキルの配布
//   /skill/install.ps1  /skill/transcribe.ps1  /skill/SKILL.md  /skill/notecast.py

import SKILL_MD from '../skill/SKILL.md';
import NOTECAST_PY from '../skill/notecast.py';
import INSTALL_PS1 from '../skill/install.ps1';
import TRANSCRIBE_PS1 from '../skill/transcribe.ps1';
const SKILL_FILES = { 'SKILL.md': SKILL_MD, 'notecast.py': NOTECAST_PY, 'install.ps1': INSTALL_PS1, 'transcribe.ps1': TRANSCRIBE_PS1 };

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

const ID_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const newId = () =>
  [...crypto.getRandomValues(new Uint8Array(12))].map(b => ID_CHARS[b % ID_CHARS.length]).join('');

const videoKey = id => `videos/${id}`;
const pendingKey = id => `pending/${id}`;
const metaKey = id => `meta/${id}.json`;
const thumbKey = id => `thumbs/${id}`;
const notesKey = id => `notes/${id}.json`;
const validId = id => /^[A-Za-z0-9]{6,32}$/.test(id);
const ACCESS = ['public', 'private', 'password'];
const MAX_IMAGE = 20 * 1024 * 1024;

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function safeEqual(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
const authed = (req, env) =>
  !!env.UPLOAD_TOKEN && safeEqual(req.headers.get('authorization') || '', `Bearer ${env.UPLOAD_TOKEN}`);

// ---- 署名付きCookie（UPLOAD_TOKEN から作った鍵で署名。DBなしでログイン状態を持てる）
async function sign(env, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode('notecast:' + env.UPLOAD_TOKEN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}
function getCookie(req, name) {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : '';
}
function setCookie(url, name, value) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}`;
}
const ownerCookieValue = env => sign(env, 'owner');
const videoCookieValue = (env, id, meta) => sign(env, `v:${id}:${meta.hash}`);

// ---- パスワード（動画ごと）。無料プランのCPU上限に収まる回数でPBKDF2
async function hashPassword(pw, saltB64) {
  const salt = saltB64 ? Uint8Array.from(atob(saltB64), c => c.charCodeAt(0)) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 4000, hash: 'SHA-256' }, key, 256);
  return { salt: btoa(String.fromCharCode(...salt)), hash: b64u(bits) };
}

async function getMeta(env, id) {
  const o = await env.BUCKET.get(metaKey(id));
  if (!o) return null;
  try { return await o.json(); } catch (e) { return null; }
}
const putMeta = (env, id, meta) => env.BUCKET.put(metaKey(id), JSON.stringify(meta), { httpMetadata: { contentType: 'application/json' } });

// 公開範囲のチェック（メタ情報がない古い動画は「公開」扱い）
async function canView(req, env, id, meta) {
  const access = meta?.access || 'public';
  if (access === 'public' || authed(req, env)) return true;
  if (env.UPLOAD_TOKEN && safeEqual(getCookie(req, 'nc_owner'), await ownerCookieValue(env))) return true;
  if (access === 'password' && meta.hash && safeEqual(getCookie(req, 'nc_v_' + id), await videoCookieValue(env, id, meta))) return true;
  return false;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;

    try {
      if (path.startsWith('/api/')) return await api(req, env, url);

      let m;
      if ((m = path.match(/^\/v\/([A-Za-z0-9]+)$/))) {
        if (req.method === 'POST') return await unlock(req, env, url, m[1]);
        return await viewer(req, env, url, m[1]);
      }
      if ((m = path.match(/^\/f\/([A-Za-z0-9]+)$/))) return await file(req, env, url, m[1], videoKey(m[1]));
      if ((m = path.match(/^\/t\/([A-Za-z0-9]+)$/))) return await file(req, env, url, m[1], thumbKey(m[1]));
      if ((m = path.match(/^\/skill\/(SKILL\.md|notecast\.py|install\.ps1|transcribe\.ps1)$/))) {
        return new Response(SKILL_FILES[m[1]], { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
      }

      return new Response('Not found', { status: 404 });
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  },
};

async function readAccess(body) {
  const access = ACCESS.includes(body.access) ? body.access : 'public';
  const out = { access };
  if (access === 'password') {
    if (!body.password) throw new Error('パスワードを入力してください');
    Object.assign(out, await hashPassword(String(body.password)));
  }
  return out;
}

async function api(req, env, url) {
  if (!authed(req, env)) return json({ error: 'unauthorized' }, 401);
  const path = url.pathname;
  let m;

  // 接続テスト（ついでに「自分だけ」の動画を見るためのCookieも発行）
  if (path === '/api/check') {
    return json({ ok: true }, 200, { 'set-cookie': setCookie(url, 'nc_owner', await ownerCookieValue(env)) });
  }

  // 録画開始：IDと共有URLを先に発行し、分割アップロードを開始
  if (path === '/api/start' && req.method === 'POST') {
    const body = await req.json();
    const contentType = String(body.mime || '').startsWith('video/mp4') ? 'video/mp4' : 'video/webm';
    const title = String(body.title || '').slice(0, 200);
    let acc;
    try { acc = await readAccess(body); } catch (e) { return json({ error: e.message }, 400); }
    const id = newId();
    const mpu = await env.BUCKET.createMultipartUpload(videoKey(id), {
      httpMetadata: { contentType },
      customMetadata: { title, created: new Date().toISOString() },
    });
    await env.BUCKET.put(pendingKey(id), mpu.uploadId);
    await putMeta(env, id, { kind: 'video', title, created: new Date().toISOString(), thumb: false, ...acc });
    return json({ id, uploadId: mpu.uploadId, url: `${url.origin}/v/${id}` });
  }

  // 分割アップロード（録画中に5MBずつ送る）
  if ((m = path.match(/^\/api\/part\/([A-Za-z0-9]+)$/)) && req.method === 'PUT') {
    const id = m[1];
    const uploadId = url.searchParams.get('uploadId');
    const n = parseInt(url.searchParams.get('n'), 10);
    if (!validId(id) || !uploadId || !(n >= 1 && n <= 10000)) return json({ error: 'bad request' }, 400);
    const mpu = env.BUCKET.resumeMultipartUpload(videoKey(id), uploadId);
    const part = await mpu.uploadPart(n, await req.arrayBuffer());
    return json(part);
  }

  // アップロード完了
  if ((m = path.match(/^\/api\/complete\/([A-Za-z0-9]+)$/)) && req.method === 'POST') {
    const id = m[1];
    const { uploadId, parts } = await req.json();
    const mpu = env.BUCKET.resumeMultipartUpload(videoKey(id), uploadId);
    await mpu.complete(parts.sort((a, b) => a.partNumber - b.partNumber));
    await env.BUCKET.delete(pendingKey(id));
    return json({ ok: true, url: `${url.origin}/v/${id}` });
  }

  // 中止
  if ((m = path.match(/^\/api\/abort\/([A-Za-z0-9]+)$/)) && req.method === 'POST') {
    const id = m[1];
    const { uploadId } = await req.json();
    try { await env.BUCKET.resumeMultipartUpload(videoKey(id), uploadId).abort(); } catch (e) { }
    await env.BUCKET.delete([pendingKey(id), metaKey(id)]);
    return json({ ok: true });
  }

  // スクリーンショット（画像）のアップロード
  if (path === '/api/image' && req.method === 'POST') {
    const type = req.headers.get('content-type') || '';
    if (!/^image\/(png|jpeg|webp)$/.test(type)) return json({ error: 'PNG / JPEG / WebP のみ対応です' }, 400);
    const buf = await req.arrayBuffer();
    if (buf.byteLength > MAX_IMAGE) return json({ error: '画像が大きすぎます（20MBまで）' }, 413);
    let acc;
    try { acc = await readAccess({ access: url.searchParams.get('access'), password: req.headers.get('x-video-password') || '' }); }
    catch (e) { return json({ error: e.message }, 400); }
    const id = newId();
    const title = (url.searchParams.get('title') || 'スクリーンショット').slice(0, 200);
    await env.BUCKET.put(videoKey(id), buf, { httpMetadata: { contentType: type } });
    await putMeta(env, id, { kind: 'image', title, created: new Date().toISOString(), thumb: false, ...acc });
    return json({ id, url: `${url.origin}/v/${id}` });
  }

  // サムネイルの設定
  if ((m = path.match(/^\/api\/thumb\/([A-Za-z0-9]+)$/)) && req.method === 'PUT') {
    const id = m[1];
    const type = req.headers.get('content-type') || '';
    if (!/^image\/(png|jpeg|webp)$/.test(type)) return json({ error: 'PNG / JPEG / WebP のみ対応です' }, 400);
    const buf = await req.arrayBuffer();
    if (buf.byteLength > 5 * 1024 * 1024) return json({ error: 'サムネイルは5MBまでです' }, 413);
    const meta = await getMeta(env, id) || { kind: 'video', access: 'public', created: new Date().toISOString() };
    await env.BUCKET.put(thumbKey(id), buf, { httpMetadata: { contentType: type } });
    meta.thumb = true; meta.thumbV = Date.now();
    await putMeta(env, id, meta);
    return json({ ok: true });
  }

  // 動画の一覧（新しい順・最大100件）
  if (path === '/api/videos' && req.method === 'GET') {
    const metas = [];
    let cursor;
    do {
      const l = await env.BUCKET.list({ prefix: 'meta/', cursor, limit: 1000 });
      metas.push(...l.objects.map(o => o.key.slice(5, -5)));
      cursor = l.truncated ? l.cursor : undefined;
    } while (cursor && metas.length < 5000);
    const notes = new Set((await env.BUCKET.list({ prefix: 'notes/', limit: 1000 })).objects.map(o => o.key.slice(6, -5)));
    const items = (await Promise.all(metas.map(async id => ({ id, ...(await getMeta(env, id) || {}) }))))
      .sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')))
      .slice(0, Math.min(100, parseInt(url.searchParams.get('limit') || '20', 10) || 20))
      .map(m => ({ id: m.id, kind: m.kind || 'video', title: m.title || '', created: m.created || '', access: m.access || 'public', notes: notes.has(m.id), url: `${url.origin}/v/${m.id}` }));
    return json({ items });
  }

  // 文字起こし・要約・目次（Claude Code のスキルから登録）
  if ((m = path.match(/^\/api\/notes\/([A-Za-z0-9]+)$/))) {
    const id = m[1];
    if (req.method === 'GET') {
      const o = await env.BUCKET.get(notesKey(id));
      return o ? new Response(o.body, { headers: { 'content-type': 'application/json' } }) : json({ error: 'not found' }, 404);
    }
    if (req.method === 'PUT') {
      if (!(await env.BUCKET.head(videoKey(id)))) return json({ error: '動画が見つかりません' }, 404);
      const raw = await req.text();
      if (raw.length > 3 * 1024 * 1024) return json({ error: '大きすぎます（3MBまで）' }, 413);
      let n; try { n = JSON.parse(raw); } catch (e) { return json({ error: 'JSONの形式が正しくありません' }, 400); }
      const str = (v, max) => String(v ?? '').slice(0, max);
      const num = v => Math.max(0, Number(v) || 0);
      const notes = {
        summary: str(n.summary, 8000),
        chapters: (Array.isArray(n.chapters) ? n.chapters : []).slice(0, 60).map(c => ({ t: num(c.t), title: str(c.title, 120) })),
        todos: (Array.isArray(n.todos) ? n.todos : []).slice(0, 50).map(t => str(t, 300)),
        transcript: (Array.isArray(n.transcript) ? n.transcript : []).slice(0, 20000).map(x => ({ t: num(x.t), text: str(x.text, 2000) })),
        updated: new Date().toISOString(),
      };
      await env.BUCKET.put(notesKey(id), JSON.stringify(notes), { httpMetadata: { contentType: 'application/json' } });
      if (typeof n.title === 'string' && n.title.trim()) {
        const meta = await getMeta(env, id) || { kind: 'video', access: 'public', created: new Date().toISOString() };
        meta.title = n.title.trim().slice(0, 200);
        await putMeta(env, id, meta);
      }
      return json({ ok: true, url: `${url.origin}/v/${id}` });
    }
    if (req.method === 'DELETE') { await env.BUCKET.delete(notesKey(id)); return json({ ok: true }); }
  }

  // 動画の設定（取得・変更・削除）
  if ((m = path.match(/^\/api\/video\/([A-Za-z0-9]+)$/))) {
    const id = m[1];
    if (req.method === 'GET') {
      const meta = await getMeta(env, id) || { kind: 'video', access: 'public' };
      const exists = !!(await env.BUCKET.head(videoKey(id)));
      return json({ id, exists, kind: meta.kind, title: meta.title || '', access: meta.access || 'public', thumb: !!meta.thumb, thumbV: meta.thumbV || 0 });
    }
    if (req.method === 'PUT') {
      const body = await req.json();
      const meta = await getMeta(env, id) || { kind: 'video', created: new Date().toISOString() };
      if (typeof body.title === 'string') meta.title = body.title.slice(0, 200);
      if (body.access) {
        if (!ACCESS.includes(body.access)) return json({ error: 'bad access' }, 400);
        if (body.access === 'password') {
          if (body.password) Object.assign(meta, await hashPassword(String(body.password)));
          else if (!meta.hash) return json({ error: 'パスワードを入力してください' }, 400);
        }
        meta.access = body.access;
      }
      await putMeta(env, id, meta);
      return json({ ok: true, access: meta.access });
    }
    if (req.method === 'DELETE') {
      await env.BUCKET.delete([videoKey(id), pendingKey(id), metaKey(id), thumbKey(id), notesKey(id)]);
      return json({ ok: true });
    }
  }

  return json({ error: 'not found' }, 404);
}

// ロック画面からのパスワード送信
async function unlock(req, env, url, id) {
  if (!validId(id)) return new Response('Not found', { status: 404 });
  const meta = await getMeta(env, id);
  const form = await req.formData();
  const pw = String(form.get('password') || '');
  let cookie = null;
  if (env.UPLOAD_TOKEN && safeEqual(pw, env.UPLOAD_TOKEN)) {
    cookie = setCookie(url, 'nc_owner', await ownerCookieValue(env));         // 所有者（自分）
  } else if (meta?.access === 'password' && meta.hash) {
    const h = await hashPassword(pw, meta.salt);
    if (safeEqual(h.hash, meta.hash)) cookie = setCookie(url, 'nc_v_' + id, await videoCookieValue(env, id, meta));
  }
  if (!cookie) return lockPage(meta, true);
  return new Response(null, { status: 303, headers: { location: `/v/${id}`, 'set-cookie': cookie } });
}

function lockPage(meta, wrong) {
  const isPw = meta?.access === 'password';
  return page('保護されたコンテンツ', `
    <form class="lock" method="post">
      <div class="icon">🔒</div>
      <h1>${isPw ? 'パスワードで保護されています' : '非公開です'}</h1>
      <p>${isPw ? '共有した人から聞いたパスワードを入力してください。' : '所有者のみが見られます。所有者のパスワードを入力してください。'}</p>
      <input type="password" name="password" placeholder="パスワード" autofocus required>
      ${wrong ? '<p class="err">パスワードが違います</p>' : ''}
      <button type="submit">表示する</button>
    </form>`, wrong ? 401 : 403);
}

async function viewer(req, env, url, id) {
  if (!validId(id)) return new Response('Not found', { status: 404 });
  const meta = await getMeta(env, id);
  if (!(await canView(req, env, id, meta))) return lockPage(meta, false);

  const obj = await env.BUCKET.head(videoKey(id));
  if (!obj) {
    const pending = await env.BUCKET.head(pendingKey(id));
    if (!pending) return page('見つかりません', '<p class="msg">この動画は存在しないか、削除されました。</p>', 404);
    return page('処理中…',
      '<p class="msg">動画を仕上げています…<br>数秒で自動的に表示されます。</p><script>setTimeout(()=>location.reload(),2000)</script>');
  }

  const isImage = meta?.kind === 'image' || (obj.httpMetadata?.contentType || '').startsWith('image/');
  const title = meta?.title || obj.customMetadata?.title || (isImage ? 'スクリーンショット' : '画面録画');
  const createdStr = meta?.created || obj.customMetadata?.created;
  const created = createdStr ? new Date(createdStr) : obj.uploaded;
  const date = created.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
  const src = `${url.origin}/f/${id}`;
  const thumb = meta?.thumb ? `${url.origin}/t/${id}?v=${meta.thumbV || 0}` : '';
  const mb = (obj.size / 1048576).toFixed(1);
  const isPublic = (meta?.access || 'public') === 'public';
  const badge = { public: '', private: '<span class="badge">🔒 自分のみ</span>', password: '<span class="badge">🔑 パスワード付き</span>' }[meta?.access || 'public'];
  // 公開のものだけ、SNS・チャットのリンクプレビュー用の情報を出す
  const og = isPublic ? `
    <meta property="og:title" content="${esc(title)}">
    <meta property="og:type" content="${isImage ? 'website' : 'video.other'}">
    ${isImage ? `<meta property="og:image" content="${src}">` : `<meta property="og:video" content="${src}">
    <meta property="og:video:type" content="${esc(obj.httpMetadata?.contentType || 'video/mp4')}">`}
    ${thumb ? `<meta property="og:image" content="${thumb}">` : ''}
    <meta name="twitter:card" content="${isImage || thumb ? 'summary_large_image' : 'player'}">` : '<meta name="robots" content="noindex">';
  const notesObj = isImage ? null : await env.BUCKET.get(notesKey(id));
  const notes = notesObj ? await notesObj.json().catch(() => null) : null;
  const media = isImage
    ? `<a href="${src}" target="_blank"><img src="${src}" alt="${esc(title)}"></a>`
    : `<video src="${src}" controls autoplay playsinline preload="metadata"${thumb ? ` poster="${thumb}"` : ''}></video>`;
  return page(title, `
    ${media}
    <div class="info">
      <h1>${esc(title)} ${badge}</h1>
      <p>${esc(date)} ・ ${mb}MB</p>
      <p class="actions">
        <a href="${src}?dl=1">⬇ ダウンロード</a>
        <button onclick="navigator.clipboard.writeText(location.href).then(()=>this.textContent='✓ コピーしました')">🔗 リンクをコピー</button>
      </p>
    </div>
    ${notes ? notesHtml(notes) : ''}`, 200, og);
}

const ts = t => { t = Math.floor(t); const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = t % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); };
function textBlock(text) {
  // 「- 」で始まる行は箇条書き、それ以外は段落
  let html = '', list = false;
  for (const line of String(text).split(/\r?\n/)) {
    const l = line.trim();
    if (!l) { if (list) { html += '</ul>'; list = false; } continue; }
    if (/^[-・*]\s*/.test(l)) { if (!list) { html += '<ul>'; list = true; } html += `<li>${esc(l.replace(/^[-・*]\s*/, ''))}</li>`; }
    else { if (list) { html += '</ul>'; list = false; } html += `<p>${esc(l)}</p>`; }
  }
  return html + (list ? '</ul>' : '');
}
function notesHtml(n) {
  const chap = (n.chapters || []).map(c => `<li><button class="ts" data-t="${c.t}">${ts(c.t)}</button>${esc(c.title)}</li>`).join('');
  const todos = (n.todos || []).map(t => `<li>${esc(t)}</li>`).join('');
  const tr = (n.transcript || []).map(x => `<p data-t="${x.t}"><button class="ts" data-t="${x.t}">${ts(x.t)}</button>${esc(x.text)}</p>`).join('');
  return `<section class="notes">
    ${n.summary ? `<h2>✨ 要約</h2><div class="sum">${textBlock(n.summary)}</div>` : ''}
    ${chap ? `<h2>📑 目次</h2><ol class="chap">${chap}</ol>` : ''}
    ${todos ? `<h2>✅ やること</h2><ul class="todo">${todos}</ul>` : ''}
    ${tr ? `<details class="tr"${n.summary || chap ? '' : ' open'}><summary>📝 文字起こし（${n.transcript.length}件）</summary><div class="trbody">${tr}</div>
      <p><button class="copytr">文字起こしをコピー</button></p></details>` : ''}
  </section>
  <script>{
    const v = document.querySelector('video');
    document.querySelectorAll('.ts').forEach(b => b.onclick = () => { if (v) { v.currentTime = +b.dataset.t; v.play(); window.scrollTo({ top: 0, behavior: 'smooth' }); } });
    const rows = [...document.querySelectorAll('.trbody p')];
    if (v && rows.length) v.addEventListener('timeupdate', () => {
      let cur = null; for (const r of rows) { if (+r.dataset.t <= v.currentTime) cur = r; else break; }
      rows.forEach(r => r.classList.toggle('cur', r === cur));
    });
    const c = document.querySelector('.copytr');
    if (c) c.onclick = () => navigator.clipboard.writeText(rows.map(r => r.textContent.replace(/^(\\d+:)?\\d+:\\d\\d/, m => '[' + m + '] ')).join('\\n')).then(() => c.textContent = '✓ コピーしました');
  }</script>`;
}

function page(title, body, status = 200, head = '') {
  return new Response(`<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>${head}
<style>
body{margin:0;background:#0f1115;color:#e8eaf0;font-family:system-ui,-apple-system,"Hiragino Sans","Yu Gothic UI",sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px}
video,img{width:100%;max-height:80vh;background:#000;border-radius:12px;display:block;object-fit:contain}
.info h1{font-size:20px;margin:16px 0 4px}.info p{color:#9aa3b2;margin:4px 0}
.badge{font-size:13px;font-weight:600;background:#2a2f3a;color:#e8eaf0;border-radius:999px;padding:3px 10px;vertical-align:middle}
.actions{margin-top:14px!important;display:flex;gap:10px}
.actions a,.actions button{background:#6c5ce7;color:#fff;border:0;border-radius:10px;padding:10px 16px;font-size:14px;font-weight:600;text-decoration:none;cursor:pointer}
.actions button{background:#2a2f3a}
.msg{text-align:center;margin-top:30vh;font-size:18px;line-height:1.8;color:#9aa3b2}
.lock{max-width:360px;margin:18vh auto 0;text-align:center}
.lock .icon{font-size:44px}.lock h1{font-size:20px;margin:10px 0}.lock p{color:#9aa3b2;line-height:1.7}
.lock input{width:100%;font-size:16px;padding:12px;border-radius:10px;border:1px solid #2a2f3a;background:#181b22;color:#e8eaf0;margin:10px 0}
.lock button{width:100%;font-size:16px;font-weight:700;padding:12px;border:0;border-radius:10px;background:#6c5ce7;color:#fff;cursor:pointer}
.lock .err{color:#ff8a8a}
.notes{margin-top:28px;border-top:1px solid #2a2f3a;padding-top:8px;line-height:1.8}
.notes h2{font-size:16px;margin:22px 0 8px}
.notes .sum p{margin:6px 0}.notes ul,.notes ol{margin:6px 0;padding-left:1.4em}
.chap{list-style:none;padding-left:0!important}.chap li{margin:4px 0}
.ts{background:#2a2f3a;color:#a8b4ff;border:0;border-radius:6px;padding:2px 8px;margin-right:10px;font-variant-numeric:tabular-nums;cursor:pointer;font-size:13px}
.tr summary{cursor:pointer;font-weight:700;font-size:16px;margin:22px 0 8px}
.trbody{max-height:420px;overflow:auto;background:#141720;border-radius:10px;padding:8px 12px}
.trbody p{margin:4px 0;color:#c9cfdc}.trbody p.cur{color:#fff;background:#232838;border-radius:6px}
.copytr{background:#2a2f3a;color:#fff;border:0;border-radius:8px;padding:8px 14px;cursor:pointer}
</style></head><body><main>${body}</main></body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

async function file(req, env, url, id, key) {
  if (!validId(id)) return new Response('Not found', { status: 404 });
  const meta = await getMeta(env, id);
  if (!(await canView(req, env, id, meta))) return new Response('Forbidden', { status: 403 });
  const isPublic = (meta?.access || 'public') === 'public';

  if (req.method === 'HEAD') {
    const h = await env.BUCKET.head(key);
    if (!h) return new Response(null, { status: 404 });
    const headers = baseHeaders(h, url, isPublic);
    headers.set('content-length', String(h.size));
    return new Response(null, { headers });
  }

  const obj = await env.BUCKET.get(key, { range: req.headers, onlyIf: req.headers });
  if (!obj) return new Response('Not found', { status: 404 });
  const headers = baseHeaders(obj, url, isPublic);
  if (!('body' in obj)) return new Response(null, { status: 304, headers });

  if (req.headers.has('range') && obj.range) {
    let { offset, length, suffix } = obj.range;
    if (suffix !== undefined) { offset = obj.size - suffix; length = suffix; }
    offset = offset ?? 0;
    length = length ?? obj.size - offset;
    headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set('content-length', String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set('content-length', String(obj.size));
  return new Response(obj.body, { headers });
}

function baseHeaders(obj, url, isPublic) {
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  headers.set('accept-ranges', 'bytes');
  // 非公開のものは共有キャッシュに残さない（公開範囲を変えたらすぐ反映されるように）
  headers.set('cache-control', isPublic ? 'public, max-age=300' : 'private, no-store');
  if (url.searchParams.has('dl')) {
    const t = obj.httpMetadata?.contentType || '';
    const ext = t.includes('mp4') ? 'mp4' : t.includes('webm') ? 'webm' : t.includes('png') ? 'png' : t.includes('jpeg') ? 'jpg' : 'bin';
    headers.set('content-disposition', `attachment; filename="notecast.${ext}"`);
  }
  return headers;
}
