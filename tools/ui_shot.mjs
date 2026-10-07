#!/usr/bin/env node
// Dev tool: drive the editor in headless Edge/Chrome over the DevTools
// protocol, optionally run a script in the page, and save a screenshot.
//
//   node --experimental-websocket tools/ui_shot.mjs <url> <out.png|.jpg> [--eval "js" | --eval-file f.js] [--wait ms] [--size 1700x1000] [--clip x,y,w,h]
//
// The page script can use window.fd (see the end of editor/editor.js) and
// may return a value (or a promise), which is printed.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [url, out] = process.argv.slice(2);
const opt = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const script = opt('--eval-file', '') ? fs.readFileSync(opt('--eval-file', ''), 'utf8') : opt('--eval', '');
const wait = Number(opt('--wait', '2500'));
const [W, H] = opt('--size', '1700x1000').split('x').map(Number);
const clip = opt('--clip', '');            // x,y,w,h in CSS pixels
const jpeg = out && out.endsWith('.jpg');
const browsers = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
];
const exe = browsers.find((b) => fs.existsSync(b));
if (!exe || !url || !out) {
  console.error('usage: node --experimental-websocket tools/ui_shot.mjs <url> <out.png> [--eval js] [--wait ms]');
  process.exit(2);
}
const port = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fdshot-'));
const proc = spawn(exe, ['--headless=new', '--disable-gpu', '--autoplay-policy=no-user-gesture-required', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  `--window-size=${W},${H}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let targets;
  for (let i = 0; i < 50 && !targets; ++i) {
    try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); } catch { await sleep(100); }
  }
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  });
  const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  await sleep(wait);
  if (script) {
    const r = await send('Runtime.evaluate', { expression: `(async () => { ${script} })()`, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) console.log('page error:', r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
    else if (r.result.result.value !== undefined) console.log(JSON.stringify(r.result.result.value));
    await sleep(600);
  }
  const params = { format: jpeg ? 'jpeg' : 'png', ...(jpeg ? { quality: 86 } : {}) };
  if (clip) { const [x, y, width, height] = clip.split(',').map(Number); params.clip = { x, y, width, height, scale: 1 }; }
  const shot = await send('Page.captureScreenshot', params);
  fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  const logs = await send('Runtime.evaluate', { expression: 'JSON.stringify(window.__errors || [])', returnByValue: true });
  if (logs.result.result.value !== '[]') console.log('errors:', logs.result.result.value);
  ws.close();
}

main().catch((e) => console.error(e)).finally(() => { proc.kill(); });
