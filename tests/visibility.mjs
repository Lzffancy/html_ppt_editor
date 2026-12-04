// 翻页可见性回归：复现「述职 HTML 只有第一页可见」的 bug。
// 有些 PPT 自带 .slide{opacity:0;visibility:hidden}+.active 的翻页 CSS，
// 编辑器切页只切 __es-hide（display:none），不带 active 的页会被原 CSS 藏住。
// 修复后编辑器注入 !important 规则接管显隐，切到任意页都应可见。
import { launch, report, ROOT } from './harness.mjs';
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const TMP = join(ROOT, '.tmpvis');
const DECK = join(TMP, 'deck.html');
const PORT = 8791;
const BASE = 'http://127.0.0.1:' + PORT;

const SRC = `<!DOCTYPE html>
<html lang="zh"><head><meta charset="utf-8"><title>visibility test</title>
<style>
  html,body{margin:0;overflow:hidden}
  .slide{position:absolute;inset:0;width:1280px;height:720px;background:#fff;
    opacity:0;visibility:hidden;transition:opacity .2s}
  .slide.active{opacity:1;visibility:visible}
  h1{font-size:56px;margin:0;padding:40px}
</style></head>
<body>
<section class="slide active"><h1>第一页</h1></section>
<section class="slide"><h1>第二页</h1></section>
<section class="slide"><h1>第三页</h1></section>
</body></html>`;

mkdirSync(TMP, { recursive: true });
writeFileSync(DECK, SRC);

const PY = String.raw`
import sys, webbrowser
sys.path.insert(0, r'${ROOT}')
import server
server.DECK = server.ROOT / '.tmpvis' / 'deck.html'
server.PORT = ${PORT}
webbrowser.open = lambda *a, **k: None
server.Watcher(server.DECK).start()
from http.server import ThreadingHTTPServer
ThreadingHTTPServer(('127.0.0.1', ${PORT}), server.Handler).serve_forever()
`;

const srv = spawn('python', ['-c', PY], { cwd: ROOT, stdio: 'ignore' });
let up = false;
for (let i = 0; i < 60; i++) {
  try { const r = await fetch(BASE + '/api/health'); if (r.ok) { up = true; break; } } catch {}
  await sleep(300);
}
if (!up) { console.log('服务未就绪'); srv.kill(); process.exit(2); }

const results = [];
const check = (n, ok, x) => results.push({ name: n, ok: !!ok, extra: String(x === undefined || x === null ? '' : x) });

const page = await launch({ port: 9392 });
await page.goto(BASE + '/', 3800);

check('识别出 3 页', (await page.ev(`document.querySelectorAll('.sitem').length`)) === 3);

// 复现前提：第 2 页本身没有 active 类，单靠原文件 CSS 它会被 visibility:hidden 藏住
const hasActive = await page.inFrame(`document.querySelectorAll('.slide')[1].classList.contains('active')`);
check('切页前第 2 页无 active 类', hasActive === false, hasActive);

// 切到第 2 页
await page.rpc('goto', { p: 1 });
await sleep(600);

// 第 2 页：必须真的可见（visibility=visible, opacity=1, 非 display:none）
const p2 = await page.inFrame(`(function(){
  var s=document.querySelectorAll('.slide')[1]; var c=getComputedStyle(s);
  return {vis:c.visibility,op:c.opacity,disp:c.display,
    rect:s.getBoundingClientRect().width};
})()`);
check('第 2 页 visibility=visible', p2.vis === 'visible', JSON.stringify(p2));
check('第 2 页 opacity=1', p2.op === '1', JSON.stringify(p2));
check('第 2 页未被 display:none', p2.disp !== 'none', JSON.stringify(p2));
check('第 2 页有实际宽度', p2.rect > 0, JSON.stringify(p2));

// 第 1 页：应被编辑器的 __es-hide 隐藏
const p1 = await page.inFrame(`(function(){
  var s=document.querySelectorAll('.slide')[0]; var c=getComputedStyle(s);
  return {disp:c.display, hide:s.classList.contains('__es-hide')};
})()`);
check('第 1 页被隐藏', p1.disp === 'none' && p1.hide === true, JSON.stringify(p1));

// 切到第 3 页，再验一次，确认不是只在某一页生效
await page.rpc('goto', { p: 2 });
await sleep(500);
const p3 = await page.inFrame(`(function(){
  var s=document.querySelectorAll('.slide')[2]; var c=getComputedStyle(s);
  return {vis:c.visibility,op:c.opacity,disp:c.display};
})()`);
check('第 3 页同样可见', p3.vis === 'visible' && p3.op === '1' && p3.disp !== 'none', JSON.stringify(p3));

// 保存后：编辑器注入的 !important 规则不该写回文件
await page.ev(`document.getElementById('btnSave').click()`);
await sleep(1500);
const saved = readFileSync(DECK, 'utf-8');
check('保存无注入物残留', !/__es-|data-es-slide|visibility:visible !important/.test(saved));

const ok = report(results, { errors: page.errors });
page.close();
srv.kill();
try { rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exit(ok ? 0 : 1);
