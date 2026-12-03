// 端到端回归：真人操作路径逐一验证。需要先跑 python server.py。
import { readFileSync, copyFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch, report, ROOT, ARTIFACTS } from './harness.mjs';

const DECK = join(ROOT, 'demo', 'deck.html');
const BACKUP = join(ARTIFACTS, 'deck.orig.html');
mkdirSync(ARTIFACTS, { recursive: true });

// 每次跑都从原始 demo 开始；跑完还原，测试不该留下痕迹
if (!existsSync(BACKUP)) copyFileSync(DECK, BACKUP);
else copyFileSync(BACKUP, DECK);
const restore = () => { try { copyFileSync(BACKUP, DECK); } catch {} };
process.on('exit', restore);
process.on('SIGINT', () => { restore(); process.exit(1); });

// 每次跑都从原始 demo 开始，避免上一轮改动污染
if (!existsSync(BACKUP)) copyFileSync(DECK, BACKUP);
else copyFileSync(BACKUP, DECK);

const page = await launch({ port: 9350 });
const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok: !!ok, extra: String(extra) });

await page.goto('http://127.0.0.1:8765/');
const origin = await page.canvasOrigin();
const h1 = await page.elementCenter('h1');
const CX = origin.left + h1.x * origin.zoom;
const CY = origin.top + h1.y * origin.zoom;

// ---- 检查器基础
await page.S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: CX, y: CY });
await sleep(250);
check('hover 出高亮框', await page.inFrame(`getComputedStyle(document.getElementById('__es-selected-ov')).display`) === 'block');

await page.click(CX, CY);
const selPath = await page.ev(`document.getElementById('pTag').textContent`);
check('单击选中并回填选择器', /(^|>\s*)h1/.test(selPath), selPath);
check('属性面板展开', await page.ev(`!document.getElementById('propsBody').classList.contains('hidden')`));
await page.shot('selected.png');

// ---- 属性修改
const colorBefore = await page.inFrame(`getComputedStyle(document.querySelector('h1')).color`);
await page.ev(`(()=>{const i=document.getElementById('pColor');i.value='#ff8a3d';i.dispatchEvent(new Event('input',{bubbles:true}))})()`);
await sleep(1100);
const colorAfter = await page.inFrame(`getComputedStyle(document.querySelector('h1')).color`);
check('改文字颜色生效', colorBefore !== colorAfter, `${colorBefore} → ${colorAfter}`);

await page.ev(`(()=>{const i=document.getElementById('pFontSize');i.value='56';i.dispatchEvent(new Event('input',{bubbles:true}))})()`);
await sleep(1100);
check('改字号生效', await page.inFrame(`getComputedStyle(document.querySelector('h1')).fontSize`) === '56px');
const hist1 = await page.rpc('history');
check('时间线累积提交', hist1.len >= 3, JSON.stringify(hist1));

// ---- 拖动
await page.click(CX, CY);
await page.drag(CX, CY, CX + 60, CY + 40);
const tr = await page.inFrame(`document.querySelector('h1').style.transform || ''`);
check('拖动写入 transform', /translate\([1-9]\d*px, [1-9]\d*px\)/.test(tr), tr);
await page.shot('dragged.png');

// ---- 撤销 / 重做
await page.ev(`document.getElementById('btnUndo').click()`);
await sleep(700);
check('撤销回退位移', !(await page.inFrame(`document.querySelector('h1').style.transform || ''`)).includes('translate'));

await page.ev(`document.getElementById('btnUndo').click()`);
await sleep(700);
const fsUndo = await page.inFrame(`getComputedStyle(document.querySelector('h1')).fontSize`);
check('再撤销一步回退字号', fsUndo !== '56px', fsUndo);

await page.ev(`document.getElementById('btnRedo').click()`);
await sleep(700);
const fsRedo = await page.inFrame(`getComputedStyle(document.querySelector('h1')).fontSize`);
check('重做恢复字号', fsRedo === '56px', fsRedo);

// ---- 新增页
const n0 = await page.inFrame(`document.querySelectorAll('.slide').length`);
await page.ev(`document.getElementById('btnAddSlide').click()`);
await sleep(800);
const n1 = await page.inFrame(`document.querySelectorAll('.slide').length`);
check('新增页', n1 === n0 + 1, `${n0} → ${n1}`);
check('新页保持 1280×720', await page.inFrame(`(()=>{const r=document.querySelectorAll('.slide')[1].getBoundingClientRect();return Math.round(r.width)===1280&&Math.round(r.height)===720})()`));

// ---- 保存
await page.ev(`document.getElementById('btnSave').click()`);
await sleep(1200);
const disk = readFileSync(DECK, 'utf8');
check('保存写盘页数一致', (disk.match(/class="slide/g) || []).length === n1, (disk.match(/class="slide/g) || []).length + ' / ' + n1);
check('保存洗掉编辑器注入物', !disk.includes('__es-') && !disk.includes('data-es-slide'));

// ---- 切页
await page.ev(`document.querySelectorAll('.sitem')[2].click()`);
await sleep(1000);
check('切页后只显示一页', await page.inFrame(`Array.from(document.querySelectorAll('.slide')).filter(s=>!s.classList.contains('__es-hide')).length`) === 1);
check('当前页高亮到第 3 项', await page.ev(`document.querySelectorAll('.sitem')[2].classList.contains('active')`));
await page.shot('page3.png');

// ---- 代码面板
const origin2 = await page.canvasOrigin();
const h2 = await page.elementCenter('.slide:nth-of-type(3) h2');
await page.click(origin2.left + h2.x * origin2.zoom, origin2.top + h2.y * origin2.zoom);
await page.ev(`document.querySelector('.tab[data-tab="code"]').click()`);
await sleep(400);
const code = await page.ev(`document.getElementById('codeBox').value`);
check('代码面板显示源码', code.length > 10 && /<h2/i.test(code), code.slice(0, 50));
check('代码不含内部实现细节', !code.includes('__es-') && !code.includes('data-es-'), code.slice(0, 50));

// ---- 生成任务
await page.ev(`(()=>{const t=document.getElementById('taskBox');t.value='标题压到一行'})()`);
const tasksBefore = readdirSync(join(ROOT, 'tasks')).filter(f => f.endsWith('.md')).length;
await page.ev(`document.getElementById('taskSend').click()`);
await sleep(1200);
const tasksAfter = readdirSync(join(ROOT, 'tasks')).filter(f => f.endsWith('.md')).length;
check('任务写入 tasks/', tasksAfter > tasksBefore, `${tasksBefore} → ${tasksAfter}`);
check('提示条回报路径', (await page.ev(`document.getElementById('toast').textContent`)).includes('tasks/'), '');

// ---- 检查面板
await page.ev(`document.querySelector('.tab[data-tab="lint"]').click()`);
await sleep(900);
const lint = await page.ev(`document.getElementById('lintOut').textContent`);
check('检查面板拿到结果', lint.length > 0 && !lint.includes('未连接'), lint.slice(0, 60));
await page.shot('lint.png');

const ok = report(results, { errors: page.errors });
page.close();
process.exit(ok ? 0 : 1);
