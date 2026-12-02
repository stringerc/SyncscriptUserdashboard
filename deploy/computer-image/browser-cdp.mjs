#!/usr/bin/env node
/**
 * browser-cdp.mjs — minimal Chrome DevTools Protocol driver for
 * cortex-computer containers. Node 22+ built-ins only (fetch + WebSocket).
 *
 * Expects chromium already running with --remote-debugging-port=9223
 * (computer.ts / browser_exec ensures this). Talks to the first page
 * target, executes one action, prints ONE JSON result line to stdout.
 *
 * Usage: node browser-cdp.mjs '<json>'
 *   {"action":"nav","url":"https://example.com"}
 *   {"action":"eval","expr":"document.title"}
 *   {"action":"text"}                      → body innerText (8k cap)
 *   {"action":"shot"}                      → /workspace/browser-shot.png
 *   {"action":"click","selector":"button#go"}
 *   {"action":"type","selector":"input.q","text":"hello"}
 *   {"action":"keys","keys":"Enter"}       → raw KeyEvent via Input.dispatchKeyEvent
 */

// Spec arrives as a file path (preferred — argv-safe for large specs)
// or inline JSON (legacy). File path: argv[2] exists on disk.
import { readFileSync, existsSync } from 'node:fs';
const arg = process.argv[2] || '{}';
const SPEC = JSON.parse(existsSync(arg) ? readFileSync(arg, 'utf8') : arg);
const CDP_HTTP = process.env.CDP_HTTP || 'http://127.0.0.1:9223';
const ACTION_TIMEOUT_MS = Math.min(45000, Math.max(3000, Number(SPEC.timeoutMs) || 30000));

function fail(msg) { console.log(JSON.stringify({ ok: false, error: String(msg).slice(0, 300) })); process.exit(0); }

async function getPageWsUrl() {
  const res = await fetch(`${CDP_HTTP}/json/list`, { signal: AbortSignal.timeout(5000) });
  const targets = await res.json();
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target — is chromium running?');
  return page.webSocketDebuggerUrl;
}

async function main() {
  const wsUrl = await getPageWsUrl();
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('CDP websocket failed'));
    setTimeout(() => reject(new Error('CDP websocket timeout')), 8000);
  });

  let msgId = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message || 'cdp error')) : resolve(msg.result);
    } else if (msg.method) {
      events.push(msg.method);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`${method} timeout`)); } }, ACTION_TIMEOUT_MS);
  });

  const deadline = Date.now() + ACTION_TIMEOUT_MS;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`eval: ${JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text).slice(0, 200)}`);
    return r.result?.value;
  };
  const waitReady = async () => {
    while (Date.now() < deadline) {
      try { if ((await evalJs('document.readyState')) === 'complete') return; } catch {}
      await sleep(400);
    }
  };

  await send('Page.enable');
  await send('Runtime.enable');

  const action = String(SPEC.action || '');
  let out;

  if (action === 'nav') {
    const url = String(SPEC.url || '');
    if (!/^https?:\/\//.test(url)) fail('nav requires http(s) url');
    await send('Page.navigate', { url });
    await waitReady();
    out = { ok: true, action, url, title: await evalJs('document.title').catch(() => null) };
  } else if (action === 'eval') {
    const v = await evalJs(String(SPEC.expr || 'document.title'));
    out = { ok: true, action, result: typeof v === 'string' ? v.slice(0, 12000) : v };
  } else if (action === 'text') {
    const v = await evalJs('document.body ? document.body.innerText : ""');
    out = { ok: true, action, text: String(v || '').slice(0, 8000), url: await evalJs('location.href').catch(() => null) };
  } else if (action === 'shot') {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    const { writeFileSync } = await import('node:fs');
    const p = SPEC.path || '/workspace/browser-shot.png';
    writeFileSync(p, Buffer.from(shot.data, 'base64'));
    out = { ok: true, action, path: p };
  } else if (action === 'click' || action === 'type') {
    const sel = String(SPEC.selector || '');
    if (!sel) fail(`${action} requires selector`);
    const box = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; el.scrollIntoView({block:'center'}); const r = el.getBoundingClientRect(); return {x: r.left + r.width/2, y: r.top + r.height/2}; })()`);
    if (!box) fail(`selector not found: ${sel}`);
    await sleep(150);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
    }
    if (action === 'type') {
      await send('Input.insertText', { text: String(SPEC.text || '') });
    }
    out = { ok: true, action, selector: sel, at: box };
  } else if (action === 'keys') {
    const key = String(SPEC.keys || 'Enter');
    const codes = { Enter: { windowsVirtualKeyCode: 13, key: 'Enter', code: 'Enter' }, Tab: { windowsVirtualKeyCode: 9, key: 'Tab', code: 'Tab' }, Escape: { windowsVirtualKeyCode: 27, key: 'Escape', code: 'Escape' } };
    const k = codes[key] || { windowsVirtualKeyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 13, key, code: key };
    await send('Input.dispatchKeyEvent', { type: 'keyDown', ...k });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
    out = { ok: true, action, keys: key };
  } else {
    fail(`unknown action: ${action} (nav|eval|text|shot|click|type|keys)`);
  }

  console.log(JSON.stringify(out));
  ws.close();
  process.exit(0);
}

main().catch((e) => { try { fail(e?.message || e); } catch { process.exit(0); } });
setTimeout(() => { try { fail('global timeout'); } catch { process.exit(0); } }, ACTION_TIMEOUT_MS + 5000).unref();
