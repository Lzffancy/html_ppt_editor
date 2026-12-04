import { launch, report, ROOT } from './harness.mjs';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const TMP = join(ROOT, '.tmpst');
const DECK = join(TMP, 'deck.html');
const PORT = 8790;
const BASE = 'http://127.0.0.1:' + PORT;

const SRC = `<!DOCTYPE html>
<html lang="zh"><head><meta charset="utf-8"><title>insert test</title>
<style>
  body{margin:0;font-family:sans-serif}
  .slide{width:1280px;height:720px;overflow:hidden;background:#fff;padding:60px}
  h1{font-size:56px;margin:0}
</style></head>
<body>
<section class="slide"><h1>第一页</h1></section>
<section class="slide"><h1>第二页</h1></section>
</body></html>`;

mkdirSync(TMP, { recursive: true });
writeFileSync(DECK, SRC);

const PY = String.raw`
import sys, webbrowser
sys.path.insert(0, r'${ROOT}')
import server
server.DECK = server.ROOT / '.tmpst' / 'deck.html'
server.PORT = ${PORT}
webbrowser.open = lambda *a, **k: None
server.Watcher(server.DECK).start()
from http.server import ThreadingHTTPServer
ThreadingHTTPServer(('127.0.0.1', ${PORT}), server.Handler).serve_forever()
`;

const srv = spawn('python', ['-c', PY], { cwd: ROOT, stdio: 'ignore' });

let up = false;
for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch(BASE + '/api/health');
    if (r.ok) { up = true; break; }
  } catch {}
  await sleep(300);
}
if (!up) {
  console.log('服务未就绪');
  srv.kill();
  process.exit(2);
}

const results = [];
const check = (n, ok, x) => results.push({ name: n, ok: !!ok, extra: String(x === undefined || x === null ? '' : x) });

const page = await launch({ port: 9390 });
await page.goto(BASE + '/', 3800);

// 在第 2 页插入：若父容器的定位记账丢失，元件保存后会跑到第 1 页去
await page.ev("document.querySelectorAll('.sitem')[1].click()");
await sleep(900);

const snap = () => page.inFrame("(function(){var s=document.querySelectorAll('.slide')[1];return {style:s.getAttribute('style')||'', kids:s.children.length};})()");

const before = await snap();
const added = await page.rpc('addRect');
await sleep(1000);
const after = await snap();

check('addRect 返回 true', added === true, added);
check('元件插入到第 2 页', after.kids === before.kids + 1, before.kids + ' -> ' + after.kids);
check('DOM 给父容器补 relative', after.style.indexOf('relative') >= 0, after.style);
check('拖出矩形后退出插入模式', (await page.rpc('getMode')).mode === 'inspect');

const html = await page.rpc('getHTML');
check('序列化保留元件', /position:\s*absolute/.test(html));
const secs = html.match(/<section class="slide"[^>]*>/g) || [];
check('序列化保留父容器 relative', secs[1] && secs[1].indexOf('relative') >= 0, secs[1]);

await page.ev("document.getElementById('btnSave').click()");
await sleep(1600);

const saved = readFileSync(DECK, 'utf-8');
check('落盘保留元件', saved.indexOf('position: absolute') >= 0);
check('落盘保留父容器 relative', /<section class="slide" style="[^"]*position:\s*relative/.test(saved));
check('落盘无编辑器注入物', !/__es-|data-es-slide/.test(saved));

// 重新加载：几何位置必须仍然正确
await page.goto(BASE + '/', 3800);
const pos = await page.inFrame("(function(){var ss=[].slice.call(document.querySelectorAll('.slide'));ss.forEach(function(s){s.classList.remove('__es-hide');});var s2=ss[1];if(!s2)return {err:'no slide2'};var el=null;for(var i=0;i<s2.children.length;i++){if(s2.children[i].tagName==='DIV')el=s2.children[i];}if(!el)return {err:'no div'};var a=el.getBoundingClientRect(),b=s2.getBoundingClientRect();return {dx:Math.round(a.left-b.left),dy:Math.round(a.top-b.top),inside:s2.contains(el)};})()");

check('重载后元件仍在第 2 页内', pos && pos.inside === true, JSON.stringify(pos));
check('重载后元件相对第 2 页定位在 80,80', pos && Math.abs(pos.dx - 80) < 4 && Math.abs(pos.dy - 80) < 4, JSON.stringify(pos));

const ok = report(results, { errors: page.errors });
page.close();
srv.kill();
try { rmSync(TMP, { recursive: true, force: true }); } catch {} 
process.exit(ok ? 0 : 1);