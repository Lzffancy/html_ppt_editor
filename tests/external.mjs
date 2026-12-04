// 外部文件回归：打开任意路径的 HTML，只改一处，保存后确认
//   1) 人的改动写进去了
//   2) 没有把演示稿 JS 的运行时状态写进文件
// 用法：node tests/external.mjs <html 路径>
// 可选 PPT_PORT=xxxx 指定服务端口（默认 8765），便于对副本起独立服务验证
import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { basename, join, dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, report, ARTIFACTS } from './harness.mjs';

const target = process.argv[2];
const PPT_PORT = process.env.PPT_PORT || '8765';
if (!target || !existsSync(target)) {
  console.error('用法: node tests/external.mjs <html 路径>  （可选 PPT_PORT=xxxx 指定服务端口）');
  process.exit(2);
}

// 服务必须指向这个文件，否则保存会写到别的地方去
const health = await (await fetch(`http://127.0.0.1:${PPT_PORT}/api/health`)).json();
const served = (health.deck || '').replace(/\\/g, '/');
if (!served.endsWith(basename(target))) {
  console.error(`服务当前编辑的是 ${health.deck}`);
  console.error(`请用这个文件重启服务：python server.py "${target}"`);
  process.exit(2);
}

mkdirSync(ARTIFACTS, { recursive: true });
const backup = join(ARTIFACTS, 'external.orig.html');
copyFileSync(target, backup);
const restore = () => { try { copyFileSync(backup, target); } catch {} };
process.on('exit', restore);

const original = readFileSync(target, 'utf8');
const results = [];
const check = (n, ok, x = '') => results.push({ name: n, ok: !!ok, extra: String(x) });

const page = await launch({ port: 9380 });
await page.goto(`http://127.0.0.1:${PPT_PORT}/`, 4200);

const pages = await page.ev(`document.querySelectorAll('.sitem').length`);
check('识别出幻灯片', pages > 0, pages + ' 页');
check('无脚本异常', page.errors.length === 0, page.errors.join(' | ').slice(0, 80));

// 选第一个 h1，改字号
const o = await page.canvasOrigin();
const c = await page.elementCenter('h1');
if (!c) {
  check('找到标题元素', false, '页面没有 h1');
} else {
  await page.click(o.left + c.x * o.zoom, o.top + c.y * o.zoom);
  const sel = await page.ev(`document.getElementById('pTag').textContent`);
  check('选中标题', sel.includes('h1'), sel);

  await page.ev(`(()=>{const i=document.getElementById('pFontSize');i.value='66';i.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await sleep(1200);
  check('DOM 字号已改', (await page.inFrame(`getComputedStyle(document.querySelector('h1')).fontSize`)) === '66px');

  // 翻几页，制造运行时状态（页码、active class、进度条）
  for (const i of [1, 3, 5]) {
    await page.ev(`(()=>{const el=document.querySelectorAll('.sitem')[${i}]; if(el) el.click();})()`);
    await sleep(500);
  }

  await page.ev(`document.getElementById('btnSave').click()`);
  await sleep(1500);
  check('保存成功', (await page.ev(`document.getElementById('toast').textContent`)).includes('已写入'));

  // ---- 关键断言：与原始文件比对
  const saved = readFileSync(target, 'utf8');
  const strip = s => s
    .replace(/\s*\/>/g, '>')            // 自闭合归一
    .replace(/>\s+</g, '><')            // 标签间空白归一
    .replace(/\s+/g, ' ');

  check('改动写入文件', /font-size:\s*66px/.test(saved), '');
  check('编辑器注入物未残留',
    !saved.includes('__es-') && !saved.includes('data-es-slide') && !saved.includes('<base'),
    '');

  // 运行时状态检查：逐项看有没有被写回
  const runtimeLeaks = [];
  if (/id="progress"[^>]*style="[^"]*width:\s*[\d.]+%/.test(saved)) runtimeLeaks.push('进度条宽度');
  if (/id="stage"[^>]*style="[^"]*transform:/.test(saved)) runtimeLeaks.push('stage 缩放');
  if (/class="pno"[^>]*>\s*\d+\s*\/\s*\d+/.test(saved)) runtimeLeaks.push('页码文本');
  if (/class="[^"]*\bactive\b[^"]*"[^>]*style=/.test(saved)) runtimeLeaks.push('active 状态');
  check('无运行时状态泄漏', runtimeLeaks.length === 0, runtimeLeaks.join('、'));

  // 归一后长度差不能太大（说明没有整篇被重写）
  const la = strip(original).length, lb = strip(saved).length;
  const delta = Math.abs(lb - la);
  check('文件规模未异常膨胀', delta < Math.max(200, la * 0.01),
    `原 ${la} → 新 ${lb}（差 ${delta}）`);
}

const ok = report(results, { errors: page.errors });
page.close();
process.exit(ok ? 0 : 1);
