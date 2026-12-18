// 管理画面に貼り付けて使う「1ファイル版」を作る：録画ページのHTMLとスキルのファイルをWorkerのコードに埋め込む
import { readFileSync, writeFileSync } from 'node:fs';
const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const html = read('../public/index.html');
let src = read('../src/index.js');

// import X from '../skill/NAME'; → const X = "…";
src = src.replace(/^import (\w+) from '\.\.\/skill\/([\w.]+)';$/gm, (_, name, file) => `const ${name} = ${JSON.stringify(read('../skill/' + file))};`);
if (/^import /m.test(src)) throw new Error('埋め込めない import が残っています');

const marker = "      if (path.startsWith('/api/')) return await api(req, env, url);";
if (!src.includes(marker)) throw new Error('marker not found');
src = src.replace(marker,
  "      if (path === '/' || path === '/index.html') return new Response(RECORDER_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });\n" + marker);
src = `// NoteCast（Cloudflare管理画面に貼り付ける1ファイル版）\nconst RECORDER_HTML = ${JSON.stringify(html)};\n\n` + src;
writeFileSync(new URL('../dist/worker-dashboard.js', import.meta.url), src);
console.log('dist/worker-dashboard.js を作成しました');
