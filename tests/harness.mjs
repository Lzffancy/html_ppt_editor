// 共享测试驱动：启动无头 Edge，通过 CDP 操作页面。
// 不依赖 Playwright —— 只是 spawn 浏览器 + 用 Node 自带 WebSocket 讲 CDP 协议。
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const ARTIFACTS = join(ROOT, '.artifacts');

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];

export async function launch({ port = 9333, size = '1600,1000' } = {}) {
  mkdirSync(ARTIFACTS, { recursive: true });
  // 每次用系统临时目录里的唯一目录：不复用旧 profile，也不需要删除动作
  const profile = join(tmpdir(), 'es-cdp-' + port + '-' + Date.now());
  mkdirSync(profile, { recursive: true });

  const bin = EDGE_CANDIDATES.find(existsSync) || EDGE_CANDIDATES[0];
  const child = spawn(bin, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check',
    `--window-size=${size}`,
    'about:blank',
  ], { stdio: 'ignore' });

  const version = await pollJson(port, '/json/version');
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let seq = 0;
  const waiting = new Map();
  const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) {
      const w = waiting.get(m.id); waiting.delete(m.id);
      m.error ? w.rej(new Error(JSON.stringify(m.error))) : w.res(m.result);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    }
  };
  const send = (method, params = {}, sid) => {
    const msg = { id: ++seq, method, params };
    if (sid) msg.sessionId = sid;
    ws.send(JSON.stringify(msg));
    return new Promise((res, rej) => waiting.set(msg.id, { res, rej }));
  };

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p) => send(m, p, sessionId);
  await S('Page.enable');
  await S('Runtime.enable');

  const ev = async (expr) => {
    const r = await S('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };

  const page = {
    errors,
    ev,
    S,
    async goto(url, wait = 2600) { await S('Page.navigate', { url }); await sleep(wait); },
    // 在 iframe（被编辑的幻灯片文档）里求值
    inFrame(expr) { return ev(`document.getElementById('viewer').contentWindow.eval(${JSON.stringify(expr)})`); },
    // 直接给 iframe 里的 agent 发 RPC，绕过 UI 读内部状态
    rpc(name, payload = {}) {
      const ps = JSON.stringify(payload);
      return ev(`new Promise(res=>{
  const f=document.getElementById('viewer'); const rid=Math.floor(Math.random()*1e6);
  const h=(e)=>{ if(e.data&&e.data.__es&&e.data.type==='res'&&e.data.id===rid){ window.removeEventListener('message',h); res(e.data.data);} };
  window.addEventListener('message',h);
  f.contentWindow.postMessage({__es:1,type:'cmd',id:rid,name:${JSON.stringify(name)},payload:${ps}},'*');
  setTimeout(()=>res('timeout'),3000);
})`);
    },
    async shot(name) {
      const r = await S('Page.captureScreenshot', { format: 'png' });
      const p = join(ARTIFACTS, name);
      writeFileSync(p, Buffer.from(r.data, 'base64'));
      return p;
    },
    async click(x, y) {
      await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await S('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await S('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      await sleep(150);
    },
    async drag(x1, y1, x2, y2) {
      await S('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', clickCount: 1 });
      await S('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x2, y: y2 });
      await S('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', clickCount: 1 });
      await sleep(400);
    },
    // 画布内的逻辑坐标 → 屏幕坐标
    async canvasOrigin() {
      return await ev(`(()=>{const r=document.getElementById('viewer').getBoundingClientRect();return{left:r.left,top:r.top,zoom:r.width/1280}})()`);
    },
    async elementCenter(selector) {
      return await page.inFrame(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return null;const r=el.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    },
    close() {
      try { ws.close(); } catch {}
      try { child.kill(); } catch {}
    },
  };
  return page;
}

async function pollJson(port, path) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${path}`);
      return await r.json();
    } catch { await sleep(250); }
  }
  throw new Error('CDP 未就绪：' + path);
}

export function report(results, extra = {}) {
  const pass = results.filter(r => r.ok).length;
  const failed = results.filter(r => !r.ok);
  console.log(`\n${pass}/${results.length} 通过`);
  for (const f of failed) console.log(`  FAIL  ${f.name}  ${f.extra || ''}`);
  const errs = extra.errors || [];
  if (errs.length) { console.log('\n页面异常:'); errs.forEach(e => console.log('  ' + e.split('\n')[0])); }
  console.log('');
  return failed.length === 0 && errs.length === 0;
}
